import {
  SERVER, check, validate, safe, UserError, chess, fetchMatrix, profile, httpError,
  roomPath, enc, json, MEGOLM, ENCRYPTED, userPattern,
} from './protocol.js';
import {
  authenticate, accountKey, deviceKey, read, forget, revoke, deleteKeys,
} from './auth.js';

const wait = ms=>new Promise(resolve=>setTimeout(resolve,ms));
const id = ()=>crypto.randomUUID();
const closed = ()=>new UserError('Сеанс завершён.','M_CLOSED');
const serialize = e=>{ const {code,message,status}=safe(e); return {code,message,status}; };
const deserialize = e=>new UserError(e.message,e.code,e.status);

// Web Locks is the authority for exclusive Rust/IndexedDB access. The channel
// contains only application operations/results, never auth tokens, passwords,
// key material, the SDK client or unrestricted HTTP requests.
class Coordinator {
  constructor(auth,scope,encrypted,onEvent,onUpdate,onFailure) {
    this.auth=auth;
    this.scope=scope;
    this.encrypted=encrypted;
    this.onEvent=onEvent;
    this.onUpdate=onUpdate;
    this.onFailure=onFailure;
    this.key=deviceKey(auth);
    this.tab=id();
    this.clients=new Map();
    this.pending=new Map();
    this.channel=typeof BroadcastChannel==='function' ? new BroadcastChannel(this.key) : null;
    if(this.channel) this.channel.onmessage=({data})=>void this.receive(data).catch(()=>{});
    this.retryAt=0;
  }
  post(message) {
    if(!this.stopped) this.channel?.postMessage({...message,src:this.tab});
  }
  update=(room,kind)=>{
    if(this.scope.roomId===room) {
      if(kind==='encrypted') this.encrypted=true;
      this.onUpdate(kind);
    }
    for(const [dst,{roomId}] of this.clients) if(roomId===room) this.post({dst,kind,room});
  };
  publish=event=>{
    if(this.scope.roomId===event.room_id && this.scope.types.includes(event.type)) this.onEvent(event);
    for(const [dst,scope] of this.clients) {
      if(scope.roomId===event.room_id && scope.types.includes(event.type)) this.post({kind:'event',dst,event});
    }
  };
  async receive(msg) {
    if(!msg || this.stopped || msg.src===this.tab || (msg.dst && msg.dst!==this.tab)) return;
    if(msg.kind==='yield') {
      // Open the comparison dialog in the widget in which the user tapped
      // the shield. The old owner must release its crypto DB first.
      this.retryAt=Date.now()+4500;
      this.release?.();
      this.leader=null;
      return;
    }
    if(msg.kind==='left' || msg.kind==='encrypted') {
      if(msg.src===this.leader && msg.room===this.scope.roomId) {
        if(msg.kind==='encrypted') this.encrypted=true;
        this.onUpdate(msg.kind);
      }
      return;
    }
    if(msg.kind==='event' && msg.src===this.leader) {
      if(msg.event?.room_id===this.scope.roomId && this.scope.types.includes(msg.event.type)) this.onEvent(msg.event);
      return;
    }
    if(msg.kind==='response') {
      const job=this.pending.get(msg.req);
      if(!job || job.dst!==msg.src) return;
      this.pending.delete(msg.req);
      clearTimeout(job.timer);
      if(msg.error) job.reject(deserialize(msg.error)); else job.resolve(msg.value);
      return;
    }
    if(msg.kind==='ready') {
      if(this.host || this.leader===msg.src || this.attaching===msg.src) return;
      this.leader=null;
      this.attaching=msg.src;
      try {
        const {encrypted}=await this.remote(msg.src,'attach');
        if(!this.stopped && this.attaching===msg.src && !this.host) {
          this.leader=msg.src;
          this.encrypted=encrypted;
        }
      } catch(e) {
        if(this.attaching===msg.src && !this.host && e.code!=='M_LOST_OWNER') this.fail(e);
      } finally { if(this.attaching===msg.src) this.attaching=null; }
      return;
    }
    if(msg.kind==='gone') {
      if(this.leader===msg.src) this.leader=null;
      if(this.attaching===msg.src) this.attaching=null;
      this.cancelRemote(msg.src);
      this.elect();
      return;
    }
    if(!this.host) return;
    if(msg.kind==='hello') { this.post({kind:'ready',dst:msg.src}); return; }
    if(msg.kind==='bye') { this.clients.delete(msg.src); return; }
    if(msg.kind==='request') {
      const host=this.host;
      const response={kind:'response',dst:msg.src,req:msg.req};
      try {
        const scope=msg.op==='attach' ? msg.scope : this.clients.get(msg.src);
        check(scope);
        const value=await host.dispatch(scope,msg.op,msg.params);
        if(this.host!==host) return;
        if(msg.op==='attach') this.clients.set(msg.src,scope);
        this.post({...response,value});
      } catch(e) { this.post({...response,error:serialize(e)}); }
    }
  }
  cancelRemote(owner) {
    for(const [key,job] of this.pending) {
      if(!owner || job.dst===owner) {
        clearTimeout(job.timer);
        job.reject(new UserError('Сменилось активное окно. Повторите операцию.','M_LOST_OWNER'));
        this.pending.delete(key);
      }
    }
  }
  remote(dst,op,params) {
    return new Promise((resolve,reject)=>{
      const req=id();
      const timer=setTimeout(()=>{
        this.pending.delete(req);
        if(this.leader===dst) this.leader=null;
        reject(new UserError('Другое окно Matrix не отвечает. Повторите попытку.','M_LOST_OWNER'));
      },50000);
      this.pending.set(req,{resolve,reject,dst,timer});
      this.post({kind:'request',req,op,params,dst,scope:this.scope});
    });
  }
  fail(e) {
    this.error=safe(e);
    // A replacement local DB must never publish new keys under a pre-existing
    // device ID. Forget the matching local credential, not other sessions.
    if(this.error.code==='M_KEYS_CHANGED') forget(this.auth);
    this.onFailure(this.error);
  }
  elect() {
    if(this.stopped || this.error || this.electing || Date.now()<this.retryAt) return;
    this.electing=true;
    navigator.locks.request(this.key,{ifAvailable:true},async lock=>{
      if(this.stopped) return;
      if(!lock) {
        if(!this.channel) throw new UserError('Сессия открыта в другом окне. Обновите Android System WebView.');
        if(!this.leader && !this.attaching) this.post({kind:'hello'});
        return;
      }
      const {Host}=await import('./host.js');
      if(this.stopped) return;
      this.leader=this.attaching=null;
      this.cancelRemote();
      const host=new Host(this.auth,this.scope.roomId,this.encrypted,this.publish,this.update);
      const held=new Promise(resolve=>{ this.release=resolve; });
      const timeout=setTimeout(()=>host.stop(),55000);
      this.starting=host;
      try {
        await host.start();
        const status=await host.attach(this.scope);
        clearTimeout(timeout);
        if(this.stopped) return;
        this.encrypted=status.encrypted;
        this.host=host;
        this.post({kind:'ready'});
        await held;
      } finally {
        clearTimeout(timeout);
        this.host=this.starting=this.release=null;
        this.clients.clear();
        host.stop();
        this.post({kind:'gone'});
      }
    }).catch(e=>{ if(!this.stopped) this.fail(e); }).finally(()=>{ this.electing=false; });
  }
  async start() {
    this.elect();
    this.post({kind:'hello'});
    // If a leader is terminated without pagehide, the browser releases its
    // lock. A surviving tab self-elects even without a departure message.
    this.interval=setInterval(()=>this.elect(),1600);
    await this.ready();
  }
  async ready(primary=false) {
    const until=Date.now()+65000;
    while(!this.host && (!this.leader || primary)) {
      if(this.error) throw this.error;
      if(this.stopped) throw closed();
      if(Date.now()>until) throw new UserError('Истекло время подключения к Matrix.');
      await wait(60);
    }
  }
  async verify() {
    if(!this.host) {
      this.retryAt=0;
      this.leader=this.attaching=null;
      this.post({kind:'yield'});
      this.elect();
      const t=setInterval(()=>this.elect(),150);
      try { await this.ready(true); } finally { clearInterval(t); }
    }
    return this.host.sas.open();
  }
  async call(op,params) {
    await this.ready();
    if(this.stopped) throw closed();
    try {
      return await (this.host ? this.host.dispatch(this.scope,op,params) : this.remote(this.leader,op,params));
    } catch(e) { throw safe(e); }
  }
  stop() {
    if(this.stopped) return;
    this.post({kind:this.host ? 'gone' : 'bye'});
    this.stopped=true;
    clearInterval(this.interval);
    this.cancelRemote();
    this.channel?.close();
    this.starting?.stop();
    this.release?.();
  }
}

export async function openMatrixSession(options) {
  const {roomId,userId,baseUrl,types,onEvent,onLogout,signal}=options;
  validate({roomId,userId,baseUrl,types});
  check(navigator.locks && globalThis.indexedDB && crypto.subtle && AbortSignal.any &&
    globalThis.isSecureContext,'Для шифрования обновите Android System WebView или браузер.');
  try { localStorage.getItem('bazagon:matrix-widgets:v2:probe'); }
  catch { throw new UserError('Разрешите локальное хранилище для виджета.'); }
  const life=new AbortController();
  const controller=signal ? AbortSignal.any([signal,life.signal]) : life.signal;
  let bus,auth,connected=false;
  const seen=new Set();
  function close() {
    if(life.signal.aborted) return;
    life.abort(); bus?.stop();
  }
  function ended(error) {
    if(life.signal.aborted) return;
    close();
    if(connected) onLogout?.(error);
  }
  function invalid() {
    if(auth) forget(auth);
    ended(httpError(401));
  }
  function current() {
    if(controller.aborted || read(auth.userId)?.accessToken!==auth.accessToken) throw closed();
  }
  function event(raw) {
    if(controller.aborted || seen.has(raw.event_id)) return;
    seen.add(raw.event_id);
    if(seen.size>5000) seen.delete(seen.values().next().value);
    try { Promise.resolve(onEvent?.(raw)).catch(()=>{}); } catch {}
  }
  async function logout() {
    current();
    const owned=auth;
    forget(owned);
    ended();
    const revoked=await revoke(owned);
    if(revoked) deleteKeys(owned);
    else throw new UserError('Вы вышли локально. Проверьте сессию Matrix Widgets в Element.');
  }
  // A device that joined later may lack old Megolm keys. Confirm the
  // invitation's actual server ID, author and timestamp, never exposing the
  // unrelated chat payload or treating this as evidence of its contents.
  async function eventInfo(id) {
    current();
    check(bus.encrypted && typeof id==='string' && /^\$[^\s/?#\\]{1,511}$/.test(id));
    const signal=AbortSignal.any([controller,AbortSignal.timeout(20000)]);
    const raw=await json(auth,roomPath(roomId)+'/event/'+enc(id),undefined,signal);
    check(raw?.room_id===roomId && raw.event_id===id && raw.type===ENCRYPTED &&
      raw.state_key===undefined && !raw.unsigned?.redacted_because &&
      raw.content?.algorithm===MEGOLM && typeof raw.content.ciphertext==='string' &&
      raw.content.ciphertext.length>32 && userPattern.test(raw.sender) &&
      Number.isFinite(raw.origin_server_ts), 'Не удалось подтвердить автора приглашения.');
    return {event_id:id,sender:raw.sender,origin_server_ts:raw.origin_server_ts};
  }
  async function upload(blob) {
    current();
    check(types.includes(chess) && blob instanceof Blob && blob.size>0 && blob.size<=50*1024*1024);
    // Chess passes an AES-CTR ciphertext attachment. Never send its name,
    // type, key or thumbnail through the media endpoint.
    const response=await fetchMatrix(auth,'/_matrix/media/v3/upload',{
      method:'POST',headers:{'Content-Type':'application/octet-stream'},body:blob,
      signal:AbortSignal.any([controller,AbortSignal.timeout(60000)]),
    });
    if(!response.ok) throw httpError(response.status);
    const {content_uri}=await response.json();
    check(typeof content_uri==='string' && content_uri.startsWith('mxc://'),'Ошибка загрузки файла.');
    return {content_uri};
  }
  try {
    controller.throwIfAborted();
    if(signal) signal.addEventListener('abort',close,{once:true,signal:life.signal});
    window.addEventListener('pagehide',e=>{
      if(e.persisted) window.addEventListener('pageshow',()=>location.reload(),{once:true});
      close();
    },{once:true,signal:controller});
    const result=await authenticate({userId,roomId,signal:controller});
    controller.throwIfAborted();
    auth={...result.auth,invalid};
    current();
    window.addEventListener('storage',e=>{
      if(e.key!==null && e.key!==accountKey(auth.userId)) return;
      if(read(auth.userId)?.accessToken!==auth.accessToken) ended(closed());
    },{signal:controller});
    const scope={roomId,types:[...types]};
    bus=new Coordinator(auth,scope,result.encrypted,event,
      kind=>{ if(kind==='left') ended(httpError(403)); },e=>{ if(connected) ended(e); });
    await bus.start();
    current(); connected=true;
    return Object.freeze({
      userId:auth.userId,deviceId:auth.deviceId,roomId,baseUrl:SERVER,
      get encrypted() { return bus.encrypted; },
      send(type,content,txnId) { current(); return bus.call('send',{type,content,txnId}); },
      history({limit,from}={}) { current(); return bus.call('history',{limit,from}); },
      request(path,opts={}) {
        current();
        const signals=[controller,AbortSignal.timeout(20000)];
        if(opts.signal) signals.push(opts.signal);
        return profile(auth,roomId,path,{...opts,signal:AbortSignal.any(signals)});
      },
      verify() { current(); return bus.verify(); },
      eventInfo,upload,logout,close,
    });
  } catch(e) {
    close();
    if(signal?.aborted) throw new UserError('Вход отменён.','M_CANCELLED');
    throw safe(e);
  }
}


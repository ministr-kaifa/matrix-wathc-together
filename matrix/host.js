import { MatrixClient, ClientEvent, Filter, MatrixEvent, MatrixEventEvent, MemoryStore, SyncState } from 'matrix-js-sdk';
import { installSas } from './sas.js';
import { deviceKey } from './auth.js';
import {
  SERVER, API, ENCRYPTED, MEGOLM, GAME_TYPES, chess, check, validate, userPattern, json,
  membership, encryption, roomPath, transport, filterSpec, verifyKeys, UserError, safe,
} from './protocol.js';

const noop = () => {};
const logger = {trace:noop,debug:noop,info:noop,warn:noop,error:noop,log:noop,getChild:()=>logger};
const delay = ms => new Promise(resolve=>setTimeout(resolve,ms));

// A Host exists only while this page holds the origin-wide Web Lock for
// this device. All other tabs delegate crypto to it, never opening its DB.
export class Host {
  constructor(auth,roomId,encrypted,emit,update) {
    this.auth=auth;
    this.rooms=new Map([[roomId,{encrypted}]]);
    this.emit=emit;
    this.update=update;
    this.controller=new AbortController();
    this.signal=this.controller.signal;
    this.pending=new Map();
    this.revision=0;
    this.queue=Promise.resolve();
    this.synced=false;
  }
  async start() {
    const {userId,deviceId,accessToken}=this.auth;
    const prefix=deviceKey(this.auth);
    const query=await json(this.auth,API+'/keys/query',{device_keys:{[userId]:[deviceId]}},this.signal);
    check(query.device_keys && !Object.keys(query.failures||{}).length,'Не удалось проверить ключи устройства.');
    const published=query.device_keys[userId]?.[deviceId];
    const stored=localStorage.getItem(prefix);
    let prior;
    try { prior=stored && JSON.parse(stored); } catch { throw new UserError('Ключи устройства повреждены. Войдите заново.','M_KEYS_CHANGED'); }
    if(published) {
      check(published.user_id===userId && published.device_id===deviceId,'Устройство Matrix изменилось.');
      verifyKeys(published,prior,deviceId);
    }
    const client=this.client=new MatrixClient({
      baseUrl:SERVER,userId,deviceId,accessToken,useAuthorizationHeader:true,
      fetchFn:transport(this),disableVoip:true,store:new MemoryStore(),logger,
      verificationMethods:['m.sas.v1'],
    });
    const material=new TextEncoder().encode(prefix+'\0'+accessToken);
    const storageKey=new Uint8Array(await crypto.subtle.digest('SHA-256',material));
    this.signal.throwIfAborted();
    await client.initRustCrypto({useIndexedDB:true,cryptoDatabasePrefix:prefix,storageKey});
    this.signal.throwIfAborted();
    const local=await client.getCrypto().getOwnDeviceKeys();
    verifyKeys(published,local,deviceId);
    if(prior) {
      if (prior.ed25519!==local.ed25519 || prior.curve25519!==local.curve25519)
        throw new UserError('Ключи устройства не совпадают. Войдите заново.','M_KEYS_CHANGED');
    }
    localStorage.setItem(prefix,JSON.stringify(local));
    this.verified=true;
    this.sas=installSas(client);
    client.on(ClientEvent.Event,event=>this.live(event));
    client.on(ClientEvent.Sync,state=>{
      if(state!==SyncState.Prepared && state!==SyncState.Syncing) return;
      this.synced=true;
      for(const [id,info] of this.rooms) {
        const room=client.getRoom(id);
        if (!room) continue;
        if (room.getMyMembership()!=='join') {
          if(!info.left) this.update(id,'left');
          info.left=true;
        }
        if(room.hasEncryptionStateEvent() && !info.encrypted) {
          info.encrypted=true;
          this.update(id,'encrypted');
        }
      }
    });
    const filter=new Filter(userId);
    filter.setDefinition(filterSpec(this.rooms));
    await client.startClient({filter,pollTimeout:8000,initialSyncLimit:100,disablePresence:true,lazyLoadMembers:false});
    this.signal.throwIfAborted();
  }
  async checkRoom(roomId) {
    this.signal.throwIfAborted();
    const room=this.client.getRoom(roomId), info=this.rooms.get(roomId);
    check(info && !info.left && room?.getMyMembership()==='join','Нет доступа к комнате Matrix.');
    const mode=room.currentState.getStateEvents('m.room.encryption','');
    const rust=await this.client.getCrypto().isEncryptionEnabledInRoom(roomId);
    if(mode || rust || info.encrypted) {
      info.encrypted=true;
      check(mode?.getContent()?.algorithm===MEGOLM && rust, 'Ключи комнаты не готовы. Ничего не отправлено.');
    }
    return info;
  }
  async attach({roomId,types}) {
    validate({roomId,types});
    let info=this.rooms.get(roomId);
    if(!info) {
      await membership(this.auth,roomId,this.signal);
      info={encrypted:await encryption(this.auth,roomId,this.signal)};
      this.rooms.set(roomId,info);
      // The next sync asks for full state for a newly opened room. No
      // second /sync consumer acknowledges or steals to-device keys.
      this.needsState=true;
      this.revision++;
    }
    const end=Date.now()+40000;
    while ((!this.synced || !this.client.getRoom(roomId)) && Date.now()<end) {
      this.signal.throwIfAborted();
      await delay(80);
    }
    const checked=await this.checkRoom(roomId);
    return {encrypted:checked.encrypted};
  }
  live(event) {
    const roomId=event.getRoomId(), info=this.rooms.get(roomId);
    if(!info || info.left) return;
    if(event.isState()) {
      if(event.getType()==='m.room.encryption' && event.getStateKey()==='') {
        info.encrypted=true;
        this.update(roomId,'encrypted');
      }
      return;
    }
    // Preserve server order for turns. A key that only arrives later is
    // re-emitted by the Matrix SDK and delivered through watchLate().
    this.queue=this.queue.then(async()=>{
      if(this.signal.aborted) return;
      const raw=await this.decode(event,roomId);
      if (raw) this.emit(raw);
    }).catch(noop);
  }
  raw(event,roomId) {
    const info=this.rooms.get(roomId);
    if(this.signal.aborted || !info || info.left || event.isState() || event.status || event.isRedacted() ||
      event.getRoomId()!==roomId || !GAME_TYPES.includes(event.getType()) ||
      !event.getId()?.startsWith('$') || !userPattern.test(event.getSender()) || !Number.isFinite(event.getTs()) ||
      (info.encrypted && !event.isEncrypted())) return null;
    return {
      room_id:roomId,event_id:event.getId(),sender:event.getSender(),
      origin_server_ts:event.getTs(),type:event.getType(),content:event.getOriginalContent(),
    };
  }
  async decode(event,roomId) {
    if (event.isEncrypted()) {
      await this.client.decryptEventIfNeeded(event);
      if(event.isDecryptionFailure()) {
        const retry=()=>{
          if(event.isDecryptionFailure()) return;
          event.off(MatrixEventEvent.Decrypted,retry);
          const raw=this.raw(event,roomId);
          if(raw) this.emit(raw);
        };
        event.on(MatrixEventEvent.Decrypted,retry);
        return null;
      }
    }
    return this.raw(event,roomId);
  }
  async history({roomId,types},{limit=100,from}={}) {
    const info=await this.checkRoom(roomId);
    const query=new URLSearchParams({dir:'b',limit:String(Math.max(1,Math.min(200,Number(limit)||100))),
      filter:JSON.stringify({types:info.encrypted ? [ENCRYPTED] : types})});
    if (typeof from==='string' && from) query.set('from',from);
    const data=await json(this.auth,roomPath(roomId)+'/messages?'+query,undefined,this.signal);
    const events=data.chunk;
    check(Array.isArray(events),'Не удалось загрузить историю комнаты.');
    const dates=events.map(e=>e?.origin_server_ts).filter(Number.isFinite);
    const chunk=[];
    let undecrypted=false;
    for(const entry of events) {
      if (!entry || (entry.room_id && entry.room_id!==roomId) || !entry.event_id?.startsWith('$') ||
        (entry.type!==ENCRYPTED && !types.includes(entry.type))) continue;
      const event=new MatrixEvent({...entry,room_id:roomId});
      const raw=await this.decode(event,roomId);
      if (event.isDecryptionFailure()) undecrypted=true;
      if(raw && types.includes(raw.type)) chunk.push(raw);
    }
    return {chunk,undecrypted,end:data.end,oldestTs:dates.length ? Math.min(...dates) : undefined};
  }
  async send({roomId,types},{type,content,txnId}) {
    check(types.includes(type) || (type==='m.room.message' && types.includes(chess) &&
      (content?.msgtype==='m.text' || (content?.msgtype==='m.image' && content?.file?.v==='v2' && !content?.url))));
    check(content && typeof content==='object' && !Array.isArray(content));
    const txn=txnId || crypto.randomUUID();
    check(typeof txn==='string' && /^[a-zA-Z0-9._:-]{1,200}$/.test(txn) && !this.pending.has(txn));
    const info=await this.checkRoom(roomId);
    const pending={roomId,type,encrypted:info.encrypted};
    this.pending.set(txn,pending);
    try {
      const room=this.client.getRoom(roomId);
      const previous=room.getEventForTxnId(txn);
      // Preserve idempotency after a network failure: resend exactly the
      // existing encrypted event under the original transaction ID.
      if(previous) {
        check(previous.getType()===type &&
          JSON.stringify(previous.getOriginalContent())===JSON.stringify(content),
          'Идентификатор отправки уже используется.');
        if(previous.status==='sent' && previous.getId()?.startsWith('$')) return {event_id:previous.getId()};
        check(previous.status==='not_sent','Событие уже отправляется.');
      }
      const result=previous ? await this.client.resendEvent(previous,room) :
        await this.client.sendEvent(roomId,type,content,txn);
      check(pending.attempted && result?.event_id?.startsWith('$'),'Сервер не подтвердил отправку.');
      return {event_id:result.event_id};
    } catch(e) {
      if(e instanceof UserError || e?.httpStatus) throw safe(e);
      throw new UserError('Не удалось отправить событие Matrix. Проверьте соединение и ключи комнаты.');
    } finally { this.pending.delete(txn); }
  }
  dispatch(scope,op,params) {
    validate(scope);
    if(op==='attach') return this.attach(scope);
    if(op==='history') return this.history(scope,params);
    if(op==='send') return this.send(scope,params);
    throw new UserError('Неизвестный запрос виджета.');
  }
  stop() {
    this.controller.abort();
    this.sas?.dispose();
    this.client?.stopClient();
  }
}


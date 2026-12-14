import { Viewers, PRESENCE_TYPE } from "./viewers.js";
import { EVENT_TYPE, decode, empty, merge } from "./model.js";

export const MATRIX_ORIGIN = "https://zverevo.bazagon.link";
const CLIENT = "/_matrix/client/v3";
const ENCRYPTION = "m.room.encryption";
const MEMBER = "m.room.member";
const types = [EVENT_TYPE, PRESENCE_TYPE, ENCRYPTION];
const timelineTypes = [EVENT_TYPE, PRESENCE_TYPE];
const roomId = value => typeof value === "string" && /^![^\s/?#%\u0000-\u001f]{1,511}$/.test(value);
const userId = value => typeof value === "string" && /^@[^:\s\u0000-\u001f]+:[^\s\u0000-\u001f]+$/.test(value);
const segment = encodeURIComponent;
const query = values => "?" + new URLSearchParams(values);

// All projects under this GitHub Pages host share storage. Never reuse
// credentials across widgets, rooms, or accounts supplied by Element.
const SESSION_PREFIX = "watch-together:matrix:v1:";
function sessionKey({room,user,widget}) {
  return SESSION_PREFIX + JSON.stringify([MATRIX_ORIGIN,room||"",user||"",widget||"watch-together"]);
}
function forgetToken(token) {
  if (!token) return;
  try {
    for (const key of Object.keys(localStorage)) {
      if (!key.startsWith(SESSION_PREFIX)) continue;
      try {
        if (JSON.parse(localStorage.getItem(key))?.token===token) localStorage.removeItem(key);
      } catch { /* Corrupt entry or restricted WebView storage. */ }
    }
  } catch { /* Storage is optional in private browsing. */ }
}

export function trustedOrigin(value) {
  if (value == null) return MATRIX_ORIGIN;
  return value === MATRIX_ORIGIN || value === MATRIX_ORIGIN + "/" ? MATRIX_ORIGIN : null;
}

function matrixError(status, data) {
  const err = new Error("Ошибка Matrix.");
  err.status = status;
  err.retryAfter = Number(data?.retry_after_ms) || 0;
  return err;
}
export async function matrixRequest(origin, path, token, signal, method = "GET", body, blob = false) {
  const trusted = trustedOrigin(origin);
  if (!trusted || !token || !path.startsWith("/_matrix/") || path.includes("\\")) throw new Error("Недоверенный адрес Matrix.");
  const url = new URL(path, trusted);
  if (url.origin !== trusted) throw new Error("Недоверенный адрес Matrix.");
  const headers = { Authorization: "Bearer " + token };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(url, {
    method, headers, signal, credentials: "omit", redirect: "error", cache: "no-store",
    referrerPolicy: "no-referrer", ...(body === undefined ? {} : {body:JSON.stringify(body)}),
  });
  if (!res.ok) throw matrixError(res.status, await res.json().catch(()=>null));
  if (!blob) return res.json();
  if (Number(res.headers.get("content-length")) > 2 * 1024 * 1024) throw new Error("Изображение слишком большое.");
  return res.blob();
}
function membersPath(room, user) {
  return CLIENT + "/rooms/" + segment(room) + "/state/" + MEMBER + "/" + segment(user);
}

export class Session {
  state = empty();
  committed = empty();
  pending = [];
  ready = true;
  online = navigator.onLine;
  seen = new Set();
  client = crypto.randomUUID();
  embedded = false;
  constructor(params, {render,status,notify,viewers,onConnection}) {
    this.initial = params;
    this.params = {...params};
    this.render = render;
    this.status = status;
    this.notify = notify;
    this.renderViewers = viewers;
    this.onConnection = onConnection;
    this.embedded = Boolean(params.room);
    this.ready = !this.embedded;
    status(this.embedded?"waiting":"local",this.embedded?"":"");
    window.addEventListener("offline",()=>{this.online=false; this.viewers?.check(); if(this.conn?.active) this.status("error","Без сети"); this.render(this.state);});
    window.addEventListener("online",()=>{this.online=true; this.wake(); this.render(this.state);});
    window.addEventListener("pageshow",()=>this.wake());
    document.addEventListener("visibilitychange",()=>{if(!document.hidden) this.wake();});
  }
  get writable() { return this.ready && (!this.embedded || (this.online && this.conn?.active)); }
  request(c, path, method, body, blob) {
    return matrixRequest(c.origin,path,c.token,c.controller.signal,method,body,blob).catch(err=>{
      if (err.status===401 && this.conn===c && c.active) this.disconnect("Токен больше не действует.");
      throw err;
    });
  }
  restore() {
    if (!trustedOrigin(this.initial.base)) return null;
    let saved;
    try { saved=JSON.parse(localStorage.getItem(sessionKey(this.initial))); }
    catch { return null; }
    if (!userId(saved?.user) || !roomId(saved.room) || typeof saved.token!=="string"
        || (this.initial.user && this.initial.user!==saved.user)
        || (this.initial.room && this.initial.room!==saved.room)) return null;
    return this.login(saved.token,saved.room,saved.user);
  }
  async login(token, enteredRoom, savedUser) {
    const room = String(this.initial.room || enteredRoom || "").trim();
    token = String(token||"").trim();
    const origin = trustedOrigin(this.initial.base);
    if (!origin) throw new Error("Ссылка указывает на недоверенный сервер Matrix.");
    if (!roomId(room)) throw new Error("Укажи ID комнаты Matrix, начинающийся с !.");
    if (!token || token.length>4096 || /\s/.test(token)) throw new Error("Введи токен Matrix.");
    this.conn?.controller.abort();
    const c = {origin,room,token,controller:new AbortController(),active:false,failed:0};
    this.conn=c;
    try {
      const me = await this.request(c, CLIENT+"/account/whoami");
      if (!userId(me?.user_id)) throw new Error("Сервер Matrix не вернул пользователя.");
      if ((this.initial.user && this.initial.user!==me.user_id) || (savedUser && savedUser!==me.user_id)) throw new Error("Этот токен принадлежит другому аккаунту Matrix.");
      const membership=await this.request(c,membersPath(room,me.user_id));
      if (membership?.membership!=="join") throw new Error("Сначала вступи в эту комнату в Matrix.");
      if (this.conn!==c) return;
      this.params={...this.initial,room,user:me.user_id,widget:this.initial.widget||"watch-together"};
      this.embedded=true;
      this.ready=false;
      this.client=crypto.randomUUID();
      this.online=navigator.onLine;
      this.state=empty();
      this.committed=empty();
      this.pending=[];
      this.seen.clear();
      c.active=true;
      try { localStorage.setItem(sessionKey(this.initial),JSON.stringify({room,user:me.user_id,token})); }
      catch { this.notify("Браузер не разрешил сохранить токен."); }
      this.status("waiting","Подключение…");
      this.onConnection?.(true);
      this.api=this.viewerApi(c,membership);
      this.viewers=new Viewers(this,this.renderViewers);
      this.viewers.start();
      this.render(this.state);
      void this.follow(c);
    } catch (err) {
      if (this.conn!==c) return;
      if (err.status===401) forgetToken(c.token);
      c.token="";
      c.controller.abort();
      this.conn=null;
      if (err.status===401) throw new Error("Matrix не принял этот токен.");
      if (err.status===403 || err.status===404) throw new Error("У токена нет доступа к этой комнате Matrix.");
      if (err instanceof TypeError) throw new Error("Не удалось связаться с сервером Matrix.");
      throw err;
    }
  }
  disconnect(error) {
    const c=this.conn;
    if(c) {
      forgetToken(c.token);
      this.viewers?.stop();
      c.active=false;
      c.controller.abort();
      clearTimeout(c.timer);
      clearTimeout(c.responseTimer);
      c.token="";
    }
    this.conn=null;
    this.viewers=null;
    this.api=null;
    this.params={...this.initial};
    this.ready=!this.initial.room;
    this.embedded=Boolean(this.initial.room);
    this.state=empty();
    this.committed=empty();
    this.pending=[];
    this.seen.clear();
    this.renderViewers?.([],[]);
    this.status(this.ready?"local":"waiting","");
    this.onConnection?.(false,error);
    this.render(this.state);
  }
  viewerApi(c,membership) {
    return {
      requestCapabilityToSendEvent(){},requestCapabilityToReceiveEvent(){},requestCapabilityToReceiveState(){},requestCapability(){},on(){},
      hasCapability:()=>true,
      readStateEvents:async()=>[{type:MEMBER, state_key:this.params.user, room_id:c.room, content:membership}],
      sendRoomEvent:(type,body)=>this.sendEvent(c,type,body),
      readRoomEvents:(type,limit)=>this.history(c,[type],limit,1),
      downloadFile:async uri=>{
        const parts=uri.slice(6).split("/");
        const path="/_matrix/client/v1/media/thumbnail/"+parts.map(segment).join("/")+
          query({width:72,height:72,method:"crop",allow_redirect:"false",allow_remote:"true"});
        return {file:await this.request(c,path,"GET",undefined,true)};
      },
    };
  }
  async history(c,eventTypes=timelineTypes,limit=75,pages=4) {
    const out=[];
    const path=CLIENT+"/rooms/"+segment(c.room)+"/messages";
    let from;
    for(let i=0;i<pages;i++) {
      const response=await this.request(c,path+query({dir:"b",limit,filter:JSON.stringify({types:eventTypes}),...(from?{from}:{})}));
      const items=Array.isArray(response.chunk)?response.chunk:[];
      out.push(...items);
      if(!response.end || response.end===from || !items.length) break;
      from=response.end;
    }
    return out;
  }
  wake() {
    const c=this.conn;
    if (c?.active && this.online && !c.following) {
      clearTimeout(c.timer);
      void this.follow(c);
    }
  }
  async follow(c) {
    if(c.following || !c.active) return;
    c.following=true;
    const filter=JSON.stringify({
      presence:{types:[]},account_data:{types:[]},
      room:{rooms:[c.room],state:{types:[ENCRYPTION]},timeline:{types,limit:50},
        ephemeral:{types:[]},account_data:{types:[]},include_leave:true},
    });
    try {
      while(this.conn===c && c.active && this.online) {
        const first=!c.since;
        const data=await this.request(c,CLIENT+"/sync"+query({filter,timeout:first?0:25000,set_presence:"offline",...(c.since?{since:c.since}:{})}));
        if(this.conn!==c) return;
        const joined=data.rooms?.join?.[c.room];
        if(data.rooms?.leave?.[c.room]) {this.disconnect("Эта комната больше недоступна."); return;}
        const incoming=joined?.timeline?.events||[];
        if (!c.encrypted && [...(joined?.state?.events||[]), ...incoming].some(e=>e.type===ENCRYPTION)) {
          c.encrypted=true;
          this.notify("Очередь и зрители видны серверу без сквозного шифрования.");
        }
        if(first || joined?.timeline?.limited) {
          try {
            const previous=await this.history(c);
            if(this.conn!==c) return;
            for(const e of previous.reverse()) this.receive(e,true);
          } catch(err) {
            if(this.conn!==c) return;
            if(err.status!==403) throw err;
          }
        }
        for(const e of incoming) this.receive(e,first);
        this.ready=true;
        this.viewers?.check();
        this.reconcile();
        if(typeof data.next_batch!=="string" || !data.next_batch) throw new Error("Сервер не вернул next_batch.");
        c.since=data.next_batch;
        c.failed=0;
        this.status("room","В комнате");
        if(first) this.send({kind:"hello"}).catch(()=>{});
      }
    } catch(err) {
      if(this.conn!==c||!c.active) return;
      if(err.status===403) {this.disconnect("Нет доступа к комнате Matrix."); return;}
      this.status("error","Переподключение…");
      const delay=Math.max(Math.min(err.retryAfter||0,60000),Math.min(15000,1000*2**Math.min(c.failed++,4)));
      if(this.online) c.timer=setTimeout(()=>this.wake(),delay);
    } finally { c.following=false; }
  }
  async sendEvent(c,type,body) {
    if(!c || this.conn!==c || !c.active) throw new Error("Нет подключения к комнате.");
    // Only the two Watch Together protocols use plaintext, never chat messages.
    if (!timelineTypes.includes(type)) throw new Error("Недопустимый тип события.");
    const ack=await this.request(c,CLIENT+"/rooms/"+segment(c.room)+"/send/"+segment(type)+"/"+crypto.randomUUID(),"PUT",body);
    if(!ack?.event_id || this.conn!==c) throw new Error("Нет подтверждения от Matrix.");
    return {...ack,room_id:c.room};
  }
  send(body) {
    return this.sendEvent(this.conn,EVENT_TYPE,{v:1,widget:this.params.widget,client:this.client,...body});
  }
  receive(event,history=false) {
    if(event?.type===PRESENCE_TYPE) {this.viewers?.receive(event); return;}
    if (!event || event.type !== EVENT_TYPE || event.state_key !== undefined
        || (event.room_id && event.room_id !== this.params.room)) return;
    const c = event.content;
    if (c?.v !== 1 || c.widget !== this.params.widget || typeof c.client !== "string" || c.client.length>128) return;
    if (event.event_id) {
      if (this.seen.has(event.event_id)) return;
      this.seen.add(event.event_id);
      if (this.seen.size>512) this.seen.delete(this.seen.values().next().value);
    }
    if (c.kind==="hello") {
      if (history || c.client===this.client || !this.writable || (!this.committed.queue.length && !this.committed.history?.length && !this.committed.floor)) return;
      const conn=this.conn;
      if (conn.responseTimer || Date.now()-(conn.lastResponse||0)<1500) return;
      conn.responseTimer = setTimeout(()=>{
        conn.responseTimer = null;
        if (this.conn!==conn || !this.writable) return;
        conn.lastResponse = Date.now();
        this.send({kind:"sync", state:this.committed}).catch(()=>{});
      },160+Math.random()*800);
      return;
    }
    if (c.kind!=="sync" && c.kind!=="update") return;
    const snapshot = decode(c.state);
    if (!snapshot) return;
    this.committed = merge(this.committed,snapshot);
    if (!history && this.conn?.responseTimer && JSON.stringify(snapshot)===JSON.stringify(this.committed)) {
      clearTimeout(this.conn.responseTimer);
      this.conn.responseTimer=null;
    }
  }
  reconcile() {
    this.state = this.pending.reduce(merge,this.committed);
    this.render(this.state);
  }
  apply(fn) {
    if (!this.writable) { this.notify("Сначала подключись к комнате."); return false; }
    const next = fn(this.state);
    if (next === this.state) return false;
    if (!this.embedded) {
      this.committed = next;
      this.reconcile();
      return true;
    }
    this.pending.push(next);
    this.reconcile();
    if (this.pending.length===1) void this.flush(this.conn);
    return true;
  }
  async flush(c) {
    while (this.conn===c && this.pending.length) {
      const proposed = merge(this.committed,this.pending[0]);
      try {
        await this.send({kind:"update",state:proposed});
        if(this.conn!==c) return;
        this.committed = merge(this.committed,proposed);
        this.pending.shift();
      } catch {
        if(this.conn!==c) return;
        this.pending.length = 0;
        this.notify("Matrix не подтвердил изменение. Проверь сеть и права в комнате.");
      }
      this.reconcile();
    }
  }
}

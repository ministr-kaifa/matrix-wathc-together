import { Viewers, PRESENCE_TYPE } from "./viewers.js";
import { EVENT_TYPE, decode, empty, merge } from "./model.js";

export const MATRIX_ORIGIN = "https://zverevo.bazagon.link";
const MEMBER = "m.room.member";
const timelineTypes = [EVENT_TYPE, PRESENCE_TYPE];
const roomId = value => typeof value === "string" && /^![^\s\\/?#%\u0000-\u001f]{1,511}$/.test(value);
const userId = value => typeof value === "string" && /^@[^:\s\\/?#\u0000-\u001f]+:[^\s\\/?#\u0000-\u001f]+$/.test(value);
const segment = encodeURIComponent;
const query = values => "?" + new URLSearchParams(values);

export function trustedOrigin(value) {
  if (value == null) return MATRIX_ORIGIN;
  return value === MATRIX_ORIGIN || value === MATRIX_ORIGIN + "/" ? MATRIX_ORIGIN : null;
}

// A token pasted into an older version belongs to a different device. Never
// import it into Rust crypto or revoke the user's Element session remotely.
function discardLegacy(user) {
  try {
    for (const key of Object.keys(localStorage)) {
      if (!key.startsWith("watch-together:matrix:v1:")) continue;
      try {
        if (JSON.parse(localStorage.getItem(key))?.user === user) localStorage.removeItem(key);
      } catch { /* Leave unreadable records alone. */ }
    }
  } catch { /* Session persistence is handled by the shared runtime. */ }
}

async function openSession(options) {
  const { openMatrixSession } = await import("./matrix/session.js");
  return openMatrixSession(options);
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
  constructor(params, {render,status,notify,viewers,onConnection}, open=openSession) {
    this.initial = params;
    this.params = {...params};
    this.open = open;
    this.render = render;
    this.status = status;
    this.notify = notify;
    this.renderViewers = viewers;
    this.onConnection = onConnection;
    this.embedded = Boolean(params.room);
    this.ready = !this.embedded;
    status(this.embedded?"waiting":"local","");
    window.addEventListener("offline",()=>{this.online=false; this.viewers?.check(); if(this.conn?.active) this.status("error","Без сети"); this.render(this.state);});
    window.addEventListener("online",()=>{this.online=true; this.wake(); this.render(this.state);});
    window.addEventListener("pageshow",()=>this.wake());
    document.addEventListener("visibilitychange",()=>{if(!document.hidden) this.wake();});
  }
  get writable() { return this.ready && (!this.embedded || (this.online && this.conn?.active)); }
  async login(enteredRoom) {
    const room=String(this.initial.room || enteredRoom || "").trim();
    const origin=trustedOrigin(this.initial.base);
    if (!origin) throw new Error("Ссылка указывает на недоверенный сервер Matrix.");
    if (!roomId(room)) throw new Error("Укажи ID комнаты Matrix, начинающийся с !.");
    if (this.initial.user && !userId(this.initial.user)) throw new Error("Неверный ID пользователя Matrix.");
    if (this.conn) throw new Error("Подключение уже открыто.");
    const c={room,active:false,failed:0,backlog:[]};
    this.conn=c;
    try {
      // The SDK handles membership checks, /sync, crypto storage and the final
      // wire format. Even a failed encrypted send must never go through REST here.
      c.channel=await this.open({
        baseUrl:origin,roomId:room,userId:this.initial.user || "",types:[...timelineTypes],
        onLogout:error=>{
          if(this.conn===c) this.disconnect(error?.message||"Сеанс завершён. Войди снова.");
        },
        onEvent:event=>{
          if(this.conn!==c) return;
          if (!c.active) {
            if(c.backlog.length>=512) c.backlog.shift();
            c.backlog.push(event);
            return;
          }
          this.receive(event);
          if(this.ready && event?.type===EVENT_TYPE) this.reconcile();
        },
      });
      if (this.conn!==c) { c.channel.close(); return; }
      const user=c.channel.userId;
      if (!userId(user) || (this.initial.user && this.initial.user!==user))
        throw new Error("Выбран другой аккаунт Matrix.");
      if (c.channel.roomId!==room || typeof c.channel.encrypted!=="boolean")
        throw new Error("Не удалось проверить комнату Matrix.");
      discardLegacy(user);
      this.params={...this.initial,room,user,widget:this.initial.widget||"watch-together"};
      this.embedded=true;
      this.ready=false;
      this.client=crypto.randomUUID();
      this.online=navigator.onLine;
      this.state=empty();
      this.committed=empty();
      this.pending=[];
      this.seen.clear();
      c.active=true;
      this.status("waiting","Подключение…");
      this.onConnection?.(true);
      this.api=this.viewerApi(c);
      this.viewers=new Viewers(this,this.renderViewers);
      this.viewers.start();
      for(const event of c.backlog) this.receive(event,true);
      c.backlog.length=0;
      this.render(this.state);
      void this.refresh(c);
    } catch (err) {
      if (this.conn!==c) return;
      this.disconnect();
      if (err?.status===401) throw new Error("Сеанс истёк. Войди снова.");
      if (err?.status===403 || err?.status===404) throw new Error("Нет доступа к этой комнате Matrix.");
      if (err instanceof TypeError) throw new Error("Не удалось подключиться к Matrix.");
      throw err;
    }
  }
  async verify() {
    if (!this.conn?.active) throw new Error("Нет подключения к комнате.");
    return this.conn.channel.verify();
  }
  async logout() {
    const c=this.conn;
    if (!c?.active) return;
    this.disconnect("",false);
    try { await c.channel.logout(); }
    finally { c.channel.close(); }
  }
  disconnect(error,close=true) {
    const c=this.conn;
    this.conn=null;
    if(c) {
      this.viewers?.stop();
      c.active=false;
      clearTimeout(c.timer);
      clearTimeout(c.responseTimer);
      if (close) c.channel?.close();
    }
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
  viewerApi(c) {
    const user=this.params.user;
    const get=async path=>{
      if(this.conn!==c || !c.active) throw new Error("Сеанс закрыт.");
      const res=await c.channel.request(path);
      if(!res.ok || this.conn!==c) throw new Error("Не удалось получить профиль.");
      return res;
    };
    return {
      requestCapabilityToSendEvent(){},requestCapabilityToReceiveEvent(){},requestCapabilityToReceiveState(){},requestCapability(){},on(){},
      hasCapability:()=>true,
      readStateEvents:async()=>{
        const res=await get("/_matrix/client/v3/rooms/"+segment(c.room)+"/state/"+MEMBER+"/"+segment(user));
        return [{type:MEMBER,state_key:user,room_id:c.room,content:await res.json()}];
      },
      sendRoomEvent:(type,body)=>this.sendEvent(c,type,body),
      readRoomEvents:(type,limit)=>this.history(c,[type],limit,1),
      downloadFile:async uri=>{
        const parts=uri.slice(6).split("/");
        const path="/_matrix/client/v1/media/thumbnail/"+parts.map(segment).join("/")+
          query({width:72,height:72,method:"crop",allow_redirect:"false",allow_remote:"true"});
        const res=await get(path);
        if(Number(res.headers.get("content-length"))>2*1024*1024) throw new Error("Изображение слишком большое.");
        return {file:await res.blob()};
      },
    };
  }
  async history(c,eventTypes=timelineTypes,limit=75,pages=4) {
    const out=[];
    let from;
    for(let i=0;i<pages && this.conn===c && c.active;i++) {
      const response=await c.channel.history({limit,from});
      if(!Array.isArray(response.chunk)) throw new Error("Ошибка истории Matrix.");
      for(const e of response.chunk) {
        if (eventTypes.includes(e?.type) && (!e.room_id || e.room_id===c.room)) out.push(e);
      }
      // A page may contain only unrelated encrypted messages. Continue from
      // the server cursor rather than interpreting an empty filtered page as EOF.
      if(!response.end || response.end===from) break;
      from=response.end;
    }
    return out;
  }
  wake() {
    const c=this.conn;
    if (c?.active && this.online && !c.refreshing) {
      clearTimeout(c.timer);
      void this.refresh(c);
    }
  }
  async refresh(c) {
    if(c.refreshing || !c.active || !this.online) return;
    c.refreshing=true;
    const first=!this.ready;
    try {
      const previous=await this.history(c,timelineTypes,75,first?4:1);
      if(this.conn!==c) return;
      for(const e of previous.reverse()) this.receive(e,true);
      this.ready=true;
      this.viewers?.check();
      this.reconcile();
      c.failed=0;
      this.status("room",c.channel.encrypted?"В комнате · E2EE":"В комнате");
      if(first) this.send({kind:"hello"}).catch(()=>{});
    } catch(err) {
      if(this.conn!==c || !c.active) return;
      if(err?.status===401 || err?.status===403) {this.disconnect("Нет доступа к комнате Matrix."); return;}
      this.status("error","Переподключение…");
      const delay=Math.max(Math.min(err?.retryAfter||0,60000),Math.min(15000,1000*2**Math.min(c.failed++,4)));
      if(this.online) c.timer=setTimeout(()=>this.wake(),delay);
    } finally { c.refreshing=false; }
  }
  async sendEvent(c,type,body) {
    if(!c || this.conn!==c || !c.active) throw new Error("Нет подключения к комнате.");
    if(!timelineTypes.includes(type)) throw new Error("Недопустимый тип события.");
    const ack=await c.channel.send(type,body,crypto.randomUUID());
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

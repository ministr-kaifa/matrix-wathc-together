import { Viewers } from "./viewers.js";
import { WidgetApi } from "matrix-widget-api";
import { EVENT_TYPE, decode, empty, merge } from "./model.js";

function webOrigin(raw) {
  if (!raw) return null;
  try {
    const u = new URL(raw);
    if (u.protocol === "https:" || u.protocol === "http:") return u.origin;
  } catch { /* Element Desktop may have an opaque origin */ }
  return null;
}

function establishApi(params) {
  let origin = webOrigin(params.parent) || webOrigin(document.referrer);
  const api = new WidgetApi(params.widget, origin || "*");
  // SDK 1.20 checks widgetId, not WindowProxy. Reject messages from child
  // players, popups and siblings even if they can guess a widgetId.
  window.addEventListener("message", e=>{
    if (!["toWidget","fromWidget"].includes(e.data?.api)) return;
    if (e.source !== window.parent || (origin && e.origin !== origin)) {
      e.stopImmediatePropagation();
      return;
    }
    if (!origin && e.data.widgetId === params.widget) {
      origin = e.origin;
      if (webOrigin(origin)) api.transport.targetOrigin = origin;
    }
  },true);
  api.requestCapabilityToSendEvent(EVENT_TYPE);
  api.requestCapabilityToReceiveEvent(EVENT_TYPE);
  return api;
}

export class Session {
  state = empty();
  committed = empty();
  pending = [];
  ready = false;
  online = navigator.onLine;
  historyBusy = false;
  seen = new Set();
  client = crypto.randomUUID();
  constructor(params, {render,status,notify,viewers}) {
    this.params = params;
    this.render = render;
    this.status = status;
    this.notify = notify;
    this.embedded = window.parent !== window.self && Boolean(params.widget);
    if (!this.embedded) {
      this.ready = true;
      status("local", "Личный просмотр");
      return;
    }
    status("waiting","Подключение…");
    this.api = establishApi(params);
    if (typeof viewers==="function") this.viewers = new Viewers(this,viewers);
    this.api.on("action:send_event", e=>{
      e.preventDefault();
      this.api.transport.reply(e.detail,{});
      this.viewers?.receive(e.detail.data);
      if (this.ready) this.consume(e.detail.data);
    });
    this.api.on("action:theme_change", e=>{
      e.preventDefault();
      this.api.transport.reply(e.detail,{});
    });
    this.api.once("ready",()=>this.onReady());
    this.waitTimer = setTimeout(()=>{
      if (!this.ready) status("error","Нет связи с Element","Разреши виджету доступ в Element или перезагрузи его.");
    },15000);
    this.api.start();
    if (new URL(location.href).searchParams.get("waitForIframeLoad") === "false") {
      window.addEventListener("load",()=>this.api.sendContentLoaded().catch(()=>{}),{once:true});
    }
    window.addEventListener("offline",()=>{
      this.online = false;
      this.viewers?.check();
      status("error","Без сети","После подключения очередь обновится автоматически.");
      render(this.state);
    });
    window.addEventListener("online",()=>{
      this.online = true;
      this.viewers?.check();
      if (this.ready) this.refresh(true);
    });
    document.addEventListener("visibilitychange",()=>{
      if (!document.hidden && this.ready && this.online) this.refresh(false);
    });
  }
  get writable() { return this.ready && (!this.embedded || this.online); }
  async onReady() {
    clearTimeout(this.waitTimer);
    const allowed = ["send","receive"].every(d=>this.api.hasCapability("org.matrix.msc2762."+d+".event:"+EVENT_TYPE));
    if (!allowed) {
      this.status("error","Нет разрешений","В Element разреши чтение и отправку событий Watch Together, затем перезагрузи виджет.");
      return;
    }
    this.ready = true;
    this.viewers?.start();
    await this.refresh(true);
  }
  async refresh(askPeer) {
    if (this.historyBusy || !this.online) return;
    this.historyBusy = true;
    try {
      // No room_ids and no timeline:<id>: only the room containing this widget.
      const events = await this.api.readRoomEvents(EVENT_TYPE,50);
      if (Array.isArray(events)) {
        for (const event of events) this.consume(event,true);
        this.reconcile();
      }
      if (this.online) this.status("room","В комнате");
    } catch {
      if (this.online) this.status("limited","Без истории","Клиент не передал историю. Очередь можно получить от активных участников.");
      askPeer = true;
    } finally {
      this.historyBusy = false;
      this.render(this.state);
    }
    // Element may expose only the loaded slice of the timeline.
    if (askPeer && this.online && Date.now()-(this.lastHello||0)>4000) {
      this.lastHello = Date.now();
      this.send({kind:"hello"}).catch(()=>{
        this.status("error","Не удалось отправить","Проверь сеть и разрешение на отправку событий в этой комнате.");
      });
    }
  }
  async send(body) {
    const ack = await this.api.sendRoomEvent(EVENT_TYPE, {
      v:1, widget:this.params.widget, client:this.client, ...body,
    });
    if (!ack?.event_id || (this.params.room && ack.room_id && ack.room_id !== this.params.room)) {
      throw new Error("Нет подтверждения от Matrix.");
    }
  }
  consume(event, history=false) {
    if (!event || event.type !== EVENT_TYPE || event.state_key !== undefined
        || (this.params.room && event.room_id && event.room_id !== this.params.room)) return;
    const c = event.content;
    if (c?.v !== 1 || c.widget !== this.params.widget || typeof c.client !== "string" || c.client.length>128) return;
    if (event.event_id) {
      if (this.seen.has(event.event_id)) return;
      this.seen.add(event.event_id);
      if (this.seen.size>512) this.seen.delete(this.seen.values().next().value);
    }
    if (c.kind==="hello") {
      if (history || c.client===this.client || !this.writable || (!this.committed.queue.length && !this.committed.history?.length && !this.committed.floor)) return;
      if (this.responseTimer || Date.now()-(this.lastResponse||0)<1500) return;
      this.responseTimer = setTimeout(()=>{
        this.responseTimer = null;
        if (!this.writable) return;
        this.lastResponse = Date.now();
        this.send({kind:"sync", state:this.committed}).catch(()=>{});
      },160+Math.random()*800);
      return;
    }
    if (c.kind!=="sync" && c.kind!=="update") return;
    const snapshot = decode(c.state);
    if (!snapshot) return;
    this.committed = merge(this.committed,snapshot);
    if (!history) {
      if (this.responseTimer && JSON.stringify(snapshot)===JSON.stringify(this.committed)) {
        clearTimeout(this.responseTimer);
        this.responseTimer = null;
      }
      this.reconcile();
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
    if (this.pending.length===1) void this.flush();
    return true;
  }
  async flush() {
    while (this.pending.length) {
      const proposed = merge(this.committed,this.pending[0]);
      try {
        await this.send({kind:"update",state:proposed});
        this.committed = merge(this.committed,proposed);
        this.pending.shift();
        if (this.online) this.status("room","В комнате");
      } catch {
        this.pending.length = 0;
        this.notify("Matrix не подтвердил изменение. Проверь сеть и права в комнате.");
        if (this.online) void this.refresh(false);
      }
      this.reconcile();
    }
  }
}

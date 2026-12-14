// Presence is not membership. The room client authenticates event.sender; neither
// the participant ID nor an arbitrary image URL is accepted from a pulse payload.
export const PRESENCE_TYPE = "io.github.ministr_kaifa.watch_together.presence.v1";
export const DOWNLOAD_CAP = "org.matrix.msc4039.download_file";
export const TTL = 105000;
const PULSE = 45000;
const MEMBER = "m.room.member";
const validUser = id => typeof id === "string" && id.length<=512 && /^@[^:\s\u0000-\u001f]+:[^\s\u0000-\u001f]+$/.test(id);
const sameRoom = (event,params) => !params.room || !event.room_id || event.room_id===params.room;
const validClient = id=>typeof id==="string" && /^[a-zA-Z0-9_-]{1,100}$/.test(id);

export function safeMxc(value) {
  if (typeof value !== "string" || value.length>512) return null;
  const m = /^mxc:\/\/([a-z0-9](?:[a-z0-9.-]*[a-z0-9])?|\[[a-f0-9:]+\])(?::([1-9]\d{0,4}))?\/([a-zA-Z0-9_-]{1,255})$/i.exec(value);
  return m && !m[1].includes("..") && (!m[2] || Number(m[2])<=65535) ? value : null;
}
function cleanName(value) {
  if (typeof value!=="string") return "";
  return [...value.slice(0,320).replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, "").trim()].slice(0,72).join("");
}
export function initials(name) {
  const words = name.split(/[.\s_-]+/).filter(Boolean);
  return (words.slice(0,2).map(s=>[...s][0]).join("") || [...name][0] || "?").toLocaleUpperCase();
}
function profile(data) {
  const name=cleanName(data?.displayname);
  const mxc=safeMxc(data?.avatar_url);
  return {...(name && {displayname:name}), ...(mxc && {avatar_url:mxc})};
}

function validPulse(e,params) {
  const c=e?.content;
  return e?.type===PRESENCE_TYPE && sameRoom(e,params) && e.state_key===undefined && validUser(e.sender)
    && c?.v===1 && c.widget===params.widget && validClient(c.client)
    && ["join","here","gone"].includes(c.kind) && Number.isSafeInteger(c.seq) && c.seq>0;
}
function person(p,params) {
  const name=p.displayname || cleanName(p.id.slice(1).split(":")[0]) || p.id;
  return {id:p.id,name,initials:initials(name),self:p.id===params.user,mxc:p.avatar_url || null};
}

// Keep leave tombstones for a lease to ignore delayed delivery. Two tabs by
// one account have separate leases but occupy only one position in the UI.
export class Roster {
  sessions = new Map();
  constructor(params) { this.params=params; }
  observe(e, now=Date.now()) {
    if (!validPulse(e,this.params)) return false;
    const c=e.content;
    const age = Number.isFinite(e.unsigned?.age) ? e.unsigned.age
      : Number.isSafeInteger(e.origin_server_ts) ? now-e.origin_server_ts : 0;
    if (age>=TTL) return false;
    this.prune(now);
    const key=e.sender+"\n"+c.client;
    const prev=this.sessions.get(key);
    if ((prev && prev.seq>=c.seq) || (!prev && this.sessions.size>=512)) return false;
    const present=c.kind!=="gone";
    this.sessions.set(key, {
      id:e.sender, seq:c.seq, present, expires:now+TTL-Math.max(0,age),
      ...profile(present ? c.profile : null),
    });
    return true;
  }
  prune(now=Date.now()) {
    let changed=false;
    for (const [k,p] of this.sessions) {
      if (p.expires<=now) { this.sessions.delete(k); changed=true; }
    }
    return changed;
  }
  list(now=Date.now()) {
    this.prune(now);
    const users = new Map();
    for (const p of this.sessions.values()) {
      if (!p.present) continue;
      const previous=users.get(p.id);
      if (!previous || p.expires>previous.expires) users.set(p.id,p);
    }
    return [...users.values()].map(p=>person(p,this.params)).sort((a,b)=>Number(b.self)-Number(a.self) || a.id.localeCompare(b.id));
  }
}

// Never turn MXC into a third-party HTTP URL or expose the client's credentials.
// Decode only bounded raster files and create a small, metadata-free local image.
export async function thumbnail(file) {
  if (!file || (!(file instanceof Blob) && !(file instanceof ArrayBuffer) && !ArrayBuffer.isView(file))) return null;
  const blob = file instanceof Blob ? file : new Blob([file]);
  if (blob.size>2048*1024 || blob.size<12) return null;
  const h=new Uint8Array(await blob.slice(0,12).arrayBuffer());
  const text=String.fromCharCode(...h);
  const type = text.startsWith("\x89PNG\r\n\x1a\n") ? "image/png"
    : h[0]===255 && h[1]===216 && h[2]===255 ? "image/jpeg"
    : text.startsWith("RIFF") && text.slice(8)==="WEBP" ? "image/webp"
    : /^GIF8[79]a/.test(text) ? "image/gif" : "";
  if (!type || typeof createImageBitmap!=="function") return null;
  const bitmap=await createImageBitmap(blob.slice(0,blob.size,type),{resizeWidth:72,resizeHeight:72});
  try {
    const canvas=document.createElement("canvas");
    canvas.width=canvas.height=72;
    canvas.getContext("2d").drawImage(bitmap,0,0,72,72);
    return canvas.toDataURL("image/png");
  } finally { bitmap.close(); }
}

export class Viewers {
  profile = {};
  active = false;
  started = false;
  hostVisible = true;
  seq = 0;
  images = new Map();
  authors = new Map();
  downloads = 0;
  lastSent = 0;
  constructor(session,render) {
    this.session=session;
    this.api=session.api;
    this.params=session.params;
    this.roster=new Roster(this.params);
    this.render=render;
    this.api.requestCapabilityToSendEvent(PRESENCE_TYPE);
    this.api.requestCapabilityToReceiveEvent(PRESENCE_TYPE);
    if (validUser(this.params.user)) {
      // Only our own member state, never the room's member list or a directory search.
      this.api.requestCapabilityToReceiveState(MEMBER,this.params.user);
    }
    this.api.requestCapability(DOWNLOAD_CAP);
    this.api.on("action:update_state",e=>{
      e.preventDefault();
      this.api.transport.reply(e.detail,{});
      const updates=e.detail.data?.state;
      if (Array.isArray(updates)) for (const state of updates) this.member(state);
    });
    this.api.on("action:visibility",e=>{
      const visible=e.detail.data?.visible ?? e.detail.visible;
      if (typeof visible==="boolean") { this.hostVisible=visible; this.check(); }
    });
  }
  start() {
    this.enabled=["send","receive"].every(d=>this.api.hasCapability("org.matrix.msc2762."+d+".event:"+PRESENCE_TYPE));
    if (!this.enabled) return;
    this.started=true;
    this.canDownload=this.api.hasCapability(DOWNLOAD_CAP);
    if (validUser(this.params.user) && this.api.hasCapability("org.matrix.msc2762.receive.state_event:"+MEMBER+"#"+this.params.user)) {
      // New clients supply update_state, older ones support read_events.
      this.api.readStateEvents(MEMBER,1,this.params.user).then(events=>{
        if (!this.profileReceived && Array.isArray(events)) this.member(events[0]);
      }).catch(()=>{});
    }
    this.check();
    this.timer=setInterval(()=>this.check(),5000);
    this.visibility=()=>this.check();
    this.pagehide=()=>this.leave();
    document.addEventListener("visibilitychange",this.visibility);
    window.addEventListener("pagehide",this.pagehide);
    window.addEventListener("pageshow",this.visibility);
  }
  stop() {
    this.started=false; this.active=false; this.canDownload=false;
    clearInterval(this.timer); clearTimeout(this.scheduled);
    document.removeEventListener("visibilitychange",this.visibility);
    window.removeEventListener("pagehide",this.pagehide);
    window.removeEventListener("pageshow",this.visibility);
  }
  member(e) {
    if (!e || !validUser(this.params.user) || e.type!==MEMBER ||
        e.state_key!==this.params.user || !sameRoom(e,this.params) || e.content?.membership!=="join") return;
    this.profileReceived=true;
    const next=profile(e.content);
    if (JSON.stringify(this.profile)===JSON.stringify(next)) return;
    this.profile=next;
    if (this.active) this.schedule();
  }
  receive(event) {
    if (event?.type===MEMBER) return this.member(event);
    if (!this.started || !this.session.online || !this.roster.observe(event)) return;
    this.paint();
    if (event.content.kind==="join" && event.content.client!==this.session.client && this.active) this.schedule();
  }
  check() {
    if (!this.started) return;
    const visible=this.hostVisible && !document.hidden;
    const watching=this.session.writable && (visible || this.session.state.playback?.playing);
    if (!watching) {
      if (this.active) this.leave();
      if (!this.session.online && this.roster.sessions.size) {
        this.roster.sessions.clear();
        this.paint();
      }
    } else if (!this.active) {
      this.active=true;
      this.joining=true;
      this.schedule();
    } else if (Date.now()-this.lastSent>=PULSE) this.schedule();
    if (this.roster.prune()) this.paint();
  }
  schedule() {
    if (!this.active || this.scheduled) return;
    // Coalesce bursts of joins and profile updates. Joining never triggers
    // reciprocal joins, only short "here" responses.
    this.scheduled=setTimeout(()=>{
      this.scheduled=null;
      if (!this.active || !this.session.writable) return;
      this.announce(this.joining?"join":"here");
      this.joining=false;
    },Math.max(150+Math.random()*500,this.lastSent+2300-Date.now()));
  }
  leave() {
    if (!this.active) return;
    this.active=false;
    clearTimeout(this.scheduled);
    this.scheduled=null;
    if (this.session.writable) this.announce("gone");
  }
  async announce(kind) {
    this.lastSent=Date.now();
    const body={v:1,widget:this.params.widget,client:this.session.client,kind,seq:++this.seq};
    if (kind!=="gone" && Object.keys(this.profile).length) body.profile=this.profile;
    try {
      const ack=await this.api.sendRoomEvent(PRESENCE_TYPE,body);
      // Some clients do not echo their own sends. Acknowledge local membership
      // only upon an actual successful send, never just from the room roster.
      if (ack?.event_id && this.session.online && validUser(this.params.user) &&
          this.roster.observe({type:PRESENCE_TYPE,sender:this.params.user,room_id:ack.room_id,content:body})) this.paint();
    } catch { /* Optional presence must not disable transport controls. */ }
  }
  watchAuthors(ids) {
    if (!this.started) return;
    // Keep only identities still referenced by queue/history (30 + 12 rows).
    this.authors=new Map(ids.filter(validUser).map(id=>[id,this.authors.get(id)]));
    this.paint();
    if (this.checkedAuthors || ![...this.authors.values()].some(p=>!p)) return;
    this.checkedAuthors=true;
    // One bounded, optional read using the existing presence permission. Only
    // the sender's own profile is trusted; a past pulse never adds a viewer.
    this.api.readRoomEvents(PRESENCE_TYPE,50).then(events=>{
      if (!Array.isArray(events)) return;
      const recent=new Map();
      for (const e of events.slice(0,50)) {
        if (!validPulse(e,this.params) || e.content.kind==="gone" || !this.authors.has(e.sender)
            || this.authors.get(e.sender) || !Number.isSafeInteger(e.origin_server_ts)) continue;
        if (!recent.has(e.sender) || recent.get(e.sender).origin_server_ts<e.origin_server_ts) recent.set(e.sender,e);
      }
      for (const [id,e] of recent) this.authors.set(id,person({id,...profile(e.content.profile)},this.params));
      this.paint();
    }).catch(()=>{});
  }
  paint() {
    if (!this.started) return;
    const data=this.roster.list();
    for (const p of data) if (this.authors.has(p.id)) this.authors.set(p.id,p);
    const authors=[...this.authors.values()].filter(Boolean);
    const needed=new Set([...data,...authors].map(p=>p.mxc).filter(Boolean));
    for (const uri of this.images.keys()) if (!needed.has(uri)) this.images.delete(uri);
    const display=({mxc,...row})=>({...row,avatar:this.images.get(mxc)||null});
    const list=data.map(display), bylines=authors.map(display);
    const changed=(a,b)=>a?.length!==b.length || b.some((v,i)=>{
      const old=a[i];
      return v.id!==old.id || v.name!==old.name || v.avatar!==old.avatar || v.self!==old.self;
    });
    if (changed(this.last,list) || changed(this.lastAuthors,bylines)) {
      this.last=list;
      this.lastAuthors=bylines;
      this.render(list,bylines);
    }
    if (!this.canDownload) return;
    for (const uri of needed) {
      if (this.downloads>=2 || this.images.size>=48) break;
      if (this.images.has(uri)) continue;
      this.images.set(uri,null);
      this.downloads++;
      this.api.downloadFile(uri).then(r=>thumbnail(r.file)).then(url=>{
        if (url && this.images.has(uri)) this.images.set(uri,url);
      }).catch(()=>{}).finally(()=>{ this.downloads--; this.paint(); });
    }
  }
}

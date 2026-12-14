import { position } from "./model.js";

const youtubeOrigin = "https://www.youtube-nocookie.com";

function youtubeFrame(node,id,handlers) {
  const iframe=document.createElement("iframe");
  iframe.title="YouTube";
  // A direct cross-origin frame keeps YouTube away from Matrix storage while
  // letting the player initialize its own origin (including Cache Storage).
  iframe.setAttribute("sandbox","allow-scripts allow-same-origin allow-presentation");
  iframe.allow="autoplay; fullscreen; picture-in-picture; encrypted-media";
  iframe.allowFullscreen=true;
  iframe.referrerPolicy="strict-origin-when-cross-origin";
  const channel="wt-"+crypto.randomUUID();
  iframe.id=channel;
  const url=new URL("/embed/"+id,youtubeOrigin);
  url.search=new URLSearchParams({enablejsapi:"1",origin:location.origin,playsinline:"1",controls:"1",rel:"0",autoplay:"0"});
  iframe.src=url.href;
  let sample={time:0,duration:0,state:-1}, ready=false, handshake;
  const post=message=>iframe.contentWindow?.postMessage(JSON.stringify({...message,id:channel,channel:"widget"}),youtubeOrigin);
  const command=(func,...args)=>post({event:"command",func,args});
  const listen=()=>post({event:"listening"});
  const change=state=>{
    if(![-1,0,1,2,3,5].includes(state)||state===sample.state) return;
    sample.state=state;
    if(ready) handlers.state(state);
  };
  const receive=e=>{
    if(e.source!==iframe.contentWindow||e.origin!==youtubeOrigin||typeof e.data!=="string") return;
    let data;
    try{data=JSON.parse(e.data);}catch{return;}
    if(data?.id!==channel||data.channel!=="widget") return;
    const {event,info}=data;
    if(event==="initialDelivery"||event==="infoDelivery") {
      if(Number.isFinite(info?.currentTime)) sample.time=Math.max(0,info.currentTime);
      if(Number.isFinite(info?.duration)) sample.duration=Math.max(0,info.duration);
      if(Number.isInteger(info?.playerState)) change(info.playerState);
    } else if(event==="onReady"&&!ready) {
      ready=true;
      clearInterval(handshake);
      for(const type of ["onStateChange","onError","onAutoplayBlocked"]) command("addEventListener",type);
      handlers.ready();
    } else if(event==="onError"&&Number.isInteger(info)) handlers.error(info);
    else if(event==="onAutoplayBlocked"&&ready) handlers.blocked();
    else if(event==="onStateChange"&&ready) change(info);
  };
  window.addEventListener("message",receive);
  iframe.addEventListener("load",()=>{if(!ready)listen();});
  node.append(iframe);
  handshake=setInterval(listen,250);
  return {
    destroy(){clearInterval(handshake);window.removeEventListener("message",receive);iframe.remove();},
    getCurrentTime:()=>sample.time,getDuration:()=>sample.duration,getPlayerState:()=>sample.state,
    playVideo:()=>command("playVideo"),pauseVideo:()=>command("pauseVideo"),
    seekTo:value=>command("seekTo",value,true),setVolume:value=>command("setVolume",value),
    mute:()=>command("mute"),unMute:()=>command("unMute"),
  };
}

export class Player {
  constructor(node, handlers) {
    this.node = node;
    this.h = handlers;
    this.serial = 0;
    this.volume = .7;
  }
  close() {
    this.serial++;
    this.loaded = false;
    this.pending = null;
    this.pb = null;
    this.sample = null;
    this.blocked = false;
    clearTimeout(this.fallback);
    clearTimeout(this.userCheck);
    if (this.video) {
      this.video.pause();
      this.video.removeAttribute("src");
      this.video.load();
      this.video = null;
    }
    this.yt?.destroy?.();
    this.yt = null;
    this.node.replaceChildren();
    this.h.blocked(false);
  }
  load(item) {
    this.close();
    const serial = this.serial;
    const valid = () => serial === this.serial;
    const ready = () => {
      if (!valid()) return;
      clearTimeout(this.fallback);
      this.loaded = true;
      this.setVolume(this.volume);
      this.h.ready();
    };
    const fail = text => {
      if (!valid()) return;
      this.close();
      this.h.error(text);
    };
    this.fallback = setTimeout(()=>fail("Источник не отвечает. Проверь ссылку или выбери другое видео."),30000);
    if (item.kind==="file") {
      const v = this.video = document.createElement("video");
      v.preload = "auto";
      v.playsInline = true;
      v.setAttribute("aria-label",item.title);
      v.onloadedmetadata = ready;
      v.onerror = ()=>fail("Проверь доступность файла и его формат. Страница с видео не подходит.");
      v.onended = ()=>{ if (valid()) this.h.ended(); };
      v.onclick = ()=>{ if (valid() && this.loaded) this.h.toggle(); };
      v.onplaying = ()=>{ if (valid()) this.unblock(); };
      this.node.append(v);
      v.src = item.url;
    } else {
      if(!/^[a-zA-Z0-9_-]{11}$/.test(item.id||"")) { fail("Некорректная ссылка YouTube."); return; }
      this.yt=youtubeFrame(this.node,item.id,{
        ready,
        error:code=>fail(code===101 || code===150 ? "Автор запретил встраивание этого ролика." : code===153 ? "YouTube требует открыть плеер в браузере." : "YouTube не может воспроизвести видео (код "+code+")."),
        blocked:()=>{if(valid() && this.pb?.playing) this.block();},
        state:code=>{if(valid() && this.loaded && !document.hidden) this.youtubeState(code);},
      });
    }
  }
  block() {
    this.blocked = true;
    this.h.blocked(true);
  }
  unblock() {
    this.blocked = false;
    this.h.blocked(false);
  }
  get time() {
    const s = this.video ? this.video.currentTime : this.yt?.getCurrentTime?.();
    return Number.isFinite(s) ? Math.max(0,s*1000) : 0;
  }
  get duration() {
    const s = this.video ? this.video.duration : this.yt?.getDuration?.();
    return Number.isFinite(s) ? Math.max(0,s*1000) : 0;
  }
  setVolume(level) {
    this.volume = level;
    if (!this.loaded) return;
    if (this.video) {
      this.video.muted = !level;
      try {
        this.video.volume = level;
        if (level && Math.abs(this.video.volume-level)>.02) this.h.deviceVolume();
      } catch { this.h.deviceVolume(); }
    } else {
      this.yt.setVolume(Math.round(level*100));
      if (level) this.yt.unMute();
      else this.yt.mute();
    }
  }
  setPosition(ms) {
    const seconds = Math.min(ms, this.duration || ms)/1000;
    if (this.video) this.video.currentTime = seconds;
    else this.yt?.seekTo(seconds,true);
    this.seekGuard = Date.now()+1200;
    this.sample = null;
  }
  sync(pb, force=false) {
    if (!this.loaded || !pb || (!force && this.pb?.rev===pb.rev)) return;
    const previous = this.pb;
    this.pb = pb;
    const ms = position(pb);
    if (this.duration && ms>=this.duration && pb.playing) {
      this.h.ended();
      return;
    }
    this.guard = Date.now()+650;
    this.sample = null;
    if (Math.abs(ms-this.time)>250 || (previous?.id===pb.id && !pb.playing && previous.playing)) this.setPosition(ms);
    if (pb.playing) {
      if (this.video) {
        const serial = this.serial;
        this.video.play().catch(e=>{
          if (e.name!=="AbortError" && this.serial===serial && this.pb?.playing) this.block();
        });
      } else {
        this.yt.playVideo();
      }
    } else {
      this.unblock();
      if (this.video) this.video.pause();
      else if (this.yt.getPlayerState()===1 || this.yt.getPlayerState()===3 || ms>250) this.yt.pauseVideo();
    }
  }
  youtubeState(code) {
    if (code===0 && this.pb?.playing) { this.h.ended(); return; }
    if (code===1) this.unblock();
    clearTimeout(this.userCheck);
    if (![1,2].includes(code) || !this.pb) return;
    const playing = code===1;
    const expected = this.pb.rev;
    if (this.pb.playing===playing || (!playing && this.blocked)) return;
    // Wait out buffering, seeks, and state-change callbacks caused by the SDK.
    this.userCheck = setTimeout(()=>{
      if (document.hidden || !this.loaded || this.pb?.rev!==expected || this.yt?.getPlayerState()!==code || this.blocked) return;
      this.h.control(playing,this.time);
    },Math.max(180,this.guard-Date.now()));
  }
  tick() {
    if (!this.loaded || !this.pb || this.blocked || document.hidden) return;
    const now = Date.now(), actual = this.time, desired = position(this.pb,now);
    if (now < this.guard || now < this.seekGuard) return;
    if (this.yt) {
      const code = this.yt.getPlayerState();
      if (code!==1 && code!==2) { this.sample = null; return; }
      if ((code===1)!==this.pb.playing) return;
      const before = this.sample;
      this.sample = {actual, now};
      // A seek from the embedded YouTube controls is a discontinuity in player time.
      if (before && now-before.now<1200 && Math.abs(actual-before.actual-(code===1?now-before.now:0))>1450) {
        this.sample = null;
        this.h.control(code===1,actual);
        return;
      }
    }
    if (!this.pb.playing || document.hidden) return;
    if (this.duration && desired>=this.duration+350) { this.h.ended(); return; }
    if (Math.abs(actual-desired)>1700 && now-(this.lastCorrection||0)>5000) {
      this.lastCorrection = now;
      this.setPosition(desired);
    }
  }
}

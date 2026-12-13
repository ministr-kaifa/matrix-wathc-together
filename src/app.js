import { parseMedia, enqueue, advance, control, position, widgetParams, command } from "./model.js";
import { Session } from "./matrix.js";
import { Player } from "./player.js";

const el = id=>document.getElementById(id);
const show = (id,visible)=>el(id).hidden=!visible;
function icon(id,name,label) {
  const b = el(id);
  b.querySelector("use").setAttribute("href","#i-"+name);
  b.setAttribute("aria-label",label);
  b.title = label;
}
function slider(id) {
  const input = el(id);
  input.style.setProperty("--percent",100*Number(input.value)/Number(input.max)+"%");
}
function clock(ms) {
  let s = Math.max(0, Math.floor(ms/1000));
  const pad = x=>String(x).padStart(2,"0");
  if (s>=3600) return Math.floor(s/3600)+":"+pad(Math.floor(s/60)%60)+":"+pad(s%60);
  return Math.floor(s/60)+":"+pad(s%60);
}
let noticeTimer;
function notify(text) {
  clearTimeout(noticeTimer);
  el("toast").textContent=text;
  show("toast",true);
  noticeTimer=setTimeout(()=>show("toast",false),4500);
}
function status(kind,label,detail) {
  el("status").dataset.kind=kind;
  el("status").textContent=label;
  el("notice").textContent=detail||"";
  show("notice",Boolean(detail));
}
function message(title,text,buttonLabel,action) {
  show("poster",false);
  show("media",false);
  show("message",true);
  el("messageTitle").textContent=title;
  el("messageText").textContent=text;
  show("allow",!!buttonLabel);
  el("allow").textContent=buttonLabel||"";
  el("allow").onclick=action||null;
}

const allowed = new Set(["https://www.youtube-nocookie.com"]);
let active = null, queueKey = "", seeking = false, finishTimer, previousVolume = 70;
const titles = new Map();
const player = new Player(el("media"),{
  ready:()=>{
    show("message",false);
    show("media",true);
    player.sync(session.state.playback,true);
    controls();
  },
  error:text=>{
    message("Видео недоступно",text,"Попробовать ещё",open);
    controls();
  },
  ended:finished,
  toggle,
  control:change,
  blocked:blocked=>show("resume",blocked),
  deviceVolume:()=>show("deviceVolume",true),
});
const params = widgetParams(location.href);
const session = new Session(params,{render,status,notify});
if (session.embedded) {
  el("guideTitle").textContent = "Управление общее, звук свой";
  el("guideText").textContent = "Каждый может добавить видео, поставить на паузу или перемотать. Ссылки видны участникам комнаты.";
  show("copy",false);
  el("emptyHint").textContent = "Новые видео появятся здесь у всех";
}
if (/iP(ad|hone|od)/.test(navigator.userAgent) || (navigator.platform==="MacIntel" && navigator.maxTouchPoints>1)) {
  show("deviceVolume",true);
}

function change(playing,ms) {
  if (!session.state.playback) return;
  if (!session.apply(s=>control(s,playing,ms))) player.sync(session.state.playback,true);
}
function toggle() {
  const p = session.state.playback;
  if (!p || !session.writable) return;
  if (!player.loaded && !p.playing) return;
  change(!p.playing,player.loaded ? player.time : position(p));
}
function skip() {
  if (active) session.apply(s=>advance(s,active.id));
}
function finished() {
  if (!active || !session.state.playback?.playing || finishTimer || !session.writable) return;
  const id = active.id, rev = session.state.playback.rev;
  finishTimer = setTimeout(()=>{
    finishTimer = null;
    if (session.writable && active?.id===id && session.state.playback?.rev===rev) skip();
  },session.embedded?120+Math.random()*450:0);
}
function open() {
  if (!active) return;
  const item = parseMedia(active.url);
  player.close();
  if (!allowed.has(item.origin)) {
    message("Видео с другого сайта",item.source+" увидит твой IP-адрес. Разрешить загрузку с этого сайта до закрытия виджета?","Загрузить видео",()=>{
      allowed.add(item.origin);
      open();
    });
    return;
  }
  show("poster",false);
  show("message",false);
  show("media",true);
  player.load(item);
}
function controls() {
  const playing = session.state.playback?.playing;
  const ok = session.writable;
  el("play").disabled=!ok || (!player.loaded && !playing);
  icon("play",playing?"pause":"play",playing?"Пауза":"Воспроизвести");
  el("next").disabled=!ok || !active;
  el("submit").disabled=!ok;
  el("url").disabled=!ok;
  el("next").title=session.state.queue.length>1 ? "Следующее видео" : "Завершить просмотр";
  el("next").setAttribute("aria-label",el("next").title);
  updateTime();
}
function updateTime() {
  if (seeking) return;
  const duration = player.duration;
  const current = player.loaded ? player.time : position(session.state.playback);
  el("seek").disabled=!session.writable || !player.loaded || !duration;
  el("seek").max=duration?duration/1000:1;
  el("seek").value=duration?current/1000:0;
  slider("seek");
  el("elapsed").textContent=clock(current);
  el("duration").textContent=clock(duration);
  el("elapsed").parentElement.classList.toggle("wide",duration>=3600000);
}
function updateList(queue) {
  const key = queue.map(q=>q.id).join(",");
  if (key===queueKey) return;
  queueKey=key;
  el("count").textContent=queue.length;
  show("queueEmpty",!queue.length);
  const items = queue.map((q,i)=>{
    const media = parseMedia(q.url);
    const li = document.createElement("li"), thumbnail = document.createElement("span");
    thumbnail.className="track";
    thumbnail.textContent = String(i+1).padStart(2,"0");
    const info = document.createElement("div");
    const b = document.createElement("b"), sub = document.createElement("small");
    b.textContent = media.title;
    b.title = media.title;
    if (media.kind==="youtube") {
      const img = new Image();
      img.alt="";
      img.referrerPolicy="no-referrer";
      img.onload=()=>thumbnail.replaceChildren(img);
      img.src="https://i.ytimg.com/vi/"+media.id+"/mqdefault.jpg";
      // Optional public metadata only. URLs sent here are canonical YouTube IDs,
      // never Matrix IDs or credentials. Failure does not block the player.
      if (!titles.has(media.id)) {
        if (titles.size>=60) titles.delete(titles.keys().next().value);
        titles.set(media.id, fetch("https://www.youtube.com/oembed?format=json&url="+encodeURIComponent(media.url),{credentials:"omit",referrerPolicy:"no-referrer"})
          .then(r=>r.ok ? r.json():null).then(m=>typeof m?.title==="string" ? m.title.slice(0,150):null).catch(()=>null));
      }
      titles.get(media.id).then(name=>{ if(name) b.title=b.textContent=name; });
    }
    sub.textContent = i===0 ? "Сейчас · "+media.source : media.source;
    info.append(b,sub);
    li.append(thumbnail,info);
    return li;
  });
  el("list").replaceChildren(...items);
}
function render(state) {
  const item = state.queue[0];
  if (item?.id!==active?.id || item?.url!==active?.url) {
    clearTimeout(finishTimer);
    finishTimer=null;
    seeking=false;
    active=item||null;
    player.close();
    if (active) open();
    else {
      show("media",false);
      show("message",false);
      show("poster",true);
    }
  }
  player.sync(state.playback);
  updateList(state.queue);
  controls();
}

el("add").onsubmit=e=>{
  e.preventDefault();
  const url=el("url").value.trim();
  try {
    const next=enqueue(session.state,url);
    const media=parseMedia(url);
    allowed.add(media.origin);
    if (session.apply(()=>next)) {
      el("url").value="";
      el("url").blur();
      if (next.queue.length>1) notify("Видео добавлено в очередь");
    }
  } catch(e) { notify(e.message); el("url").focus(); }
};
el("play").onclick=toggle;
el("next").onclick=skip;
el("resume").onclick=()=>{
  player.unblock();
  player.sync(session.state.playback,true);
};
el("seek").oninput=()=>{
  seeking=true;
  slider("seek");
  el("elapsed").textContent=clock(Number(el("seek").value)*1000);
};
el("seek").onchange=()=>{
  seeking=false;
  change(session.state.playback?.playing,Number(el("seek").value)*1000);
};
el("seek").onpointercancel=()=>{ seeking=false; updateTime(); };
function volume(value) {
  el("volume").value=value;
  if (value) previousVolume=value;
  slider("volume");
  icon("mute",value?"volume":"mute",value?"Выключить звук":"Включить звук");
  el("volume").title="Моя громкость: "+value+"%";
  player.setVolume(value/100);
  try { sessionStorage.setItem("wt-volume",String(value)); } catch {}
}
el("volume").oninput=()=>volume(Number(el("volume").value));
el("mute").onclick=()=>volume(Number(el("volume").value)?0:previousVolume);
let initialVolume=70;
try {
  const v=sessionStorage.getItem("wt-volume");
  if (v!==null && /^\d{1,3}$/.test(v) && Number(v)<=100) initialVolume=Number(v);
} catch {}
volume(initialVolume);
el("fullscreen").onclick=async()=>{
  const section=el("screen");
  if (section.classList.contains("expanded")) return section.classList.remove("expanded");
  if (document.fullscreenElement) return document.exitFullscreen();
  try { await section.requestFullscreen(); }
  catch { section.classList.add("expanded"); }
};
document.addEventListener("keydown",e=>{
  if (e.key==="Escape") el("screen").classList.remove("expanded");
  if (e.code==="Space" && e.target===document.body && !e.repeat && !el("play").disabled) {
    e.preventDefault();
    toggle();
  }
});
el("copy").onclick=async()=>{
  const line=command(location.href);
  try {
    await navigator.clipboard.writeText(line);
    notify("Команда для Element скопирована");
  } catch {
    el("install").value=line;
    show("install",true);
    el("install").select();
    notify("Скопируй выделенную команду");
  }
};
render(session.state);
setInterval(()=>{player.tick();updateTime();},350);

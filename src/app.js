import { parseMedia, enqueue, advance, control, reorder, position, widgetParams } from "./model.js";
import { Session } from "./matrix.js";
import { initials } from "./viewers.js";
import { Player } from "./player.js";

const el = id=>document.getElementById(id);
const show = (id,visible)=>el(id).hidden=!visible;
function icon(id,name,label) {
  const b = el(id);
  b.querySelector("use").setAttribute("href","#i-"+name);
  b.setAttribute("aria-label",label);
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
function status(kind,label) {
  el("status").dataset.kind=kind;
  el("status").textContent=label;
}
function message(title,text,buttonLabel,action) {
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
  blocked:blocked=>{
    const resume=el("resume");
    const youtube=active && parseMedia(active.url)?.kind==="youtube";
    const target=youtube ? el("play").parentElement : el("stage");
    if (resume.parentElement!==target) target.append(resume);
    resume.classList.toggle("yt-resume",Boolean(youtube));
    show("resume",blocked);
  },
  deviceVolume:()=>show("deviceVolume",true),
});
const params = widgetParams(location.href);
const profiles = new Map();
let viewers = [], drag = null;
const session = new Session(params,{render,status,notify,viewers:renderViewers,onConnection:updateAuth});
let signedIn=false, authenticating=false;
function authOpen(open) {
  show("authPanel",open);
  show("authForm",!params.room);
}
function updateAuth(connected,error) {
  signedIn=connected;
  el("authToggle").textContent=connected?"Выйти":"Войти";
  el("authToggle").title=connected?"Выйти из общего сеанса виджетов Matrix":"Войти в Matrix";
  show("authToggle",true);
  show("verify",connected);
  el("authError").textContent=error||"";
  authOpen(!connected && Boolean(error));
}
async function connect() {
  if (authenticating || signedIn) return;
  authenticating=true;
  el("authSubmit").disabled=el("authToggle").disabled=true;
  el("authToggle").textContent="Вход…";
  el("authError").textContent="";
  try {
    await session.login(el("authRoom").value);
    if (signedIn && !params.room) {
      // Preserve the manually selected room on reload; never credentials.
      const hash=new URLSearchParams({roomId:session.params.room});
      if (params.widget) hash.set("widgetId",params.widget);
      if (params.user) hash.set("userId",params.user);
      try { history.replaceState(null,"","#/?"+hash); }
      catch { /* An embedded WebView may disallow updating browser history. */ }
    }
  } catch(err) { updateAuth(false,err.code==="M_CANCELLED"?"":err.message||"Не удалось войти в Matrix."); }
  finally {
    el("authSubmit").disabled=el("authToggle").disabled=false;
    authenticating=false;
  }
}
el("authToggle").onclick=async()=>{
  if (!signedIn) return params.room ? connect() : authOpen(el("authPanel").hidden);
  el("authToggle").disabled=true;
  try { await session.logout(); }
  catch { notify("Сервер не подтвердил выход. Проверь сеансы в Element."); }
  finally { el("authToggle").disabled=false; }
};
el("verify").onclick=async()=>{
  el("verify").disabled=true;
  try { await session.verify(); }
  catch { notify("Не удалось подтвердить сеанс Matrix."); }
  finally { el("verify").disabled=false; }
};
el("authForm").onsubmit=e=>{ e.preventDefault(); void connect(); };
updateAuth(false);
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
  if (document.hidden || !active || !session.state.playback?.playing || finishTimer || !session.writable) return;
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
    message(item.source,"Сайт увидит твой IP-адрес","Разрешить загрузку",()=>{
      allowed.add(item.origin);
      open();
    });
    return;
  }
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
  el("next").setAttribute("aria-label",session.state.queue.length>1 ? "Следующее видео" : "Завершить просмотр");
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
function symbol(name) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns,"svg"), use = document.createElementNS(ns,"use");
  svg.setAttribute("aria-hidden","true");
  use.setAttribute("href","#i-"+name);
  svg.append(use);
  return svg;
}
function avatar(p) {
  const badge=document.createElement("span");
  badge.className="avatar";
  badge.textContent=p.initials;
  let hash=0;
  for (const ch of p.id) hash=(hash*31+ch.codePointAt(0))|0;
  badge.style.backgroundColor="hsl("+(330+Math.abs(hash)%54)+" 48% 39%)";
  if (p.avatar?.startsWith("data:image/png;base64,")) {
    const img=new Image();
    img.alt="";
    img.onerror=()=>img.remove();
    img.src=p.avatar;
    badge.append(img);
  }
  return badge;
}
function authorLabel(line) {
  const by=line.dataset.by, p=profiles.get(by);
  const name=!session.embedded ? "Я" : p?.name || (by ? by.slice(1).split(":")[0] : "—");
  const span=document.createElement("span");
  span.className="author";
  span.textContent=name;
  line.title=by ? name+" · "+by : name;
  const badge=avatar(p || {id:by,initials:by || !session.embedded ? initials(name) : "?"});
  badge.setAttribute("aria-hidden","true");
  line.replaceChildren(badge,span);
}
function renderViewers(list,authors) {
  viewers=list;
  if (authors) {
    profiles.clear();
    for (const p of authors) profiles.set(p.id,p);
    el("list").querySelectorAll(".byline").forEach(authorLabel);
  }
  const max = innerWidth<345 ? 2 : innerWidth<393 ? 3 : innerWidth<480 ? 4 : innerWidth<610 ? 5 : 7;
  const visible = list.length>max ? list.slice(0,max-1) : list;
  const label = p=>p.name===p.id ? p.id : p.name+" · "+p.id;
  const nodes=visible.map(p=>{
    const badge=avatar(p);
    badge.setAttribute("role","listitem");
    badge.title=label(p);
    badge.setAttribute("aria-label",badge.title);
    return badge;
  });
  if (visible.length<list.length) {
    const more=document.createElement("span");
    more.className="avatar more";
    more.setAttribute("role","listitem");
    more.textContent="+"+(list.length-visible.length);
    more.title=list.slice(visible.length).map(label).join("\n");
    more.setAttribute("aria-label",more.title);
    nodes.push(more);
  }
  el("viewers").replaceChildren(...nodes);
  show("viewers",list.length>0);
}
window.addEventListener("resize",()=>{ if (viewers.length) renderViewers(viewers); });

function trackRow(track,kind,movable) {
  const media=parseMedia(track.url), row=document.createElement("tr");
  row.dataset.id=track.id;
  row.className=kind+(movable ? " movable" : "");
  const thumb=document.createElement("span"), b=document.createElement("b");
  thumb.className="thumb";
  thumb.append(symbol("movie"));
  b.title=b.textContent=media.title;
  if (media.kind==="youtube") {
    const img = new Image();
    img.alt="";
    img.referrerPolicy="no-referrer";
    img.onload=()=>thumb.replaceChildren(img);
    img.src="https://i.ytimg.com/vi/"+media.id+"/mqdefault.jpg";
    // Only canonical video IDs go to YouTube, never Matrix identifiers.
    if (!titles.has(media.id)) {
      if (titles.size>=60) titles.delete(titles.keys().next().value);
      titles.set(media.id, fetch("https://www.youtube.com/oembed?format=json&url="+encodeURIComponent(media.url),{credentials:"omit",referrerPolicy:"no-referrer"})
        .then(r=>r.ok ? r.json():null).then(m=>typeof m?.title==="string" ? m.title.slice(0,150):null).catch(()=>null));
    }
    titles.get(media.id).then(name=>{ if(name) b.title=b.textContent=name; });
  }
  const author=document.createElement("span");
  author.className="byline";
  author.dataset.by=track.by||"";
  authorLabel(author);
  for (const element of [thumb,b,author]) row.insertCell().append(element);
  const status=row.insertCell();
  if (kind==="planned") {
    const grip=document.createElement("button");
    grip.type="button";
    grip.className="grip";
    grip.disabled=!movable;
    grip.setAttribute("aria-label","Переместить в очереди");
    grip.setAttribute("aria-keyshortcuts","ArrowUp ArrowDown Home End");
    grip.append(symbol("grip"));
    status.append(grip);
  } else {
    const current=kind==="current";
    if (current) row.setAttribute("aria-current","true");
    status.setAttribute("aria-label",current ? "Сейчас" : "Просмотрено");
    status.append(symbol(current?"wave":"check"));
  }
  return row;
}
const list=el("list"), sheet=el("sheet");
function updateList({queue,history}) {
  const key=JSON.stringify([queue,history,session.writable]);
  if (key===queueKey) return;
  const firstRender=!list.children.length;
  const focus=document.activeElement.closest("tr")?.dataset.id;
  cancelDrag();
  queueKey=key;
  session.viewers?.watchAuthors([...queue,...history].map(t=>t.by));
  el("count").textContent=queue.length;
  el("layout").classList.toggle("empty",!queue.length && !history.length);
  const rows=queue.slice(1).reverse().map(t=>trackRow(t,"planned",queue.length>2 && session.writable));
  if (queue.length) rows.push(trackRow(queue[0],"current"));
  rows.push(...history.map(t=>trackRow(t,"watched")));
  list.replaceChildren(...rows);
  if (focus) rows.find(r=>r.dataset.id===focus)?.querySelector(".grip")?.focus({preventScroll:true});
  if (firstRender) {
    const current=list.querySelector(".current");
    if (current) sheet.scrollTop=Math.max(0,current.getBoundingClientRect().bottom-sheet.getBoundingClientRect().bottom);
  }
}
// Next to play is just above the current row. The UI runs in the opposite
// direction from the FIFO representation that is sent to Matrix.
function move(rows,from,to) {
  if (to===from || to<0 || to>=rows.length) return;
  if (session.apply(s=>reorder(s,rows[from].dataset.id,rows.length-to))) {
    el("sortStatus").textContent="Позиция в очереди: "+(rows.length-to);
  }
}
function cancelDrag() {
  if (!drag) return;
  const d=drag;
  drag=null;
  cancelAnimationFrame(d.frame);
  d.row.classList.remove("dragging");
  for (const row of d.rows) row.style.transform="";
  if (list.hasPointerCapture(d.pointer)) list.releasePointerCapture(d.pointer);
}
function drawDrag() {
  const d=drag;
  if (!d) return;
  const delta=d.y-d.startY+sheet.scrollTop-d.scrollStart;
  const offset=Math.max(-d.from*d.height,Math.min(delta,(d.rows.length-1-d.from)*d.height));
  d.to=d.from+Math.round(offset/d.height);
  d.rows.forEach((row,i)=>{
    const y=i===d.from ? offset : i>=d.to && i<d.from ? d.height : i<=d.to && i>d.from ? -d.height : 0;
    row.style.transform="translateY("+y+"px)";
  });
}
function dragScroll() {
  if (!drag) return;
  const {top,bottom}=sheet.getBoundingClientRect();
  const speed=drag.y<top+25 ? -7 : drag.y>bottom-25 ? 7 : 0;
  if (speed) {
    sheet.scrollTop+=speed;
    drawDrag();
  }
  drag.frame=requestAnimationFrame(dragScroll);
}
list.addEventListener("pointerdown",e=>{
  const row=e.target.closest("tr.planned.movable");
  if (!row || drag || !e.isPrimary || e.button!==0 || (e.pointerType!=="mouse" && !e.target.closest(".grip"))) return;
  const rows=[...list.querySelectorAll("tr.planned")], from=rows.indexOf(row);
  e.preventDefault();
  list.setPointerCapture(e.pointerId);
  drag={row,rows,from,to:from,pointer:e.pointerId,startY:e.clientY,y:e.clientY,
    height:row.getBoundingClientRect().height,scrollStart:sheet.scrollTop};
  row.classList.add("dragging");
  drag.frame=requestAnimationFrame(dragScroll);
});
list.addEventListener("pointermove",e=>{
  if (drag?.pointer!==e.pointerId) return;
  drag.y=e.clientY;
  drawDrag();
});
list.addEventListener("pointerup",e=>{
  if (drag?.pointer!==e.pointerId) return;
  drag.y=e.clientY;
  drawDrag();
  const {rows,from,to}=drag;
  cancelDrag();
  move(rows,from,to);
});
for (const type of ["pointercancel","lostpointercapture"]) {
  list.addEventListener(type,e=>{if (drag?.pointer===e.pointerId) cancelDrag();});
}
window.addEventListener("blur",cancelDrag);
list.addEventListener("keydown",e=>{
  if (!e.target.closest(".grip") || drag) return;
  const rows=[...list.querySelectorAll("tr.planned")], from=rows.indexOf(e.target.closest("tr"));
  const to={ArrowUp:from-1,ArrowDown:from+1,Home:0,End:rows.length-1}[e.key];
  if (!Number.isInteger(to)) return;
  e.preventDefault();
  move(rows,from,to);
  document.activeElement.scrollIntoView({block:"nearest"});
});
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
    }
  }
  player.sync(state.playback);
  updateList(state);
  controls();
}

el("add").onsubmit=e=>{
  e.preventDefault();
  const url=el("url").value.trim();
  try {
    const next=enqueue(session.state,url,Date.now(),session.embedded ? session.params.user : undefined);
    const media=parseMedia(url);
    allowed.add(media.origin);
    if (session.apply(()=>next)) {
      el("url").value="";
      el("url").blur();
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
  try { if(section.requestFullscreen) await section.requestFullscreen(); else if(player.video?.webkitEnterFullscreen) player.video.webkitEnterFullscreen(); else section.classList.add("expanded"); }
  catch { section.classList.add("expanded"); }
};
document.addEventListener("keydown",e=>{
  if (e.key==="Escape") { cancelDrag(); el("screen").classList.remove("expanded"); }
  if (e.code==="Space" && e.target===document.body && !e.repeat && !el("play").disabled) {
    e.preventDefault();
    toggle();
  }
});
function resumeAfterBackground() {
  if (document.hidden) return;
  player.sample=null;
  player.sync(session.state.playback,true);
}
document.addEventListener("visibilitychange",resumeAfterBackground);
window.addEventListener("pageshow",resumeAfterBackground);
render(session.state);
if (params.room) void connect();
window.addEventListener("hashchange",()=>location.reload());
setInterval(()=>{player.tick();updateTime();},350);

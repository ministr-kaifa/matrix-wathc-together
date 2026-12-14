// Matrix canonical JSON supports integers only. Keep all times in milliseconds.
export const EVENT_TYPE = "io.github.ministr_kaifa.watch_together.v1";
export const LIMIT = 30;
const MAX_MS = 31 * 86400000;
const idPattern = /^\d{13}-[0-9a-f]{24}$/;
const youtube = new Set(["youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com", "www.youtube-nocookie.com", "youtube-nocookie.com"]);
const secrets = /^(access[_-]?token|refresh[_-]?token|api[_-]?key|token|key|auth|sig(nature)?|password|x-amz-.+|x-goog-.+)$/i;

export function parseMedia(input) {
  if (typeof input !== "string" || input.length > 2000) return null;
  let u;
  try { u = new URL(input.trim()); } catch { return null; }
  if (u.protocol !== "https:" || u.username || u.password) return null;
  const host = u.hostname;
  let videoId;
  const parts = u.pathname.split("/").filter(Boolean);
  if (host === "youtu.be" || host === "www.youtu.be") videoId = parts[0];
  else if (youtube.has(host)) {
    if (parts[0] === "watch") videoId = u.searchParams.get("v");
    else if (["shorts","live","embed","v"].includes(parts[0])) videoId = parts[1];
  } else {
    // Refuse obvious local/private addresses and URLs containing an access key.
    // Even for public DNS names, viewers must opt in per origin before connecting.
    if (!host.includes(".") || host.endsWith(".") || /\.(localhost|internal|local|lan|home)$/i.test(host)
        || /^\d+(?:\.\d+){3}$/.test(host) || host.startsWith("[")
        || !/\.(mp4|webm|m4v|ogv|mov)$/i.test(u.pathname)
        || [...u.searchParams.keys()].some(k => secrets.test(k))) return null;
    u.hash = "";
    if (u.href.length > 768) return null;
    let title = u.pathname.split("/").at(-1);
    try { title = decodeURIComponent(title); } catch { /* use the encoded name */ }
    title = title.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, "").slice(0,140);
    return { kind: "file", url: u.href, origin: u.origin, title, source: u.host };
  }
  if (!videoId || !/^[\w-]{11}$/.test(videoId)) return null;
  return { kind:"youtube", id:videoId, url:"https://youtu.be/" + videoId, origin:"https://www.youtube-nocookie.com", title:"YouTube · " + videoId, source:"YouTube" };
}

export const HISTORY_LIMIT = 12;
export function empty() { return { floor:"", queue:[], history:[], order:null, playback:null }; }
const cmp = (a,b) => a<b ? -1 : a>b ? 1 : 0;
const clock = key => Number(key.slice(0,13)) || 0;
const isKey = key => typeof key === "string" && idPattern.test(key) && clock(key) < 9000000000000;
const validAuthor = s => typeof s === "string" && /^@[^:\s\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]+:[^\s\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]+$/u.test(s) && new TextEncoder().encode(s).length<=255;
function fresh(state, now) {
  const ms = Math.max(now, clock(state.floor)+1, ...state.queue.map(t=>clock(t.id)+1),
    clock(state.playback?.rev??"")+1, clock(state.order?.rev??"")+1, clock(state.history?.[0]?.ended??"")+1);
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  return String(ms).padStart(13, "0")+"-"+Array.from(bytes, b=>b.toString(16).padStart(2,"0")).join("");
}
const paused = id => ({ id, rev:id, ms:0, at:0, playing:false });
export function position(pb, now=Date.now()) {
  return pb ? Math.min(MAX_MS, pb.ms + (pb.playing ? Math.max(0, now - pb.at) : 0)) : 0;
}

export function enqueue(state, input, now=Date.now(), author) {
  const media = parseMedia(input);
  if (!media) throw new Error("Нужна HTTPS-ссылка на YouTube или видеофайл.");
  if (state.queue.length >= LIMIT) throw new Error("В очереди уже 30 видео.");
  const id = fresh(state, now);
  const item = {id, url:media.url};
  if (validAuthor(author)) item.by = author;
  return { ...state, queue:[...state.queue,item], playback:state.playback || paused(id) };
}
export function control(state, playing, ms, now=Date.now()) {
  if (!state.playback || !Number.isFinite(ms)) return state;
  return { ...state, playback:{ id:state.queue[0].id, rev:fresh(state,now), playing:Boolean(playing), ms:Math.max(0,Math.min(MAX_MS,Math.round(ms))), at:now } };
}

// Changing the pending sequence never touches the current video or its clock.
export function reorder(state, id, index, now=Date.now()) {
  const from = state.queue.findIndex(t=>t.id===id);
  if (from<1 || !Number.isInteger(index) || index<1 || index>=state.queue.length || from===index) return state;
  const queue = [...state.queue];
  const [moved] = queue.splice(from,1);
  queue.splice(index,0,moved);
  return {...state, queue, order:{rev:fresh(state,now), ids:queue.slice(1).map(t=>t.id)}};
}
function liveOrder(order, queue) {
  if (!order || !queue.length) return null;
  const ids = new Set(queue.slice(1).map(t=>t.id));
  return {rev:order.rev, ids:order.ids.filter(id=>ids.has(id))};
}
export function advance(state, expectedId, now=Date.now()) {
  if (!state.playback || state.queue[0].id !== expectedId) return state;
  const [played,...queue] = state.queue;
  const ended = fresh(state,now);
  const history = [{...played,ended},...(state.history||[])].slice(0,HISTORY_LIMIT);
  const floor = state.floor > expectedId ? state.floor : expectedId;
  const playback = queue.length ? {id:queue[0].id,rev:ended,ms:0,at:now,playing:state.playback.playing} : null;
  return {floor, queue, history, order:liveOrder(state.order,queue), playback};
}

// Each snapshot's floor retires tracks only when they are absent from that
// same snapshot: after reordering, older *live* tracks can still be queued.
// Explicit order and playback have separate revisions; concurrent enqueues
// which were not in a reorder stay in insertion order, after the ranked ones.
export function merge(a,b) {
  const floor = a.floor>b.floor ? a.floor : b.floor;
  const aIds = new Set(a.queue.map(t=>t.id)), bIds = new Set(b.queue.map(t=>t.id));
  const live = new Map(), past = new Map();
  for (const track of [...a.queue,...b.queue]) {
    const id = track.id;
    if ((id<=a.floor && !aIds.has(id)) || (id<=b.floor && !bIds.has(id))) continue;
    const prev = live.get(id);
    if (!prev || cmp(prev.url,track.url)<0 || (prev.url===track.url && (prev.by||"")<(track.by||""))) live.set(id,track);
  }
  for (const t of [...(a.history||[]),...(b.history||[])]) {
    const prev = past.get(t.id);
    if (!prev || t.ended>prev.ended || (t.ended===prev.ended && JSON.stringify(t)>JSON.stringify(prev))) past.set(t.id,t);
  }
  const history = [...past.values()].sort((x,y)=>cmp(y.ended,x.ended)||cmp(y.id,x.id)).slice(0,HISTORY_LIMIT);
  const order = [a.order,b.order].filter(Boolean).sort((x,y)=>cmp(y.rev,x.rev)||cmp(y.ids.join(),x.ids.join()))[0];
  const rank = new Map(order?.ids.map((id,i)=>[id,i]));
  const queue = [...live.values()].sort((x,y)=>
    (rank.get(x.id)??LIMIT)-(rank.get(y.id)??LIMIT) || cmp(x.id,y.id));
  const candidates = [a.playback,b.playback].filter(pb=>pb && live.has(pb.id));
  // Simultaneous first additions retain the earlier track. An explicit command
  // (including auto-advance) wins over an initial, unstarted default playback.
  candidates.sort((x,y)=>Number(x.rev===x.id)-Number(y.rev===y.id)
    || (x.rev===x.id && y.rev===y.id ? cmp(x.id,y.id) : cmp(y.rev,x.rev))
    || cmp(JSON.stringify(y),JSON.stringify(x)));
  let playback = candidates[0] || null;
  if (playback) {
    const i=queue.findIndex(t=>t.id===playback.id);
    if (i>0) queue.unshift(...queue.splice(i,1));
  } else if (queue.length) playback = paused(queue[0].id);
  queue.length = Math.min(queue.length,LIMIT);
  return {floor, queue, history, order:liveOrder(order,queue), playback};
}

// Validate before hydrating the UI. Legacy, sorted snapshots without history,
// authors or ranking are still accepted. Caps keep Matrix event payloads small.
export function decode(state, now=Date.now()) {
  if (!state || typeof state !== "object" || !Array.isArray(state.queue) || state.queue.length > LIMIT) return null;
  const key = k => isKey(k) && clock(k) <= now + 86400000;
  if (state.floor !== "" && !key(state.floor)) return null;
  const out = {...empty(),floor:state.floor};
  const known = new Set();
  function track(item) {
    if (!item || !key(item.id) || known.has(item.id)) return null;
    const media = parseMedia(item.url);
    if (!media || media.url!==item.url) return null;
    known.add(item.id);
    const t = {id:item.id,url:media.url};
    if (item.by!==undefined) {
      if (!validAuthor(item.by)) return null;
      t.by = item.by;
    }
    return t;
  }
  const legacy = state.history===undefined && !state.order;
  let last = state.floor;
  for (const item of state.queue) {
    const t = track(item);
    if (!t || (legacy && t.id<=last)) return null;
    out.queue.push(t);
    last = t.id;
  }
  if (state.order!=null) {
    const {rev,ids} = state.order;
    if (!key(rev) || !Array.isArray(ids) || ids.length>=LIMIT || new Set(ids).size!==ids.length
        || ids.some(id=>!known.has(id) || id===out.queue[0]?.id)) return null;
    out.order = {rev,ids:[...ids]};
  }
  if (state.history!==undefined) {
    if (!Array.isArray(state.history) || state.history.length>HISTORY_LIMIT) return null;
    for (const item of state.history) {
      const t = track(item);
      if (!t || t.id>out.floor || !key(item.ended) || item.ended<t.id) return null;
      out.history.push({...t,ended:item.ended});
    }
    out.history.sort((x,y)=>cmp(y.ended,x.ended)||cmp(y.id,x.id));
  }
  const p = state.playback;
  if (!out.queue.length) return p===null && !out.order ? out : null;
  if (!p || p.id!==out.queue[0].id || !key(p.rev) || p.rev<p.id
      || typeof p.playing!=="boolean" || !Number.isSafeInteger(p.ms) || p.ms<0 || p.ms>MAX_MS
      || !Number.isSafeInteger(p.at) || p.at<0 || p.at>now+86400000 || (p.playing && !p.at)) return null;
  out.playback={id:p.id,rev:p.rev,ms:p.ms,at:p.at,playing:p.playing};
  return out;
}

export function widgetParams(url) {
  const u = new URL(url);
  const fragment = new URLSearchParams(u.hash.replace(/^#\/?\??/,""));
  const value = name => [u.searchParams.get(name),fragment.get(name)].find(s=>s && s.length<=512 && !s.startsWith("$matrix_"));
  return {widget:value("widgetId"), room:value("roomId") || value("matrix_room_id"), user:value("userId") || value("matrix_user_id"), base:value("matrix_base_url")};
}
export function command(url) {
  const u = new URL(url);
  return "/addwidget " + u.origin + u.pathname.replace(/index\.html$/,"") + "#/?widgetId=$matrix_widget_id&roomId=$matrix_room_id&userId=$matrix_user_id";
}

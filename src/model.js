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

export function empty() { return { floor:"", queue:[], playback:null }; }
const cmp = (a,b) => a<b ? -1 : a>b ? 1 : 0;
const clock = key => Number(key.slice(0,13)) || 0;
const isKey = key => typeof key === "string" && idPattern.test(key) && clock(key) < 9000000000000;
function fresh(state, now) {
  const ms = Math.max(now, clock(state.floor)+1, clock(state.queue.at(-1)?.id??"")+1, clock(state.playback?.rev??"")+1);
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  return String(ms).padStart(13, "0")+"-"+Array.from(bytes, b=>b.toString(16).padStart(2,"0")).join("");
}
const paused = id => ({ id, rev:id, ms:0, at:0, playing:false });
export function position(pb, now=Date.now()) {
  return pb ? Math.min(MAX_MS, pb.ms + (pb.playing ? Math.max(0, now - pb.at) : 0)) : 0;
}

export function enqueue(state, input, now=Date.now()) {
  const media = parseMedia(input);
  if (!media) throw new Error("Нужна публичная HTTPS-ссылка на YouTube или видеофайл MP4, WebM, M4V, OGV или MOV.");
  if (state.queue.length >= LIMIT) throw new Error("Очередь заполнена. Можно добавить до 30 видео.");
  const id = fresh(state, now);
  return { ...state, queue:[...state.queue,{ id, url:media.url }], playback:state.playback || paused(id) };
}
export function control(state, playing, ms, now=Date.now()) {
  if (!state.playback || !Number.isFinite(ms)) return state;
  return { ...state, playback:{ id:state.queue[0].id, rev:fresh(state,now), playing:Boolean(playing), ms:Math.max(0,Math.min(MAX_MS,Math.round(ms))), at:now } };
}
export function advance(state, expectedId, now=Date.now()) {
  if (!state.playback || state.queue[0].id !== expectedId) return state;
  const queue = state.queue.slice(1);
  const next = { floor:expectedId, queue, playback:queue.length ? paused(queue[0].id):null };
  return queue.length && state.playback.playing ? control(next,true,0,now) : next;
}

// Events carry self-contained snapshots to allow recovery from a short timeline.
// Ordered distinct insertion IDs mean concurrent additions survive. The watermark
// monotonically retires played tracks: two independent 'ended' events cannot skip two.
export function merge(a,b) {
  const floor = a.floor>b.floor ? a.floor : b.floor;
  const byId = new Map();
  for (const track of [...a.queue,...b.queue]) {
    if (track.id <= floor) continue;
    const prev = byId.get(track.id);
    if (!prev || prev.url < track.url) byId.set(track.id,track);
  }
  const queue = [...byId.values()].sort((x,y)=>cmp(x.id,y.id)).slice(0,LIMIT);
  let playback = null;
  for (const pb of [a.playback,b.playback]) {
    if (pb && pb.id === queue[0]?.id && (!playback || pb.rev > playback.rev)) playback = pb;
  }
  if (!playback && queue.length) playback = paused(queue[0].id);
  return { floor, queue, playback };
}

// Never hydrate data structures, media URLs or times directly from an untrusted event.
export function decode(state, now=Date.now()) {
  if (!state || typeof state !== "object" || !Array.isArray(state.queue) || state.queue.length > LIMIT) return null;
  const key = k => isKey(k) && clock(k) <= now + 86400000;
  if (state.floor !== "" && !key(state.floor)) return null;
  const out = { floor:state.floor, queue:[], playback:null };
  let last = state.floor;
  for (const item of state.queue) {
    if (!item || !key(item.id) || item.id <= last) return null;
    const media = parseMedia(item.url);
    if (!media || media.url !== item.url) return null;
    out.queue.push({id:item.id,url:media.url});
    last = item.id;
  }
  const p = state.playback;
  if (!out.queue.length) return p === null ? out : null;
  if (!p || p.id !== out.queue[0].id || !key(p.rev) || p.rev < p.id
      || typeof p.playing !== "boolean" || !Number.isSafeInteger(p.ms) || p.ms < 0 || p.ms > MAX_MS
      || !Number.isSafeInteger(p.at) || p.at < 0 || p.at > now+86400000 || (p.playing && !p.at)) return null;
  out.playback = {id:p.id,rev:p.rev,ms:p.ms,at:p.at,playing:p.playing};
  return out;
}

export function widgetParams(url) {
  const u = new URL(url);
  const fragment = new URLSearchParams(u.hash.replace(/^#\/?\??/,""));
  const value = name => [u.searchParams.get(name),fragment.get(name)].find(s=>s && s.length<=512 && !s.startsWith("$matrix_"));
  return {widget:value("widgetId"), room:value("roomId"), user:value("userId"), parent:value("parentUrl")};
}
export function command(url) {
  const u = new URL(url);
  return "/addwidget " + u.origin + u.pathname.replace(/index\.html$/,"") + "#/?widgetId=$matrix_widget_id&roomId=$matrix_room_id&userId=$matrix_user_id";
}

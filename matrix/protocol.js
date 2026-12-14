// Matrix Widgets v2: the origin is fixed, never inferred from a room member,
// a saved browser record, the URL, a login response, or .well-known.
export const SERVER = 'https://zverevo.bazagon.link';
export const API = '/_matrix/client/v3';
export const MEGOLM = 'm.megolm.v1.aes-sha2';
export const ENCRYPTED = 'm.room.encrypted';
export const GAME_TYPES = [
  'io.github.ministr_kaifa.watch_together.v1',
  'io.github.ministr_kaifa.watch_together.presence.v1',
  'link.bazagon.slopiyoy.v1',
  'ru.bzgn.chess.v2',
];
export const chess = GAME_TYPES[3];
export const userPattern = /^@[^:/?#\s\\\x00-\x1f]+:[^/?#\s\\\x00-\x1f]+$/u;
export const roomPattern = /^![^/?#\s\\\x00-\x1f]{1,511}$/u;
export const enc = encodeURIComponent;
export const roomPath = roomId => API + '/rooms/' + enc(roomId);
export const opts = Object.freeze({ credentials:'omit', cache:'no-store', redirect:'error', referrerPolicy:'no-referrer' });

export class UserError extends Error {
  constructor(message, code = 'M_WIDGET_ERROR', status = 0) { super(message); this.code = code; this.status = status; }
}
export function safe(error) {
  if (error instanceof UserError) return error;
  if (error?.httpStatus) return httpError(error.httpStatus);
  return new UserError('Не удалось подключиться к Matrix. Проверьте сеть и повторите попытку.', 'M_NETWORK');
}
export function check(value, message = 'Небезопасный запрос Matrix заблокирован.') {
  if (!value) throw new UserError(message, 'M_UNSAFE');
}
export function httpError(status) {
  const message = {
    401:'Сессия истекла. Войдите снова.', 403:'Нет доступа к комнате Matrix.',
    404:'Комната или событие не найдены.', 413:'Событие слишком большое.',
    429:'Слишком много запросов. Повторите позже.',
  }[status] || 'Ошибка Matrix: HTTP ' + status;
  return new UserError(message, status === 401 ? 'M_UNKNOWN_TOKEN' : 'M_HTTP', status);
}
export function validate(opts) {
  const {roomId, userId, baseUrl, types} = opts;
  check(!baseUrl || baseUrl === SERVER || baseUrl === SERVER+'/', 'Неверный сервер Matrix.');
  check(typeof roomId === 'string' && roomPattern.test(roomId), 'Неверный ID комнаты.');
  check(!userId || (typeof userId === 'string' && userPattern.test(userId)), 'Неверный ID пользователя.');
  check(Array.isArray(types) && types.length > 0 && types.every(type => GAME_TYPES.includes(type)), 'Неизвестный тип виджета.');
}
export function authorizedUrl(input) {
  const url = new URL(input, SERVER);
  check(url.origin === SERVER && !url.username && !url.password && !url.searchParams.has('access_token') &&
    !url.hash && url.pathname.startsWith('/_matrix/'));
  return url;
}

export async function fetchMatrix(auth, path, init = {}) {
  const headers = new Headers(init.headers);
  headers.set('Authorization','Bearer ' + auth.accessToken);
  const response = await fetch(authorizedUrl(path), {
    ...init, ...opts, headers, signal:init.signal || AbortSignal.timeout(25000),
  });
  if (response.status === 401) auth.invalid?.();
  return response;
}
export async function json(auth, path, body, signal) {
  const res = await fetchMatrix(auth,path,{signal,...(body === undefined ? {} :
    {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})});
  if (!res.ok) throw httpError(res.status);
  return res.json();
}
export async function identity(auth,signal) {
  const who = await json(auth, API+'/account/whoami', undefined, signal);
  check(who.user_id === auth.userId && who.device_id === auth.deviceId, 'Устройство или аккаунт Matrix не совпадают.');
}
export async function encryption(auth,roomId,signal) {
  const response = await fetchMatrix(auth,roomPath(roomId)+'/state/m.room.encryption',{signal});
  if (response.status === 404 && (await response.json()).errcode === 'M_NOT_FOUND') return false;
  if (!response.ok) throw httpError(response.status);
  check((await response.json()).algorithm === MEGOLM,'Неизвестный алгоритм шифрования комнаты.');
  return true;
}
export async function membership(auth, roomId, signal) {
  const member = await json(auth,roomPath(roomId)+'/state/m.room.member/'+enc(auth.userId),undefined,signal);
  check(member.membership === 'join', 'Сначала вступите в комнату Matrix.');
}
export async function profile(auth,roomId,path,options={}) {
  check(typeof path === 'string' && path.startsWith('/_matrix/') && (!options.method || options.method === 'GET'));
  const url = authorizedUrl(path);
  const p = url.pathname.split('/').slice(1).map(decodeURIComponent);
  const [,api,v,group,id,action,type,key] = p;
  check(api==='client' && (
    (v==='v3' && group==='rooms' && id===roomId && (
      (p.length===8 && action==='state' && type==='m.room.member' && userPattern.test(key)) ||
      (p.length===6 && ['members','joined_members'].includes(action)))) ||
    (v==='v3' && group==='profile' && userPattern.test(id) &&
      (p.length===5 || (p.length===6 && ['avatar_url','displayname'].includes(action)))) ||
    (v==='v1' && group==='media' && ['thumbnail','download'].includes(id) && p.length===7 &&
      /^[\w.:\[\]-]+$/.test(action) && /^[\w.-]+$/.test(type))));
  return fetchMatrix(auth, url, {signal:options.signal});
}
export function filterSpec(rooms) {
  const state=['m.room.member','m.room.encryption','m.room.history_visibility','m.room.create','m.room.power_levels'];
  return {
    presence:{types:[]}, account_data:{types:[]},
    room:{rooms:[...rooms.keys()],include_leave:false,state:{types:state},
      timeline:{types:[...state, ENCRYPTED, ...GAME_TYPES],limit:100},
      account_data:{types:[]},ephemeral:{types:[]}},
  };
}
export function verifyKeys(published, local, deviceId) {
  if(!local?.ed25519 || !local?.curve25519 || (published &&
    (published.keys?.['ed25519:'+deviceId] !== local.ed25519 ||
     published.keys?.['curve25519:'+deviceId] !== local.curve25519))) {
    throw new UserError('Ключи устройства не совпадают. Войдите заново.','M_KEYS_CHANGED');
  }
}

// Guard the SDK's final HTTP requests too. Even if its room state is stale,
// it can never downgrade a transaction from encrypted to cleartext.
export async function audit(url, method, payload, state) {
  const parts=url.pathname.split('/').slice(1).map(decodeURIComponent);
  const [root,api,v,group,id,action,type,tx] = parts;
  check(root==='_matrix' && api==='client');
  if (method==='GET') {
    if (group==='rooms') check(state.rooms.has(id));
    if (group==='sync') {
      url.searchParams.set('filter', JSON.stringify(filterSpec(state.rooms)));
      url.searchParams.set('set_presence','offline');
      if (state.needsState) {
        url.searchParams.set('full_state','true'); url.searchParams.set('timeout','0');
      }
    }
    return;
  }
  check(v==='v3');
  if (method==='POST' && group==='keys' && parts.length===5 && id==='query') return;
  check(state.verified);
  if (method==='POST' && group==='keys') {
    if (parts.length===5 && ['upload','claim'].includes(id)) return;
    if (parts.length===6 && id==='signatures' && action==='upload') {
      check(Object.keys(payload).length===1 && payload[state.auth.userId]); return;
    }
  }
  if (method==='POST' && group==='user' && parts.length===6 && id===state.auth.userId && action==='filter') {
    check(payload.room?.rooms?.length && payload.room.rooms.every(room => state.rooms.has(room))); return;
  }
  if (method==='PUT' && group==='sendToDevice' && parts.length===6) {
    const envelopes=Object.values(payload.messages).flatMap(byDevice=>Object.values(byDevice));
    check(envelopes.length > 0);
    if(id===ENCRYPTED) {
      check(envelopes.every(e=>e.algorithm==='m.olm.v1.curve25519-aes-sha2' && e.ciphertext && !('body' in e)));
    } else if (id==='m.room_key.withheld') {
      check(envelopes.every(e=>e.algorithm===MEGOLM && e.code && !('body' in e) && !('session_key' in e)));
    } else {
      check(Object.keys(payload.messages).length===1 && payload.messages[state.auth.userId] &&
        (/^m\.key\.verification\.(request|ready|start|accept|key|mac|done|cancel)$/.test(id) || id==='m.secret.request'));
    }
    if(id==='m.secret.request') return false;
    return;
  }
  check(method==='PUT' && parts.length===8 && group==='rooms' && action==='send' && state.rooms.has(id));
  const pending=state.pending.get(tx);
  check(pending?.roomId===id && !pending.attempted);
  if (type===ENCRYPTED) {
    check(payload.algorithm===MEGOLM && typeof payload.ciphertext==='string' && payload.ciphertext.length>32 &&
      typeof payload.session_id==='string' && payload.session_id &&
      Object.keys(payload).every(k=>['algorithm','sender_key','device_id','session_id','ciphertext'].includes(k)));
  } else {
    // M_NOT_FOUND, not an arbitrary 404/network failure, is required *at send time*.
    check(!pending.encrypted && type===pending.type && !(await encryption(state.auth,id,state.signal)) &&
      !state.rooms.get(id).encrypted && !state.client.getRoom(id)?.hasEncryptionStateEvent(),
      'Шифрование комнаты изменилось. Ничего не отправлено. Откройте виджет заново.');
  }
  pending.attempted=true;
}

export function transport(state) {
  return async (input,init={}) => {
    const url=authorizedUrl(input);
    const syncing=url.pathname===API+'/sync';
    const revision=state.revision;
    const allowed=await audit(url,(init.method||'GET').toUpperCase(), init.body ? JSON.parse(init.body) : null, state);
    // Rust may automatically request the account's signing keys and backup
    // secret after successful SAS. A game device doesn't need those secrets.
    // Mark only this validated local queue item complete; never put it on
    // the network. The verification exchanges themselves pass unchanged.
    if (allowed===false) {
      return Response.json({});
    }
    const signal=init.signal ? AbortSignal.any([state.signal,init.signal]) : state.signal;
    const response=await fetch(url,{...init,...opts,signal});
    if (response.status===401) state.auth.invalid?.();
    if (syncing && response.ok && state.revision===revision) state.needsState=false;
    return response;
  };
}


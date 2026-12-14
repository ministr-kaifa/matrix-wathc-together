import { SERVER, API, opts, check, userPattern, identity, membership, encryption, safe, UserError } from './protocol.js';

const namespace = 'bazagon:matrix-widgets:v2:';
const latest = namespace + 'last:' + SERVER;
export const accountKey = userId => namespace+'account:'+JSON.stringify([SERVER,userId]);
export const deviceKey = auth => namespace+'device:'+JSON.stringify([SERVER,auth.userId,auth.deviceId]);
const validSession = a => a?.server === SERVER && typeof a.userId === 'string' && userPattern.test(a.userId) &&
  typeof a.accessToken === 'string' && /^[\x21-\x7e]{1,8192}$/.test(a.accessToken) &&
  typeof a.deviceId === 'string' && /^WIDGETS_[a-f0-9]{32}$/.test(a.deviceId);

export function read(userId) {
  if (!userId) return null;
  let auth;
  try { auth = JSON.parse(localStorage.getItem(accountKey(userId))); } catch { return null; }
  return validSession(auth) && auth.userId === userId ? auth : null;
}
export function forget(auth) {
  if (read(auth.userId)?.accessToken !== auth.accessToken) return;
  localStorage.removeItem(accountKey(auth.userId));
  if (localStorage.getItem(latest) === auth.userId) localStorage.removeItem(latest);
}
export async function revoke(auth) {
  if (!validSession(auth)) return false;
  const signal=AbortSignal.timeout(12000);
  try {
    await identity({...auth,invalid:undefined},signal);
    const res=await fetch(SERVER+API+'/logout',{...opts,method:'POST',
      headers:{'Authorization':'Bearer '+auth.accessToken,'Content-Type':'application/json'},body:'{}',signal});
    return res.ok || res.status===401;
  } catch(e) { return e.status===401; }
}
export function deleteKeys(auth) {
  const name=deviceKey(auth);
  localStorage.removeItem(name);
  for (const suffix of ['::matrix-sdk-crypto','::matrix-sdk-crypto-meta']) indexedDB.deleteDatabase(name+suffix);
}

async function signIn(name,password,expected,signal) {
  check(name && !/\s/.test(name) && password && (!expected || expected === name), 'Проверьте логин и пароль.');
  const url=SERVER+API+'/login';
  const methods=await fetch(url,{...opts,signal});
  if (methods.status===403) throw new UserError('Сервер Matrix не разрешает вход из этой сети.');
  if (!methods.ok) throw new UserError('Не удалось проверить способы входа.');
  const {flows}=await methods.json();
  check(Array.isArray(flows) && flows.some(f=>f.type==='m.login.password'), 'Сервер не поддерживает вход по паролю.');
  const deviceId='WIDGETS_'+crypto.randomUUID().replaceAll('-','');
  const response=await fetch(url,{...opts,signal,method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({type:'m.login.password',identifier:{type:'m.id.user',user:name},password,
      device_id:deviceId,initial_device_display_name:'Matrix Widgets'})});
  if (response.status===429) throw new UserError('Слишком много попыток. Попробуйте позже.');
  if (!response.ok) throw new UserError('Не удалось войти. Проверьте логин и пароль.');
  const {access_token:accessToken,device_id,user_id:userId}=await response.json();
  const auth={accessToken,deviceId:device_id,userId,server:SERVER};
  check(validSession(auth) && device_id===deviceId,'Сервер не подтвердил новую сессию.');
  if ((expected && userId!==expected) || (name.startsWith('@') && name!==userId)) {
    await revoke(auth); throw new UserError('Аккаунт Matrix не совпадает с аккаунтом Element.');
  }
  return auth;
}
async function inspect(auth,roomId,signal) {
  await identity(auth,signal);
  await membership(auth,roomId,signal);
  return {auth,encrypted:await encryption(auth,roomId,signal)};
}
async function restore(userId,roomId,signal) {
  const saved=read(userId);
  if (!saved) return null;
  try { return await inspect(saved,roomId,signal); }
  catch(e) {
    if (e.status!==401) throw e;
    forget(saved); return null;
  }
}
function dialog() {
  const host=document.createElement('div');
  host.setAttribute('data-matrix-auth','');
  const root=host.attachShadow({mode:'open'});
  root.innerHTML='<style>'+
    ':host{all:initial;position:fixed;inset:0;display:grid;place-items:center;z-index:2147483645;background:#0d0e10eb;color:#f6f6f8;font:15px/1.35 system-ui,sans-serif;color-scheme:dark;overflow:auto}'+
    '*{box-sizing:border-box}form{width:min(360px,calc(100vw - 28px));padding:22px;border-radius:20px;background:#1f2025;display:grid;gap:12px;margin:auto}'+
    'h2{font-size:19px;margin:0 0 3px}input,button{border:none;border-radius:11px;width:100%;padding:12px 14px;background:#303238;color:inherit;font:inherit;min-width:0}'+
    'input{font-size:16px}input:read-only{color:#c1c3ca}button{cursor:pointer;font-weight:600;overflow-wrap:anywhere}button[type=submit]{background:#e8e9ed;color:#15161a}'+
    'button:disabled{opacity:.55}button[type=button].cancel{background:none;color:#b5b6be;padding:4px}p{color:#ff9a9a;margin:0;font-size:14px}p:empty,[hidden]{display:none}</style>'+
    '<form aria-label="Вход в Matrix" role="dialog" aria-modal="true">'+
    '<h2>Вход в Matrix</h2><button type="button" class="saved" hidden></button>'+
    '<input aria-label="Логин Matrix" placeholder="Логин Matrix" autocomplete="username" autocapitalize="off" spellcheck="false" required>'+
    '<input type="password" aria-label="Пароль" placeholder="Пароль" autocomplete="current-password" required>'+
    '<p role="alert"></p><button type="submit">Войти</button><button type="button" class="cancel">Отмена</button></form>';
  document.body.append(host);
  return {host,form:root.querySelector('form'), name:root.querySelector('input'), password:root.querySelector('input[type=password]'),
    error:root.querySelector('p'), cancel:root.querySelector('.cancel'), resume:root.querySelector('.saved')};
}
export async function authenticate({userId='',roomId,signal}) {
  const timed=()=>AbortSignal.any([signal,AbortSignal.timeout(30000)]);
  const saved=await restore(userId,roomId,timed());
  if (saved) return saved;
  signal.throwIfAborted();
  const {host,form,name,password,error,cancel,resume}=dialog();
  name.value=userId || ''; name.readOnly=!!userId;
  const previous=!userId && read(localStorage.getItem(latest));
  if(previous) { resume.hidden=false; resume.textContent='Продолжить как '+previous.userId; }
  let busy=false;
  const listeners=new AbortController();
  try {
    return await new Promise((resolve,reject)=>{
      function abort() { reject(new UserError('Вход отменён.','M_CANCELLED')); }
      async function run(reuse) {
        if (busy) return;
        busy=true; error.textContent='';
        const id=name.value.trim(), secret=password.value;
        password.value='';
        for(const e of form.elements) e.disabled=true;
        try {
          const selected=reuse ? (userId || previous.userId) : userId || (id.startsWith('@') ? id : '');
          // Only hold the account lock during a request, never while waiting for input.
          const limit=timed();
          const result=await navigator.locks.request(namespace+'login',{signal:limit},async()=>{
            const active=await restore(selected,roomId,limit);
            if (active) return active;
            check(!reuse,'Сессия истекла. Войдите снова.');
            const fresh=await signIn(id,secret,userId,limit);
            try {
              const checked=await inspect(fresh,roomId,limit);
              limit.throwIfAborted();
              const other=read(fresh.userId);
              if (other) {
                const restored=await restore(fresh.userId,roomId,limit);
                if (restored) { await revoke(fresh); return restored; }
              }
              localStorage.setItem(accountKey(fresh.userId), JSON.stringify(fresh));
              try { localStorage.setItem(latest,fresh.userId); } catch { /* Optional manual-login suggestion. */ }
              return checked;
            } catch(e) {
              await revoke(fresh); throw e;
            }
          });
          resolve(result);
        } catch(e) {
          error.textContent=safe(e).message;
          if (reuse) resume.hidden=true;
          busy=false; for(const item of form.elements) item.disabled=false;
          password.focus();
        }
      }
      signal.addEventListener('abort',abort,{once:true,signal:listeners.signal});
      if(userId) window.addEventListener('storage',e=>{
        if(e.key===accountKey(userId) && read(userId)) void run(true);
      },{signal:listeners.signal});
      form.onsubmit=e=>{e.preventDefault(); void run(false);};
      cancel.onclick=abort;
      resume.onclick=()=>void run(true);
      form.onkeydown=e=>{ if(e.key==='Escape' && !busy) abort(); };
      if (userId) password.focus(); else if(previous) resume.focus(); else name.focus();
    });
  } finally { listeners.abort(); password.value=''; host.remove(); }
}


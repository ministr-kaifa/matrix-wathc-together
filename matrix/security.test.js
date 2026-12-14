import {test} from 'node:test';
import assert from 'node:assert/strict';
import {
  SERVER, API, MEGOLM, GAME_TYPES, ENCRYPTED, validate, authorizedUrl, profile,
  audit, transport, roomPath, verifyKeys, identity,
} from './protocol.js';
import {accountKey, read, forget} from './auth.js';

const userId='@a:example.test',roomId='!room:example.test';
const auth={userId,server:SERVER,deviceId:'WIDGETS_'+'0'.repeat(32),accessToken:'synthetic-fixture'};
const scope={roomId,userId,baseUrl:SERVER,types:[GAME_TYPES[0]]};
const url=path=>new URL(path,SERVER);
const transaction=type=>url(roomPath(roomId)+'/send/'+type+'/txn');
const makeState=(encrypted=true)=>({
  auth, verified:true, signal:new AbortController().signal,
  rooms:new Map([[roomId,{encrypted}]]),
  client:{getRoom:()=>({hasEncryptionStateEvent:()=>encrypted})},
  pending:new Map([['txn',{roomId,type:GAME_TYPES[0],encrypted}]]),
});
const envelope={algorithm:MEGOLM,session_id:'fixture',ciphertext:'x'.repeat(50)};

test('Only known game scopes and the pinned HTTPS server are valid',()=>{
  validate(scope);
  validate({...scope,roomId:'!modernRoomId'});
  for(const field of [{baseUrl:SERVER+'.example.org'},{roomId:'../room'},{userId:'alice'},{types:['m.room.message']}])
    assert.throws(()=>validate({...scope,...field}));
  for(const input of ['http://zverevo.bazagon.link/_matrix/client/versions',
    SERVER+'@evil.invalid/_matrix/client/versions',SERVER+'/_matrix/client/v3/sync?access_token=X',
    '//evil.invalid/_matrix/client/versions','/_matrix/../foo']) assert.throws(()=>authorizedUrl(input));
});

test('Credentials are account-scoped, never adopted from Element or the test widget',t=>{
  const saved=new Map();
  const before=Object.getOwnPropertyDescriptor(globalThis,'localStorage');
  Object.defineProperty(globalThis,'localStorage',{configurable:true,value:{getItem:k=>saved.get(k)||null,removeItem:k=>saved.delete(k)}});
  t.after(()=>{ if(before) Object.defineProperty(globalThis,'localStorage',before); else delete globalThis.localStorage; });
  const key=accountKey(userId);
  for(const candidate of [ {...auth,userId:'@wrong:example.test'}, {...auth,server:'https://other.invalid'},
    {...auth,deviceId:'E2EETEST_'+'0'.repeat(32)}, {...auth,deviceId:'OLD_ELEMENT'} ]) {
    saved.set(key,JSON.stringify(candidate)); assert.equal(read(userId),null);
  }
  saved.set(key,JSON.stringify(auth)); assert.deepEqual(read(userId),auth);
  forget({...auth,accessToken:'superseded'}); assert.deepEqual(read(userId),auth);
  forget(auth); assert.equal(read(userId),null);
});

test('The server must confirm both device ID and MXID; authenticated reads are restricted',async t=>{
  const mock=t.mock.method(globalThis,'fetch',(url,init)=>{
    assert.equal(url.origin,SERVER); assert.equal(init.redirect,'error'); assert.equal(init.credentials,'omit');
    assert.equal(init.headers.get('Authorization'),'Bearer synthetic-fixture');
    return Response.json({user_id:userId,device_id:'OTHER'});
  });
  await assert.rejects(identity(auth));
  await profile(auth,roomId,roomPath(roomId)+'/state/m.room.member/'+encodeURIComponent(userId));
  await assert.rejects(profile(auth,roomId,roomPath('!other')+'/state/m.room.member/'+encodeURIComponent(userId)));
  await assert.rejects(profile(auth,roomId,roomPath(roomId)+'/messages'));
  await assert.rejects(profile(auth,roomId,API+'/account/whoami',{method:'PUT'}));
  assert.equal(mock.mock.callCount(),2);
});

test('A replacement crypto store cannot reuse an existing device',()=>{
  const keys={ed25519:'a',curve25519:'b'};
  const published={keys:{'ed25519:D':'a','curve25519:D':'b'}};
  verifyKeys(published,keys,'D');
  assert.throws(()=>verifyKeys(published,null,'D'),{code:'M_KEYS_CHANGED'});
  assert.throws(()=>verifyKeys(published,{...keys,ed25519:'other'},'D'),{code:'M_KEYS_CHANGED'});
});

test('Wire guard enforces verified Megolm and rejects extra clear fields, wrong room or txn',async()=>{
  const state=makeState();
  const send=(type,body)=>audit(transaction(type),'PUT',body,state);
  await assert.rejects(send(GAME_TYPES[0],{action:'fixture'}));
  await assert.rejects(send(ENCRYPTED,{...envelope,body:'clear'}));
  await assert.rejects(send(ENCRYPTED,{...envelope,algorithm:'unknown'}));
  await assert.rejects(audit(url(roomPath('!other')+'/send/'+ENCRYPTED+'/txn'),'PUT',envelope,state));
  await assert.rejects(audit(url(roomPath(roomId)+'/send/'+ENCRYPTED+'/other'),'PUT',envelope,state));
  await send(ENCRYPTED,envelope);
  await assert.rejects(send(ENCRYPTED,envelope));
});

test('Plaintext requires an explicit Matrix M_NOT_FOUND, never a network or state failure',async t=>{
  const mock=t.mock.method(globalThis,'fetch',async()=>Response.json({errcode:'M_UNKNOWN'},{status:404}));
  const send=()=>audit(transaction(GAME_TYPES[0]),'PUT',{},makeState(false));
  await assert.rejects(send());
  mock.mock.mockImplementation(async()=>Response.json({algorithm:MEGOLM})); await assert.rejects(send());
  mock.mock.mockImplementation(async()=>Response.json({errcode:'M_FORBIDDEN'},{status:403})); await assert.rejects(send());
  mock.mock.mockImplementation(async()=>{throw new TypeError('network')}); await assert.rejects(send());
  mock.mock.mockImplementation(async()=>Response.json({errcode:'M_NOT_FOUND'},{status:404})); await send();
});

test('SAS is for own devices only; the Rust recovery queue cannot request private account secrets',async t=>{
  const mock=t.mock.method(globalThis,'fetch',async()=>Response.json({}));
  const request=transport(makeState());
  const toDevice=(type,id=userId)=>request(SERVER+API+'/sendToDevice/'+type+'/tx',{
    method:'PUT',body:JSON.stringify({messages:{[id]:{D:{transaction_id:'fixture'}}}})});
  await toDevice('m.secret.request');
  await assert.rejects(toDevice('m.secret.request','@other:test'));
  await assert.rejects(toDevice('m.key.verification.request','@other:test'));
  assert.equal(mock.mock.callCount(),0);
  await toDevice('m.key.verification.request'); assert.equal(mock.mock.callCount(),1);
});

test('Sync uses a room filter, no unrelated plaintext chat and no presence updates',async()=>{
  const state=makeState(); const out=url(API+'/sync?filter=123');
  await audit(out,'GET',null,state);
  const filter=JSON.parse(out.searchParams.get('filter'));
  assert.deepEqual(filter.room.rooms,[roomId]); assert.equal(out.searchParams.get('set_presence'),'offline');
  assert(filter.room.timeline.types.includes(ENCRYPTED)); assert(!filter.room.timeline.types.includes('m.room.message'));
});

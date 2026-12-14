import test from "node:test";
import assert from "node:assert/strict";
import { Session, MATRIX_ORIGIN, trustedOrigin } from "../src/matrix.js";
import { EVENT_TYPE, enqueue, control, empty } from "../src/model.js";
import { PRESENCE_TYPE } from "../src/viewers.js";

const ALICE="@alice:example.org", BOB="@bob:example.org", ROOM="!watch:example.org";
const delay=ms=>new Promise(r=>setTimeout(r,ms));
async function eventually(fn) {
  for(let i=0;i<100;i++){ if(fn()) return; await delay(12); }
  assert.ok(fn(),"Expected Matrix clients to converge");
}

// Test the app adapter, not replacement crypto. The browser test exercises
// real Matrix JS SDK + Rust crypto against an isolated Synapse.
function setup(t,open) {
  Object.defineProperty(globalThis,"navigator",{value:{onLine:true},configurable:true});
  globalThis.window=new EventTarget();
  globalThis.document=Object.assign(new EventTarget(),{hidden:false});
  const storage={
    getItem(key){return this[key]??null;},
    setItem(key,value){this[key]=value;},
    removeItem(key){delete this[key];},
  };
  Object.defineProperty(globalThis,"localStorage",{value:storage,configurable:true});
  const events=[], notices=[], clients=new Set(), calls=[], logouts=[], verified=[], profileReads=[];
  const fetch=t.mock.method(globalThis,"fetch",async()=>{throw new Error("Unexpected direct REST fallback");});
  const hooks={render(){},status(){},notify(text){notices.push(text);},viewers(){},onConnection(){}};
  const factory=async options=>{
    calls.push(options);
    if(open) return open(options);
    assert.deepEqual(options.types,[EVENT_TYPE,PRESENCE_TYPE]);
    assert.equal(options.baseUrl,MATRIX_ORIGIN);
    const sender=options.userId||BOB;
    const channel={
      userId:sender,roomId:options.roomId,encrypted:true,
      async request(path) {
        profileReads.push(path);
        return Response.json({membership:"join",displayname:sender===ALICE?"Alice":"Bob"});
      },
      async history({limit}) {
        return {chunk:events.slice().reverse().slice(0,limit)};
      },
      async send(type,content,txnId) {
        assert.match(txnId,/^[\da-f-]{36}$/);
        assert.ok([EVENT_TYPE,PRESENCE_TYPE].includes(type));
        const event={type,content,sender,event_id:"$"+events.length,room_id:options.roomId,origin_server_ts:Date.now()};
        events.push(event);
        for (const listener of clients) listener.onEvent(event);
        return {event_id:event.event_id};
      },
      verify(){verified.push(sender);},
      logout(){logouts.push(sender);options.onLogout();},
      close(){clients.delete(options);},
    };
    clients.add(options);
    return channel;
  };
  const make=(params={user:ALICE,room:ROOM})=>{
    const s=new Session(params,hooks,factory);
    t.after(()=>s.disconnect());
    return s;
  };
  t.after(()=>assert.equal(fetch.mock.callCount(),0));
  return {make,storage,events,notices,calls,logouts,verified,profileReads};
}

test("untrusted hosts and malformed room/account scopes never open the shared login",async t=>{
  const {make,calls}=setup(t);
  assert.equal(trustedOrigin(MATRIX_ORIGIN+"/"),MATRIX_ORIGIN);
  for (const base of ["https://zverevo.bazagon.link.evil.test","http://zverevo.bazagon.link",MATRIX_ORIGIN+"@evil.test",MATRIX_ORIGIN+"/other"]) {
    await assert.rejects(make({base,room:ROOM,user:ALICE}).login(),/недоверенный/);
  }
  await assert.rejects(make({room:ROOM,user:"alice"}).login(),/пользователя/);
  await assert.rejects(make({}).login("bad"),/комнаты/);
  assert.equal(calls.length,0);
});

test("wrong account, wrong room or an unverified encryption mode cannot enable controls",async t=>{
  const channel={userId:BOB,roomId:ROOM,encrypted:true,close(){}};
  const {make}=setup(t,()=>channel);
  const a=make();
  await assert.rejects(a.login(),/другой аккаунт/);
  assert.equal(a.writable,false);
  channel.userId=ALICE;
  channel.roomId="!other:test";
  await assert.rejects(a.login(),/комнату/);
  channel.roomId=ROOM;
  channel.encrypted=undefined;
  await assert.rejects(a.login(),/комнату/);
  assert.equal(a.writable,false);
});

test("queue, play/pause, presence and history share one SDK session per viewer without direct REST",async t=>{
  const {make,storage,events,notices,calls,verified,logouts,profileReads}=setup(t);
  const old="watch-together:matrix:v1:";
  storage.setItem(old+"1",JSON.stringify({user:ALICE,token:"legacy-alice"}));
  storage.setItem(old+"2",JSON.stringify({user:BOB,token:"legacy-bob"}));
  storage.setItem("other",JSON.stringify({user:ALICE}));
  const alice=make(),bob=make({});
  await alice.login();
  await eventually(()=>alice.writable);
  assert.equal(storage.getItem(old+"1"),null);
  assert.ok(storage.getItem(old+"2"));
  assert.ok(storage.getItem("other"));
  assert.ok(profileReads[0].endsWith("/state/m.room.member/"+encodeURIComponent(ALICE)));
  await assert.rejects(alice.sendEvent(alice.conn,"m.room.message",{body:"blocked"}),/Недопустимый/);
  assert.ok(alice.apply(s=>enqueue(s,"https://files.example.org/watch.webm",Date.now(),alice.params.user)));
  await eventually(()=>events.some(e=>e.type===EVENT_TYPE&&e.content.kind==="update"));
  await bob.login(ROOM);
  await eventually(()=>bob.writable&&bob.state.queue.length===1);
  assert.equal(bob.state.queue[0].by, ALICE);
  assert.equal(bob.params.user,BOB);
  assert.ok(bob.apply(s=>control(s,true,0)));
  await eventually(()=>alice.state.playback?.playing);
  assert.ok(alice.apply(s=>control(s,false,700)));
  await eventually(()=>!bob.state.playback?.playing);
  assert.equal(bob.state.playback.ms,700);
  await eventually(()=>events.some(e=>e.type===PRESENCE_TYPE));
  assert.equal(notices.length,0);
  await alice.verify();
  assert.deepEqual(verified,[ALICE]);
  calls[1].onLogout();
  assert.equal(bob.conn,null);
  assert.equal(bob.state.queue.length,0);
  assert.equal(alice.state.queue.length,1);
  await alice.logout();
  assert.deepEqual(logouts,[ALICE]);
  assert.equal(alice.writable,false);
  assert.equal(alice.state.queue.length,0);
});

test("early sync, empty filtered pages, duplicates and cross-room events during startup",async t=>{
  const state=enqueue(empty(),"https://files.example.org/watch.webm",Date.now(),ALICE);
  const event={type:EVENT_TYPE,sender:ALICE,event_id:"$queue",room_id:ROOM,
    content:{v:1,widget:"watch-together",client:"test",kind:"update",state}};
  const pages=[];
  const {make,calls}=setup(t,options=>{
    options.onEvent(event);
    return {
      userId:ALICE,roomId:ROOM,encrypted:true,close(){},
      request:async()=>Response.json({membership:"join"}),
      send:async()=>({event_id:"$ack"}),
      history:async({from,limit})=>{
        if(limit===50) return {chunk:[]};
        pages.push(from);
        return from?{chunk:[event]}:{chunk:[],end:"next"};
      },
    };
  });
  const a=make();
  await a.login();
  await eventually(()=>a.writable);
  const otherState=enqueue(state,"https://files.example.org/other.webm");
  calls[0].onEvent({...event,event_id:"$spoof",room_id:"!other",content:{...event.content,state:otherState}});
  calls[0].onEvent({...event,content:{...event.content,state:otherState}});
  assert.equal(a.state.queue.length,1);
  assert.deepEqual(pages,[undefined,"next"]);
});

test("failed encrypted sends roll back optimistic changes and never retry in plaintext",async t=>{
  const types=[];
  const {make,notices}=setup(t,()=>({
    userId:ALICE,roomId:ROOM,encrypted:true,close(){},
    request:async()=>Response.json({membership:"join"}),
    history:async()=>({chunk:[]}),
    async send(type,body) {types.push(body.kind);throw new Error("Missing session keys");},
  }));
  const a=make();
  await a.login();
  await eventually(()=>a.writable);
  assert.ok(a.apply(s=>enqueue(s,"https://files.example.org/watch.webm")));
  await eventually(()=>!a.pending.length);
  assert.equal(a.state.queue.length,0);
  assert.deepEqual(types,["hello","update"]);
  assert.equal(notices.length,1);
});

test("plain rooms still use SDK; reconnect and stale callback cannot cross sessions",async t=>{
  const {make,calls}=setup(t,()=>({
    userId:ALICE,roomId:ROOM,encrypted:false,close(){},
    request:async()=>Response.json({membership:"join"}),
    history:async()=>({chunk:[]}),
    async send(){return {event_id:"$ack"};},
  }));
  const a=make();
  await a.login();
  await eventually(()=>a.writable);
  a.disconnect();
  await a.login();
  await eventually(()=>a.writable);
  calls[0].onLogout();
  assert.ok(a.writable);
  a.apply(s=>enqueue(s,"https://videos.example/foo.mp4"));
  await eventually(()=>a.committed.queue.length===1);
});

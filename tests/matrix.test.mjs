import test from "node:test";
import assert from "node:assert/strict";
import { Session, MATRIX_ORIGIN, matrixRequest, trustedOrigin } from "../src/matrix.js";
import { EVENT_TYPE, enqueue, control } from "../src/model.js";
import { PRESENCE_TYPE } from "../src/viewers.js";

const ALICE="@alice:example.org", BOB="@bob:example.org", ROOM="!watch:example.org";
const delay=ms=>new Promise(r=>setTimeout(r,ms));
async function eventually(fn) {
  for(let i=0;i<100;i++){ if(fn()) return; await delay(12); }
  assert.ok(fn(),"Expected Matrix clients to converge");
}
async function abortableDelay(signal) {
  await new Promise((ok,fail)=>{
    const stop=()=>{clearTimeout(timer); fail(signal.reason);};
    const timer=setTimeout(()=>{signal.removeEventListener("abort",stop); ok();},12);
    signal.addEventListener("abort",stop,{once:true});
    if(signal.aborted) stop();
  });
}

test("token auth is limited to the configured HTTPS server and never follows redirects",async t=>{
  let count=0;
  t.mock.method(globalThis,"fetch",async (u,o)=>{
    count++;
    assert.equal(u.origin,MATRIX_ORIGIN);
    assert.equal(o.headers.Authorization,"Bearer mock_token");
    assert.equal(o.redirect,"error");
    assert.equal(o.credentials,"omit");
    assert.equal(o.referrerPolicy,"no-referrer");
    assert.ok(!String(u).includes("mock_token"));
    return Response.json({user_id:ALICE});
  });
  assert.equal(trustedOrigin(MATRIX_ORIGIN+"/"),MATRIX_ORIGIN);
  for (const origin of ["https://zverevo.bazagon.link.evil.test","http://zverevo.bazagon.link",MATRIX_ORIGIN+"@evil.test",MATRIX_ORIGIN+"/other"]) {
    await assert.rejects(matrixRequest(origin,"/_matrix/client/v3/account/whoami","mock_token"),/Недоверенный/);
  }
  assert.deepEqual(await matrixRequest(MATRIX_ORIGIN,"/_matrix/client/v3/account/whoami","mock_token"),{user_id:ALICE});
  assert.equal(count,1);
});

test("two standalone token clients share only one room's queue, recover the history, and keep working when encryption is enabled",async t=>{
  Object.defineProperty(globalThis,"navigator",{value:{onLine:true},configurable:true});
  globalThis.window=new EventTarget();
  globalThis.document=Object.assign(new EventTarget(),{hidden:false});
  const storage={
    getItem(key){return this[key]??null;},
    setItem(key,value){this[key]=value;},
    removeItem(key){delete this[key];},
  };
  Object.defineProperty(globalThis,"localStorage",{value:storage,configurable:true});
  storage.setItem("another-widget",JSON.stringify({token:"bob_mock"}));
  const saved=()=>Object.entries(storage).filter(([k])=>k.startsWith("watch-together:")).map(([,v])=>JSON.parse(v));
  const events=[], notices=[];
  const encryption={type:"m.room.encryption",state_key:"",content:{algorithm:"m.megolm.v1.aes-sha2"}};
  let encrypted=false, revoked=false, whoami=0;
  t.mock.method(globalThis,"fetch",async (url, opts)=>{
    assert.equal(url.origin,MATRIX_ORIGIN);
    const auth=opts.headers.Authorization;
    const user=auth==="Bearer bob_mock"?BOB:ALICE;
    const path=decodeURIComponent(url.pathname);
    if(revoked && user===BOB) return Response.json({errcode:"M_UNKNOWN_TOKEN"},{status:401});
    if(path.endsWith("/whoami")) {whoami++;return Response.json({user_id:user});}
    if(path.includes("/state/m.room.member/")){
      assert.ok(path.endsWith("/"+user));
      return Response.json({membership:"join",displayname:user===ALICE?"Alice":"Bob"});
    }
    if(path.endsWith("/messages")){
      assert.ok(path.includes(ROOM));
      const {types}=JSON.parse(url.searchParams.get("filter"));
      return Response.json({chunk:events.filter(e=>types.includes(e.type)).slice().reverse()});
    }
    if(path.endsWith("/sync")){
      const {room}=JSON.parse(url.searchParams.get("filter"));
      assert.deepEqual(room.rooms,[ROOM]);
      const since=Number(url.searchParams.get("since"));
      if(url.searchParams.has("since")) await abortableDelay(opts.signal);
      assert.ok(room.state.types.includes(encryption.type));
      return Response.json({next_batch:String(events.length),rooms:{join:{[ROOM]:{
        state:{events:encrypted && !url.searchParams.has("since")?[encryption]:[]},
        timeline:{events:events.slice(since)},
      }}}});
    }
    if(path.includes("/send/")){
      assert.ok(path.includes(ROOM));
      const type=path.split("/send/")[1].split("/")[0];
      assert.ok(type===EVENT_TYPE || type===PRESENCE_TYPE);
      assert.equal(opts.method,"PUT");
      assert.ok(!opts.body.includes("_mock"));
      const event_id="$"+events.length;
      events.push({type,event_id,sender:user,origin_server_ts:Date.now(),content:JSON.parse(opts.body)});
      return Response.json({event_id});
    }
    throw new Error("Unexpected request "+path);
  });
  const hooks={render(){},status(){},notify(text){notices.push(text);},viewers(){},onConnection(){}};
  const alice=new Session({room:ROOM,user:ALICE},hooks);
  const bob=new Session({},hooks);
  t.after(()=>{alice.disconnect();bob.disconnect();});
  await assert.rejects(alice.login("bob_mock"),/другому аккаунту/);
  assert.deepEqual(saved(),[]);
  assert.equal(events.length,0);
  await alice.login("alice_mock");
  await eventually(()=>alice.writable);
  assert.deepEqual(saved(),[{room:ROOM,user:ALICE,token:"alice_mock"}]);
  for (const other of [{room:"!other:server"},{user:BOB},{widget:"other"},{base:"https://evil.example"}]) {
    const unused=new Session({room:ROOM,user:ALICE,...other},hooks);
    assert.equal(unused.restore(),null);
  }
  assert.equal(whoami,2);
  assert.equal(notices.length,0);
  encrypted=true;
  events.push(encryption);
  await eventually(()=>alice.conn?.encrypted && alice.writable);
  await assert.rejects(alice.sendEvent(alice.conn,"m.room.message",{body:"blocked"}),/Недопустимый/);
  assert.equal(events.filter(e=>e.type==="m.room.message").length,0);
  assert.ok(alice.apply(s=>enqueue(s,"https://files.example.org/watch.webm",Date.now(),alice.params.user)));
  await eventually(()=>events.some(e=>e.type===EVENT_TYPE&&e.content.kind==="update"));
  await bob.login("bob_mock",ROOM);
  await eventually(()=>bob.writable&&bob.state.queue.length===1);
  assert.equal(bob.state.queue[0].by, ALICE);
  assert.ok(bob.conn.encrypted);
  assert.equal(notices.filter(text=>text.includes("без сквозного шифрования")).length,2);
  assert.equal(saved().length,2);
  const resumed=new Session({},hooks);
  t.after(()=>resumed.disconnect());
  await resumed.restore();
  await eventually(()=>resumed.writable && resumed.state.queue.length===1);
  assert.equal(whoami,4);
  assert.equal(resumed.params.user,BOB);
  assert.equal(resumed.params.room,ROOM);
  assert.equal(saved().length,2);
  assert.ok(bob.apply(s=>control(s,true,0)));
  await eventually(()=>alice.state.playback?.playing);
  assert.ok(alice.apply(s=>control(s,false,700)));
  await eventually(()=>!bob.state.playback?.playing);
  assert.equal(bob.state.playback.ms,700);
  revoked=true;
  await eventually(()=>bob.conn===null);
  await eventually(()=>resumed.conn===null);
  assert.equal(bob.state.queue.length,0);
  assert.deepEqual(saved(),[{room:ROOM,user:ALICE,token:"alice_mock"}]);
  assert.ok(storage.getItem("another-widget"));
  alice.disconnect();
  assert.deepEqual(saved(),[]);
  assert.equal(alice.restore(),null);
  assert.equal(bob.restore(),null);
});

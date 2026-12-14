import test from "node:test";
import assert from "node:assert/strict";
import { Session, MATRIX_ORIGIN, matrixRequest, trustedOrigin } from "../src/matrix.js";
import { EVENT_TYPE, enqueue, control } from "../src/model.js";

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

test("two standalone token clients share only one room's queue, recover the history, and reject encrypted rooms",async t=>{
  Object.defineProperty(globalThis,"navigator",{value:{onLine:true},configurable:true});
  globalThis.window=new EventTarget();
  globalThis.document=Object.assign(new EventTarget(),{hidden:false});
  const events=[];
  let encrypted=false, revoked=false;
  t.mock.method(globalThis,"fetch",async (url, opts)=>{
    assert.equal(url.origin,MATRIX_ORIGIN);
    const auth=opts.headers.Authorization;
    const user=auth==="Bearer bob_mock"?BOB:ALICE;
    const path=decodeURIComponent(url.pathname);
    if(revoked && user===BOB) return Response.json({errcode:"M_UNKNOWN_TOKEN"},{status:401});
    if(path.endsWith("/whoami")) return Response.json({user_id:user});
    if(path.includes("/state/m.room.member/")){
      assert.ok(path.endsWith("/"+user));
      return Response.json({membership:"join",displayname:user===ALICE?"Alice":"Bob"});
    }
    if(path.endsWith("/state/m.room.encryption"))
      return encrypted ? Response.json({algorithm:"m.megolm.v1.aes-sha2"}) : Response.json({errcode:"M_NOT_FOUND"},{status:404});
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
      return Response.json({next_batch:String(events.length),rooms:{join:{[ROOM]:{timeline:{events:events.slice(since)}}}}});
    }
    if(path.includes("/send/")){
      assert.ok(path.includes(ROOM));
      const type=path.split("/send/")[1].split("/")[0];
      const event_id="$"+events.length;
      events.push({type,event_id,sender:user,origin_server_ts:Date.now(),content:JSON.parse(opts.body)});
      return Response.json({event_id});
    }
    throw new Error("Unexpected request "+path);
  });
  const hooks={render(){},status(){},notify(){},viewers(){},onConnection(){}};
  const alice=new Session({room:ROOM,user:ALICE},hooks);
  const bob=new Session({},hooks);
  t.after(()=>{alice.disconnect();bob.disconnect();});
  await assert.rejects(alice.login("bob_mock"),/другому аккаунту/);
  encrypted=true;
  await assert.rejects(alice.login("alice_mock"),/зашифрована/);
  assert.equal(events.length,0);
  encrypted=false;
  await alice.login("alice_mock");
  await eventually(()=>alice.writable);
  assert.ok(alice.apply(s=>enqueue(s,"https://files.example.org/watch.webm",Date.now(),alice.params.user)));
  await eventually(()=>events.some(e=>e.type===EVENT_TYPE&&e.content.kind==="update"));
  await bob.login("bob_mock",ROOM);
  await eventually(()=>bob.writable&&bob.state.queue.length===1);
  assert.equal(bob.state.queue[0].by, ALICE);
  assert.ok(bob.apply(s=>control(s,true,0)));
  await eventually(()=>alice.state.playback?.playing);
  assert.ok(alice.apply(s=>control(s,false,700)));
  await eventually(()=>!bob.state.playback?.playing);
  assert.equal(bob.state.playback.ms,700);
  revoked=true;
  await eventually(()=>bob.conn===null);
  assert.equal(bob.state.queue.length,0);
});

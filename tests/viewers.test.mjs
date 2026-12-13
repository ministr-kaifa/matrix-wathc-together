import test from "node:test";
import assert from "node:assert/strict";
import {PRESENCE_TYPE, TTL, Roster, Viewers, safeMxc, thumbnail} from "../src/viewers.js";
const params={user:"@amy:example.test",room:"!room",widget:"test-widget"};
const now=1780000000000;
const event=(sender=params.user,client="a",seq=1,kind="join",extra={})=>({
  type:PRESENCE_TYPE, sender, room_id:params.room, origin_server_ts:now,
  content:{kind,v:1,widget:params.widget,client,seq,...extra}
});

test("viewers are Matrix senders in this particular room/widget, not the roster or a claimed identity",()=>{
  const roster=new Roster(params);
  const spoof=event("@bob:example.test","b",1,"join",{
    sender:"@fake:example.test",
    profile:{id:"@other:example.test",displayname:"Боб \u202eИванов",avatar_url:"https://tracker.test/profile"},
  });
  assert.equal(roster.observe(spoof,now),true);
  assert.deepEqual(roster.list(now),[{id:"@bob:example.test",self:false,name:"Боб Иванов",initials:"БИ",mxc:null}]);
  for(const other of [{...event(),room_id:"!other"},{...event(),type:"m.room.member"},
    event("@u:test","c",1,"join",{widget:"unrelated"}), {...event(),sender:undefined},
    {...event(),state_key:""},event(params.user,"c",1,"invalid"),event(params.user,"c",0),
    {...event(),unsigned:{age:TTL}}, {...event(),origin_server_ts:now-TTL-3}]) {
    assert.equal(roster.observe(other,now),false);
  }
  roster.observe(event(params.user,"x",1,"join",{profile:{avatar_url:"mxc://home.example/a_b-12"}}),now);
  assert.deepEqual(roster.list(now)[0],{id:params.user,name:"amy",self:true,initials:"A",mxc:"mxc://home.example/a_b-12"});
});

test("leases deduplicate devices, expire and ignore reordered messages after departure",()=>{
  const roster=new Roster(params);
  roster.observe(event(),now);
  roster.observe(event(params.user,"new"),now);
  assert.equal(roster.list(now).length,1);
  roster.observe(event(params.user,"a",3,"gone"),now);
  assert.equal(roster.list(now).length,1);
  assert.equal(roster.observe(event(params.user,"a",2,"here"),now),false);
  const pulse={...event(params.user,"new",2,"here"),origin_server_ts:now+45000};
  roster.observe(pulse,now+45000);
  assert.equal(roster.list(now+TTL+100).length,1);
  assert.equal(roster.list(now+TTL+45001).length,0);
  assert.equal(roster.observe(event(),now+TTL+50000),false);
});

test("media is strictly MXC, rejects tracking, traversal, secrets and active formats",async()=>{
  for (const uri of ["mxc://home:8448/media42","mxc://host.test/abc","mxc://[2001:db8::1]/xyz"]) assert.equal(safeMxc(uri),uri);
  for (const uri of ["mxc://host/../evil","mxc://host/..","mxc://host:99999/id","mxc://host/id?access_token=A","mxc://host/id#frag","mxc://a@b/id","mxc://host/%2F","data:image/png;base64,abc","https://external.test/photo.png",{},null]) assert.equal(safeMxc(uri),null);
  assert.equal(await thumbnail(new Blob(['<svg onload="alert(1)"/>'],{type:"image/png"})),null);
  assert.equal(await thumbnail(new Blob([new Uint8Array(2*1024*1024+1)])),null);
});

test("optional permissions only ask for the viewer's own profile; no roster or token",()=>{
  const reads=[];
  const api={requestCapabilityToSendEvent(){},requestCapabilityToReceiveEvent(){},requestCapability(){},
    requestCapabilityToReceiveState(type,key){reads.push([type,key]);},on(){},hasCapability(){return false;}};
  const viewers=new Viewers({params,api},()=>{throw new Error("presence denied");});
  assert.deepEqual(reads,[["m.room.member",params.user]]);
  viewers.start();
  assert.equal(viewers.started,false);
  viewers.receive(event());
  assert.deepEqual(viewers.roster.list(),[]);
  viewers.member({room_id:params.room,type:"m.room.member",state_key:"@other:example.test",content:{membership:"join",displayname:"someone"}});
  assert.deepEqual(viewers.profile,{});
});

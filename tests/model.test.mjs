import test from "node:test";
import assert from "node:assert/strict";
import {parseMedia, widgetParams, command, decode, empty, enqueue, merge, control, advance, position, LIMIT} from "../src/model.js";

const a = "https://example.org/a.mp4", b = "https://example.org/b.webm";
const start = 1730000000000;
test("canonical public videos only",()=>{
  for (const url of ["https://www.youtube.com/watch?v=M7lc1UVf-VE&list=secret","https://youtu.be/M7lc1UVf-VE?si=ref","https://m.youtube.com/shorts/M7lc1UVf-VE","https://www.youtube-nocookie.com/embed/M7lc1UVf-VE"]) {
    assert.equal(parseMedia(url).url,"https://youtu.be/M7lc1UVf-VE");
  }
  assert.equal(parseMedia(b+"#t=34").url,b);
  for (const url of ["javascript:alert()","https://example.com/post","https://localhost/a.mp4","https://127.0.0.1/a.mp4","https://[::1]/a.mp4","http://example.org/movie.mp4","https://example.test/a.mp4?access_token=X","https://alice:pwd@site.test/a.mp4","https://youtu.be/abcd", "https://youtube.com.fake.example/watch?v=M7lc1UVf-VE"]) {
    assert.equal(parseMedia(url),null,url);
  }
});
test("fragment params and clean subpath install command",()=>{
  const base="https://ministr-kaifa.github.io/matrix-wathc-together/";
  assert.equal(command(base+"index.html?scalar_token=secret#/?roomId=!R"),"/addwidget "+base+"#/?widgetId=$matrix_widget_id&roomId=$matrix_room_id&userId=$matrix_user_id");
  const p=widgetParams(base+"?parentUrl=https%3A%2F%2Fapp.element.io&widgetId=foo#/?userId=%40test%3Aa.test&roomId=%21room");
  assert.deepEqual(p,{widget:"foo",user:"@test:a.test",room:"!room",parent:"https://app.element.io"});
});
test("concurrent viewers enqueue distinct tracks; old snapshots cannot undo a skip",()=>{
  const first=enqueue(empty(),a,start);
  const x=enqueue(first,a,start+1),y=enqueue(first,b,start+1);
  const both=merge(x,y);
  assert.deepEqual(both,merge(y,x));
  assert.equal(both.queue.length,3);
  assert.deepEqual(merge(both,both),both);
  const play=control(both,true,2300,start+5);
  const next=advance(play,play.queue[0].id,start+6);
  assert.equal(next.playback.playing,true);
  assert.equal(next.playback.ms,0);
  assert.equal(next.queue.length,2);
  assert.deepEqual(merge(next,play),next);
  assert.deepEqual(advance(next,play.queue[0].id),next);
  const alsoNext=advance(play,play.queue[0].id,start+7);
  assert.equal(merge(next,alsoNext).queue.length,2);
});
test("playback follows clock, survives joining and does not drift on pause",()=>{
  const q=enqueue(empty(),a,start);
  const play=control(q,true,1234.5,start+1);
  assert.equal(position(play.playback,start+1001),2235);
  const stop=control(play,false,4900,start+1100);
  assert.equal(position(stop.playback,start+990000),4900);
  assert.deepEqual(merge(play,stop),stop);
  assert.deepEqual(decode(JSON.parse(JSON.stringify(stop))),stop);
  assert.equal("volume" in stop.playback,false);
  const ended=advance(stop,q.queue[0].id,start+1150);
  assert.deepEqual(merge(ended,stop).queue,[]);
  const fresh=enqueue(ended,b,start+1200);
  assert.deepEqual(merge(fresh,q),fresh);
});
test("malformed external data is ignored; no local volume in decoded data",()=>{
  const q=enqueue(empty(),a,start);
  for (const input of [{},{...q,queue:[null]},{...q,playback:{...q.playback,ms:Infinity}},{...q,playback:{...q.playback,at:-1}},{...q,queue:[{...q.queue[0],url:"javascript:alert(1)"}]},{...q,queue:Array(LIMIT+1).fill(q.queue[0])}]) assert.equal(decode(input),null);
  assert.deepEqual(decode({...q,volume:0,playback:{...q.playback,volume:1}}),q);
});
test("out of order playback controls and stale snapshots converge",()=>{
  const q=enqueue(empty(),a,start);
  const pa=control(q,false,5100,start+200);
  const pl=control(q,true,1200,start+100);
  const added=enqueue(q,b,start+20);
  assert.deepEqual(merge(merge(added,pl),pa),merge(merge(pa,pl),added));
  assert.equal(merge(pa,pl).playback.ms,5100);
});

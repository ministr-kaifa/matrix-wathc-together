import test from "node:test";
import assert from "node:assert/strict";
import {parseMedia, widgetParams, command, decode, empty, enqueue, merge, control, advance, position, reorder, LIMIT, HISTORY_LIMIT} from "../src/model.js";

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
  const p=widgetParams(base+"?widgetId=foo#/?userId=%40test%3Aa.test&roomId=%21room&matrix_base_url=https%3A%2F%2Fzverevo.bazagon.link");
  assert.deepEqual(p,{widget:"foo",user:"@test:a.test",room:"!room",base:"https://zverevo.bazagon.link"});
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

const videos = ["one","two","three","four"].map(name=>"https://example.org/"+name+".webm");
const initial = () => videos.reduce((s,url,i)=>enqueue(s,url,start+i,"@user"+i+":example.org"),empty());

test("only pending videos can move, without touching playback or authors",()=>{
  const playing=control(initial(),true,8000,start+30);
  const item=playing.queue[3];
  const next=reorder(playing,item.id,1,start+31);
  assert.deepEqual(next.queue.map(t=>t.url),[videos[0],videos[3],videos[1],videos[2]]);
  assert.equal(next.queue[1].by,"@user3:example.org");
  assert.equal(next.playback,playing.playback);
  assert.equal(reorder(playing,playing.queue[0].id,2),playing);
  for (const index of [0,4,0.5,-1,3]) assert.equal(reorder(playing,item.id,index),playing);
  assert.deepEqual(decode(JSON.parse(JSON.stringify(next))),next);
  assert.deepEqual(merge(next,playing),next);
});
test("out of order advance keeps older pending videos and history on late join",()=>{
  let s=initial();
  const old=s;
  s=reorder(s,s.queue[3].id,1,start+10);
  const ranked=s;
  for (let i=0;i<2;i++) s=advance(s,s.queue[0].id,start+20+i);
  assert.deepEqual(s.queue.map(t=>t.url),videos.slice(1,3));
  assert.deepEqual(s.history.map(t=>t.url),[videos[3],videos[0]]);
  assert.equal(s.history[0].by,"@user3:example.org");
  assert.deepEqual(merge(s,old),s);
  assert.deepEqual(merge(s,ranked),s);
  assert.deepEqual(merge(empty(),decode(JSON.parse(JSON.stringify(s)))),s);
  for (const initial of [old,ranked,s]) assert.deepEqual(merge(merge(initial,s),old),s);
});
test("concurrent reorder, seek and extra video converge independently",()=>{
  const q=initial();
  const order=reorder(q,q.queue[3].id,1,start+10);
  const other=reorder(q,q.queue[2].id,1,start+9);
  const seek=control(q,false,5000,start+14);
  const add=enqueue(q,a,start+13,"@new:example.org");
  const joined=merge(merge(order,seek),merge(add,other));
  assert.deepEqual(joined,merge(merge(other,add),merge(seek,order)));
  assert.deepEqual(joined.queue,[...order.queue,add.queue.at(-1)]);
  assert.deepEqual(joined.playback,seek.playback);
  assert.deepEqual(decode(joined),joined);
});
test("bounded history, legacy input, malformed ranking, history and attribution",()=>{
  const q=initial();
  const {floor,queue,playback}=q;
  assert.deepEqual(decode({floor,queue,playback}),q);
  for (const ids of [[queue[0].id],[queue[1].id,queue[1].id],["unknown"]]) {
    assert.equal(decode({...q,order:{rev:queue[0].id,ids}}),null);
  }
  for (const by of ["not-a-user","@name:\nexample.org","@"+"x".repeat(256)+":example.org",42]) {
    assert.equal(decode({...q,queue:[{...queue[0],by}]}),null);
  }
  assert.equal(decode({...q,history:[{...queue[0],ended:queue[0].id}]}),null);
  let s=empty();
  for (let i=0;i<HISTORY_LIMIT+3;i++) {
    s=enqueue(s,a,start+2*i);
    s=advance(s,s.queue[0].id,start+2*i+1);
  }
  assert.equal(s.history.length,HISTORY_LIMIT);
  assert.deepEqual(decode(s),s);
  assert.deepEqual(merge(s,empty()),s);
  assert.equal(decode({...s,history:[...s.history,s.history[0]]}),null);
});

"""Isolated test of the actual Matrix Widget API bridge and avatar handling.
Uses local headless Chromium and three simulated host frames, not a live Matrix room.
"""
from pathlib import Path
import functools, http.server, os, subprocess, tempfile, threading
from playwright.sync_api import sync_playwright
ROOT=Path(__file__).resolve().parents[1]
SCRIPT="""
import {Session} from "./src/matrix.js";
import {widgetParams} from "./src/model.js";
window.people=[];
window.instance=new Session(widgetParams(location.href), {
  viewers: list=>window.people=list, status: state=>window.statusText=state,
  notify:()=>{}, render:()=>{},
});
"""
HOST="""
<!doctype html><body><script>
const windows=new Map(),reads=[],images=[],outgoing=[],room='!room',wid='widget';
let seq=0;
function send(win,action,data) {
 win.postMessage({api:'toWidget',widgetId:wid,action,data,requestId:'host-'+(++seq)},location.origin);
}
function add(name,mode='all') {
 const f=document.createElement('iframe');
 f.id=f.name=name;
 const user='@'+name+':test';
 f.src='/widget.html?widgetId='+wid+'&parentUrl='+encodeURIComponent(location.origin)+'#/?roomId='+encodeURIComponent(room)+'&userId='+encodeURIComponent(user);
 f.onload=()=>send(f.contentWindow,'capabilities',{});
 document.body.append(f);
 windows.set(f.contentWindow,{name,mode,user});
}
function member(user){
 return {room_id:room,type:'m.room.member',state_key:user,content:{
   membership:'join',displayname:user==='@alice:test'?'Алиса Рыжая':'Новичок',
   avatar_url:user==='@alice:test'?'mxc://home.example/face':'https://external.test/tracker'
 }};
}
addEventListener('message',e=>{
 const win=e.source, from=windows.get(win), req=e.data;
 if(!from || !req.action || req.widgetId!==wid) return;
 const reply=response=>win.postMessage({...req,response},location.origin);
 if(req.response){
  if(req.action==='capabilities'){
    let caps=req.response.capabilities;
    if(from.mode==='bare') caps=caps.filter(k=>k.endsWith('.watch_together.v1'));
    if(from.mode==='initials') caps=caps.filter(k=>!k.includes('m.room.member')&&!k.includes('download_file'));
    send(win,'notify_capabilities',{approved:caps});
    if(from.mode==='all') send(win,'update_state',{state:[member('@stranger:test'),member(from.user)]});
  }
  return;
 }
 if(req.action==='supported_api_versions') reply({supported_versions:['org.matrix.msc2871','org.matrix.msc2762','org.matrix.msc2876','org.matrix.msc4039']});
 if(req.action==='org.matrix.msc2876.read_events'){
   if(req.data.type==='m.room.member') reads.push([from.user,req.data.state_key]);
   reply({events:[]});
 }
 if(req.action==='org.matrix.msc4039.download_file'){
   images.push(req.data.content_uri);
   const cv=document.createElement('canvas');cv.width=cv.height=16;
   cv.getContext('2d').fillRect(0,0,16,16);
   cv.toBlob(file=>reply({file}),'image/png');
 }
 if(req.action==='send_event'){
   const event={room_id:room, type:req.data.type, content:req.data.content,sender:from.user,event_id:'$'+(++seq),origin_server_ts:Date.now()};
   outgoing.push(event);
   reply({room_id:room,event_id:event.event_id});
   for (const [peer,entry] of windows) if (peer!==win && entry.mode!=='bare') send(peer,'send_event',event);
 }
});
add('alice');add('bob');add('denied','bare');
</script>
"""
class Handler(http.server.SimpleHTTPRequestHandler):
    def log_message(self,*args): pass
def main():
  with tempfile.TemporaryDirectory() as tmp:
    root=Path(tmp)
    (root/'index.html').write_text('<meta charset="UTF-8">'+HOST,encoding='utf-8')
    (root/'widget.html').write_text('<!doctype html><script src="/widget.js"></script>',encoding='utf-8')
    subprocess.run(['node','-e',"""require('esbuild').buildSync({stdin:{contents:process.argv[1],resolveDir:process.cwd()},bundle:true,outfile:process.argv[2]})""",SCRIPT,str(root/'widget.js')],cwd=ROOT,check=True)
    server=http.server.ThreadingHTTPServer(('127.0.0.1',0),functools.partial(Handler,directory=tmp))
    threading.Thread(target=server.serve_forever,daemon=True).start()
    with sync_playwright() as pw:
      browser=pw.chromium.launch(executable_path=os.environ.get('CHROMIUM') or None,headless=True,args=['--no-sandbox','--disable-dev-shm-usage'])
      page=browser.new_page()
      errors=[]; externals=[]
      page.on('pageerror',lambda error:errors.append(str(error)))
      page.on('request',lambda r:externals.append(r.url) if not r.url.startswith('http://127.0.0.1:') else None)
      page.set_default_timeout(7000)
      page.goto('http://127.0.0.1:'+str(server.server_port))
      a,b,no=[page.frame(name=x) for x in ('alice','bob','denied')]
      for f in (a,b,no): f.wait_for_function("statusText==='room'")
      a.wait_for_function('people.length===2 && people[0].self && people[0].avatar')
      b.wait_for_function('people.length===2 && people[0].self && people[1].avatar')
      assert no.evaluate('instance.writable && people.length===0')
      assert a.evaluate("people[0].name==='Алиса Рыжая' && people[0].initials==='АР' && people[0].avatar.startsWith('data:image/png;base64,')")
      assert b.evaluate("people[0].name==='Новичок' && people[0].avatar===null")
      assert page.evaluate("reads.length===2 && reads.every(([a,b])=>a===b)")
      assert page.evaluate("images.length===2 && images.every(m=>m==='mxc://home.example/face')")
      assert page.evaluate("!JSON.stringify(outgoing).includes('external.test') && !JSON.stringify(outgoing).includes('data:image')")
      page.evaluate("add('low','initials')")
      page.wait_for_function("document.querySelector('#low').contentWindow.people?.length===3")
      low=page.frame(name='low')
      assert low.evaluate("people.every(p=>!p.avatar) && people[0].name==='low'")
      a.wait_for_function('people.length===3')
      page.evaluate("send(document.querySelector('#bob').contentWindow,'visibility',{visible:false})")
      a.wait_for_function("people.length===2 && !people.some(p=>p.id==='@bob:test')")
      page.evaluate("send(document.querySelector('#bob').contentWindow,'visibility',{visible:true})")
      a.wait_for_function("people.length===3 && people.some(p=>p.id==='@bob:test')")
      assert not errors,errors
      assert not externals,externals
      print('PASS: authenticated SDK sender, self-only profile, two local avatars, fallback, denied optional caps, late joining, hide/resume, no external traffic.')
      browser.close()
    server.shutdown()
if __name__=='__main__': main()

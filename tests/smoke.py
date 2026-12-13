"""Browser smoke test: two Matrix-style widget iframes, no live room or sign-in required."""
import http.server, os, shutil, subprocess, tempfile, threading, functools
from pathlib import Path
from playwright.sync_api import sync_playwright, expect
ROOT=Path(__file__).resolve().parents[1]
TYPE="io.github.ministr_kaifa.watch_together.v1"
HOST="""
<!doctype html><meta charset="utf-8"><style>iframe {width:600px;height:930px;border:none}</style>
<body><script>
 const room='!test:example.test',widget='shared',api='toWidget',clients=new Map();
 let id=0, events=[], hideHistory=false, failed=false;
 function post(win,message) { win.postMessage(message,location.origin); }
 function request(win,action,data={}) {
   post(win,{api,widgetId:widget,requestId:'req'+(++id),action,data});
 }
 function add(name,denied=false) {
   const frame=document.createElement('iframe');
   frame.name=frame.id=name;
   frame.src='/matrix-wathc-together/?widgetId='+widget+'&parentUrl='+encodeURIComponent(location.origin)+'#/?roomId='+encodeURIComponent(room)+'&userId='+encodeURIComponent('@'+name+':example.test');
   frame.onload=()=>request(frame.contentWindow,'capabilities');
   document.body.append(frame);
   clients.set(frame.contentWindow,{name,denied});
 }
 window.addEventListener('message',e=>{
   const src=e.source, cl=clients.get(src), req=e.data;
   if(!cl || !req.action || req.widgetId!==widget) return;
   const reply=response=>post(src,{...req,response});
   if(req.response){
     if(req.action==='capabilities'){
       cl.asked=req.response.capabilities;
       request(src,'notify_capabilities',{approved:cl.denied?[]:cl.asked});
     }
     return;
   }
   if(req.action==='supported_api_versions') reply({supported_versions:['org.matrix.msc2871','org.matrix.msc2762','org.matrix.msc2876']});
   else if(req.action==='org.matrix.msc2876.read_events') reply({events:hideHistory?[]:events.slice(-50).reverse()});
   else if(req.action==='send_event') {
     if(failed){ failed=false; reply({error:{message:'No permission'}}); return; }
     const event={type:req.data.type,content:req.data.content,sender:'@'+cl.name+':example.test',room_id:room,event_id:'$'+(++id),origin_server_ts:Date.now()};
     events.push(event);
     reply({room_id:room,event_id:event.event_id});
     for (const [win,c] of clients) if(!c.denied && !c.off) request(win,'send_event',event);
   }
 });
 add('a'); add('b');
</script>
"""
class Handler(http.server.SimpleHTTPRequestHandler):
    def log_message(self,*args): pass
    def do_GET(self):
        if self.path=='/host':
            data=HOST.encode(); self.send_response(200); self.send_header('Content-type','text/html'); self.send_header('Content-Length',str(len(data))); self.end_headers(); self.wfile.write(data); return
        return super().do_GET()
def main():
  with tempfile.TemporaryDirectory() as root:
    tmp=Path(root)
    shutil.copytree(ROOT/'dist',tmp/'matrix-wathc-together')
    subprocess.run(['ffmpeg','-hide_banner','-loglevel','error','-f','lavfi','-i','color=c=blue:s=320x180:d=14','-c:v','libvpx','-deadline','realtime',str(tmp/'test.webm')],check=True)
    data=(tmp/'test.webm').read_bytes()
    server=http.server.ThreadingHTTPServer(('127.0.0.1',0),functools.partial(Handler,directory=root))
    threading.Thread(target=server.serve_forever,daemon=True).start()
    url='http://127.0.0.1:'+str(server.server_port)
    with sync_playwright() as pw:
      browser=pw.chromium.launch(executable_path=os.environ.get('CHROMIUM') or None,headless=True,args=['--no-sandbox','--autoplay-policy=no-user-gesture-required','--disable-dev-shm-usage'])
      page=browser.new_page(viewport={'width':1340,'height':980})
      page.set_default_timeout(6500)
      errors=[]
      page.on('pageerror',lambda e: errors.append(str(e)))
      page.on('console',lambda msg: print('console:',msg.type,msg.text[:180]) if msg.type in ['error','warning'] else None)
      def video(route):
          header=route.request.headers.get('range','')
          start=int(header.split('=')[1].split('-')[0] or '0') if header.startswith('bytes=') else 0
          headers={'accept-ranges':'bytes','access-control-allow-origin':'*'}
          if header: headers['content-range']=f'bytes {start}-{len(data)-1}/{len(data)}'
          route.fulfill(status=206 if header else 200,headers=headers,content_type='video/webm',body=data[start:])
      page.route('https://videos.example.test/**',video)
      page.goto(url+'/matrix-wathc-together/')
      expect(page.locator('#status')).to_have_text('Личный просмотр')
      assert not errors, errors
      for w in [1340,390,320]:
          page.set_viewport_size({'width':w,'height':900})
          assert page.evaluate('document.documentElement.scrollWidth<=innerWidth'),w
          if os.environ.get('SCREENSHOTS'): page.screenshot(path=str(Path(os.environ['SCREENSHOTS'])/('watch-'+str(w)+'.png')))
      page.locator('#url').fill('http://bad.example/x.mp4'); page.locator('#submit').click()
      expect(page.locator('#toast')).to_contain_text('HTTPS')
      expect(page.locator('#count')).to_have_text('0')
      page.set_viewport_size({'width':1340,'height':980})
      page.goto(url+'/host')
      a,b=[page.frame_locator('#'+name) for name in ['a','b']]
      def ready(f): expect(f.locator('#status')).to_have_text('В комнате')
      def add(f,name):
          f.locator('#url').fill('https://videos.example.test/'+name+'.webm')
          f.locator('#submit').click()
      def playing(f,on=True):
          expect(f.locator('#play')).to_have_attribute('aria-label','Пауза' if on else 'Воспроизвести')
          expect(f.locator('video')).to_have_js_property('paused',not on)
      def level(f,v):
          f.locator('#volume').fill(str(v))
          expect(f.locator('video')).to_have_js_property('volume',v/100)
      ready(a); ready(b)
      assert sorted(page.evaluate('[...clients.values()][0].asked'))==['org.matrix.msc2762.receive.event:'+TYPE,'org.matrix.msc2762.send.event:'+TYPE]
      add(a,'one'); expect(b.locator('#count')).to_have_text('1')
      expect(b.locator('#allow')).to_be_visible(); b.locator('#allow').click()
      expect(b.locator('#play')).to_be_enabled()
      add(b,'two'); expect(a.locator('#count')).to_have_text('2')
      a.locator('#play').click(); playing(a); playing(b)
      b.locator('#play').click(); playing(a,False); playing(b,False)
      b.locator('#seek').fill('5')
      expect(a.locator('#elapsed')).to_have_text('0:05')
      prior=page.evaluate('events.length')
      level(a,23); level(b,74)
      expect(a.locator('video')).to_have_js_property('volume',.23)
      assert page.evaluate('events.length')==prior
      assert not page.evaluate('JSON.stringify(events).includes("volume")')
      page.evaluate("add('late')")
      late=page.frame_locator('#late')
      ready(late); expect(late.locator('#count')).to_have_text('2')
      late.locator('#allow').click(); expect(late.locator('#elapsed')).to_have_text('0:05')
      page.evaluate("clients.get(document.querySelector('#b').contentWindow).off=true")
      page.frame(name='b').evaluate("window.dispatchEvent(new Event('offline'))")
      expect(b.locator('#submit')).to_be_disabled()
      add(a,'three'); expect(a.locator('#count')).to_have_text('3')
      page.evaluate("clients.get(document.querySelector('#b').contentWindow).off=false")
      page.frame(name='b').evaluate("window.dispatchEvent(new Event('online'))")
      ready(b); expect(b.locator('#count')).to_have_text('3')
      page.evaluate("hideHistory=true;add('peer')")
      peer=page.frame_locator('#peer')
      ready(peer); expect(peer.locator('#count')).to_have_text('3')
      page.evaluate("hideHistory=false;add('denied',true)")
      denied=page.frame_locator('#denied')
      expect(denied.locator('#status')).to_have_text('Нет разрешений')
      expect(denied.locator('#submit')).to_be_disabled()
      b.locator('#play').click(); playing(a)
      a.locator('#seek').fill('13.6')
      expect(a.locator('#count')).to_have_text('2')
      expect(b.locator('#count')).to_have_text('2')
      expect(b.locator('li b').first).to_have_text('two.webm')
      playing(b)
      a.locator('#play').click(); playing(b,False)
      expect(a.locator('video')).to_have_js_property('volume',.23)
      expect(b.locator('video')).to_have_js_property('volume',.74)
      page.evaluate('failed=true')
      add(a,'fail'); expect(a.locator('#toast')).to_contain_text('не подтвердил')
      expect(a.locator('#count')).to_have_text('2')
      a.locator('#next').click(); expect(b.locator('#count')).to_have_text('1')
      assert not errors,errors
      print('PASS: standalone desktop/mobile, SDK handshake, room add, shared queue, pause, seek, private volume, late join, network recovery, peers, denial, auto-advance, rollback and skip.')
      browser.close()
    server.shutdown()
if __name__=='__main__': main()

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
   else if(req.action==='org.matrix.msc2876.read_events') reply({events:hideHistory?[]:events.filter(e=>e.type===req.data.type).slice(-50).reverse()});
   else if(req.action==='send_event') {
     if(failed && req.data.content.kind==='update'){ failed=false; reply({error:{message:'No permission'}}); return; }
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
      asked=set(page.evaluate('[...clients.values()][0].asked'))
      for typ in (TYPE,TYPE.replace('.v1','.presence.v1')):
          assert {'org.matrix.msc2762.receive.event:'+typ,'org.matrix.msc2762.send.event:'+typ}<=asked,asked
      assert {'org.matrix.msc2762.receive.state_event:m.room.member#@a:example.test','org.matrix.msc4039.download_file'}<=asked,asked
      expect(a.locator('#viewers .avatar')).to_have_count(2)
      expect(b.locator('#viewers .avatar')).to_have_count(2)
      expect(b.locator('#viewers .avatar').first).to_have_attribute('title','b · @b:example.test')
      add(a,'one'); expect(b.locator('#count')).to_have_text('1')
      expect(b.locator('#allow')).to_be_visible(); b.locator('#allow').click()
      expect(b.locator('#play')).to_be_enabled()
      add(b,'two'); expect(a.locator('#count')).to_have_text('2')
      a.locator('#play').click(); playing(a); playing(b)
      b.locator('#play').click(); playing(a,False); playing(b,False)
      b.locator('#seek').fill('5')
      expect(a.locator('#elapsed')).to_have_text('0:05')
      prior=page.evaluate('events.filter(e=>e.content.kind==="update").length')
      level(a,23); level(b,74)
      expect(a.locator('video')).to_have_js_property('volume',.23)
      assert page.evaluate('events.filter(e=>e.content.kind==="update").length')==prior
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
      expect(a.locator('tr.planned b')).to_have_text(['three.webm','two.webm'])
      expect(b.locator('tr.planned .author')).to_have_text(['a','b'])
      expect(b.locator('tr.current .author')).to_have_text('a')
      a.locator('tr.planned .grip').first.drag_to(a.locator('tr.planned .grip').last)
      for f in (a,b,late):
          expect(f.locator('tr.planned b')).to_have_text(['two.webm','three.webm'])
          expect(f.locator('#elapsed')).to_have_text('0:05')
          playing(f,False)
      page.evaluate("hideHistory=true;add('peer')")
      peer=page.frame_locator('#peer')
      ready(peer); expect(peer.locator('#count')).to_have_text('3')
      expect(peer.locator('tr.planned b')).to_have_text(['two.webm','three.webm'])
      b.locator('tr.planned .grip').last.press('ArrowUp')
      for f in (a,b,late,peer):
          expect(f.locator('tr.planned b')).to_have_text(['three.webm','two.webm'])
      # A finger can drag the handle without turning the entire table into a
      # non-scrollable surface. The actual player remains paused across moves.
      page.locator('#a').evaluate('f=>f.style.width="390px"')
      page.evaluate("scrollTo(0,0)")
      cdp=page.context.new_cdp_session(page)
      cdp.send('Emulation.setTouchEmulationEnabled',{'enabled':True})
      def touch_drag(f):
          first=f.locator('tr.planned .grip').first.bounding_box()
          last=f.locator('tr.planned .grip').last.bounding_box()
          x=first['x']+first['width']/2
          y=first['y']+first['height']/2
          for i in range(6):
              point={'x':x,'y':y+(last['y']-first['y'])*i/5}
              cdp.send('Input.dispatchTouchEvent',{'type':'touchMove' if i else 'touchStart','touchPoints':[point]})
          cdp.send('Input.dispatchTouchEvent',{'type':'touchEnd','touchPoints':[]})
      touch_drag(a)
      expect(b.locator('tr.planned b')).to_have_text(['two.webm','three.webm'])
      touch_drag(a)
      expect(b.locator('tr.planned b')).to_have_text(['three.webm','two.webm'])
      expect(a.locator('#elapsed')).to_have_text('0:05')
      cdp.detach()
      page.locator('#a').evaluate('f=>f.style.width="600px"')
      page.evaluate("hideHistory=false;add('denied',true)")
      denied=page.frame_locator('#denied')
      expect(denied.locator('#status')).to_have_text('Нет разрешений')
      expect(denied.locator('#submit')).to_be_disabled()
      b.locator('#play').click(); playing(a)
      a.locator('#seek').fill('13.6')
      expect(a.locator('#count')).to_have_text('2')
      expect(b.locator('#count')).to_have_text('2')
      expect(b.locator('tr.current b')).to_have_text('two.webm')
      expect(b.locator('tr.watched b')).to_have_text('one.webm')
      expect(b.locator('tbody b')).to_have_text(['three.webm','two.webm','one.webm'])
      playing(b)
      a.locator('#play').click(); playing(b,False)
      expect(a.locator('video')).to_have_js_property('volume',.23)
      expect(b.locator('video')).to_have_js_property('volume',.74)
      if os.environ.get('SCREENSHOTS'):
          for w in (1100,600,390,320):
              page.locator('#a').evaluate('(f,w)=>f.style.width=w+"px"',w)
              assert page.frame(name='a').evaluate('document.documentElement.scrollWidth<=innerWidth'),w
              page.locator('#a').screenshot(path=str(Path(os.environ['SCREENSHOTS'])/('room-'+str(w)+'.png')))
      page.evaluate('failed=true')
      add(a,'fail'); expect(a.locator('#toast')).to_contain_text('не подтвердил')
      expect(a.locator('#count')).to_have_text('2')
      a.locator('#next').click(); expect(b.locator('#count')).to_have_text('1')
      expect(b.locator('tr.watched b')).to_have_text(['two.webm','one.webm'])
      page.evaluate("add('again')")
      again=page.frame_locator('#again')
      ready(again)
      expect(again.locator('tbody b')).to_have_text(['three.webm','two.webm','one.webm'])
      expect(again.locator('tr.watched .author')).to_have_count(2)
      assert not errors,errors
      print('PASS: standalone desktop/mobile, SDK handshake, room add, viewer stack, author, mouse/touch drag, keyboard reorder, history, pause, seek, private volume, late join, network recovery, peers, denial, auto-advance, rollback and skip.')
      browser.close()
    server.shutdown()
if __name__=='__main__': main()

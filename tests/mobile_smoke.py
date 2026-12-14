"""Element desktop iframe and mobile smoke with synthetic Matrix and YouTube."""
import os
import pathlib
import threading
import time
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

from playwright.sync_api import sync_playwright

root = pathlib.Path(__file__).resolve().parents[1]
server = ThreadingHTTPServer(("127.0.0.1", 0), partial(SimpleHTTPRequestHandler, directory=root / "dist"))
threading.Thread(target=server.serve_forever, daemon=True).start()
app = os.environ.get("WATCH_TEST_URL", f"http://127.0.0.1:{server.server_port}/")
origin = "https://zverevo.bazagon.link"
room = "!phone:test.example"
updates = []
encrypted = {"type":"m.room.encryption", "state_key":"", "content":{"algorithm":"m.megolm.v1.aes-sha2"}}
allowed = {"io.github.ministr_kaifa.watch_together.v1", "io.github.ministr_kaifa.watch_together.presence.v1"}
revoked = set()
users = {"Bearer mock_alice": "@alice:test.example", "Bearer mock_bob": "@bob:test.example"}
cors = {
    "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET,PUT,OPTIONS",
    "Access-Control-Allow-Headers": "authorization,content-type",
}
youtube_stub = """
window.YT = {Player: function(frame, spec) {
  try { parent.document.body; window.bridgeIsolated = false; }
  catch { window.bridgeIsolated = true; }
  let state=-1, position=0;
  Object.assign(this,{getCurrentTime:()=>position,getDuration:()=>120,getPlayerState:()=>state,
    setVolume(){},mute(){},unMute(){},seekTo(t){position=t;},
    playVideo(){state=1;spec.events.onStateChange({data:1});},
    pauseVideo(){state=2;spec.events.onStateChange({data:2});}});
  setTimeout(()=>spec.events.onReady(),0);
}};
window.onYouTubeIframeAPIReady();
"""

def mock_matrix(route, request):
    if request.method == "OPTIONS":
        route.fulfill(status=204, headers=cors)
        return
    assert "mock_" not in request.url
    account = users[request.headers["authorization"]]
    if account in revoked:
        route.fulfill(status=401, json={"errcode":"M_UNKNOWN_TOKEN"}, headers=cors)
        return
    path = request.url.split("?")[0]
    if path.endswith("/whoami"):
        payload = {"user_id": account}
    elif "/state/m.room.member/" in path:
        payload = {"membership": "join", "displayname": account[1:].split(":")[0].title()}
    elif path.endswith("/messages"):
        payload = {"chunk": list(reversed(updates))}
    elif path.endswith("/sync"):
        from urllib.parse import urlparse, parse_qs
        since = int(parse_qs(urlparse(request.url).query).get("since", ["0"])[0])
        payload = {"next_batch": str(len(updates)), "rooms": {"join": {
            room: {"state": {"events":[encrypted]}, "timeline": {"events": updates[since:]}}}}}
    elif "/send/" in path:
        assert path.split("/send/",1)[1].split("/")[0] in allowed
        assert request.method == "PUT" and "mock_" not in request.post_data
        event_id = f"$mock{len(updates)}"
        updates.append({"type": path.split("/send/",1)[1].split("/")[0], "event_id": event_id,
                        "sender": account, "content": request.post_data_json, "origin_server_ts": int(time.time()*1000)})
        payload = {"event_id": event_id}
    else:
        raise AssertionError(path)
    route.fulfill(json=payload, headers=cors)

def desktop_iframe(browser, block_storage=False):
    context = browser.new_context(viewport={"width":1280, "height":820})
    context.route(origin+"/**", mock_matrix)
    if block_storage:
        context.add_init_script("""Object.defineProperty(window, 'localStorage', {
            get() { throw new DOMException('Storage blocked', 'SecurityError'); }
        })""")
    # Match the sandbox used by Element Web's AppTile on a different origin.
    flags = ("allow-forms allow-popups allow-popups-to-escape-sandbox "
             "allow-same-origin allow-scripts allow-presentation allow-downloads")
    widget=app
    if app.startswith("http://127.0.0.1:"):
        # Keep both mocked origins HTTPS without reaching from a public origin into localhost.
        widget="https://watch.test/"
        for asset in (root/"dist").iterdir():
            if asset.is_file():
                url=widget+("" if asset.name=="index.html" else asset.name)
                context.route(url,lambda r,req,asset=asset:r.fulfill(path=asset))
    src = widget+"#/?roomId=%21phone%3Atest.example&amp;userId=%40alice%3Atest.example&amp;widgetId=watch-together"
    host = "https://element.test/"
    context.route(host, lambda r:r.fulfill(content_type="text/html",body=(
        f'<iframe src="{src}" sandbox="{flags}" width="960" height="700"></iframe>')))
    page=context.new_page()
    page.set_default_timeout(12000)
    page.goto(host)
    frame=page.frame_locator("iframe")
    field=frame.locator("#authToken")
    field.wait_for()
    assert field.get_attribute("type")=="password"
    assert frame.locator("#authRoom").is_hidden()
    assert frame.locator("#external,a[target=_blank]").count()==0
    assert page.evaluate("document.querySelector('iframe').contentDocument===null")
    field.fill("mock_alice")
    frame.locator("#authSubmit").click()
    frame.locator("#submit:enabled").wait_for()
    assert field.input_value()==""
    assert len(context.pages)==1 and "mock_" not in page.frames[1].url
    page.reload()
    if block_storage:
        field.wait_for()
        assert frame.locator("#submit").is_disabled()
    else:
        frame.locator("#submit:enabled").wait_for()
        assert frame.locator("#authPanel").is_hidden()
        frame.locator("#authToggle").click()
        field.wait_for()
        page.reload()
        field.wait_for()
        assert frame.locator("#submit").is_disabled()
    context.close()

with sync_playwright() as p:
    browser = p.chromium.launch(executable_path=os.environ.get("CHROMIUM"), headless=True)
    desktop_iframe(browser)
    desktop_iframe(browser, block_storage=True)
    print("Element desktop iframe login, restore, logout, blocked-storage fallback: OK")
    contexts = [
        browser.new_context(**{k:v for k,v in p.devices["iPhone 13"].items() if k != "default_browser_type"}),
        browser.new_context(viewport={"width":320,"height":620}, is_mobile=True, has_touch=True, device_scale_factor=2),
    ]
    pages=[]
    for context,user in zip(contexts,["alice","bob"]):
        context.route(origin+"/**", mock_matrix)
        context.route("https://www.youtube.com/iframe_api",lambda r:r.fulfill(body=youtube_stub,content_type="text/javascript"))
        context.route("https://www.youtube-nocookie.com/**",lambda r:r.fulfill(body="<!doctype html><title>Player</title>",content_type="text/html"))
        context.route("https://www.youtube.com/oembed**",lambda r:r.fulfill(json={"title":"Test video"},headers={"Access-Control-Allow-Origin":"*"}))
        context.route("https://i.ytimg.com/**",lambda r:r.abort())
        page=context.new_page()
        page.set_default_timeout(12000)
        page.goto(app+"#/?roomId=%21phone%3Atest.example")
        assert page.locator("#copy,#install,#poster").count()==0
        assert page.locator("#stage").evaluate("""e => {
            const s=getComputedStyle(e);
            return s.backgroundImage==='none' && s.backgroundColor!==getComputedStyle(document.body).backgroundColor;
        }""")
        page.locator("#authToken").fill("mock_"+user)
        page.locator("#authSubmit").click()
        page.locator("#submit:enabled").wait_for()
        assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
        assert page.locator("#authPanel").is_hidden()
        assert "mock_" not in page.url
        assert page.evaluate("""token=>Object.entries(localStorage).some(([k,v])=>k.startsWith('watch-together:') && JSON.parse(v).token===token)
            && !Object.values(sessionStorage).some(v=>v.includes(token))""", "mock_"+user)
        assert page.locator("#authToken").input_value()==""
        page.reload()
        page.locator("#submit:enabled").wait_for()
        assert page.locator("#authPanel").is_hidden()
        assert page.locator("#authToggle").inner_text()=="Выйти"
        pages.append(page)
    a,b=pages
    # A direct visit and an ordinary (non-opaque) iframe must not load the SDK.
    direct=contexts[0].new_page()
    direct.goto(app+"youtube.html#v=M7lc1UVf-VE")
    assert direct.evaluate("!window.YT && !document.querySelector('script[src*=iframe_api]')")
    direct.close()
    assert a.evaluate("""async () => {
        const f=document.createElement('iframe');
        f.src='./youtube.html#v=M7lc1UVf-VE';
        const loaded=new Promise(resolve=>{f.onload=resolve;});
        document.body.append(f);
        await loaded;
        const clean=f.contentWindow.origin===window.origin && !f.contentWindow.YT
            && f.contentDocument.querySelector('script[src="./youtube.js"]')
            && !f.contentDocument.querySelector('script[src*=iframe_api]');
        f.remove();
        return clean;
    }""")
    a.locator("#url").fill("https://youtu.be/M7lc1UVf-VE")
    a.locator("#submit").click()
    b.locator("#list tr.current").wait_for()
    for page in pages:
        page.locator("#play:enabled").wait_for()
        bridge=next(f for f in page.frames if "youtube.html" in f.url)
        assert bridge.evaluate("window.bridgeIsolated") is True
    b.locator("#play").click()
    a.locator('#play[aria-label="Пауза"]').wait_for()
    a.locator("#play").click()
    b.locator('#play[aria-label="Воспроизвести"]').wait_for()
    a.locator("#volume").evaluate("(e) => {e.value=20;e.dispatchEvent(new Event('input',{bubbles:true}));}")
    assert b.locator("#volume").input_value()=="70"
    a.locator("#authToggle").click()
    a.locator("#authToken").wait_for()
    assert a.evaluate("!Object.values(localStorage).some(v=>v.includes('mock_'))")
    a.reload()
    a.locator("#authToken").wait_for()
    assert a.locator("#submit").is_disabled()
    revoked.add("@bob:test.example")
    b.locator("#authToken").wait_for()
    assert b.evaluate("!Object.values(localStorage).some(v=>v.includes('mock_'))")
    assert {e["type"] for e in updates}==allowed
    # A rejected session on startup must not leave the stale token on disk.
    b.evaluate("""() => localStorage.setItem(
        'watch-together:matrix:v1:'+JSON.stringify(['https://zverevo.bazagon.link','!phone:test.example','','watch-together']),
        JSON.stringify({user:'@bob:test.example',room:'!phone:test.example',token:'mock_bob'}))""")
    b.reload()
    b.locator("#authError:not(:empty)").wait_for()
    assert b.evaluate("!Object.values(localStorage).some(v=>v.includes('mock_'))")
    browser.close()
server.shutdown()
print("Mobile token restore, logout, HTTP 401, encrypted-room queue, isolated YouTube, pause and volume: OK")

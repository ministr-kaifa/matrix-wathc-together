"""Mobile-browser smoke using a synthetic Matrix server and YouTube player."""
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
app = f"http://127.0.0.1:{server.server_port}/"
origin = "https://zverevo.bazagon.link"
room = "!phone:test.example"
updates = []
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
    account = users[request.headers["authorization"]]
    path = request.url.split("?")[0]
    if path.endswith("/whoami"):
        payload = {"user_id": account}
    elif "/state/m.room.member/" in path:
        payload = {"membership": "join", "displayname": account[1:].split(":")[0].title()}
    elif path.endswith("/state/m.room.encryption"):
        route.fulfill(status=404, json={"errcode":"M_NOT_FOUND"}, headers=cors)
        return
    elif path.endswith("/messages"):
        payload = {"chunk": list(reversed(updates))}
    elif path.endswith("/sync"):
        from urllib.parse import urlparse, parse_qs
        since = int(parse_qs(urlparse(request.url).query).get("since", ["0"])[0])
        payload = {"next_batch": str(len(updates)), "rooms": {"join": {
            room: {"timeline": {"events": updates[since:]}}}}}
    elif "/send/" in path:
        event_id = f"$mock{len(updates)}"
        updates.append({"type": path.split("/send/",1)[1].split("/")[0], "event_id": event_id,
                        "sender": account, "content": request.post_data_json, "origin_server_ts": int(time.time()*1000)})
        payload = {"event_id": event_id}
    else:
        raise AssertionError(path)
    route.fulfill(json=payload, headers=cors)

with sync_playwright() as p:
    browser = p.chromium.launch(executable_path=os.environ.get("CHROMIUM"), headless=True)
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
        page.goto(app+"#/?roomId=%21phone%3Atest.example")
        page.locator("#authToken").fill("mock_"+user)
        page.locator("#authSubmit").click()
        page.locator("#submit:enabled").wait_for()
        assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
        assert page.locator("#authPanel").is_hidden()
        assert "mock_" not in page.url
        assert page.evaluate("!Object.values(localStorage).some(v=>v.includes('mock_')) && !Object.values(sessionStorage).some(v=>v.includes('mock_'))")
        pages.append(page)
    a,b=pages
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
    browser.close()
server.shutdown()
print("Mobile token sign-in, queue sharing, isolation, pause and volume: OK")

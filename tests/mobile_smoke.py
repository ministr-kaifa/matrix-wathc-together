"""Browser contract tests. Set FIXTURE_* to also run against a disposable local Synapse."""
import asyncio
import html
import json
import mimetypes
import os
from pathlib import Path
import re
import time
from urllib.parse import unquote, urlencode, urlsplit

from playwright.async_api import async_playwright

root = Path(__file__).resolve().parents[1] / "dist"
app = "https://watch.test/matrix-wathc-together/"
origin = "https://zverevo.bazagon.link"
host = "https://element.test/"
allowed = {"io.github.ministr_kaifa.watch_together.v1", "io.github.ministr_kaifa.watch_together.presence.v1"}
fixture = os.getenv("FIXTURE_HOME")
if fixture:
    import httpx
    if not re.fullmatch(r"http://127\.0\.0\.1:[0-9]+", fixture):
        raise ValueError("This test accepts only a disposable Synapse on loopback")
    rooms = json.loads(Path(os.environ["FIXTURE_RESULT"]).read_text())
    users = [os.environ["FIXTURE_ALICE"], os.environ["FIXTURE_BOB"]]
    password = os.environ["FIXTURE_PASSWORD"]
else:
    rooms = {"encrypted": "!phone:test.example", "plaintext": "!plain:test.example"}
    users = ["@alice:test.example", "@bob:test.example"]
    password = "smoke-test-only"

youtube_stub = """
<title>Player</title><script>
try { parent.document.body; window.bridgeIsolated = false; }
catch { window.bridgeIsolated = true; }
let state=-1, position=0, client, clientOrigin;
const send=(event, info)=>parent.postMessage(JSON.stringify({event,info,
    id:client.id,channel:client.channel}),clientOrigin);
const sample=()=>send('infoDelivery',{currentTime:position,duration:120,playerState:state});
window.addEventListener('message',({data, origin, source})=>{
    if(source!==parent) return;
    let msg; try { msg=JSON.parse(data); } catch { return; }
    if(msg.event==='listening'&&!client) {
        client=msg;clientOrigin=origin;sample();send('onReady',null);
    } else if(client&&msg.id===client.id&&msg.event==='command') {
        if(msg.func==='playVideo') {state=1;send('onStateChange',state);sample();}
        if(msg.func==='pauseVideo') {state=2;send('onStateChange',state);sample();}
        if(msg.func==='seekTo') {position=msg.args[0];sample();}
    }
});
</script>
"""

# No actual credentials and no Matrix traffic in the standalone adapter test.
session_stub = """
export async function openMatrixSession(options) {
  const {roomId,userId,types,onEvent,onLogout}=options;
  const key='smoke:'+userId;
  if (!localStorage.getItem(key)) {
    const field=document.createElement('input');
    field.type='password';
    document.body.prepend(field);
    await new Promise(resolve=>field.addEventListener('keydown',e=>{if(e.key==='Enter')resolve();}));
    field.remove();
    localStorage.setItem(key,'synthetic');
  }
  let since=0, busy=false;
  const id=setInterval(async()=>{
    if (busy) return;
    busy=true;
    const rows=await window.historySlice(since);
    for(const row of rows) {
      since++;
      if (row.room_id===roomId && types.includes(row.type)) onEvent(row);
    }
    busy=false;
  },50);
  return {
    roomId,userId,encrypted:roomId==='!phone:test.example',
    request:async()=>Response.json({membership:'join',displayname:userId.slice(1).split(':')[0]}),
    history:async()=>({chunk:(await window.historySlice(0)).filter(e=>e.room_id===roomId).reverse()}),
    send:(type,content)=>window.sendToRoom({type,content,sender:userId,room_id:roomId}),
    verify(){document.body.dataset.verified='called';},
    logout(){localStorage.removeItem(key);onLogout();},close(){clearInterval(id);}
  };
}
"""

events, errors, sends, logins = [], [], [], []


def emit(event):
    assert event["type"] in allowed
    event.update(event_id=f"$test{len(events)}", origin_server_ts=int(time.time()*1000))
    events.append(event)
    return {"event_id": event["event_id"]}


async def start(browser, client, user, room_kind="encrypted", desktop=False, width=320):
    room_id = rooms[room_kind]
    url = app + "#/?" + urlencode(dict(roomId=room_id, userId=user, widgetId="watch-together", matrix_base_url=origin))
    context = await browser.new_context(
        viewport={"width": 1200 if desktop else width, "height": 820},
        is_mobile=not desktop, has_touch=not desktop)
    if not fixture:
        await context.expose_function("historySlice", lambda since: events[since:])
        await context.expose_function("sendToRoom", emit)
    flags = "allow-forms allow-popups allow-popups-to-escape-sandbox allow-same-origin allow-scripts allow-presentation allow-downloads"

    async def route_request(route, request):
        target = request.url
        try:
            assert password not in target and "access_token=" not in target
            if target.startswith(origin + "/"):
                assert fixture, "unexpected direct Matrix request outside SDK"
                suffix = target[len(origin):]
                path = unquote(urlsplit(suffix).path)
                assert path.startswith("/_matrix/")
                if request.method == "POST" and path.endswith("/login"):
                    logins.append(user)
                if request.method == "PUT" and "/send/" in path:
                    event_type = path.split("/send/",1)[1].split("/")[0]
                    assert f"/rooms/{room_id}/" in path
                    if room_kind=="encrypted":
                        assert event_type=="m.room.encrypted", "plaintext fallback"
                        payload = request.post_data_json
                        assert payload["algorithm"]=="m.megolm.v1.aes-sha2" and payload["ciphertext"]
                        assert set(payload)<={"algorithm", "ciphertext", "session_id", "sender_key", "device_id"}
                        assert "youtu.be" not in request.post_data
                    else:
                        assert event_type in allowed
                    sends.append((room_kind, event_type))
                headers = {k:v for k,v in request.headers.items() if k in ("authorization","content-type")}
                response = await client.request(request.method,fixture+suffix,headers=headers,content=request.post_data_buffer)
                return await route.fulfill(status=response.status_code, body=response.content, headers={
                    "Content-Type": response.headers.get("content-type","application/json"),
                    "Access-Control-Allow-Origin":"*","Access-Control-Allow-Headers":"authorization,content-type",
                    "Access-Control-Allow-Methods":"GET,POST,PUT,OPTIONS,DELETE",
                })
            assert "authorization" not in request.headers and password not in (request.post_data or "")
            if target==host:
                return await route.fulfill(content_type="text/html",body=(
                    f'<iframe src="{html.escape(url)}" sandbox="{flags}" width="960" height="700"></iframe>'))
            if target.startswith(app):
                name = urlsplit(target[len(app):]).path or "index.html"
                if not fixture and name=="matrix/session.js":
                    return await route.fulfill(body=session_stub,content_type="text/javascript")
                asset = (root/name).resolve()
                if not asset.is_relative_to(root) or not asset.is_file():
                    return await route.fulfill(status=404,body="")
                return await route.fulfill(path=asset,content_type=mimetypes.guess_type(name)[0] or "application/octet-stream")
            if target.startswith("https://www.youtube-nocookie.com/"):
                return await route.fulfill(content_type="text/html",body=youtube_stub)
            if target.startswith("https://www.youtube.com/oembed"):
                return await route.fulfill(json={"title":"Test video"},headers={"Access-Control-Allow-Origin":"*"})
            if target.startswith("https://i.ytimg.com/") or target.endswith("/favicon.ico"):
                return await route.abort()
            raise AssertionError("Unexpected external resource")
        except AssertionError as error:
            errors.append(str(error))
            await route.abort()
        except Exception as error:
            if not page.is_closed() and "has been closed" not in str(error):
                errors.append("route: "+type(error).__name__)
            try:
                await route.abort()
            except Exception:
                pass

    await context.route("**/*",route_request)
    page=await context.new_page()
    page.set_default_timeout(20000)
    page.on("pageerror",lambda exc:errors.append("pageerror: "+type(exc).__name__))
    await page.goto(host if desktop else url)
    frame = page.frame_locator("iframe").first if desktop else page
    assert await frame.locator("#copy,#install,#poster,#authToken,a[target=_blank]").count()==0
    assert await frame.locator("#stage").evaluate("""e => {
        const s=getComputedStyle(e);
        return s.backgroundImage==='none' && s.backgroundColor!==getComputedStyle(document.body).backgroundColor;
    }""")
    if desktop:
        assert await page.evaluate("document.querySelector('iframe').contentDocument===null")
    field=frame.locator("input[type=password]:visible").first
    await field.wait_for()
    await field.fill(password)
    await field.press("Enter")
    await frame.locator("#submit:enabled").wait_for()
    assert await frame.locator("#verify").is_visible()
    assert len(context.pages)==1
    assert await frame.locator("body").evaluate("e=>e.ownerDocument.documentElement.scrollWidth <= e.ownerDocument.defaultView.innerWidth")
    return context,page,frame


async def run(browser,client):
    ca,pa,a = await start(browser,client,users[0],desktop=True)
    assert not errors, errors
    if not fixture:
        await a.locator("#verify").click()
        await a.locator("body[data-verified=called]").wait_for()
    # Alice shares the first video before Bob signs in. A new Megolm device
    # cannot assume access to earlier messages; hello/sync must catch it up.
    await a.locator("#viewers .avatar").first.wait_for()
    await a.locator("#url").fill("https://youtu.be/M7lc1UVf-VE")
    await a.locator("#submit").click()
    await a.locator("#play:enabled").wait_for()
    cb,pb,b = await start(browser,client,users[1])
    await b.locator("#viewers .avatar").first.wait_for()
    await b.locator("#list tr.current").wait_for()
    # The only YouTube code lives in a direct cross-origin iframe.
    for page,frame in ((pa,a),(pb,b)):
        await frame.locator("#play:enabled").wait_for()
        player = next(f for f in page.frames if f.url.startswith("https://www.youtube-nocookie.com/embed/"))
        assert await player.evaluate("window.bridgeIsolated && window.origin === 'https://www.youtube-nocookie.com'")
        assert await frame.locator("script[src*=iframe_api]").count() == 0
        assert await frame.locator("#media iframe").count() == 1
    await b.locator("#play").click()
    await a.locator('#play[aria-label="Пауза"]').wait_for()
    await a.locator("#play").click()
    await b.locator('#play[aria-label="Воспроизвести"]').wait_for()
    await a.locator("#volume").evaluate("(e) => {e.value=20;e.dispatchEvent(new Event('input',{bubbles:true}));}")
    assert await b.locator("#volume").input_value()=="70"
    await b.locator("#url").fill("https://youtu.be/ZxYzAbCdE12")
    await b.locator("#submit").click()
    await a.locator("#list tr.planned").wait_for()
    await a.locator("#url").fill("https://youtu.be/AbCdEfGhIj3")
    await a.locator("#submit").click()
    await b.locator("#list tr.planned").nth(1).wait_for()
    before = await b.locator("#list tr.planned").first.get_attribute("data-id")
    await b.locator("#list .grip").first.press("ArrowDown")
    await a.locator(f'#list tr.planned[data-id="{before}"]:nth-child(2)').wait_for()
    await a.locator("#next").click()
    await b.locator("#list tr.watched").wait_for()
    for page,frame in ((pa,a),(pb,b)):
        await page.reload()
        await frame.locator("#submit:enabled").wait_for()
        await frame.locator("#list tr.watched").wait_for()
        assert await frame.locator("#verify").is_visible()
        assert await frame.locator("#authToggle").inner_text()=="Выйти"
    if fixture:
        assert len(logins)==2 and len(sends)>=7, (len(logins),len(sends))
    else:
        assert {e["type"] for e in events}==allowed
    await a.locator("#authToggle").click()
    await a.locator("#authToggle:enabled").wait_for()
    await pa.reload()
    await a.locator("input[type=password]:visible").first.wait_for()
    assert await a.locator("#submit").is_disabled()
    await ca.close()
    await cb.close()
    cc,pc,c=await start(browser,client,users[0],room_kind="plaintext",width=390)
    await c.locator("#url").fill("https://youtu.be/M7lc1UVf-VE")
    await c.locator("#submit").click()
    await c.locator("#viewers .avatar").first.wait_for()
    if fixture:
        assert ("plaintext","io.github.ministr_kaifa.watch_together.v1") in sends
    await cc.close()
    assert not errors, errors
    print("OK: desktop iframe, mobile, session restore, encrypted queue and control, ordering, local volume, logout, plain room, isolated YouTube.")


async def main():
    async with async_playwright() as p:
        browser = await p.chromium.launch(executable_path=os.environ.get("CHROMIUM"), headless=True, args=["--host-resolver-rules=MAP * ~NOTFOUND"])
        client = httpx.AsyncClient(timeout=65,trust_env=False) if fixture else None
        try:
            await run(browser,client)
        finally:
            await browser.close()
            if client:
                await client.aclose()


if __name__=="__main__":
    asyncio.run(main())

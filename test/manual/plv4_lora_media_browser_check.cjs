// Requires test/manual/plv4_lora_fixture.py --animated-previews.
// Only the disposable fixture's generated MP4/WebM/GIF files are read.
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { spawn } = require('node:child_process');
const base = process.env.PLV4_BASE_URL;
if (!base) throw Error('PLV4_BASE_URL must identify the disposable animated fixture');
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
(async () => {
  assert.ok((await fetch(base).then(response => response.text())).includes('<title>PLv4 LoRA isolated check</title>'));
  const listing = await fetch(base + '/xyz/plv4/loras/list', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }).then(response => response.json());
  assert.deepEqual(listing.items.map(item => item.images[0].kind), ['video', 'video', 'image']);
  let checks = 1;
  for (const [index, mime] of ['video/mp4', 'video/webm', 'image/gif'].entries()) {
    const response = await fetch(base + listing.items[index].images[0].url, { headers: { Range: 'bytes=0-15' } });
    assert.equal(response.status, 206); assert.equal(response.headers.get('Content-Type'), mime);
    assert.equal(response.headers.get('X-Content-Type-Options'), 'nosniff'); assert.equal((await response.arrayBuffer()).byteLength, 16); checks++;
  }
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'xyz-lora-media-'));
  const chrome = spawn(process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe', [
    '--headless=new', '--no-first-run', '--no-default-browser-check', '--remote-debugging-port=0',
    '--user-data-dir=' + profile, '--window-size=1440,1000', base,
  ], { windowsHide: true, stdio: 'ignore' });
  let ws;
  try {
    const portFile = path.join(profile, 'DevToolsActivePort');
    for (let i = 0; i < 200 && !fs.existsSync(portFile); i++) await pause(50);
    const port = fs.readFileSync(portFile, 'utf8').split('\n')[0];
    const pages = await fetch('http://127.0.0.1:' + port + '/json/list').then(response => response.json());
    ws = new WebSocket(pages.find(page => page.type === 'page').webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
    let sequence = 0; const tasks = new Map();
    ws.onmessage = event => { const value = JSON.parse(event.data), task = tasks.get(value.id); if (task) { tasks.delete(value.id); value.error ? task.reject(value.error) : task.resolve(value.result); } };
    const rpc = (method, params = {}) => new Promise((resolve, reject) => {
      const id = ++sequence, timer = setTimeout(() => { tasks.delete(id); reject(Error('CDP timeout: ' + method)); }, 20000);
      tasks.set(id, { resolve: value => { clearTimeout(timer); resolve(value); }, reject: error => { clearTimeout(timer); reject(error); } });
      ws.send(JSON.stringify({ id, method, params }));
    });
    const evaluate = async expression => {
      const result = await rpc('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (result.exceptionDetails) throw Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
      return result.result.value;
    };
    const wait = async expression => { for (let i = 0; i < 250; i++) { if (await evaluate(expression)) return; await pause(40); } throw Error('Timeout: ' + expression); };
    const point = async expression => evaluate(`(()=>{const el=(${expression});if(!el)throw Error('Missing media target');el.scrollIntoView({block:'nearest'});const r=el.getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()`);
    const hover = async expression => rpc('Input.dispatchMouseEvent', { type: 'mouseMoved', ...await point(expression) });
    const click = async expression => {
      const location = await point(expression); await rpc('Input.dispatchMouseEvent', { type: 'mouseMoved', ...location });
      await rpc('Input.dispatchMouseEvent', { type: 'mousePressed', ...location, button: 'left', clickCount: 1 });
      await rpc('Input.dispatchMouseEvent', { type: 'mouseReleased', ...location, button: 'left', clickCount: 1 }); await pause(60);
    };
    const check = async (name, expression) => { assert.ok(await evaluate(expression), name); checks++; };
    await wait('window.ready===true');
    await evaluate(`window.gifCard=[...browser.grid.children].find(c=>c.dataset.loraId===browser.data.items[2].id)`);
    await hover('gifCard'); await wait(`gifCard.querySelector('img')?.complete&&gifCard.querySelector('img').naturalWidth===180`);
    await check('Animated GIF keeps the image rendering path', `!gifCard.querySelector('video')`);
    for (const index of [0, 1]) {
      await evaluate(`window.item=browser.data.items[${index}];window.cover=browser.grid.querySelector('[data-lora-id="'+item.id+'"] .lora-cover');window.cardVideo=cover.querySelector('video')`);
      await wait('cardVideo.readyState>=1');
      await check('Video card initially pauses and displays a play badge: ' + index, `cardVideo.paused&&!cardVideo.autoplay&&!!cover.querySelector('.lora-video-badge')`);
      await hover('cover'); await wait('!cardVideo.paused&&cardVideo.currentTime>0.05'); checks++;
      await check('Hover playback is muted, inline and looped: ' + index, 'cardVideo.muted&&cardVideo.loop&&cardVideo.playsInline');
      await rpc('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 0, y: 0 });
      await wait('cardVideo.paused&&cardVideo.currentTime===0'); checks++;
      await click('cover');
      await wait('!!browser.details.querySelector(".lora-gallery>video")');
      await evaluate(`window.main=browser.details.querySelector('.lora-gallery>video')`);
      await wait('!main.paused&&main.currentTime>0.05'); checks++;
      await check('Detail autoplays but video thumbnails stay paused: ' + index, `main.autoplay&&main.loop&&main.muted&&[...browser.details.querySelectorAll('.lora-thumbnails video')].every(v=>v.paused&&!v.autoplay)`);
      await pause(1650);
      await check('Detail continues playing after the clip duration: ' + index, '!main.paused&&!main.ended&&main.duration>0&&main.currentTime<main.duration');
      await click(`[...browser.details.querySelectorAll('.lora-thumbnails button')].find(b=>b.querySelector('img'))`);
      await check('Changing to a still image pauses the old video: ' + index, `main.paused&&!!browser.details.querySelector('.lora-gallery>img')`);
      await click(`[...browser.details.querySelectorAll('.lora-thumbnails button')].find(b=>b.querySelector('video'))`);
      await wait('!!browser.details.querySelector(".lora-gallery>video")&&!browser.details.querySelector(".lora-gallery>video").paused');
      await evaluate(`window.currentMain=browser.details.querySelector('.lora-gallery>video')`);
      await click(`browser.details.querySelector('[title="关闭详情"]')`);
      await check('Closing details stops the retained video: ' + index, 'browser.details.hidden&&currentMain.paused');
    }
    await evaluate('browser.openDetail(browser.data.items[0].id)');
    await wait('!!browser.details.querySelector(".lora-gallery>video")&&!browser.details.querySelector(".lora-gallery>video").paused');
    await evaluate(`window.retained=browser.details.querySelector('.lora-gallery>video');browser.hide()`);
    await check('Closing the browser pauses all media', `retained.paused&&[...browser.win.el.querySelectorAll('video')].every(v=>v.paused)`);
    await evaluate('browser.open(fixture.graph._nodes[0])');
    await wait('!!browser.details.querySelector(".lora-gallery>video")&&!browser.details.querySelector(".lora-gallery>video").paused'); checks++;
    await check('Ordinary video reopening rebuilds the preview without stale playback', 'retained.paused');
    const screenshot = path.join(profile, 'animated-detail.png');
    fs.writeFileSync(screenshot, Buffer.from((await rpc('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
    await check('No browser errors or unhandled rejections', 'errors.length===0');
    console.log(JSON.stringify({ checks, errors: await evaluate('errors'), screenshot, result: 'passed' }));
  } finally { ws?.close(); chrome.kill(); }
})().catch(error => { console.error(error); process.exitCode = 1; });

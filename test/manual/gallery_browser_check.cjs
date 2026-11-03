// GALLERY_BASE_URL=http://127.0.0.1:<gallery_browser_fixture.py port> node <this file>
// Own headless Chrome only. Marker check prevents this touching a personal Gallery.
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { spawn } = require('node:child_process');
const base = process.env.GALLERY_BASE_URL;
if (!base) throw Error('GALLERY_BASE_URL must identify gallery_browser_fixture.py');
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
(async () => {
  const marker = await fetch(base + '/_gallery_fixture').then(r => r.json());
  assert.equal(marker.isolated_gallery_fixture, true);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'xyz-gallery-check-'));
  const chrome = spawn(process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe', [
    '--headless=new', '--no-first-run', '--no-default-browser-check', '--remote-debugging-port=0',
    '--user-data-dir=' + profile, '--window-size=1440,1000', 'about:blank',
  ], { windowsHide: true, stdio: 'ignore' });
  let ws, checks = 0;
  const errors = [], network = [];
  try {
    const portFile = path.join(profile, 'DevToolsActivePort');
    for (let i = 0; i < 200 && !fs.existsSync(portFile); i++) await pause(50);
    const port = fs.readFileSync(portFile, 'utf8').split('\n')[0];
    const pages = await fetch('http://127.0.0.1:' + port + '/json/list').then(r => r.json());
    ws = new WebSocket(pages.find(p => p.type === 'page').webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
    let sequence = 0;
    const pending = new Map();
    ws.onmessage = event => {
      const value = JSON.parse(event.data), task = pending.get(value.id);
      if (task) { pending.delete(value.id); value.error ? task.reject(value.error) : task.resolve(value.result); }
      if (value.method === 'Runtime.exceptionThrown') errors.push(value.params.exceptionDetails);
      if (value.method === 'Network.requestWillBeSent') network.push(value.params.request.url);
    };
    const rpc = (method, params = {}) => new Promise((resolve, reject) => {
      const id = ++sequence, timer = setTimeout(() => { pending.delete(id); reject(Error('CDP timeout: ' + method)); }, 20000);
      pending.set(id, { resolve: value => { clearTimeout(timer); resolve(value); }, reject: error => { clearTimeout(timer); reject(error); } });
      ws.send(JSON.stringify({ id, method, params }));
    });
    const evaluate = async expression => {
      const result = await rpc('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (result.exceptionDetails) throw Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
      return result.result.value;
    };
    const wait = async expression => {
      for (let i = 0; i < 400; i++) { if (await evaluate(expression)) return; await pause(40); }
      throw Error('Timeout: ' + expression + '\n' + JSON.stringify(await evaluate('document.body.innerText.slice(0,1500)')));
    };
    const click = async expression => {
      const point = await evaluate(`(()=>{const el=(${expression});if(!el)throw Error('Missing target');const r=el.getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()`);
      await rpc('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
      await rpc('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', clickCount: 1 });
      await rpc('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', clickCount: 1 });
    };
    const check = (value, message) => { assert.ok(value, message); checks++; };
    const model = `__mediaBrowser().setupState`;
    const idle = `document.querySelector('.mb-scroll')?.getAttribute('aria-busy')==='false'`;
    const active = id => `document.querySelector('.mb-item[aria-current="true"]')?.dataset.id==='${id}' && document.querySelector('.dv-title')?.textContent.includes('sample_${String(id).padStart(4,'0')}')`;
    const countRequests = () => evaluate(`__requests.filter(u=>u.includes('/images/browse?')).length`);
    const pageAt = async (direction) => {
      const before = await countRequests();
      await evaluate(`(()=>{const el=document.querySelector('.mb-scroll');el.scrollTop=${direction === 'after' ? 'el.scrollHeight' : '1'};el.dispatchEvent(new Event('scroll'))})()`);
      await wait(`__requests.filter(u=>u.includes('/images/browse?')).length>${before} && ${idle}`);
    };
    await rpc('Runtime.enable');
    await rpc('Network.enable');
    await rpc('Page.enable');
    await rpc('Page.addScriptToEvaluateOnNewDocument', { source: `
      window.__requests=[]; window.__delay={}; window.__failBrowse=false;
      window.__component=(name)=>{
        const stack=[document.querySelector('#app')?._vnode];
        while(stack.length){const v=stack.pop();if(!v)continue;
          if(v.component?.type?.name===name)return v.component;
          if(v.component)stack.push(v.component.subTree);
          if(Array.isArray(v.children))stack.push(...v.children);
        }
      };
      window.__mediaBrowser=()=>__component('MediaBrowser');
      const originalFetch=window.fetch.bind(window);
      window.fetch=async (url,opts={})=>{
        const address=String(url); __requests.push(address);
        if(__failBrowse && address.includes('/images/browse?')) {
          __failBrowse=false;
          return new Response(JSON.stringify({error:{code:'fixture',message:'Temporary fixture failure'}}),{status:503});
        }
        const pattern=Object.keys(__delay).find(key=>address.includes(key));
        if(pattern){await new Promise(r=>setTimeout(r,__delay[pattern]));opts={...opts,signal:undefined};}
        return originalFetch(url,opts);
      };
    ` });
    await rpc('Page.navigate', { url: base + '/xyz/gallery?sort=time&dir=desc#/image/1501' });
    await wait(active(1501) + ' && ' + idle);
    check(await countRequests() === 1, 'deep initial location uses one small seek, no page walking');
    check(await evaluate(`${model}.items.length===40`), 'first window is 40 lightweight items');
    check(await evaluate(`document.querySelectorAll('.mb img').length<24`), 'DOM is virtualized');
    check(network.filter(u => u.includes('/thumb/')).length < 24, 'initial thumbnail network is bounded');
    check(await evaluate(`!document.querySelector('.mb video')`), 'sidebar never starts video downloads');

    // Both paging directions preserve the visible row and cap retained data.
    await pageAt('before');
    check(await evaluate(`${model}.items.length===80`), 'earlier page is prepended');
    for (let i = 0; i < 9; i++) await pageAt('after');
    check(await evaluate(`${model}.items.length===240`), 'distant pages are evicted at 240 items');
    check(await evaluate(`${model}.items.every(item=>item.id!==1501)`), 'current item can be browsed far outside retained window');
    check(await evaluate(`document.querySelectorAll('.mb img').length<24`), 'long browsing keeps a bounded DOM');
    await evaluate(`__delay['direction=before']=250;(()=>{const el=document.querySelector('.mb-scroll');el.scrollTop=1;el.dispatchEvent(new Event('scroll'))})()`);
    await wait(`document.querySelector('.mb-scroll').getAttribute('aria-busy')==='true'`);
    const live = await evaluate(`(()=>{const el=document.querySelector('.mb-scroll');el.scrollTop=el.scrollHeight;el.dispatchEvent(new Event('scroll'));const index=Math.floor(el.scrollTop/88);return{id:${model}.items[index].id,offset:el.scrollTop-index*88}})()`);
    await wait(idle);
    check(await evaluate(`(()=>{const index=${model}.items.findIndex(i=>i.id===${live.id});return index>=0 && Math.abs(document.querySelector('.mb-scroll').scrollTop-(index*88+${live.offset}))<2})()`), 'late earlier page preserves a viewport moved to the other end');
    await evaluate(`delete __delay['direction=before']`);
    const beforeLocate = await countRequests();
    await click(`document.querySelector('.mb [aria-label="Locate current item"]')`);
    await wait(active(1501) + ' && ' + idle);
    check(await countRequests() === beforeLocate + 1, 'locate seeks directly after eviction');
    check(await evaluate(`${model}.items.length===40 && __requests.at(-1).includes('anchor_id=1501')`), 'locate fetches only current window');
    const scroll = await evaluate(`document.querySelector('.mb-scroll').scrollTop`);
    const collapseRequests = await countRequests();
    await click(`document.querySelector('.mb [aria-label="Collapse browse list"]')`);
    await pause(200);
    check(await evaluate(`document.querySelector('.mb').classList.contains('mb--collapsed')`), 'collapse works');
    check(await countRequests() === collapseRequests, 'collapsed list does no paging');
    await click(`document.querySelector('.mb [aria-label="Show browse list"]')`);
    await wait(idle);
    check(await evaluate(`Math.abs(document.querySelector('.mb-scroll').scrollTop-${scroll})<2`), 'expanding preserves scroll');

    await click(`document.querySelector('.mb-item[data-id="1500"]')`);
    await wait(active(1500) + ` && document.querySelector('.dv-video')?.videoWidth>0`);
    check(await evaluate(`!document.querySelector('.mb video')`), 'video plays only in detail canvas');
    // A stale record and a stale seek must not replace a later clicked item.
    await evaluate(`__delay['/image/1501']=350;location.hash='#/image/1501'`);
    await pause(35);
    await evaluate(`location.hash='#/image/1502'`);
    await wait(active(1502));
    await pause(450);
    check(await evaluate(active(1502)), 'late record response cannot overwrite current media');
    await evaluate(`__delay['anchor_id=1900']=350;location.hash='#/image/1900'`);
    await pause(35);
    await evaluate(`location.hash='#/image/1801'`);
    await wait(active(1801) + ' && ' + idle);
    await pause(450);
    check(await evaluate(active(1801)), 'late seek cannot replace current list');
    await evaluate(`__delay={};__failBrowse=true`);
    await pageAt('after');
    check(await evaluate(`document.querySelector('.mb-error').textContent.includes('Temporary fixture failure')`), 'failed page exposes retry without discarding list');
    await click(`document.querySelector('.mb-error button')`);
    await wait(idle + ` && !document.querySelector('.mb-error')`);
    check(await evaluate(`${model}.items.length===80`), 'retry resumes the failed direction');

    // Screenshot both themes and check narrow-window overlay rather than squeeze.
    await click(`document.querySelector('.mb [aria-label="Locate current item"]')`);
    await wait(active(1801) + ' && ' + idle);
    for (const theme of ['dark', 'light']) {
      await evaluate(`(async()=>{const s=await import('/xyz/gallery/static/stores/gallerySettings.js');s.theme.value='${theme}';s.applyThemeToDocument()})()`);
      const shot = await rpc('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(path.join(profile, 'gallery-' + theme + '.png'), Buffer.from(shot.data, 'base64'));
    }
    await rpc('Emulation.setDeviceMetricsOverride', { width: 900, height: 900, deviceScaleFactor: 1, mobile: false });
    check(await evaluate(`document.querySelector('.mb').getBoundingClientRect().width===36 && document.querySelector('.mb-panel').getBoundingClientRect().width===224`), 'narrow window overlays list without squeezing canvas');
    await rpc('Emulation.clearDeviceMetricsOverride');

    // A real grid click carries the same effective filter/order into the detail list.
    await rpc('Page.navigate', { url: base + '/xyz/gallery?sort=name&dir=asc&favorite=yes&media_kind=image#/' });
    await wait(`document.querySelectorAll('.tc').length>0`);
    check(await evaluate(`__requests.filter(u=>u.includes('/images?')).length===1 && !__requests.some(u=>u.includes('/images/count'))`), 'grid first page no longer duplicates count requests');
    await evaluate(`(()=>{const el=document.querySelector('.vg');el.scrollTop=document.querySelector('.vg-sentinel').offsetTop-el.clientHeight+100;el.dispatchEvent(new Event('scroll'))})()`);
    await wait(`__component('MainView').setupState.images.length>=240`);
    check(await evaluate(`__requests.filter(u=>u.includes('/images?')).slice(1).every(u=>u.includes('count=false')) && !__requests.some(u=>u.includes('/images/count'))`), 'grid continuation skips recounting');
    await evaluate(`document.querySelector('.vg').scrollTop=0`);
    await pause(50);
    await click(`document.querySelector('.tc')`);
    await wait(`document.querySelector('.mb-item[aria-current="true"]') && ${idle}`);
    check(await evaluate(`${model}.items.every(i=>i.media_kind==='image' && i.favorite) && ${model}.items.map(i=>i.filename).join('|')===[...${model}.items].sort((a,b)=>a.filename.localeCompare(b.filename)).map(i=>i.filename).join('|')`), 'sidebar inherits grid image/favorite filters and name ascending order');
    const current = await evaluate(`Number(document.querySelector('.mb-item[aria-current="true"]').dataset.id)`);
    await evaluate(`fetch('/_gallery_fixture/event',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({image_id:${current},favorite:false})})`);
    await pause(700);
    await click(`document.querySelector('.mb [aria-label="Locate current item"]')`);
    await wait(`document.querySelector('.mb-notice') && ${idle}`);
    check(await evaluate(`${model}.items.every(i=>i.favorite) && !document.querySelector('.mb-item[aria-current="true"]')`), 'filtered-out active item is explained and list retains its filter');
    // Changing the effective filters while on Detail invalidates old pages.
    await evaluate(`(async()=>{const f=await import('/xyz/gallery/static/stores/filters.js');f.filterState.filter.favorite='all';f.filterState.filter.show_images=false;f.filterState.filter.show_videos=true;f.filterState.sort.key='time';f.filterState.sort.dir='desc'})()`);
    await wait(`${idle} && ${model}.items.length>0 && ${model}.items.every(i=>i.media_kind==='video')`);
    check(await evaluate(`${model}.items.every((i,n,a)=>!n || a[n-1].id>i.id)`), 'live filter/sort changes reset pages to matching video order');
    await evaluate(`__delay['anchor_id=1701']=350;location.hash='#/image/1701'`);
    await wait(`document.querySelector('.mb-scroll').getAttribute('aria-busy')==='true'`);
    await click(`document.querySelector('.mb [aria-label="Collapse browse list"]')`);
    await pause(450);
    check(await evaluate(`document.querySelector('.mb.mb--collapsed')`), 'collapsing aborts a pending seek');
    await click(`document.querySelector('.mb [aria-label="Show browse list"]')`);
    await wait(active(1701) + ' && ' + idle);
    check(await evaluate(`${model}.items.some(i=>i.id===1701)`), 'reopening retries the aborted seek');
    await click(`document.querySelector('.mb [aria-label="Collapse browse list"]')`);
    await rpc('Page.reload');
    await wait(`document.querySelector('.mb.mb--collapsed') && document.querySelector('.dv-title')?.textContent.includes('sample_')`);
    check(await countRequests() === 0, 'remembered collapsed state does not fetch a thumbnail window');
    await click(`document.querySelector('.mb [aria-label="Locate current item"]')`);
    await wait(`!document.querySelector('.mb.mb--collapsed') && ${idle}`);
    check(await countRequests() === 1, 'locate also expands the collapsed list');
    check(errors.length === 0, 'no uncaught browser exceptions: ' + JSON.stringify(errors));
    console.log(JSON.stringify({ checks, screenshots: profile, uncaught: errors.length }));
  } finally {
    ws?.close();
    chrome.kill();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });

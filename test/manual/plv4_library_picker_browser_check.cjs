// Run only against test/manual/plv4_lora_fixture.py (temporary Library/workflow).
// PLV4_BASE_URL=http://127.0.0.1:<fixture port> node <this file>
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { spawn } = require('node:child_process');
const base = process.env.PLV4_BASE_URL;
if (!base) throw Error('PLV4_BASE_URL must identify a disposable LoRA fixture');
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
(async () => {
  const pageText = await fetch(base).then(response => response.text());
  assert.ok(pageText.includes('<title>PLv4 LoRA isolated check</title>'), 'Disposable fixture required');
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'xyz-library-picker-'));
  const chrome = spawn(process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe', [
    '--headless=new', '--no-first-run', '--no-default-browser-check', '--remote-debugging-port=0',
    '--user-data-dir=' + profile, '--window-size=1440,1000', base,
  ], { windowsHide: true, stdio: 'ignore' });
  let ws, checks = 0;
  try {
    const portFile = path.join(profile, 'DevToolsActivePort');
    for (let i = 0; i < 200 && !fs.existsSync(portFile); i++) await pause(50);
    const port = fs.readFileSync(portFile, 'utf8').split('\n')[0];
    const pages = await fetch('http://127.0.0.1:' + port + '/json/list').then(response => response.json());
    ws = new WebSocket(pages.find(page => page.type === 'page').webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
    let sequence = 0;
    const pending = new Map();
    ws.onmessage = event => {
      const value = JSON.parse(event.data), task = pending.get(value.id);
      if (task) { pending.delete(value.id); value.error ? task.reject(value.error) : task.resolve(value.result); }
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
      for (let i = 0; i < 300; i++) { if (await evaluate(expression)) return; await pause(40); }
      throw Error('Timeout: ' + expression);
    };
    const click = async expression => {
      const point = await evaluate(`(()=>{const node=(${expression});if(!node)throw Error('Missing target: '+${JSON.stringify(expression)});node.scrollIntoView({block:'nearest'});const r=node.getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()`);
      await rpc('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
      await rpc('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', clickCount: 1 });
      await rpc('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', clickCount: 1 });
      await pause(70);
    };
    const key = async (key, modifiers = 0) => {
      const keyCode = { Enter: 13, Escape: 27, Tab: 9, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40 }[key];
      const params = { key, code: key, modifiers, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode };
      await rpc('Input.dispatchKeyEvent', { type: 'keyDown', ...params, ...(key === 'Enter' ? { text: '\r' } : {}) });
      await rpc('Input.dispatchKeyEvent', { type: 'keyUp', ...params });
      await pause(40);
    };
    const check = async (name, expression) => { assert.ok(await evaluate(expression), name); checks++; };
    const open = async expression => {
      await evaluate(`void(window.dialogTask=(${expression}))`);
      await wait('!!document.querySelector(".library-dialog-overlay")');
    };
    const select = async id => click(`document.querySelector('.library-move-tree [data-destination-id="'+${id}+'"] .library-move-tree-name')`);
    const fill = async (name, text) => {
      await click(`document.querySelector('.library-picker-fields [name="${name}"]')`);
      await evaluate(`document.activeElement.select()`); await rpc('Input.insertText', { text });
    };
    const submit = async () => {
      await click(`document.querySelector('.library-dialog-actions .primary')`);
      await wait('!document.querySelector(".library-dialog-overlay")');
      await evaluate('dialogTask');
    };
    const cancel = async () => { await key('Escape'); await wait('!document.querySelector(".library-dialog-overlay")'); await evaluate('dialogTask'); };
    await wait('window.ready===true');
    await evaluate(`(async()=>{
      browser.hide();await editor.open(fixture.graph._nodes[0]);
      window.client=await import('/js/plv4/asset_client.js');window.dialogs=await import('/js/plv4/library_dialogs.js');
      window.write=(action,body)=>client.libraryRequest(action,body,true);
      window.zulu=(await write('save_folder',{name:'Zulu'})).asset;
      window.alpha=(await write('save_folder',{name:'alpha'})).asset;
      window.bravo=(await write('save_folder',{name:'bravo',parent_id:alpha.id})).asset;
      window.apple=(await write('save_folder',{name:'Apple',parent_id:alpha.id})).asset;
      window.otherApple=(await write('save_folder',{name:'Apple',parent_id:zulu.id})).asset;
      window.pool=(await write('save_class',{name:'Beta Class',parent_id:alpha.id})).asset;
      window.sibling=(await write('save_class',{name:'Gamma Class',parent_id:alpha.id})).asset;
      await editor.command({type:'ReplaceText',text:'{blue eyes, hat}'});await editor.library.reload();
      localStorage.removeItem('xyz-plv4-destination-sort');
    })()`);
    await open('editor.saveNodeAsBlock()');
    await check('Save Block has a tree and no path dropdown', `!!document.querySelector('[role=tree]')&&!document.querySelector('select[name=folder]')&&document.querySelector('input[name=name]')`);
    await check('Root peers use case-insensitive alphabetical order', `JSON.stringify([...document.querySelectorAll('.library-move-tree [data-parent-id=""] .library-move-tree-name>span:last-child')].map(n=>n.textContent))==='["alpha","Zulu"]'`);
    await select('alpha.id');
    await check('Folder peers sort alphabetically and Class is not a save destination', `JSON.stringify([...document.querySelectorAll('.library-move-tree [data-parent-id="'+alpha.id+'"] .library-move-tree-name>span:last-child')].map(n=>n.textContent))==='["Apple","bravo"]'`);
    await select('apple.id');
    await check('Footer disambiguates identical folder names', `document.querySelector('.library-move-destination').textContent==='目标：Library / alpha / Apple'`);
    await click(`document.querySelector('.library-move-tree [data-destination-id="'+alpha.id+'"] .library-move-fold')`);
    await check('Collapsing an ancestor retains the selected destination', `!document.querySelector('.library-move-tree [data-destination-id="'+apple.id+'"]')&&document.querySelector('.library-move-destination').textContent.endsWith('/ alpha / Apple')`);
    await click(`document.querySelector('.library-picker-sort')`);
    await check('Sort preserves collapsed branches and target', `!document.querySelector('.library-move-tree [data-destination-id="'+apple.id+'"]')&&document.querySelector('.library-move-destination').textContent.endsWith('/ alpha / Apple')`);
    await click(`document.querySelector('.library-move-tree [data-destination-id="'+alpha.id+'"] .library-move-fold')`);
    await select('alpha.id');
    await check('Descending order applies independently within each parent', `JSON.stringify([...document.querySelectorAll('.library-move-tree [data-parent-id="'+alpha.id+'"] .library-move-tree-name>span:last-child')].map(n=>n.textContent))==='["bravo","Apple"]'`);
    await select('apple.id'); await fill('name', 'Tree saved block');
    const screenshot = path.join(profile, 'save-block.png');
    fs.writeFileSync(screenshot, Buffer.from((await rpc('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
    await submit();
    await check('Save sends the selected stable Folder ID to the real backend', `(async()=>{await editor.library.reload();window.saved=editor.library.data.assets.find(a=>a.name==='Tree saved block');return saved?.parent_id===apple.id})()`);
    await open('editor.saveNodeAsBlock()');
    await check('Reopening restores source Folder and shared sort preference', `document.querySelector('.library-move-destination').textContent.endsWith('/ alpha / Apple')&&document.querySelector('.library-picker-sort').textContent==='Z → A'&&document.querySelector('select[name=mode]').value==='overwrite'`);
    await evaluate(`document.querySelector('select[name=mode]').focus()`);
    await key('Tab'); await check('Mode select participates in the focus cycle', `document.activeElement.name==='name'`);
    await fill('name', '');
    await check('An empty name disables Save', `document.querySelector('.library-dialog-actions .primary').disabled`);
    await fill('name', 'Tree saved block'); await key('Enter'); await wait('!document.querySelector(".library-dialog-overlay")'); await evaluate('dialogTask');
    await check('Enter saves the overwrite mode without duplicating the Block', `(async()=>{await editor.library.reload();return editor.library.data.assets.filter(a=>a.name==='Tree saved block').length===1&&editor.library.data.assets.find(a=>a.id===saved.id).version>saved.version})()`);
    await open('editor.saveDocument()'); await select('zulu.id'); await select('otherApple.id'); await fill('name', 'Tree document'); await submit();
    await check('Save Document uses its selected Folder ID', `(async()=>{await editor.library.reload();window.savedDoc=editor.library.data.saved_documents.find(a=>a.name==='Tree document');return savedDoc?.parent_id===otherApple.id})()`);
    await open('editor.library.loadSavedDocument()');
    await check('Load Document selects a Document leaf, with no dropdown', `!document.querySelector('.library-dialog select')&&document.querySelector('.library-move-destination').textContent.endsWith('/ Zulu / Apple / Tree document')&&!document.querySelector('.library-dialog-actions .primary').disabled`);
    await submit();
    await check('Document loads through the existing host', `editor.context.session.text.includes('blue eyes')`);
    for (const kind of ['folder', 'class', 'block']) {
      await open(`editor.library.create('${kind}')`); await select('alpha.id');
      await fill('name', 'Created ' + kind); await submit();
      await check('New ' + kind + ' uses the tree destination', `(async()=>{await editor.library.reload();return editor.library.data.assets.some(a=>a.name==='Created ${kind}'&&a.parent_id===alpha.id)})()`);
      await evaluate('editor.open(fixture.graph._nodes[0])');
    }
    await open(`editor.libraryAction('bind',editor.context.session.projection.tree.children[0])`);
    await select('alpha.id'); await check('Class binding refuses a Folder', `document.querySelector('.library-dialog-actions .primary').disabled`);
    await select('pool.id'); await submit();
    await check('Class binding preserves the selected Class identity', `editor.context.session.projection.tree.children[0].meta.pool===pool.id`);
    await open('editor.library.organize(alpha,"move")');
    await check('Move excludes the object and all its descendants', `!document.querySelector('.library-move-tree [data-destination-id="'+alpha.id+'"]')&&!document.querySelector('.library-move-tree [data-destination-id="'+apple.id+'"]')`);
    await select('zulu.id'); await submit();
    await check('Move keeps the existing versioned backend flow', `(async()=>{await editor.library.reload();return editor.library.data.assets.find(a=>a.id===alpha.id).parent_id===zulu.id})()`);
    await evaluate(`(async()=>{window.lora=browser.data.items[0];window.detail=await browser.request('detail',{id:lora.id,ensure:true});await editor.library.reload();await browser.open(fixture.graph._nodes[0],lora.id);await browser.ensurePool(lora.id);window.hiddenClass=editor.library.data.assets.find(a=>a.id===detail.pool_id);window.loose=(await write('save_tag',{parent_id:pool.id,text:'picker move tag'})).asset;})()`);
    await open('browser.folderPage.host.library.organize(loose,"move")');
    await check('LoRA move can navigate hidden trigger Classes', `!!document.querySelector('.library-move-tree [data-destination-id="'+hiddenClass.id+'"]')`);
    await select('hiddenClass.id'); await submit();
    await check('LoRA tag move submits its selected Class', `(async()=>{const value=await client.libraryRequest('get',{id:loose.id});return value.parent_id===hiddenClass.id})()`);
    await evaluate('browser.hide()');
    await open('editor.saveDocument()'); await fill('name', 'Cancelled'); await cancel();
    await check('Escape cancels without persisting an asset', `(async()=>{await editor.library.reload();return !editor.library.data.saved_documents.some(a=>a.name==='Cancelled')})()`);
    await open('editor.saveDocument()');
    await select("''");
    await evaluate(`document.querySelector('.library-move-tree-name').focus()`); await key('ArrowRight'); await key('ArrowDown');
    await check('Tree supports keyboard navigation', `document.activeElement.classList.contains('library-move-tree-name')&&document.activeElement!==document.querySelector('.library-move-tree-name')`);
    await key('Enter');
    await check('Keyboard activation selects a tree destination', `document.querySelector('.library-move-destination').textContent!=='目标：Library'`);
    await rpc('Emulation.setDeviceMetricsOverride', { width: 420, height: 740, deviceScaleFactor: 1, mobile: false });
    await check('Narrow viewport keeps dialog and actions within the screen', `(()=>{const r=document.querySelector('.library-dialog').getBoundingClientRect();return r.left>=0&&r.right<=innerWidth&&r.top>=0&&r.bottom<=innerHeight})()`);
    await cancel(); await check('No browser errors or unhandled rejections', `errors.length===0`);
    console.log(JSON.stringify({ checks, errors: await evaluate('errors'), screenshot, result: 'passed' }));
  } finally { ws?.close(); chrome.kill(); }
})().catch(error => { console.error(error); process.exitCode = 1; });

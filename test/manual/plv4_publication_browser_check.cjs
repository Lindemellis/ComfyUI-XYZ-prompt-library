// Run only against test/manual/plv4_lora_fixture.py (temporary Library/workflow).
// Real Chrome mouse events and real Library routes; no personal data or ComfyUI processes.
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
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'xyz-publication-check-'));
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


    await wait('window.ready===true');
    await evaluate(`(async()=>{
      browser.hide();await editor.open(fixture.graph._nodes[0]);await editor.setView('block');
      window.client=await import('/js/plv4/asset_client.js');
      await editor.context.session.loadDocument({text:'{ { alpha, { beta } }, { gamma } }'});
      window.sourceNode=editor.context;
      window.parentId=editor.context.session.projection.tree.children[0].children[0].id;
      window.nestedId=editor.context.session.projection.tree.children[0].children[0].children[1].id;
      window.otherId=editor.context.session.projection.tree.children[0].children[1].id;
      window.folder=(await client.libraryRequest('save_folder',{name:'Publication '+Date.now(),data:{}},true)).asset;
      await editor.library.reload();
      window.dialogTask=editor.saveNodeAsBlock();
    })()`);
    await wait(`!!document.querySelector('.library-dialog')`);
    await check('First save includes a subblock publication tree',`document.querySelectorAll('.library-publication-row').length===2`);
    await check('New anonymous subblocks start Private without name fields',`[...document.querySelectorAll('.library-publication-row select')].every(n=>n.value==='private')&&!document.querySelector('.library-publication-row input')`);
    await evaluate(`(()=>{const n=document.querySelector('[data-publication-id="'+parentId+'"] select');n.value='public';n.dispatchEvent(new Event('change'))})()`);
    await check('Public without a name blocks Save and focuses name input',`document.querySelector('.library-dialog-actions .primary').disabled&&document.activeElement===document.querySelector('[data-publication-id="'+parentId+'"] input')`);
    await rpc('Input.insertText',{text:'Parent'});
    await evaluate(`(()=>{const n=document.querySelector('[data-publication-id="'+nestedId+'"] select');n.value='public';n.dispatchEvent(new Event('change'))})()`);
    await rpc('Input.insertText',{text:'Nested'});
    await evaluate(`(()=>{const n=document.querySelector('.library-dialog input[name="name"]');n.value='Publication saved';n.dispatchEvent(new Event('input'))})()`);
    await rpc('Emulation.setDeviceMetricsOverride',{width:900,height:720,deviceScaleFactor:1,mobile:false});
    await check('Save stays visible beside the publication tree on a small screen',`(()=>{const r=document.querySelector('.library-dialog-actions .primary').getBoundingClientRect();return r.top>0&&r.bottom<=innerHeight})()`);
    await rpc('Emulation.clearDeviceMetricsOverride');
    const saveShot=await rpc('Page.captureScreenshot',{format:'png'});fs.writeFileSync(path.join(profile,'save-publication-tree.png'),Buffer.from(saveShot.data,'base64'));
    await click(`document.querySelector('.library-move-tree [data-destination-id="'+folder.id+'"] .library-move-tree-name')`);
    await click(`document.querySelector('.library-dialog-actions .primary')`);
    await wait(`!document.querySelector('.library-dialog')`);
    await evaluate(`(async()=>{window.saved=(await dialogTask).asset;await editor.library.reload();window.readSaved=()=>client.libraryRequest('get',{id:saved.id})})()`);
    await check('Private descendants have no generated name in storage',`(async()=>!(await readSaved()).data.snapshot.children[1].meta.name)()`);
    await check('Node view has no visibility controls or colors',`!editor.blocks.querySelector('.library-visibility-button,[data-library-visibility]')`);
    await check('All newly encountered Library branches start collapsed',`editor.library.collapsed.has(folder.id)&&editor.library.collapsed.has(saved.id)&&!editor.library.tree.querySelector('[data-asset-id="'+saved.id+'"]')`);
    await check('Only Public descendants are indexed as Library subblocks',`editor.library.data.assets.filter(a=>a.owner_id===saved.id).length===2&&!editor.library.data.assets.some(a=>a.owner_id===saved.id&&a.node_id===otherId)`);
    await click(`editor.library.tree.querySelector('[data-asset-id="'+folder.id+'"] .plv4-library-name')`);
    await check('Opening Folder retains collapsed saved Block',`!!editor.library.tree.querySelector('[data-asset-id="'+saved.id+'"]')&&!editor.library.tree.querySelector('[data-asset-id="'+saved.id+'/'+parentId+'"]')`);
    await click(`editor.library.tree.querySelector('[data-asset-id="'+saved.id+'"] button[title="展开 / 折叠"]')`);
    await check('Public child is nested under its saved parent',`!!editor.library.tree.querySelector('[data-asset-id="'+saved.id+'/'+parentId+'"]')`);
    await click(`editor.library.tree.querySelector('[data-asset-id="'+saved.id+'"] .plv4-library-name')`);
    await wait(`editor.context.asset?.id===saved.id`);
    await check('Library headers expose Public and Private controls',`editor.blocks.querySelector('[data-block-id="'+parentId+'"] .library-visibility-button').textContent==='Public'&&editor.blocks.querySelector('[data-block-id="'+otherId+'"] .library-visibility-button').textContent==='Private'`);
    await check('Public and Private have different header colors',`getComputedStyle(editor.blocks.querySelector('[data-block-id="'+parentId+'"] .library-visibility-button')).color!==getComputedStyle(editor.blocks.querySelector('[data-block-id="'+otherId+'"] .library-visibility-button')).color`);
    await click(`editor.blocks.querySelector('[data-block-id="'+parentId+'"] .library-visibility-button')`);
    await wait(`editor.blocks.querySelector('[data-block-id="'+parentId+'"]').dataset.libraryVisibility==='private'`);
    await evaluate(`editor.library.reload()`);
    await check('Parent Private cascades and disables descendant publication',`editor.blocks.querySelector('[data-block-id="'+nestedId+'"] .library-visibility-button').disabled&&!editor.library.data.assets.some(a=>a.owner_id===saved.id)`);
    await evaluate(`editor.undo()`);
    await check('Undo restores public metadata and the stored Library tree',`(async()=>{await editor.library.reload();return editor.library.data.assets.filter(a=>a.owner_id===saved.id).length===2})()`);
    await evaluate(`editor.redo()`);
    await click(`editor.blocks.querySelector('[data-block-id="'+otherId+'"] .library-visibility-button')`);
    await wait(`document.body.textContent.includes('设置 Public subblock 名称')`);
    await check('Promoting an unnamed Private child opens a naming form',`document.body.textContent.includes('设置 Public subblock 名称')`);
    await rpc('Input.insertText',{text:'Promoted'});await key('Enter');
    await wait(`editor.blocks.querySelector('[data-block-id="'+otherId+'"]').dataset.libraryVisibility==='public'`);
    await check('New public name persists through autosave',`(async()=>{const n=(await readSaved()).data.snapshot.children.find(n=>n.id===otherId);return n.meta.name==='Promoted'&&n.meta.library_visibility==='public'})()`);
    await evaluate(`(async()=>{
      const root=editor.context.session.projection.tree.children[0];
      await editor.command({type:'InsertBlock',parent_id:root.id,edge:'end'});
      window.addedId=editor.context.session.state.selection.block_id;
      window.afterInsertVersion=(await readSaved()).version;
      await editor.command({type:'LocateDetails',id:addedId});
    })()`);
    await check('New Library subblocks are unnamed Private and locating them does not resave',`(async()=>{const a=await readSaved(),n=a.data.snapshot.children.find(n=>n.id===addedId);return n.meta.library_visibility==='private'&&!n.meta.name&&a.version===afterInsertVersion})()`);
    await evaluate(`(async()=>{await editor.command({type:'SetEnabled',id:addedId,enabled:false});window.afterToggleVersion=(await readSaved()).version;await editor.command({type:'LocateDetails',id:otherId})})()`);
    await check('Private metadata normalization does not cause repeated view-only saves',`(async()=>(await readSaved()).version===afterToggleVersion)()`);
    const headerShot=await rpc('Page.captureScreenshot',{format:'png'});fs.writeFileSync(path.join(profile,'library-header-public-private.png'),Buffer.from(headerShot.data,'base64'));
    await evaluate(`(async()=>{await editor.open(fixture.graph._nodes[0]);await editor.setView('block')})()`);
    await check('Applying the saved copy in Node still has no publication controls',`!editor.blocks.querySelector('.library-visibility-button,[data-library-visibility]')`);
    await evaluate(`(async()=>{await editor.library.reload();editor.library.foldAll(true);editor.library.toggleFolders([folder.id]);sessionStorage.setItem('publication-check',JSON.stringify({saved:saved.id,folder:folder.id,otherId}));})()`);
    await rpc('Page.reload');await pause(250);await wait('window.ready===true');
    await evaluate(`(async()=>{browser.hide();await editor.open(fixture.graph._nodes[0]);await editor.library.reload();window.retained=JSON.parse(sessionStorage.getItem('publication-check'))})()`);
    await check('Reload restores manually opened Folder and folded Block',`!editor.library.collapsed.has(retained.folder)&&editor.library.collapsed.has(retained.saved)&&!!editor.library.tree.querySelector('[data-asset-id="'+retained.saved+'"]')&&!editor.library.tree.querySelector('[data-asset-id="'+retained.saved+'/'+retained.otherId+'"]')`);
    await evaluate(`editor.library.query='Promoted';editor.library.renderTree()`);
    await check('Search can reach Public descendants without changing stored folding',`!!editor.library.tree.querySelector('[data-asset-id="'+retained.saved+'/'+retained.otherId+'"]')&&editor.library.collapsed.has(retained.saved)`);
    await evaluate(`editor.library.foldAll(false);editor.library.query='';editor.library.renderTree()`);
    await check('Search folding does not overwrite ordinary folding',`editor.library.collapsed.has(retained.saved)`);
    await check('No uncaught browser errors','errors.length===0');
    const screenshot=path.join(profile,'publication.png');const shot=await rpc('Page.captureScreenshot',{format:'png'});fs.writeFileSync(screenshot,Buffer.from(shot.data,'base64'));
    console.log(JSON.stringify({checks,errors:await evaluate('errors'),screenshot,result:'passed'}));
  } finally { ws?.close();chrome.kill(); }
})().catch(error=>{console.error(error);process.exitCode=1});

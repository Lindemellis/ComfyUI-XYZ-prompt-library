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
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'xyz-find-check-'));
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
    const fill = async (label, text) => {
      await click(`editor.findHost.querySelector('textarea[aria-label="${label}"]')`);
      await evaluate('document.activeElement.select()');
      await rpc('Input.insertText', { text });
      await pause(100);
    };
    const geometryOK = host => `(()=>{
      const host=(${host}),w=host.querySelector('.find-widget'),r=w.getBoundingClientRect();
      const parts=[...w.querySelectorAll('.find-part,.replace-part')].filter(n=>getComputedStyle(n).display!=='none');
      return r.width>250&&parts.every(part=>{
        const p=part.getBoundingClientRect(),input=part.querySelector('textarea'),t=input.getBoundingClientRect();
        return p.top>=r.top&&p.bottom<=r.bottom&&t.height>=20&&t.width>70&&t.top>=r.top&&t.bottom<=r.bottom&&
          [...part.querySelectorAll('[role=button]')].every(n=>{const b=n.getBoundingClientRect();return b.left>=r.left&&b.right<=r.right&&b.bottom<=r.bottom});
      });
    })()`;
    await wait('window.ready===true');
    await evaluate(`(async()=>{
      browser.hide();await editor.open(fixture.graph._nodes[0]);
      await editor.command({type:'ReplaceText',text:'{blue eyes, red hat, blue dress}.set{weight: 1.2}'});
      await editor.setView('block');await editor.openBlockFind(true);
    })()`);
    await pause(150);
    await check('First Blocks Find/Replace has two usable inputs and unclipped controls',geometryOK('editor.findHost'));
    await fill('Find','blue');
    await check('Find counts only displayed prompt matches',`editor.pane.editor.getContribution('editor.contrib.findController').getState().matchesCount===2`);
    const first=await evaluate('editor.pane.editor.getSelection().startColumn');
    await key('Enter');
    await check('Enter advances a match without moving focus or collapsing the input',`editor.pane.editor.getSelection().startColumn!==${first}&&document.activeElement.getAttribute('aria-label')==='Find'&&document.activeElement.value==='blue'`);
    await key('Enter',8);
    await check('Shift+Enter returns to the previous match',`editor.pane.editor.getSelection().startColumn===${first}`);
    await fill('Replace','green');
    await click(`editor.findHost.querySelector('.codicon-find-replace')`);
    await wait(`editor.context.session.text.includes('green')`);
    await check('Actual Replace button updates the Document',`editor.context.session.text.includes('green')&&editor.context.session.text.includes('blue')`);
    await click(`editor.findHost.querySelector('.codicon-find-replace-all')`);
    await wait(`!editor.context.session.text.includes('blue')`);
    await check('Actual Replace All button updates the remaining match',`(editor.context.session.text.match(/green/g)||[]).length===2`);
    await evaluate('editor.undo()');
    await check('Replace All is a single undo step',`editor.context.session.text.includes('blue')&&editor.context.session.text.includes('green')`);
    await evaluate('editor.redo()');
    await check('Redo restores Replace All',`!editor.context.session.text.includes('blue')`);
    await fill('Find','weight');
    await check('Hidden settings remain outside Blocks search',`editor.pane.editor.getContribution('editor.contrib.findController').getState().matchesCount===0`);
    await click(`editor.findHost.querySelector('.codicon-widget-close')`);
    await check('Close hides the host and clears the Block highlight',`editor.findHost.hidden&&!CSS.highlights.has('xyz-plv4-find-current')`);
    // A newly seeded query is measured while the previous host is hidden.
    await evaluate('editor.openBlockFind(true,{span:[1,6]})');
    await check('Seeded query is fully visible after closing and reopening',geometryOK('editor.findHost'));
    await click(`editor.findHost.querySelector('.toggle')`);
    await check('Collapsing Replace keeps Find fully visible',geometryOK('editor.findHost'));
    await click(`editor.findHost.querySelector('.toggle')`);
    await check('Expanding Replace remeasures its previously hidden input',geometryOK('editor.findHost'));
    await fill('Find','green');
    await fill('Replace','jade');
    const saved=await evaluate('document.activeElement.selectionStart');
    await evaluate(`editor.findHost.style.width='340px'`);
    await pause(120);
    await check('Narrower host reflows both inputs and actions',geometryOK('editor.findHost'));
    await check('Resize retains replacement focus, value and caret',`document.activeElement.getAttribute('aria-label')==='Replace'&&document.activeElement.value==='jade'&&document.activeElement.selectionStart===${saved}`);
    await evaluate(`editor.findHost.style.width='';editor.shell.toggle('library',false)`);
    await pause(120);
    await check('Changing side-pane layout keeps the Find UI complete',geometryOK('editor.findHost'));
    // Multi-line query input exercises Monaco's mirror-derived height too.
    await fill('Find','green\neyes');
    await check('Multiline Find grows without clipping either row',geometryOK('editor.findHost'));
    await evaluate(`(async()=>{await editor.setView('syntax');await editor.pane.editor.getAction('editor.action.startFindReplaceAction').run()})()`);
    await pause(150);
    await check('Source regains the same widget with usable inputs',`editor.findHost.hidden&&editor.syntax.contains(editor.pane.editor.getContribution('editor.contrib.findController')._widget.getDomNode())&&(${geometryOK('editor.syntax')})`);
    await evaluate(`(async()=>{await editor.setView('block');await editor.openBlockFind(true,{span:[8,12]})})()`);
    await pause(120);
    await check('Returning from Source and reseeding leaves the full UI visible',geometryOK('editor.findHost'));
    await fill('Find','green');
    const screenshot=path.join(os.tmpdir(),'xyz-plv4-find-fixed.png');
    fs.writeFileSync(screenshot,Buffer.from((await rpc('Page.captureScreenshot',{format:'png'})).data,'base64'));
    await evaluate(`(async()=>{
      const response=await fetch('/xyz/plv4/loras/send',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({id:browser.data.items[0].id})}).then(r=>r.json());
      if(!response.ok)throw Error(JSON.stringify(response));
      await editor.sendLora(fixture.graph._nodes[0],response);
      window.findLora=editor.context.session.projection.tree.children.find(n=>n.meta?.lora);
      if(!findLora)throw Error('Missing real LoRA Block');
      await editor.command({type:'InsertBlock',parent_id:findLora.id,text:'{ Amber trigger }'});
      await editor.openBlockFind(true);
    })()`);
    await fill('Find','.safetensors');
    await check('Header-only LoRA invocation does not count as a Blocks occurrence',`editor.pane.editor.getContribution('editor.contrib.findController').getState().matchesCount===0`);
    await evaluate(`(async()=>{await editor.setView('syntax');await editor.pane.editor.getAction('editor.action.startFindReplaceAction').run()})()`);
    await evaluate(`editor.pane.editor.getAction('editor.action.nextMatchFindAction').run()`);
    await check('Source still finds the full LoRA filename',`editor.pane.editor.getContribution('editor.contrib.findController').getState().matchesCount===1&&editor.pane.model().getValueInRange(editor.pane.editor.getSelection())==='.safetensors'`);
    await evaluate(`(async()=>{await editor.setView('block');await editor.openBlockFind(true)})()`);
    await fill('Find','.safetensors');
    await check('Returning to Blocks restores exclusion of the hidden invocation',`editor.pane.editor.getContribution('editor.contrib.findController').getState().matchesCount===0`);
    await fill('Find','Amber');
    await check('Trigger descendants still count while the same name in the header does not',`editor.pane.editor.getContribution('editor.contrib.findController').getState().matchesCount===1`);
    await key('Enter');
    await check('Every counted trigger occurrence has a visible Block highlight',`CSS.highlights.has('xyz-plv4-find-current')&&Array.from(CSS.highlights.get('xyz-plv4-find-current'))[0].toString()==='Amber'&&document.activeElement.getAttribute('aria-label')==='Find'`);
    await fill('Replace','Jade');
    await click(`editor.findHost.querySelector('.codicon-find-replace-all')`);
    await wait(`editor.context.session.text.includes('Jade trigger')`);
    await check('Blocks Replace All changes the visible trigger without renaming the LoRA',`editor.context.session.text.includes('Amber.safetensors')&&!editor.context.session.text.includes('Jade.safetensors')`);
    await evaluate('editor.undo()');
    await wait(`editor.pane.editor.getContribution('editor.contrib.findController').getState().matchesCount===1`);
    await check('Undo restores the trigger and its single visible occurrence',`editor.context.session.text.includes('Amber trigger')&&editor.pane.editor.getContribution('editor.contrib.findController').getState().matchesCount===1`);
    await evaluate(`editor.command({type:'SetEnabled',id:findLora.id,enabled:false})`);
    await wait(`editor.pane.editor.getContribution('editor.contrib.findController').getState().matchesCount===0`);
    await check('Disabling the LoRA Block removes its trigger occurrences too',`editor.pane.editor.getContribution('editor.contrib.findController').getState().matchesCount===0`);
    await check('No browser errors or unhandled rejections','errors.length===0');
    console.log(JSON.stringify({checks,errors:await evaluate('errors'),screenshot,result:'passed'}));
  } finally { ws?.close(); chrome.kill(); }
})().catch(error => { console.error(error); process.exitCode = 1; });

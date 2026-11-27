// Run against test/manual/plv4_lora_fixture.py only.
// Disabled prompts share the native editing value, selection and clipboard.
// Real mouse/key checks include layout, history and in-flight workflow drafts.
// PLV4_BASE_URL=http://127.0.0.1:<fixture port> node <this file>
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { spawn } = require('node:child_process');
const base = process.env.PLV4_BASE_URL;
if (!base) throw Error('PLV4_BASE_URL must identify a disposable PLv4 fixture');
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
(async () => {
  const pageText = await fetch(base).then(response => response.text());
  assert.ok(pageText.includes('<title>PLv4 LoRA isolated check</title>'),'Disposable LoRA fixture required');
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'xyz-toggle-layout-check-'));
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
    const check = async (name, expression) => { assert.ok(await evaluate(expression), name); checks++; };




    await wait('window.ready===true'); await evaluate('browser.hide()');
    await evaluate(`(async()=>{await editor.open(fixture.graph._nodes[0]);await editor.setView('block')})()`);


    const read = () => evaluate(`(async()=>{const {inlineText}=await import('/js/plv4/text_input.js');return inlineText(document.querySelector('[data-run-parent="'+owner.id+'"]'))})()`);
    const setup = async (source='{alpha,\nbeta,\n\ngamma}') => {
      await evaluate(`(async()=>{const node={id:fixture.graph._nodes.length+1,graph:fixture.graph,comfyClass:'XYZ Prompt Library V4',title:'Disabled edit fixture',widgets:[{name:'text',value:${JSON.stringify(source)}},{name:'doc',value:''},{name:'seed',value:42},{name:'region_mode',value:'couple'}]};fixture.graph._nodes.push(node);await editor.open(node);await editor.setView('block');window.owner=editor.context.session.projection.tree.children[0];window.beta=owner.children[1];await editor.command({type:'SetEnabled',id:beta.id,enabled:false});})()`);
    };
    const select = async (a,b=a) => evaluate(`(async()=>{const {inlinePoint}=await import('/js/plv4/text_input.js');window.field=document.querySelector('[data-run-parent="'+owner.id+'"]');field.focus();getSelection().setBaseAndExtent(...inlinePoint(field,${a}),...inlinePoint(field,${b}));await editor.blockView.inline?.ready})()`);
    const flush = () => evaluate(`(async()=>{window.xyzTagAC?.hide();await editor.flushEditor(false);document.activeElement?.blur();await editor.blockView.flush();editor.blockView.closeEditor();editor.blockView.render(editor.context);await editor.context.session.whenIdle()})()`);
    const mouseAt = async offset => {
      const point = await evaluate(`(async()=>{const {inlinePoint}=await import('/js/plv4/text_input.js');const f=document.querySelector('[data-run-parent="'+owner.id+'"]');f.scrollIntoView({block:'nearest'});const r=document.createRange();r.setStart(...inlinePoint(f,${offset}));r.collapse(true);const rect=r.getBoundingClientRect();return{x:rect.x,y:rect.y+rect.height/2}})()`);
      await rpc('Input.dispatchMouseEvent',{type:'mousePressed',...point,button:'left',clickCount:1});
      await rpc('Input.dispatchMouseEvent',{type:'mouseReleased',...point,button:'left',clickCount:1});
      await pause(100);
    };
    const key = async (key,code,virtual,modifiers=0) => {
      await rpc('Input.dispatchKeyEvent',{type:key==='Enter'?'keyDown':'rawKeyDown',key,code,windowsVirtualKeyCode:virtual,modifiers,...(key==='Enter'?{text:'\r'}:{})});
      await rpc('Input.dispatchKeyEvent',{type:'keyUp',key,code,windowsVirtualKeyCode:virtual,modifiers});
      await pause(100);
    };
    const newBlock = async (button, leadingBreak = false) => {
      await click(button);
      await wait("document.activeElement.hasAttribute('data-empty') && document.activeElement.dataset.empty !== window.owner?.id");
      await evaluate('window.owner=editor.blockView.map.get(document.activeElement.dataset.empty)');
      if (leadingBreak) await key('Enter', 'Enter', 13);
      await rpc('Input.insertText', {text: 'first prompt'});
      await click(`editor.blocks.querySelector('[data-block-id="'+owner.id+'"] .plv4-header')`);
      await wait(`editor.blocks.querySelector('[data-run-parent="'+owner.id+'"]') !== null`);
      assert.equal(await read(), leadingBreak ? '\nfirst prompt' : 'first prompt', 'First edit preserves only the typed line breaks on blur');
      checks++;
    };
    await newBlock("editor.blocks.querySelector(':scope > .block-add-footer .small-add')");
    await newBlock(`editor.blocks.querySelector('[data-block-id="'+owner.id+'"] .plv4-header [data-child]')`, true);

    await rpc('Browser.grantPermissions',{origin:base,permissions:['clipboardReadWrite','clipboardSanitizedWrite']});
    await setup();
    assert.equal(await read(),'alpha,\nbeta,\n\ngamma','Disable preserves all visible text/newlines');checks++;
    await check('Disabled text is editable and struck through',`(()=>{const n=document.querySelector('[data-prompt-id="'+beta.id+'"]');return n.isContentEditable&&getComputedStyle(n).textDecorationLine.includes('line-through')})()`);
    await mouseAt(7);
    await rpc('Input.insertText',{text:'before, '});
    assert.equal(await read(),'alpha,\nbefore, beta,\n\ngamma','Mouse before off item inserts at that exact position');checks++;
    await flush();
    assert.equal(await read(),'alpha,\nbefore, beta,\n\ngamma','Before insertion stays put on commit');checks++;
    await check('Before insertion enabled; old item stays disabled',`editor.blockView.map.get(beta.id).enabled===false&&editor.context.session.text.includes('before')&&!editor.context.session.text.includes('beta')`);
    await setup();await mouseAt(11);await rpc('Input.insertText',{text:', after'});await flush();
    assert.equal(await read(),'alpha,\nbeta, after,\n\ngamma','Mouse after off item inserts at that exact position');checks++;
    await check('After insertion enabled; old item stays disabled',`editor.blockView.map.get(beta.id).enabled===false&&editor.context.session.text.includes('after')`);
    await setup();await mouseAt(9);await rpc('Input.insertText',{text:'EDIT'});
    await check('In-flight workflow draft carries off edit',`JSON.parse(editor.context.node.widgets.find(w=>w.name==='doc').value).block_edit?.text.includes('beEDITta')`);
    await flush();
    assert.equal(await read(),'alpha,\nbeEDITta,\n\ngamma','Off item is directly editable');checks++;
    await check('Edited disabled item retains identity and stays out of Source',`editor.blockView.map.get(beta.id).source==='beEDITta'&&editor.blockView.map.get(beta.id).enabled===false&&!editor.context.session.text.includes('EDIT')`);
    await evaluate('editor.undo()');assert.equal(await read(),'alpha,\nbeta,\n\ngamma','Undo off edit');checks++;
    await evaluate('editor.redo()');assert.equal(await read(),'alpha,\nbeEDITta,\n\ngamma','Redo off edit');checks++;
    await setup();await select(0,11);await key('c','KeyC',67,2);
    assert.equal((await evaluate('navigator.clipboard.readText()')).replace(/\r\n/g,'\n'),'alpha,\nbeta','Copy includes enabled and disabled text');checks++;
    await key('x','KeyX',88,2);await flush();
    assert.equal(await read(),',\n\ngamma','Cut removes both kinds of text');checks++;
    await check('Cut permanently removes off row',`!editor.blockView.map.has(beta.id)`);
    await evaluate('editor.undo()');assert.equal(await read(),'alpha,\nbeta,\n\ngamma','Undo cut restores off row and layout');checks++;
    await check('Undo cut restores disabled flag',`editor.blockView.map.get(beta.id).enabled===false`);
    await select(0,11);await key('Delete','Delete',46);await flush();
    assert.equal(await read(),',\n\ngamma','Delete removes mixed selection');checks++;
    await setup();await select(0,11);await evaluate(`navigator.clipboard.writeText('pasted')`);await key('v','KeyV',86,2);await flush();
    assert.equal(await read(),'pasted,\n\ngamma','Paste replaces mixed selection');checks++;
    await check('Paste does not resurrect deleted disabled item',`!editor.context.session.projection.tree.source.includes('beta')`);
    await setup();
    await evaluate(`(async()=>{for(const row of owner.children)if(row.enabled)await editor.command({type:'SetEnabled',id:row.id,enabled:false});})()`);
    await select(9);await rpc('Input.insertText',{text:'all off'});await flush();
    await check('All-off run edits without enabling anything',`editor.context.session.text.replace(/[{}\s]/g,'')===''&&editor.blockView.map.get(beta.id).source.includes('all off')`);
    await setup();await evaluate(`editor.command({type:'SetEnabled',id:owner.id,enabled:false})`);
    const ancestorOff=await read();assert.equal(ancestorOff,'alpha,\nbeta,\n\ngamma','Off ancestor preserves all text and newlines');checks++;
    await select(9);await rpc('Input.insertText',{text:'parent off'});await flush();
    await check('Off ancestor remains off after child edit',`editor.context.session.text===''&&editor.blockView.map.get(owner.id).enabled===false&&editor.blockView.map.get(beta.id).source.includes('parent off')`);
    await setup();await select(7);await key('Enter','Enter',13);await flush();
    assert.equal(await read(),'alpha,\n\nbeta,\n\ngamma','Native Enter before off item survives blur');checks++;
    await select(7);await key('Backspace','Backspace',8);await flush();
    assert.equal(await read(),'alpha,\nbeta,\n\ngamma','Native Backspace beside off item removes only requested newline');checks++;

    await setup();await select(9);await rpc('Input.insertText',{text:'draft'});
    await check('Saved in-flight snapshot resolves off edit on reopen',`(async()=>{const doc=JSON.parse(editor.context.node.widgets.find(w=>w.name==='doc').value);const result=await fetch('/xyz/plv4/document/open',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({doc})}).then(r=>r.json());return result.ok&&result.projection.tree.source.includes('bedraftta')&&!result.state.text.includes('draft')})()`);
    await key('z','KeyZ',90,2);
    assert.equal(await read(),'alpha,\nbeta,\n\ngamma','Keyboard undo drains draft and restores off text');checks++;
    await key('y','KeyY',89,2);
    assert.equal(await read(),'alpha,\nbedraftta,\n\ngamma','Keyboard redo restores edited off text');checks++;
    await setup();await select(9);await rpc('Input.insertText',{text:'[broken'});
    await check('Unfinished off draft survives a fresh node session',`(async()=>{const old=editor.context.node;const node={...old,id:fixture.graph._nodes.length+1,widgets:structuredClone(old.widgets)};fixture.graph._nodes.push(node);const fresh=await editor.sessions.get(node);return fresh.raw?.block_edit?.display.includes('[broken')&&fresh.session.projection.tree.children[0].children[1].enabled===false})()`);
    await select(9,16);await key('Delete','Delete',46);await flush();
    await check('Unfinished off draft can be repaired',`editor.context.raw==null&&editor.blockView.map.get(beta.id).enabled===false`);
    await setup();await select(0,11);

    const rightPoint=await evaluate(`(()=>{const n=document.querySelector('[data-prompt-id="'+beta.id+'"]');const r=n.getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()`);
    await rpc('Input.dispatchMouseEvent',{type:'mousePressed',...rightPoint,button:'right',clickCount:1});
    await rpc('Input.dispatchMouseEvent',{type:'mouseReleased',...rightPoint,button:'right',clickCount:1});
    await evaluate(`window.menuItems=()=>[...document.querySelectorAll('.context-view .action-label'),...[...document.querySelectorAll('*')].filter(n=>n.shadowRoot).flatMap(n=>[...n.shadowRoot.querySelectorAll('.context-view .action-label')])]`);
    await wait(`menuItems().length>0`);
    const menuCopy=await evaluate(`(()=>{const item=menuItems().find(n=>n.textContent==='Copy');if(!item)throw Error('No Copy item: '+menuItems().map(n=>n.textContent));const r=item.getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()`);
    await rpc('Input.dispatchMouseEvent',{type:'mouseMoved',...menuCopy});await pause(80);
    await rpc('Input.dispatchMouseEvent',{type:'mousePressed',...menuCopy,button:'left',clickCount:1});
    await rpc('Input.dispatchMouseEvent',{type:'mouseReleased',...menuCopy,button:'left',clickCount:1});await pause(100);

    assert.equal((await evaluate('navigator.clipboard.readText()')).replace(/\r\n/g,'\n'),'alpha,\nbeta','Actual right-click Copy includes off text');checks++;

    await setup();await select(0,11);await evaluate(`editor.createAsBlock()`);
    await check('Wrapping mixed whole prompts preserves off identity and flag',`editor.blockView.map.get(beta.id).enabled===false&&editor.blockView.map.get(beta.id).parent_id!==owner.id&&!editor.context.session.text.includes('beta')`);
    await evaluate('editor.undo()');assert.equal(await read(),'alpha,\nbeta,\n\ngamma','Undo mixed wrap restores original layout');checks++;
    await check('No browser errors: '+JSON.stringify(await evaluate('errors')),'errors.length===0');
    const screenshot = path.join(profile, 'disabled-edit.png');
    fs.writeFileSync(screenshot, Buffer.from((await rpc('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
    console.log(JSON.stringify({checks,errors:await evaluate('errors'),screenshot}));
  } finally {if(ws)ws.close();chrome.kill();}
})().catch(error=>{console.error(error);process.exitCode=1;});

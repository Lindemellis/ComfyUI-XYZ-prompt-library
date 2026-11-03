// Run against a disposable PLv4 LoRA fixture or plv4_comfy_fixture.py only.
// Drag into a card, then drop near its outer edge. Native click/autofocus must
// not recreate a text editor over the DOM preceding the successful MoveBlock.
// PLV4_BASE_URL=http://127.0.0.1:<fixture port> node <this file>
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { spawn } = require('node:child_process');
const base = process.env.PLV4_BASE_URL;
if (!base) throw Error('PLV4_BASE_URL must identify a disposable PLv4 fixture');
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
(async () => {
  const pageText = await fetch(base).then(response => response.text());
  const realComfy=!pageText.includes('<title>PLv4 LoRA isolated check</title>');
  if(realComfy){const info=await fetch(base+'/object_info').then(r=>r.json());assert.ok(info['PLv4 Fixture Capture'],'Disposable fixture required');}
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'xyz-drag-click-check-'));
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


    if(realComfy){
      await wait('!!window.plv4&&!!window.app?.graph');await pause(2500);await key('Escape');
      await evaluate(`(async()=>{window.editor=plv4.window;window.errors=[];addEventListener('error',e=>errors.push(e.message));addEventListener('unhandledrejection',e=>errors.push(String(e.reason)));window.fixtureNode=LiteGraph.createNode('XYZ Prompt Library V4 Monaco');app.graph.add(fixtureNode);await editor.open(fixtureNode)})()`);
    }else{await wait('window.ready===true');await evaluate('browser.hide()');}
    await evaluate(`(async()=>{
      if(!editor.context)await editor.open(fixture.graph._nodes[0]);await editor.setView('block');
      window.moves=[];window.moveDelay=180;const original=fetch.bind(window);
      window.fetch=async(url,options)=>{
        const body=typeof options?.body==='string'&&String(url).includes('/xyz/plv4/')?JSON.parse(options.body):null,response=await original(url,options);
        if(body?.command?.type==='MoveBlock'){
          const result=await response.clone().json();moves.push({command:body.command,ok:result.ok});
          await new Promise(resolve=>setTimeout(resolve,moveDelay));
        }
        return response;
      };
    })()`);
    const drag = async (endpoint, expectedParent) => {
      const start=await evaluate(`(()=>{const r=editor.blocks.querySelector('[data-drag-id="'+chair.id+'"]').getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()`);
      await rpc('Input.dispatchMouseEvent',{type:'mouseMoved',...start});
      await rpc('Input.dispatchMouseEvent',{type:'mousePressed',...start,button:'left',clickCount:1});
      for(let i=1;i<=10;i++)await rpc('Input.dispatchMouseEvent',{type:'mouseMoved',x:start.x+(endpoint.x-start.x)*i/10,y:start.y+(endpoint.y-start.y)*i/10,buttons:1});
      await check('Visible insertion line has the requested parent',`editor.blocks.querySelector('.boundary.drop-active')?.dataset.parent===${JSON.stringify(expectedParent)}`);
      await rpc('Input.dispatchMouseEvent',{type:'mouseReleased',...endpoint,button:'left',clickCount:1});
      await wait(`editor.context.session.projection.tree.children.some(n=>n.id===chair.id)===${JSON.stringify(expectedParent==='i1')}`);
      await pause(60);
    };

    const source = '[Receiver]: {\n    alpha, beta\n},\n[Chair]: {\n    indoors, day, computer gaming chair\n}';
    for (const delay of [180,0]) for (const middle of [false,true]) for (const offset of [8,0]) {
      await evaluate(`(async()=>{
        await editor.setView('block');
        await editor.command({type:'ReplaceText',text:${JSON.stringify(source)}});
        window.receiver=editor.context.session.projection.tree.children[0];window.chair=editor.context.session.projection.tree.children[1];
        window.historyBefore=editor.context.session.past.length;window.moveDelay=${delay};moves.length=0;
      })()`);
      const receiverId=await evaluate('receiver.id');
      const into=await evaluate(`(()=>{
        const box=editor.blocks.querySelector('[data-block-id="'+receiver.id+'"]');
        if(!${middle}){const r=box.getBoundingClientRect();return{x:r.x+80,y:r.y+18}}
        const n=box.querySelectorAll('[data-prompt-id]')[1],r=n.getBoundingClientRect();return{x:r.x+1,y:r.y+r.height/2};
      })()`);
      await drag(into,receiverId);
      const outside=await evaluate(`(()=>{const n=editor.blockView.dropBoundary(editor.context.session.projection.tree.id,{before_id:receiver.id}),r=n.getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2+${offset}}})()`);
      await drag(outside,'i1');
      await check('Blocks reflects the successful outward move',`editor.blocks.querySelector('[data-block-id="'+chair.id+'"]')?.parentElement.closest('[data-block-id]')===null`);
      await check('Both move requests succeed without an extra history edit',`moves.length===2&&moves.every(m=>m.ok)&&editor.context.session.past.length===historyBefore+2`);
      await evaluate('editor.setView("syntax")');
      await check('Source opens with both original Receiver prompts',`editor.context.session.text.includes('alpha, beta')`);
      await evaluate('editor.setView("preview");');await evaluate('editor.preview()');
      await check('Preview opens and retains all prompts',`['alpha','beta','indoors','day','computer gaming chair'].every(t=>editor.output.textContent.includes(t))`);
      await evaluate('editor.undo()');await evaluate('editor.setView("block")');
      await check('One Undo restores the nested Block in data and DOM',`editor.blockView.map.get(chair.id).parent_id===receiver.id&&editor.blocks.querySelector('[data-block-id="'+chair.id+'"]')?.parentElement.closest('[data-block-id]')?.dataset.blockId===receiver.id`);
      await evaluate('editor.redo()');
      await check('Redo restores the outward move',`editor.blockView.map.get(chair.id).parent_id===editor.context.session.projection.tree.id&&editor.blocks.querySelector('[data-block-id="'+chair.id+'"]')?.parentElement.closest('[data-block-id]')===null`);
    }
    // The suppression is scoped to the completed gesture, not the next click.
    await click(`editor.blocks.querySelector('[data-block-id="'+receiver.id+'"] .block-title')`);
    await wait('editor.blockView.inline?.element===document.activeElement');
    await evaluate(`(()=>{const n=document.activeElement,r=document.createRange();r.selectNodeContents(n);r.collapse(false);const s=getSelection();s.removeAllRanges();s.addRange(r)})()`);
    await rpc('Input.insertText',{text:', extra'});
    await click(`editor.modes.querySelector('.plv4-mode-syntax')`);
    await wait(`editor.context.session.view==='syntax'&&editor.context.session.text.includes('extra')`);
    await check('The next real click and native edit still work',`editor.context.session.text.includes('alpha, beta, extra')`);
    await evaluate('editor.undo()');
    await check('The new text is one independent undo step',`!editor.context.session.text.includes('extra')&&editor.context.session.text.includes('alpha, beta')`);
    await evaluate('editor.hide()');
    await evaluate(`editor.open(${realComfy?'fixtureNode':'fixture.graph._nodes[0]'})`);
    await evaluate('editor.setView("block")');
    await check('The Editor reopens after the move and view switches',`editor.visible&&editor.blockView.map.get(chair.id).parent_id===editor.context.session.projection.tree.id`);
    await check('No browser errors or unhandled rejections','errors.length===0');
    console.log(JSON.stringify({checks,realComfy,result:'passed'}));
  } finally { ws?.close(); chrome.kill(); }
})().catch(error => { console.error(error); process.exitCode = 1; });

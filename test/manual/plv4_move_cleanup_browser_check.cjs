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
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'xyz-library-drag-check-'));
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
      window.readSaved=()=>client.libraryRequest('get',{id:saved.asset.id});
      window.stamp=Date.now();
      await editor.command({type:'ReplaceText',text:'{ alpha }, { beta }, { gamma }'});
      const publication=Object.fromEntries(editor.context.session.projection.tree.children.map((n,i)=>[n.id,{visibility:'public',name:'Child '+(i+1)}]));
      window.saved=await editor.command({type:'SaveLibrary',id:editor.context.session.projection.tree.id,whole_block:true,name:'Cleanup '+stamp,publication});
      window.nodeContext=editor.context;
      window.original=JSON.stringify((await readSaved()).data.snapshot);
      await editor.library.openAsset(saved.asset);
      window.libraryContext=editor.context;
      window.outer=editor.context.session.projection.tree.children[0];window.child=outer.children[0];
      window.beforeHistory=editor.context.session.past.length;
    })()`);
    // Actual More/Delete press-release, not a synthetic DOM click.
    await click(`editor.blocks.querySelector('[data-block-id="'+child.id+'"] .block-more')||editor.blocks.querySelector('[data-block-id="'+child.id+'"] button[title="更多操作"]')`);
    await click(`[...document.querySelectorAll('.plv4-popover button')].find(n=>n.textContent==='Delete')`);
    await wait(`!editor.context.session.projection.tree.children[0].children.some(n=>n.id===child.id)`);
    await check('Library deletion persists without Save',`(async()=>!(await readSaved()).data.snapshot.children.some(n=>n.id===child.id))()`);
    await evaluate('editor.library.reload()');
    await check('Library tree removes the deleted contained subblock',`!editor.library.data.assets.some(a=>a.owner_id===saved.asset.id&&a.node_id===child.id)`);
    await check('Delete is one history operation',`editor.context.session.past.length===beforeHistory+1`);
    await check('The Node copy retains its deleted Library child',`nodeContext.session.projection.tree.children[0].children.some(n=>n.id===child.id)`);
    await evaluate('editor.undo()');
    await check('Undo restores the Library child and database',`(async()=>editor.context.session.projection.tree.children[0].children[0].id===child.id&&(await readSaved()).data.snapshot.children[0].id===child.id)()`);
    await evaluate('editor.library.reload()');
    await check('Library tree restores the subblock on Undo',`editor.library.data.assets.some(a=>a.owner_id===saved.asset.id&&a.node_id===child.id)`);
    await evaluate('editor.redo()');
    await check('Redo deletes the Library child again',`(async()=>!(await readSaved()).data.snapshot.children.some(n=>n.id===child.id))()`);
    await evaluate('editor.undo()');
    // Completed native text edit writes once, preserving unrelated disabled items.
    await evaluate(`editor.command({type:'SetEnabled',id:outer.children[2].id,enabled:false})`);
    await click(`editor.blocks.querySelector('[data-block-id="'+child.id+'"] [data-run-input]')`);
    await rpc('Input.dispatchKeyEvent',{type:'keyDown',key:'End',code:'End',windowsVirtualKeyCode:35});await rpc('Input.dispatchKeyEvent',{type:'keyUp',key:'End',code:'End',windowsVirtualKeyCode:35});
    await rpc('Input.insertText',{text:', blue eyes'});
    await click(`editor.blocks.querySelector('[data-block-id="'+outer.id+'"] .block-title')`);
    await evaluate('editor.flushEditor()');
    await check('Library native text edits save on completion',`(async()=>JSON.stringify((await readSaved()).data.snapshot).includes('blue eyes'))()`);
    await check('Unrelated disabled items retain their position',`(async()=>{const a=await readSaved();return a.data.snapshot.children[2].id===outer.children[2].id&&a.data.snapshot.children[2].enabled===false})()`);
    await check('Latest source version follows autosave',`(async()=>editor.context.session.projection.tree.children[0].meta.source.version===(await readSaved()).version)()`);
    await evaluate(`(async()=>{
      await editor.library.reload();window.embedded=editor.library.data.assets.find(a=>a.owner_id===saved.asset.id&&a.node_id===child.id);
      await editor.library.openAsset(embedded);
      window.childContext=editor.context;
      await editor.command({type:'SetSettings',id:editor.context.session.projection.tree.children[0].id,patch:{weight:1.2}});
    })()`);
    await check('Opening and editing an embedded Library child writes its owner',`(async()=>JSON.stringify((await readSaved()).data.snapshot.children[0]).includes('1.2'))()`);
    await evaluate(`(async()=>{await editor.library.openAsset(saved.asset);await editor.flushEditor()})()`);
    await check('Reopening parent reads the saved embedded edit',`editor.context.session.text.includes('1.2')`);
    await evaluate(`(async()=>{
      window.reopenedContext=editor.context;
      await editor.command({type:'ReplaceText',text:'{broken'});
    })()`);
    await check('Invalid Source draft is kept without changing the Library',`(async()=>!editor.context.session.valid&&JSON.stringify((await readSaved()).data.snapshot).includes('blue eyes'))()`);
    await evaluate('editor.undo()');
    await check('Undo invalid draft restores a valid saved Library',`editor.context.session.valid`);
    await evaluate(`(async()=>{
      await editor.open(fixture.graph._nodes[0]);
      window.nodeOuter=editor.context.session.projection.tree.children[0];
      window.nodeChild=nodeOuter.children[0];
      await editor.command({type:'Delete',id:nodeChild.id});
      window.libraryAfter=(await readSaved()).version;
    })()`);
    await check('Node edits do not overwrite Library automatically',`(async()=>(await readSaved()).data.snapshot.children.some(n=>n.id===nodeChild.id))()`);
    // Save the Node explicitly to verify the existing overwrite route still works.
    await evaluate(`(async()=>{const a=await readSaved();await editor.command({type:'SaveLibrary',id:nodeOuter.id,asset_id:a.id,version:a.version,name:a.name})})()`);
    await check('Explicit Node overwrite applies local deletions',`(async()=>!(await readSaved()).data.snapshot.children.some(n=>n.id===nodeChild.id))()`);
    // Fresh whole-prompt saves, followed by real outward drags from focused cards.
    const drag = async (end, quick=false) => {
      const start=await evaluate(`(()=>{const r=editor.blocks.querySelector('[data-drag-id="'+moveChild.id+'"]').getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()`);
      await rpc('Input.dispatchMouseEvent',{type:'mouseMoved',...start});
      await rpc('Input.dispatchMouseEvent',{type:'mousePressed',...start,button:'left',clickCount:1});
      for(let i=1;i<=8;i++)await rpc('Input.dispatchMouseEvent',{type:'mouseMoved',x:start.x+(end.x-start.x)*i/8,y:start.y+(end.y-start.y)*i/8,buttons:1});
      if(!quick)await pause(100);
      const hint=await evaluate(`({visible:!document.querySelector('.plv4-drop').hidden,text:document.querySelector('.plv4-drop').textContent})`);
      assert.ok(hint.visible&&hint.text.includes('Document'),JSON.stringify(hint));
      await rpc('Input.dispatchMouseEvent',{type:'mouseReleased',...end,button:'left',clickCount:1});
      await evaluate('editor.flushEditor()');
    };
    for(let trial=0;trial<8;trial++){
      await evaluate(`(async()=>{
        await editor.command({type:'ReplaceText',text:'{ alpha }, { beta }, { gamma }'});
        await editor.command({type:'SaveLibrary',id:editor.context.session.projection.tree.id,whole_block:true,name:'Drag '+stamp+' '+${trial}});
        window.moveOuter=editor.context.session.projection.tree.children[0];window.moveChild=moveOuter.children[0];
        await editor.locate(${trial}%2?moveChild.id:moveOuter.id);
      })()`);
      if(trial>=4){
        await click(`editor.blocks.querySelector('[data-block-id="'+moveChild.id+'"] [data-run-input]')`);
        await rpc('Input.insertText',{text:' edited'});
      }
      const end=await evaluate(`(()=>{
        const slot=editor.blockView.dropBoundary(editor.context.session.projection.tree.id,{edge:${trial}%4===3?'start':'end'}),r=slot.getBoundingClientRect();
        return {x:r.x+r.width/2,y:r.y+r.height/2+(${trial}%4<2?32:0)};
      })()`);
      await drag(end,trial>=6);
      await wait('editor.context.session.projection.tree.children.some(n=>n.id===moveChild.id)').catch(async e=>{console.log(JSON.stringify(await evaluate('({errors,top:editor.context.session.projection.tree.children.map(n=>n.id),moveChild:moveChild.id,hint:document.querySelector(".plv4-drop")?.textContent})')));throw e});
      await check('One outward drag succeeds, trial '+trial,`editor.context.session.projection.tree.children.some(n=>n.id===moveChild.id)`);
      await evaluate('editor.undo()');
      await check('One Undo restores nesting, trial '+trial,`editor.context.session.projection.tree.children.length===1&&editor.context.session.projection.tree.children[0].children[0].id===moveChild.id`);
    }
    // Save As in Library makes a copy while the editor stays bound to its original.
    await evaluate(`(async()=>{await editor.library.openAsset(saved.asset);window.copyBefore=await readSaved();window.copyText=editor.context.session.text;window.copyContext=editor.context;window.copyPromise=editor.saveBlock(editor.context.session.projection.tree.children[0])})()`);
    await wait(`!!document.querySelector('.library-dialog input[name="name"]')||!!document.querySelector('.library-dialog input')`);
    await evaluate(`(()=>{const n=[...document.querySelectorAll('.library-dialog input')].find(n=>n.type==='text');n.value='Copy '+stamp;n.dispatchEvent(new Event('input',{bubbles:true}))})()`);
    await click(`[...document.querySelectorAll('.library-dialog button')].find(n=>n.textContent==='保存')`);
    await evaluate('(async()=>{window.copied=await copyPromise})()');
    await check('Library root Details offers Save As without updating itself',`[...editor.details.container.querySelectorAll('button')].some(n=>n.textContent==='另存为 Block')&&![...editor.details.container.querySelectorAll('button')].some(n=>n.textContent==='从库更新'||n.textContent==='覆盖回库')`);
    await check('Library Save As creates an independent asset',`copied.asset.id!==saved.asset.id&&copied.asset.name==='Copy '+stamp`);
    await check('Library Save As preserves original editor, name, version and contents',`(async()=>{const a=await readSaved();return editor.context===copyContext&&a.name===copyBefore.name&&a.version===copyBefore.version&&editor.context.session.text===copyText})()`);
    // Version conflict: direct Library autosave must reject without losing undo.
    await evaluate(`(async()=>{
      await editor.library.openAsset(saved.asset);window.conflictContext=editor.context;
      await editor.command({type:'SetSettings',id:editor.context.session.projection.tree.children[0].id,patch:{weight:1.3}});
      window.external=await readSaved();
      await client.libraryRequest('rename',{id:external.id,version:external.version,name:'External '+stamp},true);
      window.conflictBefore=JSON.stringify(editor.context.session.state);window.conflictPast=editor.context.session.past.length;
      window.conflictFuture=editor.context.session.future.length;
      try{await editor.context.session.undo();window.conflictCode=null}catch(e){window.conflictCode=e.code}
    })()`);
    await check('Autosave rejects concurrent changes',`conflictCode==='asset_conflict'`);
    await check('Rejected Undo retains current document and both history stacks',`JSON.stringify(editor.context.session.state)===conflictBefore&&editor.context.session.past.length===conflictPast&&editor.context.session.future.length===conflictFuture`);
    await check('No browser errors or unhandled rejections','errors.length===0');
    const screenshot=path.join(profile,'library-autosave-drag.png');
    const shot=await rpc('Page.captureScreenshot',{format:'png'});fs.writeFileSync(screenshot,Buffer.from(shot.data,'base64'));
    console.log(JSON.stringify({checks,errors:await evaluate('errors'),screenshot,result:'passed'}));
  } finally { ws?.close(); chrome.kill(); }
})().catch(error => { console.error(error); process.exitCode = 1; });

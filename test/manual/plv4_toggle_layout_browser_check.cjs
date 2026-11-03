// Run against test/manual/plv4_lora_fixture.py only.
// A parent switch must preserve the visual separators of its enabled children,
// including parked siblings and native blank lines.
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
    const scenarios = [
      ['trailing parked newlines', '{\n    alpha, disabled middle, beta,\nparked one,\nparked two}'],
      ['typed internal empty line', '{\n    alpha,\n\nbeta, disabled middle,\nparked one,\nparked two}'],
      ['typed terminal empty lines', '{\n    alpha, beta,\n\n\nparked one,\nparked two}'],
      ['compact typed terminal newline', '{alpha, beta,\nparked one,\nparked two}'],
      ['period punctuation', '{\n    alpha. beta.\nparked one,\nparked two}'],
      ['generated indentation', '{\n    alpha,\n    beta,\n    parked one,\n    parked two\n}'],
      ['before a subblock', '{\n    alpha, beta,\nparked one,\nparked two,\n    { nested }\n}'],
      ['off grandparent', '{ {\n    alpha, beta,\nparked one,\nparked two} }'],
      ['no parked siblings', '{\n    alpha,\n\nbeta\n\n\n}'],
      ['all children parked', '{\n    parked one,\nparked two}'],
      ['prompt weight and schedule', '{\n    (alpha:1.2), beta,\nparked one,\nparked two}'],
    ];
    const read=()=>evaluate(`(()=>{const r=editor.blocks.querySelector('[data-run-parent="'+runOwner.id+'"]');return {text:r.textContent,height:r.getBoundingClientRect().height}})()`);
    for(const [name,source] of scenarios){
      await evaluate(`(async()=>{
        const node={id:fixture.graph._nodes.length+1,graph:fixture.graph,comfyClass:'XYZ Prompt Library V4',title:'Toggle fixture',widgets:[{name:'text',value:''},{name:'doc',value:''},{name:'seed',value:42},{name:'region_mode',value:'couple'}]};
        fixture.graph._nodes.push(node);await editor.open(node);
        await editor.command({type:'ReplaceText',text:${JSON.stringify(source)}});
        window.owner=editor.context.session.projection.tree.children[0];
        window.runOwner=${JSON.stringify(name)}==='off grandparent'?owner.children[0]:owner;
        for(const row of runOwner.children.filter(n=>n.source.includes('disabled')||n.source.includes('parked')))await editor.command({type:'SetEnabled',id:row.id,enabled:false});
        if(${JSON.stringify(name)}==='prompt weight and schedule')await editor.command({type:'SetPromptSettings',id:runOwner.children.find(n=>n.source==='beta').id,patch:{schedule:[0.2,0.8]}});
        window.sourceBefore=editor.context.session.text;
        window.documentBefore=JSON.stringify(editor.context.session.state.doc);
        window.historyBefore=editor.context.session.past.length;
      })()`);
      const before=await read();
      const toggle=`editor.blocks.querySelector('[data-block-id="'+owner.id+'"] [data-header-toggle]')`;
      await click(toggle);
      await wait('editor.blockView.map.get(owner.id).enabled===false');
      const after=await read();
      assert.deepEqual(after,before,name+': off preserves text and height');checks++;
      await check(name+': one history step', 'editor.context.session.past.length===historyBefore+1');
      await evaluate('editor.undo()');
      assert.deepEqual(await read(),before,name+': Undo restores layout');checks++;
      await check(name+': Undo preserves the exact document', 'JSON.stringify(editor.context.session.state.doc)===documentBefore');
      await evaluate('editor.redo()');
      assert.deepEqual(await read(),before,name+': Redo preserves layout');checks++;
      await click(toggle);
      await wait('editor.blockView.map.get(owner.id).enabled===true');
      assert.deepEqual(await read(),before,name+': on restores layout');checks++;
      await check(name+': switches preserve Source', 'editor.context.session.text===sourceBefore');
      // Refresh may move a generated wrapper's closing indentation from close to
      // its leaf sep; that canonicalisation preserves Source and node identities.
      const data=await evaluate(`(()=>{const fields=n=>({id:n.id,kind:n.kind,enabled:n.enabled,meta:n.meta,raw:n.raw,children:n.children?.map(fields)});return {before:fields(JSON.parse(documentBefore).root),after:fields(editor.context.session.state.doc.root)}})()`);
      assert.deepEqual(data.after,data.before,name+': switches preserve child data');checks++;
    }
    await check('No browser errors', 'errors.length===0');
    console.log(JSON.stringify({checks,errors:await evaluate('errors')}));
  } finally {if(ws)ws.close();chrome.kill();}
})().catch(error=>{console.error(error);process.exitCode=1;});

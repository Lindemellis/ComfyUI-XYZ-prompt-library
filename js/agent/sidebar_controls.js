/** Local service and prompt presets, mounted inside the existing Agent panel. */
export function mountAgentControls(root, { fetchApi, openAdvanced, pollMs = 2000 }) {
  const section = document.createElement('section');
  section.className = 'xyz-agent-controls';
  section.setAttribute('aria-label', '本地 Agent 服务');
  section.innerHTML = `
    <div class="xyz-agent-service-row">
      <span class="xyz-agent-service-state" role="status">正在读取服务状态…</span>
      <button type="button" data-action="start">启动并连接</button>
      <button type="button" data-action="presets" aria-expanded="false">规则与预设</button>
    </div>
    <div class="xyz-agent-presets" hidden>
      <label class="xyz-agent-note-toggle"><input type="checkbox">启用附加预设</label>
      <select aria-label="附加提示词预设"></select>
      <p class="xyz-agent-rules"></p>
      <div class="xyz-agent-presets-actions">
        <button type="button" data-action="log">服务日志</button>
        <button type="button" data-action="advanced">高级设置</button>
      </div>
      <pre class="xyz-agent-log" hidden></pre>
    </div>
    <p class="xyz-agent-message" role="status" hidden></p>`;
  const state = section.querySelector('.xyz-agent-service-state');
  const start = section.querySelector('[data-action="start"]');
  const toggle = section.querySelector('[data-action="presets"]');
  const presets = section.querySelector('.xyz-agent-presets');
  const enabled = section.querySelector('input');
  const choices = section.querySelector('select');
  const rules = section.querySelector('.xyz-agent-rules');
  const log = section.querySelector('.xyz-agent-log');
  const message = section.querySelector('.xyz-agent-message');
  let disposed = false, busy = false, reading = false, signature = '', status = null, revision = 0;
  const tell = (text, error = false) => {
    message.textContent = text;
    message.hidden = !text;
    message.classList.toggle('xyz-agent-error', error);
  };
  const request = async (url, body) => {
    const response = await fetchApi(url, body === undefined ? undefined : {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const data = await response.json();
    if (!response.ok || data.ok === false) throw new Error(data.error || `请求失败 (${response.status})`);
    return data;
  };
  const render = (next) => {
    status = next;
    state.textContent = next.running ? '服务运行中' : '服务未启动';
    start.textContent = next.running ? '连接' : '启动并连接';
    start.disabled = busy || !next.found;
    if (!next.found) tell('未找到 Agent 后台，请在高级设置中指定入口。', true);
    const options = next.unlock_options || [];
    const nextSignature = JSON.stringify(options.map(({ name, label, chars }) => [name, label, chars]));
    if (nextSignature !== signature && document.activeElement !== choices) {
      choices.replaceChildren(...options.map((option) => new Option(option.label || option.name, option.name)));
      if (!options.length) choices.append(new Option('暂无可用预设', ''));
      signature = nextSignature;
    }
    if (document.activeElement !== choices) choices.value = next.unlock_choice || choices.options[0]?.value || '';
    enabled.checked = !!next.unlock;
    enabled.disabled = busy;
    choices.disabled = busy || !options.length;
    rules.textContent = next.house_rules ? '常驻规则已加载；预设修改在下一轮对话生效。' : '常驻规则文件未找到。';
  };
  const refresh = async () => {
    if (disposed || reading || busy || !root.isConnected || !root.getClientRects().length || document.hidden) return;
    reading = true;
    const requestedRevision = revision;
    try {
      const next = await request('/xyz/agent/status');
      if (!disposed && !busy && requestedRevision === revision) render(next);
    } catch (error) {
      if (!disposed && !busy) { state.textContent = '服务状态不可用'; tell(error.message, true); }
    } finally { reading = false; }
  };
  const act = async (work) => {
    if (disposed || busy) return;
    busy = true;
    revision++;
    start.disabled = enabled.disabled = choices.disabled = true;
    try { await work(); }
    catch (error) { if (!disposed) tell(error.message, true); }
    finally {
      busy = false;
      if (!disposed) { if (status) render(status); await refresh(); }
    }
  };
  start.onclick = () => act(async () => {
    start.textContent = '启动中…';
    tell('正在启动服务…');
    const result = await request('/xyz/agent/start', { wait: true, timeout: 60 });
    if (disposed) return;
    const event = new CustomEvent('cmcp:connect-request', {
      cancelable: true, detail: { bridgeUrl: result.bridge },
    });
    const handled = !root.dispatchEvent(event);
    tell(handled ? '服务已就绪。' : '服务已就绪，点击面板的 Connect 连接。');
  });
  toggle.onclick = () => {
    presets.hidden = !presets.hidden;
    toggle.setAttribute('aria-expanded', String(!presets.hidden));
  };
  const changePreset = (body) => act(async () => {
    const result = await request('/xyz/agent/unlock', body);
    if (status) status = { ...status, unlock: result.unlock ?? body.enabled ?? status.unlock,
      unlock_choice: body.choice ?? status.unlock_choice };
    tell('已更新，下一轮对话生效。');
  });
  enabled.onchange = () => changePreset({ enabled: enabled.checked });
  choices.onchange = () => changePreset({ choice: choices.value });
  section.querySelector('[data-action="advanced"]').onclick = openAdvanced;
  section.querySelector('[data-action="log"]').onclick = async () => {
    if (!log.hidden) { log.hidden = true; return; }
    try {
      const data = await request('/xyz/agent/log');
      if (!disposed) { log.textContent = data.log?.slice(-4000) || '暂无日志'; log.hidden = false; }
    } catch (error) { if (!disposed) tell(error.message, true); }
  };
  root.prepend(section);
  refresh();
  const timer = setInterval(refresh, pollMs);
  return { dispose() { disposed = true; clearInterval(timer); section.remove(); }, refresh };
}

export function installAgentControlsStyle() {
  if (document.getElementById('xyz-agent-controls-style')) return;
  const style = document.createElement('style');
  style.id = 'xyz-agent-controls-style';
  style.textContent = `
    .xyz-agent-controls{flex:0 0 auto;padding:8px 10px;border-bottom:1px solid var(--border-color,#444);font:inherit;color:inherit}
    .xyz-agent-service-row,.xyz-agent-presets-actions{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
    .xyz-agent-service-state{flex:1;min-width:90px;font-size:12px}
    .xyz-agent-controls button,.xyz-agent-controls select{font:inherit;color:inherit;background:var(--comfy-input-bg,#292929);border:1px solid var(--border-color,#555);border-radius:5px;padding:5px 7px;min-height:30px}
    .xyz-agent-controls button{cursor:pointer}.xyz-agent-controls button:disabled{opacity:.55;cursor:default}
    .xyz-agent-presets{padding-top:10px}.xyz-agent-note-toggle{display:flex;align-items:center;gap:6px;font-size:12px}
    .xyz-agent-presets select{display:block;width:100%;margin-top:7px;min-width:0}
    .xyz-agent-rules,.xyz-agent-message{font-size:11px;margin:7px 0 0;overflow-wrap:anywhere}
    .xyz-agent-rules{opacity:.8}.xyz-agent-presets-actions{margin-top:8px}.xyz-agent-error{color:var(--error-text,#ef9292)}
    .xyz-agent-log{max-height:180px;overflow:auto;font-size:11px;white-space:pre-wrap;overflow-wrap:anywhere}
    .xyz-agent-controls [hidden]{display:none!important}`;
  document.head.append(style);
}

import { element, button } from './ui.js';
import { assetIcon } from './asset_icons.js';
import { compareNames } from './folder_tree.js';
import { publicationEditor } from './block_publication.js';

function dialog(title, build, wide = false) {
  return new Promise(resolve => {
    const previous = document.activeElement;
    const overlay = element('div', 'plv4 library-dialog-overlay');
    const box = element('section', `library-dialog${wide ? ' library-move-dialog' : ''}`);
    box.setAttribute('role', 'dialog'); box.setAttribute('aria-modal', 'true');
    const heading = element('h2', '', title); heading.id = `library-dialog-${crypto.randomUUID()}`;
    box.setAttribute('aria-labelledby', heading.id); box.append(heading); overlay.append(box);
    let closed = false;
    const finish = value => {
      if (closed) return; closed = true;
      document.removeEventListener('keydown', key, true); overlay.remove();
      previous?.focus?.({ preventScroll: true }); resolve(value);
    };
    const key = event => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); finish(null); }
      if (event.key === 'Tab') {
        const controls = [...box.querySelectorAll('button,input,select,[tabindex="0"]')].filter(n => !n.disabled && n.getClientRects().length);
        const first = controls[0], last = controls.at(-1);
        if (event.shiftKey && (document.activeElement === first || !box.contains(document.activeElement))) { event.preventDefault(); last?.focus(); }
        else if (!event.shiftKey && (document.activeElement === last || !box.contains(document.activeElement))) { event.preventDefault(); first?.focus(); }
      }
    };
    const focus = build(box, finish);
    overlay.onpointerdown = event => { if (event.target === overlay) finish(null); };
    document.body.append(overlay); document.addEventListener('keydown', key, true);
    focus?.focus?.({ preventScroll: true });
  });
}

export function showLibraryDelete(asset, path) {
  return dialog(`删除“${asset.name}”？`, (box, finish) => {
    box.append(element('div', 'library-dialog-path', path));
    const scope = ['folder', 'class'].includes(asset.kind) ? '及其中的所有内容' : asset.kind === 'block' ? '及其所有子 Block' : '';
    box.append(element('p', '', `将删除此${{ folder: '文件夹', class: ' Class', block: ' Block', tag: '条 prompt', document: ' Document' }[asset.kind] || '对象'}${scope}。此操作无法撤销。`));
    const actions = element('div', 'library-dialog-actions');
    const cancel = button('取消', '取消', () => finish(null));
    actions.append(cancel, button('删除', '删除', () => finish(true), 'library-dialog-danger')); box.append(actions);
    return cancel;
  }).then(value => value === true);
}

// Keep navigation folders even when only a Class/Block can receive the item.
// Pruning whole branches excludes the source, its descendants and hidden LoRAs.
export function moveTree(asset, assets, options, { includeHidden = false, kinds = ['folder', 'class', 'block'] } = {}) {
  const byId = new Map(assets.map(item => [item.id, item]));
  const visible = item => {
    const seen = new Set();
    while (item && !seen.has(item.id)) {
      if (item.id === asset.id || !includeHidden && (item.library_hidden || item.lora_root)) return false;
      seen.add(item.id); item = byId.get(item.parent_id);
    }
    return !item;
  };
  const entries = assets.filter(item => (!item.owner_id || item.library_visibility === 'public') && kinds.includes(item.kind) && visible(item));
  const visibleIds = new Set(entries.map(item => item.id));
  const permitted = new Set(options.map(option => option.value).filter(id => !id || visibleIds.has(id)));
  // Only retain selectable destinations and the ancestors needed to reach them.
  const needed = new Set();
  for (const id of permitted) {
    let item = byId.get(id);
    while (item && visibleIds.has(item.id) && !needed.has(item.id)) { needed.add(item.id); item = byId.get(item.parent_id); }
  }
  const byParent = new Map();
  for (const item of entries) if (needed.has(item.id)) {
    const parent = item.parent_id || '';
    if (!byParent.has(parent)) byParent.set(parent, []);
    byParent.get(parent).push(item);
  }
  for (const peers of byParent.values()) peers.sort((a, b) => compareNames(a, b) || String(a.name).localeCompare(String(b.name), 'en') || String(a.id).localeCompare(String(b.id), 'en'));
  const children = (parent, descending = false) => descending ? [...(byParent.get(parent) || [])].reverse() : byParent.get(parent) || [];
  return { entries, byId, permitted, children };
}

export function showLibraryMove(asset, assets, options, config = {}) {
  return showLibraryDestination(asset, assets, options, config);
}

// Forms keep their name/mode fields beside the same tree used by move/bind.
// IDs, never display paths, are returned to the existing command handlers.
export function showLibraryPicker(assets, options, config = {}) {
  return showLibraryDestination({ id: null, parent_id: config.value || '' }, assets, options, {
    allowCurrent: true, submitLabel: '确定', ...config,
  }).then(result => result ? { ...result.fields, [config.key || 'parent']: result.parent } : null);
}

export function showLibraryClass(current, assets) {
  const entries = assets.filter(item => ['folder', 'class'].includes(item.kind));
  const options = [{ value: '' }, ...entries.filter(item => item.kind === 'class' && !item.library_hidden && !item.lora_root).map(item => ({ value: item.id }))];
  return showLibraryDestination({ id: null, parent_id: current }, entries, options, {
    title: '绑定 Class', submitLabel: '绑定', rootLabel: '不绑定', invalidLabel: '请选择 Class',
  }).then(result => result ? { id: result.parent } : null);
}

function showLibraryDestination(asset, assets, options, config = {}) {
  const model = moveTree(asset, assets, options, config);
  return dialog(config.title || `移动“${asset.name}”`, (box, finish) => {
    let current = model.entries.some(item => item.id === asset.parent_id) ? asset.parent_id : '';
    let selected = current;
    let descending = false;
    try { descending = localStorage.getItem('xyz-plv4-destination-sort') === 'desc'; } catch { /* private mode */ }
    const inputs = new Map();
    if (config.fields?.length) {
      const fields = element('div', 'library-picker-fields');
      for (const field of config.fields) {
        const label = element('label', 'library-picker-field'); label.append(element('span', '', field.label));
        const input = element(field.options ? 'select' : 'input'); input.id = `library-field-${crypto.randomUUID()}`;
        if (field.options) for (const option of field.options) { const node = element('option', '', option.label); node.value = option.value; input.append(node); }
        else input.type = 'text';
        input.value = field.value ?? ''; input.name = field.key;
        if (field.required) input.required = true;
        input.oninput = () => updateSelection(); input.onchange = () => updateSelection();
        inputs.set(field.key, input); label.append(input); fields.append(label);
      }
      box.append(fields);
    }
    const publication = config.publicationRoot ? publicationEditor(config.publicationRoot, () => updateSelection()) : null;
    if (publication) { box.classList.add('library-save-block'); box.append(publication.container); }
    const expanded = new Set(['']);
    const parents = id => {
      const result = []; const seen = new Set();
      while (id && !seen.has(id)) { seen.add(id); const item = model.byId.get(id); if (!item) break; result.unshift(item); id = item.parent_id; }
      return result;
    };
    parents(current).forEach(item => expanded.add(item.id));
    const toolbar = element('div', 'library-move-toolbar');
    const up = button('↑', '上一级', () => navigate(model.byId.get(current)?.parent_id || ''), 'library-move-up');
    const crumbs = element('nav', 'library-move-breadcrumb'); crumbs.setAttribute('aria-label', '当前位置');
    const sort = button('', '', () => {
      descending = !descending;
      try { localStorage.setItem('xyz-plv4-destination-sort', descending ? 'desc' : 'asc'); } catch { /* private mode */ }
      renderTree(); updateSort();
    }, 'library-picker-sort');
    const updateSort = () => {
      sort.textContent = descending ? 'Z → A' : 'A → Z';
      sort.title = `同级名称：字母${descending ? '降序；切换为升序' : '升序；切换为降序'}`;
      sort.setAttribute('aria-label', sort.title);
    };
    updateSort(); toolbar.append(up, crumbs, sort);
    const browser = element('div', 'library-move-browser');
    const tree = element('div', 'library-move-tree'); tree.setAttribute('role', 'tree'); tree.setAttribute('aria-label', '目录树');
    browser.append(tree);
    const footer = element('div', 'library-move-destination');
    const actions = element('div', 'library-dialog-actions');
    const cancel = button('取消', '取消', () => finish(null));
    const submit = button(config.submitLabel || '移动到这里', config.submitLabel || '移动到这里', () => {
      if (!submit.disabled) finish({ parent: selected, fields: { ...Object.fromEntries([...inputs].map(([key, input]) => [key, input.value])), ...(publication ? { publication: publication.value() } : {}) } });
    }, 'primary');
    if (config.rootLabel && asset.parent_id) actions.append(button('解除绑定', '解除绑定', () => finish({ parent: '' }), 'library-dialog-unbind'));
    actions.append(cancel, submit);
    box.append(toolbar, browser, footer, actions);
    box.addEventListener('keydown', event => {
      if (event.key === 'Enter' && !event.isComposing && event.target.tagName === 'INPUT') {
        event.preventDefault(); event.stopPropagation(); submit.click();
      }
    });
    const displayPath = id => ['Library', ...parents(id).map(item => item.name)].join(' / ');
    const updateSelection = () => {
      const allowed = model.permitted.has(selected);
      submit.disabled = !allowed || !config.allowCurrent && selected === (asset.parent_id || '') ||
        (config.fields || []).some(field => field.required && !inputs.get(field.key).value.trim()) || !!publication && !publication.valid();
      footer.textContent = allowed ? `目标：${!selected && config.rootLabel ? config.rootLabel : displayPath(selected)}` : config.invalidLabel || '此位置不能接收该对象';
      if (config.rootLabel) submit.textContent = !selected && asset.parent_id ? '解除绑定' : config.submitLabel;
      for (const row of tree.querySelectorAll('[data-destination-id]')) row.setAttribute('aria-selected', String(row.dataset.destinationId === selected));
    };
    const renderTree = () => {
      const top = tree.scrollTop; tree.replaceChildren();
      const walk = (item, depth) => {
        const id = item?.id || '', children = model.children(id, descending);
        const row = element('div', 'library-move-tree-row'); row.dataset.destinationId = id;
        if (item) row.dataset.parentId = item.parent_id || '';
        row.style.paddingLeft = `${8 + depth * 16}px`; row.setAttribute('role', 'treeitem'); row.setAttribute('aria-level', String(depth + 1)); row.setAttribute('aria-selected', String(current === id));
        if (children.length) {
          row.setAttribute('aria-expanded', String(expanded.has(id)));
          row.append(button(expanded.has(id) ? '▾' : '▸', '展开 / 折叠', () => { expanded.has(id) ? expanded.delete(id) : expanded.add(id); renderTree(); focusTree(id); }, 'library-move-fold'));
        } else row.append(element('span', 'library-move-fold'));
        const label = button('', displayPath(id), () => navigate(id), 'library-move-tree-name');
        label.append(assetIcon(item?.kind || 'folder'), element('span', '', item?.name || 'Library')); row.append(label); tree.append(row);
        label.onkeydown = event => {
          if (!['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
          event.preventDefault(); event.stopPropagation();
          const labels = [...tree.querySelectorAll('.library-move-tree-name')], index = labels.indexOf(label);
          if (event.key === 'ArrowUp') labels[Math.max(0, index - 1)]?.focus();
          else if (event.key === 'ArrowDown') labels[Math.min(labels.length - 1, index + 1)]?.focus();
          else if (event.key === 'Home') labels[0]?.focus();
          else if (event.key === 'End') labels.at(-1)?.focus();
          else if (event.key === 'ArrowLeft' && expanded.has(id) && children.length) { expanded.delete(id); renderTree(); focusTree(id); }
          else if (event.key === 'ArrowLeft' && id) focusTree(model.byId.get(id)?.parent_id || '');
          else if (event.key === 'ArrowRight' && children.length) {
            if (expanded.has(id)) focusTree(children[0].id);
            else { expanded.add(id); renderTree(); focusTree(id); }
          }
        };
        if (expanded.has(id)) for (const child of children) walk(child, depth + 1);
      };
      walk(null, 0); tree.scrollTop = top;
      updateSelection();
    };
    const focusTree = id => [...tree.querySelectorAll('[data-destination-id]')].find(row => row.dataset.destinationId === id)?.querySelector('.library-move-tree-name')?.focus();
    const navigate = id => {
      const focused = tree.contains(document.activeElement);
      current = id; selected = id; parents(id).forEach(item => expanded.add(item.id)); expanded.add(id);
      renderTree(); crumbs.replaceChildren(button('Library', 'Library', () => navigate('')));
      for (const item of parents(id)) crumbs.append(element('span', '', '›'), button(item.name, displayPath(item.id), () => navigate(item.id)));
      up.disabled = !id;
      updateSelection();
      if (focused) focusTree(id);
    };
    navigate(current); return [...inputs.values()].find(input => input.tagName === 'INPUT') || cancel;
  }, true);
}

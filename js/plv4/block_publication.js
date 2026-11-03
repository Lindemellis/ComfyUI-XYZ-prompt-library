import { element, button } from './ui.js';

export const publishable = node => node.kind === 'group' && !node.opaque &&
  !['root', 'paren', 'schedule_entry', 'region_entry', 'avg_entry', 'moss'].includes(node.form) && node.meta?.presentation !== 'prompt';

export function publicationStates(root) {
  const states = new Map();
  const walk = (node, allowed) => {
    for (const child of node.children || []) {
      let next = allowed;
      if (publishable(child)) {
        const visibility = allowed && child.meta?.library_visibility === 'public' ? 'public' : 'private';
        states.set(child.id, { visibility, allowed }); next = visibility === 'public';
      }
      walk(child, next);
    }
  };
  if (root) walk(root, true);
  return states;
}

export function publicationEditor(root, changed) {
  const container = element('section', 'library-publication');
  container.append(element('h3', '', 'Subblocks · Public / Private'),
    element('p', 'library-publication-note', 'Public 出现在 Library 树中；Private 只保存在父 Block 内。Private 的所有后代也都是 Private。'));
  const tree = element('div', 'library-publication-tree'); tree.setAttribute('role', 'tree');
  const message = element('p', 'library-publication-error'); message.setAttribute('role', 'status');
  const entries = [], byId = new Map(), expanded = new Set();
  function collect(node, parent = null) {
    for (const child of node.children || []) {
      if (publishable(child)) {
        const item = { id: child.id, parent, name: child.meta?.name || '', visibility: child.meta?.library_visibility === 'public' ? 'public' : 'private' };
        entries.push(item); byId.set(item.id, item); collect(child, item.id);
      } else collect(child, parent);
    }
  }
  collect(root);
  const children = id => entries.filter(item => item.parent === id);
  const makePrivate = item => { item.visibility = 'private'; children(item.id).forEach(makePrivate); };
  function valid() {
    const names = new Set();
    for (const item of entries) {
      if (item.visibility !== 'public') continue;
      if (!item.name.trim()) { message.textContent = '请给 Public subblock 设置名称。'; return false; }
      if (/[\[\]\\\n\r]/.test(item.name) || item.name.trim().startsWith('@')) { message.textContent = 'Public 名称不能包含方括号、反斜线、换行或以 @ 开头。'; return false; }
      const key = JSON.stringify([item.parent, item.name.trim()]);
      if (names.has(key)) { message.textContent = '同一层 Public subblock 的名称不能重复。'; return false; }
      names.add(key);
    }
    message.textContent = ''; return true;
  }
  function render(notify = false) {
    tree.replaceChildren();
    const walk = (parent, depth) => {
      for (const item of children(parent)) {
        const row = element('div', 'library-publication-row'); row.dataset.publicationId = item.id;
        row.dataset.visibility = item.visibility; row.style.paddingLeft = `${depth * 16}px`; row.setAttribute('role', 'treeitem');
        const nested = children(item.id).length > 0;
        const fold = button(nested && item.visibility === 'public' ? expanded.has(item.id) ? '▾' : '▸' : '·', '展开 / 折叠子块', () => {
          expanded.has(item.id) ? expanded.delete(item.id) : expanded.add(item.id); render();
        }, 'library-publication-fold');
        fold.disabled = !nested || item.visibility !== 'public'; row.append(fold);
        const select = element('select'); select.setAttribute('aria-label', 'Subblock 可见性');
        for (const value of ['private', 'public']) { const option = element('option', '', value === 'public' ? 'Public' : 'Private'); option.value = value; select.append(option); }
        select.value = item.visibility;
        select.onchange = () => {
          item.visibility = select.value;
          if (item.visibility === 'private') makePrivate(item);
          else expanded.add(item.id);
          render(true);
          if (item.visibility === 'public' && !item.name.trim()) [...tree.querySelectorAll('[data-publication-id]')].find(n => n.dataset.publicationId === item.id)?.querySelector('input')?.focus();
        };
        row.append(select);
        if (item.visibility === 'public') {
          const input = element('input'); input.type = 'text'; input.value = item.name;
          input.placeholder = 'Public subblock 名称（必填）'; input.setAttribute('aria-label', 'Public subblock 名称');
          input.oninput = () => { item.name = input.value; valid(); changed(); };
          row.append(input);
        } else row.append(element('span', 'library-publication-name', item.name || '未命名 subblock'));
        tree.append(row);
        if (item.visibility === 'public' && expanded.has(item.id)) walk(item.id, depth + 1);
      }
    };
    walk(null, 0); valid(); if (notify) changed();
  }
  // Inherited private ancestry is authoritative even on an old Node copy.
  for (const item of entries) if (item.parent && byId.get(item.parent).visibility !== 'public') makePrivate(item);
  container.append(tree, message);
  if (!entries.length) container.append(element('p', 'library-publication-note', '此 Block 没有 subblock。'));
  render();
  return { container, valid, value: () => Object.fromEntries(entries.map(item => [item.id, {
    visibility: item.visibility, ...(item.name.trim() ? { name: item.name.trim() } : {}),
  }])) };
}

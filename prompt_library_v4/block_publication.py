"""Library publication metadata; independent of prompt/compiler semantics."""
from .model import CommandError


def publishable(node):
    return (node.get('kind') == 'group' and not node.get('opaque')
            and node.get('form') not in ('root', 'paren', 'schedule_entry', 'region_entry', 'avg_entry', 'moss')
            and node.get('meta', {}).get('presentation') != 'prompt')


def normalise_publication(snapshot, choices=None):
    choices = choices or {}
    known = set()

    def visit(node, allowed=True, root=False):
        if not root and publishable(node):
            known.add(node['id'])
            meta = node.setdefault('meta', {})
            choice = choices.get(node['id'], {})
            was_public = meta.get('library_visibility') == 'public'
            value = choice.get('visibility', meta.get('library_visibility', 'private'))
            if value not in ('public', 'private'):
                raise CommandError('invalid_visibility', '请选择 public 或 private')
            if not allowed:
                value = 'private'
            meta['library_visibility'] = value
            if 'name' in choice:
                name = choice['name']
                if not isinstance(name, str): raise CommandError('invalid_name', '名称必须是文本')
                if name.strip(): meta['name'] = name.strip()
                else: meta.pop('name', None)
            if value == 'public':
                name = meta.get('name')
                if not isinstance(name, str): name = ''
                name = name.strip()
                if not name:
                    raise CommandError('public_name_required', '公开 subblock 前请设置名称')
                if any(c in name for c in '[]\\\n\r') or name.startswith('@'):
                    raise CommandError('invalid_name', 'public subblock 名称无效')
                meta['name'] = name
            else:
                # Remove only headers generated for a formerly public address.
                if (was_public or choice.get('visibility') == 'private') and meta.get('full_path') and node.get('header') == meta['full_path']:
                    node.pop('header', None)
                    meta.pop('full_path', None)
                    opening = node.get('open', '')
                    if node.get('form') == 'brace' and '{' in opening:
                        node['open'] = opening[opening.index('{'):]
            allowed = allowed and value == 'public'
        for child in node.get('children', []):
            visit(child, allowed)

    visit(snapshot, root=True)
    if set(choices) - known:
        raise CommandError('unknown_node', '公开设置包含已移除的 subblock')
    return snapshot


def public_descendants(snapshot):
    """Yield published blocks only through an unbroken public ancestor chain."""
    for child in snapshot.get('children', []):
        if publishable(child):
            if child.get('meta', {}).get('library_visibility') != 'public':
                continue
            yield child
        yield from public_descendants(child)

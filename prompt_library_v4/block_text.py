"""Editable Blocks projection, including off items. Compilation still uses render()."""
from copy import deepcopy
from difflib import SequenceMatcher
from bisect import bisect_right

from ._v3 import from_text
from .model import CommandError, diagnostics, full_index, normalise_metadata, lf


def replace_full_text(state, text, parent_id):
    if not isinstance(text, str):
        raise CommandError('invalid_text', 'source must be a string')
    text = lf(text)
    before, old_ast = full_index(state.doc)
    owner = old_ast.get(parent_id)
    content = getattr(getattr(owner, 'spans', None), 'content', None)
    if content is None or not text.startswith(before[:content[0]]) or not text.endswith(before[content[1]:]):
        raise CommandError('invalid_boundary', 'native text edit must stay inside its parent')
    _, diags = diagnostics(text)
    if any(d['severity'] == 'error' for d in diags):
        raise CommandError('invalid_block_text', '正文语法尚未完成，请修正后再离开文本段')
    fresh = from_text(text, recover=False)
    _, new_ast = full_index(fresh)
    head = 0
    while head < min(len(before), len(text)) and before[head] == text[head]:
        head += 1
    old_end, new_end = len(before), len(text)
    while old_end > head and new_end > head and before[old_end - 1] == text[new_end - 1]:
        old_end -= 1; new_end -= 1
    changes = [('equal', 0, head, 0, head)]
    changes += [(kind, a + head, b + head, c + head, d + head)
                for kind, a, b, c, d in SequenceMatcher(None, before[head:old_end], text[head:new_end], autojunk=False).get_opcodes()]
    changes.append(('equal', old_end, len(before), new_end, len(text)))
    counter = state.doc.next_id

    def candidates(previous, children):
        # Sibling spans are ordered and disjoint. Visit only intersecting new
        # spans, rather than comparing every pair in a long native paragraph.
        starts = [new_ast[node.id].pos for node in children]
        ends = [new_ast[node.id].end for node in children]
        scores = {}
        for index, old in enumerate(previous):
            a, b = old_ast[old.id].pos, old_ast[old.id].end
            for kind, i, j, k, l in changes:
                if kind == 'equal':
                    lo, hi, column = max(a, i) + k - i, min(b, j) + k - i, 0
                elif kind == 'replace' and min(b, j) > max(a, i):
                    lo, hi, column = k, l, 1
                else:
                    continue
                at = bisect_right(ends, lo)
                while at < len(children) and starts[at] < hi:
                    size = min(hi, ends[at]) - max(lo, starts[at])
                    if size > 0:
                        scores.setdefault((index, at), [0, 0])[column] += size
                    at += 1
        return scores

    def merge(old, new, inherited=True):
        nonlocal counter
        # Match before changing fresh IDs: the AST index uses their original IDs.
        previous_children = old.children if old else []
        scores = candidates(previous_children, new.children)
        def unchanged(previous, child):
            a, b = old_ast[previous.id], new_ast[child.id]
            return before[a.pos:a.end] == text[b.pos:b.end]

        pairs = [(unchanged(previous_children[i], new.children[j]), same, changed, -i, -j, previous_children[i], new.children[j])
                 for (i, j), (same, changed) in scores.items()
                 if previous_children[i].kind == new.children[j].kind]
        matched, used, intact = {}, set(), set()
        for exact, same, changed, ni, nj, previous, child in sorted(pairs, key=lambda p: p[:5], reverse=True):
            if child.id not in matched and previous.id not in used:
                matched[child.id] = previous
                used.add(previous.id)
                if exact:
                    intact.add(previous.id)
        for j, child in enumerate(new.children):
            previous = matched.get(child.id)
            enabled = True
            if not previous and old:
                donors = [(tuple(score), previous_children[i]) for (i, at), score in scores.items()
                          if at == j and previous_children[i].id not in intact]
                donor = max(donors, key=lambda p: p[0], default=((0, 0), None))
                if donor[0] != (0, 0):
                    enabled = donor[1].enabled
            merge(previous, child, enabled)
        if old:
            new.id, new.enabled, new.meta = old.id, old.enabled, deepcopy(old.meta)
        else:
            new.id = f'i{counter}'; counter += 1
            new.enabled = inherited

    merge(state.doc.root, fresh.root)
    fresh.next_id = counter
    if state.scope == 'block' and not state.single_root(fresh):
        raise CommandError('single_root', 'a Library block must retain exactly one root block')
    state.doc = fresh
    normalise_metadata(state.doc)
    state.check()

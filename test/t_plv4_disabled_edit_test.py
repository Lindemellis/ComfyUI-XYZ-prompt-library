"""Blocks edit off text without feeding it to Source or compilation."""
from copy import deepcopy
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from prompt_library_v4.commands import apply_command
from prompt_library_v4.model import CommandError, EditorState, full_index, projection
from prompt_library_v4.compiler import compile_document


def fixture(source='{alpha,\nbeta,\n\ngamma}'):
    state = EditorState.create(source)
    owner = state.doc.root.children[0]
    owner.children[1].enabled = False
    return state, owner.id, owner.children[1].id


def edit(state, owner, text):
    return apply_command(state, dict(type='ReplaceText', text=text,
        include_disabled=True, parent_id=owner, revision=state.revision))


@pytest.mark.parametrize('text,expected', [
    ('{alpha,\nbeta edited,\n\ngamma}', [('alpha', True), ('beta edited', False), ('gamma', True)]),
    ('{alpha,\nnew, beta,\n\ngamma}', [('alpha', True), ('new', True), ('beta', False), ('gamma', True)]),
    ('{alpha,\nbefore, beta,\n\ngamma}', [('alpha', True), ('before', True), ('beta', False), ('gamma', True)]),
    ('{alpha,\nbeta, after,\n\ngamma}', [('alpha', True), ('beta', False), ('after', True), ('gamma', True)]),
    ('{alpha,\nbe, ta,\n\ngamma}', [('alpha', True), ('be', False), ('ta', False), ('gamma', True)]),
    ('{alpha,\n\ngamma}', [('alpha', True), ('gamma', True)]),
    ('{gamma}', [('gamma', True)]),
    ('{replacement, gamma}', [('replacement', True), ('gamma', True)]),
    ('{}', []),
])
def test_text_operations_preserve_switches_and_delete_selected_off_text(text, expected):
    state, owner, off = fixture()
    original = deepcopy(state.doc.to_json())
    after = edit(state, owner, text)
    rows = after.doc.find(owner).children
    assert [(row.raw, row.enabled) for row in rows] == expected
    assert full_index(after.doc)[0] == text
    assert state.doc.to_json() == original
    if any(row.raw == 'beta' for row in rows):
        assert after.doc.find(off).enabled is False
    compiled = compile_document(after, seed=7, region_mode='couple')
    assert 'beta' not in compiled['prompt']


def test_off_parent_and_all_off_run_remain_editable():
    state, owner, off = fixture()
    state.doc.find(owner).enabled = False
    after = edit(state, owner, '{alpha,\nbeta edited,\n\ngamma}')
    assert after.text == ''
    assert after.doc.find(owner).enabled is False
    assert after.doc.find(off).raw == 'beta edited'
    assert after.doc.find(off).enabled is False


def test_off_text_has_full_utf16_span_and_original_separator():
    state, owner, off = fixture('{😀,\n关闭,\n\n末尾}')
    tree = projection(state)['tree']
    row = tree['children'][0]['children'][1]
    assert row['span'] is None
    assert row['full_span'] == [5, 7]
    assert row['sep'] == ',\n\n'
    assert tree['source'] == '{😀,\n关闭,\n\n末尾}'


def test_duplicate_text_identity_uses_position():
    state, owner, off = fixture('{same, same, same}')
    ids = [row.id for row in state.doc.find(owner).children]
    after = edit(state, owner, '{same, changed, same}')
    assert [row.id for row in after.doc.find(owner).children] == ids
    assert [row.enabled for row in after.doc.find(owner).children] == [True, False, True]


def test_pending_workflow_draft_resolves_without_enabling_off_text():
    state, owner, off = fixture()
    snapshot = state.doc.to_json()
    snapshot['block_edit'] = dict(text='{alpha,\nbeta edited,\n\ngamma}', parent_id=owner)
    reopened = EditorState.create(text=state.text, doc=snapshot)
    assert reopened.doc.find(off).raw == 'beta edited'
    assert reopened.doc.find(off).enabled is False
    assert 'beta' not in reopened.text
    snapshot['block_edit']['text'] = '{alpha, [broken}'
    with pytest.raises(CommandError, match='语法'):
        EditorState.create(text=state.text, doc=snapshot)


def test_edit_cannot_change_outside_its_parent():
    state, owner, _ = fixture('{alpha, beta, gamma}, outside')
    with pytest.raises(CommandError, match='inside its parent'):
        edit(state, owner, '{alpha, beta, gamma}, changed')


def test_disabled_prompt_wrapper_keeps_settings_metadata_and_children():
    state, owner, off = fixture('{alpha, {beta}.set{weight: 1.2, schedule: {0.2, 0.8}}, gamma}')
    row = state.doc.find(off)
    row.meta.update(presentation='prompt', source={'kind': 'tag', 'id': 'example', 'version': 3})
    child_id = row.children[0].id
    source = full_index(state.doc)[0]
    after = edit(state, owner, source.replace('beta', 'edited beta'))
    assert after.doc.find(off).meta == row.meta
    assert after.doc.find(off).enabled is False
    assert after.doc.find(child_id).raw == 'edited beta'
    projected = projection(after)['tree']['children'][0]['children'][1]
    assert projected['settings']['weight'] == 1.2
    assert projected['settings']['schedule'] == [0.2, 0.8]
    assert 'beta' not in after.text


def test_library_reference_after_disabled_text_uses_full_offsets():
    state, owner, _ = fixture('{alpha, beta, [Example]}')
    source = full_index(state.doc)[0]
    start = source.index('[Example]')
    snapshot = EditorState.create('expanded').doc.root.children[0].to_json()
    after = apply_command(state, dict(type='ExpandLibraryReference', revision=state.revision,
        include_disabled=True, parent_id=owner, span=[start, start + len('[Example]')],
        path='Example', snapshot=snapshot, source={'kind': 'tag', 'id': 'example', 'version': 1}))
    assert 'expanded' in after.text
    assert 'beta' not in after.text
    assert after.doc.find(owner).children[-1].meta['source']['id'] == 'example'


@pytest.mark.parametrize('source', [
    '[@schedule]: {0-0.4: {alpha, beta, gamma}, 0.4-1: {late}}',
    '[@region]: {base: {alpha, beta, gamma} [imask: 0]: {other}}',
    '[@avg]: {1: {alpha, beta, gamma}, 2: {other}}',
])
def test_nested_container_heads_and_switches_survive(source):
    state = EditorState.create(source)
    owner = next(row for row in state.doc.root.walk() if len(row.children) == 3)
    off = owner.children[1]; off.enabled = False
    before = full_index(state.doc)[0]
    after = edit(state, owner.id, before.replace('beta', 'beta edited'))
    assert after.doc.find(off.id).raw == 'beta edited'
    assert after.doc.find(off.id).enabled is False
    assert full_index(after.doc)[0] == before.replace('beta', 'beta edited')

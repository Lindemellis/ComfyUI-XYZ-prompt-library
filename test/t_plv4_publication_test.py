"""Public Library views never make private descendants independent assets."""
import pytest

from prompt_library_v4.assets import AssetLibrary
from prompt_library_v4.model import EditorState, CommandError, refresh_document
from prompt_library_v4._v3 import DocNode
from prompt_library_v4.commands import apply_command
from prompt_library_v4.compiler import compile_document


@pytest.fixture
def library(tmp_path):
    value = AssetLibrary(tmp_path / 'library.db')
    try:
        yield value
    finally:
        value.close()


def snapshot():
    return EditorState.create(text='{ { alpha, { beta } }, { gamma } }').doc.root.children[0].to_json()


def save(lib, node, **kwargs):
    return lib.mutate({'action': 'save_block', 'name': 'Saved', 'snapshot': node, **kwargs})['asset']


def test_private_is_default_and_never_gets_an_automatic_name(library):
    original = snapshot()
    saved = save(library, original)
    children = saved['data']['snapshot']['children']
    assert [a['id'] for a in library.read('tree')['assets']] == [saved['id']]
    for child in [children[0], children[0]['children'][1], children[1]]:
        assert child['meta']['library_visibility'] == 'private'
        assert 'name' not in child['meta'] and not child.get('header')
    assert original == snapshot()  # The caller's document is not mutated.


def test_public_tree_views_require_names_and_a_public_ancestor_chain(library):
    node = snapshot()
    parent, other = node['children']
    nested = parent['children'][1]
    saved = save(library, node, publication={
        parent['id']: {'visibility': 'public', 'name': 'Parent'},
        nested['id']: {'visibility': 'public', 'name': 'Nested'},
        other['id']: {'visibility': 'private'},
    })
    tree = library.read('tree')['assets']
    assert [(a['name'], a.get('library_visibility')) for a in tree] == [
        ('Saved', None), ('Parent', 'public'), ('Nested', 'public')]
    assert tree[2]['parent_id'] == tree[1]['id']
    assert all(a.get('owner_id') == saved['id'] for a in tree[1:])
    # None of the descendants are independent records/candidates.
    assert library.read('get', id=tree[1]['id'])['data']['snapshot']['id'] == parent['id']


def test_private_parent_forces_all_descendants_private(library):
    node = snapshot(); child = node['children'][0]; nested = child['children'][1]
    saved = save(library, node, publication={
        child['id']: {'visibility': 'private'}, nested['id']: {'visibility': 'public', 'name': 'Nested'},
    })
    assert saved['data']['snapshot']['children'][0]['children'][1]['meta']['library_visibility'] == 'private'
    assert len(library.read('tree')['assets']) == 1


@pytest.mark.parametrize('choice,code', [
    ({'visibility': 'public'}, 'public_name_required'),
    ({'visibility': 'public', 'name': 'bad[name]'}, 'invalid_name'),
    ({'visibility': 'other'}, 'invalid_visibility'),
])
def test_invalid_publication_is_atomic(library, choice, code):
    node = snapshot()
    with pytest.raises(CommandError) as error:
        save(library, node, publication={node['children'][0]['id']: choice})
    assert error.value.code == code
    assert library.read('tree')['assets'] == []


def test_duplicate_public_names_fail_but_unnamed_private_peers_are_valid(library):
    node = snapshot()
    with pytest.raises(CommandError) as error:
        save(library, node, publication={n['id']: {'visibility': 'public', 'name': 'Same'} for n in node['children']})
    assert error.value.code == 'duplicate_name'
    assert library.read('tree')['assets'] == []


def test_library_header_switch_cascades_and_rejects_private_ancestor(library):
    saved = save(library, snapshot())
    state = EditorState.create(doc={'version': 2, 'root': {'id': 'root', 'kind': 'group', 'form': 'root',
        'opaque': False, 'children': [saved['data']['snapshot']]}}, scope='block')
    parent = state.doc.root.children[0].children[0]
    nested = parent.children[1]
    def edit(current, node_id, **patch):
        return apply_command(current, {'type': 'SetMetadata', 'revision': current.revision, 'id': node_id, 'patch': patch})
    with pytest.raises(CommandError) as error:
        edit(state, nested.id, library_visibility='public', name='Nested')
    assert error.value.code == 'private_ancestor'
    public = edit(state, parent.id, library_visibility='public', name='Parent')
    public = edit(public, nested.id, library_visibility='public', name='Nested')
    private = edit(public, parent.id, library_visibility='private')
    assert private.doc.find(nested.id).meta['library_visibility'] == 'private'
    # Publication does not change the compiled prompt, including disabled state.
    assert compile_document(state, seed=1, region_mode='couple')['prompt'] == compile_document(private, seed=1, region_mode='couple')['prompt']


def test_node_view_cannot_edit_library_publication():
    state = EditorState.create(text='{ { alpha } }')
    with pytest.raises(CommandError) as error:
        apply_command(state, {'type': 'SetMetadata', 'revision': state.revision,
            'id': state.doc.root.children[0].children[0].id, 'patch': {'library_visibility': 'public', 'name': 'Child'}})
    assert error.value.code == 'library_only'


def test_expanding_private_blocks_does_not_generate_names_or_paths(library):
    saved = save(library, snapshot())
    expanded = library.read('expand', id=saved['id'])
    node = expanded.get('snapshot', expanded)
    for child in node['children']:
        assert not child.get('header') and 'name' not in child['meta']


def test_save_complete_prompt_applies_tree_choices_in_one_command(library):
    state = EditorState.create(text='ambient, { { alpha } }, parked')
    selected = state.doc.root.children[1]
    result = library.mutate({'action': 'save_instance', 'owner': 'publication-test', 'state': state.to_json(), 'command': {
        'type': 'SaveLibrary', 'revision': state.revision, 'whole_block': True,
        'id': state.doc.root.id, 'name': 'Complete',
        'publication': {selected.id: {'visibility': 'public', 'name': 'Visible'}},
    }})
    assert result['state']['revision'] == state.revision + 1
    assert [a['name'] for a in library.read('tree')['assets']] == ['Complete', 'Visible']
    assert len(result['asset']['data']['snapshot']['children']) == 3
    node_state = EditorState.from_json(result['state'])
    assert compile_document(state, seed=1, region_mode='couple')['prompt'] == compile_document(node_state, seed=1, region_mode='couple')['prompt']


def test_new_private_subblock_does_not_require_a_name(library):
    saved = save(library, snapshot())
    result = library.mutate({'action': 'create_block', 'parent_id': saved['id'], 'version': saved['version'], 'name': ''})
    child = result['asset']['data']['snapshot']['children'][-1]
    assert not child['meta'].get('name') and child['meta']['library_visibility'] == 'private'


def test_moving_public_subtree_under_private_permanently_makes_it_private(library):
    node = snapshot(); first, other = node['children']; nested = first['children'][1]
    saved = save(library, node, publication={first['id']: {'visibility': 'public', 'name': 'First'}, nested['id']: {'visibility': 'public', 'name': 'Nested'}})
    state = EditorState.create(text='{ }', scope='block')
    state.doc.root.children = [DocNode.from_json(saved['data']['snapshot'])]
    state.doc = refresh_document(state.doc)
    moved = apply_command(state, {'type': 'MoveBlock', 'revision': state.revision, 'id': first['id'], 'parent_id': other['id'], 'edge': 'end'})
    assert moved.doc.find(first['id']).meta['library_visibility'] == 'private'
    assert moved.doc.find(nested['id']).meta['library_visibility'] == 'private'
    restored = apply_command(moved, {'type': 'MoveBlock', 'revision': moved.revision, 'id': first['id'], 'parent_id': saved['data']['snapshot']['id'], 'edge': 'end'})
    assert restored.doc.find(first['id']).meta['library_visibility'] == 'private'

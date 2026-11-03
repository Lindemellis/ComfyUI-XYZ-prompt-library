"""Disposable SQLite coverage for detail browsing, ordering and count budgets."""
import asyncio
from unittest.mock import patch

import pytest
from aiohttp.test_utils import TestClient, TestServer
from aiohttp import web

from gallery import db, repo, routes


@pytest.fixture
def library(tmp_path):
    path = tmp_path / "gallery.sqlite"
    conn = db.connect_write(path)
    db.migrate(conn)
    conn.executemany(
        "INSERT INTO folder(id,path,kind,display_name,removable,parent_id) VALUES(?,?,?,?,?,?)",
        [(1, "/fixture", "output", "Fixture", 0, None),
         (2, "/fixture/sub", "output", "Sub", 0, 1),
         (3, "/other", "custom", "Other", 1, None)],
    )
    for i in range(1, 142):
        name = f"sample_{i // 3:04}.{'mp4' if i % 3 == 0 else 'png'}"
        conn.execute(
            "INSERT INTO image(id,path,folder_id,relative_path,filename,filename_lc,ext,"
            "created_at,file_size,media_kind,favorite,tags_csv,positive_prompt,model,mtime_ns) "
            "VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (i, f"/fixture/{i}/{name}", 3 if i % 7 == 0 else 1,
             f"sub/{name}" if i % 4 == 0 else name, name, name.lower(), name.rsplit('.', 1)[1],
             None if i % 13 == 0 else i // 4, None if i % 11 == 0 else i // 5,
             "video" if i % 3 == 0 else "image", int(i % 2 == 0),
             'cat,dog' if i % 2 == 0 else 'cat', 'a red cat' if i % 5 else '',
             'test-model' if i % 5 else None, i * 1000),
        )
        repo.UpsertVocabAndLinksOp(
            image_id=i, prompt_tokens=['a red cat'] if i % 5 else [],
            word_tokens=['red', 'cat'] if i % 5 else [],
            tag_names=['cat', 'dog'] if i % 2 == 0 else ['cat'],
        ).apply(conn)
    conn.commit()
    conn.close()
    return path


def ids(page):
    return [item["id"] for item in page["items"]]


@pytest.mark.parametrize("key", ["time", "name", "size", "folder"])
@pytest.mark.parametrize("direction", ["asc", "desc"])
def test_bidirectional_windows_and_neighbors_match_grid_order(library, key, direction):
    sort = repo.SortSpec(key=key, dir=direction)
    expected = [r.id for r in repo.list_images(db_path=library, sort=sort).items]
    # Grid paging also traverses NULL / zero / duplicate sort values exactly once.
    grid, cursor = [], None
    while True:
        page = repo.list_images(db_path=library, sort=sort, cursor=cursor, limit=9, include_total=False)
        grid.extend(r.id for r in page.items)
        cursor = page.next_cursor
        if not cursor:
            break
    assert grid == expected
    anchor = expected[69]
    window = repo.browse_images(db_path=library, sort=sort, anchor_id=anchor, limit=12)
    assert len(window["items"]) == 12 and window["anchor_in_results"] is True
    ordered = ids(window)
    left, right = window["before_cursor"], window["after_cursor"]
    while left:
        page = repo.browse_images(db_path=library, sort=sort, cursor=left, direction="before", limit=11)
        ordered = ids(page) + ordered
        left = page["before_cursor"]
    while right:
        page = repo.browse_images(db_path=library, sort=sort, cursor=right, direction="after", limit=11)
        ordered.extend(ids(page))
        right = page["after_cursor"]
    assert ordered == expected
    # Especially protect NULL-vs-zero and equal-key ties at both boundaries.
    for i, image_id in enumerate(expected):
        nb = repo.neighbors(image_id, db_path=library, sort=sort)
        assert nb.prev_id == (expected[i - 1] if i else None)
        assert nb.next_id == (expected[i + 1] if i + 1 < len(expected) else None)


@pytest.mark.parametrize("filter", [
    repo.FilterSpec(media_kind="video"), repo.FilterSpec(favorite="yes"),
    repo.FilterSpec(name="sample_000"), repo.FilterSpec(model="test-model"),
    repo.FilterSpec(folder_id=1, recursive=True), repo.FilterSpec(metadata_presence="no"),
    repo.FilterSpec(date_after=10, date_before=20),
    repo.FilterSpec(tags_and=("cat", "dog")),
    repo.FilterSpec(prompts_and=("a red cat",)),
    repo.FilterSpec(prompt_match_mode="word", words_and=("red", "cat")),
    repo.FilterSpec(prompt_match_mode="string", prompt_substrings=("red cat",)),
    repo.FilterSpec(media_kind="image", favorite="yes", folder_id=1),
])
def test_same_filters_and_missing_anchor_fallback(library, filter):
    expected = [r.id for r in repo.list_images(db_path=library, filter=filter).items]
    assert expected  # These cases exercise real matches, including FTS vocab links.
    page = repo.browse_images(db_path=library, filter=filter, anchor_id=999999, limit=80)
    assert page["anchor_in_results"] is False
    assert ids(page) == expected[:80]
    assert page["before_cursor"] is None
    if expected:
        window = repo.browse_images(db_path=library, filter=filter, anchor_id=expected[-1], limit=80)
        assert window["anchor_in_results"] is True and window["after_cursor"] is None
        assert ids(window) == expected[-80:]


def test_bounded_lightweight_windows_do_not_count_or_select_prompts(library):
    statements = []
    connect = db.connect_read

    def traced(path):
        conn = connect(path)
        conn.set_trace_callback(statements.append)
        return conn

    with patch.object(db, "connect_read", traced):
        page = repo.browse_images(db_path=library, anchor_id=70, limit=10000)
        assert len(page["items"]) == 80
        assert not any("positive_prompt" in sql for sql in statements)
        repo.list_images(db_path=library, limit=10, include_total=False)
    assert not any("COUNT(" in sql.upper() for sql in statements)
    assert "metadata" not in page["items"][0] and "positive_prompt" not in page["items"][0]


def test_deleted_cursor_boundary_and_evicted_pages_are_revisitable(library):
    sort = repo.SortSpec(key="name", dir="asc")
    first = repo.browse_images(db_path=library, sort=sort, limit=10)
    cursor, deleted = first["after_cursor"], ids(first)[-1]
    conn = db.connect_write(library)
    conn.execute("DELETE FROM image WHERE id=?", (deleted,))
    conn.commit()
    conn.close()
    second = repo.browse_images(db_path=library, sort=sort, cursor=cursor, limit=10)
    back = repo.browse_images(db_path=library, sort=sort, cursor=second["items"][0]["cursor"], direction="before", limit=10)
    assert ids(back) == ids(first)[:-1]
    assert not set(ids(first)) & set(ids(second))


def test_http_payload_validation_and_main_count_opt_out(library):
    async def run():
        app = web.Application()
        app.router.add_get('/browse', routes._browse_images)
        app.router.add_get('/images', routes._list_images)
        async with TestClient(TestServer(app)) as client:
            response = await client.get('/browse?anchor_id=70')
            assert response.status == 200 and len((await response.json())['items']) == 40
            response = await client.get('/browse?anchor_id=70&limit=12&media_kind=video&sort=name&dir=asc')
            assert response.status == 200
            page = await response.json()
            assert page['anchor_in_results'] is False
            assert len(page['items']) == 12
            assert all(item['media_kind'] == 'video' for item in page['items'])
            assert page['items'][0]['thumb_url'].endswith(f"?v={page['items'][0]['id'] * 1000}")
            assert 'metadata' not in page['items'][0] and 'mtime_ns' not in page['items'][0]
            for query in ['cursor=bad', 'anchor_id=-1', 'anchor_id=cat', 'direction=wrong', 'anchor_id=1&cursor=x']:
                response = await client.get('/browse?' + query)
                assert response.status == 400, query
            with patch.object(repo, 'list_images', wraps=repo.list_images) as listing:
                response = await client.get('/images?count=false&limit=2')
                assert response.status == 200
                assert listing.call_args.kwargs['include_total'] is False
    with patch.object(routes, 'DB_PATH', library):
        asyncio.run(run())

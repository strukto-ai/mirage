import errno
import re
from collections.abc import AsyncIterator

import pytest
from aioresponses import aioresponses
from yarl import URL

import mirage.core.msgraph.drive as drive_ops
from mirage.accessor.onedrive import OneDriveAccessor, OneDriveConfig
from mirage.context import session_context as caller
from mirage.core.msgraph.client import GraphError
from mirage.core.msgraph.drive import (
    DriveLoc,
    _move_body,
    _parent_reference,
    as_number,
    copy_tree,
    iter_tree,
    rename_replace,
    write_item,
)
from mirage.core.onedrive.client import drive_loc
from mirage.core.onedrive.fs.read import read as onedrive_read
from mirage.core.onedrive.fs.stream import read_stream as onedrive_stream
from mirage.io.types import ByteSource
from mirage.observe.context import RecordingScope
from mirage.types import PathSpec

_CONFLICT = {"error": {"code": "nameAlreadyExists", "message": "x"}}
_STAGED = re.compile(
    r"^https://graph\.example/drives/d1/root:/b\.txt\.mirage-[0-9a-f]{32}:$"
)


def _url(path: str, action: str = "") -> str:
    return f"https://graph.example/drives/d1/root:/{path}:{action}"


def _ref(folder: str) -> str:
    return f"/drives/d1/root:/{folder}"


def _loc(drive: str, path: str) -> DriveLoc:
    return DriveLoc(
        drive=drive, path=path, virt=f"/{path}", url=_url, ref=_ref
    )


async def _list_one_file(accessor: OneDriveAccessor, url: str) -> list[dict]:
    return [{"name": "a.txt", "size": 3, "file": {}}]


def test_child_extends_path_and_virt():
    child = _loc("d1", "a/b").child("c.txt")
    assert child.path == "a/b/c.txt"
    assert child.virt == "/a/b/c.txt"
    assert child.drive == "d1"


def test_parent_of_top_level_item_is_empty():
    assert _loc("d1", "a.txt").parent() == ""
    assert _loc("d1", "a/b.txt").parent() == "a"


def test_parent_reference_same_drive_has_no_drive_id():
    ref = _parent_reference(_loc("d1", "a.txt"), _loc("d1", "sub/b.txt"))
    assert ref == {"path": _ref("sub")}


def test_parent_reference_cross_drive_adds_drive_id():
    ref = _parent_reference(_loc("d1", "a.txt"), _loc("d2", "sub/b.txt"))
    assert ref["driveId"] == "d2"


def test_move_body_same_parent_is_rename_only():
    body = _move_body(_loc("d1", "a.txt"), _loc("d1", "b.txt"))
    assert body == {"name": "b.txt"}


def test_move_body_new_parent_includes_reference():
    body = _move_body(_loc("d1", "a.txt"), _loc("d1", "sub/b.txt"))
    assert body["parentReference"] == {"path": _ref("sub")}


@pytest.mark.asyncio
async def test_iter_tree_emits_virtual_not_backend_path(
    exact_cloud_paths, monkeypatch
):
    monkeypatch.setattr(drive_ops, "graph_list", _list_one_file)
    loc = DriveLoc(
        drive="d1", path="team/reports", virt="reports", url=_url, ref=_ref
    )
    entries = [entry async for entry in iter_tree(_accessor(), loc)]
    assert entries == [
        ("reports/a.txt", {"name": "a.txt", "size": 3, "file": {}}, False)
    ]


# The six request-sequence cases below are the twins of
# `core/src/core/msgraph/drive.test.ts`. The shared drive layer implements
# copy-with-monitor-polling and replace-on-409 for two VFS in two
# languages, and nothing cross-language pinned its request sequences (issue
# #1089 item 16b). They mock at the HTTP layer so each case pins a request
# sequence, not an internal call.


def _accessor() -> OneDriveAccessor:
    return OneDriveAccessor(OneDriveConfig(access_token="tok"))


@pytest.mark.asyncio
async def test_copy_polls_the_monitor_the_202_pointed_at():
    monitor = "https://monitor.example/op/1"
    with aioresponses() as m:
        m.post(
            _url("a.txt", "/copy"), status=202, headers={"Location": monitor}
        )
        m.get(monitor, payload={"status": "completed"})
        await copy_tree(_accessor(), _loc("d1", "a.txt"), _loc("d1", "b.txt"))
        # Without this the case passes when copy returns straight after the
        # 202 and never confirms the operation finished.
        assert ("GET", URL(monitor)) in m.requests


@pytest.mark.asyncio
async def test_copy_raises_the_provider_code_when_the_monitor_fails(
    exact_cloud_paths,
):
    monitor = "https://monitor.example/op/2"
    with aioresponses() as m:
        m.post(
            _url("a.txt", "/copy"), status=202, headers={"Location": monitor}
        )
        m.get(
            monitor,
            payload={
                "status": "failed",
                "error": {"code": "generalException", "message": "boom"},
            },
        )
        with pytest.raises(GraphError) as exc:
            await copy_tree(
                _accessor(), _loc("d1", "a.txt"), _loc("d1", "b.txt")
            )
    assert exc.value.code == "generalException"
    assert exc.value.status == 500


@pytest.mark.asyncio
async def test_copy_sets_a_conflicting_file_aside_then_deletes_it(
    exact_cloud_paths,
):
    monitor = "https://monitor.example/op/3"
    retry = "https://monitor.example/op/3-retry"
    with aioresponses() as m:
        m.post(
            _url("a.txt", "/copy"), status=202, headers={"Location": monitor}
        )
        m.get(monitor, payload={"status": "failed", **_CONFLICT})
        m.get(
            _url("a.txt"),
            payload={"id": "1", "name": "a.txt", "size": 1, "file": {}},
        )
        m.get(
            _url("b.txt"),
            payload={"id": "2", "name": "b.txt", "size": 1, "file": {}},
        )
        m.patch(_url("b.txt"), payload={"id": "2", "file": {}})
        m.post(_url("a.txt", "/copy"), status=202, headers={"Location": retry})
        m.get(retry, payload={"status": "completed"})
        m.get(_url("b.txt"), payload={"id": "3", "eTag": "e3", "file": {}})
        m.delete(_STAGED, status=204)
        await copy_tree(_accessor(), _loc("d1", "a.txt"), _loc("d1", "b.txt"))
        (aside,) = m.requests[("PATCH", URL(_url("b.txt")))]
        assert _STAGED.match(_url(aside.kwargs["json"]["name"]))
        copies = m.requests[("POST", URL(_url("a.txt", "/copy")))]
        assert [c.kwargs["json"]["name"] for c in copies] == ["b.txt"] * 2
        assert ("GET", URL(retry)) in m.requests
        deleted = [url for method, url in m.requests if method == "DELETE"]
        assert len(deleted) == 1 and _STAGED.match(str(deleted[0]))


@pytest.mark.asyncio
async def test_copy_whose_landing_went_through_is_found_by_its_hash(
    exact_cloud_paths,
):
    # The copy onto the freed name lands, but reading its monitor fails: a
    # file at the name with the source's hash is that copy, so the file set
    # aside is deleted and nothing is put back.
    monitor = "https://monitor.example/op/4"
    retry = "https://monitor.example/op/4-retry"
    hashes = {"quickXorHash": "q1"}
    with aioresponses() as m:
        m.post(
            _url("a.txt", "/copy"), status=202, headers={"Location": monitor}
        )
        m.get(monitor, payload={"status": "failed", **_CONFLICT})
        m.get(_url("a.txt"), payload={"id": "1", "file": {"hashes": hashes}})
        m.get(_url("b.txt"), payload={"id": "2", "file": {}})
        m.patch(_url("b.txt"), payload={"id": "2", "file": {}})
        m.post(_url("a.txt", "/copy"), status=202, headers={"Location": retry})
        m.get(retry, status=502, payload={"error": {"code": "badGateway"}})
        m.get(_url("b.txt"), payload={"id": "3", "file": {"hashes": hashes}})
        m.delete(_STAGED, status=204)
        await copy_tree(_accessor(), _loc("d1", "a.txt"), _loc("d1", "b.txt"))
        deleted = [url for method, url in m.requests if method == "DELETE"]
        assert len(deleted) == 1 and _STAGED.match(str(deleted[0]))
        (aside,) = m.requests[("PATCH", URL(_url("b.txt")))]
        assert _STAGED.match(_url(aside.kwargs["json"]["name"]))


@pytest.mark.asyncio
@pytest.mark.parametrize("transport", ["monitor", "http"])
async def test_copy_normalizes_a_failed_replacement_retry(
    exact_cloud_paths, transport
):
    # The copy onto the freed name is the retry: refused, the file set
    # aside takes its name back and nothing is deleted.
    retry = "https://monitor.example/op/retry-failed"
    with aioresponses() as m:
        m.post(_url("a.txt", "/copy"), status=409, payload=_CONFLICT)
        m.get(_url("a.txt"), payload={"id": "1", "file": {}})
        m.get(_url("b.txt"), payload={"id": "2", "file": {}})
        m.patch(_url("b.txt"), payload={"id": "2", "file": {}})
        m.patch(_STAGED, payload={"id": "2", "name": "b.txt", "file": {}})
        if transport == "monitor":
            m.post(
                _url("a.txt", "/copy"), status=202, headers={"Location": retry}
            )
            m.get(retry, payload={"status": "failed", **_CONFLICT})
        else:
            m.post(_url("a.txt", "/copy"), status=409, payload=_CONFLICT)
        with pytest.raises(GraphError) as exc:
            await copy_tree(
                _accessor(), _loc("d1", "a.txt"), _loc("d1", "b.txt")
            )
        assert exc.value.status == 500
        assert exc.value.code == "nameAlreadyExists"
        assert str(exc.value).endswith(": x")
        assert not [k for k in m.requests if k[0] == "DELETE"]
        assert len(m.requests[("POST", URL(_url("a.txt", "/copy")))]) == 2
        restored = [
            call.kwargs["json"]
            for (method, url), calls in m.requests.items()
            if method == "PATCH" and _STAGED.match(str(url))
            for call in calls
        ]
        assert restored == [{"name": "b.txt"}]
        if transport == "monitor":
            assert ("GET", URL(retry)) in m.requests


@pytest.mark.asyncio
async def test_copy_merges_two_folders_per_child_and_deletes_nothing(
    exact_cloud_paths,
):
    monitor = "https://monitor.example/op/4"
    child_monitor = "https://monitor.example/op/4-child"
    with aioresponses() as m:
        m.post(_url("src", "/copy"), status=202, headers={"Location": monitor})
        m.get(monitor, payload={"status": "failed", **_CONFLICT})
        m.get(_url("src"), payload={"id": "1", "name": "src", "folder": {}})
        m.get(_url("dst"), payload={"id": "2", "name": "dst", "folder": {}})
        m.get(
            _url("src", "/children"),
            payload={
                "value": [{"id": "3", "name": "f.txt", "size": 1, "file": {}}]
            },
        )
        m.post(
            _url("src/f.txt", "/copy"),
            status=202,
            headers={"Location": child_monitor},
        )
        m.get(child_monitor, payload={"status": "completed"})
        await copy_tree(_accessor(), _loc("d1", "src"), _loc("d1", "dst"))
        assert ("POST", URL(_url("src/f.txt", "/copy"))) in m.requests
        assert ("GET", URL(child_monitor)) in m.requests
        assert not [k for k in m.requests if k[0] == "DELETE"]


@pytest.mark.asyncio
async def test_copy_refuses_a_file_onto_folder_conflict_as_409(
    exact_cloud_paths,
):
    """The mixed file/folder refusal is a conflict, not a server error.

    TypeScript re-raised the conflict as `copy_once` had produced it, so
    the same refusal carried 500 when it came from a failed monitor and
    409 when it came from a thrown one; python states 409 outright and is
    the side the TypeScript twin was corrected to.
    """
    monitor = "https://monitor.example/op/5"
    with aioresponses() as m:
        m.post(
            _url("a.txt", "/copy"), status=202, headers={"Location": monitor}
        )
        m.get(monitor, payload={"status": "failed", **_CONFLICT})
        m.get(
            _url("a.txt"),
            payload={"id": "1", "name": "a.txt", "size": 1, "file": {}},
        )
        m.get(_url("dst"), payload={"id": "2", "name": "dst", "folder": {}})
        with pytest.raises(GraphError) as exc:
            await copy_tree(
                _accessor(), _loc("d1", "a.txt"), _loc("d1", "dst")
            )
        assert not [k for k in m.requests if k[0] == "DELETE"]
    assert exc.value.status == 409
    assert exc.value.code == "nameAlreadyExists"


@pytest.mark.asyncio
async def test_rename_keeps_the_conflict_for_a_non_empty_folder(
    exact_cloud_paths,
):
    with aioresponses() as m:
        m.patch(_url("src"), status=409, payload=_CONFLICT)
        m.get(_url("dst"), payload={"id": "2", "name": "dst", "folder": {}})
        m.get(
            _url("dst", "/children"),
            payload={
                "value": [{"id": "3", "name": "kid", "size": 0, "file": {}}]
            },
        )
        with pytest.raises(GraphError):
            await rename_replace(
                _accessor(), _loc("d1", "src"), _loc("d1", "dst")
            )
        assert not [k for k in m.requests if k[0] == "DELETE"]
        assert len(m.requests[("PATCH", URL(_url("src")))]) == 1


_OD_BASE = "https://graph.microsoft.com/v1.0/me/drive"
_OD_SPEC = PathSpec(
    virtual="/m/m/k.txt", directory="/m/m/", vfs_path="m/k.txt"
)


@pytest.mark.asyncio
async def test_read_item_records_the_virtual_path_on_a_pinned_read(
    exact_cloud_paths,
):
    # A pinned read must record the full virtual path, or the pin a
    # snapshot restores is never found again. Reached through the onedrive
    # reader; the pinned branch is the one the onedrive read test skips.
    revisions = caller.bind_caller(
        caller.current_caller().changed({"revisions": {"/m/m/k.txt": "3.0"}})
    )
    scope = RecordingScope()
    try:
        with aioresponses() as m:
            m.get(
                _OD_BASE + "/root:/m/k.txt:/versions/3.0/content", body=b"old"
            )
            data = await onedrive_read(_accessor(), _OD_SPEC)
    finally:
        scope.close()
        caller.reset_caller(revisions)
    assert data == b"old"
    assert [r.path for r in scope.records] == ["/m/m/k.txt"]


@pytest.mark.asyncio
async def test_stream_item_records_the_virtual_path_on_a_pinned_read(
    exact_cloud_paths,
):
    # The stream twin of the above, through the onedrive streamer.
    revisions = caller.bind_caller(
        caller.current_caller().changed({"revisions": {"/m/m/k.txt": "3.0"}})
    )
    scope = RecordingScope()
    try:
        with aioresponses() as m:
            m.get(
                _OD_BASE + "/root:/m/k.txt:/versions/3.0/content", body=b"old"
            )
            chunks = [c async for c in onedrive_stream(_accessor(), _OD_SPEC)]
    finally:
        scope.close()
        caller.reset_caller(revisions)
    assert b"".join(chunks) == b"old"
    assert [r.path for r in scope.records] == ["/m/m/k.txt"]


def _feed(top: dict, rows: list[dict]):
    asked: dict[str, list] = {"get": [], "list": []}

    async def get(accessor, url, params=None):
        asked["get"].append((url, params))
        if isinstance(top, Exception):
            raise top
        return top

    async def listing(accessor, url, params=None):
        asked["list"].append(url)
        return rows

    return get, listing, asked


def _row(item_id: str, name: str, parent: str, **facets) -> dict:
    return {
        "id": item_id,
        "name": name,
        "parentReference": {"id": parent},
        **facets,
    }


@pytest.mark.asyncio
async def test_delta_tree_places_every_item_by_its_parents(
    exact_cloud_paths, monkeypatch
):
    rows = [
        _row("T", "reports", "OUT", folder={"childCount": 2}),
        _row("a", "a.txt", "A", size=3, file={}, cTag="c1"),
        _row("A", "sub", "T", folder={"childCount": 1}),
        _row("b", "b.txt", "T", size=1, file={}, cTag="c2"),
        _row("b", "b.txt", "T", size=5, file={}, cTag="c3"),
        _row("P", "notes", "T", package={"type": "oneNote"}, size=9),
        _row("p", "page.one", "P", size=2, file={}, cTag="c4"),
        _row("x", "gone.txt", "T", file={}, deleted={}),
        _row("o", "lost.txt", "NOWHERE", size=1, file={}, cTag="c5"),
    ]
    get, listing, asked = _feed({"id": "T", "folder": {}}, rows)
    monkeypatch.setattr(drive_ops, "graph_get", get)
    monkeypatch.setattr(drive_ops, "graph_list", listing)
    found = await drive_ops.delta_tree(_accessor(), _loc("d1", "team/reports"))
    assert asked["get"] == [(_url("team/reports"), {"$select": "id,folder"})]
    assert asked["list"] == [_url("team/reports", "/delta")]
    assert sorted(found) == ["b.txt", "notes", "sub", "sub/a.txt"]
    assert found["b.txt"].size == 5
    assert found["sub"].extra["child_count"] == 1
    assert found["sub/a.txt"].fingerprint == "c1"
    assert found["notes"].size == 9


@pytest.mark.asyncio
async def test_delta_tree_ignores_a_parent_loop(
    exact_cloud_paths, monkeypatch
):
    rows = [
        _row("T", "", "", root={}, folder={}),
        _row("X", "x", "Y", folder={}),
        _row("Y", "y", "X", folder={}),
        _row("f", "f.txt", "X", size=1, file={}, cTag="c1"),
        _row("g", "g.txt", "T", size=1, file={}, cTag="c2"),
    ]
    get, listing, _ = _feed({"id": "T", "folder": {}}, rows)
    monkeypatch.setattr(drive_ops, "graph_get", get)
    monkeypatch.setattr(drive_ops, "graph_list", listing)
    found = await drive_ops.delta_tree(_accessor(), _loc("d1", ""))
    assert list(found) == ["g.txt"]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "top",
    [GraphError(404, "itemNotFound", "gone"), {"id": "F", "file": {}}],
)
async def test_delta_tree_leaves_a_file_or_nothing_to_the_walk(
    exact_cloud_paths, monkeypatch, top
):
    get, listing, asked = _feed(top, [])
    monkeypatch.setattr(drive_ops, "graph_get", get)
    monkeypatch.setattr(drive_ops, "graph_list", listing)
    found = await drive_ops.delta_tree(_accessor(), _loc("d1", "f"))
    assert found is None
    assert asked["list"] == []


@pytest.mark.asyncio
async def test_delta_tree_raises_what_graph_refuses(
    exact_cloud_paths, monkeypatch
):
    get, listing, _ = _feed(GraphError(403, "accessDenied", "no"), [])
    monkeypatch.setattr(drive_ops, "graph_get", get)
    monkeypatch.setattr(drive_ops, "graph_list", listing)
    with pytest.raises(GraphError):
        await drive_ops.delta_tree(_accessor(), _loc("d1", "f"))


@pytest.mark.asyncio
async def test_delta_tree_leaves_a_folder_from_another_drive_to_the_walk(
    exact_cloud_paths,
    monkeypatch,
):
    rows = [
        _row("T", "", "", root={}, folder={}),
        _row("S", "shared", "T", folder={}, remoteItem={"folder": {}}),
        _row("g", "g.txt", "T", size=1, file={}, cTag="c1"),
    ]
    get, listing, _ = _feed({"id": "T", "folder": {}}, rows)
    monkeypatch.setattr(drive_ops, "graph_get", get)
    monkeypatch.setattr(drive_ops, "graph_list", listing)
    found = await drive_ops.delta_tree(_accessor(), _loc("d1", ""))
    assert found is None


async def _refused(accessor, url, params=None):
    raise GraphError(400, "invalidRequest", "no delta here")


@pytest.mark.asyncio
async def test_delta_tree_leaves_a_refused_feed_to_the_walk(
    exact_cloud_paths, monkeypatch
):
    get, _, _ = _feed({"id": "T", "folder": {}}, [])
    monkeypatch.setattr(drive_ops, "graph_get", get)
    monkeypatch.setattr(drive_ops, "graph_list", _refused)
    found = await drive_ops.delta_tree(_accessor(), _loc("d1", "f"))
    assert found is None


@pytest.mark.asyncio
async def test_delta_tree_leaves_a_feed_without_ctags_to_the_walk(
    exact_cloud_paths,
    monkeypatch,
):
    rows = [
        _row("T", "", "", root={}, folder={}),
        _row("a", "a.txt", "T", size=1, file={}, cTag="c1"),
        _row("b", "b.txt", "T", size=1, file={}),
    ]
    get, listing, _ = _feed({"id": "T", "folder": {}}, rows)
    monkeypatch.setattr(drive_ops, "graph_get", get)
    monkeypatch.setattr(drive_ops, "graph_list", listing)
    found = await drive_ops.delta_tree(_accessor(), _loc("d1", ""))
    assert found is None


@pytest.mark.asyncio
async def test_delta_tree_leaves_a_feed_of_another_folder_to_the_walk(
    exact_cloud_paths,
    monkeypatch,
):
    rows = [
        _row("N", "reports", "OUT", folder={}),
        _row("a", "a.txt", "N", size=1, file={}, cTag="c1"),
    ]
    get, listing, _ = _feed({"id": "T", "folder": {}}, rows)
    monkeypatch.setattr(drive_ops, "graph_get", get)
    monkeypatch.setattr(drive_ops, "graph_list", listing)
    found = await drive_ops.delta_tree(_accessor(), _loc("d1", "team/reports"))
    assert found is None


def _listings(
    tree: dict[str, list[dict]],
    throttled: dict[str, float] | None = None,
    pages: dict[str, str] | None = None,
    refused: frozenset[str] = frozenset(),
):
    asked: dict[str, list] = {"list": [], "batch": []}

    async def listing(accessor, url, params=None):
        asked["list"].append(url)
        if url in refused:
            raise GraphError(403, "accessDenied", url)
        if url not in tree:
            raise GraphError(404, "itemNotFound", url)
        return tree[url]

    async def batch(accessor, urls):
        asked["batch"].append(list(urls))
        answers = []
        for url in urls:
            if throttled and url in throttled:
                answers.append((429, {}, throttled[url]))
            elif url in refused:
                answers.append((403, {}, 0.0))
            elif url in tree:
                body = {"value": tree[url]}
                if pages and url in pages:
                    body = {"value": [], "@odata.nextLink": pages[url]}
                answers.append((200, body, 0.0))
            else:
                answers.append((404, {}, 0.0))
        return answers

    return listing, batch, asked


async def _refuse_batch(accessor, urls):
    raise GraphError(400, "invalidRequest", "no batching here")


async def _absent(*args, **kwargs):
    return False


def _children(path: str) -> str:
    return _url(path, "/children")


def _graph_tree() -> dict[str, list[dict]]:
    return {
        _children("top"): [
            _row("A", "a", "T", folder={"childCount": 2}),
            _row("B", "b", "T", folder={"childCount": 1}),
            _row("f", "f.txt", "T", size=1, file={}, cTag="cf"),
        ],
        _children("top/a"): [
            _row("C", "c", "A", folder={"childCount": 1}),
            _row("x", "x.txt", "A", size=2, file={}, cTag="cx"),
        ],
        _children("top/b"): [
            _row("y", "y.txt", "B", size=3, file={}, cTag="cy")
        ],
        _children("top/a/c"): [
            _row("z", "z.txt", "C", size=4, file={}, cTag="cz")
        ],
    }


@pytest.mark.asyncio
async def test_batch_tree_lists_a_level_per_batch(
    exact_cloud_paths, monkeypatch
):
    listing, batch, asked = _listings(_graph_tree())
    monkeypatch.setattr(drive_ops, "graph_list", listing)
    monkeypatch.setattr(drive_ops, "graph_batch", batch)
    found = await drive_ops.batch_tree(
        _accessor(), _loc("d1", "top"), "/od/top"
    )
    assert sorted(found) == [
        "a",
        "a/c",
        "a/c/z.txt",
        "a/x.txt",
        "b",
        "b/y.txt",
        "f.txt",
    ]
    assert found["a/c/z.txt"].fingerprint == "cz"
    assert found["a"].extra["child_count"] == 2
    assert asked["list"] == [_children("top")]
    assert asked["batch"] == [
        [_children("top/a"), _children("top/b")],
        [_children("top/a/c")],
    ]


@pytest.mark.asyncio
async def test_batch_tree_pages_a_listing_no_further_than_a_walks_limit(
    exact_cloud_paths,
    monkeypatch,
):
    rest = _children("top/a") + "?page=2"
    tree = {
        _children("top"): [_row("A", "a", "T", folder={"childCount": 5})],
        _children("top/a"): [],
        rest: [
            _row(f"x{i}", f"x{i}.txt", "A", size=1, file={}) for i in range(5)
        ],
    }
    _, batch, _ = _listings(tree, pages={_children("top/a"): rest})
    limits: list[tuple[str, int | None]] = []

    async def listing(accessor, url, params=None, limit=None):
        limits.append((url, limit))
        return tree[url] if limit is None else tree[url][:limit]

    monkeypatch.setattr(drive_ops, "graph_list", listing)
    monkeypatch.setattr(drive_ops, "graph_batch", batch)
    found = await drive_ops.batch_tree(
        _accessor(), _loc("d1", "top"), "/od/top", 3
    )
    assert found is None
    assert limits == [(_children("top"), 3), (rest, 3)]


@pytest.mark.asyncio
async def test_batch_tree_splits_a_wide_level(monkeypatch):
    names = [f"d{i:02d}" for i in range(25)]
    tree = {_children("top"): [_row(n, n, "T", folder={}) for n in names]}
    tree.update({_children(f"top/{n}"): [] for n in names})
    listing, batch, asked = _listings(tree)
    monkeypatch.setattr(drive_ops, "graph_list", listing)
    monkeypatch.setattr(drive_ops, "graph_batch", batch)
    found = await drive_ops.batch_tree(
        _accessor(), _loc("d1", "top"), "/od/top"
    )
    assert sorted(found) == names
    assert [len(urls) for urls in asked["batch"]] == [20, 5]


@pytest.mark.asyncio
async def test_unanswered_listings_wait_once_for_the_longest_retry(
    exact_cloud_paths,
    monkeypatch,
):
    slept: list[float] = []

    async def nap(seconds):
        slept.append(seconds)
        asked["list"].append(f"slept {seconds}")

    listing, batch, asked = _listings(
        _graph_tree(),
        throttled={_children("top/a"): 2.0, _children("top/b"): 3.0},
    )
    monkeypatch.setattr(drive_ops, "graph_list", listing)
    monkeypatch.setattr(drive_ops, "graph_batch", batch)
    monkeypatch.setattr(drive_ops.asyncio, "sleep", nap)
    found = await drive_ops.batch_tree(
        _accessor(), _loc("d1", "top"), "/od/top"
    )
    assert "a/c/z.txt" in found
    assert "b/y.txt" in found
    assert slept == [3.0]
    assert asked["list"] == [
        _children("top"),
        "slept 3.0",
        _children("top/a"),
        _children("top/b"),
    ]


@pytest.mark.asyncio
async def test_a_folder_the_account_may_not_open_leaves_the_walk(
    exact_cloud_paths, monkeypatch
):
    listing, batch, _ = _listings(
        _graph_tree(), refused=frozenset({_children("top/b")})
    )
    monkeypatch.setattr(drive_ops, "graph_list", listing)
    monkeypatch.setattr(drive_ops, "graph_batch", batch)
    found = await drive_ops.batch_tree(
        _accessor(), _loc("d1", "top"), "/od/top"
    )
    assert found is None


@pytest.mark.asyncio
async def test_a_listing_reads_its_later_pages(monkeypatch):
    tree = _graph_tree()
    nxt = "https://graph.example/next-page"
    tree[nxt] = tree[_children("top/b")]
    listing, batch, asked = _listings(tree, pages={_children("top/b"): nxt})
    monkeypatch.setattr(drive_ops, "graph_list", listing)
    monkeypatch.setattr(drive_ops, "graph_batch", batch)
    found = await drive_ops.batch_tree(
        _accessor(), _loc("d1", "top"), "/od/top"
    )
    assert found["b/y.txt"].size == 3
    assert nxt in asked["list"]


@pytest.mark.asyncio
async def test_a_folder_gone_below_leaves_the_walk(
    exact_cloud_paths, monkeypatch
):
    tree = _graph_tree()
    del tree[_children("top/b")]
    listing, batch, _ = _listings(tree)
    monkeypatch.setattr(drive_ops, "graph_list", listing)
    monkeypatch.setattr(drive_ops, "graph_batch", batch)
    found = await drive_ops.batch_tree(
        _accessor(), _loc("d1", "top"), "/od/top"
    )
    assert found is None


@pytest.mark.asyncio
async def test_a_refused_batch_leaves_the_walk(monkeypatch):
    listing, _, _ = _listings(_graph_tree())
    monkeypatch.setattr(drive_ops, "graph_list", listing)
    monkeypatch.setattr(drive_ops, "graph_batch", _refuse_batch)
    found = await drive_ops.batch_tree(
        _accessor(), _loc("d1", "top"), "/od/top"
    )
    assert found is None


@pytest.mark.asyncio
async def test_a_missing_top_raises_what_its_listing_raises(
    exact_cloud_paths, monkeypatch
):
    listing, batch, _ = _listings({})
    monkeypatch.setattr(drive_ops, "graph_list", listing)
    monkeypatch.setattr(drive_ops, "graph_batch", batch)
    monkeypatch.setattr(drive_ops, "_is_file", _absent)
    monkeypatch.setattr(drive_ops, "_is_dir", _absent)
    with pytest.raises(FileNotFoundError):
        await drive_ops.batch_tree(_accessor(), _loc("d1", "top"), "/od/top")


async def _streamed(data: bytes) -> AsyncIterator[bytes]:
    yield data


@pytest.mark.asyncio
@pytest.mark.parametrize("streamed", [False, True])
@pytest.mark.parametrize("fail", [False, True])
async def test_an_upload_has_bounded_parts_and_cancels_failed_session(
    exact_cloud_paths, fail, streamed
):
    upload = "https://upload.example/session"
    total = 5 * 1024 * 1024

    def source() -> ByteSource:
        return _streamed(b"x" * total) if streamed else b"x" * total

    with aioresponses() as m:
        m.post(
            _url("file", "/createUploadSession"), payload={"uploadUrl": upload}
        )
        m.put(
            upload,
            payload={"nextExpectedRanges": [f"{drive_ops.UPLOAD_CHUNK}-"]},
        )
        m.put(
            upload,
            status=400 if fail else 201,
            payload={"error": {"code": "badRequest"}}
            if fail
            else {"id": "file"},
        )
        m.delete(upload, status=204)
        if fail:
            with pytest.raises(GraphError):
                await write_item(_accessor(), _loc("d1", "file"), source())
        else:
            assert (
                await write_item(_accessor(), _loc("d1", "file"), source())
                == total
            )
        calls = m.requests[("PUT", URL(upload))]
        assert [len(c.kwargs["data"]) for c in calls] == [
            drive_ops.UPLOAD_CHUNK,
            total - drive_ops.UPLOAD_CHUNK,
        ]
        assert all("Authorization" not in c.kwargs["headers"] for c in calls)
        assert (("DELETE", URL(upload)) in m.requests) == fail


@pytest.mark.asyncio
async def test_stream_upload_source_failure_never_starts_upload(
    exact_cloud_paths,
):
    async def broken():
        yield b"first"
        raise OSError("source failed")

    with aioresponses() as m:
        with pytest.raises(OSError, match="source failed"):
            await write_item(_accessor(), _loc("d1", "file"), broken())
        assert not m.requests


pytestmark = pytest.mark.usefixtures("exact_cloud_paths")


@pytest.mark.parametrize("value", [True, -1, 0.5, "12"])
def test_invalid_counts_stay_unknown(value):
    assert as_number(value) is None


def test_parent_of_directory_with_trailing_slash():
    assert _loc("d1", "parent/nested/").parent() == "parent"


ITEM_ROUTE = "/me/drive/*rest"
_DENIED = {"error": {"code": "accessDenied", "message": "Access denied."}}


def _on(onedrive) -> OneDriveAccessor:
    return OneDriveAccessor(OneDriveConfig(**onedrive.config("onedrive")))


async def _names(onedrive, folder: str = "") -> list[str]:
    at = f"root:/{folder}:/children" if folder else "root/children"
    listed = await onedrive.run.call("GET", f"/me/drive/{at}")
    return sorted(child["name"] for child in listed["value"])


async def _mkdir(onedrive, name: str) -> None:
    await onedrive.run.call(
        "POST", "/me/drive/root/children", json={"name": name, "folder": {}}
    )


async def _replace(onedrive, op, src: str, dst: str) -> None:
    config = _on(onedrive).config
    await op(
        _on(onedrive),
        drive_loc(config, src),
        drive_loc(config, dst),
        f"/{src}",
        f"/{dst}",
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("op", [rename_replace, copy_tree])
async def test_a_replace_leaves_no_staged_name(onedrive, op):
    await onedrive.write("a.txt", b"mine")
    await onedrive.write("b.txt", b"theirs")
    await _replace(onedrive, op, "a.txt", "b.txt")
    kept = ["a.txt"] if op is copy_tree else []
    assert await _names(onedrive) == [*kept, "b.txt"]
    assert await onedrive.content("b.txt") == b"mine"


@pytest.mark.asyncio
async def test_rename_refused_set_aside_keeps_the_destination(onedrive):
    # The move meets the taken name, then moving the file aside is refused:
    # nothing moved.
    await onedrive.write("a.txt", b"mine")
    await onedrive.write("b.txt", b"theirs")
    await onedrive.run.answer_next("PATCH", ITEM_ROUTE, 409, _CONFLICT)
    await onedrive.run.answer_next("PATCH", ITEM_ROUTE, 403, _DENIED)
    with pytest.raises(GraphError):
        await _replace(onedrive, rename_replace, "a.txt", "b.txt")
    assert await _names(onedrive) == ["a.txt", "b.txt"]
    assert await onedrive.content("b.txt") == b"theirs"


@pytest.mark.asyncio
async def test_rename_refused_landing_puts_the_destination_back(onedrive):
    # The move meets the taken name, the file moves aside, then the move
    # onto the freed name is refused (a view-only source, say): the file
    # takes its name back.
    await onedrive.write("a.txt", b"mine")
    await onedrive.write("b.txt", b"theirs")
    await onedrive.run.before_next(
        [("PATCH", ITEM_ROUTE)],
        lambda: onedrive.run.before_next(
            [("PATCH", ITEM_ROUTE)],
            lambda: onedrive.run.answer_next(
                "PATCH", ITEM_ROUTE, 403, _DENIED
            ),
        ),
    )
    with pytest.raises(GraphError):
        await _replace(onedrive, rename_replace, "a.txt", "b.txt")
    assert await _names(onedrive) == ["a.txt", "b.txt"]
    assert await onedrive.content("b.txt") == b"theirs"


@pytest.mark.asyncio
async def test_copy_refused_landing_puts_the_destination_back(onedrive):
    await onedrive.write("a.txt", b"mine")
    await onedrive.write("b.txt", b"theirs")
    await onedrive.run.answer_next("POST", ITEM_ROUTE, 409, _CONFLICT)
    await onedrive.run.answer_next("POST", ITEM_ROUTE, 403, _DENIED)
    with pytest.raises(GraphError):
        await _replace(onedrive, copy_tree, "a.txt", "b.txt")
    assert await _names(onedrive) == ["a.txt", "b.txt"]
    assert await onedrive.content("b.txt") == b"theirs"


@pytest.mark.asyncio
@pytest.mark.parametrize("op", [rename_replace, copy_tree])
async def test_a_delete_that_went_through_keeps_the_replace(onedrive, op):
    # The delete of what moved aside lands, but its answer is an error (a
    # relay's 502, say): the item it named is gone, so the replace stands.
    await onedrive.write("a.txt", b"mine")
    await onedrive.write("b.txt", b"theirs")

    async def delete_it() -> None:
        (aside,) = [n for n in await _names(onedrive) if ".mirage-" in n]
        await onedrive.remove(aside)

    await onedrive.run.before_next(
        [("DELETE", ITEM_ROUTE)], delete_it, status=502
    )
    await _replace(onedrive, op, "a.txt", "b.txt")
    kept = ["a.txt"] if op is copy_tree else []
    assert await _names(onedrive) == [*kept, "b.txt"]
    assert await onedrive.content("b.txt") == b"mine"


@pytest.mark.asyncio
async def test_a_rename_whose_landing_went_through_is_finished(onedrive):
    # The third PATCH (the first met the taken name, the second set the
    # file there aside) lands, but its answer is a relay's 502: the item is
    # found at the name by its id, and the file set aside is deleted.
    await onedrive.write("a.txt", b"mine")
    await onedrive.write("b.txt", b"theirs")

    async def land() -> None:
        await onedrive.run.call(
            "PATCH", "/me/drive/root:/a.txt", json={"name": "b.txt"}
        )

    await onedrive.run.before_next(
        [("PATCH", ITEM_ROUTE)],
        lambda: onedrive.run.before_next(
            [("PATCH", ITEM_ROUTE)],
            lambda: onedrive.run.before_next(
                [("PATCH", ITEM_ROUTE)], land, status=502
            ),
        ),
    )
    await _replace(onedrive, rename_replace, "a.txt", "b.txt")
    assert await _names(onedrive) == ["b.txt"]
    assert await onedrive.content("b.txt") == b"mine"


@pytest.mark.asyncio
@pytest.mark.parametrize("op", [rename_replace, copy_tree])
async def test_a_take_back_leaves_a_landing_another_client_wrote(onedrive, op):
    # The delete of what moved aside is refused, and another client wrote
    # onto the landed item meanwhile: the take back is held to the eTag it
    # landed with, so that write stays at the name.
    await onedrive.write("a.txt", b"mine")
    await onedrive.write("b.txt", b"theirs")
    await onedrive.run.before_next(
        [("DELETE", ITEM_ROUTE)],
        lambda: onedrive.write("b.txt", b"later"),
        status=403,
    )
    with pytest.raises(GraphError):
        await _replace(onedrive, op, "a.txt", "b.txt")
    assert await onedrive.content("b.txt") == b"later"
    assert ("a.txt" in await _names(onedrive)) is (op is copy_tree)


@pytest.mark.asyncio
@pytest.mark.parametrize("op", [rename_replace, copy_tree])
async def test_a_refused_delete_takes_the_landed_item_back(onedrive, op):
    await onedrive.write("sub/a.txt", b"mine")
    await onedrive.write("b.txt", b"theirs")
    await onedrive.run.answer_next("DELETE", ITEM_ROUTE, 403, _DENIED)
    with pytest.raises(GraphError):
        await _replace(onedrive, op, "sub/a.txt", "b.txt")
    assert await _names(onedrive) == ["b.txt", "sub"]
    assert await _names(onedrive, "sub") == ["a.txt"]
    assert await onedrive.content("b.txt") == b"theirs"


@pytest.mark.asyncio
async def test_rename_keeps_a_folder_given_a_child_while_moving(onedrive):
    # Another client writes into the empty folder just as it moves aside
    # (the move after the one that met the name): the probe made just
    # before the delete sees the child, so the source goes back and the
    # folder takes its name again.
    await onedrive.write("src/x.txt", b"x")
    await _mkdir(onedrive, "dst")
    await onedrive.run.before_next(
        [("PATCH", ITEM_ROUTE)],
        lambda: onedrive.run.before_next(
            [("PATCH", ITEM_ROUTE)],
            lambda: onedrive.write("dst/late.txt", b"late"),
        ),
    )
    with pytest.raises(OSError) as caught:
        await _replace(onedrive, rename_replace, "src", "dst")
    assert caught.value.errno == errno.ENOTEMPTY
    assert await _names(onedrive) == ["dst", "src"]
    assert await _names(onedrive, "dst") == ["late.txt"]
    assert await _names(onedrive, "src") == ["x.txt"]

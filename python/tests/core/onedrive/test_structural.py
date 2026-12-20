import pytest
from aioresponses import CallbackResult, aioresponses
from yarl import URL

from mirage.accessor.onedrive import OneDriveAccessor, OneDriveConfig
from mirage.core.onedrive.fs.create import create
from mirage.core.onedrive.fs.exists import exists
from mirage.core.onedrive.fs.mkdir import mkdir
from mirage.core.onedrive.fs.rename import rename
from mirage.core.onedrive.fs.rm import rm_r
from mirage.core.onedrive.fs.rmdir import rmdir
from mirage.core.onedrive.fs.unlink import unlink
from mirage.observe.context import RecordingScope
from mirage.types import PathSpec

# The emptiness probe is one bounded page, not a full listing walk, so the
# query is part of the URL the stub has to match; a regression to
# `graph_list` stops matching it.
_PROBE = "?$top=1&$select=id"


def _accessor(**kw) -> OneDriveAccessor:
    return OneDriveAccessor(OneDriveConfig(access_token="tok", **kw))


_BASE = "https://graph.microsoft.com/v1.0/me/drive"


@pytest.mark.asyncio
async def test_mkdir_posts_folder_to_parent_children():
    body = {}

    def _cb(url, **kwargs):
        body.update(kwargs.get("json") or {})
        return CallbackResult(status=201, payload={"id": "F"})

    with aioresponses() as m:
        m.post(_BASE + "/root:/a:/children", callback=_cb)
        await mkdir(_accessor(), PathSpec.from_str_path("/a/b"))
    assert body["name"] == "b"
    assert "folder" in body


@pytest.mark.asyncio
async def test_create_puts_empty_content():
    captured = {}

    def _cb(url, **kwargs):
        captured["body"] = kwargs.get("data")
        return CallbackResult(status=201, payload={"id": "X"})

    with aioresponses() as m:
        m.put(_BASE + "/root:/a.txt:/content", callback=_cb)
        await create(_accessor(), PathSpec.from_str_path("/a.txt"))
    assert captured["body"] in (b"", None)


@pytest.mark.asyncio
async def test_create_records_the_virtual_path():
    # A key named like its mount: neither m/k.txt nor /m/k.txt is virtual.
    spec = PathSpec(
        virtual="/m/m/k.txt", directory="/m/m/", vfs_path="m/k.txt"
    )
    scope = RecordingScope()
    try:
        with aioresponses() as m:
            m.put(
                _BASE + "/root:/m/k.txt:/content",
                status=201,
                payload={"id": "X"},
            )
            await create(_accessor(), spec)
    finally:
        scope.close()
    assert [(r.op, r.path) for r in scope.records] == [
        ("create", "/m/m/k.txt")
    ]


@pytest.mark.asyncio
async def test_unlink_deletes_item():
    with aioresponses() as m:
        m.delete(_BASE + "/root:/a.txt", status=204)
        await unlink(_accessor(), PathSpec.from_str_path("/a.txt"))
        assert ("DELETE", URL(_BASE + "/root:/a.txt")) in m.requests


@pytest.mark.asyncio
async def test_rmdir_deletes_folder():
    with aioresponses() as m:
        m.get(_BASE + "/root:/docs:/children" + _PROBE, payload={"value": []})
        m.delete(_BASE + "/root:/docs", status=204)
        await rmdir(_accessor(), PathSpec.from_str_path("/docs"))
        assert ("DELETE", URL(_BASE + "/root:/docs")) in m.requests
        # One bounded emptiness probe, not a listing walk.
        assert len([k for k in m.requests if k[0] == "GET"]) == 1


@pytest.mark.asyncio
async def test_rm_r_deletes_tree():
    with aioresponses() as m:
        m.delete(_BASE + "/root:/docs", status=204)
        await rm_r(_accessor(), PathSpec.from_str_path("/docs"))
        # Graph deletes a folder recursively, so rm -r is one request and
        # must not walk the tree first.
        assert list(m.requests) == [("DELETE", URL(_BASE + "/root:/docs"))]


@pytest.mark.asyncio
async def test_rename_patches_name():
    body = {}

    def _cb(url, **kwargs):
        body.update(kwargs.get("json") or {})
        return CallbackResult(status=200, payload={"id": "X", "name": "b.txt"})

    with aioresponses() as m:
        m.patch(_BASE + "/root:/a.txt", callback=_cb)
        await rename(
            _accessor(),
            PathSpec.from_str_path("/a.txt"),
            PathSpec.from_str_path("/b.txt"),
        )
    assert body["name"] == "b.txt"


@pytest.mark.asyncio
async def test_exists_true_and_false():
    with aioresponses() as m:
        m.get(
            _BASE + "/root:/a.txt",
            payload={"id": "X", "name": "a.txt", "file": {}},
        )
        assert (
            await exists(_accessor(), PathSpec.from_str_path("/a.txt")) is True
        )
    with aioresponses() as m:
        m.get(
            _BASE + "/root:/missing.txt",
            status=404,
            payload={"error": {"code": "itemNotFound", "message": "no"}},
        )
        assert (
            await exists(_accessor(), PathSpec.from_str_path("/missing.txt"))
            is False
        )


pytestmark = pytest.mark.usefixtures("exact_cloud_paths")

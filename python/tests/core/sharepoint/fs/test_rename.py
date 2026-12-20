import re

import pytest
from aioresponses import CallbackResult, aioresponses
from yarl import URL

from mirage.accessor.sharepoint import SharePointAccessor, SharePointConfig
from mirage.core.msgraph.client import GraphError
from mirage.core.sharepoint.fs.rename import rename
from mirage.types import PathSpec
from mirage.utils.key_prefix import mount_key

_BASE = "https://graph.microsoft.com/v1.0"
_SITE_ID = "tenant.sharepoint.com,site-guid,web-guid"
_DRIVE_ID = "b!driveXYZ"
_DRIVE = f"{_BASE}/drives/{_DRIVE_ID}"
_CONFLICT = {"error": {"code": "nameAlreadyExists", "message": "x"}}


def _accessor() -> SharePointAccessor:
    accessor = SharePointAccessor(SharePointConfig(access_token="tok"))
    accessor.site_cache["Engineering"] = _SITE_ID
    accessor.drive_cache[(_SITE_ID, "Documents")] = _DRIVE_ID
    return accessor


def _spec(rel: str) -> PathSpec:
    virtual = f"/sp/Engineering/Documents/{rel}"
    return PathSpec(
        vfs_path=mount_key(virtual, "/sp"), virtual=virtual, directory=virtual
    )


@pytest.mark.asyncio
async def test_rename_patches_name_and_parent():
    body = {}

    def _cb(url, **kwargs):
        body.update(kwargs.get("json") or {})
        return CallbackResult(status=200, payload={"id": "1"})

    with aioresponses() as m:
        m.patch(_DRIVE + "/root:/a.txt", callback=_cb)
        await rename(_accessor(), _spec("a.txt"), _spec("sub/b.txt"))
    assert body["name"] == "b.txt"
    assert body["parentReference"]["path"].endswith("/root:/sub")


@pytest.mark.asyncio
async def test_rename_same_parent_omits_parent_reference():
    body = {}

    def _cb(url, **kwargs):
        body.update(kwargs.get("json") or {})
        return CallbackResult(status=200, payload={"id": "1"})

    with aioresponses() as m:
        m.patch(_DRIVE + "/root:/a.txt", callback=_cb)
        await rename(_accessor(), _spec("a.txt"), _spec("b.txt"))
    assert body == {"name": "b.txt"}


@pytest.mark.asyncio
async def test_rename_conflict_sets_the_file_aside_then_deletes_it(
    exact_cloud_paths,
):
    staged = re.compile(
        "^" + re.escape(f"{_DRIVE}/root:/b.txt.mirage-") + "[0-9a-f]{32}$"
    )
    with aioresponses() as m:
        m.patch(_DRIVE + "/root:/a.txt", status=409, payload=_CONFLICT)
        m.get(
            _DRIVE + "/root:/b.txt",
            payload={"id": "2", "name": "b.txt", "size": 1, "file": {}},
        )
        m.get(_DRIVE + "/root:/a.txt", payload={"id": "1", "file": {}})
        m.patch(_DRIVE + "/root:/b.txt", status=200, payload={"id": "2"})
        m.patch(_DRIVE + "/root:/a.txt", status=200, payload={"id": "1"})
        m.delete(staged, status=204)
        await rename(_accessor(), _spec("a.txt"), _spec("b.txt"))
        (aside,) = m.requests[("PATCH", URL(_DRIVE + "/root:/b.txt"))]
        assert aside.kwargs["json"]["name"].startswith("b.txt.mirage-")
        moves = m.requests[("PATCH", URL(_DRIVE + "/root:/a.txt"))]
        assert [mv.kwargs["json"]["name"] for mv in moves] == ["b.txt"] * 2
        deleted = [u for verb, u in m.requests if verb == "DELETE"]
        assert len(deleted) == 1 and staged.match(str(deleted[0]))


@pytest.mark.asyncio
async def test_rename_conflict_keeps_error_for_nonempty_dir():
    with aioresponses() as m:
        m.patch(_DRIVE + "/root:/src", status=409, payload=_CONFLICT)
        m.get(
            _DRIVE + "/root:/dst",
            payload={"id": "2", "name": "dst", "folder": {"childCount": 1}},
        )
        m.get(
            _DRIVE + "/root:/dst:/children",
            payload={
                "value": [{"id": "3", "name": "kid", "size": 0, "file": {}}]
            },
        )
        with pytest.raises(GraphError):
            await rename(_accessor(), _spec("src"), _spec("dst"))


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "src,dst,named",
    [
        (
            "/sp/Nope/Documents/a.txt",
            "/sp/Engineering/Documents/b.txt",
            "/sp/Nope/Documents/a.txt",
        ),
        (
            "/sp/Engineering/Documents/a.txt",
            "/sp/Nope/Documents/b.txt",
            "/sp/Nope/Documents/b.txt",
        ),
    ],
)
async def test_rename_names_the_side_that_does_not_resolve(
    exact_cloud_paths, src, dst, named
):
    with aioresponses() as m:
        m.get(
            re.compile(r".*/sites\?.*"),
            payload={
                "value": [{"id": _SITE_ID, "displayName": "Engineering"}]
            },
            repeat=True,
        )
        with pytest.raises(FileNotFoundError) as exc:
            await rename(
                _accessor(),
                PathSpec(
                    vfs_path=mount_key(src, "/sp"), virtual=src, directory=src
                ),
                PathSpec(
                    vfs_path=mount_key(dst, "/sp"), virtual=dst, directory=dst
                ),
            )
    assert exc.value.filename == named


pytestmark = pytest.mark.usefixtures("exact_cloud_paths")

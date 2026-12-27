# ========= Copyright 2026 @ Strukto.AI All Rights Reserved. =========
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.
# ========= Copyright 2026 @ Strukto.AI All Rights Reserved. =========

import errno
import os

import pytest

from mirage.core.disk.client import DiskState
from mirage.core.disk.fs import set_attrs as set_attrs_module
from mirage.core.disk.fs.rename import rename
from mirage.core.disk.fs.set_attrs import set_attrs
from mirage.core.disk.fs.stat import stat
from mirage.core.disk.fs.unlink import unlink
from mirage.errors.constants import FS_ERRORS
from mirage.types import PathSpec


def _spec(path: str) -> PathSpec:
    return PathSpec(vfs_path=path.strip("/"), virtual=path, directory=path)


@pytest.fixture
def client(tmp_path):
    (tmp_path / "f.txt").write_text("hello")
    return DiskState(tmp_path)


@pytest.mark.asyncio
async def test_set_attrs_mode_hits_inode_no_residual(client, tmp_path):
    residual = await set_attrs(client, _spec("/f.txt"), mode=0o601)
    assert residual == {}
    real = os.stat(tmp_path / "f.txt")
    assert real.st_mode & 0o777 == 0o601
    result = await stat(client, _spec("/f.txt"))
    assert result.mode == 0o601
    os.chmod(tmp_path / "f.txt", 0o644)


@pytest.mark.asyncio
async def test_set_attrs_mode_000_clamps_and_returns_residual(
    client, tmp_path
):
    residual = await set_attrs(client, _spec("/f.txt"), mode=0)
    assert residual == {"mode": 0}
    real = os.stat(tmp_path / "f.txt")
    assert real.st_mode & 0o777 == 0o600
    result = await stat(client, _spec("/f.txt"))
    assert result.mode == 0o600
    assert (tmp_path / "f.txt").read_bytes() == b"hello"


@pytest.mark.asyncio
async def test_set_attrs_dir_mode_keeps_owner_traversal(client, tmp_path):
    (tmp_path / "sub").mkdir()
    (tmp_path / "sub" / "x.txt").write_text("x")
    residual = await set_attrs(client, _spec("/sub"), mode=0o050)
    assert residual == {"mode": 0o050}
    real = os.stat(tmp_path / "sub")
    assert real.st_mode & 0o777 == 0o750
    assert (tmp_path / "sub" / "x.txt").read_text() == "x"
    result = await stat(client, _spec("/sub"))
    assert result.mode == 0o750


@pytest.mark.asyncio
async def test_set_attrs_ownership_is_residual_only(client, tmp_path):
    before = os.stat(tmp_path / "f.txt")
    residual = await set_attrs(client, _spec("/f.txt"), uid=500, gid="dev")
    assert residual == {"uid": 500, "gid": "dev"}
    after = os.stat(tmp_path / "f.txt")
    assert (after.st_uid, after.st_gid) == (before.st_uid, before.st_gid)
    result = await stat(client, _spec("/f.txt"))
    assert result.uid is None
    assert result.gid is None


@pytest.mark.asyncio
async def test_stat_reports_external_chmod(client, tmp_path):
    os.chmod(tmp_path / "f.txt", 0o640)
    result = await stat(client, _spec("/f.txt"))
    assert result.mode == 0o640


@pytest.mark.asyncio
async def test_set_attrs_mtime_hits_inode(client, tmp_path):
    await set_attrs(client, _spec("/f.txt"), mtime="2026-03-04T12:00:00+00:00")
    result = await stat(client, _spec("/f.txt"))
    assert result.modified == "2026-03-04T12:00:00.000Z"


@pytest.mark.asyncio
async def test_set_attrs_atime_hits_inode(client):
    residual = await set_attrs(
        client, _spec("/f.txt"), atime="2026-03-04T12:00:00+00:00"
    )
    assert residual == {}
    result = await stat(client, _spec("/f.txt"))
    assert result.atime == "2026-03-04T12:00:00.000Z"


@pytest.mark.asyncio
async def test_set_attrs_missing_raises(client):
    with pytest.raises(FileNotFoundError):
        await set_attrs(client, _spec("/nope.txt"), mode=0o644)


@pytest.mark.asyncio
async def test_unlink_then_recreate_resets_mode(client, tmp_path):
    await set_attrs(client, _spec("/f.txt"), mode=0o601)
    await unlink(client, _spec("/f.txt"))
    (tmp_path / "f.txt").write_text("recreated")
    result = await stat(client, _spec("/f.txt"))
    assert result.mode != 0o601


@pytest.mark.asyncio
async def test_rename_carries_inode_mode(client):
    await set_attrs(client, _spec("/f.txt"), mode=0o601)
    await rename(client, _spec("/f.txt"), _spec("/g.txt"))
    result = await stat(client, _spec("/g.txt"))
    assert result.mode == 0o601


# A path under a plain file is ENOTDIR on the real filesystem, and the
# error names the virtual path, never the host one the mount resolves to.
@pytest.mark.asyncio
async def test_set_attrs_under_a_plain_file_is_not_a_directory(tmp_path):
    (tmp_path / "a.txt").write_text("a")
    spec = PathSpec(
        vfs_path="a.txt/x", virtual="/a.txt/x", directory="/a.txt/"
    )
    with pytest.raises(NotADirectoryError) as exc:
        await set_attrs(DiskState(tmp_path), spec, mode=0o644)
    assert exc.value.filename == "/a.txt/x"
    assert str(tmp_path) not in str(exc.value)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("call", "attrs"),
    [
        ("chmod", {"mode": 0o600}),
        ("utime", {"mtime": "2026-01-01T00:00:00+00:00"}),
    ],
)
async def test_a_refused_change_names_the_path_on_the_mount(
    client, monkeypatch, call, attrs
):
    def refuse(host, _):
        raise OSError(errno.EROFS, os.strerror(errno.EROFS), host)

    monkeypatch.setattr(set_attrs_module.os, call, refuse)
    with pytest.raises(FS_ERRORS) as caught:
        await set_attrs(client, _spec("/f.txt"), **attrs)
    assert (caught.value.errno, caught.value.filename) == (
        errno.EROFS,
        "/f.txt",
    )

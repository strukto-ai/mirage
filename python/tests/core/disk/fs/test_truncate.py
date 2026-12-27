import errno
import os

import pytest

from mirage.core.disk.client import DiskState
from mirage.core.disk.fs import truncate as truncate_module
from mirage.core.disk.fs.truncate import truncate
from mirage.errors.constants import FS_ERRORS
from mirage.types import PathSpec


@pytest.mark.asyncio
@pytest.mark.parametrize("no_create", [False, True])
async def test_truncate_creation_is_an_open_precondition(tmp_path, no_create):
    client = DiskState(str(tmp_path))
    path = PathSpec.from_str_path("/file")
    await truncate(client, path, 3, no_create)
    if no_create:
        assert not (tmp_path / "file").exists()
    else:
        assert (tmp_path / "file").read_bytes() == b"\0" * 3


@pytest.mark.asyncio
async def test_truncate_preserves_the_prefix_and_zero_fills(tmp_path):
    client = DiskState(str(tmp_path))
    (tmp_path / "file").write_bytes(b"hello")
    path = PathSpec.from_str_path("/file")
    await truncate(client, path, 2, True)
    assert (tmp_path / "file").read_bytes() == b"he"
    await truncate(client, path, 4, True)
    assert (tmp_path / "file").read_bytes() == b"he\0\0"


@pytest.mark.asyncio
async def test_a_refused_cut_names_the_path_on_the_mount(
    tmp_path, monkeypatch
):
    client = DiskState(str(tmp_path))
    (tmp_path / "d").mkdir()
    with pytest.raises(IsADirectoryError) as folder:
        await truncate(client, PathSpec.from_str_path("/d"), 0)
    assert folder.value.filename == "/d"

    def refuse(flags, host, _):
        raise OSError(errno.EROFS, os.strerror(errno.EROFS), host)

    monkeypatch.setattr(truncate_module, "open_flags", refuse)
    with pytest.raises(FS_ERRORS) as sealed:
        await truncate(client, PathSpec.from_str_path("/file"), 0)
    assert (sealed.value.errno, sealed.value.filename) == (
        errno.EROFS,
        "/file",
    )

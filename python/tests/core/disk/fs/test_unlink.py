import pytest

from mirage.core.disk.client import DiskState
from mirage.core.disk.fs.unlink import unlink
from mirage.types import PathSpec


# A path under a plain file is ENOTDIR on the real filesystem, and the
# error names the virtual path, never the host one the mount resolves to.
@pytest.mark.asyncio
async def test_unlink_under_a_plain_file_is_not_a_directory(tmp_path):
    (tmp_path / "a.txt").write_text("a")
    spec = PathSpec(
        vfs_path="a.txt/x", virtual="/a.txt/x", directory="/a.txt/"
    )
    with pytest.raises(NotADirectoryError) as exc:
        await unlink(DiskState(tmp_path), spec)
    assert exc.value.filename == "/a.txt/x"
    assert str(tmp_path) not in str(exc.value)

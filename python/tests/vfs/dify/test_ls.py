import pytest

from mirage.vfs.dify import DifyVFS
from mirage.workspace import Workspace
from tests.fixtures.vfs_io import vfs_over


@pytest.mark.asyncio
@pytest.mark.parametrize("line", ["ls /knowledge", "ls -l /knowledge"])
async def test_ls_lists_the_virtual_tree(dify_dataset, line):
    ws = Workspace({"/knowledge/": vfs_over(DifyVFS, dify_dataset.accessor())})
    try:
        result = await ws.shell(line)
        output = await result.stdout_str()
    finally:
        await ws.close()

    rows = [r for r in output.splitlines() if not r.startswith("total ")]
    assert [row.split()[-1] for row in rows] == ["README.md", "guides"]
    assert output.endswith("\n")
    assert result.exit_code == 0

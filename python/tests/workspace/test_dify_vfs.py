import pytest

from mirage import MountMode, Workspace
from mirage.vfs.dify import DifyConfig, DifyVFS
from tests.fixtures.dify_dataset import DifyDataset


def vfs() -> DifyVFS:
    return DifyVFS(
        DifyConfig(
            api_key="secret",
            base_url="https://dify.example/v1",
            dataset_id="dataset-1",
        )
    )


def test_workspace_mount_registers_dify_commands_and_ops():
    workspace = Workspace({"/knowledge": vfs()}, mode=MountMode.READ)
    mount = workspace.mount("/knowledge/")

    assert "awk" in mount.commands()
    assert "ls" in mount.commands()
    assert "cat" in mount.commands()
    assert "cut" in mount.commands()
    assert "rg" in mount.commands()
    assert "sed" in mount.commands()
    assert "sort" in mount.commands()
    assert "stat" in mount.commands()
    assert "tree" in mount.commands()
    assert "uniq" in mount.commands()
    assert "du" in mount.commands()
    assert mount.answers("read")
    assert mount.answers("stat")


@pytest.mark.asyncio
async def test_workspace_executes_dify_ls(dify_origin):
    dataset = DifyDataset(dify_origin)
    await dataset.reset()
    workspace = Workspace(
        {"/knowledge": DifyVFS(dataset.config())}, mode=MountMode.READ
    )
    try:
        result = await workspace.shell("ls /knowledge")

        assert result.exit_code == 0
        assert await result.stdout_str() == "README.md\nguides\n"
    finally:
        await workspace.close()
        await dataset.close()

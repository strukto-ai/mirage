import pytest
import pytest_asyncio

from mirage import Workspace
from mirage.vfs.registry import build_vfs
from tests.fixtures.dify_dataset import DOCUMENTS, DifyDataset, document


@pytest_asyncio.fixture
async def dataset(dify_dataset: DifyDataset) -> DifyDataset:
    await dify_dataset.documents(
        document("doc-1", "Guide", "guides/quickstart.md"),
        document("doc-2", "Guide 2", "guides/deep/note.md"),
        document("doc-3", "Readme", "README.md"),
    )
    return dify_dataset


async def _run(dataset: DifyDataset, line: str) -> tuple[str, str, int]:
    ws = Workspace({"/knowledge": build_vfs("dify", dataset.fields())})
    try:
        io = await ws.shell(line)
        return await io.stdout_str(), await io.stderr_str(), io.exit_code
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_find_walks_the_tree_from_one_listing(dataset):
    stdout, stderr, code = await _run(dataset, "find /knowledge")
    assert stdout.splitlines() == [
        "/knowledge",
        "/knowledge/README.md",
        "/knowledge/guides",
        "/knowledge/guides/deep",
        "/knowledge/guides/deep/note.md",
        "/knowledge/guides/quickstart.md",
    ]
    assert (stderr, code) == ("", 0)
    assert await dataset.count(DOCUMENTS) == 1


@pytest.mark.asyncio
async def test_find_filters_names_and_depth(dataset):
    stdout, _, _ = await _run(dataset, "find /knowledge -name 'quick*.md'")
    assert stdout == "/knowledge/guides/quickstart.md\n"
    stdout, _, _ = await _run(dataset, "find /knowledge -maxdepth 0")
    assert stdout == "/knowledge\n"


@pytest.mark.asyncio
async def test_find_reports_a_missing_operand(dataset):
    stdout, stderr, code = await _run(dataset, "find /knowledge/missing.md")
    assert stdout == ""
    assert stderr == (
        "find: '/knowledge/missing.md': No such file or directory\n"
    )
    assert code == 1

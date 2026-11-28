import pytest

from mirage.accessor.notion import NotionAccessor
from mirage.types import FileStat, PathSpec
from mirage.vfs.notion import NotionVFS
from tests.fixtures.mounted import Mounted
from tests.fixtures.notion_workspace import (
    CHILD,
    CHILDREN,
    OTHER_ROW,
    PAGE,
    ROW,
    ROW_DIR,
    SOURCE_DIR,
)


async def readdir(accessor: NotionAccessor, path: PathSpec, *_) -> list[str]:
    return await Mounted(NotionVFS, accessor).readdir(path)


async def stat(accessor: NotionAccessor, path: PathSpec, *_) -> FileStat:
    return await Mounted(NotionVFS, accessor).stat(path)


async def read(accessor: NotionAccessor, path: PathSpec, *_) -> bytes:
    return await Mounted(NotionVFS, accessor).read(path)


ENTRY_POINTS = [
    (stat, ""),
    (stat, "/page.json"),
    (readdir, ""),
    (read, "/page.json"),
    (stat, f"/Child__{CHILD}"),
    (read, f"/Child__{CHILD}/page.json"),
    (readdir, f"/Child__{CHILD}"),
]


# The row named under another title, a row of another data source under
# this one's name, and the row in the trash (Notion answers ``archived``
# and ``in_trash`` from that one state).
@pytest.mark.asyncio
@pytest.mark.parametrize("operation,suffix", ENTRY_POINTS)
@pytest.mark.parametrize("change", ["title", "parent", "trash"])
async def test_row_validation_applies_to_every_entry_point(
    notion_workspace, notion_accessor, operation, suffix, change
):
    segment = f"Row-A__{ROW}"
    if change == "title":
        segment = f"Wrong__{ROW}"
    elif change == "parent":
        segment = f"Row-A__{OTHER_ROW}"
    else:
        await notion_workspace.trash(ROW)
    path = PathSpec.from_str_path(f"{SOURCE_DIR}/{segment}{suffix}")
    with pytest.raises(FileNotFoundError):
        await operation(notion_accessor, path)
    assert await notion_workspace.count(PAGE) >= 1


# Older API versions flagged a trashed page ``archived`` alone; the row's
# retrieve is answered so.
@pytest.mark.asyncio
@pytest.mark.parametrize("operation,suffix", ENTRY_POINTS)
async def test_a_row_flagged_archived_alone_is_absent(
    notion_workspace, notion_accessor, operation, suffix
):
    row = await notion_workspace.get("pages", ROW)
    row.pop("in_trash", None)
    row["archived"] = True
    await notion_workspace.run.answer_next(
        "GET", PAGE, 200, row, times=100, path=f"/v1/pages/{ROW}"
    )
    with pytest.raises(FileNotFoundError):
        await operation(
            notion_accessor, PathSpec.from_str_path(ROW_DIR + suffix)
        )
    assert await notion_workspace.count(PAGE) >= 1


@pytest.mark.asyncio
async def test_read_child_keeps_the_containing_row_identity(
    notion_workspace, notion_accessor
):
    await read(
        notion_accessor,
        PathSpec.from_str_path(f"{ROW_DIR}/Child__{CHILD}/page.json"),
    )
    pages = await notion_workspace.paths(PAGE)
    assert pages.index(f"/v1/pages/{ROW}") < pages.index(f"/v1/pages/{CHILD}")


@pytest.mark.asyncio
async def test_stat_rejects_a_missing_child_beneath_a_valid_row(
    notion_workspace, notion_accessor
):
    missing = "c0000000-0000-4000-8000-00000000dead"
    with pytest.raises(FileNotFoundError):
        await stat(
            notion_accessor,
            PathSpec.from_str_path(f"{ROW_DIR}/Fabricated__{missing}"),
        )
    assert await notion_workspace.paths(CHILDREN) == [
        f"/v1/blocks/{ROW}/children"
    ]

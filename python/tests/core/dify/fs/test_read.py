import pytest

from mirage.core.dify import tree
from mirage.core.dify.fs import read
from mirage.types import PathSpec
from tests.fixtures.dify_dataset import SEGMENTS


@pytest.mark.parametrize(
    ("value", "text"),
    [(None, ""), (False, "false"), (12, "12"), ("é", "é"), ({"x": 1}, "")],
)
def test_segment_content_uses_scalar_text(value, text):
    assert read.segment_text({"content": value}) == text


@pytest.mark.asyncio
async def test_empty_window_validates_the_file_without_requesting_segments(
    dify_dataset, dify_accessor, guide_path
):
    with pytest.raises(FileNotFoundError):
        await read.read(dify_accessor, guide_path, size=0)
    with pytest.raises(IsADirectoryError):
        await read.read(dify_accessor, PathSpec.from_str_path("/"), size=0)
    assert await dify_dataset.run.params("GET", SEGMENTS) == []


@pytest.mark.asyncio
async def test_read_bytes_uses_document_segments(dify_accessor, guide_path):
    rows = await tree.load_tree(dify_accessor)
    row = next(r for r in rows["/guides"] if r.name == "quickstart")

    data = await read.read(dify_accessor, guide_path, entry=row)

    assert data == b"first\nsecond"


@pytest.mark.asyncio
async def test_read_bytes_of_a_document_with_no_segments_is_empty(
    dify_dataset, dify_accessor, guide_path
):
    await dify_dataset.segments("doc-1", [])
    rows = await tree.load_tree(dify_accessor)
    row = next(r for r in rows["/guides"] if r.name == "quickstart")

    assert await read.read(dify_accessor, guide_path, entry=row) == b""


@pytest.mark.asyncio
async def test_read_stream_separates_pages_with_single_newline(
    dify_dataset, dify_accessor, guide_path
):
    # Dify answers at most 100 segments a page: the stream walks on to the
    # next and joins across the boundary with one newline, as within a page.
    texts = [f"line {n}" for n in range(101)]
    await dify_dataset.segments("doc-1", texts)
    rows = await tree.load_tree(dify_accessor)
    row = next(r for r in rows["/guides"] if r.name == "quickstart")

    chunks = [
        chunk
        async for chunk in read.read_stream(dify_accessor, guide_path, row)
    ]

    assert b"".join(chunks) == "\n".join(texts).encode()
    assert chunks[-2:] == [b"\n", b"line 100"]
    assert [
        p["page"] for p in await dify_dataset.run.params("GET", SEGMENTS)
    ] == [
        "1",
        "2",
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "offset,size,pages",
    [
        (0, 0, []),
        (1, 4, ["1"]),
        (0, 299, ["1"]),
        (298, 3, ["1", "2"]),
        (300, None, ["1", "2"]),
    ],
)
async def test_document_windows_stop_at_the_last_needed_page(
    dify_dataset, dify_accessor, guide_path, offset, size, pages
):
    texts = ["é"] * 101
    await dify_dataset.segments("doc-1", texts)
    rows = await tree.load_tree(dify_accessor)
    row = next(r for r in rows["/guides"] if r.name == "quickstart")
    data = await read.read(dify_accessor, guide_path, offset, size, row)
    expected = "\n".join(texts).encode()[offset:]
    assert data == expected[:size]
    assert [
        p["page"] for p in await dify_dataset.run.params("GET", SEGMENTS)
    ] == pages

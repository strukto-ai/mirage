from collections.abc import AsyncGenerator, AsyncIterator
from contextlib import aclosing
from typing import Any

from mirage.accessor.dify import DifyAccessor
from mirage.core.dify.client import iter_segment_pages
from mirage.core.hierarchy.probe import file_entry
from mirage.core.slug_tree.fs.read import join_lines
from mirage.core.slug_tree.rows import scalar_string
from mirage.io.stream import slice_stream
from mirage.io.types import materialize
from mirage.types import FileStat, PathSpec


async def read(
    accessor: DifyAccessor,
    path: PathSpec,
    offset: int = 0,
    size: int | None = None,
    entry: FileStat | None = None,
) -> bytes:
    """Read a document, optionally only a byte range of it.

    Offsets count rendered UTF-8 bytes, including segment separators.
    Pull pages only through the end of the requested window.

    Args:
        accessor (DifyAccessor): Dify accessor.
        path (PathSpec): the path to read.
        offset (int): first byte to read.
        size (int | None): how many bytes, or None for the rest.
        entry (FileStat | None): what is at the path.
    """
    if size == 0:
        file_entry(path, entry)
        return b""
    return await materialize(
        slice_stream(read_stream(accessor, path, entry), offset, size)
    )


async def read_stream(
    accessor: DifyAccessor, path: PathSpec, entry: FileStat | None = None
) -> AsyncIterator[bytes]:
    found = file_entry(path, entry)
    document_id = str(found.extra["document_id"])
    async with aclosing(segment_texts(accessor, document_id)) as texts:
        async for chunk in join_lines(texts):
            yield chunk


async def segment_texts(
    accessor: DifyAccessor, document_id: str
) -> AsyncGenerator[str, None]:
    async with aclosing(iter_segment_pages(accessor, document_id)) as pages:
        async for page in pages:
            for segment in page:
                yield segment_text(segment)


def segment_text(segment: dict[str, Any]) -> str:
    return scalar_string(segment.get("content")) or ""

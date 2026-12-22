from collections.abc import AsyncIterator, Awaitable
from dataclasses import dataclass
from typing import Any, Protocol, TypeVar

from mirage.types import Effect as Effect
from mirage.types import FileStat, PathSpec, SearchQuery
from mirage.types import Target as Target
from mirage.types import VfsCall as VfsCall

# An async generator can stream directly. A factory can decline before
# opening a cursor, including after an asynchronous capability check.
T = TypeVar("T")
BatchStream = AsyncIterator[T] | Awaitable[AsyncIterator[T] | None] | None


# A backend may return the updated stat with the write.
WriteResult = FileStat | None


@dataclass(frozen=True, slots=True, kw_only=True)
class ReadDirOptions:
    """Advisory options for a directory provider.

    Providers may ignore these fields. New fields must default to existing
    behavior and be safe for providers to ignore.

    Args:
        limit (int | None): entries the caller can use from this directory,
            including any overflow sentinel. None means no cap was supplied.
        remaining_depth (int): positive bound on useful levels below this
            directory. Its immediate children are at one. At one, no
            additional descendant fetch is requested. A provider may return
            any subset of complete descendant listings as ``DirListing.seeds``.
        stat_children (bool): the walk is requesting the metadata that
            individual child stats would return.
    """

    limit: int | None = None
    remaining_depth: int = 1
    stat_children: bool = False


@dataclass(frozen=True, slots=True)
class FileSearchControls:
    """How to run the search and stream its results.

    Execution limits belong here. They do not change which files can match.
    ``inline_bytes`` is the budget for complete file bodies across the stream.
    Keep yielding paths when it runs out.
    """

    inline_bytes: int


class MountCommandSpec(Protocol):
    """The read-only grammar shared by flat commands and CLI trees."""

    @property
    def name(self) -> str: ...

    @property
    def subcommands(self) -> tuple["MountCommandSpec", ...]: ...


class MountCommand(Protocol):
    """A command or CLI tree a backend hands to the mount for registration."""

    @property
    def spec(self) -> MountCommandSpec: ...


class SearchOp(Protocol):
    """Search a resource; None declines, [] means no results.

    One ``(path, record)`` pair per hit: the hit's virtual path and the
    text record the ``search`` CLI prints. Errors and incomplete
    results must be reported, never treated as misses.
    """

    def __call__(
        self,
        accessor: Any,
        path: PathSpec,
        query: SearchQuery,
        /,
    ) -> Awaitable[list[tuple[str, str]] | None]: ...


class SearchManyOp(Protocol):
    """Search several scopes as one ranked query."""

    def __call__(
        self,
        accessor: Any,
        paths: list[PathSpec],
        query: SearchQuery,
        /,
    ) -> Awaitable[list[tuple[str, str]] | None]: ...


@dataclass(frozen=True, kw_only=True)
class SearchOps:
    """Optional resource search, what the ``search`` CLI asks.

    Args:
        search (SearchOp): the resource's single-scope search callback.
        search_many (SearchManyOp): the batch ranking.
    """

    search: SearchOp
    search_many: SearchManyOp

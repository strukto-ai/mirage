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

from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import AbstractAsyncContextManager
from dataclasses import dataclass, field
from typing import Generic, Literal, NoReturn, Protocol, TypeVar

from mirage.accessor.base import Accessor
from mirage.accessor.responses import FoundPaths
from mirage.cache.context import (
    condition_basis,
    keep_sent,
    stale,
)
from mirage.cache.types import (
    ConditionSupport,
    KnownVersions,
    WriteCondition,
)
from mirage.core.object_store.errors import ConditionLostError
from mirage.errors.types import StaleWriteError
from mirage.io.types import ByteSource
from mirage.types import DirListing, FileStat, PathSpec
from mirage.utils import key_prefix as kp

A = TypeVar("A", bound=Accessor)
C = TypeVar("C")
A_contra = TypeVar("A_contra", bound=Accessor, contravariant=True)


class ReaddirFn(Protocol[A_contra]):
    def __call__(
        self,
        accessor: A_contra,
        path_spec: PathSpec,
        limit: int | None = None,
    ) -> Awaitable[list[FileStat] | DirListing]: ...


class TreeFn(Protocol[A_contra]):
    def __call__(
        self, accessor: A_contra, path: PathSpec, limit: int | None = None
    ) -> Awaitable[dict[str, FileStat] | None]: ...


class WalkFn(Protocol[A_contra]):
    def __call__(
        self, accessor: A_contra, path: PathSpec, limit: int | None = None
    ) -> AsyncIterator[list[tuple[str, FileStat]]]: ...


class StatFn(Protocol[A_contra]):
    def __call__(
        self, accessor: A_contra, path_spec: PathSpec
    ) -> Awaitable[FileStat]: ...


class ExistsFn(Protocol[A_contra]):
    def __call__(
        self, accessor: A_contra, path: PathSpec
    ) -> Awaitable[bool]: ...


class PathFn(Protocol[A_contra]):
    def __call__(
        self, accessor: A_contra, path_spec: PathSpec
    ) -> Awaitable[None]: ...


class CreateFn(Protocol[A_contra]):
    def __call__(
        self, accessor: A_contra, path_spec: PathSpec
    ) -> Awaitable[FileStat | None]: ...


class PairFn(Protocol[A_contra]):
    def __call__(
        self, accessor: A_contra, src_spec: PathSpec, dst_spec: PathSpec
    ) -> Awaitable[None]: ...


class WriteFn(Protocol[A_contra]):
    def __call__(
        self, accessor: A_contra, path_spec: PathSpec, data: ByteSource
    ) -> Awaitable[FileStat | None]: ...


class MkdirFn(Protocol[A_contra]):
    def __call__(
        self, accessor: A_contra, path_spec: PathSpec, parents: bool = ...
    ) -> Awaitable[None]: ...


class TruncateFn(Protocol[A_contra]):
    def __call__(
        self,
        accessor: A_contra,
        path_spec: PathSpec,
        length: int,
        no_create: bool = False,
    ) -> Awaitable[FileStat | None]: ...


@dataclass(frozen=True, slots=True)
class ChildEntry:
    """One entry a driver saw while listing the immediate children of a
    prefix.

    ``marker`` entries carry no name of their own (the zero-byte marker
    keyed at the listed prefix itself, or a key the delimiter listing
    cannot classify); they still prove the prefix holds a key, which is
    what separates an empty directory from a missing one.

    Args:
        key (str): raw backend key, no trailing slash for files and
            directories.
        kind (Literal["f", "d", "marker"]): file, directory, or a key
            that only proves existence.
        size (int | None): file byte size; None when the store did not
            report one.
        modified (str): ISO-8601 mtime; empty when unknown.
        fingerprint (str | None): the file's content identity (ETag,
            revision id), as ``stat`` reports it; None when the listing
            carries none.
        page_prefix (Callable | None): check a slash-terminated sibling
            prefix at or after this row in raw key order. None as the
            answer means the current page cannot settle the prefix.
    """

    key: str
    kind: Literal["f", "d", "marker"]
    size: int | None = None
    modified: str = ""
    fingerprint: str | None = None
    page_prefix: Callable[[str], bool | None] | None = field(
        default=None, compare=False, repr=False
    )


@dataclass(frozen=True, slots=True)
class TreeEntry:
    """One key of a recursive listing, directory markers included.

    Args:
        key (str): raw backend key; a directory marker keeps its
            trailing slash.
        size (int | None): byte size; None when unknown, markers report 0.
        modified (str): ISO-8601 mtime, empty when unknown.
        fingerprint (str | None): the key's content identity, as ``stat``
            reports it; None when the listing carries none.
    """

    key: str
    size: int | None = 0
    modified: str = ""
    fingerprint: str | None = None


@dataclass(frozen=True, slots=True)
class ObjectMeta:
    """What a point lookup of one key returned.

    Args:
        size (int): byte size of the object.
        modified (str | None): ISO-8601 mtime, when the store has one.
        fingerprint (str | None): content identity (ETag, revision id).
        revision (str | None): addressable revision id, when the store
            versions objects.
        extra (dict[str, str]): backend-shaped stat extras, forwarded
            into ``FileStat.extra`` verbatim.
    """

    size: int
    modified: str | None = None
    fingerprint: str | None = None
    revision: str | None = None
    extra: dict[str, str] = field(default_factory=dict)


async def refused(
    path: PathSpec, exc: ConditionLostError, cond: WriteCondition | None
) -> StaleWriteError:
    """The refusal for a one-path op whose condition lost.

    Args:
        path (PathSpec): the path the op wrote.
        exc (ConditionLostError): the store's refusal.
        cond (WriteCondition | None): the condition the op sent.
    """
    return await stale(path, version=condition_basis(cond))


async def keep_all_lost(
    root: PathSpec, key_prefix: str, exc: ConditionLostError
) -> NoReturn:
    """Keep every lost key's version, then raise the walk's later error.

    Args:
        root (PathSpec): the walk's operand, for addressing its keys.
        key_prefix (str): the mount's backend key prefix.
        exc (ConditionLostError): the refusal, carrying ``error``.

    Raises:
        Exception: ``exc.error``.
    """
    assert exc.error is not None
    await keep_lost(root, key_prefix, exc, None)
    raise exc.error


async def keep_walk(
    root: PathSpec, key_prefix: str, exc: ConditionLostError
) -> str:
    """Keep what a walk's refusal measured, and name the key it reports.

    Every lost key but the named one keeps its version; a later error that
    stopped the walk is raised instead, with every version kept.

    Args:
        root (PathSpec): the walk's operand, for addressing its keys.
        key_prefix (str): the mount's backend key prefix.
        exc (ConditionLostError): the store's refusal.

    Returns:
        str: the raw key the refusal names.
    """
    if exc.error is not None:
        await keep_all_lost(root, key_prefix, exc)
    key = exc.keys[0]
    await keep_lost(root, key_prefix, exc, key)
    return key


async def keep_lost(
    root: PathSpec, key_prefix: str, exc: ConditionLostError, skip: str | None
) -> None:
    """Keep the version of each key a walk lost on, except ``skip``.

    A key found gone keeps what the session last saw of it.

    Args:
        root (PathSpec): the walk's operand, for addressing its keys.
        key_prefix (str): the mount's backend key prefix.
        exc (ConditionLostError): the store's refusal.
        skip (str | None): the key the refusal itself names and keeps.
    """
    for key, version in exc.versions.items():
        if key != skip:
            kept = version if isinstance(version, str) else None
            await keep_sent(kp.key_path(root, key_prefix, key), kept)


@dataclass(frozen=True, slots=True)
class ObjectStoreDriver(Generic[A, C]):
    """The native surface of one keyed byte store.

    Everything above this line — readdir,
    stat's probe ladder, find's implicit-directory synthesis, du, and
    the mutation family — derives from
    these primitives in ``mirage.core.object_store``; a backend supplies
    only the raw store calls.

    Directory semantics the primitives must honor: a directory is a key
    prefix, an empty directory is a zero-byte marker object keyed at the
    prefix itself (``key/``) on stores that accept one
    (``markers_supported``), and symlinks or hardlinks do not exist —
    ops that would need them stay unwired, which the dispatcher already
    surfaces as ENOTSUP.

    Args:
        vfs (str): VFS name, used in op records and log lines.
        scope_error (int): listing size above which readdir logs a
            warning.
        key_prefix_of (Callable): mount key prefix from the accessor's
            config ("" when the mount covers the whole store).
        connect (Callable): per-op connection context; a store holding a
            live client on its accessor yields the accessor itself.
        list_children (Callable): one-level listing of a prefix as
            :class:`ChildEntry` items; may repeat directories, the kit
            deduplicates.
        list_subtree (Callable): every key under a directory prefix
            (``"docs/"``, or ``""`` for the whole store), markers
            included, in one recursive listing; never a key outside it,
            such as a sibling sharing the name's first letters
            (``docs-old/``) or a file named like the directory.
        head (Callable): point lookup of one key, None when absent;
            a key the store refuses this caller raises PermissionError,
            which stat and mkdir check against ``probe_prefix``; other
            classification failures propagate.
        get (Callable): full object bytes, None when absent.
        put (Callable): write one object, returning what the store's
            write response said about it, or None when the store's
            write API reports nothing at all (opendal). The meta is
            partial: ``size`` is the bytes written and ``fingerprint``
            is the store's token, spelled exactly as ``head`` spells
            it so the two can be compared; ``modified`` is absent,
            because no store's write response carries one. A response
            without a token can still confirm size. The write factory
            returns these facts as a FileStat for index retention.
            A store error meaning the container is absent
            (``is_not_found``) propagates, and the write factory
            restates it as ENOENT on the path.
        delete_file (Callable): delete one key (every revision on a
            versioned store); silent on a missing key.
        delete_prefix (Callable): delete every key under a prefix.
        probe_prefix (Callable): whether any key sits under a prefix;
            a refused listing raises PermissionError.
        is_not_found (Callable): whether a store error means the key is
            absent.
        move_file (Callable | None): relocate one object; False when the
            source names no object. None when the store has no native
            move — rename stays unwired then, which the dispatcher
            surfaces as ENOTSUP.
        move_prefix (Callable | None): relocate every key under a
            prefix; False when the source prefix holds nothing. None
            follows ``move_file``.
        copy_file (Callable | None): copy one object; False when the
            source names no object, if the store can tell cheaply. None
            when the store has no native copy — copy stays unwired then.
        markers_supported (bool): whether the store accepts the
            zero-byte ``key/`` marker object. False when the store
            refuses one client-side (hf): an empty directory cannot
            exist there, ``make_mkdir`` has nothing to write, and a
            directory exists exactly while it holds a key.
        put_if (Callable | None): ``put`` carrying a write condition; a
            lost one raises :class:`ConditionLostError`. None when the store
            cannot condition a write.
        get_versioned (Callable | None): ``get`` plus the token of the
            bytes returned, for an op that writes back what it read; a
            revision reads that revision.
        copy_if (Callable | None): ``copy_file`` with the destination's
            condition and the source's expected token.
        head_revision (Callable | None): point lookup of one revision of
            a key by the token ``head`` spells, None when it is gone; a
            stat pinned by a snapshot asks this, so a revision the store
            still holds under another name (a trash, a version) answers.
        delete_if (Callable | None): ``delete_file`` with a condition.
        move_file_if (Callable | None): ``move_file`` whose copy and
            delete are both conditioned on the source's version (the one
            given, else the one its own lookup sees), and whose copy
            carries the destination condition.
        move_prefix_if (Callable | None): ``move_prefix`` moving each key
            only if it is still the version the mount saw (``known``), else
            the one listed, onto a destination key the mount holds a
            version for (``dst_known``) only if it is still that version;
            the keys that changed stay where they were and are raised in a
            ConditionLostError, and one changed before its copy keeps every
            source key where it was.
        delete_prefix_if (Callable | None): ``delete_prefix`` deleting
            each key only if it is still the version the mount saw, else
            the one listed.
        found (Callable | None): where the accessor keeps what the running
            command found, so stat and mkdir look at one path once; None
            asks the store every time.
    """

    vfs: str
    scope_error: int
    key_prefix_of: Callable[[A], str]
    connect: Callable[[A], AbstractAsyncContextManager[C]]
    list_children: Callable[[C, str], AsyncIterator[ChildEntry]]
    list_subtree: Callable[[C, str], AsyncIterator[TreeEntry]]
    head: Callable[[C, str], Awaitable[ObjectMeta | None]]
    get: Callable[[C, str], Awaitable[bytes | None]]
    put: Callable[[C, str, bytes], Awaitable[ObjectMeta | None]]
    delete_file: Callable[[C, str], Awaitable[None]]
    delete_prefix: Callable[[C, str], Awaitable[None]]
    probe_prefix: Callable[[C, str], Awaitable[bool]]
    is_not_found: Callable[[Exception], bool]
    move_file: Callable[[C, str, str], Awaitable[bool]] | None = None
    move_prefix: Callable[[C, str, str], Awaitable[bool]] | None = None
    copy_file: Callable[[C, str, str], Awaitable[bool]] | None = None
    head_revision: (
        Callable[[C, str, str], Awaitable[ObjectMeta | None]] | None
    ) = None
    condition_support: ConditionSupport = field(default_factory=dict)
    markers_supported: bool = True
    put_if: (
        Callable[[C, str, bytes, WriteCondition], Awaitable[ObjectMeta | None]]
        | None
    ) = None
    put_stream: (
        Callable[[C, str, ByteSource, WriteCondition], Awaitable[ObjectMeta]]
        | None
    ) = None
    get_versioned: (
        Callable[
            [C, str, str | None], Awaitable[tuple[bytes, str | None] | None]
        ]
        | None
    ) = None
    copy_if: (
        Callable[[C, str, str, WriteCondition], Awaitable[bool]] | None
    ) = None
    delete_if: Callable[[C, str, WriteCondition], Awaitable[None]] | None = (
        None
    )
    move_file_if: (
        Callable[[C, str, str, WriteCondition, str | None], Awaitable[bool]]
        | None
    ) = None
    move_prefix_if: (
        Callable[[C, str, str, KnownVersions, KnownVersions], Awaitable[bool]]
        | None
    ) = None
    delete_prefix_if: (
        Callable[[C, str, KnownVersions], Awaitable[None]] | None
    ) = None
    found: Callable[[A], FoundPaths] | None = None


async def holds_child(
    driver: ObjectStoreDriver[A, C], conn: C, pfx: str
) -> bool:
    """Whether a prefix holds a child, as ``readdir`` would list one.

    The prefix's own marker is no child: it proves only that the
    directory exists, and one made again after a removal is a later
    ``mkdir``, not a key the removal missed. The listing stops at the
    first child.

    Args:
        driver (ObjectStoreDriver): the store's native surface.
        conn (C): the open connection.
        pfx (str): the directory's key prefix, trailing slash included.
    """
    async for child in driver.list_children(conn, pfx):
        if child.kind != "marker":
            return True
    return False

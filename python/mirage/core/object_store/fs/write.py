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

from collections.abc import Awaitable, Callable

from mirage.cache.context import require_supported, write_condition
from mirage.cache.types import (
    ANY_WRITE,
    AnyWrite,
    OwnRead,
    ReplaceRequest,
    WriteCondition,
)
from mirage.core.object_store.driver import (
    A,
    C,
    CreateFn,
    MkdirFn,
    ObjectMeta,
    ObjectStoreDriver,
    StatFn,
    TruncateFn,
    WriteFn,
    refused,
)
from mirage.core.object_store.errors import ConditionLostError
from mirage.core.object_store.fs.stat import make_stat, proves_directory
from mirage.errors.fs import eacces, eexist, enoent, enotdir, enotsup
from mirage.io.stream import close_quietly
from mirage.io.types import ByteSource, materialize
from mirage.observe.context import record, revision_for, start_op
from mirage.types import FileStat, FileType, PathSpec
from mirage.utils import key_prefix as kp
from mirage.utils.filetype import content_type_for_path
from mirage.utils.path import ancestors, norm, parent
from mirage.utils.stat_view import is_dir


def written_stat(path: PathSpec, meta: ObjectMeta | None) -> FileStat | None:
    """Describe only the facts confirmed by a successful object write.

    Args:
        path (PathSpec): the written file.
        meta (ObjectMeta | None): the store's write response.
    """
    if meta is None:
        return None
    return FileStat(
        name=path.mount_path.rstrip("/").rsplit("/", 1)[-1],
        size=meta.size,
        modified=meta.modified,
        type=FileType.FILE,
        content=content_type_for_path(path.mount_path),
        fingerprint=meta.fingerprint,
        revision=meta.revision,
        extra=dict(meta.extra),
    )


async def _put(
    driver: ObjectStoreDriver[A, C],
    conn: C,
    key: str,
    data: bytes,
    path_spec: PathSpec,
    cond: WriteCondition = ANY_WRITE,
) -> ObjectMeta | None:
    """Put one object, translating a missing container to ENOENT.

    The driver primitives speak keys, so a store error for a missing
    repository or bucket names the backend key, and only the factory
    holds the PathSpec the message has to carry.

    Callers stamp ``meta.fingerprint`` on the op record and deliberately
    leave ``meta.revision`` off it. ``capture_fingerprints`` reads a write
    record now, and an entry carrying a revision is pinned by
    ``install_fingerprints`` instead of drift-checked, so on a versioned
    store stamping one here would pin replay to the revision preceding
    this write.

    Args:
        driver (ObjectStoreDriver): the store's native surface.
        conn (C): the open store connection.
        key (str): the prefix-applied object key.
        data (bytes): the object body.
        path_spec (PathSpec): the operand, for the error's virtual path.
        cond (WriteCondition): the settled requirement for this commit.

    Returns:
        ObjectMeta | None: what the store's write response said about the
        object, None when it reports nothing.

    Raises:
        StaleWriteError: the store refused the condition; the object is
            the newer one and the cached copy has been dropped.
    """
    require_supported(
        driver.condition_support, driver.vfs, path_spec, "put", cond
    )
    try:
        if isinstance(cond, AnyWrite):
            return await driver.put(conn, key, data)
        if driver.put_if is None:
            raise enotsup(driver.vfs, "conditional put", path_spec)
        return await driver.put_if(conn, key, data, cond)
    except ConditionLostError as exc:
        raise await refused(path_spec, exc, cond) from exc
    except Exception as exc:
        if driver.is_not_found(exc):
            raise enoent(path_spec) from exc
        raise


def make_replace(
    driver: ObjectStoreDriver[A, C],
) -> Callable[[A, ReplaceRequest], Awaitable[FileStat | None]]:
    """Build a commit that enforces its settled condition before mutation.

    Args:
        driver (ObjectStoreDriver): the backend's native commit surface.
    """

    async def replace(accessor: A, request: ReplaceRequest) -> FileStat | None:
        path_spec, data, cond = request.path, request.body, request.condition
        try:
            require_supported(
                driver.condition_support, driver.vfs, path_spec, "put", cond
            )
            if driver.put_stream is None:
                data = await materialize(data)
            key = kp.apply(
                driver.key_prefix_of(accessor), path_spec.mount_path
            )
            timer = start_op()
            if isinstance(data, bytes):
                async with driver.connect(accessor) as conn:
                    meta = await _put(driver, conn, key, data, path_spec, cond)
                size = len(data)
            else:
                assert driver.put_stream is not None
                async with driver.connect(accessor) as conn:
                    meta = await driver.put_stream(conn, key, data, cond)
                size = meta.size
            record(
                "write",
                path_spec.virtual,
                driver.vfs,
                size,
                timer,
                fingerprint=meta.fingerprint if meta else None,
            )
            return written_stat(path_spec, meta)
        except ConditionLostError as exc:
            raise await refused(path_spec, exc, cond) from exc
        except Exception as exc:
            if driver.is_not_found(exc):
                raise enoent(path_spec) from exc
            raise
        finally:
            await close_quietly(data)

    return replace


def make_write(driver: ObjectStoreDriver[A, C]) -> WriteFn[A]:
    replace = make_replace(driver)

    async def write(
        accessor: A, path_spec: PathSpec, data: ByteSource
    ) -> FileStat | None:
        try:
            cond = await write_condition(path_spec, "put")
        except BaseException:
            await close_quietly(data)
            raise
        return await replace(accessor, ReplaceRequest(path_spec, data, cond))

    return write


def make_create(driver: ObjectStoreDriver[A, C]) -> CreateFn[A]:
    """Build the empty-object create over one driver.

    Args:
        driver (ObjectStoreDriver): the store's native surface.
    """

    async def create(accessor: A, path_spec: PathSpec) -> FileStat | None:
        path = path_spec.mount_path
        key = kp.apply(driver.key_prefix_of(accessor), path)
        cond = await write_condition(path_spec, "put")
        timer = start_op()
        async with driver.connect(accessor) as conn:
            meta = await _put(driver, conn, key, b"", path_spec, cond)
        record(
            "create",
            path_spec.virtual,
            driver.vfs,
            0,
            timer,
            fingerprint=meta.fingerprint if meta else None,
        )
        return written_stat(path_spec, meta)

    return create


def make_truncate(driver: ObjectStoreDriver[A, C]) -> TruncateFn[A]:
    """Build read-slice-pad-rewrite truncation over one driver.

    Args:
        driver (ObjectStoreDriver): the store's native surface.
    """

    async def truncate(
        accessor: A, path_spec: PathSpec, length: int, no_create: bool = False
    ) -> FileStat | None:
        if no_create:
            raise enotsup(driver.vfs, "truncate --no-create", path_spec)
        path = path_spec.mount_path
        key = kp.apply(driver.key_prefix_of(accessor), path)
        timer = start_op()
        async with driver.connect(accessor) as conn:
            if length == 0:
                # Emptying reads nothing, so it carries the agent's version.
                result = b""
                cond = await write_condition(path_spec, "put")
            else:
                own: str | OwnRead | None = None
                if driver.get_versioned is not None:
                    try:
                        got = await driver.get_versioned(
                            conn, key, revision_for(path_spec.virtual)
                        )
                    except FileNotFoundError as exc:
                        raise enoent(path_spec) from exc
                    data, own = (
                        got if got is not None else (None, OwnRead.ABSENT)
                    )
                else:
                    data = await driver.get(conn, key)
                if data is None:
                    data = b""
                    own = OwnRead.ABSENT
                elif own is None:
                    own = OwnRead.UNKNOWN
                result = data[:length].ljust(length, b"\0")
                cond = await write_condition(path_spec, "put", own=own)
            meta = await _put(driver, conn, key, result, path_spec, cond)
        record(
            "truncate",
            path_spec.virtual,
            driver.vfs,
            0,
            timer,
            fingerprint=meta.fingerprint if meta else None,
        )
        return written_stat(path_spec, meta)

    return truncate


async def _row_at(
    stat: StatFn[A], accessor: A, path_spec: PathSpec
) -> FileStat | None:
    """What the store holds at `path_spec`, as a key or a prefix.

    Args:
        stat (StatFn): the store's stat.
        accessor (A): the store's accessor.
        path_spec (PathSpec): the path asked about.
    """
    try:
        return await stat(accessor, path_spec)
    except FileNotFoundError:
        return None


async def _file_above(
    driver: ObjectStoreDriver[A, C],
    accessor: A,
    path_spec: PathSpec,
    parents: bool,
) -> str | None:
    """The outermost ancestor of `path_spec` the store holds as a file.

    A refused ancestor with keys below is a directory, as in stat; one
    with nothing below is EACCES, naming the operand unless ``-p``.

    Args:
        driver (ObjectStoreDriver): the store's native surface.
        accessor (A): the store's accessor.
        path_spec (PathSpec): the directory about to be made.
        parents (bool): ``-p``, which names the ancestor it stops at.
    """
    prefix = driver.key_prefix_of(accessor)
    found = None if driver.found is None else driver.found(accessor)
    async with driver.connect(accessor) as conn:
        for ancestor in ancestors(norm(path_spec.mount_path)):
            key = ancestor.strip("/")
            if found is not None and (
                found.folder(key) or found.look(key) is False
            ):
                continue
            try:
                held = await driver.head(conn, kp.apply(prefix, ancestor))
            except PermissionError as exc:
                named = (
                    kp.mounted_path(path_spec, ancestor)
                    if parents
                    else path_spec
                )
                below = kp.apply_dir(prefix, ancestor)
                if await proves_directory(driver, conn, below, named):
                    continue
                raise eacces(named) from exc
            if held is not None:
                return ancestor
    return None


def make_mkdir(driver: ObjectStoreDriver[A, C]) -> MkdirFn[A]:
    """Build the marker-object mkdir over one driver.

    Args:
        driver (ObjectStoreDriver): the store's native surface.
    """

    look = make_stat(driver)

    async def stat(accessor: A, path_spec: PathSpec) -> FileStat:
        # A folder the command found or made is still there.
        path = path_spec.mount_path.strip("/")
        if driver.found is not None and driver.found(accessor).folder(path):
            return FileStat(
                name=path.rsplit("/", 1)[-1], type=FileType.DIRECTORY
            )
        return await look(accessor, path_spec)

    async def mkdir(
        accessor: A, path_spec: PathSpec, parents: bool = False
    ) -> None:
        row = await _row_at(stat, accessor, path_spec)
        if row is not None and not (parents and is_dir(row)):
            # mkdir(2) refuses a name that exists, file or directory, and
            # `mkdir -p` passes only a directory. Rewriting the marker
            # answered success instead, and only the command builders
            # check first: a guest, FUSE and ws.vfs reach the op directly,
            # the same callers `make_rmdir` protects.
            raise eexist(path_spec)
        if row is None:
            # mkdir(2) makes one directory, under one that exists; only
            # `-p` makes the chain, so a marker under a missing parent
            # answers ENOENT however the caller reached it. A store without
            # markers holds no empty directory, so a parent made a moment
            # ago has no row to find.
            up = parent(norm(path_spec.mount_path))
            orphan = False
            refused: PermissionError | None = None
            if not parents and driver.markers_supported and up != "/":
                try:
                    row_above = await _row_at(
                        stat, accessor, kp.mounted_path(path_spec, up)
                    )
                    orphan = row_above is None
                except PermissionError as exc:
                    # A file above is named first, and a refusal of one in
                    # the name the caller typed.
                    refused = exc
            above = await _file_above(driver, accessor, path_spec, parents)
            if above is not None:
                # A directory cannot sit under a file, and a marker below
                # one made both unreadable. mkdir(2) blames the operand;
                # the walk `-p` makes stops at the file and names it.
                raise enotdir(
                    kp.mounted_path(path_spec, above) if parents else path_spec
                )
            if refused is not None:
                raise refused
            if orphan:
                raise enoent(path_spec)
        if not driver.markers_supported:
            # The store refuses the marker client-side (hf: create_dir is
            # unsupported and a slash-terminated write is IsADirectory),
            # so a directory exists only while it holds a key and mkdir
            # has nothing to write: `mkdir x` then `rmdir x` is ENOENT
            # here but fine on a marker store.
            return
        # Object stores have no real directories. A zero-byte marker keyed
        # at the prefix makes the empty directory visible, and `-p` keys
        # one for every directory of the chain it makes: one only the
        # leaf's marker implies has no time and goes with the leaf.
        made = [path_spec.mount_path]
        if row is None and parents:
            for up in reversed(ancestors(norm(path_spec.mount_path))):
                if (
                    await _row_at(
                        stat, accessor, kp.mounted_path(path_spec, up)
                    )
                    is not None
                ):
                    break
                made.append(up)
        prefix = driver.key_prefix_of(accessor)
        pfx = kp.apply_dir(prefix, path_spec.mount_path)
        found = None if driver.found is None else driver.found(accessor)
        keep = None if found is None else found.collector()
        # A slashed name was looked up as a folder alone: a file of the name
        # without the slash may stand beside it.
        unproven = (
            path_spec.mount_path
            if kp.raw_path_of(path_spec).endswith("/")
            else None
        )
        if pfx:
            async with driver.connect(accessor) as conn:
                # `-p` on a directory that holds its marker leaves the
                # marker as it is: a rewrite replaces its metadata and,
                # in a versioned bucket, adds a version. A directory
                # only a key below implies still gets one.
                marked = (
                    row is not None
                    and await driver.head(conn, pfx) is not None
                )
                for path in reversed(made):
                    if not marked:
                        await driver.put(conn, kp.apply_dir(prefix, path), b"")
                        if keep is not None and path != unproven:
                            keep(path.strip("/"), True)
                    if found is not None:
                        found.made(path.strip("/"))

    return mkdir

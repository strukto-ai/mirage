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

import heapq
import itertools
import logging
from collections.abc import AsyncIterator, Callable
from functools import partial

from mirage.core.object_store.driver import (
    A,
    C,
    ObjectStoreDriver,
    ReaddirFn,
    TreeEntry,
    TreeFn,
    WalkFn,
)
from mirage.core.object_store.fs.stat import proves_directory
from mirage.errors.fs import eacces, enotsup, listing_error
from mirage.types import DirListing, FileStat, FileType, PathSpec
from mirage.utils import key_prefix as kp
from mirage.utils.filetype import content_type_for_path
from mirage.utils.key_prefix import raw_path_of

logger = logging.getLogger(__name__)


async def _probe_file(
    driver: ObjectStoreDriver[A, C],
    conn: C,
    kpfx: str,
    named: PathSpec,
    key: str,
) -> bool:
    try:
        return await driver.head(conn, kp.apply(kpfx, key)) is not None
    except PermissionError as exc:
        raise eacces(named) from exc


async def _probe_dir(
    driver: ObjectStoreDriver[A, C],
    conn: C,
    kpfx: str,
    named: PathSpec,
    key: str,
    page_prefix: Callable[[str], bool | None] | None = None,
) -> bool:
    prefix = kp.apply_dir(kpfx, key)
    if page_prefix is not None:
        known = page_prefix(prefix)
        if known is not None:
            return known
    return await proves_directory(driver, conn, prefix, named)


def _late_dirs(last: str, reached: str) -> list[str]:
    """Prefixes of the last sibling whose slash can still follow the
    listing cursor. Stop at two: a single prefix can be probed, but for
    multiple prefixes we scan through the shortest one's slash instead.

    Args:
        last (str): greatest sibling kept.
        reached (str): first key beyond the cutoff.
    """
    late = []
    for at in range(last.rfind("/") + 2, len(last)):
        if last[at] < "/" and reached <= last[:at] + "/":
            late.append(last[:at])
            if len(late) == 2:
                break
    return late


def make_readdir(
    driver: ObjectStoreDriver[A, C], *, prefer_objects: bool = False
) -> ReaddirFn[A]:
    """Build a prefix listing over one driver.

    Args:
        driver (ObjectStoreDriver): the store's native surface.
        prefer_objects (bool): resolve a name that is both an object and
            a prefix as an unslashed child stat would.
    """

    async def readdir(
        accessor: A, path_spec: PathSpec, limit: int | None = None
    ) -> list[FileStat] | DirListing:
        # When called from resolve_glob with a pattern (e.g. *.txt),
        # use path.directory for the listing. Direct callers (ls, ops)
        # pass pattern=None so path.virtual is used. The store lists in
        # key order, so a walk's limit stops it at the first names, once
        # it has listed past where a kept file could still prove a
        # directory (``b`` then ``b/``) or a later revision.
        path = raw_path_of(path_spec.dir if path_spec.pattern else path_spec)
        kpfx = driver.key_prefix_of(accessor)
        pfx = kp.apply_dir(kpfx, path)
        names: set[str] = set()
        dir_keys: set[str] = set()
        sizes: dict[str, int | None] = {}
        times: dict[str, str] = {}
        prints: dict[str, str | None] = {}
        saw_key = False
        cut = False
        past: str | None = None
        scan_to: str | None = None
        last = ""
        async with driver.connect(accessor) as conn:
            async for child in driver.list_children(conn, pfx):
                saw_key = True
                if child.kind == "marker":
                    continue
                key = "/" + kp.strip(kpfx, child.key)
                if past is not None:
                    reached = key + "/" if child.kind == "d" else key
                    if reached > past:
                        late = _late_dirs(last, reached)
                        cut = True
                        if not late:
                            break
                        folder = late[0]
                        if len(late) == 1:
                            try:
                                if reached == folder + "/" or await _probe_dir(
                                    driver,
                                    conn,
                                    kpfx,
                                    path_spec,
                                    folder,
                                    child.page_prefix,
                                ):
                                    names.add(folder)
                                    dir_keys.add(folder)
                                break
                            except PermissionError as exc:
                                logger.debug(
                                    "probe refused, continuing listing: %s",
                                    exc,
                                )
                        scan_to = folder
                        past = folder + "/"
                    if key not in names:
                        cut = True
                        if child.kind != "d" or key > last:
                            continue
                names.add(key)
                if child.kind == "d":
                    dir_keys.add(key)
                    if key == scan_to:
                        break
                else:
                    sizes[key] = child.size
                    times[key] = child.modified
                    prints[key] = child.fingerprint
                if past is None and limit is not None and len(names) >= limit:
                    last = max(names)
                    past = max(
                        (k + "/" for k in names if k not in dir_keys),
                        default="",
                    )
            if not saw_key and path.strip("/"):
                # An empty directory is a zero-byte marker object keyed at
                # the prefix itself, so a prefix holding no key at all --
                # not even that marker -- is a path the store does not
                # have. Without this, `ls` on a missing path rendered an
                # empty directory and exited 0 where every real filesystem
                # reports ENOENT. The mount root is exempt: it exists
                # because it is mounted.
                raise await listing_error(
                    path_spec,
                    path,
                    partial(_probe_file, driver, conn, kpfx, path_spec),
                    partial(_probe_dir, driver, conn, kpfx, path_spec),
                )
        listed = sorted(names)
        if limit is not None:
            del listed[limit:]
        if len(names) > driver.scope_error:
            logger.warning(
                "%s readdir: %s returned %d entries (limit %d)",
                driver.vfs,
                path_spec.virtual,
                len(listed),
                driver.scope_error,
            )
        rows = []
        for key in listed:
            name = key.rsplit("/", 1)[-1]
            # Listings prefer prefixes. An unslashed stat prefers the
            # exact object, whose presence the same listing proves.
            if key in dir_keys and not (prefer_objects and key in sizes):
                rows.append(FileStat(name=name, type=FileType.DIRECTORY))
            else:
                rows.append(
                    _file_row(
                        name, sizes.get(key), times.get(key), prints.get(key)
                    )
                )
        return DirListing(rows, partial=True) if cut else rows

    return readdir


async def collect_tree_entries(
    driver: ObjectStoreDriver[A, C],
    accessor: A,
    path: PathSpec,
    limit: int | None = None,
) -> list[TreeEntry] | None:
    """Every key under a directory, in one recursive listing.

    The rows are every key under the directory's prefix, as
    ``list_subtree`` gives them, markers included; None once the listing
    passes ``limit`` keys, before it pages further.

    Args:
        driver (ObjectStoreDriver): backend primitives.
        accessor (Accessor): backend connection configuration.
        path (PathSpec): operand root.
        limit (int | None): the most keys a walk can still use.
    """
    prefix = kp.apply_dir(driver.key_prefix_of(accessor), path.mount_path)
    rows: list[TreeEntry] = []
    async with driver.connect(accessor) as conn:
        async for entry in driver.list_subtree(conn, prefix):
            rows.append(entry)
            if limit is not None and len(rows) > limit:
                return None
    return rows


def _file_row(
    name: str, size: int | None, modified: str | None, fingerprint: str | None
) -> FileStat:
    """A listed file's row: the size, time and fingerprint the listing
    gives, and the content type its name implies.

    Args:
        name (str): the file's name.
        size (int | None): its size; None when the listing has none.
        modified (str | None): its ISO-8601 time; empty or None for none.
        fingerprint (str | None): its content identity; None for none.
    """
    return FileStat(
        name=name,
        size=size,
        modified=modified or None,
        fingerprint=fingerprint,
        type=FileType.FILE,
        content=content_type_for_path(name),
    )


def _root_row(path: PathSpec) -> FileStat:
    """The listed directory's own row, under ``""``: its name alone.

    Args:
        path (PathSpec): the directory.
    """
    name = path.mount_path.rstrip("/").rsplit("/", 1)[-1] or "/"
    return FileStat(name=name, type=FileType.DIRECTORY)


def make_read_tree(driver: ObjectStoreDriver[A, C]) -> TreeFn[A]:
    """Build ``read_tree`` over one driver: one recursive listing.

    Args:
        driver (ObjectStoreDriver): the store's native surface.
    """

    async def read_tree(
        accessor: A, path: PathSpec, limit: int | None = None
    ) -> dict[str, FileStat] | None:
        """Every key under ``path`` as the walk's readdir and stat see it,
        and the directory itself under ``""``.

        A file stats as a listing gives it (its size, time and content
        type); a directory, a marker or a key prefix
        alike, carries nothing but its name. A marker for ``path``
        itself names no entry. None, so the walk's readdir and stat
        answer instead, when nothing is under the prefix, when a row has
        no size, when a key has an empty segment, and when one name is
        both a file and a prefix, which a readdir lists as a directory;
        and None for a subtree of more than ``limit`` keys.

        Args:
            accessor (Accessor): backend accessor.
            path (PathSpec): the directory.
            limit (int | None): the most entries a walk can still keep.
        """
        rows = await collect_tree_entries(driver, accessor, path, limit)
        if not rows:
            return None
        prefix = kp.apply_dir(driver.key_prefix_of(accessor), path.mount_path)
        found: dict[str, FileStat] = {}
        dirs: set[str] = set()
        for row in rows:
            rel = row.key[len(prefix) :]
            is_dir = rel.endswith("/")
            rel = rel.rstrip("/")
            if not rel:
                continue
            parts = rel.split("/")
            if "" in parts or (not is_dir and row.size is None):
                return None
            dirs.update(
                "/".join(parts[:depth]) for depth in range(1, len(parts))
            )
            if is_dir:
                dirs.add(rel)
                continue
            found[rel] = _file_row(
                parts[-1], row.size, row.modified, row.fingerprint
            )
        if not dirs.isdisjoint(found):
            return None
        for rel in dirs:
            found[rel] = FileStat(
                name=rel.rsplit("/", 1)[-1], type=FileType.DIRECTORY
            )
        found[""] = _root_row(path)
        return found

    return read_tree


def walk_key(rel: str) -> str:
    """The order a walk visits a subtree's entries in, a directory's names
    sorted and each directory's own entries right after it: the byte
    order of the names with ``/`` before every other byte.

    Args:
        rel (str): an entry's path below the walk's root.
    """
    return rel.replace("/", "\0")


def _settles_at(rel: str, is_dir: bool) -> str:
    """The key a listing in byte order must reach before an entry takes
    its place in a walk's order: past every key that could still sort
    ahead of it once ``/`` sorts first (``a/`` keys come after ``a.txt``
    but walk before it), and, for a file, past every key it could prefix,
    which would make its name a directory, as a readdir lists it.
    A separator in place of the first character of a segment would
    create an empty name. It cannot move a sibling ahead of this one.

    Args:
        rel (str): the entry's path below the walk's root.
        is_dir (bool): the entry is a directory.
    """
    cut = next(
        (
            at
            for at, char in enumerate(rel)
            if char < "/" and at and rel[at - 1] != "/"
        ),
        None,
    )
    if cut is not None:
        return rel[:cut] + "0"
    return rel if is_dir else rel + "0"


def walk_boundary(size: int) -> Callable[[str], bool]:
    """End a batch every `size` buffered descendants of any open level.

    The cursor consumes a level's own children immediately. Its buffered
    count is the number of rows sent since it opened minus those children.
    Keep the offset for each level modulo the batch size.

    Args:
        size (int): rows in a full batch, a divisor of the walk lookahead.
    """
    ancestors: list[int] = []
    sent = current = 0

    def boundary(rel: str) -> bool:
        nonlocal sent, current
        depth = rel.count("/")
        while depth > len(ancestors):
            ancestors.append(current)
            current = sent
        if depth < len(ancestors):
            current = ancestors[depth]
            del ancestors[depth:]
        current = (current + 1) % size
        sent = (sent + 1) % size
        return sent in ancestors

    return boundary


def make_walk_tree(driver: ObjectStoreDriver[A, C]) -> WalkFn[A]:
    """Build ``walk_tree`` over one driver: the recursive listing
    ``read_tree`` takes, handed on as its pages arrive, in a walk's order.

    Args:
        driver (ObjectStoreDriver): the store's native surface.
    """

    async def walk_tree(
        accessor: A, path: PathSpec, limit: int | None = None
    ) -> AsyncIterator[list[tuple[str, FileStat]]]:
        """Every entry under ``path``, keyed below it, in a walk's order
        (``walk_key``), a batch at a time as the listing goes, so a walk
        that stops early lists no further. Rows are ``read_tree``'s: a
        file as the listing gives it, a directory, a marker or a key
        prefix alike by its name. A name that is both a file and a prefix
        is the directory a readdir lists; a key with an empty segment
        names no entry, though the segments before it name directories,
        as a readdir lists them. A listing read to its end that
        holds neither, nor a file of no size, and names at least the
        directory's marker ends with the directory's own row under
        ``""``, as ``read_tree`` answers it: that row vouches for the
        walk as a whole read, which the mount keeps.

        A run of keys sharing a prefix can delay the first settled row
        until the end. Decline at the key budget so a capped walk can
        finish by level without taking an unbounded read.

        Args:
            accessor (Accessor): backend accessor.
            path (PathSpec): the directory.
            limit (int | None): maximum keys before falling back.
        """
        prefix = kp.apply_dir(driver.key_prefix_of(accessor), path.mount_path)
        dirs: set[str] = set()
        files: dict[str, FileStat] = {}
        held: list[tuple[str, str, int, str, FileStat]] = []
        placed = itertools.count()
        listed = False
        whole = True

        def place(rel: str, row: FileStat, is_dir: bool) -> None:
            heapq.heappush(
                held,
                (
                    walk_key(rel),
                    _settles_at(rel, is_dir),
                    next(placed),
                    rel,
                    row,
                ),
            )

        def directory(rel: str) -> None:
            nonlocal whole
            if rel in dirs:
                return
            if files.pop(rel, None) is not None:
                whole = False
            dirs.add(rel)
            name = rel.rsplit("/", 1)[-1]
            place(rel, FileStat(name=name, type=FileType.DIRECTORY), True)

        batch_size = 128
        batch: list[tuple[str, FileStat]] = []
        boundary = walk_boundary(batch_size) if limit is not None else None

        def settle(reached: str | None) -> bool:
            while held and (reached is None or held[0][1] <= reached):
                _, _, _, rel, row = heapq.heappop(held)
                if row.type is FileType.FILE and files.get(rel) is not row:
                    continue
                files.pop(rel, None)
                batch.append((rel, row))
                split = boundary is not None and boundary(rel)
                if split or len(batch) == batch_size:
                    return True
            return limit is None and bool(batch)

        absent: str | None = None

        async def siblings(conn: C, key: str) -> bool:
            if not files or len(held) != len(files):
                return False
            folder = key[: key.rfind("/") + 1]
            if not all(
                rel[: rel.rfind("/") + 1] == folder and key > rel + "/"
                for rel in files
            ):
                return False
            late = _late_dirs(max(files), key)
            if len(late) != 1:
                return not late
            return late[0] == absent or not await proves_directory(
                driver, conn, prefix + late[0] + "/", path
            )

        async with driver.connect(accessor) as conn:
            async for entry in driver.list_subtree(conn, prefix):
                key = entry.key[len(prefix) :]
                if limit is not None:
                    if limit <= 0:
                        if await siblings(conn, key):
                            while settle(None):
                                yield batch
                                batch = []
                        if batch:
                            yield batch
                        raise enotsup(driver.vfs, "walk_tree", path)
                    limit -= 1
                listed = True
                rel = key.rstrip("/")
                parts = rel.split("/")
                if not rel:
                    continue
                parents = parts.index("") if "" in parts else len(parts) - 1
                for depth in range(1, parents + 1):
                    directory("/".join(parts[:depth]))
                if parents < len(parts) - 1:
                    whole = False
                elif key.endswith("/"):
                    directory(rel)
                elif rel in dirs:
                    whole = False
                else:
                    whole = whole and entry.size is not None
                    row = _file_row(
                        parts[-1],
                        entry.size,
                        entry.modified,
                        entry.fingerprint,
                    )
                    files[rel] = row
                    place(rel, row, False)
                while settle(key):
                    yield batch
                    batch = []
                # Check a stalled run once, before spending the whole
                # budget on pages a level listing would have to reread.
                if (
                    limit is not None
                    and len(held) >= batch_size
                    and limit <= len(held) <= limit + 1
                    and absent is None
                ):
                    late = _late_dirs(rel, key)
                    if late:
                        absent = late[0]
                        if await proves_directory(
                            driver, conn, prefix + absent + "/", path
                        ):
                            raise enotsup(driver.vfs, "walk_tree", path)
        while settle(None):
            yield batch
            batch = []
        if batch:
            yield batch
        if listed and whole:
            yield [("", _root_row(path))]

    return walk_tree

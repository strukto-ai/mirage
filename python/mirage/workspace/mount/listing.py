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

from collections.abc import AsyncIterator, Awaitable, Callable, Iterator
from functools import partial

from mirage.cache.index.store import IndexCacheStore
from mirage.cache.index.view import IndexView
from mirage.cache.index.warm import entry_or_warm
from mirage.core.object_store.fs.readdir import walk_boundary, walk_key
from mirage.errors.types import WalkDeclinedError
from mirage.io.stream import close_quietly
from mirage.types import DirListing, FileStat, FileType, PathSpec
from mirage.workspace.planner.constants import WALK_ROWS


def index_key(prefix: str, path: PathSpec) -> str:
    """The key a mount keeps ``path`` under in its index: the virtual
    path, the mount root spelled without its slash.

    A glob word is keyed as the directory it lists.

    Args:
        prefix (str): the mount prefix, with its trailing slash.
        path (PathSpec): the path, keyed below the mount.
    """
    root = prefix.rstrip("/")
    key = (path.dir if path.pattern else path).vfs_path.strip("/")
    return f"{root}/{key}" if key else root or "/"


def folder_of(key: str) -> str:
    """The key of the directory holding ``key``; the root holds itself.

    Args:
        key (str): an index key.
    """
    return key.rsplit("/", 1)[0] or "/"


async def beyond_window(index: IndexCacheStore, key: str) -> bool:
    """Whether ``key``'s folder holds a window that does not name it.

    A window shows everything to show but proves nothing absent: a day
    it does not list may still be there, and only the backend says.

    Args:
        index (IndexCacheStore): the mount's index.
        key (str): the path's key, below the mount root.
    """
    listing = await index.list_dir(folder_of(key), key)
    return (
        listing.window
        and listing.entries is not None
        and key not in listing.entries
    )


async def keep_listing(
    index: IndexCacheStore,
    key: str,
    listed: list[FileStat] | DirListing,
    refill: str | None = None,
    fetched: dict[str, FileStat | None] | None = None,
    seeds_current: Callable[[], bool] | None = None,
) -> list[str]:
    """Keep what a backend listed, and answer the children's paths.

    A plain list is the directory's whole listing. A ``DirListing``
    may also prove descendant listings (``seeds``), be a view rather
    than the whole directory (``partial``), or prove nothing absent
    (``window``); each is kept for what it proves, and a seed at the
    version its listing was read at.

    Args:
        index (IndexCacheStore): the mount's index.
        key (str): the listed directory's key.
        listed (list[FileStat] | DirListing): the backend's answer.
        refill (str | None): token taken before the fetch; None keeps
            the listing unconditionally.
        fetched (dict[str, FileStat | None] | None): keys a lookup asks
            about; a rejected listing fills the rows it names and, when
            complete, drops the keys it proves absent.
        seeds_current (Callable[[], bool] | None): whether the mount's
            mutation generation still agrees with the seed fetch.
    """
    listing = listed if isinstance(listed, DirListing) else DirListing(listed)
    accepted = await publish_listing(
        index, key, listing, refill, seeds_current
    )
    stem = "" if key == "/" else key
    if not accepted and fetched is not None:
        named = {f"{stem}/{row.name}": row for row in listing.entries}
        complete = not listing.partial and not listing.window
        for child in list(fetched):
            if child in named:
                fetched[child] = named[child]
            elif complete:
                del fetched[child]
    return [f"{stem}/{row.name}" for row in listing.entries]


async def publish_listing(
    index: IndexCacheStore,
    key: str,
    listing: DirListing,
    refill: str | None,
    seeds_current: Callable[[], bool] | None,
) -> bool:
    """Publish a listing and its seeds, returning False if the fetch was retired.

    Args:
        index (IndexCacheStore): the mount's index.
        key (str): the listed directory's key.
        listing (DirListing): the rows returned by the backend.
        refill (str | None): the token captured before the fetch.
        seeds_current (Callable[[], bool] | None): whether the mount generation
            still agrees with the seed fetch.
    """
    rows: list[tuple[str, FileStat]] = [
        (row.name, row) for row in listing.entries
    ]
    if refill is not None:
        accepted = await index.refill_dir(
            key,
            rows,
            refill,
            partial=listing.partial,
            window=listing.window,
            version=listing.version,
        )
        if accepted is None:
            return False
    elif listing.partial:
        await index.set_partial_dir(key, rows)
    else:
        await index.set_dir(
            key, rows, window=listing.window, version=listing.version
        )
    stem = "" if key == "/" else key
    refill_seed = (
        partial(index.refill_dir, current=seeds_current)
        if isinstance(index, IndexView)
        else index.refill_dir
    )
    for relative, children in listing.seeds.items():
        if seeds_current is not None and not seeds_current():
            break
        seeded: list[tuple[str, FileStat]] = [
            (row.name, row) for row in children
        ]
        folder = f"{stem}/{relative.strip('/')}"
        if refill is not None:
            await refill_seed(
                folder,
                seeded,
                refill,
                window=listing.window,
                version=listing.version,
            )
        else:
            await index.set_dir(
                folder, seeded, window=listing.window, version=listing.version
            )
    return True


async def unproven_miss(index: IndexCacheStore, key: str) -> bool:
    """Whether the stored listing of the path's folder leaves it out
    without proving it absent: a complete listing the running command
    did not fetch, which another client may have added the name to
    since.

    Args:
        index (IndexCacheStore): the mount's index.
        key (str): the path's key, below the mount root.
    """
    folder = folder_of(key)
    listing = await index.list_dir(folder, key)
    return (
        listing.entries is not None
        and not listing.window
        and key not in listing.entries
        and not index.listed_this_command(folder)
    )


async def entry_at(
    index: IndexCacheStore,
    key: str,
    warm: Callable[[], Awaitable[list[str]]] | None,
) -> FileStat | None:
    """What is at ``key``, as its parent's listing names it, listing the
    parent through ``warm`` when no listing proves it; None when nothing
    is there.

    Args:
        index (IndexCacheStore): the mount's index.
        key (str): the path's key, below the mount root, which no
            listing names.
        warm (Callable[[], Awaitable[list[str]]] | None): lists the parent
            directory into the index; None to answer from the index alone.
    """
    row = await entry_or_warm(index, key, warm)
    return row if isinstance(row, FileStat) else None


async def keep_tree(
    index: IndexCacheStore,
    key: str,
    tree: dict[str, FileStat],
    refill: str | None = None,
) -> None:
    """Keep a subtree read as the listings it proves.

    A subtree read names everything below the directory, so it is a
    complete listing of the directory and of each directory below it.
    The directory's own stat, which a read may name under ``""``, is
    kept where a stat of it finds it. A folder whose listing is live
    keeps it: one that landed while the read ran may be newer than the
    read, and replacing it would report its newer children gone.

    Args:
        index (IndexCacheStore): the mount's index.
        key (str): the directory's key.
        tree (dict[str, FileStat]): the read, keyed below ``key``.
    """
    listings: dict[str, list[FileStat]] = {"": []}
    for relative in sorted(tree):
        if relative:
            _add_row(listings, relative, tree[relative])
    await _keep_listings(index, key, listings, tree.get(""), refill)


def _add_row(
    listings: dict[str, list[FileStat]], relative: str, row: FileStat
) -> None:
    folder = relative.rpartition("/")[0]
    children = listings.setdefault(folder, [])
    if children and children[-1].name == row.name:
        children[-1] = row
    else:
        children.append(row)
    if row.type is FileType.DIRECTORY:
        listings.setdefault(relative, [])


async def _keep_listings(
    index: IndexCacheStore,
    key: str,
    listings: dict[str, list[FileStat]],
    root: FileStat | None,
    refill: str | None,
) -> None:
    if root is not None:
        await index.put(key, root)
    base = "" if key == "/" else key
    for relative, entries in listings.items():
        folder = f"{base}/{relative}" if relative else key
        if (await index.list_dir(folder)).entries is None:
            rows = [(row.name, row) for row in entries]
            if refill is None:
                await index.set_dir(folder, rows)
            else:
                await index.refill_dir(folder, rows, refill)


async def stored_prefix(
    index: IndexCacheStore, key: str, limit: int
) -> AsyncIterator[list[tuple[str, FileStat]]]:
    """Stream a bounded prefix of a cached tree in depth-first order.

    Count pending siblings against the same limit as emitted rows. A cut
    level cannot prove any later sibling. Decline at the end so a caller
    needing more falls back to listing its current directory.

    Args:
        index (IndexCacheStore): the mount's index.
        key (str): the directory to open.
        limit (int): the walk's remaining listing budget.
    """
    pending: list[tuple[str, Iterator[tuple[str, FileStat]]]] = []
    boundary = walk_boundary(WALK_ROWS)
    batch = []
    folder = ""
    while limit > 0:
        children = await index.stored_tree(
            key.rstrip("/") + "/" + folder if folder else key,
            limit,
            level=True,
        )
        if children is None:
            break
        limit -= len(children)
        if not limit:
            pending.clear()
        pending.append(
            (folder + "/" if folder else "", iter(children.items()))
        )
        while pending:
            base, entries = pending[-1]
            pair = next(entries, None)
            if pair is None:
                pending.pop()
                continue
            name, row = pair
            rel = base + name
            batch.append((rel, row))
            if boundary(rel) or len(batch) == WALK_ROWS:
                yield batch
                batch = []
            if row.type == FileType.DIRECTORY:
                folder = rel
                break
        else:
            break
    if batch:
        yield batch
    raise WalkDeclinedError("cached walk prefix exhausted")


async def stored_walk(
    tree: dict[str, FileStat],
) -> AsyncIterator[list[tuple[str, FileStat]]]:
    """A subtree read the index keeps, handed on as ``walk_tree`` hands on
    a listing: in a walk's order, the directory's own row last.

    Args:
        tree (dict[str, FileStat]): the kept read, keyed below its
            directory.
    """
    names = sorted((rel for rel in tree if rel), key=walk_key)
    if len(names) <= WALK_ROWS:
        batch = [(rel, tree[rel]) for rel in names]
    else:
        boundary = walk_boundary(WALK_ROWS)
        batch = []
        for rel in names:
            batch.append((rel, tree[rel]))
            if boundary(rel) or len(batch) == WALK_ROWS:
                yield batch
                batch = []
    if batch:
        yield batch
    yield [("", FileStat(name="", type=FileType.DIRECTORY))]


async def kept_walk(
    index: IndexCacheStore,
    key: str,
    batches: AsyncIterator[list[tuple[str, FileStat]]],
    refill: str | None = None,
) -> AsyncIterator[list[tuple[str, FileStat]]]:
    """A streamed subtree read handed on as it comes, and kept as the
    listings it proves (``keep_tree``) once its backend vouched for it
    as a whole read: its last row is the directory's own, under ``""``,
    as a ``read_tree`` answer names it.

    Args:
        index (IndexCacheStore): the mount's index.
        key (str): the directory's key.
        batches (AsyncIterator[list[tuple[str, FileStat]]]): the read.
        refill (str | None): the index's refill token, taken before the
            read began.
    """
    # Siblings already arrive in name order. Keep just their rows until
    # the last batch proves the read complete, without a second tree map.
    listings: dict[str, list[FileStat]] = {"": []}
    root = None
    try:
        async for batch in batches:
            for relative, row in batch:
                if relative:
                    _add_row(listings, relative, row)
                else:
                    root = row
            yield batch
    finally:
        await close_quietly(batches)
    if root is not None:
        await _keep_listings(index, key, listings, root, refill)

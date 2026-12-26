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

import asyncio
from bisect import bisect_left
from collections.abc import Iterable, Iterator, Sequence
from io import BytesIO
from os.path import commonprefix

from dulwich.config import ConfigFile
from dulwich.objects import Blob, Commit, ObjectID, object_class
from dulwich.refs import RefsContainer
from dulwich.repo import BaseRepo

from mirage.commands.cli.builtin.git.constants import FANOUT_LEN
from mirage.commands.cli.builtin.git.format import FULL_SHA
from mirage.commands.cli.builtin.git.io import read_optional
from mirage.commands.cli.builtin.git.objects import (
    VfsObjectStore,
    load_object_store,
)
from mirage.commands.cli.builtin.git.refs import load_refs
from mirage.commands.cli.builtin.git.types import RefObject, RepoLocation
from mirage.commands.cli.builtin.git.util import (
    VALUE_ESCAPES,
    git_bool,
    multivar,
)
from mirage.shell.bytes import decode_text
from mirage.workspace.files import Files

# The id no object has, which a missing side of a change prints.
_NULL_OID = "0" * FULL_SHA


class Repo(BaseRepo):
    """A repository opened from a mount: dulwich's ``BaseRepo`` and the
    planes a resolution reaching past the object store needs.

    The working tree and the index are read through the dispatcher, on
    the loop serving the mount, from the worker thread a resolution runs
    on.

    Args:
        store (VfsObjectStore): the object database.
        refs (RefsContainer): every ref, as load_refs reads them.
        vfs (Files): the session's files.
        location (RepoLocation): the discovered repository.
        loop (asyncio.AbstractEventLoop): the loop serving the mount.
        ambiguous (list[str] | None): where resolving a name two refs
            answer to puts git's ``refname is ambiguous`` warning, for
            the verb to print ahead of its own stderr; None when
            ``core.warnAmbiguousRefs`` is off or nothing collects them.

    Attributes:
        places (dict[bytes, str]): where this command found each tree
            and blob it was shown, repository-relative (``seen``).
        guarded (bool | None): whether a hide or a rule could cover
            anything in the working tree for the running command, once
            asked (``seen.guarded``).
        named (dict[str, str]): the place each operand's own path gave
            the object it names (``seen.place_named``).
        sealed (dict[bytes, str]): blobs this command listed only at
            places a rule keeps from it, each with the first such place.
        free (set[bytes]): blobs it listed where it may read them.
        seen (dict[bytes, list[str]]): every place the shared history
            walk has sighted each object at so far (``seen._find``).
        sightings (Iterator | None): that walk, resumed by each lookup.
    """

    def __init__(
        self,
        store: VfsObjectStore,
        refs: RefsContainer,
        vfs: Files,
        location: RepoLocation,
        loop: asyncio.AbstractEventLoop,
        ambiguous: list[str] | None,
    ) -> None:
        super().__init__(store, refs)
        self._shallow = store.shallow
        self.dispatch = vfs
        self.location = location
        self.loop = loop
        self.ambiguous = ambiguous
        self.places: dict[bytes, str] = {}
        self.guarded: bool | None = None
        self.named: dict[str, str] = {}
        self.sealed: dict[bytes, str] = {}
        self.free: set[bytes] = set()
        self.seen: dict[bytes, list[str]] = {}
        self.sightings: Iterator[tuple[bytes, str]] | None = None

    def get_shallow(self) -> set[ObjectID]:
        """The commits ``.git/shallow`` lists, as the store read them."""
        return {ObjectID(oid) for oid in self._shallow}


async def open_repo(
    vfs: Files,
    location: RepoLocation,
    ambiguous: list[str] | None = None,
) -> Repo:
    """Open a repository living in a mount as a dulwich repository.

    This is the async-to-sync boundary the whole design turns on. Every
    byte is fetched here, through the dispatcher; what comes back is an
    ordinary `BaseRepo`, so dulwich's own algorithms (the history
    walker, tree diff, three-way merge) run against a mount without ever
    learning that one exists. `BaseRepo` is the pluggable half of
    dulwich: `Repo` is the one that insists on a real filesystem.

    No working tree and no index are attached. Those are the parts
    dulwich hardwires to disk, and the parts mirage has to own.

    Objects come from the common directory and refs from both: a linked
    worktree shares the object database and the branches of the
    repository it was cut from, and owns only HEAD and whatever refs
    are per-checkout.

    Args:
        vfs (Files): the session's files.
        location (RepoLocation): the discovered repository.
        ambiguous (list[str] | None): where ambiguity warnings go, None
            for nowhere.
    """
    store = await load_object_store(vfs, location.commondir)
    refs = await load_refs(vfs, location.gitdir, location.commondir)
    return Repo(
        store, refs, vfs, location, asyncio.get_running_loop(), ambiguous
    )


def raw_object(repo: BaseRepo, oid: str) -> RefObject:
    """Read an object's type and raw bytes without parsing its content.

    Args:
        repo (BaseRepo): the opened repository.
        oid (str): the hex object id.
    """
    kind, raw = repo.object_store.get_raw(ObjectID(oid.encode()))
    cls = object_class(kind)
    return RefObject(
        oid=oid,
        type=cls.type_name.decode() if cls is not None else "",
        raw=raw,
    )


def read_blob_bytes(repo: BaseRepo, sha: bytes) -> bytes:
    """One blob's bytes, read off the event loop as its entry is written.

    Reading a single blob at a time bounds the memory used to check
    out a clone.

    Args:
        repo (BaseRepo): the opened repository.
        sha (bytes): the blob id.
    """
    obj = repo.object_store[ObjectID(sha)]
    return obj.data if isinstance(obj, Blob) else b""


def read_commit(repo: BaseRepo, sha: bytes) -> Commit:
    """One commit by id, for a walk that only ever follows parents.

    Args:
        repo (BaseRepo): repository holding the object.
        sha (bytes): hex object id.
    """
    obj = repo.object_store[ObjectID(sha)]
    if not isinstance(obj, Commit):
        raise TypeError(
            f"{sha.decode()} is a {obj.type_name.decode()}, not a commit"
        )
    return obj


def overrides_text(overrides: tuple[tuple[str, str | None], ...]) -> bytes:
    """Command-line config as the lines a config file would hold.

    Args:
        overrides (tuple[tuple[str, str | None], ...]): dotted key then
            value, None for a bare name.
    """
    lines = ["\n"] if overrides else []
    for key, value in overrides:
        section, _, rest = key.partition(".")
        subsection, dot, name = rest.rpartition(".")
        if dot:
            quoted = subsection.replace("\\", "\\\\").replace('"', '\\"')
            lines.append(f'[{section} "{quoted}"]\n')
        else:
            lines.append(f"[{section}]\n")
        if value is None:
            lines.append(f"\t{name}\n")
        else:
            escaped = "".join(VALUE_ESCAPES.get(ch, ch) for ch in value)
            lines.append(f'\t{name} = "{escaped}"\n')
    return "".join(lines).encode("utf-8", "surrogateescape")


async def read_config(vfs: Files, location: RepoLocation) -> ConfigFile:
    """The repository's own config, empty when it has none.

    Only the repository's own config is reachable from a mount, and a
    linked worktree's config is its repository's. What the line set with
    ``-c`` follows the file, so it wins as the last value does.

    Args:
        vfs (Files): the session's files.
        location (RepoLocation): the discovered repository.
    """
    data = await read_optional(vfs, location.commondir.join("config"))
    return ConfigFile.from_file(
        BytesIO((data or b"") + overrides_text(location.overrides))
    )


async def config_values(
    vfs: Files, location: RepoLocation, section: bytes, name: bytes
) -> list[bytes]:
    """Every value a variable takes in the repository's config, in order.

    Args:
        vfs (Files): the session's files.
        location (RepoLocation): the discovered repository.
        section (bytes): the section, e.g. ``b"core"``.
        name (bytes): the variable, e.g. ``b"worktree"``.
    """
    return multivar(await read_config(vfs, location), (section,), name)


async def config_bool(
    vfs: Files,
    location: RepoLocation,
    section: bytes,
    name: bytes,
    default: bool,
) -> bool:
    """A boolean from the repository's config, read the way git reads one.

    Args:
        vfs (Files): the session's files.
        location (RepoLocation): the discovered repository.
        section (bytes): the section, e.g. ``b"core"``.
        name (bytes): the variable, e.g. ``b"quotepath"``.
        default (bool): the answer when the variable is unset.

    Raises:
        BadConfigValueError: a value git cannot read as a boolean.
    """
    values = await config_values(vfs, location, section, name)
    key = decode_text(b".".join((section, name))).lower()
    return git_bool(values, key, default)


def unique_width(oid: str, width: int, ids: Sequence[str]) -> int:
    """The shortest prefix of ``oid`` no other id shares, no shorter than
    ``width``, the length git abbreviates it to.

    In sorted ids the longest prefix any other id shares with ``oid`` is
    shared by a neighbour of the place it sorts to, so only those two
    are compared. An id the repository lacks (a missing parent) sorts
    between its neighbours all the same.

    Args:
        oid (str): the full hex id.
        width (int): the width asked for.
        ids (Sequence[str]): every id sharing its fanout byte, sorted.
    """
    at = bisect_left(ids, oid)
    after = at + 1 if at < len(ids) and ids[at] == oid else at
    for other in [*ids[max(at - 1, 0) : at], *ids[after : after + 1]]:
        width = max(width, len(commonprefix([oid, other])) + 1)
    return min(width, len(oid))


def _names(oid: str) -> bool:
    """Whether ``oid`` is a whole id an object could have, not the null id.

    Args:
        oid (str): the hex id.
    """
    return len(oid) == FULL_SHA and oid != _NULL_OID


class Abbreviator:
    """Object ids abbreviated as git prints them (``find_unique_abbrev``):
    cut to a width, then lengthened until no other object, loose or
    packed, shares the prefix.

    A command learns the ids it is about to print, which reads each
    fanout bucket they fall in once (``ids_under``), and then cuts them
    without reading anything. The null id, which names no object,
    prints as zeros at the width.
    """

    def __init__(self, repo: BaseRepo) -> None:
        self._repo = repo
        self._buckets: dict[str, list[str]] = {}

    async def learn(self, oids: Iterable[bytes | str]) -> "Abbreviator":
        """Read the buckets of ``oids`` not read yet.

        Args:
            oids (Iterable[bytes | str]): hex ids.
        """
        for fanout in self._unread(oids):
            self._buckets[fanout] = await ids_under(self._repo, fanout)
        return self

    def learn_blocking(self, oids: Iterable[bytes | str]) -> "Abbreviator":
        """``learn`` for a renderer already off the loop, whose dulwich
        reads all wait on it: through the store's own listing.

        Args:
            oids (Iterable[bytes | str]): hex ids.
        """
        store = self._repo.object_store
        for fanout in self._unread(oids):
            self._buckets[fanout] = sorted(
                {
                    found.decode()
                    for found in store.iter_prefix(fanout.encode())
                }
            )
        return self

    def _unread(self, oids: Iterable[bytes | str]) -> list[str]:
        """The fanout buckets of ``oids`` not read yet, once each.

        Args:
            oids (Iterable[bytes | str]): hex ids.
        """
        fanouts: list[str] = []
        for oid in oids:
            text = oid.decode() if isinstance(oid, bytes) else oid
            fanout = text[:FANOUT_LEN]
            if (
                _names(text)
                and fanout not in self._buckets
                and fanout not in fanouts
            ):
                fanouts.append(fanout)
        return fanouts

    def width(self, oid: bytes | str, width: int) -> int:
        """How many digits ``oid`` prints with at ``width``.

        Args:
            oid (bytes | str): the hex id.
            width (int): the width asked for.

        Raises:
            RuntimeError: when its bucket was not learned.
        """
        text = oid.decode() if isinstance(oid, bytes) else oid
        if width >= len(text) or not _names(text):
            return min(width, len(text))
        ids = self._buckets.get(text[:FANOUT_LEN])
        if ids is None:
            raise RuntimeError(f"abbreviating {text} before learning it")
        return unique_width(text, width, ids)

    def cut(self, oid: bytes | str, width: int) -> str:
        """``oid`` as it prints at ``width``, a ``Cut``.

        Args:
            oid (bytes | str): the hex id.
            width (int): the width asked for.
        """
        text = oid.decode() if isinstance(oid, bytes) else oid
        return text[: self.width(text, width)]


async def ids_under(repo: BaseRepo, fanout: str) -> list[str]:
    """Every id, loose or packed, under a two-digit fanout prefix,
    sorted, which is what widening abbreviated ids needs.

    Args:
        repo (BaseRepo): the opened repository.
        fanout (str): two lowercase hex digits.
    """
    store = repo.object_store
    assert isinstance(store, VfsObjectStore)
    return [oid.decode() for oid in await store.ids_under(fanout)]


async def short_id(repo: BaseRepo, oid: bytes | str, width: int) -> str:
    """One id as git prints it at ``width`` (``Abbreviator``).

    Args:
        repo (BaseRepo): the opened repository.
        oid (bytes | str): the hex id.
        width (int): the width asked for.
    """
    return (await Abbreviator(repo).learn([oid])).cut(oid, width)

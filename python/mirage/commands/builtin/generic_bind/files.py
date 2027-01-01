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
import functools
import logging
import weakref
from collections import OrderedDict, deque
from collections.abc import (
    AsyncIterator,
    Awaitable,
    Callable,
    Collection,
    Iterable,
    Iterator,
    Mapping,
    Sequence,
)
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass, field
from itertools import takewhile
from typing import Any, Literal, cast

from mirage.commands.builtin.generic_bind.dispatch import caller_stream
from mirage.commands.builtin.grep_select import excluded_by
from mirage.commands.builtin.utils.links import (
    crosses_mounts,
    follow_of,
    link_location,
    links_of,
    mount_root,
    mount_view,
    mounts_of,
    owed_names,
)
from mirage.commands.builtin.utils.paths import resolve_path_stat
from mirage.commands.builtin.utils.stream import is_stdin, regular_size
from mirage.commands.types import Context
from mirage.context import session_visibility
from mirage.context.session_context import awaits_as, current_caller
from mirage.core.generic import find_eval
from mirage.core.generic import types as find_types
from mirage.errors.constants import FS_ERRORS
from mirage.errors.fs import eacces, eisdir, enoent, is_confirmed_missing
from mirage.errors.types import (
    DotWalkError,
    WalkDeclinedError,
)
from mirage.io.cooperative import chunks
from mirage.io.pipe import BytePipe
from mirage.io.stream import close_quietly, ensure_stream
from mirage.io.types import ByteSource, IOResult
from mirage.observe.context import revision_for
from mirage.runtime.types import DispatchFn
from mirage.shell.console import Channel
from mirage.types import (
    FileSearchQuery,
    FileStat,
    FileType,
    MetadataFields,
    PathSpec,
    ReaddirFn,
    ReadStreamFn,
    SetAttrFields,
    StatFn,
)
from mirage.utils.glob_walk import ResolveGlobFn, make_resolve_glob
from mirage.utils.hidden import move_reveals
from mirage.view.constants import WALK_METADATA_FIELDS
from mirage.view.types import SessionAccess, StatPath, _WalkMetadata
from mirage.workspace.dispatcher.read_batch import ReadBatch
from mirage.workspace.dispatcher.search_batch import (
    BatchCollector,
    FileBatch,
    SearchCursor,
    SearchRowsHeld,
)
from mirage.workspace.planner.constants import (
    LISTINGS_HELD,
    READ_AHEAD_BYTES,
    READ_AHEAD_HELD,
    WALK_ROWS,
)
from mirage.workspace.planner.types import ReadTree, WalkTree
from mirage.workspace.planner.walk import (
    defer_subtrees,
    dispatched_read_tree,
    dispatched_walk_tree,
    listing_options,
)

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class CommandFiles:
    """A command's files, path-first, every call sent to the dispatcher
    through the session's files (``ctx.vfs``).

    The dispatcher checks hides, the command's path rule, the mount's
    mode and policy, refuses a read of a directory and a write to a
    slash-terminated name, serves a warm copy and fills a cold one, fills
    a stat's unknown size from the read cache, gives way to the read for
    a file the read cache holds where a call stands in for one, settles a
    write's caches and receipt under its name's hold, and declines a
    one-call walk (a subtree read, search, a tree copy or removal) whose
    subtree the caller's view restricts, so a command's call answers
    what the same call through ``ws.vfs`` or FUSE answers. A function the
    mount's VFS does not answer is the dispatcher's ENOTSUP; a command
    asks ``answers`` before it takes a shortcut.

    Args:
        stat (StatFn): the entry at a path itself, as lstat answers.
        stat_path (StatPath): a walk root through this command's dispatcher.
        exists (Callable): whether an entry is at a path.
        readdir (ReaddirFn): ``readdir(path, nofollow=False)``.
        read (ReadStreamFn): ``read(path, offset=0, size=None)``, the
            stored bytes or a window of them, opened at the first pull;
            ``materialize`` collects them.
        read_found (Callable): ``read_found(path, alone)``, a file whole that
            a walk found earlier. Read ``alone``, it starts no batch of the
            files around it, though one already sent may answer it.
        is_warm (Callable): whether the read cache holds a copy a read
            would be served from; it fetches neither the copy nor
            anything from the backend.
        batch_stat (Callable): the stat the command's batch read took
            from the backend for a path, None for one it holds none of;
            ENOENT for a path it found missing. It sends nothing.
        write (Callable): ``write(path, data)``.
        append (Callable): ``append(path, data)``.
        pwrite (Callable): ``pwrite(path, data, offset)``.
        mkdir (Callable): ``mkdir(path, parents=False)``.
        unlink (Callable): ``unlink(path)``.
        rmdir (Callable): ``rmdir(path)``.
        rm_r (Callable): ``rm_r(path)``.
        rename (Callable): ``rename(src, dst)``.
        copy (Callable): ``copy(src, dst)``.
        dir_copy (Callable): ``dir_copy(src, dst)``.
        truncate (Callable): ``truncate(path, length, no_create=False)``;
            ``no_create`` requires an atomic existence precondition, or
            ENOTSUP before writing.
        set_attrs (Callable): ``set_attrs(path, fields)``.
        read_many (Callable): offer resolved files together before their
            individual opens, optionally for a line window alone, or for
            each file's stat alone (``first_lines=0``). Set ``once`` when
            the command reads each operand at most once. A file a list
            names (``--files0-from``) joins the operands here.
        read_operands (Callable): say the command reads each of these
            files whole, in order, so they are fetched together once it
            looks at one: a line refused before that reads nothing. Set
            ``stops`` for one that writes as it reads, whose pipe's reader
            can close before the later files open.
        reads_window (Callable): say the command reads each of these files
            whole next, in order, and none a window before them named, so a
            list of any length is read ahead a window at a time.
        reads_every (Callable): say the command reads every file its
            walks list, or every listed file a test names, so they are
            read ahead from the first.
        reads_files (Callable): say the command reads each of these files
            its walk named whole, in order, so they are read ahead across
            the folders that hold them.
        reads_next (Callable): say the walk reads this file whole next,
            after the ones it named before, so they are read ahead together.
        searched (Callable[[], bool]): whether a search has answered. A file
            found from then on is read alone: prefetching a listing would
            read files the search ruled out.
        reads_on (Callable[[bool], bool]): whether files are still read ahead
            for the walk: not once the reader of its pipe has left, nor, for
            a command that prints lines, while that reader may stop early.
        reads_end (Callable): end the batches still being read, for a
            command that is done.
        reads_tree (Callable): read ahead the files of a complete
            path-only tree in walk order.
        first_lines (Callable): the first ``n`` lines; None when the file
            is to be read, as it is when the read cache holds it.
        last_lines (Callable): the last ``n`` lines; None when the file
            is to be read.
        line_count (Callable): how many lines the file holds; None when
            it is to be read.
        checksum (Callable): the digest the backend keeps; None when the
            file is to be read and hashed.
        follow (Callable): the last ``n`` lines, then the lines added;
            None when the file is to be polled.
        read_tree (Callable): every entry under a path, keyed below it;
            None when the directory is to be walked.
        walk_tree (Callable): ``read_tree``'s entries streamed in a
            walk's order as the listing goes; None when the directory
            is to be walked.
        files_containing (Callable): the files under a path that may
            contain ``text``; None when the search cannot answer for
            every file.
        search_files (Callable): grouped candidates for a directory, or
            None when the mount declines.
        lines_containing (Callable): the lines of a path that may contain
            ``text``; None when the search cannot answer for this file.
        resolve_glob (ResolveGlobFn): expand glob operands, a typed word
            as bash would.
        answers (Callable[[str], bool]): whether the mount the command
            runs on, whatever routed it there (an operand, an option, the
            working directory), answers a function itself, as the mount
            view says: where it does not, a shortcut is not taken.
        versions (dict[str, str]): the version each file was at when the
            command took its size from the backend (``file_size``), by
            virtual path; every window ``read`` reads of such a file is
            held to it, so the windows are one version of the file, as
            the reads through one descriptor are.
    """

    stat: StatFn
    stat_path: StatPath
    exists: Callable[[PathSpec], Awaitable[bool]]
    readdir: ReaddirFn
    read: ReadStreamFn
    read_found: Callable[[PathSpec, bool], AsyncIterator[bytes]]
    is_warm: Callable[[PathSpec], Awaitable[bool]]
    batch_stat: Callable[[PathSpec], Awaitable[FileStat | None]]
    write: Callable[[PathSpec, ByteSource], Awaitable[None]]
    append: Callable[[PathSpec, ByteSource], Awaitable[None]]
    pwrite: Callable[[PathSpec, ByteSource, int], Awaitable[None]]
    mkdir: Callable[..., Awaitable[None]]
    unlink: Callable[[PathSpec], Awaitable[None]]
    rmdir: Callable[[PathSpec], Awaitable[None]]
    rm_r: Callable[[PathSpec], Awaitable[None]]
    rename: Callable[[PathSpec, PathSpec], Awaitable[None]]
    copy: Callable[[PathSpec, PathSpec], Awaitable[None]]
    dir_copy: Callable[[PathSpec, PathSpec], Awaitable[None]]
    truncate: Callable[..., Awaitable[None]]
    set_attrs: Callable[
        [PathSpec, SetAttrFields], Awaitable[dict[str, int | str]]
    ]
    read_many: Callable[..., Awaitable[None]]
    read_operands: Callable[..., None]
    reads_window: Callable[[Sequence[PathSpec]], None]
    reads_every: Callable[..., None]
    reads_files: Callable[[Iterable[PathSpec]], None]
    reads_next: Callable[[PathSpec, FileStat | None], None]
    searched: Callable[[], bool]
    reads_on: Callable[[bool], bool]
    reads_end: Callable[[], Awaitable[None]]
    reads_tree: Callable[[str, Iterable[str]], None]
    first_lines: Callable[[PathSpec, int], Awaitable[bytes | None]]
    last_lines: Callable[[PathSpec, int], Awaitable[bytes | None]]
    line_count: Callable[[PathSpec], Awaitable[int | None]]
    checksum: Callable[[PathSpec, str], Awaitable[str | None]]
    follow: Callable[
        [PathSpec, int, float], Awaitable[AsyncIterator[bytes] | None]
    ]
    read_tree: ReadTree
    walk_tree: WalkTree
    files_containing: Callable[..., Awaitable[list[PathSpec] | None]]
    search_files: Callable[..., Awaitable[FileBatch | SearchCursor | None]]
    lines_containing: Callable[..., Awaitable[ByteSource | None]]
    resolve_glob: ResolveGlobFn
    answers: Callable[[str], bool]
    versions: dict[str, str]


@dataclass(frozen=True)
class Reading:
    """What the factory says of one invocation of a generic builder.

    Args:
        split (bool): an operand's read is cut into pieces; a
            pass-through builder (cat, head) keeps the producer's chunks.
        stream (Callable | None): what streams an operand in place of the
            dispatched read, given the invocation's context and the
            path; None, or an answer of None, keeps the dispatched read.
    """

    split: bool
    stream: (
        Callable[[Context, PathSpec], AsyncIterator[bytes] | None] | None
    ) = None


_READINGS: ContextVar[Reading | None] = ContextVar(
    "mirage_command_reading", default=None
)


@contextmanager
def with_reading(ctx: Context, reading: Reading) -> Iterator[Context]:
    """``ctx`` as the factory hands it to a builder, its files read as
    ``reading`` says, for the run inside the block.

    Args:
        ctx (Context): the invocation's context.
        reading (Reading): how the builder's files read.
    """
    token = _READINGS.set(reading)
    try:
        yield ctx
    finally:
        _READINGS.reset(token)


# The writes a run across mounts makes at the dispatcher, whichever mount
# serves the path; of the other functions it takes only ``read_tree``'s
# shortcut, where no mount sits below the subtree.
_CROSSING_CALLS = frozenset({"write", "pwrite", "unlink", "mkdir", "truncate"})

# How many files a whole read warms ahead of itself (``ReadAhead``) until
# a batch says how many its mount reads at once (``concurrent_reads``).
READ_AHEAD = 8

# The options of a read a held file answers: the whole stored bytes,
# whether streamed or not. A read that passes a report is left to the
# dispatcher, which stamps it.
_HELD_OPTIONS = frozenset({"stream", "filetype", "offset", "size"})

# How many of a command's latest listings its reads are matched against, past
# the ones its walk holds ahead of them.
LISTINGS = 16


@dataclass(slots=True)
class _Run:
    """Files a command reads in turn: its operands, or the files of one
    directory as a listing or subtree answer named them. ``sent`` is
    where the next batch starts, ``latest`` how many files the batch
    before it took, ``last`` where the latest read was, ``rows`` what
    a subtree answer holds at each name and ``reach`` how many of its
    files a walk of it can read, -1 for all of them, looked up for the
    directory listed (``folder``) once a batch goes from the run, less
    the files a streamed walk handed on ahead of them (``before``)."""

    names: list[str]
    sent: int = 0
    latest: int = 0
    unsized_bytes: int = 0
    samples: int = 0
    last: int | None = None
    order: dict[str, int] | None = None
    warming: dict[str, asyncio.Future[ReadBatch]] = field(default_factory=dict)
    rows: Mapping[str, FileStat] | None = None
    folder: str | None = None
    before: int = 0
    reach: int = -1

    def at(self, virtual: str) -> int | None:
        if self.order is None:
            self.order = {name: i for i, name in enumerate(self.names)}
        return self.order.get(virtual)

    def drop(self, count: int) -> list[str]:
        """Let go of the first ``count`` files, which the command is past.

        Args:
            count (int): how many.
        """
        dropped = self.names[:count]
        del self.names[:count]
        self.sent = max(0, self.sent - count)
        self.order = None
        return dropped

    def leave(self, gone: Collection[str]) -> None:
        """Let go of these files, wherever they stand.

        Args:
            gone (Collection[str]): their virtual paths.
        """
        self.sent -= sum(name in gone for name in self.names[: self.sent])
        self.names = [name for name in self.names if name not in gone]
        self.order = {name: i for i, name in enumerate(self.names)}


@dataclass(slots=True)
class _Tree:
    """A subtree answer, or the part of a streamed walk that came in
    together, and, once a read lands below it, its files as one run in the
    order a walk reads them (``walk_order``). ``before`` counts the files
    the walk handed on ahead of the part."""

    root: str
    rows: Mapping[str, FileStat]
    run: _Run | None = None
    before: int = 0


class ReadAhead:
    """What a command's whole reads warm ahead of themselves.

    A command reads files in turn: its operands, each whole once the one
    before is done, or the files a walk lists, a directory at a time. On
    a whole read of one, the files after it in its run go to the
    dispatcher as one ``batch_read``, which keeps the small files among
    them in the read cache (one request where the store reads a batch),
    and the batch after goes once half of that one is read. Operands warm
    ``READ_AHEAD`` at a time, or once a batch has answered as many as its
    mount reads at once (``concurrent_reads``), the first among them when
    the command says it reads them all (``every_operand``). A walk warms as it shows
    it reads what it lists: one file once it reads two in a row, twice as
    many each time a read lands on a warmed file, up to that, and none once
    it passes over files it warmed, so a walk that reads few of the
    files it lists (a name filter) fetches few it never reads; the pace
    reads on warmed files set carries into the next directory, and a walk
    that reads in a directory has passed over what it warmed and never
    read in each one neither it nor above it. Below a subtree answer the
    files it names are one run, in the order a walk reads them
    (``walk_order``), so read-ahead runs on into the next directory instead
    of starting over in each one. A walk lists at most ``walk_limit``
    entries below its operand, in that order, so no batch reaches past
    that many files of a listing or a subtree answer: a walk stopped at
    its cap fetches nothing beyond it. A read whose file is still being
    warmed waits for it, so it is served warm instead of fetching the
    file again; a write in between drops the cached copy as it drops any.
    A path in neither the operands nor the latest ``LISTINGS`` listings
    and subtree answers warms nothing. A listed file the mount's
    ``exclude`` names for the command (``excluded``) is never fetched
    ahead: the walk leaves it unread, and a command that reads it anyway
    reads it then. An operand is fetched whatever its name.

    On a mount that holds its data locally, and on a store in a workspace
    that keeps no reads, there is no read cache to warm: the dispatcher
    reads the files for the command past each one's checks and hands their
    bytes back (``ReadBatch``), and each whole read of one is answered from
    them, once, while no change has reached the file since. Until a batch
    has said the mount holds its data, each
    asks the dispatcher to read nothing there, so a command that stops
    after its first file (``cat a b | head -n 1``) opens no other; the
    read that lands on such a batch reads ahead from itself instead.
    There a read reads ahead up to ``READ_AHEAD_HELD`` files, the file
    being read among them, so a directory's first file is no read of its
    own, and no more than the sizes it knows fit in ``READ_AHEAD_BYTES``;
    on a live source that reads each file on its own, no more than it
    reads at once, so a read waits on no more than the reads that went
    out beside its own;
    the batch after goes once half of that one is read, so a run holds at
    most two at a time; no file is in two batches.

    It sits in the command's dispatcher (``dispatch``), which every
    whole read, listing and subtree read of the command goes through.

    Args:
        dispatch (DispatchFn): the command's dispatcher.
        paths (Sequence[PathSpec]): its operands as typed; the names
            each glob resolves to follow them in the order resolved.
        walk_limit (Callable[[str], int] | None): how many entries a walk
            lists below a folder, -1 for any number; None caps nothing.
        excluded (Callable[[str], bool] | None): whether the mount's
            ``exclude`` names a listed file; None names none.
        concurrent_reads (Callable[[str], int] | None): how many listings
            the mount serving a path reads at once, which is how far ahead
            of its reads a walk lists; None for a walk that lists none.
        metadata_fields (MetadataFields): fields observed by this command.
        consume_all (bool): request EOF, subject to the copy reader still draining.
        copy_pipe (BytePipe | None): the pipe receiving a direct copy.
        output_pipe (BytePipe | None): the command's own stdout pipe.
    """

    def __init__(
        self,
        dispatch: DispatchFn,
        paths: Sequence[PathSpec],
        walk_limit: Callable[[str], int] | None = None,
        excluded: Callable[[str], bool] | None = None,
        concurrent_reads: Callable[[str], int] | None = None,
        *,
        consume_all: bool = False,
        metadata_fields: MetadataFields = MetadataFields.ALL,
        copy_pipe: BytePipe | None = None,
        output_pipe: BytePipe | None = None,
    ):
        self.inner = dispatch
        self.metadata_fields = metadata_fields
        self.consume_all = consume_all
        self.copy_pipe = copy_pipe
        self.output_pipe = output_pipe
        self.walk_limit = walk_limit
        self.excluded = excluded
        self.concurrent_reads = concurrent_reads
        self.operands = _Run([], sent=1, order={})
        # The files the command's walk named ahead of its reads, in its order.
        self.next = _Run([])
        self.every_next = True
        self.searched = False
        self.specs: dict[str, PathSpec] = {}
        self.stats: dict[str, FileStat] = {}
        self.runs: OrderedDict[str, _Run] = OrderedDict()
        self.trees: deque[_Tree] = deque(maxlen=LISTINGS)
        self.width = 0
        self.warm_width = READ_AHEAD
        self.held_width = READ_AHEAD_HELD
        self.kept = True
        self.holding = False
        self.every = False
        self.every_operand = False
        self.reads: Callable[[str], bool] | None = None
        self.left: Callable[[str], int | None] | None = None
        self.unheld: weakref.WeakSet[asyncio.Future[ReadBatch]] = (
            weakref.WeakSet()
        )
        self.reading: set[asyncio.Future[ReadBatch]] = set()
        self.walked: _Run | None = None
        self.noted(list(paths))

    def reads_every(
        self,
        reads: Callable[[str], bool] | None = None,
        left: Callable[[str], int | None] | None = None,
    ) -> None:
        """Say the command reads every file its walk lists (a search no
        hint narrows), so a walk reads ahead from its first file, that file
        among them, rather than once it has read two in a row; or, given
        ``reads``, every listed file it names (the ones a search left in),
        so a walk reads ahead over those alone.

        Args:
            reads (Callable[[str], bool] | None): whether the walk reads a
                listed file, by virtual path; None for every one.
            left (Callable[[str], int | None] | None): how many more files
                the walk may read once it has read this one, None for no
                bound.
        """
        self.every = True
        # A reader that may leave early gets the named files one at a time.
        self.every_operand |= self.reads_on(True)
        self.reads = reads
        self.left = left
        self.width = max(self.width, self.warm_width)

    def reads_tree(
        self, root: str, names: Iterable[str], limit: int | None
    ) -> None:
        """Read a path-only answer as a single run across directories.

        Args:
            root (str): the virtual directory the answer covers.
            names (Iterable[str]): the files this walk will read.
            limit (int | None): the indexed allowance, defaulting to the walk limit.
        """
        self.reads_every()
        run = _Run(walk_order(names))
        if limit is None:
            run.folder = root
        else:
            run.reach = limit
        self.trees.append(_Tree(root, {}, run))

    def reads_next(self, path: PathSpec, stat: FileStat | None) -> None:
        """Say the walk reads this file whole next, after the ones it named
        before. One named twice is read ahead once.

        Args:
            path (PathSpec): the file.
            stat (FileStat | None): its stat, where the walk has one.
        """
        if self.next.at(path.virtual) is not None:
            return
        names, order = self.next.names, self.next.order
        if order is not None:
            order[path.virtual] = len(names)
        names.append(path.virtual)
        if stat is not None:
            self.stats[path.virtual] = stat

    def reads_window(self, files: Iterable[PathSpec]) -> None:
        """Say the walk reads these files whole next, and is done with the
        ones it named before.

        Args:
            files (Iterable[PathSpec]): the files, in order.
        """
        for name in self.next.names:
            self.stats.pop(name, None)
        self.next = _Run([])
        for path in files:
            self.reads_next(path, None)

    def reads_on(self, lines: bool) -> bool:
        """Whether files are still read ahead for the walk: not once the
        reader of its pipe has left, nor, for a command that prints lines,
        while that reader may stop early.

        Args:
            lines (bool): whether the command prints the lines it finds.
        """
        pipe = self.output_pipe
        if pipe is not None and pipe.closed_reader:
            return False
        return (
            not lines
            or not feeds_pipe()
            or (pipe is not None and pipe.drains_to_eof)
        )

    async def reads_end(self) -> None:
        """End the batches still being read, for a command that is done."""
        reading = list(self.reading)
        for batch in reading:
            batch.cancel()
        if reading:
            await asyncio.wait(reading)

    def noted(self, found: list[PathSpec]) -> None:
        """Learn the operands a glob resolved to, in order.

        Args:
            found (list[PathSpec]): the operands.
        """
        run = self.operands
        for path in found:
            if path.pattern is None and path.virtual not in self.specs:
                self.specs[path.virtual] = path
                cast(dict[str, int], run.order)[path.virtual] = len(run.names)
                run.names.append(path.virtual)

    def reads_files(self, files: Iterable[PathSpec]) -> None:
        """Say the command reads each of these files whole, in this order,
        now that its walk has named them, so they are read ahead from the
        first, past the end of each folder. They follow every operand it
        does not name, which it may never read.

        Args:
            files (Iterable[PathSpec]): the files.
        """
        self.every_operand = True
        found = [path for path in files if not is_stdin(path)]
        for path in found:
            row = self._listed(path.virtual)
            if row is not None:
                self.stats.setdefault(path.virtual, row)
        self.answered(path.virtual for path in found)
        self.noted(found)

    def _listed(self, virtual: str) -> FileStat | None:
        """What a listing or subtree answer still held says of a file.

        Args:
            virtual (str): the file's virtual path.
        """
        run = self.runs.get(virtual.rpartition("/")[0] or "/")
        if run is not None and run.rows is not None:
            return run.rows.get(virtual)
        for tree in reversed(self.trees):
            base = tree.root.rstrip("/") + "/"
            if virtual.startswith(base):
                row = tree.rows.get(virtual[len(base) :])
                if row is not None:
                    return row
        return None

    def answered(self, names: Iterable[str]) -> None:
        """Drop the files a batch already answered from the operands and from
        those named next, so read-ahead skips them.

        Args:
            names (Iterable[str]): the files' virtual paths.
        """
        named = set(names)
        read = {name for name in named if self.next.at(name) is not None}
        if read:
            self.next.leave(read)
            for name in read:
                self.stats.pop(name, None)
        gone = {name for name in named if self.specs.pop(name, None)}
        if gone:
            self.operands.leave(gone)
            # The first is read on its own, beside the batch after it.
            self.operands.sent = max(1, self.operands.sent)

    async def dispatch(
        self, name: str, path: PathSpec, /, **options: Any
    ) -> tuple[Any, IOResult]:
        """The command's dispatcher: a whole read first reads ahead what
        follows it, unless it is read ``alone``, and is answered from a batch
        that holds it, and a listing or subtree read is learned as the order
        the command's walk reads its files in.

        Args:
            name (str): the op.
            path (PathSpec): the path it names.
            **options: the op's own arguments, its report among them.
        """
        alone = options.pop("alone", False)
        if (
            name == "read"
            and not options.get("offset")
            and options.get("size") is None
            and not options.get("warm")
        ):
            held = await self._warmed(
                path,
                options.keys() <= _HELD_OPTIONS
                and options.get("filetype") is None,
                alone,
            )
            # A batch sizes the files ahead of the read by their stats; the
            # one being read needs its stat no more.
            row = self.stats.pop(path.virtual, None)
            if held is not None:
                return held, IOResult()
            if options.get("stream"):
                pipe = self.copy_pipe
                if pipe is not None:
                    # An unsized file may fetch a page for each pull. Once its
                    # reader leaves, never pull more just to fill the pipe.
                    if (
                        row is not None
                        and row.type is FileType.FILE
                        and row.size is None
                    ):
                        pipe.fed_unsteadily = True
                    options["check_remaining"] = pipe.check_remaining
                if self.consume_all and (
                    pipe is None
                    or (pipe.drains_to_eof and not pipe.closed_reader)
                ):
                    options["consume_all"] = True
        if self.metadata_fields != MetadataFields.ALL and (
            name in ("stat", "readdir")
            or (name == "read_tree" and options.get("level"))
            or (name == "read_many" and options.get("first_lines") == 0)
        ):
            options[WALK_METADATA_FIELDS] = _WalkMetadata(
                path, self.metadata_fields
            )
        result, io = await self.inner(name, path, **options)
        if not self.kept:
            return result, io
        folder = path.virtual.rstrip("/") or "/"
        if name == "stat" and (
            path.virtual in self.specs
            or self.next.at(path.virtual) is not None
        ):
            if isinstance(result, FileStat):
                self.stats[path.virtual] = result
        elif name == "readdir" and isinstance(result, list):
            files = [n for n in result if not n.endswith("/")]
            self._keep(folder, _Run(files, folder=folder))
        elif name == "read_tree" and isinstance(result, Mapping):
            if options.get("level"):
                self._keep(folder, _listed(folder, result))
            else:
                self.trees.append(_Tree(folder, result))
                self._shed()
        elif name == "walk_tree" and result is not None:
            return self._streamed(folder, result), io
        return result, io

    async def _streamed(
        self, folder: str, batches: AsyncIterator[list[tuple[str, FileStat]]]
    ) -> AsyncIterator[list[tuple[str, FileStat]]]:
        """A streamed walk handed on, each batch learned as it comes as
        part of the subtree's answer, so its files are read ahead across
        the directories it names. Batches join one part until a read lands
        in it or it holds ``WALK_ROWS`` rows.

        Args:
            folder (str): the walked directory.
            batches (AsyncIterator[list[tuple[str, FileStat]]]): the walk.
        """
        rows: dict[str, FileStat] = {}
        part = _Tree(folder, rows)
        files = 0
        try:
            async for batch in batches:
                if (
                    part.run is not None
                    or len(rows) + len(batch) > WALK_ROWS
                    or not self.trees
                    or self.trees[-1] is not part
                ):
                    rows = {}
                    part = _Tree(folder, rows, before=files)
                    self.trees.append(part)
                rows.update(batch)
                files += sum(
                    row.type is not FileType.DIRECTORY for _, row in batch
                )
                self._shed()
                yield batch
        finally:
            await close_quietly(batches)

    def _shed(self) -> None:
        """Past WALK_ROWS rows, let go of the subtree answers the reads
        have moved into, oldest first: a walk that reads as it goes is done
        with them, and a command that reads only after its walk (tar) still
        finds every subtree it has yet to read."""
        held = sum(len(tree.rows) for tree in self.trees)
        if held <= WALK_ROWS:
            return
        kept: deque[_Tree] = deque(maxlen=LISTINGS)
        last = len(self.trees) - 1
        for at, tree in enumerate(self.trees):
            if held > WALK_ROWS and tree.run is not None and at < last:
                held -= len(tree.rows)
            else:
                kept.append(tree)
        self.trees = kept

    async def _warmed(
        self, path: PathSpec, served: bool, alone: bool
    ) -> bytes | None:
        """Read ahead what follows ``path`` in its run, then wait for
        ``path`` itself while a batch is fetching it, and answer it from
        that batch while ``served``; None leaves the read to make. A
        batch that neither warmed nor held a file ends the command's
        read-ahead.

        Args:
            path (PathSpec): the file a whole read names.
            served (bool): whether a held file may answer the read.
            alone (bool): whether the read starts no batch.
        """
        run = self._run(path.virtual)
        at = None if run is None else run.at(path.virtual)
        told = run is self.operands or run is self.next
        if run is None or at is None or (alone and not told):
            return None
        if run is self.next and at >= READ_AHEAD_HELD:
            # A walk names files for as long as its search goes on.
            for name in run.drop(at):
                run.warming.pop(name, None)
                self.stats.pop(name, None)
            at = 0
        pending = run.warming.pop(path.virtual, None)
        if pending is not None and self.holding and pending in self.unheld:
            self._unhold(run, at)
            pending = None
        if run is self.next:
            # The command passed these over without reading them.
            for name in [n for n in run.warming if cast(int, run.at(n)) < at]:
                del run.warming[name]
        if not told:
            self._entered(run, path.virtual.rpartition("/")[0] or "/")
        if alone or (run is self.next and not self.reads_on(False)):
            width = 0
        elif told:
            width = self.held_width if self.holding else self.warm_width
        else:
            width = self._paced(run, at, pending is not None)
        if run is self.operands:
            every = self.every_operand
        else:
            every = self.every_next if run is self.next else self.every
        held = self.holding or every
        # The file being read joins its own batch only when the batch may
        # answer its read; a read with options of its own reads it anyway.
        start = max(
            run.sent, at if held and pending is None and served else at + 1
        )
        ahead = min(width, run.latest or width) if self.holding else width
        if (
            self.kept
            and width
            and start - at <= max(1, ahead // 2)
            and start < self._end(run)
        ):
            rows = run.rows or {}
            # An operand is read in the operands' run, so a walk never
            # fetches one for its own.
            wanted = self.reads
            reads = (
                None
                if told
                else lambda name: (
                    name not in self.specs and (wanted is None or wanted(name))
                )
            )
            most = width
            left = (
                None if told or self.left is None else self.left(path.virtual)
            )
            if left is not None:
                # What is on its way counts, and the file being read does not.
                due = sum(cast(int, run.at(n)) > at for n in run.warming)
                most = min(width, max(0, left - due) + (start == at))
            window, scanned = _fetch_window(
                run, start, most, self._end(run), reads
            )
            found = {
                n: row
                for n in window
                if (row := self.stats.get(n) or rows.get(n)) is not None
            }
            names = list(takewhile(lambda n: n not in run.warming, window))
            if held:
                names = _fitting(names, found, run.unsized_bytes)
            run.sent = (
                start + len(names)
                if reads is None
                else _sent_past(run, start, names, window, scanned)
            )
            while (
                run.sent < len(run.names)
                and run.names[run.sent] in run.warming
            ):
                run.sent += 1
            excluded = self.excluded
            if excluded is not None and not told:
                names = [n for n in names if not excluded(n)]
            if names:
                run.latest = len(names)
                specs = [
                    self.specs.get(n) or PathSpec.from_str_path(n)
                    for n in names
                ]
                stats = {n: found[n] for n in names if n in found}
                task = asyncio.ensure_future(
                    _warm(self.inner, specs, stats, held)
                )
                self.reading.add(task)
                task.add_done_callback(self.reading.discard)
                self._tied(task)
                if not held:
                    self.unheld.add(task)
                for name in names:
                    run.warming[name] = task
                if start == at:
                    pending = run.warming.pop(path.virtual, None)
        if pending is None:
            return None
        batch = await self._answered(pending)
        if batch is None:
            return None
        if batch.concurrent_reads is not None:
            self.warm_width = batch.concurrent_reads
            if batch.holds:
                self.held_width = min(READ_AHEAD_HELD, batch.concurrent_reads)
        # A mount that keeps a read cache warms it instead of holding bytes.
        if not batch.holds:
            self.every = self.every_operand = self.every_next = False
        if not batch.kept and not batch.holds:
            self.kept = False
            self.trees.clear()
            return None
        if batch.holds:
            self.holding = True
            if pending in self.unheld:
                self._unhold(run, at)
                return await self._warmed(path, served, alone)
        data = batch.take(path.virtual) if served else None
        if data is not None:
            row = self.stats.get(path.virtual)
            if row is None and run.rows is not None:
                row = run.rows.get(path.virtual)
            if row is None or row.size is None:
                # Average the first half-batch, then give each new sample
                # the same weight. Cap its size so one outlier cannot
                # shrink an unsized batch below the initial width.
                sample = min(len(data), READ_AHEAD_BYTES // READ_AHEAD)
                run.samples = min(run.samples + 1, READ_AHEAD // 2)
                run.unsized_bytes = (
                    run.unsized_bytes * (run.samples - 1) + sample
                ) // run.samples
        return data

    def _tied(self, batch: asyncio.Future[ReadBatch]) -> None:
        """End a batch with the read that began it, once that is stopped: the
        command is, and what it reads ahead is for no one.

        Args:
            batch (asyncio.Future[ReadBatch]): the batch.
        """
        reader = asyncio.current_task()
        if reader is None:
            return

        def stopped(read: asyncio.Task[Any]) -> None:
            if read.cancelled():
                batch.cancel()

        reader.add_done_callback(stopped)
        batch.add_done_callback(lambda _: reader.remove_done_callback(stopped))

    async def _answered(
        self, batch: asyncio.Future[ReadBatch]
    ) -> ReadBatch | None:
        """What a batch read, None for one that ended with another read
        (``_tied``), which leaves its files to the reads of them.

        Args:
            batch (asyncio.Future[ReadBatch]): the batch.
        """
        reader = asyncio.current_task()
        try:
            return await asyncio.shield(batch)
        except asyncio.CancelledError:
            if not batch.cancelled() or reader is None or reader.cancelling():
                raise
            return None

    def _unhold(self, run: _Run, at: int) -> None:
        """Forget what ``run`` sent before the command knew its mount holds
        its data, which holds nothing there, so the read at ``at`` reads
        ahead from itself; a file another batch is reading stays with it.

        Args:
            run (_Run): the run of the read.
            at (int): where the read is in it.
        """
        for name in [
            n for n, task in run.warming.items() if task in self.unheld
        ]:
            del run.warming[name]
        run.sent = min(run.sent, at)

    def _paced(self, run: _Run, at: int, hit: bool) -> int:
        """How many files a walk's read at ``at`` warms: twice the pace on
        a warmed file, none past warmed files it passed over, at least one
        when two reads in a row are neighbours, else the pace it had. Only
        a read on a warmed file sets the pace later reads start from, in
        this directory or the next."""
        last, run.last = run.last, at
        passed = [n for n in run.warming if cast(int, run.at(n)) < at]
        for name in passed:
            del run.warming[name]
        # A walk can still encounter errors before the next refused write.
        # Keep pending reads, but leave further files to demand.
        if self.output_pipe is not None and self.output_pipe.closed_reader:
            return 0
        if hit:
            self.width = min(
                self.held_width if self.holding else self.warm_width,
                max(1, self.width) * 2,
            )
        elif passed:
            self.width = 0
        elif last is not None and at == last + 1:
            return max(1, self.width)
        return self.width

    def _entered(self, run: _Run, folder: str) -> None:
        """Note the directory a walk's read lands in. A walk reads what is
        in and below a directory before it goes on, so once it reads in
        another one it is done with every listed directory that is neither
        that one nor above it: what their runs warmed and it never read is
        passed over, and their runs are the first to go.

        Args:
            run (_Run): the run of the read.
            folder (str): the directory it lands in.
        """
        if self.walked is run:
            return
        self.walked = run
        passed = False
        for listed, kept in self.runs.items():
            if folder == listed or folder.startswith(listed.rstrip("/") + "/"):
                continue
            if kept.warming:
                kept.warming.clear()
                passed = True
        if passed:
            self.width = 0

    def _keep(self, folder: str, run: _Run) -> _Run:
        """Keep ``run`` as the latest of the ``LISTINGS`` runs, and of as
        many more as a walk lists ahead of its reads, dropping the oldest
        one no batch is reading ahead for: a walk that went down into a
        directory comes back to its parent's files, which a batch may hold
        already."""
        self.runs[folder] = run
        self.runs.move_to_end(folder)
        if len(self.runs) > LISTINGS and len(self.runs) > LISTINGS + (
            0
            if self.concurrent_reads is None
            else self.concurrent_reads(folder) * LISTINGS_HELD
        ):
            older = list(self.runs.items())[:-1]
            idle = next((f for f, r in older if not r.warming), older[0][0])
            del self.runs[idle]
        return run

    def _run(self, virtual: str) -> _Run | None:
        """The run a path is read in: the operands, its directory's
        listing, or the files of a subtree answer it lies below, in walk
        order."""
        if virtual in self.specs:
            return self.operands
        if self.next.at(virtual) is not None:
            return self.next
        folder = virtual.rpartition("/")[0] or "/"
        run = self.runs.get(folder)
        if run is not None:
            self.runs.move_to_end(folder)
            return run
        for tree in reversed(self.trees):
            base = tree.root.rstrip("/") + "/"
            if folder != tree.root and not folder.startswith(base):
                continue
            if tree.run is not None:
                if tree.run.at(virtual) is None:
                    continue
            elif virtual[len(base) :] not in tree.rows:
                continue
            else:
                below = walk_order(
                    key
                    for key, row in tree.rows.items()
                    if row.type is not FileType.DIRECTORY
                )
                tree.run = _Run(
                    [base + key for key in below],
                    rows={base + key: tree.rows[key] for key in below},
                    folder=tree.root,
                    before=tree.before,
                )
            return tree.run
        return None

    def _end(self, run: _Run) -> int:
        """Where batches from ``run`` stop: its last file, or as many as a
        walk of its folder lists (``walk_limit``), looked up the first
        time a batch would go from it, so a walk that reads nothing never
        asks.

        Args:
            run (_Run): the run.
        """
        if run.folder is not None:
            folder, run.folder = run.folder, None
            if self.walk_limit is not None:
                limit = self.walk_limit(folder)
                run.reach = limit if limit < 0 else max(limit - run.before, 0)
        if run.reach < 0:
            return len(run.names)
        return min(len(run.names), run.reach)


def _listed(folder: str, rows: Mapping[str, FileStat]) -> _Run:
    """The files of one directory's listing as its own run, by name: what
    a one-level subtree answer (``level``) names, each child keyed by its
    name, is a listing as a ``readdir``'s is.

    Args:
        folder (str): the directory listed.
        rows (Mapping[str, FileStat]): each child's stat, by name.
    """
    base = folder.rstrip("/") + "/"
    names = sorted(
        key for key, row in rows.items() if row.type is not FileType.DIRECTORY
    )
    return _Run(
        [base + name for name in names],
        rows={base + name: rows[name] for name in names},
        folder=folder,
    )


def walk_order(keys: Iterable[str]) -> list[str]:
    """Files below a directory, keyed by their path below it, in the order
    a walk of it reads them: depth first, each directory's entries by
    name, a folder's files read where its name sorts among its siblings.

    Args:
        keys (Iterable[str]): the files' paths below the directory.
    """
    return sorted(keys, key=lambda key: key.split("/"))


def _fetch_window(
    run: _Run,
    start: int,
    width: int,
    end: int,
    reads: Callable[[str], bool] | None,
) -> tuple[list[str], int]:
    """The files of ``run`` from ``start`` a read-ahead fetches, and where
    its scan stopped: the next ``width`` before ``end``, or with ``reads``,
    the next ``width`` it names, past the ones the walk passes over unread.

    Args:
        run (_Run): the run read ahead in.
        start (int): where the window starts.
        width (int): how many files it holds.
        end (int): where the run's batches stop.
        reads (Callable[[str], bool] | None): whether the walk reads a
            listed file; None for every one.
    """
    if reads is None:
        stop = min(start + width, end)
        return run.names[start:stop], stop
    window: list[str] = []
    at = start
    while at < end and len(window) < width:
        name = run.names[at]
        at += 1
        if reads(name):
            window.append(name)
    return window, at


def _sent_past(
    run: _Run, start: int, names: list[str], window: list[str], scanned: int
) -> int:
    """Where a filtered window leaves ``run.sent``: past the last file it
    sends, the files the walk passes over unread before it included; past
    the whole scan when it found none to send, so no later read scans them
    again; and at ``start`` when a batch already fetching, or the room,
    held back what it found.

    Args:
        run (_Run): the run read ahead in.
        start (int): where the window started.
        names (list[str]): the files sent, in run order.
        window (list[str]): the files the scan found.
        scanned (int): where the scan stopped.
    """
    if not names:
        return start if window else scanned
    at = run.at(names[-1])
    return start if at is None else at + 1


def _fitting(
    names: list[str], rows: Mapping[str, FileStat], unsized_bytes: int
) -> list[str]:
    """The first of ``names`` that fit one held batch, at least one.

    Args:
        names (list[str]): the files, in the order they are read.
        rows (Mapping[str, FileStat]): what the command found at them.
        unsized_bytes (int): estimated bytes for a file without a size.
    """
    room = READ_AHEAD_BYTES
    for i, name in enumerate(names):
        row = rows.get(name)
        size = (
            row.size
            if row is not None and row.size is not None
            else unsized_bytes
        )
        if i and size > room:
            return names[:i]
        room -= size
    return names


async def _warm(
    dispatch: DispatchFn,
    paths: list[PathSpec],
    stats: dict[str, FileStat],
    hold: bool,
) -> ReadBatch:
    """Ask the dispatcher to read ``paths`` ahead: kept in the read cache,
    or held for the command where their mount holds its data locally and
    ``hold`` says to.

    A failure is logged and dropped: each read that follows meets it, and
    the read-ahead goes on.

    Args:
        dispatch (DispatchFn): the command's dispatcher.
        paths (list[PathSpec]): the files, at least one.
        stats (dict[str, FileStat]): what the command's stats and listings
            found at them, which size a file no index holds.
        hold (bool): whether to read the files on a mount that holds its
            data locally, or only learn whether theirs does.
    """
    try:
        batch, _ = await dispatch(
            "batch_read", paths[0], paths=paths[1:], stats=stats, hold=hold
        )
    except Exception as exc:
        logger.debug("read-ahead from %s failed: %s", paths[0], exc)
        return ReadBatch(kept=True)
    if not isinstance(batch, ReadBatch):
        return ReadBatch(kept=True)
    return batch


async def dispatched_call(
    dispatch: DispatchFn, name: str, path: PathSpec, /, **kwargs: Any
) -> Any:
    """Send one call to the dispatcher and hand back its answer.

    The one way a command's file call, a cross-mount run and a relayed
    command reach a mount: the dispatcher finds the mount and judges the
    call on its way there.

    Args:
        dispatch (DispatchFn): the command's dispatcher.
        name (str): the dispatcher function.
        path (PathSpec): the path it acts on.
        **kwargs: the function's own keywords.
    """
    result, _ = await dispatch(name, path, **kwargs)
    return result


async def _dispatched_stream(
    dispatch: DispatchFn,
    path: PathSpec,
    offset: int = 0,
    size: int | None = None,
    version: str | None = None,
    alone: bool = False,
) -> AsyncIterator[bytes]:
    """A command's streamed read of the stored bytes, or a window of
    them, at the dispatcher, opened at the first pull, as a backend
    stream is.

    Args:
        dispatch (DispatchFn): the command's dispatcher.
        path (PathSpec): the file.
        offset (int): first byte of the window.
        size (int | None): window length, None for the rest.
        version (str | None): the token of the stat the window's file
            was sized by, which a store that checks one holds it to;
            None pins nothing.
        alone (bool): whether the read starts no batch of the files around
            it (``ReadAhead``).
    """
    window: dict[str, Any] = {"offset": offset, "size": size}
    if version is not None:
        window["version"] = version
    if alone:
        window["alone"] = True
    data, _ = await dispatch(
        "read", path, stream=True, filetype=None, **window
    )
    source = ensure_stream(data)
    try:
        async for chunk in source:
            yield chunk
    finally:
        await close_quietly(source)


async def _dispatched_stat(dispatch: DispatchFn, path: PathSpec) -> FileStat:
    """A command's stat of the entry at ``path``, at the dispatcher.

    The entry itself, as lstat answers, so a link at the final name is
    the link and a trailing slash reaches what it names. The dispatcher
    merges the namespace's overlay into the row.

    Args:
        dispatch (DispatchFn): the command's dispatcher.
        path (PathSpec): the path.
    """
    found, _ = await dispatch("stat", path, nofollow=True)
    if not isinstance(found, FileStat):
        raise enoent(path)
    return found


async def _dispatched_exists(dispatch: DispatchFn, path: PathSpec) -> bool:
    """Whether an entry is at ``path``, as ``_dispatched_stat`` answers.

    Args:
        dispatch (DispatchFn): the command's dispatcher.
        path (PathSpec): the path.
    """
    try:
        await _dispatched_stat(dispatch, path)
    except FileNotFoundError as exc:
        logger.debug("nothing at %s: %s", path.virtual, exc)
        return False
    return True


def _is_namespace_dir(ctx: Context, path: PathSpec) -> bool:
    """Whether a path no backend knows is a directory the namespace owns.

    The third way a read operand can be a directory, after the explicit
    stat row and the implicit keyed-backend prefix. A directory that
    exists only because a mount or a link sits under it (``/repos`` when
    ``/repos/alpha`` is mounted) belongs to no backend at all, so the
    mount this command runs on can neither stat it nor list it, and every
    read command reported it missing while stat, file, ls, du, find and
    tree all called it a directory.

    A backend can synthesize children for a path that does not exist,
    so a dispatched stat can mistake a missing file for a directory.
    The namespace derives each child from a visible mount or link.
    Using the same names as ``namespace_listing`` keeps this check
    consistent with the listing and respects hidden mounts.

    Args:
        ctx (Context): the invocation's context, for its files.
        path (PathSpec): the operand whose stat raised ENOENT.
    """
    return bool(owed_names(ctx.vfs, path.virtual))


async def _stat_refusing_dirs(
    files: CommandFiles, ctx: Context, path: PathSpec
) -> FileStat:
    """The one place the read family decides what a directory is, shared
    by the stat and the stream chokepoints so the two cannot drift.

    Args:
        files (CommandFiles): the command's files.
        ctx (Context): the invocation's context.
        path (PathSpec): the operand.
    """
    try:
        st = await files.stat(path)
    except DotWalkError:
        raise
    except FileNotFoundError as exc:
        if not is_confirmed_missing(exc, path) and _is_namespace_dir(
            ctx, path
        ):
            raise eisdir(path) from None
        raise
    if st.type == FileType.DIRECTORY:
        raise eisdir(path)
    return st


def dir_aware_stat(files: CommandFiles, ctx: Context) -> StatFn:
    """The read family's stat, ``stat(path)``, for ``split_readable``.

    A directory operand fails with EISDIR instead of succeeding
    (via the stat type, a directory deeper keys imply included) or
    failing with ENOENT (a namespace-only mount parent, via the name
    plane), so cat/head/tail report GNU's ``Is a directory`` and keep the
    remaining operands (#457).

    Args:
        files (CommandFiles): the command's files.
        ctx (Context): the invocation's context.
    """

    async def stat(path: PathSpec) -> FileStat:
        return await _stat_refusing_dirs(files, ctx, path)

    return stat


def stat_size(
    files: CommandFiles,
) -> Callable[[PathSpec], Awaitable[int | None]]:
    """A regular file's size as its stat gives it, ``size(path)``, for a
    width GNU takes from ``st_size`` (``wc``'s columns). None for
    anything but a regular file, for a size the stat does not know, and
    for a path the stat refuses, which the command's own read reports.

    Args:
        files (CommandFiles): the command's files.
    """

    async def size(path: PathSpec) -> int | None:
        try:
            st = await files.stat(path)
        except FS_ERRORS as exc:
            logger.debug("%s: no size for a width: %s", path.virtual, exc)
            return None
        return st.size if st.type == FileType.FILE else None

    return size


def file_size(
    files: CommandFiles,
    ctx: Context,
    *,
    opened: bool = False,
    seeking: bool = False,
) -> Callable[[PathSpec], Awaitable[int | None]]:
    """A regular file's size from its stat, ``size(path)``, for a command
    whose answer is the size alone (``wc -c``), as GNU takes it from
    ``st_size``.

    None reads the file instead: for a file the read cache holds, which
    is read from there as the read it replaces would be; for a path
    pinned to an older revision, whose size the stat does not give; and
    for a stat ``regular_size`` takes no size from (a device or a pipe, a
    size the stat does not know, a file on a store that keeps permission
    bits). A directory fails with EISDIR as ``dir_aware_stat`` has it.

    A listing may be stale. Check its size against a fresh backend stat,
    unless this command fetched the listing itself.
    A version-bound seek can use this command's live probe instead, since
    the range read checks its fingerprint. A batch stat from the
    backend (``batch_stat``) already supplies that check. If the size
    changed, count the bytes the read serves, whether from the listed
    version or the current one. Otherwise keep the fingerprint in
    ``files.versions`` to pin subsequent range reads.

    Args:
        files (CommandFiles): the command's files.
        ctx (Context): the invocation's context.
        opened (bool): the caller has opened the input, so permission bits
            do not preclude using a nonzero regular-file size.
        seeking (bool): a positive size leads to a pinned range. A
            zero-size probe can only identify a file. Read it to
            find out whether it is still empty.
    """

    reading = _READINGS.get()

    async def size(path: PathSpec) -> int | None:
        if reading is not None and reading.stream is not None:
            return None
        if opened and crosses_mounts(ctx):
            return None
        if revision_for(path.virtual) is not None:
            return None
        if await files.is_warm(path):
            return None
        held = await files.batch_stat(path)
        size = regular_size(
            held
            if held is not None
            else await _stat_refusing_dirs(files, ctx, path),
            opened,
        )
        if size is None:
            return None
        if held is None:
            if ctx.vfs is None:
                return size
            now, _ = await ctx.vfs.dispatch(
                "stat",
                path,
                fresh=True,
                reuse_probe=seeking,
                reuse_listing=True,
            )
            if seeking and size == 0:
                return None
            if not isinstance(now, FileStat) or now.size != size:
                return None
            held = now
        if held.fingerprint is not None:
            files.versions[path.virtual] = held.fingerprint
        return size

    return size


async def _stream_refusing_dirs(
    files: CommandFiles, ctx: Context, path: PathSpec
) -> AsyncIterator[bytes]:
    await _stat_refusing_dirs(files, ctx, path)
    source = files.read(path)
    try:
        async for chunk in source:
            yield chunk
    finally:
        await close_quietly(source)


def dir_aware_stream(files: CommandFiles, ctx: Context) -> ReadStreamFn:
    """The per-operand read stream, ``read(path)``, the read family takes.

    The operand is stat'ed first so a directory fails with EISDIR before
    any backend read runs (a driver may answer one of a directory with an
    opaque error, not ENOENT), and an ENOENT for an implicit keyed-backend
    directory or a namespace-only mount parent is refined the same way
    ``dir_aware_stat`` does, before the generic formats the stderr line
    (#457).

    Args:
        files (CommandFiles): the command's files.
        ctx (Context): the invocation's context.
    """

    def stream(path: PathSpec) -> AsyncIterator[bytes]:
        return _stream_refusing_dirs(files, ctx, path)

    return stream


async def resolve_or_empty(
    files: CommandFiles, paths: Sequence[PathSpec], below: int = 0
) -> list[PathSpec]:
    """Expand glob operands, or [] when there is nothing to resolve.

    No operand resolves to no paths, which the generics read as stdin
    mode. Operand semantics (report-and-continue, directory refusal) live
    in the generics via ``split_readable``; this is wiring only.

    Args:
        files (CommandFiles): the command's files.
        paths (Sequence[PathSpec]): Raw path operands (may hold globs).
        below (int): how many levels under each operand the command lists.
    """
    return await files.resolve_glob(paths, below=below) if paths else []


def refuse_reveal(
    src: PathSpec, dst: PathSpec, access: SessionAccess | None = None
) -> None:
    """Refuse a relocation that would surface a hidden path.

    A rename or a native directory copy re-anchors everything below its
    source, and a hide's coverage does not move with the content, so
    hidden bytes would land at paths the session can see. EACCES on the
    source, which mv and cp render in GNU's permission-denied voice.
    Only a directory has anything below it to re-anchor, so callers
    check this for a source they know is a directory and skip it for a
    file.

    Args:
        src (PathSpec): the subtree being moved or copied.
        dst (PathSpec): where it would land.
        access (SessionAccess | None): the session the command runs as,
            else the current one.
    """
    if move_reveals(session_visibility(access), src.virtual, dst.virtual):
        raise eacces(src.virtual)


def feeds_pipe() -> bool:
    """Whether this stage writes into a pipe a downstream reader can close."""
    session = current_caller().session
    waits = session.job_waits if session is not None else None
    return (
        waits is not None
        and waits.output.target.pipe_for(Channel.STDOUT) is not None
    )


def command_files(
    ctx: Context,
    paths: Sequence[PathSpec] = (),
    *,
    consume_all: bool = False,
    metadata_fields: MetadataFields = MetadataFields.ALL,
    pipe_copy: Literal["early_stop", "follow_reader"] | None = None,
) -> CommandFiles:
    """The files of the command ``ctx`` runs, its operands ``paths``.

    Every call goes to the dispatcher through ``ctx.vfs``, which refuses
    a read of a directory and a write to a slash-terminated name and
    fills a stat's unknown size from the read cache. A command on one
    mount reads the stored bytes (``filetype=None``), its whole reads
    warmed ahead of themselves (``ReadAhead``), and, as the factory
    hands it on (``with_reading``), each operand's read cut into pieces.
    A run across mounts (``crosses_mounts``) reads each operand as the
    command that asked for it, through the path's renderer, after a stat
    that refuses a directory, and lists with no boundary to stop at.

    Args:
        ctx (Context): the invocation's context.
        paths (Sequence[PathSpec]): the command's path operands.
        metadata_fields (MetadataFields): fields observed by this command.
        consume_all (bool): each opened operand is read through EOF
            before its result is emitted, as for counts or digests.
            A pipe reader can close before that point.
        pipe_copy (str | None): a byte-for-byte copy can stop early
            once the pipe is broken. With ``follow_reader`` it can also
            request a whole read when the reader commits to draining it.

    Raises:
        TypeError: the command ran outside a workspace, with no files to
            read.
    """
    vfs = ctx.vfs
    if vfs is None:
        name = ctx.spec.name if ctx.spec is not None else ""
        raise TypeError(f"{name}: no workspace files")
    mounts = mounts_of(ctx)
    crossing = crosses_mounts(ctx)
    session = current_caller().session
    waits = session.job_waits if session is not None else None
    pipe = (
        waits.output.target.pipe_for(Channel.STDOUT)
        if waits is not None
        else None
    )
    # Redirects and background jobs inherit the stage's waits but replace its output.
    output_pipe = (
        pipe
        if session is not None
        and waits is not None
        and session.job_output is waits.output
        and session.exec_stdout is None
        and session.exec_stderr is None
        else None
    )
    copy_pipe = (
        output_pipe
        if pipe_copy is not None
        and len(paths) == 1
        and paths[0].pattern is None
        and not crossing
        else None
    )
    # What the mount can do is the serving mount's to say: an option can
    # route the command to it with no operand there (`shuf -i 1-1
    # -o /ram/out` typed on another mount).
    home = mount_root(ctx)
    anchor = home + "/"

    ahead = ReadAhead(
        vfs.dispatch,
        paths,
        None if mounts is None else mounts.walk_limit,
        excluded_by(mounts),
        None if mounts is None else mounts.concurrent_reads,
        metadata_fields=metadata_fields
        if mounts is not None
        and mounts.answers is not None
        and mounts.answers(anchor, "metadata_projection")
        else MetadataFields.ALL,
        consume_all=consume_all
        if pipe is None
        else copy_pipe is not None and pipe_copy == "follow_reader",
        copy_pipe=copy_pipe,
        output_pipe=output_pipe,
    )
    dispatch = ahead.dispatch
    reading = None if crossing else _READINGS.get()
    offered: FileBatch | None = None
    operands_due: Sequence[PathSpec] | None = None
    fetching = asyncio.Lock()
    take_once = False
    prefix: int | None = None
    suffix: int | None = None
    search_rows = SearchRowsHeld()

    async def call(name: str, path: PathSpec, /, **kwargs: Any) -> Any:
        return await dispatched_call(dispatch, name, path, **kwargs)

    raw_stat: StatFn
    raw_readdir: ReaddirFn
    raw_stream: Callable[[PathSpec, bool], AsyncIterator[bytes]]
    if crossing:
        # A run across mounts can hand its output on as it drains, after
        # its handler returned (``streams``): every call these files make
        # opens as the command that built them, whenever it is made.
        caller = current_caller()

        async def crossing_stat(path: PathSpec) -> FileStat:
            found, _ = await dispatch("stat", path, nofollow=True)
            return cast(FileStat, found)

        async def crossing_readdir(
            path: PathSpec,
            nofollow: bool = False,
            limit: int | None = None,
            *,
            remaining_depth: int = 1,
        ) -> list[str]:
            entries, _ = await dispatch(
                "readdir",
                path,
                **listing_options(path, limit, remaining_depth),
            )
            return cast(list[str], entries)

        def crossing_stream(
            path: PathSpec, alone: bool
        ) -> AsyncIterator[bytes]:
            return caller_stream(dispatch, caller, path)

        raw_stat = awaits_as(caller, crossing_stat)
        raw_readdir = awaits_as(caller, crossing_readdir)
        raw_stream = crossing_stream
    else:

        async def stat_at(path: PathSpec) -> FileStat:
            await fetch_operands()
            if offered is not None:
                row = await offered.stat(path)
                if row is not None:
                    return row
            return await _dispatched_stat(dispatch, path)

        async def readdir_at(
            path: PathSpec,
            nofollow: bool = False,
            limit: int | None = None,
            *,
            remaining_depth: int = 1,
        ) -> list[str]:
            asked = listing_options(path, limit, remaining_depth)
            if nofollow:
                asked["nofollow"] = True
            return cast(list[str], await call("readdir", path, **asked))

        replaced = reading.stream if reading is not None else None

        async def held_stream(
            path: PathSpec, batch: FileBatch
        ) -> AsyncIterator[bytes]:
            data = await batch.read(path, take=take_once)
            if data is not None:
                yield data
                return
            source = _dispatched_stream(dispatch, path)
            try:
                async for chunk in source:
                    yield chunk
            finally:
                await close_quietly(source)

        async def fetched_stream(
            path: PathSpec, alone: bool
        ) -> AsyncIterator[bytes]:
            await fetch_operands()
            source = stream_at(path, alone)
            try:
                async for chunk in source:
                    yield chunk
            finally:
                await close_quietly(source)

        def stream_at(path: PathSpec, alone: bool) -> AsyncIterator[bytes]:
            if operands_due is not None or fetching.locked():
                return fetched_stream(path, alone)
            if offered is not None and prefix is None and suffix is None:
                return held_stream(path, offered)
            if replaced is not None:
                own = replaced(ctx, path)
                if own is not None:
                    return own
            if offered is not None:
                return _dispatched_stream(vfs.dispatch, path)
            return _dispatched_stream(dispatch, path, alone=alone)

        raw_stat = stat_at
        raw_readdir = readdir_at
        raw_stream = stream_at

    async def is_warm(path: PathSpec) -> bool:
        # A run across mounts runs in no mount's cache scope: it takes an
        # operand's size from its stat, warm or not.
        if crossing:
            return False
        await fetch_operands()
        if (
            offered is not None
            and prefix is None
            and suffix is None
            and path.virtual in offered.paths
            and offered.candidates_current(path)
        ):
            return True
        held, _ = await dispatch("read", path, filetype=None, warm=True)
        return held is True

    async def batch_stat(path: PathSpec) -> FileStat | None:
        await fetch_operands()
        return None if offered is None else await offered.stat(path)

    versions: dict[str, str] = {}

    def read(
        path: PathSpec, offset: int = 0, size: int | None = None
    ) -> AsyncIterator[bytes]:
        if not offset and size is None:
            return read_found(path, ahead.searched)
        source = _dispatched_stream(
            dispatch,
            path,
            offset=offset,
            size=size,
            version=versions.get(path.virtual),
        )
        return (
            chunks(source) if reading is not None and reading.split else source
        )

    def read_found(path: PathSpec, alone: bool) -> AsyncIterator[bytes]:
        source = raw_stream(path, alone)
        return (
            chunks(source) if reading is not None and reading.split else source
        )

    table = links_of(ctx)
    links = None if crossing else table
    access = None if crossing or ctx.session is None else ctx.session.access()

    async def exists(path: PathSpec) -> bool:
        return await _dispatched_exists(dispatch, path)

    async def write(path: PathSpec, data: ByteSource) -> None:
        await call("write", path, data=data)

    async def append(path: PathSpec, data: ByteSource) -> None:
        await call("append", path, data=data)

    async def pwrite(path: PathSpec, data: ByteSource, offset: int) -> None:
        await call("pwrite", path, data=data, offset=offset)

    async def mkdir(path: PathSpec, parents: bool = False) -> None:
        await call("mkdir", path, parents=parents)

    async def unlink(path: PathSpec) -> None:
        await call("unlink", path)

    async def rmdir(path: PathSpec) -> None:
        await call("rmdir", path)

    async def rm_r(path: PathSpec) -> None:
        await call("rm_r", path)

    async def rename(src: PathSpec, dst: PathSpec) -> None:
        await call("rename", src, dst=dst)

    async def copy(src: PathSpec, dst: PathSpec) -> None:
        await call("copy", src, dst=dst)

    async def dir_copy(src: PathSpec, dst: PathSpec) -> None:
        await call("dir_copy", src, dst=dst)

    async def truncate(
        path: PathSpec, length: int, no_create: bool = False
    ) -> None:
        await call("truncate", path, length=length, no_create=no_create)

    async def set_attrs(
        path: PathSpec, fields: SetAttrFields
    ) -> dict[str, int | str]:
        return cast(
            dict[str, int | str], await call("setattr", path, **fields)
        )

    async def stat_many(paths: list[PathSpec]) -> dict[str, FileStat]:
        if not answers("read_many"):
            return {}
        batch = await call(
            "read_many", paths[0], paths=paths[1:], first_lines=0
        )
        if not isinstance(batch, FileBatch):
            return {}
        rows: dict[str, FileStat] = {}
        for path in paths:
            row = await batch.stat(path)
            if row is not None:
                rows[path.virtual] = row
        return rows

    async def read_many(
        resolved: Sequence[PathSpec],
        *,
        first_lines: int | None = None,
        last_lines: int | None = None,
        once: bool = False,
    ) -> None:
        ahead.noted([path for path in resolved if not is_stdin(path)])
        await offer(
            resolved,
            first_lines=first_lines,
            last_lines=last_lines,
            once=once,
        )

    async def offer(
        resolved: Sequence[PathSpec],
        *,
        first_lines: int | None = None,
        last_lines: int | None = None,
        once: bool = False,
    ) -> None:
        nonlocal offered, prefix, suffix, take_once
        operands = [path for path in resolved if not is_stdin(path)]
        # A list names files anywhere, so it is their mount that is asked.
        if not operands or not answers("read_many", operands[0].virtual):
            return
        batch = await call(
            "read_many",
            operands[0],
            paths=operands[1:],
            first_lines=first_lines,
            last_lines=last_lines,
        )
        if isinstance(batch, FileBatch):
            offered, prefix, suffix = batch, first_lines, last_lines
            # A duplicate or an unresolved operand could read a file twice.
            take_once = once and len(batch.paths) == len(resolved)
            if first_lines is None and last_lines is None:
                ahead.answered(batch.paths)

    def read_operands(
        resolved: Sequence[PathSpec], *, stops: bool = False
    ) -> None:
        nonlocal operands_due
        if len(resolved) < 2 or (stops and feeds_pipe()):
            return
        ahead.every_operand = True
        ahead.noted([path for path in resolved if not is_stdin(path)])
        if not crossing:
            operands_due = resolved

    def reads_window(files: Sequence[PathSpec]) -> None:
        nonlocal operands_due
        named = [path for path in files if not is_stdin(path)]
        ahead.reads_window(named)
        if named and not crossing:
            operands_due = named

    async def fetch_operands() -> None:
        """Ask for the files ``read_operands`` or ``reads_window`` named, at
        the first look at one; a look beside it waits for the same answer.
        Where the mount
        fails to answer, each operand is read on its own, as it would be
        without the batch."""
        nonlocal operands_due
        if operands_due is None and not fetching.locked():
            return
        async with fetching:
            if operands_due is not None:
                named, operands_due = operands_due, None
                try:
                    await offer(named)
                except Exception as exc:
                    logger.debug(
                        "read-ahead from %s failed: %s", named[0].virtual, exc
                    )

    async def window(
        path: PathSpec, n: int, name: str, requested: int | None
    ) -> bytes | None:
        if offered is not None and requested == n:
            data = await offered.read(path)
            if data is not None:
                return data
        if not answers(name):
            return None
        return cast(bytes | None, await call(name, path, n=n))

    async def line_count(path: PathSpec) -> int | None:
        return cast(int | None, await call("line_count", path))

    async def checksum(path: PathSpec, algorithm: str) -> str | None:
        return cast(
            str | None, await call("checksum", path, algorithm=algorithm)
        )

    async def follow(
        path: PathSpec, n: int, interval: float
    ) -> AsyncIterator[bytes] | None:
        return cast(
            AsyncIterator[bytes] | None,
            await call("follow", path, n=n, interval=interval),
        )

    declined: tuple[str, str, bool, bool] | None = None

    async def files_containing(
        path: PathSpec,
        text: str,
        *,
        whole_word: bool,
        ignore_case: bool,
        prune: bool = False,
    ) -> list[PathSpec] | None:
        nonlocal declined
        if prune and (
            crossing or (reading is not None and reading.stream is not None)
        ):
            return None
        query = (path.virtual, text, whole_word, ignore_case)
        if query == declined:
            return None
        try:
            return cast(
                list[PathSpec] | None,
                await call(
                    "files_containing",
                    path,
                    text=text,
                    whole_word=whole_word,
                    ignore_case=ignore_case,
                    **({"prune": True} if prune else {}),
                ),
            )
        except WalkDeclinedError as exc:
            if not prune:
                raise
            logger.debug("grep candidate search declined: %s", exc)
            declined = query
            return None

    async def lines_containing(
        path: PathSpec, text: str, *, ignore_case: bool
    ) -> ByteSource | None:
        return cast(
            ByteSource | None,
            await call(
                "lines_containing", path, text=text, ignore_case=ignore_case
            ),
        )

    async def search_files(
        path: PathSpec,
        query: FileSearchQuery,
        *,
        inline_bytes: int,
        prune: bool,
        kept: bool = True,
        page_files: int | None = None,
        ends_at: Callable[[PathSpec], bool] | None = None,
    ) -> FileBatch | SearchCursor | None:
        # An answer the command drops (an ask whether the mount refuses)
        # holds nothing of the allowance its kept answers share.
        held = search_rows if kept else SearchRowsHeld()
        collector = BatchCollector(page_files, held, ends_at)
        try:
            batch = cast(
                FileBatch | SearchCursor | None,
                await call(
                    "search_files",
                    path,
                    search_budget=collector,
                    query=query,
                    inline_bytes=inline_bytes,
                    prune=prune,
                ),
            )
        except BaseException:
            if collector.cursor is not None:
                await collector.cursor.aclose()
            raise
        if batch is None:
            return None
        # With no literals an empty answer proves nothing: a mount that
        # matches only literals finds none in an empty list, so the walk
        # reads the files as when it declines.
        if not query.texts:
            if isinstance(batch, SearchCursor):
                if batch.empty:
                    await batch.aclose()
                    return None
            elif not batch.paths:
                return None
        ahead.searched |= kept
        return batch

    def answers(name: str, at: str = anchor) -> bool:
        if (
            name in {"read_range", "search_files", "read_many"}
            and reading is not None
            and reading.stream is not None
        ):
            return False
        if crossing:
            return name in _CROSSING_CALLS or name == "read_tree"
        return (
            mounts is not None
            and mounts.answers is not None
            and mounts.answers(at, name)
        )

    limit = (
        -1
        if mounts is None or mounts.walk_limit is None
        else mounts.walk_limit(anchor)
    )
    read_tree = dispatched_read_tree(
        dispatch,
        mount_view(vfs),
        None if table is None else functools.partial(link_location, table),
        crossing,
    )
    walk_tree = dispatched_walk_tree(
        dispatch,
        None if crossing else mount_view(vfs),
        None if table is None else functools.partial(link_location, table),
    )
    expr = ctx.find
    if (
        expr is not None
        and expr.maxdepth is None
        and not expr.depth_first
        and find_eval.tree_has(expr.tree, (find_types.Quit, find_types.Prune))
    ):
        read_tree = defer_subtrees(
            read_tree, streamed=walk_tree if answers("walk_tree") else None
        )

    async def stat_path(path: str | PathSpec) -> FileStat | None:
        return await resolve_path_stat(
            dispatch, PathSpec.from_str_path(path, cwd="/")
        )

    return CommandFiles(
        stat=raw_stat,
        stat_path=stat_path,
        exists=exists,
        readdir=raw_readdir,
        read=read,
        read_found=read_found,
        is_warm=is_warm,
        batch_stat=batch_stat,
        write=write,
        append=append,
        pwrite=pwrite,
        mkdir=mkdir,
        unlink=unlink,
        rmdir=rmdir,
        rm_r=rm_r,
        rename=rename,
        copy=copy,
        dir_copy=dir_copy,
        truncate=truncate,
        set_attrs=set_attrs,
        read_many=read_many,
        read_operands=read_operands,
        reads_window=reads_window,
        reads_every=ahead.reads_every,
        reads_files=ahead.reads_files,
        reads_next=ahead.reads_next,
        searched=lambda: ahead.searched,
        reads_on=ahead.reads_on,
        reads_end=ahead.reads_end,
        reads_tree=lambda root, names: ahead.reads_tree(
            root,
            names,
            mounts.search_limit(root)
            if mounts and mounts.search_limit
            else None,
        ),
        first_lines=lambda path, n: window(path, n, "first_lines", prefix),
        last_lines=lambda path, n: window(path, n, "last_lines", suffix),
        line_count=line_count,
        checksum=checksum,
        follow=follow,
        read_tree=read_tree,
        walk_tree=walk_tree,
        files_containing=files_containing,
        search_files=search_files,
        lines_containing=lines_containing,
        resolve_glob=make_resolve_glob(
            raw_readdir,
            limit,
            raw_stat,
            links.target_stat if links is not None else None,
            access,
            follow_of(ctx),
            ahead.noted,
            concurrent_reads=mounts.concurrent_reads if mounts else None,
            exact_stat=raw_stat if not crossing and answers("stat") else None,
            stat_many=None if crossing else stat_many,
        ),
        answers=lambda name: (
            (prefix is not None and name == "first_lines")
            or (suffix is not None and name == "last_lines")
            or answers(name)
        ),
        versions=versions,
    )

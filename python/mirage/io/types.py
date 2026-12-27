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

from collections.abc import (
    AsyncGenerator,
    AsyncIterator,
    Awaitable,
    Callable,
    Sequence,
)
from contextlib import aclosing
from dataclasses import dataclass, field
from io import BytesIO
from typing import Any, Generic, Literal, Protocol, TypeVar

from opentelemetry.trace import SpanContext

from mirage.errors.fs import ebadf, fs_error
from mirage.errors.types import FsCondition
from mirage.io.cooperative import chunks
from mirage.io.memory import check_memory
from mirage.io.pipe import BytePipe
from mirage.types import FileStat, PathSpec, PolicyDecision, Producer

ByteSource = bytes | AsyncIterator[bytes]
StreamName = Literal["stdout", "stderr"]
# What a result said on stderr, newest piece first, each linked to what
# came before it, so another piece links on without copying the rest.
Said = tuple[bytes, "Said | None"]
# What fstat answers of the file a redirect opened standard input on,
# asked only by a command that wants it; None when nothing answers there.
FstatFn = Callable[[], Awaitable[FileStat | None]]


class OpenedStat:
    """What fstat answers for the file a redirect opened, as a
    descriptor holds the file and not its name: the stat of the name the
    file has now (``where``, which the dispatcher moves along a rename
    the line makes), read as asked, so what changes the file shows; and
    once the line removes the file or renames another over it, the stat
    it had just before (``keep``). Asking costs a stat and opening none,
    so an input no command asks about adds no op.

    Args:
        stat (Callable[[PathSpec], Awaitable[FileStat | None]]): stats a
            name.
        where (PathSpec): the name the redirect opened, its links
            followed.
        measure (Callable[[PathSpec], Awaitable[int | None]] | None): the
            length a command may seek by at a name (``size``); None
            vouches for none, so every command reads the file through.
    """

    def __init__(
        self,
        stat: Callable[[PathSpec], Awaitable[FileStat | None]],
        where: PathSpec,
        measure: Callable[[PathSpec], Awaitable[int | None]] | None = None,
    ) -> None:
        self._stat = stat
        self._measure = measure
        self.where = where
        self._kept = False
        self._found: FileStat | None = None

    async def __call__(self) -> FileStat | None:
        if self._kept:
            return self._found
        return await self._stat(self.where)

    def keep(self, found: FileStat | None) -> None:
        """Answer ``found`` from now on, the file's name gone; the first
        one kept stays.

        Args:
            found (FileStat | None): the file's stat while it had the
                name.
        """
        if not self._kept:
            self._found, self._kept = found, True

    def named(self) -> PathSpec | None:
        """The name the file has now, which a command that reads it by
        name reads it through: the one it was opened by, moved along a
        rename the line makes; None once it has none (``keep``)."""
        return None if self._kept else self.where

    async def size(self) -> int | None:
        """The file's length for a command that seeks past what it does
        not read (``wc -c < f``, ``tail < f``), as ``measure`` vouches
        for it at the name the file has now; None to read the file
        through, and once it has no name (``keep``)."""
        if self._kept or self._measure is None:
            return None
        return await self._measure(self.where)


@dataclass(frozen=True, slots=True)
class OutputEvent:
    stream: StreamName
    data: bytes


class DeviceInput(bytes):
    """Standard input redirected from a character device (``< /dev/null``).

    It reads as the bytes it holds, like any other stdin, and tells a
    command that asks whether a file, FIFO or socket is attached that none
    is: ripgrep asks before it searches stdin rather than the working
    directory (grep_cli::is_readable_stdin).

    Args:
        fstat (FstatFn | None): the device's stat, as fstat answers it;
            None when nothing says which device.
        path (str | None): the device the redirect opened, its links
            resolved, which descriptor 0's own link names; None when
            nothing says which.
    """

    fstat: FstatFn | None
    path: str | None

    def __new__(
        cls, fstat: FstatFn | None = None, path: str | None = None
    ) -> "DeviceInput":
        made = super().__new__(cls)
        made.fstat = fstat
        made.path = path
        return made


class DirectoryInput(AsyncIterator[bytes]):
    """Standard input redirected from a directory (``< dir``).

    open(2) lets a directory open for reading and every read of it fails,
    so each pull raises EISDIR on standard input's name, which the command
    reports as its own read error; and it tells a command that asks what
    is attached that a directory is, without a read, as GNU diff's fstat
    learns it, and which one, so an operand naming it is the same file.

    Args:
        path (str | None): the directory, its links resolved; None when
            nothing says which.
        fstat (FstatFn | None): the directory's stat, as fstat answers
            it; None when nothing says which.
    """

    def __init__(
        self, path: str | None = None, fstat: FstatFn | None = None
    ) -> None:
        self.path = path
        self.fstat = fstat

    async def __anext__(self) -> bytes:
        raise fs_error("-", FsCondition.EISDIR)


class UnreadableInput(AsyncIterator[bytes]):
    """Standard input on a descriptor no read can use: one open for
    writing only (``0<&1``), or none at all (``<&-``).

    Every pull raises EBADF on standard input's name, which the command
    reports as its own read error, however often it reads. With no
    descriptor at all the fstat a command takes of what is attached and
    the close it makes after reading fail too, which it reports in its
    own words (``cat: closing standard input``); ``read`` says whether
    this command pulled, so it has something to close.

    Args:
        closed (bool): no descriptor is open, rather than one open for
            writing only.
    """

    def __init__(self, closed: bool) -> None:
        self.closed = closed
        self.read = False

    async def __anext__(self) -> bytes:
        self.read = True
        raise ebadf("-", unopened=self.closed)


class PipeEnd(Protocol):
    """The live pipe a ``PipeStream`` reads, for a descriptor reading on
    after it."""

    pipe: BytePipe

    def stream(self, path: PathSpec) -> AsyncGenerator[bytes, None]: ...


@dataclass(frozen=True, slots=True)
class ClosedPipe:
    """How a writer answers its stdout's reader going away instead of
    dying of SIGPIPE (``tee -p``).

    Args:
        stderr (bytes): what it says about it.
        exit_code (int | None): the status it ends with, None to keep its
            own.
    """

    stderr: bytes = b""
    exit_code: int | None = None


class PipeStream(AsyncIterator[bytes]):
    """A streamed read of a live pipe (a process substitution's ``/dev/fd/N``),
    which another task is still writing, so its reader takes the bytes as
    they come.

    Args:
        stream (AsyncIterator[bytes]): the pipe's opened read.
        path (PathSpec): the descriptor it was opened at.
        end (PipeEnd): the pipe itself.
    """

    def __init__(
        self, stream: AsyncIterator[bytes], path: PathSpec, end: PipeEnd
    ) -> None:
        self._stream = stream
        self.path = path
        self.end = end

    async def __anext__(self) -> bytes:
        return await anext(self._stream)

    async def aclose(self) -> None:
        closer = getattr(self._stream, "aclose", None)
        if closer is not None:
            await closer()


class SeekableInput(Protocol):
    """A descriptor on the regular file a redirect opened, which says
    where reading stands and moves to the end without reading the
    rest, as lseek does (``SharedInput``).
    """

    path: str | None

    async def remaining(self) -> tuple[int, int] | None: ...

    async def seek_to(self, end: int) -> None: ...

    def named(self) -> str | None: ...


class SizedInput(AsyncIterator[bytes]):
    """Standard input read from a regular file, cut into pieces on its way
    to a command, which still answers the file's stat as ``fstat`` does
    (``wc < file`` sizes its columns by it).

    Args:
        stream (AsyncIterator[bytes]): the pieces.
        fstat (FstatFn): the file's stat.
        path (str | None): the file, its links resolved, which descriptor
            0's own link names; None when nothing says which.
        origin (SeekableInput | None): the descriptor the pieces are
            cut from, which a command that seeks reads instead
            (``tail < f``, ``wc -c < f``); None when there is none.
    """

    def __init__(
        self,
        stream: AsyncIterator[bytes],
        fstat: FstatFn,
        path: str | None = None,
        origin: SeekableInput | None = None,
    ) -> None:
        self._stream = stream
        self.fstat = fstat
        self.path = path
        self.origin = origin

    async def __anext__(self) -> bytes:
        return await anext(self._stream)

    async def aclose(self) -> None:
        closer = getattr(self._stream, "aclose", None)
        if closer is not None:
            await closer()


# The shape every command returns: a live stdout stream (None when
# buffered into the result) and the command's outcome.
CommandOutput = tuple["ByteSource | None", "IOResult"]


@dataclass(slots=True)
class OutputState:
    """Settlement of a result whose fields fill in as its output drains.

    ``finish`` runs every callback each time it is called, so a field
    changed after the output ended (a failure framed onto stderr) is
    settled again.
    """

    settled: bool = False
    callbacks: list[Callable[[], None]] = field(default_factory=list)

    def finish(self) -> None:
        self.settled = True
        for callback in self.callbacks:
            callback()


async def materialize(stream: ByteSource | None) -> bytes:
    """Consume a ByteSource and return bytes."""
    if stream is None:
        return b""
    if isinstance(stream, bytes):
        return stream
    with BytesIO() as output:
        async with aclosing(chunks(stream)) as source:
            async for chunk in source:
                check_memory(output.tell() + len(chunk))
                output.write(chunk)
        return output.getvalue()


@dataclass(frozen=True, slots=True)
class PathRecord:
    """One path a command reports, before its output is rendered.

    A line spanning mounts renders every mount's records as one output:
    find's actions run over every match, du's rows derive from every
    file counted, wc lays every row out with one width and one total.

    Args:
        path (PathSpec): the path the record names.
        run (int): the start point or operand it belongs to, in operand
            order, so a nested or repeated start point stays its own
            traversal (GNU walks each to completion before the next).
        size (int | None): du's bytes for a file it counted; None for
            a directory its walk met, the operand's own included.
        values (tuple[int, ...]): wc's counts for the row, in GNU's
            column order.
        modified (str | None): du's time for the entry under ``--time``,
            as its walk read it.
        actions (tuple[int, ...] | None): the places, in find's list of
            actions, of the ones the row reached, in the order it
            reached them; None for a row of an expression that prints by
            itself.
    """

    path: PathSpec
    run: int = 0
    size: int | None = None
    values: tuple[int, ...] = ()
    modified: str | None = None
    actions: tuple[int, ...] | None = None


class PathRow(Protocol):
    """A row a command hands over: it names the path it shows."""

    @property
    def path(self) -> PathSpec: ...


RowT = TypeVar("RowT", bound=PathRow)


@dataclass(frozen=True)
class Rows(Generic[RowT]):
    """A command's output as rows, each naming the path it shows, and
    the renderer that prints them.

    The command boundary drops every row whose path the session hides,
    by the rule the dispatcher refuses a call by, and renders the rest,
    so nothing the renderer prints (a name, a count, a total, a column
    width) stands for a hidden path, and no handler checks a hide of
    its own. A handler hands them over on ``IOResult.rows`` with no
    stdout; the renderer runs inside the command's timeout.

    Args:
        items (Sequence[RowT]): the rows, in the order they print.
        render (Callable[[list[RowT]], Awaitable[ByteSource | None]]):
            prints the rows the session sees; None prints nothing.
    """

    items: Sequence[RowT]
    render: Callable[[list[RowT]], Awaitable[ByteSource | None]]


@dataclass
class OpReport:
    """The dispatcher's account of what actually ran, filled in place.

    A caller that observes ops passes one per dispatch and reads it
    back whatever happens next: the dispatcher stamps it the moment an op
    completes, before invalidation, the post gate, or an output cap
    run, so a failure in any of those cannot erase the fact that the
    backend already did the work. Riding the result loses that fact on
    every error, and riding the exception only covers exceptions the
    dispatcher itself defines; a report object covers a foreign error (a
    cache-store outage, an invalid policy return) the same way.

    Args:
        completed (bool): the op ran against its answering store. False
            until the dispatcher says otherwise, so a refusal at a pre gate
            or a backend failure leaves nothing to record.
        source (str | None): who answered, when that was not the owning
            mount: "ram" for a warm file-cache hit and for a synthetic
            namespace answer, since neither contacted a backend. None
            means the owning mount answered.
        bytes (int | None): bytes the answering store moved, when the
            delivered result no longer measures them. None means "the
            result is the measure".
        path (str | None): the path the op ran on once the dispatcher
            followed its links, which is what a record names. None until
            the walk is done.
        store (str | None): the backing file a stat resolved to without
            running (``admit_only``): its store and the key in it, alike
            for every workspace that mounts that store. None when no
            mount answers.
    """

    completed: bool = False
    source: str | None = None
    bytes: int | None = None
    path: str | None = None
    store: str | None = None

    def served(
        self, source: str | None = None, moved: int | None = None
    ) -> None:
        """Stamp the report at the moment an op completes.

        Args:
            source (str | None): who answered, None for the owning
                mount.
            moved (int | None): bytes the answering store moved, None
                when the result is the measure.
        """
        self.completed = True
        self.source = source
        self.bytes = moved


class IOResult:
    """What a command returns beside its output: its status, its stderr
    and the facts it reports for later actions.

    ``exit_code`` is a delegating read, not a plain field, because a
    streaming command's status can depend on its content: grep returns
    its lazy stream with ``io_A`` at a provisional ``io_A.exit_code = 0``
    and settles the real value on ``io_A`` only as the stream is drained.
    ``merge()`` therefore links the merged result to its right-hand
    original instead of copying the number, and a read follows the
    link, so the value is exactly as fresh as the origin at the moment
    it is read, however many merges sit in between and however early or
    often it is read.
    An explicit write (``io.exit_code = 124``) stores locally and
    severs the link, so an aggregated or overridden status always
    wins over the lazy one (issue #43). The one rule left for callers
    is the one the shell's barriers already enforce: drain the stream
    before treating the status as final.

    On a shell result, ``span_context`` is the first recorded line's
    OpenTelemetry context. Use it to parent work after the line ends.
    It is None when the invocation opened no valid shell span.

    Args:
        records (list[PathRecord] | None): what the command found
            before it is rendered, for commands whose output a later
            step renders again (find's actions, a line spanning mounts):
            find's matches, du's files and directories, wc's rows
            without the total, in operand order. None means the command
            supplied none.
        rows (Rows[Any] | None): the command's output before it is
            rendered, handed over in place of stdout: the command
            boundary drops the rows the session cannot see and renders
            the rest. Never merged: the boundary consumes it.
        stdout (ByteSource | None): Standard output stream.
        stderr (ByteSource | None): Standard error stream.
        exit_code (int): Process exit code.
        producer (Producer | None): provenance of this result (which
            command, spanning which mounts); merge keeps the rightmost
            producer, for attribution, not ownership of aggregate output. The
            workspace boundary hands it to the policy layer as
            context. Facts ride the envelope as policy input; the
            decision a chain hands down rides beside them as
            ``decision``, written after the last method has spoken.
        decision (PolicyDecision | None): why the line did not run, when a
            policy or an unanswered ask refused it; None on every
            ordinary run. stderr stays in bash's voice, this carries
            the reason. merge keeps the rightmost record, as it does
            the producer.
        closed_stdout (ClosedPipe | None): how the command answers its
            stdout's reader going away when it does so itself (``tee
            -p``); None leaves the writer to SIGPIPE. merge keeps the
            right-hand one, whose stdout the result carries.
        limit_exit_code (int | None): the status when an output limit
            stopped the command, for one whose status says that its
            reader left (``rg``); None when both are ``exit_code``. Set
            after it, since a later write of ``exit_code`` drops it.
    """

    span_context: SpanContext | None = None

    def __init__(
        self,
        stdout: ByteSource | None = None,
        stderr: ByteSource | None = None,
        exit_code: int = 0,
        producer: Producer | None = None,
        decision: PolicyDecision | None = None,
        records: list[PathRecord] | None = None,
        closed_stdout: ClosedPipe | None = None,
        rows: Rows[Any] | None = None,
    ) -> None:
        self.stdout = stdout
        self.closed_stdout = closed_stdout
        self.limit_exit_code: int | None = None
        self.records = records
        self.rows = rows
        self._stderr: ByteSource | None = None
        self._said: Said | None = None
        self.stderr = stderr
        self.stderr_pieces: list[bytes] | None = None
        self._exit_code = exit_code
        self.output: OutputState | None = None
        self.output_finalized = False
        self.producer = producer
        self.decision = decision
        self._stream_source: IOResult | None = None

    @property
    def exit_code(self) -> int:
        if self._stream_source is not None:
            return self._stream_source.exit_code
        return self._exit_code

    @exit_code.setter
    def exit_code(self, value: int) -> None:
        self._exit_code = value
        self._stream_source = None
        self.limit_exit_code = None

    async def materialize_stdout(self) -> bytes:
        source = self.stdout
        value = await materialize(source)
        if self.stdout is source:
            self.stdout = value
        return value

    async def stdout_str(self, errors: str = "replace") -> str:
        return (await self.materialize_stdout()).decode(errors=errors)

    async def materialize_stderr(self) -> bytes:
        source = self.stderr
        value = await materialize(source)
        if self.stderr is source:
            self.stderr = value
        return value

    async def stderr_str(self, errors: str = "replace") -> str:
        return (await self.materialize_stderr()).decode(errors=errors)

    @property
    def stderr(self) -> ByteSource | None:
        """Standard error: a stream, or the bytes said so far, joined once
        when read after a merge or ``add_stderr`` linked more on."""
        said = self._said
        if said is None:
            return self._stderr
        if said[1] is not None:
            pieces: list[bytes] = []
            link: Said | None = said
            while link is not None:
                pieces.append(link[0])
                link = link[1]
            pieces.reverse()
            said = self._said = (b"".join(pieces), None)
        return said[0]

    @stderr.setter
    def stderr(self, value: ByteSource | None) -> None:
        if isinstance(value, bytes):
            self._stderr, self._said = None, (value, None)
        else:
            self._stderr, self._said = value, None

    def add_stderr(self, piece: bytes) -> None:
        """Say ``piece`` on stderr after what the command said so far:
        handed to a reader keeping errors among the output
        (``stderr_pieces``), which sends it before the next chunk, else
        linked onto ``stderr``. A command saying many as it streams adds
        each here rather than rebuilding its whole stderr.

        Args:
            piece (bytes): what the command says.
        """
        if not piece:
            return
        if self.stderr_pieces is not None:
            self.stderr_pieces.append(piece)
            return
        if self._said is None:
            self._stderr = None
        self._said = (piece, self._said)

    async def append_stderr(self, piece: bytes) -> None:
        """``add_stderr`` for a result whose stderr may still be a stream,
        which is read first.

        Args:
            piece (bytes): what the command says.
        """
        if self.stderr is not None:
            await self.materialize_stderr()
        self.add_stderr(piece)

    async def merge(self, other: "IOResult") -> "IOResult":
        # Fully consume stderr from both sides so it's never lost; what
        # the left side said is linked on, not copied.
        said = self._said
        if said is None and self._stderr is not None:
            left = await materialize(self._stderr)
            said = (left, None) if left else None
        right = await materialize(other.stderr)
        if right:
            said = (right, said)
        elif said is not None and said[1] is None and not said[0]:
            said = None
        # The exit code is not copied: the merged result reads it
        # through the link, so a lazy status settling after this merge
        # (grep's, at drain time) is still visible.
        result = IOResult(
            stdout=other.stdout,
            records=other.records,
            producer=other.producer,
            decision=(
                other.decision if other.decision is not None else self.decision
            ),
            closed_stdout=other.closed_stdout,
        )
        result._said = said
        result.output = other.output
        result.output_finalized = other.output_finalized
        result._stream_source = other
        return result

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

from collections.abc import AsyncIterator, Iterator
from contextlib import contextmanager

from mirage.context.session_context import (
    CallerToken,
    bind_caller,
    current_caller,
    current_process_id,
    reset_caller,
)
from mirage.execution.types import ProcessId
from mirage.observe.constants import LINE_RECORDS
from mirage.observe.record import (
    DROPPED,
    STAMP_FINGERPRINT_OPS,
    LetGoBytes,
    LostPaths,
    OpLog,
    OpRecord,
    Recorder,
    RecordIndex,
    changes_pin,
)
from mirage.types import PathSpec
from mirage.utils.clock import Clock, SystemClock

SYSTEM_CLOCK = SystemClock()


# Each process's id as its records name it, written once: a record per op
# otherwise held its own copy, and a clone makes tens of thousands of them.
# A process id never repeats, so the table empties past a few.
PROCESS_TEXT: dict[ProcessId, str] = {}


def _process_text() -> str | None:
    """The current process's id as its records name it, None outside
    one."""
    pid = current_process_id()
    if pid is None:
        return None
    text = PROCESS_TEXT.get(pid)
    if text is None:
        if len(PROCESS_TEXT) >= 64:
            PROCESS_TEXT.clear()
        text = PROCESS_TEXT[pid] = str(pid)
    return text


def line_version(
    index: RecordIndex, lost: LostPaths | None, key: str
) -> tuple[bool, str | None]:
    """The version the running line itself names for ``key``.

    A lost path names the version its write lost on; otherwise the newest
    version record does, a stamp its token and a retraction none.

    Args:
        index (RecordIndex): the line's records, indexed.
        lost (LostPaths | None): the line's lost paths.
        key (str): the virtual path.

    Returns:
        tuple[bool, str | None]: whether the line knows ``key`` at all,
        and the version it names.
    """
    if lost is not None and lost.holds(key):
        return True, lost.version(key)
    rec = index.newest_version(key)
    if rec is None:
        return False, None
    if rec.op in STAMP_FINGERPRINT_OPS:
        return True, rec.fingerprint or None
    return True, None


def fresh_recorder(
    op_log: OpLog | None = None, clock: Clock | None = None
) -> Recorder:
    """An empty recorder, for a line or a call outside one.

    Args:
        op_log (OpLog | None): the workspace op log a line hands
            its records to, None for a file call's own.
        clock (Clock | None): the workspace clock its ops are timed and
            stamped on; None is the system clock.
    """
    sink: list[OpRecord] = []
    return Recorder(
        sink=sink,
        lost=LostPaths(sink),
        index=RecordIndex(sink),
        op_log=op_log,
        clock=clock if clock is not None else SYSTEM_CLOCK,
        let_go=None if op_log is None else LetGoBytes(),
    )


class RecordingScope:
    """Op-collection scope for one typed line.

    Opening puts a fresh Recorder on the contextvar; ``close()``
    restores whatever was active before (token-based, so scopes nest
    correctly and errors can't leave a dangling recorder). An inactive
    scope is inert: the executor's internal evaluations ($(), source,
    eval, xargs, ...) construct one so their ops flow into the
    enclosing typed line's scope instead of opening their own.

    Args:
        active (bool): False joins the enclosing scope instead of
            opening a new one.
        op_log (OpLog | None): the workspace op log the line
            hands its records to, which a file call of that workspace
            made on the line joins.
        clock (Clock | None): the workspace clock the line's ops are
            timed and stamped on; None is the system clock.
    """

    def __init__(
        self,
        active: bool = True,
        op_log: OpLog | None = None,
        clock: Clock | None = None,
    ) -> None:
        self.records: list[OpRecord] = []
        self.let_go: LetGoBytes | None = None
        self._token = None
        if active:
            rec = fresh_recorder(op_log, clock)
            self.records = rec.sink
            self.let_go = rec.let_go
            self._token = bind_caller(
                current_caller().changed({"recorder": rec})
            )

    def close(self) -> None:
        """Restore the previous recorder. Idempotent."""
        if self._token is not None:
            reset_caller(self._token)
            self._token = None


def active_records() -> list[OpRecord] | None:
    """The enclosing typed line's records, or None outside one.

    A nested evaluation ($(), eval, source, xargs) opens an inert scope
    that collects nothing of its own, and its IOResult does not always
    reach the enclosing line (TypeScript returns only its streams). It
    applies against the part of these it added, so its own write records
    decide what the nested apply keeps.

    Returns:
        list[OpRecord] | None: the active recorder's sink, or None.
    """
    rec = current_caller().recorder
    return rec.sink if rec is not None else None


@contextmanager
def command_records(own: bool = False) -> Iterator[list[OpRecord]]:
    """Collect the records the running command itself emits.

    Yields a fresh list that :func:`record` and :func:`record_stream`
    append to, beside the line's sink, while the block runs. A nested
    block opens its own list, and a concurrent task keeps the list its
    context was copied with, so a pipeline stage never sees a sibling
    stage's records. Nothing is collected outside a recording scope.
    Each record also reaches the list of the nearest block opened with
    ``own``, which gathers everything the calls under it record.

    Args:
        own (bool): open a command's list: the dispatcher calls under
            it add to it too, and it takes nothing for the block around
            it, so a command reading another's output is not charged
            with that command's reads.

    Yields:
        list[OpRecord]: the command's own records, shared with the
        line's sink.
    """
    mine: list[OpRecord] = []
    held = current_caller().command_sink
    command = mine if own else held[0] if held is not None else None
    token = bind_caller(
        current_caller().changed({"command_sink": (command, mine)})
    )
    try:
        yield mine
    finally:
        reset_caller(token)


def active_lost() -> LostPaths | None:
    """The running line's lost paths, None outside a recorded line."""
    rec = current_caller().recorder
    return rec.lost if rec is not None else None


def mark_lost(path: PathSpec, version: str | None = None) -> None:
    """Mark ``path`` lost on the running line, if one is recording.

    Args:
        path (PathSpec): the path whose conditional write lost.
        version (str | None): the version it lost on, if any.
    """
    context = current_caller().write_context
    if context is not None and context.lose is not None:
        context.lose(path, version)
    lost = active_lost()
    if lost is not None:
        lost.mark(path.virtual, version)


def lost_count() -> int:
    """The running line's marks so far, for a later :func:`lift_lost`."""
    lost = active_lost()
    return lost.count if lost is not None else 0


def lift_lost(path: PathSpec, upto: int, subtree: bool = False) -> None:
    """Lift the running line's marks a removal or move of ``path`` ended.

    Args:
        path (PathSpec): the path removed or moved.
        upto (int): :func:`lost_count` when the removal or move began.
        subtree (bool): the paths below it went too.
    """
    lost = active_lost()
    if lost is not None:
        lost.lift(path.virtual, upto, subtree)


def recording_active() -> bool:
    """Whether a recording context is active. Backends that need an extra
    API call to capture fingerprint or revision metadata (Drive, Graph)
    gate it on this so unrecorded reads stay single-request."""
    return current_caller().recorder is not None


def set_mount_context(mount_id: str | None) -> CallerToken:
    """Bind the mount instance that owns records in this async frame.

    Task-isolated: replaces the Recorder for the current task via
    ``_recorder.set`` (the new Recorder shares the same sink list, so
    records still aggregate together). Binds the unrecorded state again
    when no recorder is active. Returns the token for
    :func:`reset_caller`.

    Args:
        mount_id (str | None): instance identity, absent outside a mount.
    """
    outer = current_caller()
    rec = outer.recorder
    return bind_caller(
        outer.changed(
            {
                "recorder": None
                if rec is None
                else Recorder(
                    sink=rec.sink,
                    mount_id=mount_id,
                    lost=rec.lost,
                    index=rec.index,
                    clock=rec.clock,
                    let_go=rec.let_go,
                )
            }
        )
    )


async def with_mount_context(
    it: AsyncIterator[bytes], mount_id: str | None = None
) -> AsyncIterator[bytes]:
    """Wrap an async iterator so the recorder's mount_id is ``mount_id``
    during each ``__anext__`` of the underlying stream.

    Lets dispatchers preserve VFS backends as
    ``async def with yield`` while still stamping the serving mount's
    identity on records emitted lazily during stream consumption. A
    None ``mount_id`` inherits the consuming frame's.

    Args:
        it (AsyncIterator[bytes]): The stream to wrap.
        mount_id (str | None): Captured mount identity for lazy reads.
    """
    aiter = it.__aiter__()
    try:
        while True:
            previous = current_caller().recorder
            token = set_mount_context(
                mount_id
                if mount_id is not None
                else previous.mount_id
                if previous
                else None
            )
            try:
                chunk = await aiter.__anext__()
            except StopAsyncIteration:
                return
            finally:
                reset_caller(token)
            yield chunk
    finally:
        close = getattr(aiter, "aclose", None)
        if close is not None:
            await close()


class OpTimer:
    """A running stopwatch for one op, owned by the record path.

    Opened where the backend work begins and read once when the op
    finishes, so an op module hands this around instead of reading a
    clock of its own. The wall-clock stamp the record carries is taken
    at finish time, not here, on the same clock.

    Args:
        clock (Clock): the clock the op is timed and stamped on.
    """

    __slots__ = ("_start_ms", "clock")

    def __init__(self, clock: Clock) -> None:
        self.clock = clock
        self._start_ms = int(clock.monotonic() * 1000)

    @property
    def elapsed_ms(self) -> int:
        """Milliseconds elapsed since the timer was opened."""
        return int(self.clock.monotonic() * 1000) - self._start_ms


def start_op() -> OpTimer:
    """Open the record path's stopwatch for one op.

    The timer runs on the clock of the line recording the op, so an op
    of a workspace on a manual clock takes the time that clock says.
    Outside a recording nothing keeps the record, and the system clock
    times it.

    Returns:
        OpTimer: a running timer, to hand to :func:`record` or
        :func:`finish_record` when the op completes.
    """
    rec = current_caller().recorder
    return OpTimer(rec.clock if rec is not None else SYSTEM_CLOCK)


def finish_record(
    op: str,
    path: str,
    source: str,
    nbytes: int,
    timer: OpTimer,
    fingerprint: str | None = None,
    revision: str | None = None,
) -> OpRecord:
    """Close ``timer`` and build the finished record.

    The one place an op's duration and wall-clock stamp are read, both
    on the timer's clock.

    Args:
        op (str): Operation name ("read", "write").
        path (str): The full virtual path, stored as given.
        source (str): VFS name ("s3", "ram", "disk").
        nbytes (int): Bytes transferred.
        timer (OpTimer): the timer opened when the op started.
        fingerprint (str | None): Content-derived identifier returned by
            the backend (ETag, md5). Used for drift detection at replay.
        revision (str | None): Stable revision handle returned by the
            backend (S3 ``VersionId``, Drive ``revisionId``, Git SHA).
    """
    elapsed = timer.elapsed_ms
    recorder = current_caller().recorder
    return OpRecord(
        op=op,
        path=path,
        source=source,
        bytes=nbytes,
        timestamp=int(timer.clock.now() * 1000),
        duration_ms=elapsed,
        fingerprint=fingerprint,
        revision=revision,
        mount_id=recorder.mount_id if recorder is not None else None,
        process=_process_text(),
    )


def keep_record(
    records: list[OpRecord], op_rec: OpRecord, line: Recorder | None = None
) -> None:
    """Add a record to a list, and let go of the one this makes too old to
    keep: past the newest ``LINE_RECORDS`` only what a snapshot reads
    stays. A line that lost a conditional write lets nothing go, since a
    later read of the path lifts the loss.

    Args:
        records (list[OpRecord]): the list.
        op_rec (OpRecord): the record.
        line (Recorder | None): the line whose list it is, which keeps the
            bytes of what it lets go; None for a command's own list.
    """
    if op_rec is DROPPED:
        return
    records.append(op_rec)
    at = len(records) - 1 - LINE_RECORDS
    if at < 0 or records[at] is DROPPED or changes_pin(records[at]):
        return
    if line is not None and line.lost.marks:
        return
    old, records[at] = records[at], DROPPED
    if line is not None:
        line.index.forget(old, at)
        if line.let_go is not None:
            line.let_go.count(old)


def _collect(line: Recorder, op_rec: OpRecord) -> None:
    """Add a record to the running line and the running command's own
    records.

    Args:
        line (Recorder): the line.
        op_rec (OpRecord): the record.
    """
    if line.let_go is None:
        line.sink.append(op_rec)
    else:
        keep_record(line.sink, op_rec, line)
    context = current_caller().write_context
    if (
        op_rec.op != "read"
        and context is not None
        and context.observe is not None
    ):
        context.observe(op_rec)
    held = current_caller().command_sink
    if held is not None:
        command, mine = held
        keep_record(mine, op_rec)
        if command is not None and command is not mine:
            keep_record(command, op_rec)


def adopt(records: list[OpRecord]) -> None:
    """Record ``records`` here, as ``record`` would have had their calls
    run here: one request made on behalf of several calls (a batch
    write) records into a recorder of its own, and each call adopts its
    share where it runs. No-op if no recording context is active.

    Args:
        records (list[OpRecord]): the records, already finished.
    """
    rec = current_caller().recorder
    if rec is None:
        return
    for op_rec in records:
        _collect(rec, op_rec)


def record(
    op: str,
    path: str,
    source: str,
    nbytes: int,
    timer: OpTimer,
    fingerprint: str | None = None,
    revision: str | None = None,
) -> None:
    """Record a byte transfer event. No-op if no recording context is active.

    Args:
        op (str): Operation name ("read", "write").
        path (str): The full virtual path.
        source (str): VFS name ("s3", "ram", "disk").
        nbytes (int): Bytes transferred.
        timer (OpTimer): the timer opened by :func:`start_op` when the
            op started.
        fingerprint (str | None): Content-derived identifier returned by
            the backend (ETag, md5). Used for drift detection at replay.
        revision (str | None): Stable revision handle returned by the
            backend (S3 ``VersionId``, Drive ``revisionId``, Git SHA).
            Used to pin replay reads to the exact recorded version.
    """
    rec = current_caller().recorder
    if rec is None:
        return
    op_rec = finish_record(
        op,
        path,
        source,
        nbytes,
        timer,
        fingerprint=fingerprint,
        revision=revision,
    )
    _collect(rec, op_rec)


def record_stream(
    op: str,
    path: str,
    source: str,
    fingerprint: str | None = None,
    revision: str | None = None,
) -> OpRecord | None:
    """Start recording a streaming transfer. Returns a mutable OpRecord.

    The caller updates ``rec.bytes`` as chunks flow through. The record
    is appended to the active recorder immediately so it captures
    partial consumption (e.g., head stopping early). The caller may
    also assign ``rec.fingerprint`` / ``rec.revision`` after the initial
    GET response is available; passing them here is a shortcut for the
    common case where the values are known up front. Set ``rec.complete``
    after normal exhaustion, including an empty stream, never after failure
    or early close.

    Returns ``None`` if no recording context is active.

    Args:
        op (str): Operation name ("read", "write").
        path (str): The full virtual path.
        source (str): VFS name ("s3", "ram", "disk").
        fingerprint (str | None): Initial fingerprint; the caller can
            also set ``rec.fingerprint`` later.
        revision (str | None): Initial revision; the caller can also set
            ``rec.revision`` later.

    Returns:
        OpRecord | None: Mutable record, or None if not recording.
    """
    rec = current_caller().recorder
    if rec is None:
        return None
    op_rec = OpRecord(
        op=op,
        path=path,
        source=source,
        bytes=0,
        timestamp=int(rec.clock.now() * 1000),
        duration_ms=0,
        fingerprint=fingerprint,
        revision=revision,
        mount_id=rec.mount_id,
        process=_process_text(),
    )
    op_rec.complete = False
    _collect(rec, op_rec)
    return op_rec


def revision_for(path: str) -> str | None:
    """Return the revision pin for ``path`` if one is active.

    Args:
        path (str): Virtual path, mount prefix included.

    Returns:
        str | None: The pinned revision, or None if no revisions
        context is active or the path has no pin.
    """
    revs = current_caller().revisions
    if revs is None:
        return None
    return revs.get(path)

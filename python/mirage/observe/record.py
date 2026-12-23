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

from collections.abc import Iterable
from dataclasses import dataclass, field

from mirage.observe.constants import OP_LOG_RECORDS
from mirage.utils.clock import Clock, SystemClock
from mirage.utils.key_prefix import under_path

# Ops whose record carries a token describing the bytes it moved, split
# by direction: the file cache stores bytes from either `IOResult.reads`
# or `IOResult.writes` and must ask about the side it took, since one
# line can carry both for a path.
#
# `create` and `truncate` stamp a token on their own record too, but
# neither ever hands bytes to the cache: no command builder can ask for
# a create (`Operation` has no member for it) and truncate's command
# returns an empty IOResult, so no created or truncated path is ever
# listed in `IOResult.cache`. A script runtime can still issue either
# through `RuntimeFiles`, and those ops bubble into the enclosing line's
# records, which is exactly why admitting them here could only pair one
# op's token with another op's bytes.
# "append" is absent because no object store implements it and the
# backends that record one stamp no token.
# `truncate` would also need its record's `bytes` corrected before it
# could join: it reports 0 while its token describes `length` bytes, so
# the size check in the dispatcher's `_keep_written` would refuse every
# one.
READ_FINGERPRINT_OPS = frozenset({"read"})
WRITE_FINGERPRINT_OPS = frozenset({"write"})

# What snapshot drift capture asks instead, and it is a different question
# from the cache's, so these are deliberately not the two sets above.
# `STAMP_FINGERPRINT_OPS` is a superset: capture reads the record, not the
# bytes, so it has none of the pairing problem that narrowed
# `WRITE_FINGERPRINT_OPS` to one member. The three overlap on purpose --
# a write both describes and changes, and whether it carries a token is
# what tells capture which.
#
# All three hold the op names a `record()` call spells, not the op-table
# slots: the recursive delete is the `rm_recursive` slot but records as
# "rm_r", the rename op records as "rename" or "rename_prefix"
# depending on which of its two paths ran, and a copy of a whole folder
# in one request as "copy_prefix".
STAMP_FINGERPRINT_OPS = frozenset({"read", "write", "create", "truncate"})
CONTENT_CHANGING_OPS = frozenset(
    {"write", "create", "truncate", "append", "pwrite"}
)
RETRACT_FINGERPRINT_OPS = frozenset(
    {
        "unlink",
        "rm_r",
        "rmdir",
        "rename",
        "rename_prefix",
        "copy",
        "copy_prefix",
    }
)
# The subset that leaves no file at the path: the session saw it gone.
REMOVAL_OPS = frozenset({"unlink", "rm_r", "rmdir"})
# Stamps name the bytes at a path; retracts mean the line no longer knows them.
VERSION_OPS = STAMP_FINGERPRINT_OPS | RETRACT_FINGERPRINT_OPS
# The subset that moved a whole prefix, and so takes every pin beneath
# it. Membership is what the op *did*, never what it could have done:
# rename has two code paths and only one of them is a prefix walk, so it
# spells them with two names. A point op must not take a subtree: it
# touched one key, and on a keyed store the keys beneath its path are
# objects of their own.
SUBTREE_RETRACT_OPS = frozenset({"rm_r", "rename_prefix", "copy_prefix"})


@dataclass
class OpRecord:
    """A single observed I/O operation.

    Args:
        op (str): Operation type ("read", "write", "stat", "readdir", etc.).
        path (str): Virtual path, mount prefix included.
        source (str): VFS name ("s3", "ram", "disk").
        bytes (int): Bytes transferred (0 for metadata ops).
        timestamp (int): UTC epoch milliseconds.
        duration_ms (int): Wall-clock duration.
        fingerprint (str | None): On a read, on an object store's
            write, create and truncate, and on a Box, Dropbox or Google
            Drive write, the content-derived identifier the backend
            returned (e.g. S3 ``ETag``, md5, Box ``sha1``). Used to detect
            drift at replay time. Captured as the op completes, so it
            describes the bytes that op moved. None for metadata ops and
            backends that return no token.
        revision (str | None): For read ops on a backend that exposes
            stable revision handles (S3 ``VersionId``, Drive
            ``revisionId``, Git commit SHA), the value the backend
            returned. Used to pin reads at replay time so the original
            bytes can be re-fetched even if the live object has moved on.
            Strictly stronger than ``fingerprint`` — populated only by
            backends that can guarantee revision durability.
        mount_id (str | None): In-process mount identity for snapshot
            ownership checks; never used as a persisted backend revision.
    """

    op: str
    path: str
    source: str
    bytes: int
    timestamp: int
    duration_ms: int
    fingerprint: str | None = field(default=None)
    revision: str | None = field(default=None)
    mount_id: str | None = field(default=None, repr=False, compare=False)
    process: str | None = None
    complete: bool = field(default=True, init=False, repr=False, compare=False)

    @property
    def is_cache(self) -> bool:
        """Whether this op was served from the in-memory cache."""
        return self.source == "ram"

    def to_dict(self) -> dict[str, str | int | None]:
        """Public observation fields, excluding in-process mount ownership."""
        return {
            "op": self.op,
            "path": self.path,
            "source": self.source,
            "bytes": self.bytes,
            "timestamp": self.timestamp,
            "duration_ms": self.duration_ms,
            "fingerprint": self.fingerprint,
            "revision": self.revision,
            **({"process": self.process} if self.process is not None else {}),
        }


# What stands in a list for each record it let go: a plain read of no path
# that moved nothing, so the positions readers remember stay right. It never
# leaves the list (``held_records``).
DROPPED = OpRecord(
    op="read", path="", source="", bytes=0, timestamp=0, duration_ms=0
)


def held_records(records: Iterable[OpRecord]) -> list[OpRecord]:
    """The records a list still holds, for a reader outside the running
    line.

    Args:
        records (Iterable[OpRecord]): the list.
    """
    return [rec for rec in records if rec is not DROPPED]


@dataclass(slots=True)
class LetGoBytes:
    """The bytes moved by the records a line or the op log let go.

    Args:
        network (int): those moved over the network.
        cache (int): those served from cache.
    """

    network: int = 0
    cache: int = 0

    def count(self, rec: OpRecord) -> None:
        """Count a record let go.

        Args:
            rec (OpRecord): the record.
        """
        if rec.is_cache:
            self.cache += rec.bytes
        else:
            self.network += rec.bytes


def changes_pin(rec: OpRecord) -> bool:
    """Whether a snapshot's fingerprint capture changes a path's pin by
    ``rec``: it retracts one, changes the bytes, or stamps a token. A
    read that carries no token and an op outside those sets change none.

    Args:
        rec (OpRecord): the record.
    """
    if rec.op in RETRACT_FINGERPRINT_OPS or rec.op in CONTENT_CHANGING_OPS:
        return True
    return rec.op in STAMP_FINGERPRINT_OPS and (
        rec.fingerprint is not None or rec.revision is not None
    )


def _settles(rec: OpRecord) -> tuple[tuple[str, str, str | None], ...]:
    """The pins ``rec`` has the last word on until a later record has it,
    as fingerprint capture reads the op log: the one it is overruled in
    first. A retraction and a change of the bytes drop the pin at their
    path, a prefix op every pin beneath it too, and a token stamps the
    pin of its path and mount. A later drop at a path overrules an
    earlier one there, a later prefix op only another prefix op, and a
    later stamp the stamps of the same path and mount: a capture skips
    or takes both alike. Later is by timestamp, as a capture orders
    them, so a record that arrives after one it precedes changes
    nothing. A record that changes no pin settles none.

    Args:
        rec (OpRecord): the record.
    """
    if rec.op in RETRACT_FINGERPRINT_OPS:
        dropped = ("drop", rec.path.rstrip("/"), None)
        if rec.op in SUBTREE_RETRACT_OPS:
            return (("sweep", dropped[1], None), dropped)
        return (dropped,)
    if rec.op in CONTENT_CHANGING_OPS and (
        rec.op not in STAMP_FINGERPRINT_OPS
        or not (rec.fingerprint or rec.revision)
    ):
        return (("drop", rec.path.rstrip("/"), None),)
    if rec.op in STAMP_FINGERPRINT_OPS and (
        rec.fingerprint is not None or rec.revision is not None
    ):
        return (("stamp", rec.path, rec.mount_id),)
    return ()


class OpLog:
    """A workspace's op log: every record that has the last word on a
    pin a snapshot takes, and the newest of the rest, which only account
    for an op.

    It holds at most ``max_records`` of the rest: past it the oldest go
    first, down to three quarters of it. A record a later one overrules
    (``_settles``) goes once a quarter of ``max_records`` more that
    change a pin arrived, or half as many as the last such pass kept
    where that is more, so reading a file again adds no record for good
    and a pass over the pins costs in step with what arrived. The bytes
    a dropped record moved stay in the totals. A snapshot takes the same
    pins from what is left, in an order that can differ. Mirrors
    TypeScript's ``OpLog``.

    Args:
        max_records (int): the most records it holds that change no pin.
    """

    def __init__(self, max_records: int = OP_LOG_RECORDS) -> None:
        self.records: list[OpRecord] = []
        self.max_records = max_records
        self._unpinned = 0
        self._oldest = 0
        self._settling = 0
        self._settled = 0
        self._let_go = LetGoBytes()

    def add(
        self, records: Iterable[OpRecord], let_go: LetGoBytes | None = None
    ) -> None:
        """Take the records of an op or a line that ended.

        Args:
            records (Iterable[OpRecord]): what it recorded, oldest first.
            let_go (LetGoBytes | None): the bytes of the records the line
                let go while it ran.
        """
        if let_go is not None:
            self._let_go.network += let_go.network
            self._let_go.cache += let_go.cache
        taken = held_records(records)
        self.records.extend(taken)
        unpinned = sum(not changes_pin(rec) for rec in taken)
        self._unpinned += unpinned
        self._settling += len(taken) - unpinned
        if self._settling > max(self.max_records // 4, self._settled // 2):
            self._fold()
        if self._unpinned > self.max_records:
            self._trim()

    def _fold(self) -> None:
        """Let go of every record a later one overrules."""
        settled = [_settles(rec) for rec in self.records]
        last: dict[tuple[str, str, str | None], tuple[int, int]] = {}
        for at, rec in enumerate(self.records):
            when = (rec.timestamp, at)
            for pin in settled[at]:
                last[pin] = max(last.get(pin, when), when)
        kept: list[OpRecord] = []
        oldest: int | None = None
        for at, rec in enumerate(self.records):
            pins = settled[at]
            if pins and last[pins[0]] != (rec.timestamp, at):
                self._let_go.count(rec)
                continue
            if not pins and oldest is None:
                oldest = len(kept)
            kept.append(rec)
        self.records[:] = kept
        self._oldest = len(kept) if oldest is None else oldest
        self._settling = 0
        self._settled = len(kept) - self._unpinned

    def _trim(self) -> None:
        """Let go of the oldest records that change no pin, down to three
        quarters of ``max_records``. It reads on from the oldest of them,
        so the pins held before it are not read again."""
        excess = self._unpinned - self.max_records * 3 // 4
        self._unpinned -= excess
        start = at = self._oldest
        kept: list[OpRecord] = []
        while excess:
            rec = self.records[at]
            at += 1
            if changes_pin(rec):
                kept.append(rec)
            else:
                excess -= 1
                self._let_go.count(rec)
        self.records[start:at] = kept
        self._oldest = start + len(kept)

    @property
    def network_bytes(self) -> int:
        """Bytes every record it took moved over the network."""
        return self._let_go.network + sum(
            r.bytes for r in self.records if not r.is_cache
        )

    @property
    def cache_bytes(self) -> int:
        """Bytes every record it took was served from cache."""
        return self._let_go.cache + sum(
            r.bytes for r in self.records if r.is_cache
        )


class RecordIndex:
    """A line's records indexed as they arrive, for per-path version lookups.

    Each lookup first takes in the records appended since the last one, so
    a record added while a caller awaits is seen, and no record is read
    twice.

    Args:
        records (list[OpRecord]): the line's records, oldest first; only
            ever appended to or let go in place (``forget``).
    """

    def __init__(self, records: list[OpRecord]) -> None:
        self._records = records
        self._seen = 0
        self._at: dict[str, int] = {}
        # Where each path's newest record that no line lets go stands.
        self._pinned: dict[str, int] = {}
        self._subtree: list[int] = []

    def _absorb(self) -> None:
        for i in range(self._seen, len(self._records)):
            rec = self._records[i]
            if rec.op in VERSION_OPS:
                self._at[rec.path] = i
                if changes_pin(rec):
                    self._pinned[rec.path] = i
            if rec.op in SUBTREE_RETRACT_OPS:
                self._subtree.append(i)
        self._seen = len(self._records)

    def forget(self, rec: OpRecord, i: int) -> None:
        """The line lets go of a record: its path goes by the older one
        held.

        Args:
            rec (OpRecord): the record.
            i (int): where it stood.
        """
        if self._at.get(rec.path) != i:
            return
        held = self._pinned.get(rec.path)
        if held is None:
            del self._at[rec.path]
        else:
            self._at[rec.path] = held

    def newest_version(self, key: str) -> OpRecord | None:
        """The newest record that says which version of ``key`` the line knows.

        A record at the path counts if it stamps or retracts a version; one
        at an ancestor counts if it moved the whole subtree, which took
        ``key`` with it.

        Args:
            key (str): the virtual path asked about.
        """
        self._absorb()
        at = self._at.get(key, -1)
        for i in reversed(self._subtree):
            if i <= at:
                break
            if under_path(key, self._records[i].path):
                return self._records[i]
        return self._records[at] if at >= 0 else None


@dataclass(frozen=True, slots=True)
class LostMark:
    """One lost path's mark.

    Args:
        at (int): where in the line's records it was lost.
        order (int): its place among the line's marks, from 1.
        version (str | None): the version its write lost on, if any.
    """

    at: int
    order: int
    version: str | None


@dataclass
class LostPaths:
    """The paths whose conditional write lost on this line.

    A lost path's cached copy was dropped; nothing the line read of it
    before the loss may be cached again. The version the write lost on is
    the one a retry sends, so it is refused again until a read. A read or
    write of the path after the loss names the bytes now there, and lifts
    the mark, as does removing or moving it away.

    Args:
        sink (list[OpRecord]): the line's records, shared with its frames.
        marks (dict[str, LostMark]): each lost path's mark.
        count (int): the marks made so far.
    """

    sink: list[OpRecord]
    marks: dict[str, LostMark] = field(default_factory=dict)
    count: int = 0

    def mark(self, key: str, version: str | None = None) -> None:
        """Record that a conditional write to ``key`` lost.

        Args:
            key (str): the virtual path.
            version (str | None): the version it lost on, if any.
        """
        self.count += 1
        self.marks[key] = LostMark(len(self.sink), self.count, version or None)

    def lift(self, key: str, upto: int, subtree: bool = False) -> None:
        """Lift the marks a removal or move of ``key`` made stale.

        Only marks made by the time it began: a refusal another command of
        the line made while it ran is newer than it, and stays.

        Args:
            key (str): the virtual path removed or moved.
            upto (int): ``count`` when the removal or move began.
            subtree (bool): the paths below it went too.
        """
        for marked in [
            k
            for k, m in self.marks.items()
            if (k == key or subtree and under_path(k, key)) and m.order <= upto
        ]:
            del self.marks[marked]

    def version(self, key: str) -> str | None:
        """The version a write to ``key`` lost on, while it is still lost.

        Args:
            key (str): the virtual path.
        """
        mark = self.marks.get(key)
        return mark.version if mark is not None and self.holds(key) else None

    def holds(self, key: str) -> bool:
        """Whether ``key`` is lost and nothing since has read or written it.

        Args:
            key (str): the virtual path.
        """
        mark = self.marks.get(key)
        if mark is None:
            return False
        return not any(
            rec.path == key and rec.op in STAMP_FINGERPRINT_OPS
            for rec in self.sink[mark.at :]
        )


@dataclass(frozen=True)
class Recorder:
    """Active recording state for a session.

    Bundles the sink (shared by reference across all push frames) with
    the mount_id for the current async frame. Frozen so each push is
    task-isolated: ``set_mount_context`` creates a new Recorder for
    the calling task via ``_recorder.set``, never mutates the parent.
    The sink list is the one piece that's intentionally shared, so
    records emitted from any frame land in the same collection.

    Args:
        sink (list[OpRecord]): Where new records are appended.
        lost (LostPaths): The line's lost paths.
        index (RecordIndex): The line's version index over ``sink``.
        mount_id (str | None): Identity of the mounted instance serving reads.
        op_log (OpLog | None): the workspace op log a line hands
            its records to when it ends; None for a file call's own
            recorder, which no other call joins.
        clock (Clock): the workspace clock every op recorded here is
            timed and stamped on.
        let_go (LetGoBytes | None): the bytes of the records the line let
            go; None for a file call's own recorder, which hands every
            record it made to its caller.
    """

    sink: list[OpRecord]
    lost: LostPaths
    index: RecordIndex
    mount_id: str | None = None
    op_log: OpLog | None = None
    clock: Clock = field(default_factory=SystemClock)
    let_go: LetGoBytes | None = None

import asyncio
from contextlib import aclosing
from dataclasses import replace

import pytest

from mirage import RAMVFS, MountMode, Session, Workspace
from mirage.errors.types import StaleWriteError
from mirage.utils.errors import MirageAbortError
from mirage.workspace.agent.constants import READ_BYTES
from mirage.workspace.agent.file_version import FileVersionTracker, fingerprint
from mirage.workspace.agent.operations import MirageToolOperations


@pytest.fixture
def workspace():
    return Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)


class _RenderingOps:
    """A mount that transforms bytes on storage, even for raw reads."""

    def __init__(self, ops):
        self._ops = ops

    def __getattr__(self, name):
        return getattr(self._ops, name)

    async def read(self, path, *, raw=False):
        return b"rendered:" + await self._ops.read(path, raw=raw)

    async def write(self, path, data):
        await self._ops.write(path, data)

    async def exists(self, path):
        return await self._ops.exists(path)


class _HeldOps:
    """Holds the reads at the given call indices once they fetched their
    bytes, until the test releases them, so a write can land while a read
    is in flight.
    """

    def __init__(self, ops, hold_at):
        self._ops = ops
        self._reads = 0
        self.fetched = {n: asyncio.Event() for n in hold_at}
        self.release = {n: asyncio.Event() for n in hold_at}

    def __getattr__(self, name):
        return getattr(self._ops, name)

    async def read(self, path, *, raw=False):
        n = self._reads
        self._reads += 1
        data = await self._ops.read(path, raw=raw)
        if n in self.release:
            self.fetched[n].set()
            await self.release[n].wait()
        return data

    async def write(self, path, data):
        await self._ops.write(path, data)

    async def exists(self, path):
        return await self._ops.exists(path)


class _UnreadableOps:
    """Answers a read of one path that finds ``landed`` with an error: the
    file lands, but its stamp cannot be read back."""

    def __init__(self, ops, path):
        self._ops = ops
        self.path = path
        self.landed: bytes | None = None

    def __getattr__(self, name):
        return getattr(self._ops, name)

    async def read(self, path, *, raw=False):
        data = await self._ops.read(path, raw=raw)
        if path == self.path and data == self.landed:
            raise OSError("read back failed")
        return data


def test_fingerprint_is_stable_and_url_safe():
    stamp = fingerprint(b"hello")
    assert stamp == "LPJNul-wow4m6DsqxbninhsWHlwfp0JecwQzYpOLmCQ"
    assert stamp == fingerprint(b"hello")
    assert stamp != fingerprint(b"hello!")
    assert "+" not in stamp and "/" not in stamp and "=" not in stamp


@pytest.mark.asyncio
async def test_read_in_flight_shows_and_stamps_a_write_that_lands(workspace):
    await workspace.vfs.write("/a.txt", b"one")
    held = _HeldOps(workspace.vfs, [0])
    tracker = FileVersionTracker(held)
    reading = asyncio.create_task(tracker.read("/a.txt"))
    await asyncio.wait_for(held.fetched[0].wait(), 5)
    await tracker.batch_write([("/a.txt", "two")])
    held.release[0].set()
    assert (await reading)[0] == b"two"
    await tracker.batch_write([("/a.txt", "three")])
    assert await workspace.vfs.read("/a.txt") == b"three"


@pytest.mark.asyncio
async def test_writes_during_both_fetches_keep_the_shown_stamp(workspace):
    await workspace.vfs.write("/a.txt", b"one")
    held = _HeldOps(workspace.vfs, [0, 2])
    tracker = FileVersionTracker(held)
    reading = asyncio.create_task(tracker.read("/a.txt"))
    await asyncio.wait_for(held.fetched[0].wait(), 5)
    await tracker.batch_write([("/a.txt", "two")])
    held.release[0].set()
    await asyncio.wait_for(held.fetched[2].wait(), 5)
    await tracker.batch_write([("/a.txt", "three")])
    held.release[2].set()
    assert (await reading)[0] == b"two"
    with pytest.raises(StaleWriteError):
        await tracker.batch_write([("/a.txt", "four")])
    assert await workspace.vfs.read("/a.txt") == b"three"


class _OnStream:
    """Runs ``opened`` on each stream it opens."""

    def __init__(self, ops, opened):
        self._ops = ops
        self._opened = opened

    def __getattr__(self, name):
        return getattr(self._ops, name)

    async def read(self, path, *, raw=False, stream=False):
        found = await self._ops.read(path, raw=raw, stream=stream)
        return await self._opened(found) if stream else found


_BODY = "line\n" * (READ_BYTES // 4)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "before, after, whole",
    [
        (f"one\n{_BODY}", f"two\n{_BODY}", False),
        ("x" * (READ_BYTES + 1), "two\n", True),
    ],
    ids=["lines", "one line"],
)
async def test_a_write_landing_while_a_long_file_is_read_is_shown(
    workspace, before, after, whole
):
    await workspace.vfs.write("/a.txt", before.encode())
    landing = [("/a.txt", after)]

    async def land(found):
        if landing:
            await tracker.batch_write([landing.pop()])
        return found

    tracker = FileVersionTracker(_OnStream(workspace.vfs, land))
    found, _ = await tracker.read_lines("/a.txt", 0, 1)
    assert found == (b"two\n", whole, None)
    assert tracker.read_too_long("/a.txt") is not whole


class _Sized:
    """Answers every stat through ``sizing``."""

    def __init__(self, ops, sizing):
        self._ops = ops
        self._sizing = sizing

    def __getattr__(self, name):
        return getattr(self._ops, name)

    async def stat(self, path):
        return self._sizing(await self._ops.stat(path))


@pytest.mark.asyncio
async def test_a_short_file_said_to_be_long_is_stamped(workspace):
    await workspace.vfs.write("/a.txt", b"one\ntwo")
    tracker = FileVersionTracker(
        _Sized(workspace.vfs, lambda row: replace(row, size=READ_BYTES + 1))
    )
    found, _ = await tracker.read_lines("/a.txt", 0, 1)
    assert not found.whole
    found, mark_seen = await tracker.read_lines("/a.txt", 0, 2)
    assert found == (b"one\ntwo", True, None)
    mark_seen()
    assert tracker.has_read("/a.txt")
    assert not tracker.read_too_long("/a.txt")


@pytest.mark.asyncio
async def test_only_an_abort_while_sizing_ends_the_read(workspace):
    await workspace.vfs.write("/a.txt", b"one\n")

    def failing(exc):
        def sizing(_row):
            raise exc

        return FileVersionTracker(_Sized(workspace.vfs, sizing))

    with pytest.raises(MirageAbortError):
        await failing(MirageAbortError()).read_lines("/a.txt", 0, 1)
    found, _ = await failing(RuntimeError("no size")).read_lines(
        "/a.txt", 0, 1
    )
    assert found == (b"one\n", True, None)


async def _reset(found):
    async with aclosing(found):
        async for part in found:
            yield part
            raise OSError("connection reset")


async def _resetting(found):
    return _reset(found)


@pytest.mark.asyncio
async def test_a_long_read_that_breaks_off_keeps_the_stamp(workspace):
    await workspace.vfs.write("/a.txt", b"one\n")

    tracker = FileVersionTracker(_OnStream(workspace.vfs, _resetting))
    _, mark_seen = await tracker.read("/a.txt")
    mark_seen()
    await workspace.vfs.write("/a.txt", _BODY.encode())
    with pytest.raises(OSError, match="connection reset"):
        await tracker.read_lines("/a.txt", READ_BYTES, 1)
    assert tracker.has_read("/a.txt")
    with pytest.raises(StaleWriteError):
        await tracker.batch_write([("/a.txt", "gone")])


@pytest.mark.asyncio
async def test_a_write_beside_a_read_of_a_long_file_is_refused(workspace):
    await workspace.vfs.write("/a.txt", b"one\n")
    tracker = FileVersionTracker(workspace.vfs)
    _, mark_seen = await tracker.read("/a.txt")
    mark_seen()
    await workspace.vfs.write("/a.txt", _BODY.encode())
    assert tracker.has_read("/a.txt")
    await tracker.read_lines("/a.txt", 0, 1)
    with pytest.raises(StaleWriteError):
        await tracker.batch_write([("/a.txt", "gone")])
    await workspace.vfs.unlink("/a.txt")
    assert await tracker.batch_write([("/a.txt", "new")]) == [None]


@pytest.mark.asyncio
async def test_write_after_read_of_unchanged_file(workspace):
    tracker = FileVersionTracker(workspace.vfs)
    await workspace.vfs.write("/a.txt", b"one")
    _, mark_seen = await tracker.read("/a.txt")
    mark_seen()
    await tracker.batch_write([("/a.txt", "two")])
    assert await workspace.vfs.read("/a.txt") == b"two"


@pytest.mark.asyncio
async def test_write_refuses_after_outside_change(workspace):
    tracker = FileVersionTracker(workspace.vfs)
    await workspace.vfs.write("/a.txt", b"one")
    _, mark_seen = await tracker.read("/a.txt")
    mark_seen()
    await workspace.vfs.write("/a.txt", b"moved underneath")
    with pytest.raises(StaleWriteError):
        await tracker.batch_write([("/a.txt", "two")])
    assert await workspace.vfs.read("/a.txt") == b"moved underneath"


@pytest.mark.asyncio
async def test_preview_during_batch_cannot_replace_the_full_read_stamp(
    workspace,
):
    tracker = FileVersionTracker(workspace.vfs)
    await workspace.vfs.write("/a.txt", b"a\nold\n")
    _, mark_seen = await tracker.read("/a.txt")
    mark_seen()
    assert tracker.has_read("/a.txt")
    await workspace.vfs.write("/a.txt", b"a\nnew\n")
    await tracker.read("/a.txt")
    assert not tracker.has_read("/a.txt")
    with pytest.raises(StaleWriteError):
        await tracker.batch_write([("/a.txt", "overwrite")])
    assert await workspace.vfs.read("/a.txt") == b"a\nnew\n"


@pytest.mark.asyncio
async def test_late_full_read_cannot_mark_a_new_preview_seen(workspace):
    tracker = FileVersionTracker(workspace.vfs)
    await workspace.vfs.write("/a.txt", b"a\nold\n")
    _, mark_seen = await tracker.read("/a.txt")
    await workspace.vfs.write("/a.txt", b"a\nnew\n")
    await tracker.read("/a.txt")
    mark_seen()
    assert not tracker.has_read("/a.txt")


@pytest.mark.asyncio
async def test_another_edit_during_read_back_keeps_the_first_read_stamp(
    workspace,
):
    await workspace.vfs.write("/a.txt", b"one")
    held = _HeldOps(workspace.vfs, [3])
    tracker = FileVersionTracker(held)
    _, mark_seen = await tracker.read("/a.txt")
    mark_seen()
    edits = {}
    await tracker.read_for_edit("/a.txt", edits)
    writing = asyncio.create_task(
        tracker.batch_write([("/a.txt", "two")], edits=edits)
    )
    await asyncio.wait_for(held.fetched[3].wait(), 5)
    try:
        await tracker.read("/a.txt")
        assert await tracker.read_for_edit("/a.txt", {}) == "two"
    finally:
        held.release[3].set()
    assert await writing == [None]
    assert tracker.has_read("/a.txt")
    await tracker.batch_write([("/a.txt", "three")])
    assert await workspace.vfs.read("/a.txt") == b"three"


@pytest.mark.asyncio
async def test_edits_validate_their_own_snapshot_before_writing(workspace):
    tracker = FileVersionTracker(workspace.vfs)
    await workspace.vfs.write("/a.txt", b"one")
    first, second = {}, {}
    await tracker.read_for_edit("/a.txt", first)
    await workspace.vfs.write("/a.txt", b"two")
    await tracker.read_for_edit("/a.txt", second)
    with pytest.raises(StaleWriteError):
        await tracker.batch_write([("/a.txt", "old")], edits=first)
    assert await workspace.vfs.read("/a.txt") == b"two"
    await tracker.batch_write([("/a.txt", "new")], edits=second)
    with pytest.raises(StaleWriteError):
        await tracker.batch_write([("/a.txt", "again")], edits=second)
    assert await workspace.vfs.read("/a.txt") == b"new"


@pytest.mark.asyncio
async def test_a_first_preview_does_not_authorize_an_overwrite(workspace):
    tracker = FileVersionTracker(workspace.vfs)
    await workspace.vfs.write("/a.txt", b"one")
    await tracker.read("/a.txt")
    with pytest.raises(StaleWriteError):
        await tracker.batch_write([("/a.txt", "two")])
    assert await workspace.vfs.read("/a.txt") == b"one"


@pytest.mark.asyncio
async def test_missing_file_invalidates_the_full_read(workspace):
    tracker = FileVersionTracker(workspace.vfs)
    await tracker.batch_write([("/a.txt", "one")])
    await workspace.vfs.unlink("/a.txt")
    with pytest.raises(StaleWriteError):
        await tracker.batch_write([("/a.txt", "two")])
    assert not await workspace.vfs.exists("/a.txt")


@pytest.mark.asyncio
async def test_edit_refuses_after_outside_change(workspace):
    tracker = FileVersionTracker(workspace.vfs)
    await workspace.vfs.write("/a.txt", b"one")
    _, mark_seen = await tracker.read("/a.txt")
    mark_seen()
    await workspace.vfs.write("/a.txt", b"moved underneath")
    with pytest.raises(StaleWriteError):
        await tracker.read_for_edit("/a.txt", {})


@pytest.mark.asyncio
async def test_write_after_own_write_is_allowed(workspace):
    tracker = FileVersionTracker(workspace.vfs)
    await workspace.vfs.write("/a.txt", b"one")
    _, mark_seen = await tracker.read("/a.txt")
    mark_seen()
    await tracker.batch_write([("/a.txt", "two")])
    await tracker.batch_write([("/a.txt", "three")])
    assert await workspace.vfs.read("/a.txt") == b"three"


@pytest.mark.asyncio
async def test_write_stamps_what_a_later_read_returns(workspace):
    # Stamping the bytes handed in would disagree with every later
    # check, which reads them back through the render, and the agent's
    # own next write would be refused as somebody else's change.
    tracker = FileVersionTracker(_RenderingOps(workspace.vfs))
    await tracker.batch_write([("/a.txt", "one")])
    await tracker.batch_write([("/a.txt", "two")])
    assert await workspace.vfs.read("/a.txt") == b"two"


@pytest.mark.asyncio
async def test_edit_after_own_write_survives_a_rendering_mount(workspace):
    tracker = FileVersionTracker(_RenderingOps(workspace.vfs))
    await tracker.batch_write([("/a.txt", "one")])
    assert await tracker.read_for_edit("/a.txt", {}) == "rendered:one"


@pytest.mark.asyncio
async def test_alias_and_target_share_one_stamp(workspace):
    # ops.read follows the symlink table, so these two spellings are one
    # file. Keyed by spelling, the write below would find no stamp for
    # "/a.txt" and clobber a change the agent never saw.
    tracker = FileVersionTracker(workspace.vfs)
    await workspace.vfs.write("/a.txt", b"one")
    assert (await workspace.shell("ln -s /a.txt /alias.txt")).exit_code == 0
    _, mark_seen = await tracker.read("/alias.txt")
    mark_seen()
    await workspace.vfs.write("/a.txt", b"moved underneath")
    with pytest.raises(StaleWriteError):
        await tracker.batch_write([("/a.txt", "two")])
    assert await workspace.vfs.read("/a.txt") == b"moved underneath"


@pytest.mark.asyncio
async def test_edit_through_an_alias_sees_the_read_of_the_target(workspace):
    tracker = FileVersionTracker(workspace.vfs)
    await workspace.vfs.write("/a.txt", b"one")
    assert (await workspace.shell("ln -s /a.txt /alias.txt")).exit_code == 0
    _, mark_seen = await tracker.read("/a.txt")
    mark_seen()
    await workspace.vfs.write("/a.txt", b"moved underneath")
    with pytest.raises(StaleWriteError):
        await tracker.read_for_edit("/alias.txt", {})


@pytest.mark.asyncio
async def test_disabled_tracker_allows_clobber(workspace):
    tracker = FileVersionTracker(workspace.vfs, enabled=False)
    assert tracker.has_read("/a.txt")
    await workspace.vfs.write("/a.txt", b"one")
    _, mark_seen = await tracker.read("/a.txt")
    mark_seen()
    await workspace.vfs.write("/a.txt", b"moved underneath")
    await tracker.batch_write([("/a.txt", "two")])
    assert await workspace.vfs.read("/a.txt") == b"two"


@pytest.mark.asyncio
async def test_edit_tool_reports_a_stale_file(workspace):
    ops = workspace.tools
    await workspace.vfs.write("/a.txt", b"hello world")
    await ops.read("/a.txt")
    await workspace.vfs.write("/a.txt", b"hello there")
    result = await ops.edit("/a.txt", "hello", "goodbye")
    assert result.is_error is True
    assert (
        result.text
        == "Error: /a.txt: changed since it was read; read it again before writing"
    )
    assert await workspace.vfs.read("/a.txt") == b"hello there"


@pytest.mark.asyncio
async def test_edit_tool_without_protection_overwrites(workspace):
    ops = MirageToolOperations(
        Session(workspace, workspace.default_session_id),
        stale_write_protection=False,
    )
    await workspace.vfs.write("/a.txt", b"hello world")
    await ops.read("/a.txt")
    await workspace.vfs.write("/a.txt", b"hello there")
    result = await ops.edit("/a.txt", "hello", "goodbye")
    assert result.is_error is False
    assert await workspace.vfs.read("/a.txt") == b"goodbye there"


@pytest.mark.asyncio
async def test_a_batch_answers_each_file_when_a_stamp_cannot_be_read_back(
    workspace,
):
    # Both files land; the one whose stamp cannot be read back keeps the
    # stamp it had, so its next write is refused until a fresh read.
    ops = _UnreadableOps(workspace.vfs, "/b.txt")
    tracker = FileVersionTracker(ops)
    await workspace.vfs.write("/b.txt", b"one")
    _, mark_seen = await tracker.read("/b.txt")
    mark_seen()
    ops.landed = b"two"
    assert await tracker.batch_write([("/a.txt", "a"), ("/b.txt", "two")]) == [
        None,
        None,
    ]
    ops.landed = None
    assert await workspace.vfs.read("/b.txt") == b"two"
    with pytest.raises(StaleWriteError):
        await tracker.batch_write([("/b.txt", "three")])
    await tracker.batch_write([("/a.txt", "again")])
    assert await workspace.vfs.read("/a.txt") == b"again"

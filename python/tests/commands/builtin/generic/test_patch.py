import asyncio
import logging
from unittest.mock import AsyncMock

import pytest

from mirage.commands.builtin.generic.patch import patch_generic
from mirage.commands.config import Context
from mirage.io import yield_budget
from mirage.io.spool import ByteSpool
from mirage.rs.stream import OpenStream
from mirage.types import MountMode
from mirage.utils.abort import MirageAbortError
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace


async def _shell(line: str) -> tuple[int, bytes, bytes]:
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE)
    try:
        r = await ws.shell("cd /data && " + line)
        return (
            r.exit_code,
            await r.materialize_stdout(),
            await r.materialize_stderr(),
        )
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("write", ["unconditional", "staged"])
@pytest.mark.parametrize("kind", ["scan", "exact", "loose"])
async def test_cancel_patch_during_matching(monkeypatch, kind, write):
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE, write=write)
    try:
        original = (
            b"x\n" * 20000 if kind == "scan" else b"a" + b" " * 262144 + b"b\n"
        )
        before = original if kind == "exact" else b"a b\n"
        flags = "-fl" if kind == "loose" else "-f"
        await ws.vfs.write("/data/early", b"old\n")
        await ws.vfs.write("/data/busy", original)
        await ws.vfs.write(
            "/data/p",
            b"--- early\n+++ early\n@@ -1 +1 @@\n-old\n+done\n"
            b"--- busy\n+++ busy\n@@ -1 +1 @@\n-" + before + b"+new\n",
        )
        cancel = asyncio.Event()
        paused = []
        drain = OpenStream.drain

        def stop_at_pause(stream):
            data = drain(stream)
            if stream.busy() and not cancel.is_set():
                paused.append(stream)
                cancel.set()
            return data

        with monkeypatch.context() as m:
            if kind == "loose":
                # Let the dispatcher refuse the next write before the
                # cancellation waiter can interrupt the command's task.
                m.setattr(yield_budget, "YIELD_SWITCHES", float("inf"))
            else:
                m.setattr(yield_budget, "FIRST_CALLS", 0)
                m.setattr(yield_budget, "YIELD_CALLS", 1)
            m.setattr(OpenStream, "drain", stop_at_pause)
            with pytest.raises(MirageAbortError):
                await ws.shell(
                    f"cd /data && patch {flags} -i p", cancel=cancel
                )
        assert len(paused) == 1 and not paused[0].live
        early = b"old\n" if write == "staged" else b"done\n"
        assert await ws.vfs.read("/data/early") == early
        assert await ws.vfs.read("/data/busy") == original
        assert not await ws.vfs.exists("/data/busy.orig")
        assert not await ws.vfs.exists("/data/busy.rej")
        assert (
            await (await ws.shell("echo ok")).materialize_stdout() == b"ok\n"
        )
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_patch_preserves_diagnostic_write_error(monkeypatch, caplog):
    failure = OSError("diagnostic write failed")
    close = AsyncMock(side_effect=OSError("private scratch path"))
    monkeypatch.setattr(ByteSpool, "append", AsyncMock(side_effect=failure))
    monkeypatch.setattr(ByteSpool, "close", close)
    unused = AsyncMock(side_effect=AssertionError("unexpected file access"))
    name = "mirage.commands.builtin.generic.patch"
    with caplog.at_level(logging.DEBUG, logger=name):
        with pytest.raises(OSError) as caught:
            await patch_generic(
                [],
                Context(stdin=b"invalid\n"),
                unused,
                unused,
                unused,
                {},
                unused,
            )
    assert caught.value is failure
    close.assert_awaited_once()
    assert (name, logging.DEBUG, "patch: failed to close diagnostics") in (
        caplog.record_tuples
    )
    assert "private scratch path" not in caplog.text


@pytest.mark.asyncio
async def test_cancel_patch_before_diagnostic_handoff(monkeypatch):
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE, write="staged")
    cancel = asyncio.Event()
    output = ByteSpool.output

    async def stop(spool, offset=0):
        result = await output(spool, offset)
        cancel.set()
        return result

    try:
        await ws.vfs.write("/data/a", b"old\n")
        with monkeypatch.context() as m:
            m.setattr(ByteSpool, "output", stop)
            with pytest.raises(MirageAbortError):
                await ws.shell(
                    "cd /data && patch",
                    stdin=b"--- a\n+++ a\n@@ -1 +1 @@\n-old\n+new\n",
                    cancel=cancel,
                )
        assert await ws.vfs.read("/data/a") == b"old\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("when", ["append", "flush"])
async def test_cancel_patch_when_spilled_diagnostics_fail_to_close(
    monkeypatch, when
):
    ram = RAMVFS()
    ws = Workspace({"/data": ram}, mode=MountMode.WRITE, write="staged")
    cancel = asyncio.Event()
    busy = b"x" * 262144 + b"\n"
    diff = (
        b"--- early\n+++ early\n@@ -1 +1 @@\n-missing\n+done\n"
        + (b"noise: " + b"z" * 1024 + b"\n") * 1026
        + b"--- busy\n+++ busy\n@@ -1 +1 @@\n-"
        + busy
        + b"+changed\n"
    )
    append, close, flush = ByteSpool.append, ByteSpool.close, ByteSpool._flush
    finish = OpenStream.close
    commit = ram.write
    spills, streams, writes = [], [], []

    async def stop(spool, data):
        await append(spool, data)
        if spool.size > spool.memory_limit:
            spills.append(spool)
            cancel.set()
            await asyncio.Event().wait()

    async def interrupt_flush(spool):
        if spool.size > spool.memory_limit:
            spills.append(spool)
            asyncio.current_task().cancel()
            await asyncio.sleep(0)
        await flush(spool)

    async def fail_close(spool):
        failing = spool in spills and not spool.closed
        await close(spool)
        if failing:
            raise OSError("scratch close failed")

    def release(stream):
        streams.append(stream)
        finish(stream)

    async def record(path, data, *, atomic=False):
        writes.append(path.virtual)
        await commit(path, data, atomic=atomic)

    try:
        await ws.vfs.write("/data/early", b"old\n")
        await ws.vfs.write("/data/busy", busy)
        await ws.vfs.write("/data/p", diff)
        line = "cd /data && patch --verbose -f -o - -r rejects -i p"
        with monkeypatch.context() as m:
            m.setattr(ByteSpool, "close", fail_close)
            m.setattr(OpenStream, "close", release)
            m.setattr(ram, "write", record)
            if when == "append":
                m.setattr(ByteSpool, "append", stop)
                with pytest.raises(MirageAbortError):
                    await ws.shell(line, cancel=cancel)
            else:
                m.setattr(ByteSpool, "_flush", interrupt_flush)
                assert (await ws.shell(line)).exit_code == 137
        assert len(spills) == 1 and spills[0].closed
        assert len(streams) >= 2 and all(not s.live for s in streams)
        assert not writes
        assert not await ws.vfs.exists("/data/rejects")
    finally:
        await ws.close()


@pytest.mark.parametrize(
    ("line", "expected"),
    [
        pytest.param(
            "printf 'a\\nb\\nc\\n' > f; printf -- '--- f\\n+++ f\\n@@ -1,3 +"
            "1,3 @@\\n a\\n-b\\n+X\\n c\\n' > p; patch -o sub/out < p; echo "
            "rc=$?",
            (
                0,
                b"rc=2\n",
                (
                    b"patch: **** Can't create file sub/out : No s"
                    b"uch file or directory\n"
                ),
            ),
            id="output_that_cannot_open",
        ),
        pytest.param(
            "printf 'a\\nb\\nc\\n' > f; printf -- '--- f\\n+++ f\\n@@ -1,3 +"
            "1,3 @@\\n a\\n-b\\n+X\\n c\\n' > p; patch -b f p; echo rc=$?; c"
            "at f.orig f",
            (0, b"patching file f\nrc=0\na\nb\nc\na\nX\nc\n", b""),
            id="backup",
        ),
        pytest.param(
            "printf 'a\\n' > f; printf -- '--- f\\n+++ f\\n@@ -1 +1 @@\\n-z"
            "\\n+A\\n' > q; patch -f -r sub/r f q; echo rc=$?",
            (
                0,
                (
                    b"patching file f\nHunk #1 FAILED at 1.\n1 out o"
                    b"f 1 hunk FAILED -- saving rejects to file su"
                    b"b/r\nrc=2\n"
                ),
                (
                    b"patch: **** Can't create file sub/r : No suc"
                    b"h file or directory\n"
                ),
            ),
            id="reject_that_cannot_open",
        ),
    ],
)
@pytest.mark.asyncio
async def test_patch_options_behave_as_pinned(
    line: str, expected: tuple[int, bytes, bytes]
) -> None:
    assert await _shell(line) == expected


def test_patch_N(env):
    env.create_file("f.txt", b"hello\nworld\n")
    patch_content = (
        b"--- a/f.txt\n"
        b"+++ b/f.txt\n"
        b"@@ -1,2 +1,2 @@\n"
        b"-hello\n"
        b"+goodbye\n"
        b" world\n"
    )
    env.create_file("fix.patch", patch_content)
    env.run("patch -N -p1 -i /data/fix.patch")
    result = env.run("cat /data/f.txt")
    assert "goodbye" in result


def test_patch_R(env):
    env.create_file("f.txt", b"goodbye\nworld\n")
    patch_content = (
        b"--- a/f.txt\n"
        b"+++ b/f.txt\n"
        b"@@ -1,2 +1,2 @@\n"
        b"-hello\n"
        b"+goodbye\n"
        b" world\n"
    )
    env.create_file("fix.patch", patch_content)
    env.run("patch -R -p1 -i /data/fix.patch")
    result = env.run("cat /data/f.txt")
    assert "hello" in result


GNU_PATCH = [
    (
        "printf 'a\\nb\\nc\\n' > f; "
        "printf 'a\\nx\\nc\\n' > g; "
        "diff -u f g > p; "
        "patch f < p; "
        "cat f",
        "patching file f\na\nx\nc\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\nc\\n' > f; "
        "printf 'a\\nx\\nc\\n' > g; "
        "diff -u f g > p; "
        "patch -R g < p; "
        "cat g",
        "patching file g\na\nb\nc\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\nc\\n' > f; "
        "printf 'a\\nx\\nc\\n' > g; "
        "diff -u f g > p; "
        "patch --dry-run f < p; "
        "cat f",
        "checking file f\na\nb\nc\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\nc\\n' > f; "
        "printf 'a\\nx\\nc\\n' > g; "
        "diff -u f g > p; "
        "patch -o out f < p; "
        "cat out",
        "patching file out (read from f)\na\nx\nc\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\nc\\n' > f; "
        "printf 'a\\nx\\nc\\n' > g; "
        "diff -u f g > p; "
        "patch -i p f; "
        "cat f",
        "patching file f\na\nx\nc\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\nc\\n' > f; "
        "printf 'a\\nx\\nc\\n' > g; "
        "diff -u f g > p; "
        "patch -b f < p; "
        "cat f.orig",
        "patching file f\na\nb\nc\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\nc\\n' > f; "
        "printf 'a\\nx\\nc\\n' > g; "
        "diff -u f g > p; "
        "patch f < p; "
        "patch f < p; "
        "echo rc=$?",
        "patching file f\n"
        "patching file f\n"
        "Reversed (or previously applied) patch detected!  Assume -R? [n] \n"
        "Apply anyway? [n] \n"
        "Skipping patch.\n"
        "1 out of 1 hunk ignored -- saving rejects to file f.rej\n"
        "rc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\nc\\n' > f; "
        "printf 'a\\nx\\nc\\n' > g; "
        "diff -u f g > p; "
        "patch -N f < p; "
        "patch -N f < p; "
        "echo rc=$?",
        "patching file f\n"
        "patching file f\n"
        "Reversed (or previously applied) patch detected!  Skipping patch.\n"
        "1 out of 1 hunk ignored -- saving rejects to file f.rej\n"
        "rc=1\n",
        "",
        0,
    ),
    (
        "patch nope < /dev/null; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf 'junk\\n' > p; patch f < p; echo rc=$?",
        "rc=2\n",
        "patch: **** Only garbage was found in the patch input.\n",
        0,
    ),
    (
        "printf 'a\\nb\\nc\\n' > f; "
        "printf 'a\\nx\\nc\\n' > g; "
        "diff -u f g > p; "
        "patch -s f < p; "
        "cat f",
        "a\nx\nc\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > f; patch -i nope f; echo rc=$?",
        "rc=2\n",
        "patch: **** Can't open patch file nope : No such file or directory\n",
        0,
    ),
    (
        "mkdir d; printf 'a\\n' > f; patch -i d f; echo rc=$?",
        "rc=2\n",
        "patch: **** read error : Is a directory\n",
        0,
    ),
    (
        "printf 'a\\n' > f; "
        "printf 'a\\nb\\nc\\n' > f; "
        "printf 'a\\nx\\nc\\n' > g; "
        "diff -u f g > p; "
        "patch f p; "
        "cat f",
        "patching file f\na\nx\nc\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\nc\\n' > f; "
        "printf 'a\\nx\\nc\\n' > g; "
        "diff -u f g > p; "
        "patch f p extra; "
        "echo rc=$?",
        "rc=2\n",
        "patch: extra: extra operand\n"
        "patch: Try 'patch --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\nb\\nc\\n' > g; "
        "diff -u /dev/null g > p; "
        "rm g; "
        "patch < p; "
        "echo rc=$?; "
        "cat g",
        "patching file g\nrc=0\na\nb\nc\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\nc\\n' > f; "
        "diff -u f /dev/null > p; "
        "patch -E < p; "
        "echo rc=$?; "
        "ls",
        "patching file f\nrc=0\np\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\nc\\n' > f; "
        "diff -u f /dev/null > p; "
        "patch < p; "
        "echo rc=$?; "
        "ls; "
        "wc -c < f",
        "patching file f\nrc=0\np\n",
        "bash: line 1: f: No such file or directory\n",
        1,
    ),
    (
        "mkdir d; "
        "printf 'a\\nb\\nc\\n' > d/f; "
        "printf 'a\\nx\\nc\\n' > g; "
        "diff -u d/f g > p; "
        "patch -d d -p0 f < p; "
        "echo rc=$?; "
        "cat d/f",
        "patching file f\nrc=0\na\nx\nc\n",
        "",
        0,
    ),
    (
        "mkdir -p a/x b/x; "
        "printf '1\\n' > a/x/f; "
        "printf '2\\n' > b/x/f; "
        "diff -u a/x/f b/x/f > p; "
        "mkdir -p c/x; "
        "printf '1\\n' > c/x/f; "
        "cd c; "
        "patch -p1 < ../p; "
        "echo rc=$?; "
        "cat x/f",
        "patching file x/f\nrc=0\n2\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\nc\\n' > f; "
        "printf 'a\\nx\\nc\\n' > g; "
        "diff -u f g > p; "
        "patch -o - f < p",
        "a\nx\nc\n",
        "patching file - (read from f)\n",
        0,
    ),
    (
        "printf 'a\\nb\\nc\\n' > f; "
        "printf 'a\\nx\\nc\\n' > g; "
        "diff -u f g > p; "
        "patch -b -z .bak f < p; "
        "cat f.bak",
        "patching file f\na\nb\nc\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\nc\\n' > f; "
        "printf 'a\\nx\\nc\\n' > g; "
        "diff -u f g > p; "
        "patch -b -V numbered f < p; "
        "ls",
        "patching file f\nf\nf.~1~\ng\np\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\nc\\n' > f; "
        "printf 'a\\nx\\nc\\n' > g; "
        "diff -u f g > p; "
        "patch -B pre/ f < p; "
        "echo rc=$?",
        "patching file f\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\nc\\n' > f; "
        "printf 'a\\nx\\nc\\n' > g; "
        "diff -u f g > p; "
        "patch -R f < p; "
        "echo rc=$?",
        "patching file f\n"
        "Unreversed patch detected!  Ignore -R? [n] \n"
        "Apply anyway? [n] \n"
        "Skipping patch.\n"
        "1 out of 1 hunk ignored -- saving rejects to file f.rej\n"
        "rc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\nc\\n' > f; "
        "printf 'a\\nx\\nc\\n' > g; "
        "diff -u f g > p; "
        "patch -f -R f < p; "
        "echo rc=$?",
        "patching file f\n"
        "Hunk #1 FAILED at 1.\n"
        "1 out of 1 hunk FAILED -- saving rejects to file f.rej\n"
        "rc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\nc\\n' > f; "
        "printf 'a\\nx\\nc\\n' > g; "
        "diff -u f g > p; "
        "patch -t f < p; "
        "patch -t f < p; "
        "echo rc=$?",
        "patching file f\n"
        "patching file f\n"
        "Reversed (or previously applied) patch detected!  Assuming -R.\n"
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\nc\\n' > f; "
        "printf 'a\\nx\\nc\\n' > g; "
        "diff -u f g > p; "
        "patch --forward f < p; "
        "patch --forward f < p; "
        "echo rc=$?",
        "patching file f\n"
        "patching file f\n"
        "Reversed (or previously applied) patch detected!  Skipping patch.\n"
        "1 out of 1 hunk ignored -- saving rejects to file f.rej\n"
        "rc=1\n",
        "",
        0,
    ),
    (
        "printf 'a b\\nb\\nc\\n' > f; "
        "printf 'a b\\nx\\nc\\n' > g; "
        "diff -u f g > p; "
        "printf 'a  b\\nb\\nc\\n' > f; "
        "patch -l f < p; "
        "echo rc=$?; "
        "cat f",
        "patching file f\nrc=0\na  b\nx\nc\n",
        "",
        0,
    ),
    (
        "printf '1\\n2\\n3\\n4\\n5\\n6\\n' > f; "
        "printf '1\\n2\\nX\\n4\\n5\\n6\\n' > g; "
        "diff -u f g > p; "
        "printf '0\\n1\\n2\\n3\\n4\\n5\\n6\\n' > f; "
        "patch f < p; "
        "echo rc=$?; "
        "cat f",
        "patching file f\n"
        "Hunk #1 succeeded at 2 with fuzz 1 (offset 1 line).\n"
        "rc=0\n"
        "0\n"
        "1\n"
        "2\n"
        "X\n"
        "4\n"
        "5\n"
        "6\n",
        "",
        0,
    ),
    (
        "printf '1\\n2\\n3\\n4\\n5\\n6\\n' > f; "
        "printf '1\\n2\\nX\\n4\\n5\\n6\\n' > g; "
        "diff -u f g > p; "
        "printf '1\\nZ\\n3\\n4\\n5\\n6\\n' > f; "
        "patch -F0 f < p; "
        "echo rc=$?",
        "patching file f\n"
        "Hunk #1 FAILED at 1.\n"
        "1 out of 1 hunk FAILED -- saving rejects to file f.rej\n"
        "rc=1\n",
        "",
        0,
    ),
    (
        "printf '1\\n2\\n3\\n4\\n5\\n6\\n' > f; "
        "printf '1\\n2\\nX\\n4\\n5\\n6\\n' > g; "
        "diff -u f g > p; "
        "printf '1\\nZ\\n3\\n4\\n5\\n6\\n' > f; "
        "patch -F3 f < p; "
        "echo rc=$?; "
        "cat f",
        "patching file f\n"
        "Hunk #1 succeeded at 1 with fuzz 3.\n"
        "rc=0\n"
        "1\n"
        "Z\n"
        "X\n"
        "4\n"
        "5\n"
        "6\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\nc\\n' > f; "
        "printf 'a\\nx\\nc\\n' > g; "
        "diff -u f g > p; "
        "patch --verbose f < p | head -3",
        "Hmm...  Looks like a unified diff to me...\n"
        "The text leading up to this was:\n"
        "--------------------------\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\nc\\n' > f; "
        "printf 'a\\nx\\nc\\n' > g; "
        "diff -u f g > p; "
        "patch --quiet f < p; "
        "echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\nc\\n' > f; "
        "printf 'a\\nx\\nc\\n' > g; "
        "diff -u f g > p; "
        "patch -u f < p; "
        "cat f",
        "patching file f\na\nx\nc\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\nc\\n' > f; "
        "printf 'a\\nx\\nc\\n' > g; "
        "diff -u f g > p; "
        "patch --bogus f < p; "
        "echo rc=$?",
        "rc=2\n",
        "patch: unrecognized option '--bogus'\n"
        "patch: Try 'patch --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\nb\\nc\\n' > f; "
        "printf 'a\\nx\\nc\\n' > g; "
        "diff -u f g > p; "
        "patch -p x f < p; "
        "echo rc=$?",
        "rc=2\n",
        "patch: **** strip count x is not a number\n",
        0,
    ),
    (
        "printf 'a\\nb\\nc\\n' > f; "
        "printf 'a\\nx\\nc\\n' > g; "
        "diff -u f g > p; "
        "mkdir d; "
        "patch d < p; "
        "echo rc=$?",
        "File d is not a regular file -- refusing to patch\n"
        "1 out of 1 hunk ignored -- saving rejects to file d.rej\n"
        "rc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\nc\\n' > f; "
        "printf 'a\\nx\\nc\\n' > g; "
        "diff -u f g > p; "
        "ln -s f l; "
        "patch l < p; "
        "echo rc=$?; "
        "cat f",
        "File l is not a regular file -- refusing to patch\n"
        "1 out of 1 hunk ignored -- saving rejects to file l.rej\n"
        "rc=1\n"
        "a\n"
        "b\n"
        "c\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\nc\\n' > f; "
        "printf 'a\\nx\\nc\\n' > g; "
        "diff -u f g > p; "
        "patch nope < p; "
        "echo rc=$?",
        "patching file nope\n"
        "Hunk #1 FAILED at 1.\n"
        "Cannot stat file nope, skipping backup\n"
        "1 out of 1 hunk FAILED -- saving rejects to file nope.rej\n"
        "rc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\nc\\n' > f; "
        "printf 'a\\nx\\nc\\n' > g; "
        "diff -u f g > p; "
        "sed -i 's#^+++ g#+++ f#' p; "
        "patch < p; "
        "echo rc=$?; "
        "cat f",
        "patching file f\nrc=0\na\nx\nc\n",
        "",
        0,
    ),
    (
        "printf 'diff --git a/f b/f\\nold mode 100644\\nnew mode 100755\\n' > p; "
        "printf 'a\\n' > f; "
        "patch -p1 < p; "
        "echo rc=$?; "
        "ls -l f | cut -c1-10",
        "patching file f\nrc=0\n-rwxr-xr-x\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > f; "
        "printf 'diff --git a/f b/g\\nsimilarity index 100%%\\nrename from f\\n"
        "rename to g\\n' > p; "
        "patch -p1 < p; "
        "echo rc=$?; "
        "ls",
        "patching file g (renamed from f)\nrc=0\ng\np\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > f; "
        "printf 'diff --git a/f b/f\\ndeleted file mode 100644\\n--- a/f\\n"
        "+++ /dev/null\\n@@ -1,2 +0,0 @@\\n-a\\n-b\\n' > p; "
        "patch -p1 < p; "
        "echo rc=$?; "
        "ls",
        "patching file f\nrc=0\np\n",
        "",
        0,
    ),
    (
        "printf 'diff --git a/n b/n\\nnew file mode 100644\\n--- /dev/null\\n"
        "+++ b/n\\n@@ -0,0 +1 @@\\n+x\\n' > p; "
        "patch -p1 < p; "
        "echo rc=$?; "
        "cat n",
        "patching file n\nrc=0\nx\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\nc\\n' > f; "
        "printf 'a\\nx\\nc\\n' > g; "
        "diff -u f g > p; "
        "printf 'a\\nb\\nc\\n' > h; "
        "diff -u h g >> p; "
        "patch < p; "
        "echo rc=$?",
        "patching file f\npatching file h\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > f; "
        "printf -- '--- f\\n+++ f\\n@@ -1 +1 @@\\n-a\\n+b\\n"
        "\\\\ No newline at end of file\\n' > p; "
        "patch f < p; "
        "echo rc=$?; "
        "od -c f | head -1",
        "patching file f\nrc=0\n0000000   b\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\nc\\n' > f; "
        "printf 'a\\nx\\nc\\n' > g; "
        "diff -u f g > p; "
        "patch --dry-run -R f < p; "
        "echo rc=$?",
        "checking file f\n"
        "Unreversed patch detected!  Ignore -R? [n] \n"
        "Apply anyway? [n] \n"
        "Skipping patch.\n"
        "1 out of 1 hunk ignored\n"
        "rc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\nc\\n' > f; "
        "printf 'a\\nx\\nc\\n' > g; "
        "diff -u f g > p; "
        "patch --reject-file=- f < p; "
        "echo rc=$?",
        "patching file f\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\nc\\n' > f; "
        "printf 'a\\nx\\nc\\n' > g; "
        "diff -u f g > p; "
        "patch -o out f < p; "
        "patch -o out f < p; "
        "echo rc=$?; "
        "cat out",
        "patching file out (read from f)\n"
        "patching file out (read from f)\n"
        "rc=0\n"
        "a\n"
        "x\n"
        "c\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\nc\\n' > f; "
        "printf 'a\\nx\\nc\\n' > g; "
        "diff -u f g > p; "
        "patch -o nope/out f < p; "
        "echo rc=$?",
        "rc=2\n",
        "patch: **** Can't create file nope/out : No such file or directory\n",
        0,
    ),
    (
        "printf 'a\\nb\\nc\\n' > f; "
        "printf 'a\\nx\\nc\\n' > g; "
        "diff -u f g > p; "
        "patch --reverse g < p; "
        "cat g",
        "patching file g\na\nb\nc\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\nc\\n' > f; "
        "printf 'a\\nx\\nc\\n' > g; "
        "diff -u f g > p; "
        "patch --input=p f; "
        "cat f",
        "patching file f\na\nx\nc\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\nc\\n' > f; "
        "printf 'a\\nx\\nc\\n' > g; "
        "diff -u f g > p; "
        "patch --input p --strip 0 f; "
        "cat f",
        "patching file f\na\nx\nc\n",
        "",
        0,
    ),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(("line", "stdout", "stderr", "status"), GNU_PATCH)
async def test_patch_answers_as_gnu_patch_does(line, stdout, stderr, status):
    # Outputs from GNU patch 2.8 (debian:stable-slim), each line in a
    # fresh directory.
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE)
    try:
        await ws.shell("cd /data")
        io = await ws.shell(line)
        assert (
            await io.stdout_str(),
            await io.stderr_str(),
            io.exit_code,
        ) == (stdout, stderr, status)
    finally:
        await ws.close()

import errno
import json
from collections.abc import AsyncIterator, Iterator
from datetime import timedelta, timezone
from typing import Any
from zoneinfo import ZoneInfo

import pytest

from mirage import MountMode, Workspace
from mirage.commands.builtin.utils.stream_host import StreamHost
from mirage.commands.constants import ROOT_CWD
from mirage.errors.fs import enotsup
from mirage.io.async_line_iterator import SharedInput
from mirage.io.cooperative import CHUNK_SIZE
from mirage.io.errors import MemoryExhausted
from mirage.io.memory import MemoryBudget, run_with_memory
from mirage.io.types import IOResult, OpReport, materialize
from mirage.types import (
    FileStat,
    FileType,
    JsonValue,
    PathSpec,
    SetAttrFields,
)
from mirage.vfs.ram import RAMVFS


def _spec(path: str) -> PathSpec:
    return PathSpec(
        vfs_path=path.strip("/"), virtual=path, directory=path, resolved=True
    )


async def _chunks(*parts: bytes) -> AsyncIterator[bytes]:
    for part in parts:
        yield part


def _host(files: dict[str, bytes], stdin: bytes = b"") -> StreamHost:
    async def stream(path: PathSpec) -> AsyncIterator[bytes]:
        if path.virtual not in files:
            raise FileNotFoundError(path.virtual)
        yield files[path.virtual]

    return StreamHost(
        [_spec("/a.txt")],
        stream,
        _chunks(*stdin.split(b"|")) if stdin else None,
        None,
        ROOT_CWD,
    )


@pytest.mark.asyncio
async def test_an_operand_as_typed_reads_through_the_mount() -> None:
    host = _host({"/a.txt": b"one\n"})
    read: dict[str, JsonValue] = {
        "op": "read",
        "fd": 1,
        "path": "/a.txt",
        "operand": 1,
    }
    assert await host.serve(read, b"") == ({}, b"one\n", None)
    assert (await host.serve({"op": "read", "fd": 1}, b"")).reply == {
        "end": True
    }
    gathered: dict[str, JsonValue] = {**read, "least": 8}
    assert await host.serve(gathered, b"") == ({"end": True}, b"one\n", None)
    missing: dict[str, JsonValue] = {"op": "read", "fd": 2, "path": "/b.txt"}
    reply = (await host.serve(missing, b"")).reply
    assert reply == {"error": "No such file or directory", "errno": "ENOENT"}


@pytest.mark.asyncio
@pytest.mark.parametrize(("least", "ended"), [(4, False), (5, True)])
async def test_gathered_reads_keep_the_parts_until_rust_takes_them(
    least: int, ended: bool
) -> None:
    host = _host({}, stdin=b"ab|cd")
    read: dict[str, JsonValue] = {
        "op": "read",
        "fd": 1,
        "path": "-",
        "least": least,
    }
    served = await host.serve(read, b"")
    assert served.reply == ({"end": True} if ended else {})
    assert served.data == [b"ab", b"cd"]
    assert (1 in host.inputs) is not ended
    await host.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("count", [256, 513])
async def test_tiny_fragments_are_packed_without_reading_ahead(
    count: int,
) -> None:
    rows = [bytes([65 + i % 26]) for i in range(count)]
    host = _host({}, stdin=b"||".join([*rows, b"tail"]))
    read: dict[str, JsonValue] = {
        "op": "read",
        "fd": 1,
        "path": "-",
        "least": count,
    }
    try:
        served = await host.serve(read, b"")
        parts = (
            [served.data] if isinstance(served.data, bytes) else served.data
        )
        assert len(parts) <= 3
        assert b"".join(parts) == b"".join(rows)
        assert served.reply == {}
        assert (await host.serve({"op": "read", "fd": 1}, b"")).data == b"tail"
    finally:
        await host.close()


@pytest.mark.asyncio
async def test_a_name_standing_in_for_an_operand_reads_as_one() -> None:
    # Outside a workspace only the operand's reader can serve a name.
    host = _host({"/a.txt.zip": b"stored\n"})
    named: dict[str, JsonValue] = {"op": "read", "fd": 1, "path": "/a.txt.zip"}
    assert (await host.serve(named, b"")).reply == {
        "error": "No such file or directory",
        "errno": "ENOENT",
    }
    stand_in: dict[str, JsonValue] = {**named, "fd": 2, "as_operand": True}
    assert await host.serve(stand_in, b"") == ({}, b"stored\n", None)


@pytest.mark.asyncio
async def test_stdin_readers_share_one_cursor() -> None:
    host = _host({}, stdin=b"p\n|q\n")
    first = await host.serve({"op": "read", "fd": 1, "path": "-"}, b"")
    second = await host.serve(
        {"op": "read", "fd": 2, "path": "/dev/stdin"}, b""
    )
    assert (first.data, second.data) == (b"p\n", b"q\n")


@pytest.mark.asyncio
async def test_the_plan_goes_over_a_batch_at_a_time_made_as_it_goes() -> None:
    host = _host({})
    made = 0

    def members() -> Iterator[JsonValue]:
        nonlocal made
        for i in range(1500):
            made += 1
            yield i

    host.plan(members)
    assert made == 0

    async def ask(start: bool) -> tuple[object, list[int]]:
        served = await host.serve({"op": "members", "start": start}, b"")
        return served.reply, json.loads(served.data)

    first, batch = await ask(True)
    assert first == {"end": False}
    assert (len(batch), made) == (1024, 1024)
    last, rest = await ask(False)
    assert last == {"end": True}
    assert (rest[0], len(rest)) == (1024, 476)
    assert await ask(False) == ({"end": True}, [])
    again, over = await ask(True)
    assert (again, over[0], made) == ({"end": False}, 0, 2524)


@pytest.mark.asyncio
async def test_a_plan_the_command_never_gave_is_refused() -> None:
    with pytest.raises(RuntimeError, match="never gave"):
        await _host({}).serve({"op": "members", "start": True}, b"")


@pytest.mark.asyncio
async def test_closing_lets_go_of_a_plan_the_stream_left_unfinished() -> None:
    host = _host({})
    released = False

    async def members() -> AsyncIterator[JsonValue]:
        nonlocal released
        try:
            for i in range(1500):
                yield i
        finally:
            released = True

    host.plan(members)
    await host.serve({"op": "members", "start": True}, b"")
    await host.close()
    assert released


@pytest.mark.asyncio
async def test_a_spool_goes_to_the_output_once() -> None:
    host = _host({})
    await host.serve({"op": "spool", "fd": 3}, b"held")
    served = await host.serve({"op": "emit", "fd": 3}, b"")
    assert served.output is not None
    assert await materialize(served.output) == b"held"
    assert (await host.serve({"op": "emit", "fd": 3}, b"")).output is None


@pytest.mark.asyncio
async def test_what_needs_a_workspace_is_refused_outside_one() -> None:
    host = _host({})
    write: dict[str, JsonValue] = {
        "op": "write",
        "path": "out",
        "append": False,
    }
    run: dict[str, JsonValue] = {"op": "run", "command": "ls"}
    assert (await host.serve(write, b"x")).reply == {
        "fatal": "file output requires a workspace"
    }
    assert (await host.serve(run, b"")).reply == {
        "fatal": "running a command requires a workspace"
    }
    await host.close()


@pytest.mark.asyncio
async def test_a_replacement_lands_whole_once_flushed() -> None:
    files: dict[str, bytes] = {"/out": b"old"}

    async def dispatch(
        name: str,
        path: PathSpec,
        /,
        *,
        report: OpReport | None = None,
        **kwargs: Any,
    ) -> tuple[None, IOResult]:
        if path.virtual == "/ro":
            raise PermissionError(errno.EACCES, "Permission denied")
        body = await materialize(kwargs.get("data", b""))
        kept = files.get(path.virtual, b"") if name == "append" else b""
        files[path.virtual] = kept + body
        return None, IOResult()

    async def stream(path: PathSpec) -> AsyncIterator[bytes]:
        yield files[path.virtual]

    host = StreamHost([], stream, None, dispatch, ROOT_CWD)
    replace: dict[str, JsonValue] = {
        "op": "write",
        "path": "/out",
        "atomic": True,
    }
    spooled: dict[str, JsonValue] = {
        "op": "write",
        "path": "/out",
        "append": True,
        "spool": 4,
    }
    await host.serve(replace, b"new ")
    await host.serve({"op": "spool", "fd": 4}, b"tail")
    await host.serve(spooled, b"")
    assert files["/out"] == b"old"
    assert (await host.serve({"op": "flush", "path": "/out"}, b"")).reply == {}
    assert files["/out"] == b"new tail"
    refused: dict[str, JsonValue] = {
        "op": "write",
        "path": "/ro",
        "atomic": True,
    }
    assert (await host.serve(refused, b"")).reply == {
        "error": "Permission denied",
        "errno": "EACCES",
    }
    append: dict[str, JsonValue] = {
        "op": "write",
        "path": "/ro",
        "append": True,
    }
    assert (await host.serve(append, b"x")).reply == {}
    failed = await host.serve({"op": "flush"}, b"")
    assert failed.reply == {
        "error": "Permission denied",
        "errno": "EACCES",
        "path": "/ro",
    }
    await host.close()


@pytest.mark.asyncio
async def test_a_file_a_script_names_is_never_stdin() -> None:
    host = _host({}, stdin=b"p\n")
    read: dict[str, JsonValue] = {
        "op": "read",
        "fd": 1,
        "path": "-",
        "file": True,
    }
    assert (await host.serve(read, b"")).reply == {
        "error": "No such file or directory",
        "errno": "ENOENT",
    }


@pytest.mark.asyncio
async def test_an_error_reply_carries_its_words_as_bytes() -> None:
    async def dispatch(
        name: str,
        path: PathSpec,
        /,
        *,
        report: OpReport | None = None,
        **kwargs: Any,
    ) -> tuple[None, IOResult]:
        raise ValueError("refusé")

    async def stream(path: PathSpec) -> AsyncIterator[bytes]:
        yield b""

    host = StreamHost([], stream, None, dispatch, ROOT_CWD)
    write: dict[str, JsonValue] = {
        "op": "write",
        "path": "/o",
        "append": False,
    }
    assert (await host.serve(write, b"")).reply == {
        "error": "refusé".encode().decode("latin-1")
    }


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("unbuffered", "seekable", "left", "rest"),
    [
        (True, False, b"left", b"left|tail"),
        (False, True, b"left", b"left|tail"),
        (False, False, b"left", b""),
        (True, False, b"", b"|tail"),
    ],
)
async def test_standard_input_gets_back_what_the_stream_left(
    unbuffered: bool, seekable: bool, left: bytes, rest: bytes
) -> None:
    async def stream(path: PathSpec) -> AsyncIterator[bytes]:
        yield b""

    # A buffer an earlier reader left comes whole, longer than a piece: the
    # piece goes to the stream, and what it hands back comes before the
    # rest of that buffer, even when the stream itself left nothing.
    shared = SharedInput(_chunks(), seekable=seekable)
    shared.lines.unread(b"x" * CHUNK_SIZE + b"|tail")
    host = StreamHost(
        [], stream, shared, None, ROOT_CWD, unbuffered=unbuffered
    )
    first = await host.serve({"op": "read", "fd": 1, "path": "-"}, b"")
    assert first.data == b"x" * CHUNK_SIZE
    assert (await host.serve({"op": "unread"}, left)).reply == {}
    assert await materialize(shared) == rest


@pytest.mark.asyncio
async def test_a_kept_copy_lands_as_a_rename_would_put_it() -> None:
    files: dict[str, bytes] = {"/f": b"body", "/f.bak": b"old"}
    modes: dict[str, int] = {"/f": 0o640}
    calls: list[str] = []

    async def dispatch(
        name: str,
        path: PathSpec,
        /,
        *,
        report: OpReport | None = None,
        **kwargs: Any,
    ) -> tuple[FileStat | bytes | None, IOResult]:
        calls.append(f"{name} {path.virtual}")
        if name == "stat" and path.virtual == "/d":
            return FileStat(name="d", type=FileType.DIRECTORY), IOResult()
        if name == "stat" and path.virtual in files:
            mode = modes.get(path.virtual)
            return FileStat(
                name="f", type=FileType.FILE, mode=mode
            ), IOResult()
        if name == "stat":
            raise FileNotFoundError(errno.ENOENT, "No such file or directory")
        if name == "copy":
            raise enotsup("ram", name, path)
        if name == "read":
            return files[path.virtual], IOResult()
        if name == "write":
            files[path.virtual] = await materialize(kwargs["data"])
        if name == "unlink":
            del files[path.virtual]
        if name == "setattr":
            modes[path.virtual] = kwargs["mode"]
        return None, IOResult()

    async def stream(path: PathSpec) -> AsyncIterator[bytes]:
        yield b""

    host = StreamHost([], stream, None, dispatch, ROOT_CWD)
    kept = await host.serve({"op": "copy", "path": "/f", "to": "/f.bak"}, b"")
    assert kept.reply == {}
    # The store cannot copy, so the bytes stream through in place of the
    # file standing there, its mode kept.
    assert (files["/f.bak"], modes["/f.bak"]) == (b"body", 0o640)
    assert "unlink /f.bak" in calls
    none = await host.serve(
        {"op": "copy", "path": "/none", "to": "/f.bak"}, b""
    )
    assert none.reply == {
        "error": "No such file or directory",
        "errno": "ENOENT",
    }
    assert files["/f.bak"] == b"body"
    onto = await host.serve({"op": "copy", "path": "/f", "to": "/d"}, b"")
    assert onto.reply == {"error": "Is a directory", "errno": "EISDIR"}
    missing = await host.serve({"op": "readlink", "path": "/none"}, b"")
    assert missing.reply == {
        "error": "No such file or directory",
        "errno": "ENOENT",
    }
    assert (
        await host.serve({"op": "readlink", "path": "/f"}, b"")
    ).reply == {}


@pytest.mark.asyncio
async def test_a_scratch_file_the_stream_left_goes_at_close() -> None:
    files: dict[str, bytes] = {
        "/out/ziA": b"partial",
        "/out/ziB": b"done",
        "/out/ziD": b"held",
    }
    # The first unlink of ziD fails with no errno to name.
    refused = {"/out/ziD"}
    calls: list[str] = []

    async def dispatch(
        name: str,
        path: PathSpec,
        /,
        *,
        report: OpReport | None = None,
        **kwargs: Any,
    ) -> tuple[FileStat | bytes | None, IOResult]:
        calls.append(f"{name} {path.virtual}")
        if name == "unlink" and path.virtual in refused:
            refused.discard(path.virtual)
            raise ValueError("busy")
        if name == "unlink":
            if path.virtual not in files:
                raise FileNotFoundError(
                    errno.ENOENT, "No such file or directory"
                )
            del files[path.virtual]
        if name == "rename":
            files[kwargs["dst"].virtual] = files.pop(path.virtual)
        return None, IOResult()

    async def stream(path: PathSpec) -> AsyncIterator[bytes]:
        yield b""

    host = StreamHost([], stream, None, dispatch, ROOT_CWD)
    for name in ("/out/ziA", "/out/ziB", "/out/ziC", "/out/ziD", "/out/ziE"):
        scratch = await host.serve({"op": "scratch", "path": name}, b"")
        assert scratch.reply == {}
    await host.serve(
        {"op": "rename", "path": "/out/ziB", "to": "/out/z.zip"}, b""
    )
    await host.serve({"op": "unlink", "path": "/out/ziC"}, b"")
    busy = await host.serve({"op": "unlink", "path": "/out/ziD"}, b"")
    assert "error" in busy.reply
    assert "errno" not in busy.reply
    await host.close()
    assert files == {"/out/z.zip": b"done"}
    assert [call for call in calls if call.startswith("unlink")] == [
        "unlink /out/ziC",
        "unlink /out/ziD",
        "unlink /out/ziA",
        "unlink /out/ziD",
        "unlink /out/ziE",
    ]
    bare = _host({})
    await bare.serve({"op": "scratch", "path": "/out/ziF"}, b"")
    await bare.close()


@pytest.mark.asyncio
async def test_a_link_is_made_only_where_nothing_stands() -> None:
    links: dict[str, str] = {}

    async def dispatch(
        name: str,
        path: PathSpec,
        /,
        *,
        report: OpReport | None = None,
        **kwargs: Any,
    ) -> tuple[None, IOResult]:
        if name == "stat" and path.virtual == "/locked":
            raise PermissionError(errno.EACCES, "Permission denied")
        if name == "stat" and path.virtual != "/f":
            raise FileNotFoundError(errno.ENOENT, "No such file or directory")
        if name == "symlink":
            links[path.virtual] = kwargs["target"]
        return None, IOResult()

    host = StreamHost([], _nothing, None, dispatch, ROOT_CWD)
    replies = [
        (
            await host.serve(
                {"op": "symlink", "path": path, "target": "../a"}, b""
            )
        ).reply
        for path in ("/new", "/f", "/locked")
    ]
    assert replies == [
        {},
        {"error": "File exists", "errno": "EEXIST"},
        {"error": "Permission denied", "errno": "EACCES"},
    ]
    assert links == {"/new": "../a"}


async def _kilobyte(path: PathSpec) -> int:
    return 1024


@pytest.mark.asyncio
async def test_a_skip_past_a_whole_file_still_opens_it() -> None:
    asked: list[tuple[str, int, int | None]] = []

    async def stream(
        path: PathSpec, offset: int = 0, size: int | None = None
    ) -> AsyncIterator[bytes]:
        asked.append((path.virtual, offset, size))
        if path.virtual == "/locked":
            raise PermissionError(errno.EACCES, "Permission denied")
        yield b"x"

    host = StreamHost(
        [_spec("/a"), _spec("/locked")],
        stream,
        None,
        None,
        ROOT_CWD,
        command="od",
        sized=_kilobyte,
    )
    whole: dict[str, JsonValue] = {
        "op": "read",
        "fd": 1,
        "path": "/a",
        "operand": 1,
        "skip": 1 << 20,
    }
    assert (await host.serve(whole, b"")).reply == {
        "skipped": 1024,
        "size": 1024,
        "end": True,
    }
    assert asked == [("/a", 0, 1)]
    locked: dict[str, JsonValue] = {
        "op": "read",
        "fd": 2,
        "path": "/locked",
        "operand": 2,
        "skip": 1 << 20,
    }
    reply = (await host.serve(locked, b"")).reply
    assert reply["errno"] == "EACCES"
    assert "skipped" not in reply


async def _nothing(path: PathSpec) -> AsyncIterator[bytes]:
    yield b""


@pytest.mark.asyncio
async def test_a_stat_has_a_time_and_modes_and_rmdir_reach_the_mount() -> None:
    calls: list[str] = []
    changed: list[tuple[str, SetAttrFields]] = []

    async def dispatch(
        name: str,
        path: PathSpec,
        /,
        *,
        report: OpReport | None = None,
        **kwargs: Any,
    ) -> tuple[FileStat | None, IOResult]:
        calls.append(f"{name} {path.virtual}")
        if name == "stat":
            row = FileStat(
                name="f",
                type=FileType.FILE,
                modified="2001-09-09T01:46:40+00:00",
                mode=0o750,
                size=None if path.virtual == "/unsized" else 7,
            )
            return row, IOResult()
        return None, IOResult()

    async def set_attrs(path: PathSpec, fields: SetAttrFields) -> None:
        if path.virtual == "/gone":
            raise FileNotFoundError(errno.ENOENT, "No such file or directory")
        changed.append((path.virtual, fields))

    host = StreamHost(
        [], _nothing, None, dispatch, ROOT_CWD, set_attrs=set_attrs
    )
    stat = await host.serve({"op": "stat", "path": "/f"}, b"")
    assert stat.reply == {
        "kind": "file",
        "mode": 0o750,
        "length": 7,
        "mtime": 1_000_000_000,
        "wall": 1_000_000_000,
    }
    unsized = await host.serve({"op": "stat", "path": "/unsized"}, b"")
    assert "length" not in unsized.reply
    set_mode: dict[str, JsonValue] = {"op": "chmod", "path": "/f", "mode": 416}
    assert (await host.serve(set_mode, b"")).reply == {}
    assert changed == [("/f", {"mode": 416})]
    gone = await host.serve({**set_mode, "path": "/gone"}, b"")
    assert gone.reply == {
        "error": "No such file or directory",
        "errno": "ENOENT",
    }
    assert (await host.serve({"op": "rmdir", "path": "/d"}, b"")).reply == {}
    assert "rmdir /d" in calls
    bare = StreamHost([], _nothing, None, dispatch, ROOT_CWD)
    assert (await bare.serve(set_mode, b"")).reply == {
        "fatal": "file output requires a workspace"
    }


@pytest.mark.asyncio
async def test_a_utime_sets_the_mtime_read_in_the_session_zone():
    changed: list[tuple[str, SetAttrFields]] = []

    async def set_attrs(path: PathSpec, fields: SetAttrFields) -> None:
        changed.append((path.virtual, fields))

    host = StreamHost(
        [],
        _nothing,
        None,
        None,
        ROOT_CWD,
        set_attrs=set_attrs,
        zone=timezone(timedelta(hours=8)),
    )
    utc: dict[str, JsonValue] = {"op": "utime", "path": "/f", "mtime": 0}
    assert (await host.serve(utc, b"")).reply == {}
    assert (await host.serve({**utc, "local": True}, b"")).reply == {}
    assert [(p, f.get("mtime")) for p, f in changed] == [
        ("/f", "1970-01-01T00:00:00Z"),
        ("/f", "1969-12-31T16:00:00Z"),
    ]
    assert all(f.get("atime") for _, f in changed)


@pytest.mark.asyncio
async def test_it_reads_times_on_the_session_wall_clock():
    host = StreamHost(
        [], _nothing, None, None, ROOT_CWD, zone=ZoneInfo("Asia/Tokyo")
    )
    request: dict[str, JsonValue] = {"op": "walls", "times": [1_000_000_000]}
    assert (await host.serve(request, b"")).reply == {"walls": [1_000_032_400]}


@pytest.mark.asyncio
async def test_a_stream_asks_whether_an_object_fits_the_workspace() -> None:
    host = _host({})

    async def ask(size: int) -> dict[str, JsonValue]:
        return (await host.serve({"op": "memory", "size": size}, b"")).reply

    budget = MemoryBudget(10, lambda: 4)
    assert await run_with_memory(budget, ask(6)) == {}
    with pytest.raises(MemoryExhausted):
        await run_with_memory(budget, ask(7))
    await host.close()


# Outputs from GNU coreutils 9.7, sed 4.9, mawk 1.3.4, tar 1.35, Info-ZIP
# Zip 3.0 and UnZip 6.00, and util-linux hexdump (debian:stable-slim), each
# line in a fresh directory with stderr merged into stdout: a stream's
# diagnostics land among its output where the program writes them, ahead
# of what its block-buffered standard output still holds.
GNU_STDERR_ORDER = [
    (
        "printf 'a\\n' > a; "
        "printf 'b\\n' > b; "
        "sed p a missing b 2>&1; "
        "echo rc=$?",
        "sed: can't read missing: No such file or directory\n"
        "a\n"
        "a\n"
        "b\n"
        "b\n"
        "rc=2\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > a; "
        "printf 'b\\n' > b; "
        "sed -n p a missing b 2>&1; "
        "echo rc=$?",
        "sed: can't read missing: No such file or directory\na\nb\nrc=2\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > a; "
        "printf 'b\\n' > b; "
        "sed -s -n '$p' a missing b 2>&1; "
        "echo rc=$?",
        "sed: can't read missing: No such file or directory\na\nb\nrc=2\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > a; "
        "printf 'b\\n' > b; "
        "sed -i p a missing b 2>&1; "
        "echo rc=$?; "
        "cat a b",
        "sed: can't read missing: No such file or directory\n"
        "rc=2\n"
        "a\n"
        "a\n"
        "b\n"
        "b\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > a; od -c a missing a 2>&1; echo rc=$?",
        "od: missing: No such file or directory\n"
        "0000000   a  \\n   a  \\n\n"
        "0000004\n"
        "rc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > a; od -c missing a 2>&1; echo rc=$?",
        "od: missing: No such file or directory\n"
        "0000000   a  \\n\n"
        "0000002\n"
        "rc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > a; hexdump -C a missing a 2>&1; echo rc=$?",
        "hexdump: missing: No such file or directory\n"
        "00000000  61 0a 61 0a                                       |a.a.|\n"
        "00000004\n"
        "rc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > a; hexdump -C missing a 2>&1; echo rc=$?",
        "hexdump: missing: No such file or directory\n"
        "00000000  61 0a                                             |a.|\n"
        "00000002\n"
        "rc=1\n",
        "",
        0,
    ),
    (
        "printf 'ab\\nac\\nb\\n' > s; look a s missing 2>&1; echo rc=$?",
        "look: bad usage\nTry 'look --help' for more information.\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'ab\\nac\\nb\\n' > s; look a missing 2>&1; echo rc=$?",
        "look: missing: No such file or directory\nrc=1\n",
        "",
        0,
    ),
    (
        "printf '1\\n2\\n3\\n' > s; csplit s 2 9 2>&1; echo rc=$?",
        "csplit: '9': line number out of range\n2\n4\nrc=1\n",
        "",
        0,
    ),
    (
        "printf '1\\n2\\n3\\n' > s; csplit s 2 /x/ 2>&1; echo rc=$?",
        "csplit: '/x/': match not found\n2\n4\nrc=1\n",
        "",
        0,
    ),
    (
        "printf '1\\n2\\n3\\n' > s; csplit -k s 2 9 2>&1; echo rc=$?; ls",
        "csplit: '9': line number out of range\n2\n4\nrc=1\ns\nxx00\nxx01\n",
        "",
        0,
    ),
    (
        "printf '1\\n2\\n3\\n' > s; "
        "split --verbose -l 1 s missing 2>&1; "
        "echo rc=$?",
        "creating file 'missingaa'\n"
        "creating file 'missingab'\n"
        "creating file 'missingac'\n"
        "rc=0\n",
        "",
        0,
    ),
    (
        "mkdir d; printf a > d/f; tar -cvf x.tar d missing 2>&1; echo rc=$?",
        "d/\n"
        "d/f\n"
        "tar: missing: Cannot stat: No such file or directory\n"
        "tar: Exiting with failure status due to previous errors\n"
        "rc=2\n",
        "",
        0,
    ),
    (
        "mkdir d; printf a > d/f; tar -cvf x.tar missing d 2>&1; echo rc=$?",
        "tar: missing: Cannot stat: No such file or directory\n"
        "d/\n"
        "d/f\n"
        "tar: Exiting with failure status due to previous errors\n"
        "rc=2\n",
        "",
        0,
    ),
    (
        "mkdir d; "
        "printf a > d/f; "
        "printf b > g; "
        "tar -cvf x.tar d missing g 2>&1; "
        "echo rc=$?",
        "d/\n"
        "d/f\n"
        "tar: missing: Cannot stat: No such file or directory\n"
        "g\n"
        "tar: Exiting with failure status due to previous errors\n"
        "rc=2\n",
        "",
        0,
    ),
    (
        "mkdir d; "
        "printf a > d/f; "
        "tar -cf x.tar d; "
        "tar -tvf x.tar d missing 2>&1 | sed 's/ .* / /'; "
        "echo rc=$?",
        "drwxr-xr-x d/\n-rw-r--r-- d/f\ntar: archive\ntar: errors\nrc=0\n",
        "",
        0,
    ),
    (
        "mkdir d; "
        "printf a > d/f; "
        "tar -cf x.tar d; "
        "tar -tf x.tar missing d 2>&1; "
        "echo rc=$?",
        "d/\n"
        "d/f\n"
        "tar: missing: Not found in archive\n"
        "tar: Exiting with failure status due to previous errors\n"
        "rc=2\n",
        "",
        0,
    ),
    (
        "mkdir d; "
        "printf a > d/f; "
        "tar -cf x.tar d; "
        "rm -r d; "
        "tar -xvf x.tar d missing 2>&1; "
        "echo rc=$?",
        "d/\n"
        "d/f\n"
        "tar: missing: Not found in archive\n"
        "tar: Exiting with failure status due to previous errors\n"
        "rc=2\n",
        "",
        0,
    ),
    (
        "mkdir d; "
        "printf a > d/f; "
        "tar -cf x.tar d; "
        "tar -cvf y.tar d missing; "
        "tar -tf y.tar 2>&1; "
        "echo rc=$?",
        "d/\nd/f\nd/\nd/f\nrc=0\n",
        "tar: missing: Cannot stat: No such file or directory\n"
        "tar: Exiting with failure status due to previous errors\n",
        0,
    ),
    (
        "mkdir d; "
        "printf a > d/f; "
        "tar -cf x.tar d; "
        "tar -Oxf x.tar missing d/f 2>&1; "
        "echo; "
        "echo rc=$?",
        "atar: missing: Not found in archive\n"
        "tar: Exiting with failure status due to previous errors\n"
        "\n"
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf a > f; "
        "printf b > g; "
        "zip -q a.zip f g; "
        "unzip -p a.zip f missing g 2>&1; "
        "echo; "
        "echo rc=$?",
        "abcaution: filename not matched:  missing\n\nrc=0\n",
        "",
        0,
    ),
    (
        "printf a > f; "
        "printf b > g; "
        "zip -q a.zip f g; "
        "unzip -o a.zip f missing g 2>&1; "
        "echo rc=$?",
        "Archive:  a.zip\n"
        " extracting: f                       \n"
        " extracting: g                       \n"
        "caution: filename not matched:  missing\n"
        "rc=11\n",
        "",
        0,
    ),
    (
        "printf a > f; "
        "printf b > g; "
        "zip -q a.zip f g; "
        "unzip -l a.zip f missing 2>&1 | sed 's/[0-9][0-9]-[0-9][0-9]-[0-9]* "
        "[0-9:]*/DATE/'; "
        "echo rc=$?",
        "Archive:  a.zip\n"
        "  Length      Date    Time    Name\n"
        "---------  ---------- -----   ----\n"
        "        1  20DATE   f\n"
        "---------                     -------\n"
        "        1                     1 file\n"
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf a > f; "
        "printf b > g; "
        "zip -q a.zip f g; "
        "unzip -Z1 a.zip f missing 2>&1; "
        "echo rc=$?",
        "f\ncaution: filename not matched:  missing\nrc=0\n",
        "",
        0,
    ),
    (
        "printf a > f; zip a.zip f missing 2>&1; echo rc=$?",
        "\tzip warning: name not matched: missing\n"
        "  adding: f (stored 0%)\n"
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf a > f; zip a.zip missing f 2>&1; echo rc=$?",
        "\tzip warning: name not matched: missing\n"
        "  adding: f (stored 0%)\n"
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf a > f; printf b > g; zip a.zip f missing g 2>&1; echo rc=$?",
        "\tzip warning: name not matched: missing\n"
        "  adding: f (stored 0%)\n"
        "  adding: g (stored 0%)\n"
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > f; cat f missing f 2>&1; echo rc=$?",
        "a\ncat: missing: No such file or directory\na\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > f; head f missing f 2>&1; echo rc=$?",
        "==> f <==\n"
        "a\n"
        "head: cannot open 'missing' for reading: No such file or directory\n"
        "\n"
        "==> f <==\n"
        "a\n"
        "rc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > f; tail f missing f 2>&1; echo rc=$?",
        "==> f <==\n"
        "a\n"
        "tail: cannot open 'missing' for reading: No such file or directory\n"
        "\n"
        "==> f <==\n"
        "a\n"
        "rc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > f; wc f missing f 2>&1; echo rc=$?",
        "1 1 2 f\n"
        "wc: missing: No such file or directory\n"
        "1 1 2 f\n"
        "2 2 4 total\n"
        "rc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > f; grep a f missing f 2>&1; echo rc=$?",
        "f:a\ngrep: missing: No such file or directory\nf:a\nrc=2\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > f; ls f missing 2>&1; echo rc=$?",
        "ls: cannot access 'missing': No such file or directory\nf\nrc=2\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > f; md5sum f missing f 2>&1; echo rc=$?",
        "60b725f10c9c85c70d97880dfe8191b3  f\n"
        "md5sum: missing: No such file or directory\n"
        "60b725f10c9c85c70d97880dfe8191b3  f\n"
        "rc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > f; sort f missing 2>&1; echo rc=$?",
        "sort: cannot read: missing: No such file or directory\nrc=2\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > f; nl f missing f 2>&1; echo rc=$?",
        "     1\ta\nnl: missing: No such file or directory\n     2\ta\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > f; cut -c1 f missing f 2>&1; echo rc=$?",
        "a\ncut: missing: No such file or directory\na\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > f; tr a b < f; cat missing 2>&1; echo rc=$?",
        "b\ncat: missing: No such file or directory\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > f; stat -c %n f missing f 2>&1; echo rc=$?",
        "f\n"
        "stat: cannot statx 'missing': No such file or directory\n"
        "f\n"
        "rc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > f; du -b f missing f 2>&1; echo rc=$?",
        "2\tf\ndu: cannot access 'missing': No such file or directory\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > f; awk '{print}' f missing f 2>&1; echo rc=$?",
        'awk: cannot open "missing" (No such file or directory)\na\nrc=2\n',
        "",
        0,
    ),
    (
        "printf 'a\\n' > f; xxd f missing 2>&1; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > f; find f missing f 2>&1; echo rc=$?",
        "f\nfind: 'missing': No such file or directory\nf\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > f; base64 f missing 2>&1; echo rc=$?",
        "base64: extra operand 'missing'\n"
        "Try 'base64 --help' for more information.\n"
        "rc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > f; rev f missing f 2>&1; echo rc=$?",
        "rev: cannot open missing: No such file or directory\na\na\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > f; jq . f missing 2>&1; echo rc=$?",
        "jq: parse error: Invalid numeric literal at line 2, column 0\nrc=5\n",
        "",
        0,
    ),
    (
        "mkdir d; "
        "printf 'a\\n' > d/f; "
        "for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 21 22 23 24 25 "
        "26 27 28 29 30 31 32 33 34 35 36 37 38 39 40 41 42 43 44 45 46 47 48 49 50 "
        "51 52 53 54 55 56 57 58 59 60 61 62 63 64 65 66 67 68 69 70 71 72 73 74 75 "
        "76 77 78 79 80 81 82 83 84 85 86 87 88 89 90 91 92 93 94 95 96 97 98 99 100; "
        "do printf '%050d\\n' $i; "
        "done > big; "
        "sed p big missing big 2>&1 | grep -n missing; "
        "echo rc=$?",
        "161:00000000000000000000000000000000sed: can't read missing: No such file or "
        "directory\n"
        "rc=0\n",
        "",
        0,
    ),
    (
        "mkdir d; "
        "for i in $(seq 1 200); "
        "do printf '%050d\\n' $i; "
        "done > big; "
        "od -c big missing 2>&1 | grep -n missing",
        "630:od: missing: No such file or directory\n",
        "",
        0,
    ),
    (
        "mkdir d; "
        "for i in $(seq 1 200); "
        "do printf '%050d\\n' $i; "
        "done > big; "
        "cat big missing big 2>&1 | grep -n missing",
        "201:cat: missing: No such file or directory\n",
        "",
        0,
    ),
    (
        "mkdir d; "
        "for i in $(seq 1 200); "
        "do printf '%050d\\n' $i; "
        "done > big; "
        "head -n 200 big missing big 2>&1 | grep -n missing",
        "202:head: cannot open 'missing' for reading: No such file or directory\n",
        "",
        0,
    ),
    (
        "mkdir d; "
        "for i in $(seq 1 200); "
        "do printf '%050d\\n' $i; "
        "done > big; "
        "grep 0 big missing big 2>&1 | grep -n missing",
        "201:grep: missing: No such file or directory\n",
        "",
        0,
    ),
    (
        "seq 1 5 > s; csplit s 2 3 9 2>&1; echo rc=$?",
        "csplit: '9': line number out of range\n2\n2\n6\nrc=1\n",
        "",
        0,
    ),
    (
        "seq 1 5 > s; csplit s 2 4 2>&1; echo rc=$?",
        "2\n4\n4\nrc=0\n",
        "",
        0,
    ),
    (
        "seq 1 5 > s; csplit s 2 /9/ 2>&1; echo rc=$?",
        "csplit: '/9/': match not found\n2\n8\nrc=1\n",
        "",
        0,
    ),
    (
        "seq 1 5 > s; csplit s /3/ /9/ 2>&1; echo rc=$?",
        "csplit: '/9/': match not found\n4\n6\nrc=1\n",
        "",
        0,
    ),
    (
        "seq 1 5 > s; csplit s 2 '{9}' 2>&1; echo rc=$?",
        "csplit: '2': line number out of range on repetition 2\n"
        "2\n"
        "4\n"
        "4\n"
        "rc=1\n",
        "",
        0,
    ),
    (
        "seq 1 5 > s; csplit -k s 2 '{9}' 2>&1; echo rc=$?; ls",
        "csplit: '2': line number out of range on repetition 2\n"
        "2\n"
        "4\n"
        "4\n"
        "rc=1\n"
        "s\n"
        "xx00\n"
        "xx01\n"
        "xx02\n",
        "",
        0,
    ),
    (
        "seq 1 5 > s; csplit s 4 2 2>&1; echo rc=$?",
        "csplit: line number '2' is smaller than preceding line number, 4\n"
        "rc=1\n",
        "",
        0,
    ),
    (
        "seq 1 5 > s; csplit s 3 3 2>&1; echo rc=$?",
        "csplit: warning: line number '3' is the same as preceding line number\n"
        "4\n"
        "0\n"
        "6\n"
        "rc=0\n",
        "",
        0,
    ),
    (
        "seq 1 5 > s; csplit -s s 2 9 2>&1; echo rc=$?",
        "csplit: '9': line number out of range\nrc=1\n",
        "",
        0,
    ),
    (
        "seq 1 5 > s; csplit s 0 2>&1; echo rc=$?",
        "csplit: 0: line number must be greater than zero\nrc=1\n",
        "",
        0,
    ),
    (
        "seq 1 5 > s; csplit s 2 3 4 9 2>&1; echo rc=$?",
        "csplit: '9': line number out of range\n2\n2\n2\n4\nrc=1\n",
        "",
        0,
    ),
    (
        "seq 1 5 > s; csplit s /2/ /3/ /9/ 2>&1; echo rc=$?",
        "csplit: '/9/': match not found\n2\n2\n6\nrc=1\n",
        "",
        0,
    ),
    (
        "seq 1 5 > s; csplit s %2% /9/ 2>&1; echo rc=$?",
        "csplit: '/9/': match not found\n8\nrc=1\n",
        "",
        0,
    ),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("line", "stdout", "stderr", "status"), GNU_STDERR_ORDER
)
async def test_merged_stderr_lands_where_the_program_writes_it(
    line, stdout, stderr, status
):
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

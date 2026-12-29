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
import json
from collections.abc import AsyncIterator, Awaitable
from contextlib import aclosing
from copy import copy
from dataclasses import replace
from pathlib import Path
from typing import Any

import pytest

from mirage import MountMode, Workspace
from mirage.commands.builtin.generic.crossmount.search import (
    SearchContext,
    SearchRequest,
    run_search,
)
from mirage.commands.builtin.generic.grep import GrepResult
from mirage.commands.builtin.generic.rg import RgResult
from mirage.commands.builtin.generic_bind import generic
from mirage.commands.builtin.rg_search import Totals
from mirage.commands.builtin.rg_stream import format_totals
from mirage.commands.config import Command
from mirage.commands.spec.types import Argument, CommandSpec
from mirage.errors.fs import enoent, enotdir
from mirage.io.types import ByteSource, IOResult, materialize
from mirage.policy.base import Policy
from mirage.policy.types import VfsContext
from mirage.rs.errors import StreamRefusal
from mirage.shell.console import Channel
from mirage.shell.console.utils import interleaved
from mirage.types import FileStat, FileType, Limit, PathSpec
from mirage.vfs.ram import RAMVFS
from mirage.workspace.dispatcher.reader import NamespaceReader
from mirage.workspace.mount.spec import Mount
from tests.fixtures.vfs_io import BatchedRAM


async def _file(
    op: str, path: PathSpec, **_: Any
) -> tuple[FileStat, IOResult]:
    name = path.virtual.rsplit("/", 1)[-1]
    return FileStat(name=name, type=FileType.FILE), IOResult()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("name", "flags"), [("grep", {"recursive": True}), ("rg", {"stats": True})]
)
async def test_a_reader_that_stops_inside_a_run_keeps_what_it_reported(
    name, flags
):
    paths = (PathSpec.from_str_path("/m1/a"), PathSpec.from_str_path("/m2/b"))
    started = []
    closed = []

    async def run(cmd, operands, words, bag, **_):
        target = operands[0].virtual
        started.append(target)
        result = IOResult()

        async def out():
            try:
                yield f"{target}:x\n".encode()
                yield f"{target}:xx\n".encode()
            finally:
                closed.append(target)
                result.stderr = b"grep: /m1/c: Permission denied\n"
                result.exit_code = 2

        return out(), result

    stream, io = await run_search(
        SearchRequest(name=name, paths=paths, texts=("x",), flags=flags),
        SearchContext(
            dispatch=_file, run_native=run, files=None, cwd="/", utf8=False
        ),
    )
    async with aclosing(stream) as output:
        assert await anext(output) == b"/m1/a:x\n"
    assert started == closed == ["/m1/a"]
    assert io.stderr == b"grep: /m1/c: Permission denied\n"
    assert io.exit_code == 2


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("name", "flags", "kind", "total"),
    [
        ("grep", {"recursive": True}, None, b""),
        ("rg", {"stats": True}, "stats", b"4 matches"),
        ("rg", {"json": True}, "summary", b'"matches":4'),
    ],
)
async def test_what_a_run_says_goes_out_among_its_output(
    name, flags, kind, total
):
    paths = (PathSpec.from_str_path("/m1/a"), PathSpec.from_str_path("/m2/b"))

    async def run(cmd, operands, words, bag, **_):
        target = operands[0].virtual
        result = IOResult()

        async def out():
            yield f"{target}/1:x\n".encode()
            result.add_stderr(f"grep: {target}/2: gone\n".encode())
            yield f"{target}/3:x\n".encode()
            result.stderr = f"grep: {target}/4: gone\n".encode()
            if kind is not None:
                yield format_totals(Totals(matches=2), kind, 0.0)

        return out(), result

    stream, io = await run_search(
        SearchRequest(name=name, paths=paths, texts=("x",), flags=flags),
        SearchContext(
            dispatch=_file, run_native=run, files=None, cwd="/", utf8=False
        ),
    )
    pairs = [pair async for pair in interleaved(stream, io)]
    assert pairs[:8] == [
        pair
        for target in ("/m1/a", "/m2/b")
        for pair in (
            (Channel.STDOUT, f"{target}/1:x\n".encode()),
            (Channel.STDERR, f"grep: {target}/2: gone\n".encode()),
            (Channel.STDOUT, f"{target}/3:x\n".encode()),
            (Channel.STDERR, f"grep: {target}/4: gone\n".encode()),
        )
    ]
    # The runs' footers go out as one that totals them.
    footers = [data for _, data in pairs[8:]]
    assert len(footers) == (kind is not None)
    assert all(total in footer for footer in footers)


@pytest.mark.asyncio
async def test_a_run_that_fails_early_keeps_lines_that_look_like_totals():
    # Its totals never came, so what it printed last is the file's.
    paths = (PathSpec.from_str_path("/m1/a"), PathSpec.from_str_path("/m2/b"))
    lines = format_totals(Totals(matches=7), "stats", 0.0)

    async def run(cmd, operands, words, bag, **_):
        result = RgResult()

        async def out():
            yield lines
            raise enoent(operands[0])

        return out(), result

    stream, _ = await run_search(
        SearchRequest(
            name="rg", paths=paths, texts=("x",), flags={"stats": True}
        ),
        SearchContext(
            dispatch=_file, run_native=run, files=None, cwd="/", utf8=False
        ),
    )
    printed = await materialize(stream)
    assert printed.startswith(lines + lines)
    assert b"\n0 matches\n" in printed[len(lines + lines) :]


@pytest.mark.asyncio
async def test_cancellation_during_footer_buffering_closes_the_active_run():
    paths = (PathSpec.from_str_path("/m1/a"), PathSpec.from_str_path("/m2/b"))
    waiting = asyncio.Event()
    blocked = asyncio.Event()
    started = []
    closed = []

    async def run(cmd, operands, words, bag, **_):
        target = operands[0].virtual
        started.append(target)
        result = IOResult()

        async def out():
            try:
                yield f"{target}:x\n".encode()
                waiting.set()
                await blocked.wait()
            finally:
                closed.append(target)
                result.stderr = b"rg: /m1/c: Permission denied\n"
                result.exit_code = 2

        return out(), result

    stream, io = await run_search(
        SearchRequest(
            name="rg", paths=paths, texts=("x",), flags={"stats": True}
        ),
        SearchContext(
            dispatch=_file, run_native=run, files=None, cwd="/", utf8=False
        ),
    )
    async with aclosing(stream) as output:
        pull = asyncio.create_task(anext(output))
        gate = asyncio.create_task(waiting.wait())
        try:
            done, _ = await asyncio.wait(
                (pull, gate), timeout=5, return_when=asyncio.FIRST_COMPLETED
            )
            assert done, "search did not reach the footer buffering gate"
            if pull in done:
                await pull
                pytest.fail("search yielded before buffering its footer")
            pull.cancel()
            with pytest.raises(asyncio.CancelledError):
                await pull
        finally:
            for task in (pull, gate):
                if not task.done():
                    task.cancel()
            await asyncio.gather(pull, gate, return_exceptions=True)
    assert started == closed == ["/m1/a"]
    assert io.stderr == b"rg: /m1/c: Permission denied\n"
    assert io.exit_code == 2


@pytest.mark.asyncio
async def test_split_rg_keeps_directory_ignore_notes():
    ws = Workspace({"/a": RAMVFS(), "/b": RAMVFS()}, mode=MountMode.WRITE)
    builtin = generic("rg")
    calls = []

    async def match_text(client, paths, texts, ctx):
        calls.extend(path.virtual for path in paths)
        return await builtin.fn(client, paths, texts, ctx)

    bad = "error parsing glob '[': unclosed character class; missing ']'\n"
    note = f"rg: /b/dir/.ignore: line 1: {bad}"
    explicit = "rg: /a/absent: No such file or directory (os error 2)\n"
    early = "/a/early:hit\n"
    keep = "/b/dir/keep.txt:hit\n"
    cases = [
        ("--ignore-file /a/absent hit", "", 0, early + keep, explicit + note),
        (
            "--no-ignore-messages --ignore-file /a/absent hit",
            "",
            0,
            early + keep,
            "",
        ),
        ("--no-messages hit", "", 0, early + keep, ""),
        ("miss", "", 1, "", note),
        ("hit", " /b/dir", 0, early + keep * 2, note * 2),
    ]
    try:
        setup = await ws.shell(
            "mkdir /b/dir && echo hit > /a/early && echo hit > /b/dir/keep.txt "
            "&& echo hit > /b/dir/drop.txt && printf '[\\ndrop.txt\\n' > /b/dir/.ignore"
        )
        assert setup.exit_code == 0
        for split in (False, True):
            if split:
                ws.mount("/b").register(
                    Command(
                        "rg",
                        spec=builtin.spec,
                        vfs=None,
                        filetype=".txt",
                        fn=match_text,
                    )
                )
            for args, extra, code, stdout, stderr in cases:
                result = await ws.shell(f"rg {args} /a/early /b/dir{extra}")
                assert (
                    result.exit_code,
                    result.stdout or b"",
                    result.stderr or b"",
                ) == (code, stdout.encode(), stderr.encode())
                if split:
                    assert calls == ["/b/dir/keep.txt"] * (2 if extra else 1)
                    calls.clear()
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("name, recursive", [("grep", "-r"), ("rg", "")])
async def test_composed_search_checks_filetypes_in_a_native_directory(
    name, recursive
):
    ws = Workspace(
        {"/a": RAMVFS(), "/b": RAMVFS()},
        mode=MountMode.WRITE,
        command_limits={name: Limit(walk_limit=1)},
    )
    builtin = generic(name)
    native = []
    private = []

    async def canonical(client, paths, texts, ctx):
        native.extend(path.virtual for path in paths)
        return await builtin.fn(client, paths, texts, ctx)

    async def incompatible(_client, paths, _texts, _ctx):
        private.extend(path.virtual for path in paths)
        return b"private\n", IOResult()

    command = f"{name} {recursive}"
    targets = "/a/early /b/dir /a/later"
    try:
        ws.mount("/b").register(
            Command(
                name, spec=builtin.spec, vfs=None, filetype=None, fn=canonical
            )
        )
        setup = await ws.shell(
            "mkdir /b/dir; echo match > /a/early; "
            "echo match > /b/dir/blocked.txt; echo match > /a/later"
        )
        assert setup.exit_code == 0
        control = await ws.shell(f"{command} match {targets}")
        assert control.exit_code == 0
        assert native == ["/b/dir"]
        native.clear()
        ws.mount("/b").register(
            Command(
                name,
                spec=CommandSpec(arguments=(Argument("-i"),)),
                vfs=None,
                filetype=".txt",
                fn=incompatible,
            )
        )

        refused = await ws.shell(f"{command} match {targets}")
        assert (refused.exit_code, refused.stdout, refused.stderr) == (
            2,
            b"/a/early:match\n",
            f"{name}: incompatible command grammar for /b/dir/blocked.txt\n".encode(),
        )
        quiet = await ws.shell(f"{command} -q match {targets}")
        assert (quiet.exit_code, quiet.stdout or b"", quiet.stderr or b"") == (
            0,
            b"",
            b"",
        )
        assert not native and not private

        if name == "rg":
            assert (
                await ws.shell("echo '*.txt' > /b/dir/.ignore")
            ).exit_code == 0
            excluded = await ws.shell(f"{command} match {targets}")
        else:
            excluded = await ws.shell(
                f"{command} --exclude='*.txt' match {targets}"
            )
        assert (
            excluded.exit_code,
            excluded.stdout,
            excluded.stderr or b"",
        ) == (
            0,
            b"/a/early:match\n/a/later:match\n",
            b"",
        )
        assert not native and not private

        setup = await ws.shell(
            "rm -f /b/dir/.ignore; echo match > /b/dir/a-first"
        )
        assert setup.exit_code == 0
        bounded = await ws.shell(f"{command} match {targets}")
        assert (bounded.exit_code, bounded.stdout, bounded.stderr) == (
            2,
            b"/a/early:match\n/b/dir/a-first:match\n/a/later:match\n",
            (
                f"{name}: /b/dir: stopped after 1 files (walk_limit); "
                "narrow the path\n"
            ).encode(),
        )
        assert native == ["/b/dir/a-first"] and not private
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_grep_admits_a_followed_link_by_its_original_path():
    ws = Workspace({"/a": RAMVFS(), "/b": RAMVFS()}, mode=MountMode.WRITE)
    try:
        setup = await ws.shell(
            "mkdir /a/dir; echo match > /b/source; "
            "ln -s /b/source /a/dir/allowed; ln -s /b/source /a/dir/blocked"
        )
        assert setup.exit_code == 0
        session = await ws.session(
            "restricted",
            permissions={
                "commands": {
                    "*": {"decision": "deny", "paths": ["/a/dir/blocked"]}
                }
            },
        )
        refused = await session.shell("grep -R match /a/dir")
        assert (refused.exit_code, refused.stdout, refused.stderr) == (
            2,
            b"/a/dir/allowed:match\n",
            b"grep: /a/dir/blocked: Permission denied\n",
        )
        excluded = await session.shell(
            "grep -R --exclude=blocked match /a/dir"
        )
        assert (
            excluded.exit_code,
            excluded.stdout,
            excluded.stderr or b"",
        ) == (
            0,
            b"/a/dir/allowed:match\n",
            b"",
        )
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("split_scope", [False, True])
async def test_grep_applies_path_rules_inside_a_followed_directory(
    split_scope,
):
    ws = Workspace({"/a": RAMVFS(), "/b": RAMVFS()}, mode=MountMode.WRITE)
    builtin = generic("grep")
    called = []

    async def canonical(client, paths, texts, ctx):
        called.extend((path.virtual, path.vfs_path) for path in paths)
        return await builtin.fn(client, paths, texts, ctx)

    try:
        if split_scope:
            ws.mount("/b").register(
                Command(
                    "grep",
                    spec=builtin.spec,
                    vfs=None,
                    filetype=".txt",
                    fn=canonical,
                )
            )
        setup = await ws.shell(
            "mkdir /a/dir /b/source; echo match > /b/source/allowed.txt; "
            "echo match > /b/source/blocked.txt; ln -s /b/source /a/dir/alias"
        )
        assert setup.exit_code == 0
        session = await ws.session(
            "restricted",
            permissions={
                "commands": {
                    "*": {
                        "decision": "deny",
                        "paths": ["/a/dir/alias/blocked.txt"],
                    }
                }
            },
        )
        result = await session.shell("grep -R match /a/dir")
        assert (result.exit_code, result.stdout, result.stderr) == (
            2,
            b"/a/dir/alias/allowed.txt:match\n",
            b"grep: /a/dir/alias/blocked.txt: Permission denied\n",
        )
        assert called == (
            [("/a/dir/alias/allowed.txt", "source/allowed.txt")]
            if split_scope
            else []
        )
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("options", "failure", "status", "message"),
    [
        (
            "--no-messages --messages",
            "operand",
            2,
            b"rg: /a/file: Not a directory\n",
        ),
        ("--messages --no-messages", "operand", 2, None),
        ("--no-messages", "backend", 2, b"rg: search backend unavailable\n"),
    ],
)
async def test_rg_message_flags_for_native_errors(
    monkeypatch, options, failure, status, message
):
    ws = Workspace({"/a": RAMVFS(), "/b": RAMVFS()}, mode=MountMode.WRITE)

    async def unavailable(*_args, **_kwargs):
        if failure == "operand":
            raise enotdir(PathSpec.from_str_path("/a/file"))
        raise RuntimeError("search backend unavailable")

    try:
        setup = await ws.shell("echo match > /a/file; echo match > /b/file")
        assert setup.exit_code == 0
        monkeypatch.setattr(ws.mount("/a"), "run_command", unavailable)
        result = await ws.shell(f"rg {options} match /a/file /b/file")
        assert (result.exit_code, result.stdout, result.stderr) == (
            status,
            b"/b/file:match\n",
            message,
        )
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("name", "follow"), [("grep", "-R"), ("rg", "-L --sort path")]
)
async def test_search_charges_each_followed_mount_under_its_operand(
    name, follow
):
    ws = Workspace(
        {"/a": RAMVFS(), "/b": RAMVFS(), "/c": RAMVFS()},
        mode=MountMode.WRITE,
        command_limits={name: Limit(walk_limit=1)},
    )
    builtin = generic(name)
    try:
        if name == "grep":
            for mount in ("/b", "/c"):
                ws.mount(mount).register(
                    Command(
                        name,
                        spec=builtin.spec,
                        vfs=None,
                        filetype=".txt",
                        fn=builtin.fn,
                    )
                )
        setup = await ws.shell(
            "mkdir /a/dir /b/source /c/source; "
            "echo match > /a/dir/00-first.txt; echo match > /a/dir/01-over.txt; "
            "echo match > /b/source/first.txt; echo match > /b/source/over.txt; "
            "echo match > /c/source/first.txt; "
            "ln -s /b/source /a/dir/b; ln -s /c/source /a/dir/c"
        )
        assert setup.exit_code == 0
        result = await ws.shell(
            f"{name} {follow} match /a/dir /a/dir/01-over.txt"
        )
        assert (result.exit_code, result.stdout, result.stderr) == (
            2,
            b"/a/dir/00-first.txt:match\n/a/dir/b/first.txt:match\n"
            b"/a/dir/c/first.txt:match\n/a/dir/01-over.txt:match\n",
            (
                f"{name}: /a/dir: stopped after 1 files (walk_limit); "
                "narrow the path\n"
            ).encode(),
        )
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("name", "follow"), [("grep", "-R"), ("rg", "-L --sort path")]
)
async def test_search_prunes_exhausted_branches_but_reaches_another_mount(
    monkeypatch, name, follow
):
    listed = []
    scans = []
    read_links = NamespaceReader.link_stats_below

    def count_links(reader: NamespaceReader, directory: str):
        scans.append(directory)
        return read_links(reader, directory)

    class Listings(Policy):
        async def pre_vfs(self, ctx: VfsContext) -> None:
            if ctx.call.name == "readdir":
                listed.append(ctx.path.virtual)

    ws = Workspace(
        {
            "/a": Mount(RAMVFS(), command_limits={name: Limit(walk_limit=1)}),
            "/b": RAMVFS(),
        },
        mode=MountMode.WRITE,
        policies=[Listings()],
    )
    builtin = generic(name)
    native = []

    async def canonical(client, paths, texts, ctx):
        native.extend(path.raw_path for path in paths)
        return await builtin.fn(client, paths, texts, ctx)

    try:
        if name == "grep":
            ws.mount("/b").register(
                Command(
                    name,
                    spec=builtin.spec,
                    vfs=None,
                    filetype=None,
                    fn=canonical,
                )
            )
        setup = await ws.shell(
            "mkdir -p /a/dir/{10-sub,20-pruned,30-exit} /a/unused /b/source; "
            "echo match > /a/dir/00-first.txt; echo match > /a/dir/10-sub/first.txt; "
            "echo match > /a/dir/20-pruned/leaf.txt; echo match > /b/source/first.txt; "
            "ln -s /b/source /a/unused/target; "
            "ln -s /a/unused/target /a/dir/30-exit/alias; "
            "for i in {0..31}; do touch /a/dir/21-file-$i; "
            "ln -s /a/dir/00-first.txt /a/unused/link-$i; done"
        )
        assert setup.exit_code == 0
        listed.clear()
        monkeypatch.setattr(NamespaceReader, "link_stats_below", count_links)
        result = await ws.shell(
            f"{name} {follow} match /a/dir /a/dir/10-sub/first.txt"
        )
        assert (result.exit_code, result.stdout, result.stderr) == (
            2,
            b"/a/dir/00-first.txt:match\n/a/dir/30-exit/alias/first.txt:match\n"
            b"/a/dir/10-sub/first.txt:match\n",
            (
                f"{name}: /a/dir: stopped after 1 files (walk_limit); "
                "narrow the path\n"
            ).encode(),
        )
        assert "/a/dir/10-sub" in listed
        assert "/a/dir/20-pruned" not in listed
        assert 0 < len(scans) <= 6, scans
        assert set(scans) <= {"/a/dir", "/"}
        if name == "grep":
            assert native == ["/a/dir/30-exit/alias"]
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("name", "options"), [("grep", "-r"), ("rg", "--sort path")]
)
@pytest.mark.parametrize("configured", ["handler", "workspace", "mount"])
async def test_walked_search_uses_the_selected_handlers_effective_limit(
    name, options, configured
):
    limits = {name: Limit(walk_limit=2)} if configured != "handler" else {}
    ws = Workspace(
        {
            "/a": RAMVFS(),
            "/b": Mount(
                RAMVFS(),
                command_limits={name: Limit(walk_limit=-1)}
                if configured == "mount"
                else {},
            ),
        },
        mode=MountMode.WRITE,
        command_limits=limits,
    )
    builtin = generic(name)
    native = []

    async def canonical(client, paths, texts, ctx):
        native.extend(p.raw_path for p in paths)
        return await builtin.fn(client, paths, texts, ctx)

    try:
        ws.mount("/b").register(
            Command(
                name,
                spec=builtin.spec,
                vfs=None,
                filetype=None,
                limit=Limit(walk_limit=1),
                fn=canonical,
            )
        )
        ws.mount("/b").register(
            Command(
                name, spec=builtin.spec, vfs=None, filetype=".js", fn=canonical
            )
        )
        setup = await ws.shell(
            "mkdir /b/dir; echo match > /a/early; "
            "echo match > /b/dir/00.txt; echo match > /b/dir/01.txt; "
            "echo match > /b/dir/02.js"
        )
        assert setup.exit_code == 0
        result = await ws.shell(
            f"{name} {options} match /a/early /b/dir /b/dir/01.txt"
        )
        by_policy = {
            "handler": (2, ["00.txt", "02.js", "01.txt"], 1),
            "workspace": (2, ["00.txt", "01.txt", "01.txt"], 2),
            "mount": (0, ["00.txt", "01.txt", "02.js", "01.txt"], None),
        }
        status, chosen, limit = by_policy[configured]
        expected = [f"/b/dir/{file}" for file in chosen]
        assert result.exit_code == status
        assert native == expected
        assert (
            result.stdout
            == "".join(
                f"{p}:match\n" for p in ["/a/early", *expected]
            ).encode()
        )
        assert result.stderr == (
            (
                f"{name}: /b/dir: stopped after {limit} files (walk_limit); "
                "narrow the path\n"
            ).encode()
            if limit is not None
            else None
        )
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("native_first", [False, True])
async def test_handler_limit_counts_grep_native_directories_and_split_files(
    native_first,
):
    ws = Workspace({"/a": RAMVFS(), "/b": RAMVFS()}, mode=MountMode.WRITE)
    builtin = generic("grep")
    folder, single = (
        ("00-dir", "10-file") if native_first else ("10-dir", "00-file")
    )
    first = f"{folder}/match.txt" if native_first else single
    try:
        ws.mount("/a").register(
            Command(
                "grep",
                spec=builtin.spec,
                vfs=None,
                filetype=None,
                limit=Limit(walk_limit=1),
                fn=builtin.fn,
            )
        )
        setup = await ws.shell(
            f"mkdir -p /a/dir/{folder}; echo match > /a/dir/{folder}/match.txt; "
            f"echo match > /a/dir/{single}; echo match > /b/file; "
            "ln -s /b/file /a/dir/20-link"
        )
        assert setup.exit_code == 0
        result = await ws.shell("grep -R match /a/dir")
        assert (result.exit_code, result.stdout, result.stderr) == (
            2,
            f"/a/dir/{first}:match\n/a/dir/20-link:match\n".encode(),
            b"grep: /a/dir: stopped after 1 files (walk_limit); narrow the path\n",
        )
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_native_grep_with_only_a_backend_limit_stops_before_later_branches():
    listed = []

    class Listings(Policy):
        async def pre_vfs(self, ctx: VfsContext) -> None:
            if ctx.call.name == "readdir":
                listed.append(ctx.path.virtual)

    ram = RAMVFS()
    ram.walk_limit = 1
    ws = Workspace({"/a": ram}, mode=MountMode.WRITE, policies=[Listings()])
    try:
        setup = await ws.shell(
            "mkdir -p /a/dir/sub; echo match > /a/dir/00.txt; "
            "echo match > /a/dir/01.txt; echo match > /a/dir/sub/later.txt"
        )
        assert setup.exit_code == 0
        listed.clear()
        result = await ws.shell("grep -r match /a/dir")
        assert (result.exit_code, result.stdout, result.stderr) == (
            2,
            b"/a/dir/00.txt:match\n",
            b"grep: /a/dir: stopped after 1 files (walk_limit); narrow the path\n",
        )
        assert "/a/dir/sub" not in listed
    finally:
        await ws.close()


class InFlightStatRAM(RAMVFS):
    def __init__(self, counts: list[int]) -> None:
        super().__init__()
        self.counts = counts

    async def stat(self, path: PathSpec) -> FileStat:
        self.counts[0] += 1
        self.counts[1] = max(self.counts[1], self.counts[0])
        try:
            # Scheduler turns, no time: until the other operand's stat is
            # under way too, or long past when it would be.
            for _ in range(100):
                if self.counts[0] >= 2:
                    break
                await asyncio.sleep(0)
            return await super().stat(path)
        finally:
            self.counts[0] -= 1


@pytest.mark.asyncio
async def test_a_search_across_mounts_stats_its_operands_together():
    # One running stat and the most at once: the two mounts' missing
    # folders are checked together, then reported in operand order.
    counts = [0, 0]
    ws = Workspace(
        {"/a": InFlightStatRAM(counts), "/b": InFlightStatRAM(counts)},
        mode=MountMode.WRITE,
    )
    try:
        result = await ws.shell("grep -r needle /a/nope /b/nope")
        assert (result.exit_code, result.stdout, result.stderr) == (
            2,
            b"",
            b"grep: /a/nope: No such file or directory\n"
            b"grep: /b/nope: No such file or directory\n",
        )
        assert counts[1] == 2
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("linked", [False, True])
async def test_rg_above_a_mount_reads_it_together_beside_a_link(linked):
    # rg passes over a link, so one under the operand changes nothing.
    store = BatchedRAM()
    ws = Workspace({"/w": RAMVFS(), "/w/db": store}, mode=MountMode.WRITE)
    try:
        await ws.shell("mkdir /w/docs")
        if linked:
            await ws.shell("ln -s /w/db /w/docs/link")
        result = await ws.shell("rg -l [abc] /w")
        assert (result.exit_code, result.stdout) == (
            0,
            b"/w/db/a\n/w/db/b\n/w/db/secret/c\n",
        )
        assert store.batches and not store.reads
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_operands_that_share_a_path_keep_their_own_stats():
    # /a/f/../f names /a/f too, but walks through a file: only it fails.
    ws = Workspace({"/a": RAMVFS(), "/b": RAMVFS()}, mode=MountMode.WRITE)
    try:
        await ws.shell("echo needle > /a/f; echo needle > /b/g")
        result = await ws.shell("grep -r needle /a/f /a/f/../f /b/g")
        assert (result.exit_code, result.stdout, result.stderr) == (
            2,
            b"/a/f:needle\n/b/g:needle\n",
            b"grep: /a/f/../f: Not a directory\n",
        )
    finally:
        await ws.close()


class StatRecordingRAM(RAMVFS):
    def __init__(self) -> None:
        super().__init__()
        self.asked: list[str] = []

    async def stat(self, path: PathSpec) -> FileStat:
        self.asked.append(path.virtual)
        return await super().stat(path)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("line", "asked"),
    [
        ("grep -rq needle /a/f /b/d", []),
        ("rg -q needle /a/d /b/d", []),
        ("rg -q --no-mmap needle /a/f /b/d", []),
        ("rg -q needle /a/f - /b/g < /a/f", []),
        ("rg -q needle /a/f /b/g /b/d /b/h", ["/b/g", "/b/d"]),
        ("rg -q needle /a/f /a/nope /b/h", []),
    ],
)
async def test_a_quiet_search_across_mounts_asks_no_later_operand_ahead(
    line, asked
):
    # -q stops at its first match, so the operand after it is never needed,
    # but that rg maps its files only where every path it names is one.
    later = StatRecordingRAM()
    ws = Workspace({"/a": RAMVFS(), "/b": later}, mode=MountMode.WRITE)
    try:
        await ws.shell(
            "mkdir /a/d /b/d; "
            "echo needle | tee /a/f /a/d/f /b/d/g /b/g /b/h > /dev/null"
        )
        later.asked.clear()
        result = await ws.shell(line)
        assert result.exit_code == 0
        assert later.asked == asked
    finally:
        await ws.close()


class ReadFlagRAM(RAMVFS):
    def __init__(self, seen: list[bool]) -> None:
        super().__init__()
        self.seen = seen

    def read(
        self, path: PathSpec, offset: int = 0, size: int | None = None
    ) -> Awaitable[ByteSource] | AsyncIterator[bytes]:
        self.seen[0] = True
        return super().read(path, offset, size)


class LateStatRAM(RAMVFS):
    def __init__(self, seen: list[bool], waited: list[bool]) -> None:
        super().__init__()
        self.seen = seen
        self.waited = waited

    async def stat(self, path: PathSpec) -> FileStat:
        if path.virtual == "/b/d":
            # Scheduler turns, no time: until the earlier operand is read,
            # or long past when it would be.
            for _ in range(200):
                if self.seen[0]:
                    break
                await asyncio.sleep(0)
            self.waited.append(self.seen[0])
        return await super().stat(path)


@pytest.mark.asyncio
async def test_a_search_across_mounts_walks_an_operand_before_later_stats_land():
    # The later operand's stat is out while the earlier one is searched:
    # the earlier mount's results wait on no later mount.
    seen = [False]
    waited: list[bool] = []
    ws = Workspace(
        {"/a": ReadFlagRAM(seen), "/b": LateStatRAM(seen, waited)},
        mode=MountMode.WRITE,
    )
    try:
        await ws.shell("echo needle > /a/f; mkdir /b/d; echo needle > /b/d/g")
        seen[0] = False
        waited.clear()
        result = await ws.shell("grep -r needle /a/f /b/d")
        assert result.exit_code == 0
        assert await result.stdout_str() == "/a/f:needle\n/b/d/g:needle\n"
        assert waited == [True]
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("name", "flags"),
    [("grep", {"recursive": True}), ("rg", {"sort": "path"}), ("rg", {})],
)
async def test_a_reader_that_stops_waits_on_no_later_operand_stat(name, flags):
    # The later operand's stat, asked ahead, never answers; the reader
    # stops after the first operand's output and is not held up by it. A
    # missing path settles that rg maps none of them.
    paths = tuple(map(PathSpec.from_str_path, ("/m1/a", "/m1/no", "/m2/b")))
    stalled = asyncio.Event()

    async def dispatch(
        op: str, path: PathSpec, **_: Any
    ) -> tuple[FileStat, IOResult]:
        if op == "stat" and path.virtual == "/m2/b":
            await stalled.wait()
        if op == "stat" and path.virtual == "/m1/no":
            raise enoent(path)
        return await _file(op, path)

    async def run(cmd, operands, words, bag, **_):
        target = operands[0].virtual

        async def out():
            yield f"{target}:x\n".encode()

        return out(), IOResult()

    stream, _ = await run_search(
        SearchRequest(name=name, paths=paths, texts=("x",), flags=flags),
        SearchContext(
            dispatch=dispatch, run_native=run, files=None, cwd="/", utf8=False
        ),
    )
    try:
        async with aclosing(stream) as output, asyncio.timeout(5):
            assert await anext(output) == b"/m1/a:x\n"
    finally:
        stalled.set()


CUSTOM_RECORD = b"/custom/note.md:NEEDLE custom"
RAM_RECORD = b"/ram/note.md:NEEDLE ram\n"
RAM_NUMBERED = b"/ram/note.md:2:NEEDLE ram\n"
TWO_RUNS = "/custom/note.md /ram/note.md"


async def _records_workspace(
    chunks: list[bytes],
    calls: list[str] | None = None,
    fail: bool = False,
    limit: Limit | None = None,
) -> Workspace:
    """/custom with a grep and rg under the builtin grammars that print ``chunks``
    and no final newline, beside /ram, both holding a note.

    Args:
        chunks (list[bytes]): what each custom run prints.
        calls (list[str] | None): where each custom run's operand goes.
        fail (bool): fail the custom run's read after its output.
        limit (Limit | None): the grep limit of the workspace.
    """
    ws = Workspace(
        {"/custom": RAMVFS(), "/ram": RAMVFS()},
        mode=MountMode.WRITE,
        command_limits={"grep": limit} if limit is not None else None,
    )

    async def unterminated(_client, paths, _texts, _ctx):
        if calls is not None:
            calls.extend(path.virtual for path in paths)

        async def out() -> AsyncIterator[bytes]:
            for chunk in chunks:
                yield chunk
            if fail:
                raise enoent(paths[0])

        return out(), IOResult()

    for name in ("grep", "rg"):
        ws.mount("/custom").register(
            Command(
                name,
                spec=generic(name).spec,
                vfs=None,
                filetype=None,
                fn=unterminated,
            )
        )
    setup = await ws.shell(
        "printf 'Alpha\\nNEEDLE custom\\n' > /custom/note.md; "
        "printf 'Gamma\\nNEEDLE ram\\n' > /ram/note.md; touch /ram/empty; "
        "printf 'quiet\\n' > /ram/rules"
    )
    assert setup.exit_code == 0
    return ws


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "options, ram",
    [
        ("-i needle", RAM_RECORD),
        ("-y needle", RAM_RECORD),
        ("--ignore-case needle", RAM_RECORD),
        ("-i -i needle", RAM_RECORD),
        ("-i -- needle", RAM_RECORD),
        ("NEEDLE", RAM_RECORD),
        ("-n NEEDLE", RAM_NUMBERED),
        ("--line-number NEEDLE", RAM_NUMBERED),
        ("-in needle", RAM_NUMBERED),
        ("-ni needle", RAM_NUMBERED),
    ],
)
async def test_plain_grep_ends_an_unterminated_run_before_the_next_record(
    options, ram
):
    ws = await _records_workspace([CUSTOM_RECORD])
    try:
        result = await ws.shell(f"grep {options} {TWO_RUNS}")
        assert (result.exit_code, result.stdout, result.stderr) == (
            0,
            CUSTOM_RECORD + b"\n" + ram,
            None,
        )
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line",
    [
        f"grep -H -i needle {TWO_RUNS}",
        f"grep -h -i needle {TWO_RUNS}",
        f"grep -c -i needle {TWO_RUNS}",
        f"grep -l -i needle {TWO_RUNS}",
        f"grep -o -i needle {TWO_RUNS}",
        f"grep -Z -i needle {TWO_RUNS}",
        f"grep -z -i needle {TWO_RUNS}",
        f"grep -A0 -i needle {TWO_RUNS}",
        f"grep -s -i needle {TWO_RUNS}",
        f"grep -i -e needle {TWO_RUNS}",
        f"grep -r -i needle {TWO_RUNS}",
        f"grep --color -i needle {TWO_RUNS}",
        "printf 'needle\\n' | grep -i needle /custom/note.md - /ram/note.md",
        f"rg -i needle {TWO_RUNS}",
    ],
)
async def test_other_grep_forms_keep_the_runs_bytes(line):
    ws = await _records_workspace([CUSTOM_RECORD])
    try:
        result = await ws.shell(line)
        rest = result.stdout.removeprefix(CUSTOM_RECORD)
        assert rest != result.stdout and rest and not rest.startswith(b"\n")
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("rules", ["/ram/empty", "/ram/rules"])
async def test_an_exclusion_file_keeps_the_runs_bytes_even_when_empty(rules):
    ws = await _records_workspace([CUSTOM_RECORD])
    try:
        result = await ws.shell(
            f"grep -i --exclude-from={rules} needle {TWO_RUNS}"
        )
        assert (result.exit_code, result.stdout, result.stderr) == (
            0,
            CUSTOM_RECORD + RAM_RECORD,
            None,
        )
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "chunks, operands, fail, expected",
    [
        (
            [CUSTOM_RECORD],
            "/custom/note.md /ram/note.md /custom/note.md",
            False,
            (0, CUSTOM_RECORD + b"\n" + RAM_RECORD + CUSTOM_RECORD, None),
        ),
        (
            [b"/custom/note.md:NEE", b"", b"DLE custom"],
            TWO_RUNS,
            False,
            (0, CUSTOM_RECORD + b"\n" + RAM_RECORD, None),
        ),
        (
            [CUSTOM_RECORD],
            "/custom/note.md /ram/empty /custom/note.md",
            False,
            (0, CUSTOM_RECORD + b"\n" + CUSTOM_RECORD, None),
        ),
        (
            [CUSTOM_RECORD],
            "/custom/note.md /ram/missing /custom/note.md",
            False,
            (
                2,
                CUSTOM_RECORD + b"\n" + CUSTOM_RECORD,
                b"grep: /ram/missing: No such file or directory\n",
            ),
        ),
        (
            [CUSTOM_RECORD],
            "/ram/note.md /custom/note.md",
            False,
            (0, RAM_RECORD + CUSTOM_RECORD, None),
        ),
        (
            [CUSTOM_RECORD + b"\r\n"],
            TWO_RUNS,
            False,
            (0, CUSTOM_RECORD + b"\r\n" + RAM_RECORD, None),
        ),
        (
            [b"/custom/note.md:\xff\xfe"],
            TWO_RUNS,
            False,
            (0, b"/custom/note.md:\xff\xfe\n" + RAM_RECORD, None),
        ),
        (
            [],
            TWO_RUNS,
            True,
            (
                2,
                RAM_RECORD,
                b"grep: /custom/note.md: No such file or directory\n",
            ),
        ),
        (
            [CUSTOM_RECORD],
            TWO_RUNS,
            True,
            (
                2,
                CUSTOM_RECORD + b"\n" + RAM_RECORD,
                b"grep: /custom/note.md: No such file or directory\n",
            ),
        ),
    ],
)
async def test_plain_grep_separates_only_records_a_later_run_follows(
    chunks, operands, fail, expected
):
    calls: list[str] = []
    ws = await _records_workspace(chunks, calls, fail)
    try:
        result = await ws.shell(f"grep -i needle {operands}")
        assert (result.exit_code, result.stdout, result.stderr) == expected
        assert calls == [
            path for path in operands.split() if path.startswith("/custom")
        ]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_separated_record_reaches_pipes_and_redirects():
    ws = await _records_workspace([CUSTOM_RECORD])
    try:
        counted = await ws.shell(f"grep -i needle {TWO_RUNS} | wc -l")
        assert counted.stdout == b"2\n"
        written = await ws.shell(
            f"grep -i needle {TWO_RUNS} > /ram/out; cat /ram/out"
        )
        assert written.stdout == CUSTOM_RECORD + b"\n" + RAM_RECORD
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("cap", [29, 30, 31])
async def test_the_output_cap_counts_the_separating_newline(cap):
    ws = await _records_workspace([CUSTOM_RECORD], limit=Limit(max_bytes=cap))
    try:
        result = await ws.shell(f"grep -i needle {TWO_RUNS}")
        assert result.stdout == (CUSTOM_RECORD + b"\n" + RAM_RECORD)[:cap]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_reader_that_stops_after_the_separator_closes_the_next_run():
    paths = (PathSpec.from_str_path("/m1/a"), PathSpec.from_str_path("/m2/b"))
    closed = []

    async def run(cmd, operands, words, bag, **_):
        target = operands[0].virtual

        async def out():
            try:
                yield f"{target}:x".encode()
            finally:
                closed.append(target)

        return out(), IOResult()

    stream, io = await run_search(
        SearchRequest(
            name="grep", paths=paths, texts=("x",), flags={"line_number": True}
        ),
        SearchContext(
            dispatch=_file, run_native=run, files=None, cwd="/", utf8=False
        ),
    )
    async with aclosing(stream) as output:
        assert await anext(output) == b"/m1/a:x"
        assert await anext(output) == b"\n"
    assert closed == ["/m1/a", "/m2/b"]
    assert io.exit_code == 0


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "runs, expected",
    [
        # What a run printed, its status, and the groups grep says it had.
        ([(b"a\n", 0, True, True), (b"b\n", 0, True, True)], b"a\n--\nb\n"),
        ([(b"", 1, False, False), (b"b\n", 0, True, True)], b"b\n"),
        # A line that was left out.
        ([(b"", 0, True, True), (b"b\n", 0, True, True)], b"--\nb\n"),
        (
            [(b"a\n", 0, True, True), (b"", 1), (b"", 0, True, True)],
            b"a\n--\n",
        ),
        # The same beside a file that could not be read.
        ([(b"", 2, True, True), (b"b\n", 0, True, True)], b"--\nb\n"),
        ([(b"", 2, False, False), (b"b\n", 0, True, True)], b"b\n"),
        # A match in a binary file.
        ([(b"a\n", 0, True, True), (b"", 0, True, False)], b"a\n"),
        (
            [(b"a\n", 0, True, True), (b"--\nb\n", 0, True, False)],
            b"a\n--\nb\n",
        ),
        ([(b"", 0, True, False), (b"b\n", 0, True, True)], b"--\nb\n"),
        # A command of the user's, which does not say.
        ([(b"a\n", 0), (b"", 0), (b"b\n", 0)], b"a\n--\nb\n"),
        ([(b"", 0), (b"b\n", 0)], b"b\n"),
    ],
)
async def test_runs_are_separated_as_the_groups_of_one_grep(runs, expected):
    paths = tuple(
        PathSpec.from_str_path(f"/m{number}/f") for number in range(len(runs))
    )
    left = iter(runs)

    async def run(cmd, operands, words, bag, **_):
        data, code, *groups = next(left)
        if not groups:
            return data, IOResult(exit_code=code)
        result = GrepResult(exit_code=code)
        result.grouped, result.opened = groups
        return data, result

    stream, io = await run_search(
        SearchRequest(
            name="grep",
            paths=paths,
            texts=("x",),
            flags={"after_context": "1"},
        ),
        SearchContext(
            dispatch=_file, run_native=run, files=None, cwd="/", utf8=True
        ),
    )
    assert await materialize(stream) == expected
    assert io.exit_code == (2 if any(run[1] == 2 for run in runs) else 0)


# The output of grep 3.11 over one disk tree that holds both mounts' files.
@pytest.mark.asyncio
async def test_a_line_left_out_beside_an_unreadable_file_is_a_group():
    ws = Workspace({"/a": RAMVFS(), "/b": RAMVFS()}, mode=MountMode.WRITE)
    try:
        setup = await ws.shell(
            "printf 'x\\xff\\nb\\n' > /a/bad; echo x > /a/blocked; "
            "printf 'x\\nc\\n' > /b/good"
        )
        assert setup.exit_code == 0
        session = await ws.session(
            "restricted",
            permissions={
                "commands": {
                    "*": {"decision": "deny", "paths": ["/a/blocked"]}
                }
            },
        )
        line = "LC_ALL=C.UTF-8 grep -r -A1 {} /a /b"
        found = await session.shell(line.format("x"))
        assert (found.exit_code, found.stdout, found.stderr) == (
            2,
            b"--\n/b/good:x\n/b/good-c\n",
            b"grep: /a/bad: binary file matches\n"
            b"grep: /a/blocked: Permission denied\n",
        )
        # Nothing on the first mount was selected here.
        found = await session.shell(line.format("c"))
        assert (found.exit_code, found.stdout, found.stderr) == (
            2,
            b"/b/good:c\n",
            b"grep: /a/blocked: Permission denied\n",
        )
    finally:
        await ws.close()


# Outputs from ripgrep 14.1.1 (debian:stable-slim) over one disk tree holding
# both mounts' files, stdout and stderr lines sorted.
NESTED_IGNORES = json.loads(
    (
        Path(__file__).resolve().parents[6]
        / "integ/fixtures/commands/rg_nested_ignore.json"
    ).read_text()
)


def _nested_ram(files: dict[str, str]) -> dict[str, RAMVFS]:
    """RAM mounts at /db and /db/team/old holding one tree's files.

    Args:
        files (dict[str, str]): file text by virtual path.
    """
    mounts = {"/db": RAMVFS(), "/db/team/old": RAMVFS()}
    for path, body in files.items():
        root = "/db/team/old" if path.startswith("/db/team/old/") else "/db"
        parts = path[len(root) :].split("/")
        store = mounts[root]._store
        for end in range(2, len(parts)):
            store.dirs.add("/".join(parts[:end]))
        store.files["/".join(parts)] = body.encode()
    return mounts


class _Calls(Policy):
    """Every mount call a line makes, as ``<call> <path>``.

    Args:
        denied (str | None): the call to refuse.
    """

    def __init__(self, denied: str | None) -> None:
        self.denied = denied
        self.seen: list[str] = []

    async def pre_vfs(self, ctx: VfsContext) -> None:
        call = f"{ctx.call.name} {ctx.path.virtual}"
        self.seen.append(call)
        if call == self.denied:
            raise PermissionError(ctx.path.virtual)


async def _nested_rg(
    files: dict[str, str],
    line: str,
    *,
    denied: str | None = None,
    walk_limit: int | None = None,
) -> tuple[tuple[int, str, str], list[str], list[str]]:
    """One line over the nested mounts: its exit, stdout and stderr, the
    paths rg ran on by itself, and the mount calls.

    Args:
        files (dict[str, str]): file text by virtual path.
        line (str): the line.
        denied (str | None): a mount call to refuse, as ``<call> <path>``.
        walk_limit (int | None): rg's walk limit.
    """
    calls = _Calls(denied)
    ws = Workspace(
        _nested_ram(files),
        mode=MountMode.WRITE,
        policies=[calls],
        command_limits={}
        if walk_limit is None
        else {"rg": Limit(walk_limit=walk_limit)},
    )
    builtin = generic("rg")
    runs: list[str] = []

    async def native(client, paths, texts, ctx):
        runs.extend(path.virtual for path in paths)
        return await builtin.fn(client, paths, texts, ctx)

    try:
        for root in ("/db", "/db/team/old"):
            ws.mount(root).register(
                Command(
                    "rg", spec=builtin.spec, vfs=None, filetype=None, fn=native
                )
            )
        result = await ws.shell(line)
        said = (
            result.exit_code,
            await result.stdout_str(),
            await result.stderr_str(),
        )
        return said, runs, calls.seen
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "scenario", NESTED_IGNORES, ids=lambda scenario: scenario["name"]
)
async def test_rg_over_a_nested_mount_answers_as_one_tree(scenario):
    for line, code, stdout, stderr in scenario["cases"]:
        got, _, _ = await _nested_rg(
            scenario["files"], f"cd {scenario['cwd']} && {line}"
        )
        assert (
            got[0],
            sorted(got[1].splitlines()),
            sorted(got[2].splitlines()),
        ) == (code, stdout, stderr), line


NESTED_TREE = {
    "/db/other/deep/d.txt": "invoice D\n",
    "/db/other/e.txt": "invoice E\n",
    "/db/skip/s.txt": "invoice S\n",
    "/db/team/a.txt": "invoice A\n",
    "/db/team/b.txt": "invoice B\n",
    "/db/team/old/z.txt": "invoice Z\n",
}


@pytest.mark.asyncio
async def test_split_rg_hands_kept_subtrees_over_whole_and_skips_ignored_ones():
    files = {**NESTED_TREE, "/db/.ignore": "skip/\na.txt\n"}
    got, runs, calls = await _nested_rg(files, "rg -l invoice /db")
    assert got == (
        0,
        "/db/other/deep/d.txt\n/db/other/e.txt\n/db/team/b.txt\n"
        "/db/team/old/z.txt\n",
        "",
    )
    assert runs == ["/db/other", "/db/team/b.txt", "/db/team/old"]
    assert not [call for call in calls if "/db/skip/" in call]
    assert "readdir /db/skip" not in calls
    assert "read /db/team/a.txt" not in calls


@pytest.mark.asyncio
async def test_split_rg_charges_no_ignored_file_to_the_walk_limit():
    files = {
        **{f"/db/team/{n}.txt": "invoice\n" for n in range(6)},
        "/db/team/old/z.txt": "nothing\n",
        "/db/.ignore": "[0-3].txt\n",
    }
    got, _, _ = await _nested_rg(files, "rg -l invoice /db", walk_limit=2)
    assert got == (0, "/db/team/4.txt\n/db/team/5.txt\n", "")


@pytest.mark.asyncio
async def test_split_rg_stops_at_the_walk_limit_and_still_reaches_the_child():
    files = {
        **{f"/db/team/{n}.txt": "invoice\n" for n in range(4)},
        "/db/team/old/z.txt": "invoice\n",
    }
    got, runs, calls = await _nested_rg(
        files, "rg -l invoice /db/team", walk_limit=1
    )
    assert got == (
        2,
        "/db/team/0.txt\n/db/team/old/z.txt\n",
        "rg: /db/team: stopped after 1 files (walk_limit); narrow the path\n",
    )
    assert runs == ["/db/team/0.txt", "/db/team/old"]
    assert "stat /db/team/2.txt" not in calls


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("denied", "line", "expected"),
    [
        # ripgrep 14.1.1's wording: its parallel walker names a path once,
        # and starts the implicit cwd's paths `./`.
        (
            "readdir /db/team",
            "rg invoice /db/team",
            (2, "", "rg: /db/team: Permission denied (os error 13)\n"),
        ),
        (
            "stat /db/team/a.txt",
            "cd /db/team && rg -l invoice",
            (
                2,
                "b.txt\nold/z.txt\n",
                "rg: ./a.txt: Permission denied (os error 13)\n",
            ),
        ),
    ],
)
async def test_split_rg_words_a_path_it_cannot_read(denied, line, expected):
    got, _, _ = await _nested_rg(NESTED_TREE, line, denied=denied)
    assert got == expected


@pytest.mark.asyncio
async def test_split_rg_reports_no_ignored_path_it_cannot_read():
    files = {**NESTED_TREE, "/db/.ignore": "other/\na.txt\nskip/\n"}
    for denied in ("readdir /db/other", "read /db/team/a.txt"):
        got, _, _ = await _nested_rg(files, "rg -l invoice /db", denied=denied)
        assert got == (0, "/db/team/b.txt\n/db/team/old/z.txt\n", "")


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("line", "listings"),
    [
        # The composing walk lists the operand; the directories above it are
        # listed for their ignore files, by it and by the one run it starts
        # on another mount.
        ("rg -l invoice /db", {"/db": 2, "/db/team": 2}),
        ("rg -l invoice /db/team", {"/db": 2, "/db/team": 2}),
        ("rg --no-ignore -l invoice /db/team", {"/db": 0, "/db/team": 1}),
    ],
)
async def test_split_rg_lists_the_directories_above_its_operand_once_a_run(
    line, listings
):
    files = {"/db/team/old/z.txt": "invoice\n"}
    got, runs, calls = await _nested_rg(files, line)
    assert got == (0, "/db/team/old/z.txt\n", "")
    assert runs == ["/db/team/old"]
    assert {
        path: calls.count(f"readdir {path}") for path in listings
    } == listings


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "error", [RuntimeError("backend down"), StreamRefusal("backend down", b"")]
)
async def test_a_nested_mounts_failed_rg_run_outranks_a_match_beside_it(error):
    ws = Workspace(_nested_ram(NESTED_TREE), mode=MountMode.WRITE)

    async def broken(client, paths, texts, ctx):
        raise error

    try:
        ws.mount("/db/team/old").register(
            Command(
                "rg",
                spec=generic("rg").spec,
                vfs=None,
                filetype=None,
                fn=broken,
            )
        )
        result = await ws.shell("rg -l 'invoice B' /db")
        assert (result.exit_code, result.stdout) == (2, b"/db/team/b.txt\n")
        assert "backend down" in await result.stderr_str()
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_split_rg_walks_once_where_a_run_searched_a_file():
    lists = "readdir /db/other"
    for line, listed in (
        ("cd /db && rg -l invoice", 1),
        ("rg -l nothere /db", 1),
        ("cd /db && rg -l nothere", 1),
    ):
        files = {
            path: body
            for path, body in NESTED_TREE.items()
            if not path.startswith(("/db/team/a", "/db/team/b"))
        }
        _, _, calls = await _nested_rg(files, line)
        assert (line, calls.count(lists)) == (line, listed)


@pytest.mark.asyncio
@pytest.mark.parametrize(("code", "status"), [(2, 2), (1, 0)])
async def test_a_user_rgs_status_alone_says_whether_it_failed(code, status):
    ws = Workspace(_nested_ram(NESTED_TREE), mode=MountMode.WRITE)

    async def reports(client, paths, texts, ctx):
        return b"", IOResult(exit_code=code, stderr=b"rg: backend down\n")

    try:
        ws.mount("/db/team/old").register(
            Command(
                "rg",
                spec=generic("rg").spec,
                vfs=None,
                filetype=None,
                fn=reports,
            )
        )
        result = await ws.shell("rg -l 'invoice B' /db")
        assert (result.exit_code, result.stdout, result.stderr) == (
            status,
            b"/db/team/b.txt\n",
            b"rg: backend down\n",
        )
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_refused_nested_rg_outranks_a_match_beside_it():
    ws = Workspace(_nested_ram(NESTED_TREE), mode=MountMode.WRITE)
    builtin = generic("rg")
    try:
        nested = ws.mount("/db/team/old")
        nested.register(
            Command(
                "rg",
                spec=builtin.spec,
                vfs=None,
                filetype=None,
                fn=builtin.fn,
                write=True,
            )
        )
        nested.mode = MountMode.READ
        result = await ws.shell("rg -l 'invoice B' /db")
        assert (result.exit_code, result.stdout, result.stderr) == (
            2,
            b"/db/team/b.txt\n",
            b"rg: read-only mount at /db/team/old/\n",
        )
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_user_rg_with_its_own_filters_counts_as_a_search():
    ws = Workspace(
        _nested_ram(
            {"/db/.ignore": "*.txt\n", "/db/team/old/z.txt": "invoice Z\n"}
        ),
        mode=MountMode.WRITE,
    )
    builtin = generic("rg")

    async def unfiltered(client, paths, texts, ctx):
        flags = copy(ctx.flags)
        flags["no_ignore"] = True
        return await builtin.fn(
            client, paths, texts, replace(ctx, flags=flags)
        )

    try:
        ws.mount("/db/team/old").register(
            Command(
                "rg",
                spec=builtin.spec,
                vfs=None,
                filetype=None,
                fn=unfiltered,
            )
        )
        result = await ws.shell("cd /db && rg nothere")
        assert (result.exit_code, result.stdout, result.stderr or b"") == (
            1,
            b"",
            b"",
        )
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_file_that_appears_after_an_empty_run_changes_nothing():
    ws = Workspace(_nested_ram({}), mode=MountMode.WRITE)
    builtin = generic("rg")
    store = ws.mount("/db/team/old").vfs._store

    async def then_grows(client, paths, texts, ctx):
        out, io = await builtin.fn(client, paths, texts, ctx)
        data = await materialize(out)
        store.files["/new.txt"] = b"other\n"
        return data, io

    try:
        ws.mount("/db/team/old").register(
            Command(
                "rg",
                spec=builtin.spec,
                vfs=None,
                filetype=None,
                fn=then_grows,
            )
        )
        result = await ws.shell("cd /db && rg nothere")
        assert result.exit_code == 2
        assert "No files were searched" in await result.stderr_str()
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_user_rg_that_declines_leaves_the_builtins_answer():
    files = {
        "/db/hit.txt": "invoice\n",
        "/db/team/old/.ignore": "[\n",
        "/db/team/old/plain.txt": "other\n",
    }
    ws = Workspace(_nested_ram(files), mode=MountMode.WRITE)

    async def declines(client, paths, texts, ctx):
        return None

    try:
        ws.mount("/db/team/old").register(
            Command(
                "rg",
                spec=generic("rg").spec,
                vfs=None,
                filetype=None,
                fn=declines,
            )
        )
        result = await ws.shell("rg -l invoice /db")
        assert (result.exit_code, result.stdout) == (0, b"/db/hit.txt\n")
        assert (await result.stderr_str()).count("error parsing glob") == 1
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_message_a_user_rg_adds_before_its_output_drains_is_shown():
    ws = Workspace(_nested_ram(NESTED_TREE), mode=MountMode.WRITE)
    builtin = generic("rg")

    async def warns(client, paths, texts, ctx):
        out, io = await builtin.fn(client, paths, texts, ctx)
        io.stderr = b"rg: backend slow\n"
        return out, io

    try:
        ws.mount("/db/team/old").register(
            Command("rg", spec=builtin.spec, vfs=None, filetype=None, fn=warns)
        )
        result = await ws.shell("rg -l 'invoice B' /db")
        assert (result.exit_code, result.stdout, result.stderr) == (
            0,
            b"/db/team/b.txt\n",
            b"rg: backend slow\n",
        )
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("flag", ["--stats", "--json"])
@pytest.mark.parametrize("run", ["none", "refused", "builtin", "user"])
async def test_rg_ends_with_one_summary_whatever_ran(flag, run):
    # The bad line is an error to report even where nothing ran.
    files = {"/db/.ignore": "[\n", "/db/team/old/z.txt": "invoice\n"}
    if run in ("none", "refused"):
        files["/db/team/.ignore"] = "old/\n"
    if run == "refused":
        files["/db/team/a.txt"] = "invoice\n"
    ws = Workspace(
        _nested_ram(files),
        mode=MountMode.WRITE,
        command_limits={"rg": Limit(walk_limit=0 if run == "refused" else -1)},
    )

    async def silent(client, paths, texts, ctx):
        return b"/db/team/old/z.txt:invoice\n", IOResult()

    try:
        if run == "user":
            ws.mount("/db/team/old").register(
                Command(
                    "rg",
                    spec=generic("rg").spec,
                    vfs=None,
                    filetype=None,
                    fn=silent,
                )
            )
        result = await ws.shell(f"rg {flag} invoice /db/team")
        printed = await result.stdout_str()
        summary = "files searched\n" if flag == "--stats" else '"summary"'
        assert (result.exit_code, printed.count(summary)) == (2, 1)
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_rg_files_lists_past_a_bad_ignore_line_in_an_emptied_mount():
    files = {
        "/db/hit.txt": "invoice\n",
        "/db/team/old/.ignore": "[\n*.txt\n",
        "/db/team/old/z.txt": "other\n",
    }
    got, _, _ = await _nested_rg(files, "rg --files /db")
    assert got[:2] == (0, "/db/hit.txt\n")
    assert got[2].count("error parsing glob") == 1


class CoveringRAM(RAMVFS):
    """A RAM mount whose index covers its tree and names no file."""

    search_covers_tree = True

    async def search_files(self, scope, query, *, controls):
        for entry in ():
            yield entry


@pytest.mark.asyncio
async def test_an_index_that_named_no_file_counts_as_a_search():
    # No later run may change that: /db/z empties /db/a after its search.
    index = CoveringRAM()
    index._store.files["/miss.txt"] = b"other\n"
    ws = Workspace(
        {"/db": RAMVFS(), "/db/a": index, "/db/z": RAMVFS()},
        mode=MountMode.WRITE,
    )
    builtin = generic("rg")
    ran = []

    async def deletes(client, paths, texts, ctx):
        ran.append(index._store.files.pop("/miss.txt"))
        return await builtin.fn(client, paths, texts, ctx)

    try:
        ws.mount("/db/z").register(
            Command(
                "rg", spec=builtin.spec, vfs=None, filetype=None, fn=deletes
            )
        )
        result = await ws.shell("cd /db && rg nothere")
        assert ran == [b"other\n"]
        assert (result.exit_code, result.stdout, result.stderr or b"") == (
            1,
            b"",
            b"",
        )
    finally:
        await ws.close()


async def _own_search(_client, paths, _texts, _ctx):
    return "".join(f"{p.virtual}:own\n" for p in paths).encode(), IOResult()


def _register_own_search(ws: Workspace, name: str, *switches: str) -> None:
    spec = CommandSpec(
        arguments=(
            *(Argument(field, action="store_true") for field in switches),
            Argument("pattern", nargs="?"),
            Argument("paths", type="path", nargs="*"),
        )
    )
    ws.mount("/own").register(
        Command(name, spec=spec, vfs=None, filetype=None, fn=_own_search)
    )


@pytest.mark.asyncio
async def test_whole_grep_follows_foreign_links_under_their_own_names():
    ws = Workspace(
        {"/own": RAMVFS(), "/other": RAMVFS()}, mode=MountMode.WRITE
    )
    try:
        _register_own_search(ws, "grep", "-R", "-r")
        setup = await ws.shell(
            "echo hit > /other/f; ln -s /other /own/l; "
            "echo hit > /own/local; ln -s local /own/same"
        )
        assert setup.exit_code == 0
        result = await ws.shell("grep -R hit /own")
        assert (result.exit_code, result.stdout, result.stderr or b"") == (
            0,
            b"/own:own\n/own/l/f:hit\n",
            b"",
        )
        relative = await ws.shell("cd /own && grep -R hit .")
        assert relative.stdout == b"/own:own\n./l/f:hit\n"
        plain = await ws.shell("grep -r hit /own /other/f")
        assert plain.stdout == b"/own:own\n/other/f:hit\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "operand,hidden,output",
    [
        (
            "/own/sub",
            [],
            "/own/sub:own\n/own/outside:own\n/own/sub/alias/in/f:hit\n",
        ),
        (
            "/own/chain",
            [],
            "/own/chain:own\n/own/next:own\n/own/outside:own\n"
            "/own/chain/link/hop/in/f:hit\n",
        ),
        ("/own", [], "/own:own\n/own/outside/in/f:hit\n"),
        ("/own/sub", ["/own/outside/in"], "/own/sub:own\n"),
        ("/own/chain", ["/own/outside/in"], "/own/chain:own\n"),
    ],
)
async def test_whole_grep_reaches_nested_mount_once_through_local_alias(
    operand, hidden, output
):
    store = BatchedRAM()
    ws = Workspace(
        {"/own": RAMVFS(), "/own/outside/in": store}, mode=MountMode.WRITE
    )
    try:
        _register_own_search(ws, "grep", "-R")
        setup = await ws.shell(
            "mkdir /own/sub /own/chain /own/next; "
            "ln -s /own/outside /own/sub/alias; "
            "ln -s /own/next /own/chain/link; "
            "ln -s /own/outside /own/next/hop; "
            "echo hit > /own/outside/in/f"
        )
        assert setup.exit_code == 0
        ws.create_session("s", profile={"paths": {"hide": hidden}})
        result = await ws.shell(f"grep -R hit {operand}", session_id="s")
        assert (
            result.exit_code,
            await result.stdout_str(),
            await result.stderr_str(),
        ) == (0, output, "")
        assert bool(store.reads or store.batches) == (not hidden)
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_whole_rg_applies_ancestor_ignores_before_entering_mounts():
    calls = _Calls(None)
    ws = Workspace(
        {
            "/own": RAMVFS(),
            "/own/skip/in": RAMVFS(),
            "/own/keep/in": RAMVFS(),
        },
        mode=MountMode.WRITE,
        policies=[calls],
    )
    try:
        _register_own_search(ws, "rg", "--no-ignore")
        setup = await ws.shell(
            "echo skip/ > /own/.ignore; echo hit > /own/skip/in/f; "
            "echo hit > /own/keep/in/f"
        )
        assert setup.exit_code == 0
        calls.seen.clear()
        result = await ws.shell("rg hit /own")
        assert (result.exit_code, result.stdout, result.stderr or b"") == (
            0,
            b"/own:own\n/own/keep/in/f:hit\n",
            b"",
        )
        assert not [call for call in calls.seen if "/own/skip" in call]
        all_files = await ws.shell("rg --no-ignore hit /own")
        assert sorted((await all_files.stdout_str()).splitlines()) == [
            "/own/keep/in/f:hit",
            "/own/skip/in/f:hit",
            "/own:own",
        ]
    finally:
        await ws.close()

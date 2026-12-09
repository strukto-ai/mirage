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
from contextlib import aclosing
from typing import Any

import pytest

from mirage import MountMode, Workspace
from mirage.commands.builtin.generic.crossmount.search import (
    SearchContext,
    SearchRequest,
    run_search,
)
from mirage.commands.builtin.generic_bind import generic
from mirage.commands.config import Command
from mirage.commands.spec.types import Argument, CommandSpec
from mirage.errors.fs import enotdir
from mirage.io.types import IOResult
from mirage.policy.base import Policy
from mirage.policy.types import VfsContext
from mirage.types import FileStat, FileType, Limit, PathSpec
from mirage.vfs.ram import RAMVFS
from mirage.workspace.mount.spec import Mount


async def _file(
    op: str, path: PathSpec, **_: Any
) -> tuple[FileStat, IOResult]:
    name = path.virtual.rsplit("/", 1)[-1]
    return FileStat(name=name, type=FileType.FILE), IOResult()


@pytest.mark.asyncio
async def test_a_reader_that_stops_inside_a_run_keeps_what_it_reported():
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
        SearchRequest(
            name="grep", paths=paths, texts=("x",), flags={"recursive": True}
        ),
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

    async def canonical(accessor, paths, texts, ctx):
        native.extend(path.virtual for path in paths)
        return await builtin.fn(accessor, paths, texts, ctx)

    async def incompatible(_accessor, paths, _texts, _ctx):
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

    async def canonical(accessor, paths, texts, ctx):
        called.extend((path.virtual, path.vfs_path) for path in paths)
        return await builtin.fn(accessor, paths, texts, ctx)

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
        ("--no-messages", "backend", 1, b"rg: search backend unavailable\n"),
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
    name, follow
):
    listed = []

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

    async def canonical(accessor, paths, texts, ctx):
        native.extend(path.raw_path for path in paths)
        return await builtin.fn(accessor, paths, texts, ctx)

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
            "mkdir -p /a/dir/{10-sub,20-pruned,30-exit} /b/source; "
            "echo match > /a/dir/00-first.txt; echo match > /a/dir/10-sub/first.txt; "
            "echo match > /a/dir/20-pruned/leaf.txt; echo match > /b/source/first.txt; "
            "ln -s /b/source /a/dir/30-exit/alias"
        )
        assert setup.exit_code == 0
        listed.clear()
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
        if name == "grep":
            assert native == ["/a/dir/30-exit/alias"]
    finally:
        await ws.close()

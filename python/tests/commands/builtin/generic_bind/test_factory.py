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
from pathlib import Path

import pytest

from mirage.commands.builtin.generic_bind.adapter import GenericCommand
from mirage.commands.builtin.generic_bind.builders import BUILDERS
from mirage.commands.builtin.generic_bind.factory import (
    GENERIC_COMMANDS,
    _bind,
    generic,
    generic_reading,
)
from mirage.commands.builtin.generic_bind.files import (
    _READINGS,
    Reading,
    command_files,
)
from mirage.commands.config import Context
from mirage.context import reset_caller, set_mount_gate
from mirage.io import IOResult
from mirage.io.async_line_iterator import SharedInput
from mirage.io.types import materialize
from mirage.shell.console.pipe import PipeConsole
from mirage.shell.console.types import Channel
from mirage.types import MountMode, PathSpec
from mirage.workspace.files import Files


async def _nothing(op: str, path: PathSpec, /, **_):
    return None, IOResult()


async def _never(client, paths, texts, ctx):
    raise AssertionError("a builder with no files must not run")


async def _hooked(path: PathSpec):
    yield b"hooked:" + path.virtual.encode()


def _hook(ctx, path):
    return _hooked(path) if path.virtual == "/f" else None


def test_the_generic_set_has_every_builder_whatever_the_backend_lacks():
    # A backend without the write-side functions still gets the whole
    # family: `gzip -c`, `tar -t` and `split -n 1/2` only read, and a line
    # that writes is refused at the write instead of the command being
    # absent.
    assert {c.name for c in GENERIC_COMMANDS} == {b.name for b in BUILDERS}
    assert {c.vfs for c in GENERIC_COMMANDS} == {None}


def test_write_policy_covers_every_generic_writer():
    fixture = Path(__file__).parents[5] / "integ/fixtures/write/commands.json"
    assert sorted(c.name for c in GENERIC_COMMANDS if c.write) == json.loads(
        fixture.read_text()
    )


def test_generic_hands_back_the_shared_command():
    assert generic("grep") is GENERIC_COMMANDS.require("grep")


def test_generic_for_a_backend_registers_a_copy_for_it():
    ls = generic("ls", vfs="airtable")
    assert (ls.name, ls.vfs) == ("ls", "airtable")
    assert ls is not generic("ls")
    assert ls.spec == generic("ls").spec


def test_a_name_no_builder_has_is_refused():
    with pytest.raises(ValueError, match="no generic command named 'lss'"):
        generic("lss", vfs="fake")
    with pytest.raises(ValueError, match="no generic command named 'lss'"):
        generic_reading("lss", vfs="fake", stream=lambda ctx, path: None)


@pytest.mark.asyncio
async def test_a_builder_with_no_workspace_files_is_refused():
    stdout, io = await _bind(GenericCommand("cat", _never), None, None).fn(
        None, [], [], Context()
    )
    assert stdout is None
    assert (io.exit_code, io.stderr) == (1, b"cat: no workspace files\n")


@pytest.mark.asyncio
@pytest.mark.parametrize("outcome", ["complete", "invalid", "cancel"])
async def test_wc_marks_its_pipe_only_when_it_counts_stdin(outcome):
    invalid = outcome == "invalid"
    pipe = PipeConsole()
    writer = pipe.pipe_for(Channel.STDOUT)
    assert writer is not None
    flags = {"bytes": True, "total": "bogus"} if invalid else {"bytes": True}
    task = asyncio.ensure_future(
        generic("wc").fn(
            None,
            [],
            [],
            Context(
                stdin=SharedInput(pipe.stream()),
                flags=flags,
                vfs=Files(_nothing, log_ops=False),
            ),
        )
    )
    if not invalid:
        await asyncio.wait_for(writer.asked(), timeout=5)
        assert writer.drains_to_eof
    if outcome == "cancel":
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert not writer.drains_to_eof
        return
    await pipe.emit(Channel.STDOUT, b"abc")
    pipe.end()
    stdout, io = await task
    assert not writer.drains_to_eof
    assert io.exit_code == (1 if invalid else 0)
    assert await materialize(stdout) == (b"" if invalid else b"3\n")


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "builder,split",
    [
        (GenericCommand("cat", None, read=True), True),
        (GenericCommand("ls", None), True),
        (GenericCommand("rm", None, write=True), True),
        (GenericCommand("head", None, read=True, pass_through=True), False),
        (GenericCommand("rg", None, read=True, cuts_input=True), False),
    ],
)
async def test_a_run_binds_what_its_kind_decides(builder, split):
    # A pass-through builder, or one that cuts its input itself, keeps its
    # producer's chunks.
    seen: list[Reading | None] = []

    async def capture(client, paths, texts, ctx):
        seen.append(_READINGS.get())
        return None, IOResult()

    run = GenericCommand(
        builder.name,
        capture,
        write=builder.write,
        read=builder.read,
        pass_through=builder.pass_through,
        cuts_input=builder.cuts_input,
    )
    ctx = Context(vfs=Files(_nothing, log_ops=False))
    await _bind(run, None, None).fn(None, [], [], ctx)
    assert seen == [Reading(split=split)]
    assert _READINGS.get() is None


@pytest.mark.asyncio
async def test_a_stream_hook_changes_only_the_streamed_read():
    read: list[bytes] = []

    async def capture(client, paths, texts, ctx):
        stream = command_files(ctx, paths).read
        read.extend([chunk async for chunk in stream(paths[0])])
        return None, IOResult()

    cat = generic_reading("cat", vfs="ram", stream=_hook)
    assert (cat.name, cat.vfs) == ("cat", "ram")
    run = GenericCommand("cat", capture, read=True, pass_through=True)
    token = set_mount_gate("/", MountMode.WRITE)
    try:
        await _bind(run, "ram", _hook).fn(
            None,
            [PathSpec.from_str_path("/f")],
            [],
            Context(vfs=Files(_nothing, log_ops=False)),
        )
    finally:
        reset_caller(token)
    assert read == [b"hooked:/f"]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "flags,drains",
    [({}, True), ({"merge": True}, False), ({"check": True}, False)],
)
async def test_sort_marks_its_pipe_only_when_it_sorts_all_of_stdin(
    flags, drains
):
    pipe = PipeConsole()
    writer = pipe.pipe_for(Channel.STDOUT)
    assert writer is not None

    async def sort() -> bytes:
        stdout, _ = await generic("sort").fn(
            None,
            [],
            [],
            Context(
                stdin=SharedInput(pipe.stream()),
                flags=flags,
                vfs=Files(_nothing, log_ops=False),
            ),
        )
        return await materialize(stdout)

    task = asyncio.ensure_future(sort())
    await asyncio.wait_for(writer.asked(), timeout=5)
    assert writer.drains_to_eof is drains
    await pipe.emit(Channel.STDOUT, b"a\nb\n")
    pipe.end()
    assert await task == (b"" if "check" in flags else b"a\nb\n")
    assert not writer.drains_to_eof

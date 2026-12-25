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

import pytest

from mirage import Mount, MountMode, Workspace
from mirage.cache.index import IndexConfig
from mirage.commands.cli.types import CLI, CLIHandler
from mirage.commands.spec.types import CommandSpec
from mirage.context import reset_caller, set_current_session
from mirage.core.dev.pipe import DevicePipe
from mirage.io.types import IOResult
from mirage.vfs.dev.dev import DevVFS
from mirage.vfs.ram import RAMVFS
from mirage.workspace.session.session import SessionState


@pytest.mark.asyncio
async def test_process_substitution_is_private_to_its_session():
    ready, release = asyncio.Event(), asyncio.Event()

    async def hold(config, paths, texts, ctx):
        ready.set()
        await release.wait()
        return None, IOResult()

    ws = Workspace({"/data": RAMVFS()}, mode="exec")
    ws.create_session("owner")
    ws.create_session("peer")
    ws.register_cli(
        "hold",
        CLI(spec=CommandSpec(name="hold"), handlers={"": CLIHandler(fn=hold)}),
    )
    owner = asyncio.create_task(
        ws.shell(
            'consume() { ls /dev/fd >/dev/null; hold; cat "$1"; }; '
            "consume <(echo private)",
            session_id="owner",
        )
    )
    try:
        await asyncio.wait_for(ready.wait(), timeout=5)
        for command in [
            "cat /dev/fd/63",
            "stat /dev/fd/63",
            "ls /dev/fd",
            "echo corrupt > /dev/fd/63",
            "rm /dev/fd/63",
            "mkdir -p /dev/fd/63",
            "mv /dev/fd /dev/stolen",
        ]:
            result = await ws.shell(command, session_id="peer")
            assert result.exit_code != 0, command
            assert b"private" not in (result.stdout or b"")
        result = await ws.shell("cat <(echo peer)", session_id="peer")
        assert result.stdout == b"peer\n"
        release.set()
        result = await owner
        assert result.exit_code == 0
        assert result.stdout == b"private\n"
        result = await ws.shell("ls /dev", session_id="owner")
        assert b"fd" not in (result.stdout or b"")
    finally:
        release.set()
        await owner
        await ws.close()


@pytest.mark.asyncio
async def test_process_substitution_cleanup_preserves_reused_descriptor():
    old_ready, old_release = asyncio.Event(), asyncio.Event()
    new_ready, new_release = asyncio.Event(), asyncio.Event()

    async def hold_old(config, paths, texts, ctx):
        old_ready.set()
        await old_release.wait()
        return None, IOResult()

    async def hold_new(config, paths, texts, ctx):
        new_ready.set()
        await new_release.wait()
        return None, IOResult()

    ws = Workspace({"/data": RAMVFS()}, mode="exec")
    ws.create_session("owner")
    ws.create_session("peer")
    ws.register_cli(
        "hold-old",
        CLI(
            spec=CommandSpec(name="hold-old"),
            handlers={"": CLIHandler(fn=hold_old)},
        ),
    )
    ws.register_cli(
        "hold-new",
        CLI(
            spec=CommandSpec(name="hold-new"),
            handlers={"": CLIHandler(fn=hold_new)},
        ),
    )
    owner = asyncio.create_task(
        ws.shell(
            'consume() { echo "$1"; rm "$1" 2>/dev/null || echo kept; '
            "hold-old; }; consume <(echo old)",
            session_id="owner",
        )
    )
    peer = None
    try:
        await asyncio.wait_for(old_ready.wait(), timeout=5)
        peer = asyncio.create_task(
            ws.shell(
                'consume() { echo "$1"; hold-new; cat "$1"; }; '
                "consume <(echo new)",
                session_id="peer",
            )
        )
        await asyncio.wait_for(new_ready.wait(), timeout=5)
        old_release.set()
        old_result = await owner
        assert old_result.exit_code == 0
        assert old_result.stdout == b"/dev/fd/63\nkept\n"
        new_release.set()
        new_result = await peer
        assert new_result.exit_code == 0
        assert new_result.stdout == b"/dev/fd/62\nnew\n"
        assert (await ws.shell("ls /dev/fd", session_id="peer")).exit_code != 0
    finally:
        old_release.set()
        new_release.set()
        await owner
        if peer is not None:
            await peer
        await ws.close()


def test_stale_allocation_cannot_release_reused_input():
    dev = DevVFS()
    token = set_current_session(SessionState(session_id="owner"))
    try:
        path, old_allocation = dev.allocate_input(DevicePipe(True))
        dev.release_input(path, old_allocation)
        new_path, new_allocation = dev.allocate_input(DevicePipe(True))
        assert new_path == path
        dev._store.modified[path[4:]] = "2026-09-23T00:00:00Z"
        dev._store.attrs[path[4:]] = {"mode": 0o600}
        dev.release_input(path, old_allocation)
        assert path[4:] in dev._store.files
        assert dev._store.modified[path[4:]] == "2026-09-23T00:00:00Z"
        assert dev._store.attrs[path[4:]] == {"mode": 0o600}
        dev.release_input(new_path, new_allocation)
        dev.release_input(new_path, new_allocation)
        assert path[4:] not in dev._store.files
        assert path[4:] not in dev._store.modified
        assert path[4:] not in dev._store.attrs
    finally:
        reset_caller(token)


@pytest.mark.asyncio
@pytest.mark.parametrize("configured", [False, True])
async def test_alternate_dev_mount_does_not_cache_session_descriptors(
    configured,
):
    dev = DevVFS()
    ws = Workspace(
        {
            "/devices": Mount(dev, index=IndexConfig(ttl=120))
            if configured
            else dev
        },
        index=IndexConfig(ttl=600),
    )
    owner = ws.create_session("owner")
    ws.create_session("peer")
    token = set_current_session(owner)
    try:
        dev.allocate_input(DevicePipe(True))
    finally:
        reset_caller(token)
    try:
        result = await ws.shell("ls /devices/fd", session_id="owner")
        assert result.exit_code == 0
        assert await result.stdout_str() == "63\n"
        result = await ws.shell("ls /devices/fd", session_id="peer")
        assert "63" not in await result.stdout_str()
        assert result.exit_code != 0
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_write_under_dev_lands_on_its_own_beside_a_batch():
    # /dev writes no batch, as a pipe or a device takes its bytes as they
    # come: the device's write leaves the batch and the RAM file lands in
    # the RAM store's request, both answered as written.
    assert not DevVFS().supports("batch_write")
    ram = RAMVFS()
    asked: list[list[str]] = []
    batch_write = ram.batch_write

    async def counting(files):
        asked.append([spec.virtual for spec, _ in files])
        await batch_write(files)

    ram.batch_write = counting  # type: ignore[method-assign]
    ws = Workspace({"/": ram}, mode=MountMode.WRITE)
    try:
        failures = await ws.vfs.batch_write(
            [("/f", b"kept"), ("/dev/null", b"gone")]
        )
        assert failures == [None, None]
        assert asked == [["/f"]]
        assert await ws.vfs.read("/f") == b"kept"
        assert await ws.vfs.read("/dev/null") == b""
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_files_under_dev_count_against_max_memory():
    ws = Workspace({"/ram": RAMVFS()}, mode=MountMode.WRITE, max_memory="8MB")
    try:
        result = await ws.shell(
            "for i in 1 2 3; do head -c 3000000 /dev/zero > /dev/f$i"
            " || echo refused $i; done"
        )
        assert await result.stdout_str() == "refused 3\n"
    finally:
        await ws.close()


NAMED_STREAMS = [
    (
        "echo w | tee /dev/stderr",
        "w\n",
        "w\n",
        0,
    ),
    (
        "echo w | tee /dev/stdout | cat -n",
        "     1\tw\n     2\tw\n",
        "",
        0,
    ),
    (
        "echo w | tee -a /dev/stderr 2>&1 | cat -n",
        "     1\tw\n     2\tw\n",
        "",
        0,
    ),
    (
        "echo w | tee /dev/stderr 2> f; cat f",
        "w\nw\n",
        "",
        0,
    ),
    (
        "echo w | tee /proc/self/fd/2",
        "w\n",
        "w\n",
        0,
    ),
    (
        "exec 3> f; echo w | tee /dev/fd/3; cat f",
        "w\nw\n",
        "",
        0,
    ),
    (
        "exec 3>&1; echo w | tee /dev/fd/3 > /dev/null",
        "w\n",
        "",
        0,
    ),
    (
        "echo w | tee /dev/fd/9; echo rc=$?",
        "w\nrc=1\n",
        "tee: /dev/fd/9: No such file or directory\n",
        0,
    ),
    (
        "{ echo w | tee /dev/stderr; echo rc=$?; } 2>&-",
        "w\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'b\\na\\n' > in; sort -o /dev/stdout in | cat -n",
        "     1\ta\n     2\tb\n",
        "",
        0,
    ),
    (
        "printf 'b\\nb\\n' > in; uniq in /dev/stderr",
        "",
        "b\n",
        0,
    ),
    (
        "echo x > in; cp in /dev/stdout | cat -n",
        "     1\tx\n",
        "",
        0,
    ),
    (
        "echo x > in; cp in /dev/fd/3 3> f; cat f",
        "x\n",
        "",
        0,
    ),
    (
        "echo x > in; tar -cf /dev/stdout in | tar -tf -",
        "in\n",
        "",
        0,
    ),
    (
        "seq 3 | sed -n 'w /dev/fd/3' 3>&1",
        "1\n2\n3\n",
        "",
        0,
    ),
    (
        "echo x | awk '{ print > \"/dev/fd/3\" }' 3>&1",
        "x\n",
        "",
        0,
    ),
    (
        "exec 3< <(echo x); echo a > f; exec 4< f; cat /dev/fd/4",
        "a\n",
        "",
        0,
    ),
    (
        "[ -e /dev/stdout ] && [ -w /dev/stderr ] && echo yes; [ -e "
        "/dev/stderr ] 2>&- || echo closed",
        "yes\nclosed\n",
        "",
        0,
    ),
    (
        "touch /dev/stdout; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        'v=$(echo w | tee /dev/stderr); echo "[$v]"',
        "[w]\n",
        "w\n",
        0,
    ),
    (
        "seq 100000 | tee /dev/stderr 2>&1 | head -n 1; echo "
        '"${PIPESTATUS[@]}"',
        "1\n141 141 0\n",
        "",
        0,
    ),
    (
        "echo x > in; find in -exec cp {} /dev/stdout \\;",
        "x\n",
        "",
        0,
    ),
    (
        "{ echo a >&2; echo w | tee /dev/stderr > /dev/null; echo b >&2; } "
        "2> f; cat f",
        "w\nb\n",
        "",
        0,
    ),
    (
        "{ echo a >&2; echo w | tee -a /dev/stderr > /dev/null; echo b "
        ">&2; } 2>> f; cat f",
        "a\nw\nb\n",
        "",
        0,
    ),
    (
        "f() { echo a >&2; sort -o /dev/stderr <<< w; echo b >&2; }; f 2> "
        "f; cat f",
        "w\nb\n",
        "",
        0,
    ),
    (
        "{ echo a; echo w | tee -a /dev/stdout > /dev/null; echo b; } >> "
        "f; cat f",
        "a\nb\n",
        "",
        0,
    ),
    (
        "{ echo a >&3; echo w | tee -a /dev/fd/3 > /dev/null; echo b >&3; "
        "} 3>> f; cat f",
        "a\nw\nb\n",
        "",
        0,
    ),
    (
        "exec 3> f; echo o > r; mv r f; echo w | tee /dev/fd/3; cat f",
        "w\no\n",
        "",
        0,
    ),
    (
        "exec 3> f; rm f; echo w | tee -a /dev/fd/3; ls",
        "w\n",
        "",
        0,
    ),
    (
        "exec 3> f; rm f; [ -e /dev/fd/3 ] && echo there; ls",
        "there\n",
        "",
        0,
    ),
    (
        "{ echo a >&2; rm f; echo w | tee /dev/stderr; } 2> f; ls",
        "w\n",
        "",
        0,
    ),
    (
        "exec 3> f; mv f g; echo w | tee /dev/fd/3; cat g; ls",
        "w\nw\ng\n",
        "",
        0,
    ),
    (
        "echo o > f; exec 3< f; mv f g; cat /dev/fd/3",
        "o\n",
        "",
        0,
    ),
    (
        "exec 3> f; echo a >&3; cp /dev/null /dev/fd/3; echo $?; wc -c < f",
        "0\n0\n",
        "",
        0,
    ),
    (
        "cp /dev/null /dev/stdout; echo $?",
        "0\n",
        "",
        0,
    ),
]


# A command that opens `/dev/stderr` or `/dev/fd/N` writes what the
# descriptor has open, a file anew.
# Outputs from bash 5.2 (debian:stable-slim).
@pytest.mark.asyncio
@pytest.mark.parametrize(("line", "stdout", "stderr", "status"), NAMED_STREAMS)
async def test_a_command_opens_a_stream_by_its_name(
    line, stdout, stderr, status
):
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE)
    try:
        await ws.shell("cd /data")
        async with asyncio.timeout(10):
            io = await ws.shell(line)
        assert (
            await io.stdout_str(),
            await io.stderr_str(),
            io.exit_code,
        ) == (stdout, stderr, status)
    finally:
        await ws.close()

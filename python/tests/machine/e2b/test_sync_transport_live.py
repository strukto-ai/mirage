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
import os
import tracemalloc
from collections.abc import AsyncIterator, Callable
from hashlib import sha256
from itertools import accumulate
from pathlib import Path
from time import perf_counter
from types import SimpleNamespace

import httpx
import pytest
from e2b import AsyncSandbox, CommandExitException, SandboxNotFoundException
from e2b.sandbox.commands.command_handle import CommandResult
from e2b.sandbox.filesystem.filesystem import WriteInfo
from e2b.sandbox.sandbox_api import SandboxInfo
from e2b.sandbox_async.commands.command_handle import AsyncCommandHandle

from mirage.machine.constants import (
    CGROUP_HOME,
    CGROUP_LINE,
    CGROUP_MARK,
    STRICT_RUN_PROGRAM_AT,
    STRICT_RUN_WRAPPER,
    SYNC_ADMISSION,
    SYNC_FENCED_MARK,
    SYNC_HOME,
    SYNC_PART_BYTES,
    SYNC_TRANSFERS,
    run_cgroup,
    strict_run_argv,
)
from mirage.machine.e2b import sync_transport
from mirage.machine.e2b.sync_transport import E2BSyncTransport
from mirage.machine.sync.guest_helper import GuestHelper, GuestHelperError
from mirage.machine.sync.types import ScratchPolicy
from mirage.utils.quote import single_quote

LEASE_SECONDS = 240
REQUEST_SECONDS = 15
FIXTURES = Path(__file__).resolve().parents[2] / "fixtures"
INCARNATION = "0" * 32
REPLICA = "/tmp/mirage-sync-live/replica"
BULK_PART_COUNTS = (2, 10)
BULK_TAIL = b"short final part"
PEAK_PARTS = 10

CAPABILITIES = f"""
printf 'uid=%s ' "$(id -u)"
if sudo -n true 2>/dev/null; then printf 'sudo=yes '; else printf 'sudo=no '; fi
if test -w {CGROUP_HOME}/cgroup.freeze; then
    printf 'home_freezer_writable=yes '
else
    printf 'home_freezer_writable=no '
fi
group={CGROUP_HOME}/sync-live-migration
mkdir "$group"
if /bin/sh -c '
    printf "%s\n" "$$" >"$1/cgroup.procs" &&
        grep -Fxq "0::${{1#/sys/fs/cgroup}}" /proc/$$/cgroup
' sh "$group" 2>/dev/null; then
    printf 'direct_migration=yes\n'
else
    printf 'direct_migration=no\n'
fi
rmdir "$group"
"""

WRITER = (FIXTURES / "sync_double_fork_writer.py").read_text()

pytestmark = [
    pytest.mark.asyncio,
    pytest.mark.network,
    pytest.mark.skipif(
        not os.environ.get("E2B_API_KEY"), reason="requires E2B_API_KEY"
    ),
]


class InjectedDrop(ConnectionError):
    pass


class LiveProvider:
    sandbox_not_found = SandboxNotFoundException

    def __init__(
        self, sandbox_id: str, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        self.sandbox_id = sandbox_id
        self.monkeypatch = monkeypatch
        self.lose_bulk = False
        self.observe_write: Callable[[int], None] | None = None
        self.writes: list[str] = []
        self.reads: list[str] = []
        self.upload_prefix = 0
        self.download_prefix = 0
        self.write_ms: list[float] = []
        self.read_ms: list[float] = []
        self.cancel_read: asyncio.Event | None = None
        self.cancelled_read_closed = False
        self.lose_control = False
        self.requests: list[str] = []
        self.replies: list[str] = []
        monkeypatch.setattr(
            sync_transport,
            "httpx",
            SimpleNamespace(AsyncClient=self.http_client),
        )

    async def connect(self, sandbox_id: str, /) -> AsyncSandbox:
        assert sandbox_id == self.sandbox_id
        sandbox = await AsyncSandbox.connect(
            sandbox_id, timeout=LEASE_SECONDS, request_timeout=REQUEST_SECONDS
        )
        self.wrap_files(sandbox)
        self.wrap_commands(sandbox)
        return sandbox

    async def get_info(self, sandbox_id: str, /) -> SandboxInfo:
        assert sandbox_id == self.sandbox_id
        return await AsyncSandbox.get_info(
            sandbox_id, request_timeout=REQUEST_SECONDS
        )

    async def pause(self, sandbox_id: str, /) -> bool:
        assert sandbox_id == self.sandbox_id
        assert await AsyncSandbox.pause(
            sandbox_id, request_timeout=REQUEST_SECONDS
        )
        raise InjectedDrop("lost pause acknowledgment")

    async def kill(self, sandbox_id: str, /) -> bool:
        assert sandbox_id == self.sandbox_id
        assert await AsyncSandbox.kill(
            sandbox_id, request_timeout=REQUEST_SECONDS
        )
        raise InjectedDrop("lost stop acknowledgment")

    def wrap_files(self, sandbox: AsyncSandbox) -> None:
        write_file = sandbox.files.write

        async def write(
            path: str, data: bytes, *, request_timeout: float | None = None
        ) -> WriteInfo:
            if self.observe_write is not None:
                self.observe_write(len(data))
            if self.lose_bulk and len(data) == SYNC_PART_BYTES:
                self.writes.append(sha256(data).hexdigest())
                if len(self.writes) == 1:

                    async def interrupted_body() -> AsyncIterator[bytes]:
                        prefix = data[: len(data) // 2]
                        self.upload_prefix = len(prefix)
                        yield prefix
                        raise InjectedDrop("upload stream interrupted")

                    return await write_file(
                        path,
                        interrupted_body(),
                        request_timeout=request_timeout,
                    )
            start = perf_counter()
            result = await write_file(
                path, data, request_timeout=request_timeout
            )
            if self.observe_write is not None:
                self.observe_write(len(data))
            if self.lose_bulk and len(data) == SYNC_PART_BYTES:
                self.write_ms.append((perf_counter() - start) * 1000)
            return result

        self.monkeypatch.setattr(sandbox.files, "write", write)

    def http_client(self, *, http2: bool, timeout: float) -> httpx.AsyncClient:
        assert not http2
        provider = self

        class ReadTransport(httpx.AsyncHTTPTransport):
            async def handle_async_request(
                self, request: httpx.Request
            ) -> httpx.Response:
                started = perf_counter()
                assert "signature" in request.url.params
                response = await super().handle_async_request(request)
                assert response.http_version == "HTTP/1.1"
                cancel_read = provider.cancel_read
                if not provider.lose_bulk and cancel_read is None:
                    return response
                if provider.lose_bulk:
                    provider.reads.append(request.url.params["path"])
                interrupt = provider.lose_bulk and len(provider.reads) == 1
                assert isinstance(response.stream, httpx.AsyncByteStream)
                body = response.stream

                class ReadBody(httpx.AsyncByteStream):
                    async def __aiter__(self) -> AsyncIterator[bytes]:
                        size = 0
                        async for chunk in body:
                            size += len(chunk)
                            yield chunk
                            if interrupt:
                                provider.download_prefix = len(chunk)
                                raise InjectedDrop(
                                    "download stream interrupted"
                                )
                            if cancel_read is not None:
                                cancel_read.set()
                                await asyncio.Event().wait()
                        if size == SYNC_PART_BYTES:
                            provider.read_ms.append(
                                (perf_counter() - started) * 1000
                            )

                    async def aclose(self) -> None:
                        await body.aclose()
                        if cancel_read is not None:
                            provider.cancelled_read_closed = True

                response.stream = ReadBody()
                return response

        return httpx.AsyncClient(
            transport=ReadTransport(http2=False), timeout=timeout
        )

    def wrap_commands(self, sandbox: AsyncSandbox) -> None:
        run_command = sandbox.commands.run

        async def run(
            command: str,
            *,
            background: bool = False,
            stdin: bool = False,
            timeout: float | None = None,
            retain_output: bool = True,
            on_stdout: Callable[[str], None] | None = None,
            request_timeout: float | None = None,
        ) -> AsyncCommandHandle[None] | CommandResult[str]:
            if not background:
                return await run_command(
                    command, timeout=timeout, request_timeout=request_timeout
                )
            replied = asyncio.Event()
            chunks: list[str] = []

            def receive(chunk: str) -> None:
                if self.lose_control:
                    chunks.append(chunk)
                    if not chunk.endswith("\n"):
                        return
                    self.replies.append("".join(chunks))
                    chunks.clear()
                    if len(self.replies) == 1:
                        replied.set()
                        return
                    if on_stdout is not None:
                        on_stdout(self.replies[-1])
                elif on_stdout is not None:
                    on_stdout(chunk)

            process = await run_command(
                command,
                background=True,
                stdin=stdin,
                timeout=timeout,
                retain_output=False,
                on_stdout=receive,
                request_timeout=request_timeout,
            )
            send_stdin = process.send_stdin

            async def send(
                data: str, request_timeout: float | None = None
            ) -> None:
                if self.lose_control:
                    self.requests.append(data)
                await send_stdin(data, request_timeout=request_timeout)
                if self.lose_control and len(self.requests) == 1:
                    await asyncio.wait_for(replied.wait(), REQUEST_SECONDS)
                    raise InjectedDrop(
                        "control reply lost after ACK committed"
                    )

            self.monkeypatch.setattr(process, "send_stdin", send)
            return process

        self.monkeypatch.setattr(sandbox.commands, "run", run)


async def chunks(data: bytes) -> AsyncIterator[bytes]:
    yield data


async def exercise_archive(
    sandbox: AsyncSandbox,
    helper: GuestHelper,
    provider: LiveProvider,
) -> None:
    fixture = FIXTURES / "sync_archive/component_utf8_order.msync"
    archive = await helper.upload(chunks(fixture.read_bytes()))
    root = await helper.hydrate(
        root="main",
        path=REPLICA,
        incarnation=INCARNATION,
        revision=42,
        archive=archive,
    )
    assert root.cursor == 42
    await helper.drop_transfer(archive.id)
    assert await sandbox.files.exists(f"{REPLICA}/a/b")
    assert await sandbox.files.exists(f"{REPLICA}/𐀀")
    await sandbox.files.write(f"{REPLICA}/a/b/message", b"changed")
    capture = await helper.capture(
        root="main",
        incarnation=INCARNATION,
        epoch=1,
        attempt="live-capture",
        base=42,
        scratch=ScratchPolicy(include=(), ignore=()),
    )
    assert not capture.noop
    packed = b"".join(
        [part async for part in helper.download(capture.archive)]
    )
    assert b'"path":"a/b/message"' in packed and b"changed" in packed
    provider.lose_control = True
    ack = await helper.ack(
        root="main",
        incarnation=INCARNATION,
        attempt="live-capture",
        sha256=capture.archive.sha256,
        revision=43,
    )
    provider.lose_control = False
    assert ack.cursor == 43 and ack.sealed is None
    assert len(provider.requests) == len(provider.replies) == 2
    assert provider.requests[0] == provider.requests[1]
    assert provider.replies[0] == provider.replies[1]
    home = await sandbox.commands.run('printf "%s" "$HOME"')
    assert not await sandbox.files.exists(
        f"{home.stdout}/{SYNC_HOME}/{SYNC_TRANSFERS}/{capture.archive.id}"
    )


async def exercise_bulk(
    helper: GuestHelper,
    provider: LiveProvider,
    transport: E2BSyncTransport,
    full_parts: int,
    *,
    interrupt: bool,
) -> None:
    chunk_size = 128 * 1024
    blocks = [os.urandom(chunk_size) for _ in range(full_parts)]
    repeats = SYNC_PART_BYTES // chunk_size
    expected = sha256()
    produced = 0
    observed: list[tuple[int, int]] = []

    async def source() -> AsyncIterator[bytes]:
        nonlocal produced
        for block in blocks:
            for _ in range(repeats):
                expected.update(block)
                produced += len(block)
                yield block
        expected.update(BULK_TAIL)
        produced += len(BULK_TAIL)
        yield BULK_TAIL

    def observe_write(size: int) -> None:
        observed.append((size, produced))

    expected_sizes = [SYNC_PART_BYTES] * full_parts + [len(BULK_TAIL)]
    provider.lose_bulk = interrupt
    provider.observe_write = observe_write
    try:
        tracemalloc.start()
        transfer = await helper.upload(source())
        upload_peak = tracemalloc.get_traced_memory()[1]
        tracemalloc.stop()
        assert transfer.parts == len(expected_sizes)
        assert transfer.size == sum(expected_sizes)
        assert transfer.sha256 == expected.hexdigest()

        expected_writes = [
            (size, consumed)
            for size, consumed in zip(
                expected_sizes, accumulate(expected_sizes), strict=True
            )
            for _ in range(2)
        ]
        if interrupt:
            expected_writes.insert(0, expected_writes[0])
        assert observed == expected_writes

        tracemalloc.start()
        digest = sha256()
        downloaded_sizes = []
        async for part in helper.download(transfer):
            downloaded_sizes.append(len(part))
            digest.update(part)
        download_peak = tracemalloc.get_traced_memory()[1]
        assert downloaded_sizes == expected_sizes
        assert digest.hexdigest() == transfer.sha256
    finally:
        tracemalloc.stop()
        provider.lose_bulk = False
        provider.observe_write = None

    print(
        f"E2B Python {transfer.size} transfer bytes, "
        f"peak traced allocation upload {upload_peak}, download {download_peak} bytes"
    )
    assert max(upload_peak, download_peak) < PEAK_PARTS * SYNC_PART_BYTES
    if interrupt:
        assert 0 < provider.upload_prefix < SYNC_PART_BYTES
        assert 0 < provider.download_prefix < SYNC_PART_BYTES
        assert len(provider.writes) == full_parts + 1
        assert len(provider.reads) == transfer.parts + 1
        assert provider.writes[0] == provider.writes[1]
        assert provider.reads[0] == provider.reads[1]
        assert len(provider.write_ms) == len(provider.read_ms) == full_parts

        started = asyncio.Event()
        provider.cancel_read = started
        reading = asyncio.create_task(transport.download(transfer.id, 0))
        try:
            await asyncio.wait_for(started.wait(), REQUEST_SECONDS)
        finally:
            reading.cancel()
            with pytest.raises(asyncio.CancelledError):
                await reading
            provider.cancel_read = None
        assert provider.cancelled_read_closed
    await helper.drop_transfer(transfer.id)


async def run(sandbox: AsyncSandbox, command: str) -> str:
    result = await sandbox.commands.run(command, timeout=REQUEST_SECONDS)
    return result.stdout


async def wait_for(sandbox: AsyncSandbox, predicate: str) -> None:
    await run(
        sandbox,
        f"until {predicate}; do sleep 0.05; done",
    )


async def exercise_strict(
    sandbox: AsyncSandbox,
    helper: GuestHelper,
    *,
    home_freezer: bool,
) -> int:
    group = run_cgroup("sync-live", "writer")
    membership = f"0::{group.removeprefix('/sys/fs/cgroup')}"
    home = await run(sandbox, 'printf "%s" "$HOME"')
    admission = f"{home}/{SYNC_HOME}/{SYNC_ADMISSION}"
    ready = f"{REPLICA}/ready"
    heartbeat = f"{REPLICA}/heartbeat"
    program = ("python3", "-c", WRITER, ready, heartbeat)

    def command(generation: int, wrapper: str = STRICT_RUN_WRAPPER) -> str:
        argv = list(
            strict_run_argv(
                "sync-live", "writer", program, admission, generation
            )
        )
        assert tuple(argv[STRICT_RUN_PROGRAM_AT:]) == program
        assert argv[2] == STRICT_RUN_WRAPPER
        argv[2] = wrapper
        return " ".join(map(single_quote, argv))

    async def expect_launch_fenced(line: str, generation: int) -> None:
        gate = asyncio.Event()
        output: list[str] = []

        def receive(chunk: str) -> None:
            output.append(chunk)
            if "".join(output) == "ready\n":
                gate.set()

        start = await sandbox.commands.run(
            line,
            background=True,
            stdin=True,
            on_stdout=receive,
            timeout=REQUEST_SECONDS * 2,
            request_timeout=REQUEST_SECONDS,
        )
        await asyncio.wait_for(gate.wait(), REQUEST_SECONDS)
        assert (await helper.close_admission(generation)).state == "closed"
        await run(
            sandbox, f"grep -qx 'populated 0' {CGROUP_HOME}/cgroup.events"
        )
        await start.send_stdin("go\n", request_timeout=REQUEST_SECONDS)
        with pytest.raises(CommandExitException) as raced:
            await start.wait()
        assert raced.value.exit_code == 125
        assert f"{SYNC_FENCED_MARK} writer\n" in raced.value.stderr
        assert not await sandbox.files.exists(ready)
        assert not await sandbox.files.exists(heartbeat)
        assert (await helper.state()).group.populated is False

    assert (await helper.open_admission(2)).state == "open"
    with pytest.raises(CommandExitException) as stale:
        await run(sandbox, command(1))
    assert stale.value.exit_code == 125
    assert f"{SYNC_FENCED_MARK} writer\n" in stale.value.stderr
    await expect_launch_fenced(
        "printf 'ready\\n'; IFS= read -r release && exec " + command(2), 2
    )

    inner_shell = "( /bin/sh -c '"
    assert STRICT_RUN_WRAPPER.count(inner_shell) == 1
    at = STRICT_RUN_WRAPPER.index(inner_shell) + len(inner_shell)
    assert STRICT_RUN_WRAPPER[at:].startswith("fence() {")
    latch = 'printf "ready\\n"; IFS= read -r release || exit 1; '
    latched_wrapper = STRICT_RUN_WRAPPER[:at] + latch + STRICT_RUN_WRAPPER[at:]
    assert (
        latched_wrapper[:at] + latched_wrapper[at + len(latch) :]
        == STRICT_RUN_WRAPPER
    )
    assert (await helper.open_admission(3)).state == "open"
    await expect_launch_fenced(command(3, latched_wrapper), 3)

    assert (await helper.open_admission(4)).state == "open"
    await run(sandbox, command(4))
    await wait_for(sandbox, f"test -s {ready}")
    leader, pid, descendant = (await sandbox.files.read(ready)).splitlines()
    assert leader == descendant == membership
    assert (await run(sandbox, f"cat {group}/cgroup.procs")).split() == [pid]
    try:
        assert (await helper.close_admission(4)).state == "closed"
        populated = (await helper.state()).group
        assert populated.populated is True and populated.frozen is False
        assert [
            (row.tag, row.run, row.pids) for row in populated.blocking
        ] == [("sync-live", "writer", (int(pid),))]
        if not home_freezer:
            tag_freezer = f"{group.rsplit('/', 1)[0]}/cgroup.freeze"
            mode = (await run(sandbox, f"stat -c %a {tag_freezer}")).strip()
            deny = f"chmod a-w {tag_freezer}"
            await run(sandbox, f"{deny} || sudo -n {deny}")
            try:
                with pytest.raises(GuestHelperError) as failure:
                    await helper.freeze()
                assert failure.value.code == "freezer_unavailable"
                assert (await helper.state()).group.frozen is False
                print("E2B Python denied tag freezer: freezer_unavailable")
            finally:
                restore = f"chmod {int(mode)} {tag_freezer}"
                await run(sandbox, f"{restore} || sudo -n {restore}")
        cursor = (await helper.state("main")).roots[0].cursor
        assert cursor == 43
        fixture = (
            FIXTURES / "sync_archive/apply_replacements.msync"
        ).read_bytes()
        # The cursor fields keep their width, so only the end digest changes.
        control_start = len(b"MSYNC1\n")
        control_size = int.from_bytes(
            fixture[control_start : control_start + 4], "big"
        )
        control_end = control_start + 4 + control_size
        end = fixture.rindex(b'{"bytes":')
        old_digest = sha256(fixture[: end - 4]).hexdigest().encode()
        assert old_digest in fixture[end:]
        control = fixture[:control_end]
        assert b'"base":41,' in control and b'"target":42,' in control
        control = control.replace(b'"base":41,', f'"base":{cursor},'.encode())
        control = control.replace(
            b'"target":42,', f'"target":{cursor + 1},'.encode()
        )
        assert len(control) == control_end
        patch = control + fixture[control_end : end - 4]
        digest = sha256(patch).hexdigest().encode()
        patch += fixture[end - 4 :].replace(old_digest, digest, 1)
        archive = await helper.upload(chunks(patch))
        assert (await helper.freeze()).frozen is True
        frozen_bytes = bytes(
            await sandbox.files.read(heartbeat, format="bytes")
        )
        size = len(frozen_bytes)
        assert size > 0
        try:
            with pytest.raises(GuestHelperError) as failure:
                await helper.apply(
                    root="main",
                    incarnation=INCARNATION,
                    base=cursor,
                    revision=cursor + 1,
                    archive=archive,
                )
            detail = failure.value.detail
            assert detail.code == "busy"
            assert detail.blocking == populated.blocking
        finally:
            await helper.drop_transfer(archive.id)
        assert (await helper.state("main")).roots[0].cursor == 43
        assert await sandbox.files.read(f"{REPLICA}/a/b/message") == "changed"
        assert not await sandbox.files.exists(f"{REPLICA}/a-/sub/body")

        capture = await helper.capture(
            root="main",
            incarnation=INCARNATION,
            epoch=2,
            attempt="frozen-writer",
            base=43,
            scratch=ScratchPolicy(include=(), ignore=()),
        )
        assert not capture.noop
        packed = b"".join(
            [part async for part in helper.download(capture.archive)]
        )
        header_end = (
            f'"path":"heartbeat","sha256":"{sha256(frozen_bytes).hexdigest()}",'
            f'"size":{size},"type":"file"}}'
        ).encode()
        offset = packed.index(header_end) + len(header_end)
        assert packed[offset : offset + size] == frozen_bytes
        assert (await helper.state()).group.frozen is True
        assert (
            await sandbox.files.read(heartbeat, format="bytes") == frozen_bytes
        )
        ack = await helper.ack(
            root="main",
            incarnation=INCARNATION,
            attempt="frozen-writer",
            sha256=capture.archive.sha256,
            revision=44,
        )
        assert ack.cursor == 44 and ack.sealed is None
        assert (await helper.state()).group.frozen is True
        assert (
            await sandbox.files.read(heartbeat, format="bytes") == frozen_bytes
        )
    finally:
        assert (await helper.thaw()).frozen is False
    await wait_for(sandbox, f'test "$(stat -c %s {heartbeat})" -gt {size}')
    await run(sandbox, f"kill {int(pid)}")
    await wait_for(
        sandbox, f"grep -qx 'populated 0' {CGROUP_HOME}/cgroup.events"
    )
    assert (await helper.state()).group.populated is False
    return 44


async def test_live_e2b_sync_transport(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    sandbox = await AsyncSandbox.create(
        timeout=LEASE_SECONDS,
        request_timeout=REQUEST_SECONDS,
        secure=True,
        metadata={
            "mirage_sync_gate": os.environ.get(
                "MIRAGE_SYNC_GATE_RUN", "transport-python"
            )
        },
    )
    try:
        print(f"E2B Python sandbox {sandbox.sandbox_id}", flush=True)
        async with asyncio.timeout(220):
            info = await sandbox.get_info()
            assert (await run(sandbox, CGROUP_LINE)).strip() == CGROUP_MARK
            provider = LiveProvider(sandbox.sandbox_id, monkeypatch)
            transport = E2BSyncTransport(sandbox.sandbox_id, provider)
            helper = GuestHelper(transport)
            assert (await transport.reach()).state == "running"
            probe = await helper.probe()
            print(f"E2B Python cgroup probe {probe.cgroup}", flush=True)
            assert probe.cgroup.v2
            capabilities = await run(sandbox, CAPABILITIES)
            print(capabilities, end="", flush=True)
            assert probe.cgroup.freezer
            assert (await helper.open_admission(1)).state == "open"
            assert (await helper.close_admission(1)).state == "closed"

            await exercise_archive(sandbox, helper, provider)
            print(f"E2B template {info.template_id}, envd {info.envd_version}")
            for full_parts in BULK_PART_COUNTS:
                await exercise_bulk(
                    helper,
                    provider,
                    transport,
                    full_parts,
                    interrupt=full_parts == max(BULK_PART_COUNTS),
                )
            print(
                "E2B Python successful 4 MiB SDK write ms:",
                [round(ms, 1) for ms in provider.write_ms],
            )
            print(
                "E2B Python successful 4 MiB HTTP/1.1 read ms:",
                [round(ms, 1) for ms in provider.read_ms],
            )
            cursor = await exercise_strict(
                sandbox,
                helper,
                home_freezer="home_freezer_writable=yes" in capabilities,
            )

            with pytest.raises(InjectedDrop, match="pause acknowledgment"):
                await transport.pause()
            assert (
                await provider.get_info(sandbox.sandbox_id)
            ).state == "paused"
            assert (await transport.reach()).state == "running"
            assert (await helper.state("main")).roots[0].cursor == cursor
            with pytest.raises(InjectedDrop, match="stop acknowledgment"):
                await transport.stop()
            assert (await transport.reach()).state == "destroyed"
    finally:
        await sandbox.kill(request_timeout=REQUEST_SECONDS)
        print(
            f"E2B Python sandbox {sandbox.sandbox_id} cleanup complete",
            flush=True,
        )

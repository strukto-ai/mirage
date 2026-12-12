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
import posixpath
import shlex
from hashlib import sha256
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock, call

import httpx
import pytest

from mirage.machine.constants import SYNC_HOME, SYNC_PART_BYTES
from mirage.machine.e2b import sync_transport
from mirage.machine.e2b.sync_transport import E2BSyncTransport
from mirage.machine.sync.guest_helper import (
    HELPER_BYTES,
    HELPER_NAME,
    GuestChannelLost,
    GuestHelper,
    GuestReach,
    GuestTransfer,
)

ID = "recorded-sandbox"
USER_HOME = "/home/sandbox's space"
HOME = f"{USER_HOME}/{SYNC_HOME}"
FILE_URL = "https://envd.invalid/files"


def download_url(path):
    return str(httpx.URL(FILE_URL, params={"path": path, "signature": "test"}))


class SandboxNotFoundError(Exception):
    pass


class FakeCommand:
    def __init__(self, pid, mode, on_stdout, after_send):
        self.pid = pid
        self.mode = mode
        self.exit_code = None
        self.running = True
        self._on_stdout = on_stdout
        self._after_send = after_send
        self._exit = asyncio.get_running_loop().create_future()
        self.sent = []
        self.kill = AsyncMock(side_effect=self._kill)
        self.close_stdin = AsyncMock(side_effect=self._close_stdin)
        self.disconnect = AsyncMock()

    async def _close_stdin(self, **_options):
        self.finish()

    async def _kill(self):
        self.finish()
        return True

    async def send_stdin(self, line, **_options):
        self.sent.append(line)
        self._after_send(self, line)

    async def wait(self):
        return await self._exit

    def stdout(self, *chunks):
        for chunk in chunks:
            self._on_stdout(chunk)

    def finish(self):
        self.running = False
        if not self._exit.done():
            self.exit_code = 0
            self._exit.set_result(SimpleNamespace(stdout=None))

    def drop(self, error):
        self._exit.set_exception(error)


class FakeCommands:
    def __init__(self):
        self.processes = []
        self.home = Mock(return_value=f"{USER_HOME}/")
        self.after_send = self.echo

    async def list(self, **_options):
        return [process for process in self.processes if process.running]

    async def kill(self, pid, **_options):
        return await self.processes[pid].kill()

    @staticmethod
    def echo(process, line):
        process.stdout(line[:1], line[1:-1], "\n")

    async def run(
        self, command, *, on_stdout=None, retain_output=True, **options
    ):
        if on_stdout is None:
            assert command == "printf '%s' \"$HOME\""
            return SimpleNamespace(stdout=self.home())

        mode = shlex.split(command)[4]
        assert mode in {"serve", "once"}
        assert shlex.split(command) == [
            "exec",
            "python3",
            "-I",
            f"{HOME}/{HELPER_NAME}",
            mode,
            "--home",
            HOME,
        ]
        assert {
            key: options[key] for key in ("background", "stdin", "timeout")
        } == {"background": True, "stdin": True, "timeout": 0}
        assert retain_output is False
        process = FakeCommand(
            len(self.processes), mode, on_stdout, self.after_send
        )
        self.processes.append(process)
        return process


class FakeFiles:
    def __init__(self):
        self.stored = {}
        self.directories = set()
        self.exists = AsyncMock(side_effect=self._exists)
        self.write = AsyncMock(side_effect=self._write)
        self.rename = AsyncMock(side_effect=self._rename)
        self.remove = AsyncMock(side_effect=self._remove)

    async def _exists(self, path):
        return path in self.stored

    async def _write(self, path, data):
        self.directories.add(posixpath.dirname(path))
        self.stored[path] = data
        return SimpleNamespace(path=path)

    async def _rename(self, source, destination):
        assert posixpath.dirname(destination) in self.directories
        self.stored[destination] = self.stored.pop(source)
        return SimpleNamespace(path=destination)

    async def _remove(self, path):
        self.stored.pop(path)

    async def make_dir(self, path):
        self.directories.add(path)
        return True


class FakeFileStream(httpx.AsyncByteStream):
    def __init__(self, chunks):
        self.chunks = chunks
        self.aclose = AsyncMock()

    async def __aiter__(self):
        for chunk in self.chunks:
            yield chunk


class FakeProvider:
    sandbox_not_found = SandboxNotFoundError

    def __init__(self):
        self.state = "running"
        self.commands = FakeCommands()
        self.files = FakeFiles()
        self.download_url = Mock(side_effect=download_url)
        self.get_info = AsyncMock(side_effect=self._get_info)
        self.connect = AsyncMock(side_effect=self._connect)
        self.pause = AsyncMock(side_effect=self._pause)
        self.kill = AsyncMock(side_effect=self._kill)

    async def _get_info(self, sandbox_id):
        if self.state == "destroyed":
            raise SandboxNotFoundError()
        return SimpleNamespace(sandbox_id=sandbox_id, state=self.state)

    async def _connect(self, sandbox_id):
        if self.state == "destroyed":
            raise SandboxNotFoundError()
        self.state = "running"
        return SimpleNamespace(
            sandbox_id=sandbox_id,
            commands=self.commands,
            files=self.files,
            download_url=self.download_url,
        )

    async def _pause(self, _sandbox_id):
        if self.state == "destroyed":
            raise SandboxNotFoundError()
        changed = self.state != "paused"
        self.state = "paused"
        return changed

    async def _kill(self, _sandbox_id):
        changed = self.state != "destroyed"
        self.state = "destroyed"
        return changed


@pytest.mark.asyncio
async def test_reaches_resumes_pauses_and_stops_only_the_recorded_sandbox():
    provider = FakeProvider()
    provider.state = "paused"
    transport = E2BSyncTransport(ID, provider)

    assert await transport.reach() == GuestReach(state="running")
    assert provider.state == "running"
    provider.commands.home.assert_not_called()
    await transport.pause()
    await transport.pause()
    assert provider.state == "paused"
    assert await transport.reach() == GuestReach(state="running")
    await transport.stop()
    await transport.stop()
    await transport.pause()
    assert await transport.reach() == GuestReach(state="destroyed")

    assert provider.get_info.await_args_list == [call(ID)] * 3
    assert provider.connect.await_args_list == [call(ID)] * 2
    assert provider.pause.await_args_list == [call(ID)] * 3
    assert provider.kill.await_args_list == [call(ID)] * 2


@pytest.mark.asyncio
async def test_classifies_only_a_typed_sandbox_404_as_destruction():
    provider = FakeProvider()
    transport = E2BSyncTransport(ID, provider)
    unavailable = RuntimeError("Gateway unavailable")

    provider.get_info.side_effect = unavailable
    with pytest.raises(RuntimeError) as failure:
        await transport.reach()
    assert failure.value is unavailable
    provider.connect.assert_not_called()
    provider.get_info.side_effect = provider._get_info
    provider.connect.side_effect = unavailable
    with pytest.raises(RuntimeError) as failure:
        await transport.reach()
    assert failure.value is unavailable
    provider.connect.side_effect = SandboxNotFoundError()
    assert await transport.reach() == GuestReach(state="destroyed")

    provider.pause.side_effect = unavailable
    with pytest.raises(RuntimeError) as failure:
        await transport.pause()
    assert failure.value is unavailable
    provider.kill.side_effect = unavailable
    with pytest.raises(RuntimeError) as failure:
        await transport.stop()
    assert failure.value is unavailable
    provider.kill.side_effect = SandboxNotFoundError()
    await transport.stop()


@pytest.mark.asyncio
async def test_cleanup_failures_are_logged_before_stopping_sandbox(
    caplog, monkeypatch
):
    monkeypatch.setattr(sync_transport, "GRACE_SECONDS", 0)
    provider = FakeProvider()
    transport = E2BSyncTransport(ID, provider)
    await transport.exchange("{}\n")
    process = provider.commands.processes[0]
    process.close_stdin.side_effect = None
    process.kill.side_effect = RuntimeError("kill unavailable")

    async def failed_disconnect():
        process.finish()
        raise RuntimeError("disconnect unavailable")

    process.disconnect.side_effect = failed_disconnect
    with caplog.at_level("DEBUG", logger=sync_transport.__name__):
        await transport.stop()
    assert "was not killed" in caplog.text
    assert "was not disconnected" in caplog.text
    provider.kill.assert_awaited_once_with(ID)


@pytest.mark.asyncio
async def test_installs_once_and_serializes_frames_across_a_stream_drop():
    provider = FakeProvider()
    transport = E2BSyncTransport(ID, provider)
    first_sent = asyncio.get_running_loop().create_future()

    def partial_output(process, line):
        process.stdout(line[:2])
        first_sent.set_result(process)

    provider.commands.after_send = partial_output
    line = '{"first":"æ"}\n'
    first = asyncio.create_task(transport.exchange(line))
    dropped = await first_sent
    assert dropped.sent == [line]

    provider.commands.after_send = provider.commands.echo
    replay = asyncio.create_task(transport.exchange(line))
    later = asyncio.create_task(transport.exchange('{"next":true}\n'))
    error = RuntimeError("Stream dropped")
    dropped.drop(error)

    with pytest.raises(GuestChannelLost) as failure:
        await first
    assert failure.value.__cause__ is error
    assert await replay == line
    assert await later == '{"next":true}\n'
    assert [process.sent for process in provider.commands.processes] == [
        [line],
        [line, '{"next":true}\n'],
    ]
    dropped.close_stdin.assert_awaited_once()
    dropped.kill.assert_not_awaited()
    dropped.disconnect.assert_awaited_once()
    assert provider.connect.await_args_list == [call(ID)] * 2
    provider.commands.home.assert_called_once()

    helper = f"{HOME}/{HELPER_NAME}"
    assert provider.files.exists.await_args_list == [call(helper)] * 2
    provider.files.write.assert_awaited_once()
    assert provider.files.rename.await_args.args[1] == helper
    assert provider.files.stored == {helper: HELPER_BYTES}
    await transport.stop()


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["eof", "multiple lines", "oversized line"])
async def test_invalid_stream_fails_the_pending_exchange_and_closes_process(
    mode,
):
    provider = FakeProvider()
    transport = E2BSyncTransport(ID, provider)

    def invalid_reply(process, _line):
        if mode == "eof":
            process.finish()
        elif mode == "multiple lines":
            process.stdout("{}\n{}\n")
        else:
            process.stdout("é" * 32_768, "\n")

    provider.commands.after_send = invalid_reply
    with pytest.raises(GuestChannelLost):
        await transport.exchange("{}\n")
    provider.commands.processes[0].kill.assert_not_awaited()
    provider.commands.processes[0].disconnect.assert_awaited_once()


@pytest.mark.asyncio
async def test_stalled_stream_times_out(monkeypatch):
    monkeypatch.setattr(sync_transport, "BUSY_TIMEOUT_SECONDS", 0)
    provider = FakeProvider()
    transport = E2BSyncTransport(ID, provider)
    provider.commands.after_send = Mock()

    with pytest.raises(GuestChannelLost, match="timed out"):
        await transport.exchange("{}\n")
    provider.commands.processes[0].close_stdin.assert_awaited_once()
    provider.commands.processes[0].kill.assert_not_awaited()
    await transport.pause()
    provider.pause.assert_awaited_once_with(ID)


@pytest.mark.asyncio
async def test_incomplete_helper_install_is_not_published():
    provider = FakeProvider()
    transport = E2BSyncTransport(ID, provider)
    helper = f"{HOME}/{HELPER_NAME}"

    async def partial_write(path, data):
        provider.files.stored[path] = data[:1]
        raise RuntimeError("Helper upload cut short")

    provider.files.write.side_effect = partial_write
    with pytest.raises(GuestChannelLost):
        await transport.exchange("{}\n")
    assert provider.files.stored == {}
    assert provider.commands.processes == []
    provider.files.remove.assert_awaited_once()

    provider.files.write.side_effect = provider.files._write
    assert await transport.exchange("{}\n") == "{}\n"
    assert provider.files.stored == {helper: HELPER_BYTES}
    await transport.stop()


@pytest.mark.asyncio
async def test_publishes_only_completed_parts_even_if_an_abandoned_write_arrives_late(
    httpx_mock,
):
    provider = FakeProvider()
    transport = E2BSyncTransport(ID, provider)
    data = bytes([0, 255])
    failure = RuntimeError("Part upload cut short")

    async def partial_write(path, contents):
        provider.files.stored[path] = contents[:1]
        raise failure

    with pytest.raises(ValueError, match="Invalid"):
        await transport.upload("../escape", 0, data)
    with pytest.raises(ValueError, match="Invalid"):
        await transport.upload("part\n", 0, data)
    with pytest.raises(ValueError, match="Invalid"):
        await transport.download("part", 2**53)
    with pytest.raises(ValueError, match="Invalid"):
        await transport.upload("part", 0, bytes(SYNC_PART_BYTES + 1))
    provider.connect.assert_not_called()

    provider.files.write.side_effect = partial_write
    with pytest.raises(RuntimeError) as raised:
        await transport.upload("attempt_01", 4, data)
    assert raised.value is failure
    provider.files.write.side_effect = provider.files._write
    await transport.upload("attempt_01", 4, data)

    first, second = (
        written.args[0] for written in provider.files.write.await_args_list
    )
    assert first != second
    assert all(
        path.startswith(f"{HOME}/transfers/.stage/")
        for path in (first, second)
    )
    path = f"{HOME}/transfers/attempt_01/4"
    assert provider.files.rename.await_args.args == (second, path)
    provider.files.stored[first] = b"a late partial write"

    def serve_part(request):
        return httpx.Response(
            200,
            stream=FakeFileStream(
                [provider.files.stored[request.url.params["path"]]]
            ),
        )

    httpx_mock.add_callback(serve_part, method="GET", url=download_url(path))
    assert await transport.download("attempt_01", 4) == data
    provider.download_url.assert_called_once_with(path)
    assert provider.connect.await_args_list == [call(ID)] * 2
    provider.commands.home.assert_called_once()
    provider.files.exists.assert_not_called()
    assert provider.commands.processes == []


@pytest.mark.asyncio
async def test_replays_identical_frame_in_once_after_two_lost_serve_streams():
    provider = FakeProvider()
    transport = E2BSyncTransport(ID, provider)
    helper = GuestHelper(transport)

    def transient_stream(process, line):
        if process.mode == "serve":
            process.drop(RuntimeError("Persistent streams unavailable"))
            return
        frame = json.loads(line)
        process.stdout(
            json.dumps(
                {
                    "v": 1,
                    "id": frame["id"],
                    "ok": True,
                    "admission": {
                        "state": "closed",
                        "generation": frame["generation"],
                    },
                }
            )
            + "\n"
        )
        process.finish()

    provider.commands.after_send = transient_stream
    assert (await helper.close_admission(5)).generation == 5
    assert (await helper.close_admission(6)).generation == 6
    serve_a, serve_b, once_a, once_b = provider.commands.processes
    assert [process.mode for process in provider.commands.processes] == [
        "serve",
        "serve",
        "once",
        "once",
    ]
    assert serve_a.sent == serve_b.sent == once_a.sent
    assert once_a.sent != once_b.sent


@pytest.mark.asyncio
async def test_oversized_download_stops_reading_and_closes_stream(httpx_mock):
    provider = FakeProvider()
    transport = E2BSyncTransport(ID, provider)

    def chunks():
        yield bytes(SYNC_PART_BYTES)
        yield b"+"
        pytest.fail("Read beyond the overflow")

    stream = FakeFileStream(chunks())
    httpx_mock.add_response(
        method="GET",
        url=download_url(f"{HOME}/transfers/test/0"),
        stream=stream,
    )
    with pytest.raises(ValueError, match="Invalid sync transfer part size"):
        await transport.download("test", 0)
    stream.aclose.assert_awaited_once()


@pytest.mark.asyncio
async def test_cancelled_download_closes_its_body_and_releases_the_lock(
    httpx_mock,
):
    provider = FakeProvider()
    transport = E2BSyncTransport(ID, provider)
    reading = asyncio.Event()

    class StalledBody(FakeFileStream):
        async def __aiter__(self):
            yield b"part"
            reading.set()
            await asyncio.Future()

    stream = StalledBody(iter(()))
    httpx_mock.add_response(
        method="GET",
        url=download_url(f"{HOME}/transfers/test/0"),
        stream=stream,
    )
    download = asyncio.create_task(transport.download("test", 0))
    async with asyncio.timeout(1):
        await reading.wait()
    download.cancel()
    with pytest.raises(asyncio.CancelledError):
        await download
    stream.aclose.assert_awaited_once()
    await transport.pause()
    provider.pause.assert_awaited_once_with(ID)


@pytest.mark.asyncio
async def test_interrupted_http_body_replays_the_same_part(
    httpx_mock, monkeypatch
):
    provider = FakeProvider()
    helper = GuestHelper(E2BSyncTransport(ID, provider))
    payload = b"part contents"
    part = f"{HOME}/transfers/test/0"
    url = download_url(part)
    client = httpx.AsyncClient
    protocols = []

    def open_client(**options):
        protocols.append(options["http2"])
        return client(**options)

    monkeypatch.setattr(
        sync_transport, "httpx", SimpleNamespace(AsyncClient=open_client)
    )

    def interrupted():
        yield payload[:4]
        raise httpx.ReadError("mid-part drop")

    dropped = FakeFileStream(interrupted())
    complete = FakeFileStream([payload[:4], payload[4:]])
    httpx_mock.add_response(method="GET", url=url, stream=dropped)
    httpx_mock.add_response(method="GET", url=url, stream=complete)
    ref = GuestTransfer("test", 1, len(payload), sha256(payload).hexdigest())
    assert [data async for data in helper.download(ref)] == [payload]
    assert protocols == [False, False]
    assert provider.download_url.call_args_list == [call(part), call(part)]
    assert [str(request.url) for request in httpx_mock.get_requests()] == [
        url,
        url,
    ]
    dropped.aclose.assert_awaited_once()
    complete.aclose.assert_awaited_once()


@pytest.mark.asyncio
async def test_stalled_startup_is_bounded(monkeypatch):
    monkeypatch.setattr(sync_transport, "START_TIMEOUT_SECONDS", 0.01)
    provider = FakeProvider()
    transport = E2BSyncTransport(ID, provider)

    async def stalled_connect(_sandbox_id):
        await asyncio.Future()

    provider.connect.side_effect = stalled_connect
    async with asyncio.timeout(1):
        with pytest.raises(GuestChannelLost, match="timed out"):
            await transport.exchange("{}\n")
        await transport.stop()
    provider.kill.assert_awaited_once_with(ID)


@pytest.mark.asyncio
async def test_retirement_polls_for_exit_while_the_watcher_is_stalled(
    monkeypatch,
):
    monkeypatch.setattr(sync_transport, "EXIT_POLL_SECONDS", 0)
    provider = FakeProvider()
    transport = E2BSyncTransport(ID, provider)
    await transport.exchange("{}\n")
    process = provider.commands.processes[0]

    async def list_after_eof(**_options):
        if provider.commands.list.await_count == 1:
            return [process]
        process.running = False
        return []

    provider.commands.list = AsyncMock(side_effect=list_after_eof)
    process.close_stdin.side_effect = None
    async with asyncio.timeout(1):
        await transport.pause()

    assert provider.commands.list.await_count == 2
    assert process.exit_code is None
    process.close_stdin.assert_awaited_once()
    process.kill.assert_not_awaited()
    process.disconnect.assert_awaited_once()
    provider.pause.assert_awaited_once_with(ID)


@pytest.mark.asyncio
async def test_retirement_uses_watcher_exit_while_process_list_is_stalled():
    provider = FakeProvider()
    transport = E2BSyncTransport(ID, provider)
    await transport.exchange("{}\n")
    process = provider.commands.processes[0]
    process.close_stdin.side_effect = None
    listing = asyncio.Event()
    list_cancelled = asyncio.Event()

    async def stalled_list(**_options):
        listing.set()
        try:
            await asyncio.Future()
        finally:
            list_cancelled.set()

    provider.commands.list = AsyncMock(side_effect=stalled_list)
    async with asyncio.timeout(1), asyncio.TaskGroup() as tasks:
        tasks.create_task(transport.pause())
        await listing.wait()
        process.finish()
        process.exit_code = None

    assert list_cancelled.is_set()
    process.kill.assert_not_awaited()
    process.disconnect.assert_awaited_once()
    provider.pause.assert_awaited_once_with(ID)


@pytest.mark.asyncio
async def test_replay_gets_a_fresh_startup_budget_after_retirement(
    monkeypatch,
):
    monkeypatch.setattr(sync_transport, "GRACE_SECONDS", 0)
    monkeypatch.setattr(sync_transport, "START_TIMEOUT_SECONDS", 0.01)
    monkeypatch.setattr(sync_transport, "CLEANUP_TIMEOUT_SECONDS", 0.05)
    provider = FakeProvider()
    transport = E2BSyncTransport(ID, provider)

    def drop(process, _line):
        process.close_stdin.side_effect = None
        process.kill.side_effect = None
        process.kill.return_value = True
        process.drop(RuntimeError("Stream dropped"))

    provider.commands.after_send = drop
    with pytest.raises(GuestChannelLost):
        await transport.exchange("{}\n")
    process = provider.commands.processes[0]
    assert process.running

    list_running = provider.commands.list

    async def list_after_drop(**options):
        if provider.commands.list.await_count == 1:
            await asyncio.Future()
        return await list_running(**options)

    provider.commands.list = AsyncMock(side_effect=list_after_drop)
    process.close_stdin.side_effect = process._close_stdin
    provider.commands.after_send = provider.commands.echo
    async with asyncio.timeout(1):
        assert await transport.exchange("{}\n") == "{}\n"
        await transport.stop()
    assert len(provider.commands.processes) == 2


@pytest.mark.asyncio
@pytest.mark.parametrize("kill_acknowledged", [False, True])
async def test_uncertain_termination_fences_replay_but_allows_exact_id_stop(
    monkeypatch, kill_acknowledged
):
    monkeypatch.setattr(sync_transport, "GRACE_SECONDS", 0.01)
    monkeypatch.setattr(sync_transport, "CLEANUP_TIMEOUT_SECONDS", 0.01)
    provider = FakeProvider()
    transport = E2BSyncTransport(ID, provider)

    async def hanging(**_options):
        await asyncio.Future()

    def dropped(process, _line):
        process.close_stdin.side_effect = hanging
        if kill_acknowledged:
            process.kill.side_effect = None
            process.kill.return_value = True
        else:
            process.kill.side_effect = hanging
        process.disconnect.side_effect = hanging
        process.drop(RuntimeError("Stream dropped"))

    provider.commands.after_send = dropped
    async with asyncio.timeout(1):
        with pytest.raises(GuestChannelLost):
            await transport.exchange("{}\n")
        with pytest.raises(GuestChannelLost, match="termination"):
            await transport.exchange("{}\n")
        with pytest.raises(GuestChannelLost, match="termination"):
            await transport.pause()
        provider.pause.assert_not_awaited()
        assert len(provider.commands.processes) == 1
        await transport.stop()
    process = provider.commands.processes[0]
    process.close_stdin.assert_awaited()
    process.kill.assert_awaited()
    provider.kill.assert_awaited_once_with(ID)


@pytest.mark.asyncio
@pytest.mark.parametrize("line", ["{}", "{}\n{}\n", "é" * 32_768 + "\n"])
async def test_rejects_invalid_input_frame_before_connecting(line):
    provider = FakeProvider()
    transport = E2BSyncTransport(ID, provider)
    with pytest.raises(ValueError, match="Invalid input frame"):
        await transport.exchange(line)
    provider.connect.assert_not_awaited()

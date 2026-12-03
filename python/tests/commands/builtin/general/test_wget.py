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
from collections.abc import AsyncIterator
from dataclasses import replace

import pytest

from mirage.accessor.base import NOOPAccessor
from mirage.commands.builtin.errors import HttpConnectError, HttpTimeoutError
from mirage.commands.builtin.general.wget import wget
from mirage.commands.builtin.utils.http import HttpResponse
from mirage.commands.config import Context
from mirage.commands.errors import UsageError
from mirage.io.types import IOResult, materialize
from mirage.types import MountMode, PathSpec
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace
from mirage.workspace.files import Files


def _ok(
    body: bytes = b"file-body", status: int = 200, reason: str = "OK"
) -> HttpResponse:
    return HttpResponse(
        status=status, reason=reason, body=body, url="http://x.test/f"
    )


def _stub(monkeypatch, resp=None, exc=None) -> list[str]:
    calls: list[str] = []

    async def fake(
        url, headers=None, timeout=30, follow_redirects=True, stream=False
    ):
        calls.append(url)
        if exc is not None:
            raise exc
        return resp if resp is not None else _ok()

    monkeypatch.setitem(wget.__wrapped__.__globals__, "http_get", fake)
    return calls


def _run(
    *texts: str, dispatch=None, cwd=None, **flags
) -> tuple[bytes, object]:
    base = cwd or "/"
    spec = PathSpec(virtual=base, directory=base, vfs_path="", resolved=False)
    vfs = Files(dispatch, log_ops=False) if dispatch is not None else None
    ctx = Context(vfs=vfs, cwd=spec, flags=flags)

    async def run() -> tuple[bytes, IOResult]:
        body, io = await wget(NOOPAccessor(), [], list(texts), ctx)
        return await materialize(body), io

    return asyncio.run(run())


def _run_writing(
    *texts: str, **flags
) -> tuple[bytes, IOResult, dict[str, bytes]]:
    """Run wget with a dispatcher that keeps what each write sent."""
    written: dict[str, bytes] = {}

    async def dispatch(op, scope, **kwargs):
        written[scope.virtual] = await materialize(kwargs["data"])

    body, io = _run(*texts, dispatch=dispatch, **flags)
    return body, io, written


def test_missing_url_is_usage_error_exit_1():
    with pytest.raises(UsageError) as excinfo:
        asyncio.run(wget(NOOPAccessor(), [], [], Context()))
    assert excinfo.value.exit_code == 1
    assert "wget: missing URL" in str(excinfo.value)


def test_saves_url_basename_and_reports_on_stderr(monkeypatch):
    _stub(monkeypatch)
    body, io, written = _run_writing("http://x.test/path/doc.pdf")
    assert body == b""
    assert written == {"/doc.pdf": b"file-body"}
    assert b"'doc.pdf' saved [9/9]" in io.stderr


def test_args_O_sets_destination(monkeypatch):
    _stub(monkeypatch)
    _body, io, written = _run_writing(
        "http://x.test/f", args_O="/tmp/dest.bin"
    )
    assert written == {"/tmp/dest.bin": b"file-body"}


def test_sends_wgets_own_headers(monkeypatch):
    # GNU Wget 1.25.0 names itself, takes anything and asks for the bytes
    # as stored, on every request.
    seen: list[dict[str, str] | None] = []

    async def fake(
        url, headers=None, timeout=30, follow_redirects=True, stream=False
    ):
        seen.append(headers)
        return _ok()

    monkeypatch.setitem(wget.__wrapped__.__globals__, "http_get", fake)
    _run_writing("http://x.test/f", args_O="/tmp/d", q=True)
    assert seen == [
        {
            "User-Agent": "Wget/1.25.0",
            "Accept": "*/*",
            "Accept-Encoding": "identity",
            "Connection": "Keep-Alive",
        }
    ]


def test_quiet_silences_the_report(monkeypatch):
    _stub(monkeypatch)
    _body, io = _run("http://x.test/f", args_O="/tmp/d", q=True)
    assert io.exit_code == 0
    assert io.stderr == b""


def test_404_is_exit_8_and_creates_an_empty_destination(monkeypatch):
    _stub(monkeypatch, resp=_ok(b"not found", 404, "Not Found"))
    _body, io, written = _run_writing(
        "http://x.test/missing", args_O="/tmp/w.txt"
    )
    assert io.exit_code == 8
    assert b"ERROR 404: Not Found." in io.stderr
    assert written == {"/tmp/w.txt": b""}


def test_quiet_keeps_exit_8_without_message(monkeypatch):
    _stub(monkeypatch, resp=_ok(b"x", 404, "Not Found"))
    _body, io = _run("http://x.test/missing", args_O="/tmp/w.txt", q=True)
    assert io.exit_code == 8
    assert io.stderr == b""


def test_refused_connection_is_exit_4(monkeypatch):
    _stub(monkeypatch, exc=HttpConnectError("127.0.0.1", 1))
    _body, io = _run("http://127.0.0.1:1/f", args_O="/tmp/w.txt")
    assert io.exit_code == 4
    assert b"failed: Connection refused." in io.stderr


def test_spider_reports_on_stderr_without_writing(monkeypatch):
    _stub(monkeypatch)
    body, io, written = _run_writing("http://x.test/exists", spider=True)
    assert io.exit_code == 0
    assert body == b""
    assert written == {}
    assert io.stderr == b"Remote file exists.\n"


def test_spider_on_404_is_exit_8_with_broken_link(monkeypatch):
    _stub(monkeypatch, resp=_ok(b"x", 404, "Not Found"))
    _body, io = _run("http://x.test/missing", spider=True)
    assert io.exit_code == 8
    assert io.stderr == b"Remote file does not exist -- broken link!!!\n"


def test_spider_quiet_is_silent(monkeypatch):
    _stub(monkeypatch)
    _body, io = _run("http://x.test/exists", spider=True, q=True)
    assert io.exit_code == 0
    assert io.stderr == b""


@pytest.mark.parametrize("quiet", [False, True])
def test_write_failure_is_exit_1_naming_the_path(monkeypatch, quiet):
    # GNU Wget 1.25.0: `wget -q -O /nonexistent/out URL` still prints
    # "/nonexistent/out: No such file or directory" and exits 1.
    _stub(monkeypatch)

    async def boom(op, scope, **kwargs):
        raise FileNotFoundError("/tmp/nope/w.txt")

    _body, io = _run(
        "http://x.test/f", args_O="/tmp/nope/w.txt", dispatch=boom, q=quiet
    )
    assert io.exit_code == 1
    assert io.stderr == b"/tmp/nope/w.txt: No such file or directory\n"


def test_write_error_outside_the_fs_family_propagates(monkeypatch):
    _stub(monkeypatch)

    async def boom(op, scope, **kwargs):
        raise RuntimeError("backend bug")

    with pytest.raises(RuntimeError, match="backend bug"):
        _run("http://x.test/f", args_O="/tmp/w.txt", dispatch=boom)


def test_exit_code_constants_match_wget():
    # The backend package re-exports the command function, shadowing the
    # submodule of the same name, so the module namespace is reached through
    # the unwrapped function (see CLAUDE.md).
    g = wget.__wrapped__.__globals__
    assert (g["EXIT_GENERIC"], g["EXIT_NETWORK"], g["EXIT_SERVER_ERROR"]) == (
        1,
        4,
        8,
    )


@pytest.mark.parametrize("quiet", [False, True])
def test_output_dash_is_stdout_without_a_write(monkeypatch, quiet):
    _stub(monkeypatch, _ok(b"page"))
    writes = []

    async def dispatch(*args, **kwargs):
        writes.append(args)

    body, io = _run("http://x.test/", args_O="-", q=quiet, dispatch=dispatch)
    assert body == b"page"
    assert io.exit_code == 0
    assert writes == []


def test_http_error_without_output_option_does_not_create_file(monkeypatch):
    _stub(monkeypatch, _ok(b"missing", 404, "Not Found"))
    body, io, written = _run_writing("http://x.test/index.html", q=True)
    assert io.exit_code == 8
    assert body == b""
    assert written == {}


async def _shell(line: str) -> tuple[str, str, int]:
    """Run one line in a workspace with a RAM mount at /data, its cwd."""
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE)
    try:
        await ws.shell("cd /data")
        io = await ws.shell(line)
        return await io.stdout_str(), await io.stderr_str(), io.exit_code
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("line", "said"),
    [
        (
            "wget -O '' http://x.test/f; echo rc=$?",
            "No such file or directory\n",
        ),
        (
            "wget --timeout=-1 http://x.test/f; echo rc=$?",
            "wget: --timeout: Negative time period '-1'\n",
        ),
    ],
)
async def test_wget_refuses_before_it_connects(monkeypatch, line, said):
    # An empty -O is opened before the request, and a negative timeout
    # is a usage error (GNU Wget 1.25.0).
    calls = _stub(monkeypatch)
    out, err, _status = await _shell(line)
    assert err == said
    assert out in ("rc=1\n", "rc=2\n")
    assert calls == []


async def _broken(failure: Exception) -> AsyncIterator[bytes]:
    yield b"part"
    raise failure


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("failure", "reason"),
    [
        (HttpTimeoutError("x.test", 80, 2001), "Connection timed out"),
        (HttpConnectError("x.test", 80), "Connection reset by peer"),
    ],
)
async def test_a_body_that_breaks_off_gives_up_at_its_byte(
    monkeypatch, failure, reason
):
    # What arrived is saved, and wget says where it gave up, exit 4.
    _stub(monkeypatch, resp=replace(_ok(), body=_broken(failure)))
    out, err, status = await _shell("wget http://x.test/f; cat f")
    assert (out, status) == ("part", 0)
    assert err == f"Read error at byte 4 ({reason}). Giving up.\n"

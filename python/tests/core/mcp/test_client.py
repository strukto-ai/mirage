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
import gc
import gzip
import logging
import warnings
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from urllib.parse import quote

import httpx2
import pytest
from mcp import types
from mcp.shared.exceptions import MCPError
from opentelemetry import trace
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import (
    InMemorySpanExporter,
)

from mirage import Workspace
from mirage.commands.cli.mcp import build_cli, mcp_cli, mcp_source
from mirage.commands.cli.mcp.errors import MCPToolsError
from mirage.core.mcp.client import (
    CappedStream,
    MCPClient,
    answered,
    refusal,
    timed_out,
)
from mirage.core.mcp.config import MCPConfig
from mirage.core.mcp.constants import (
    MAX_REPLY,
    REPLY_ENCODING,
    REPLY_TOO_LARGE,
)
from mirage.io.gateway import run_with_egress
from mirage.policy import Deny, NetworkContext, Policy
from mirage.runtime.types import ScriptSource
from mirage.shell.join import shell_join
from mirage.utils.errors import MirageAbortError
from mirage.vfs.ram import RAMVFS
from tests.fixtures.mcp_server import API_KEY, FakeMCP, served_mcp
from tests.fixtures.mcp_stdio import LocalMachine, PlainMachine, stdio_server


class _Refuse(Policy):
    async def pre_network(self, ctx: NetworkContext) -> Deny:
        return Deny("not for this tenant")


class _Offline(Policy):
    async def pre_network(self, ctx: NetworkContext) -> Deny | None:
        return Deny("offline") if "offline" in ctx.line else None


@asynccontextmanager
async def kept(
    policy: Policy | None = None,
) -> AsyncIterator[tuple[Workspace, FakeMCP]]:
    async with served_mcp() as fake:
        config = fake.bearer_config()
        cli = await mcp_cli(config)
        ws = Workspace({"/data": RAMVFS()})
        if policy is not None:
            ws.policies.add(policy)
        ws.register_cli("fx", cli, config)
        fake.requests.clear()
        try:
            yield ws, fake
        finally:
            await ws.close()


@pytest.mark.parametrize(
    "auth, headers",
    [
        ({"type": "bearer", "token": "t"}, {"Authorization": "Bearer t"}),
        (
            {"type": "header", "name": "x-api-key", "token": "t"},
            {"x-api-key": "t"},
        ),
        (
            {"type": "basic", "username": "pk", "token": "sk"},
            {"Authorization": "Basic cGs6c2s="},
        ),
        (None, {}),
    ],
)
def test_auth_becomes_one_header(auth, headers):
    client = MCPClient(MCPConfig(url="https://x/mcp", auth=auth))
    assert client.headers() == headers


def test_configured_headers_come_first_and_auth_replaces_one_in_any_case():
    config = MCPConfig(
        url="https://x/mcp",
        headers={"DD-API-KEY": "a", "authorization": "stale"},
        auth={"type": "bearer", "token": "t"},
    )
    assert MCPClient(config).headers() == {
        "DD-API-KEY": "a",
        "Authorization": "Bearer t",
    }


@pytest.mark.asyncio
async def test_custom_credentials_do_not_follow_an_mcp_redirect():
    async with served_mcp() as fake:
        config = {
            "url": fake.url.removesuffix("/mcp") + "/redirect",
            "auth": {"type": "header", "name": "x-api-key", "token": API_KEY},
        }
        with pytest.raises(MCPToolsError) as error:
            await mcp_cli(config)
        assert API_KEY not in str(error.value)
        assert [r["x-api-key"] for r in fake.requests] == [API_KEY]


@pytest.mark.asyncio
async def test_list_and_call_both_carry_the_header():
    async with served_mcp() as fake:
        config = {
            "url": fake.url,
            "auth": {"type": "header", "name": "x-api-key", "token": API_KEY},
        }
        ws = Workspace({"/data": RAMVFS()})
        ws.register_cli("fx", await mcp_cli(config), config)
        listed = len(fake.requests)
        try:
            result = await ws.shell("fx list-items")
        finally:
            await ws.close()
    assert result.exit_code == 0
    assert listed > 0 and len(fake.requests) > listed
    assert {r["x-api-key"] for r in fake.requests} == {API_KEY}
    assert {r["authorization"] for r in fake.requests} == {""}


@pytest.mark.asyncio
@pytest.mark.parametrize("refusal", ["policy", "network"])
async def test_a_refused_network_never_reaches_the_server(refusal):
    async with served_mcp() as fake:
        config = fake.bearer_config()
        cli = await mcp_cli(config)
        fake.requests.clear()
        ws = Workspace({"/data": RAMVFS()}, network=refusal != "network")
        if refusal == "policy":
            ws.policies.add(_Refuse())
        ws.register_cli("fx", build_cli(cli.source), config)
        try:
            result = await ws.shell("fx list-items")
        finally:
            await ws.close()
    assert result.exit_code == 1
    assert fake.requests == []


@pytest.mark.asyncio
async def test_a_client_opens_with_the_initialize_handshake():
    """A client opens with ``initialize`` and never probes
    ``server/discover``, as the TypeScript client does: a server lists
    its tools by the protocol its client speaks, and Langfuse's hides an
    MCP App tool from a ``server/discover`` client, so the two hosts saw
    different commands."""
    async with kept() as (ws, fake):
        assert (await ws.shell("fx list-items")).exit_code == 0
        methods = [r["mcp"] for r in fake.requests]
    assert "server/discover" not in methods
    assert methods.count("initialize") == 1


@pytest.mark.asyncio
async def test_close_before_the_owner_starts_leaves_no_unobserved_errors():
    client = MCPClient(MCPConfig(url="http://127.0.0.1:1/mcp"))
    loop = asyncio.get_running_loop()
    errors = []
    previous = loop.get_exception_handler()
    loop.set_exception_handler(lambda _, context: errors.append(context))
    try:
        with warnings.catch_warnings(record=True) as caught:
            warnings.simplefilter("always", RuntimeWarning)
            async with asyncio.timeout(2):
                with pytest.raises(
                    ConnectionError, match="^the MCP client closed$"
                ):
                    await asyncio.gather(
                        client.call_tool("list_items", {}), client.close()
                    )
                await client.close()
            del client
            gc.collect()
        assert not [w for w in caught if "never awaited" in str(w.message)]
        assert not errors
    finally:
        loop.set_exception_handler(previous)


@pytest.mark.asyncio
@pytest.mark.parametrize("rpc", ["initialize", "notifications/initialized"])
async def test_close_during_a_hung_handshake(rpc):
    async with served_mcp() as fake:
        fake.hung_rpc = rpc
        client = MCPClient(MCPConfig(**fake.bearer_config()))
        call = asyncio.create_task(client.call_tool("list_items", {}))
        try:
            async with asyncio.timeout(2):
                await fake.received.wait()
                await client.close()
                if rpc == "initialize":
                    with pytest.raises(
                        ConnectionError, match="^the MCP client closed$"
                    ):
                        await call
        finally:
            call.cancel()
            await asyncio.gather(call, return_exceptions=True)


@pytest.mark.asyncio
@pytest.mark.parametrize("listing", [True, False])
async def test_a_hung_delete_is_bounded_with_or_without_a_deadline(
    monkeypatch, listing
):
    monkeypatch.setattr("mirage.core.mcp.client.CLOSE_TIMEOUT", 0.2)
    async with served_mcp() as fake:
        fake.hung_delete = True
        client = MCPClient(MCPConfig(**fake.bearer_config()))
        async with asyncio.timeout(2):
            if listing:
                _, tools, _ = await client.list_tools()
                assert tools
            else:
                await client.call_tool("list_items", {})
                await client.close()
        assert [r["method"] for r in fake.requests].count("DELETE") == 1


@pytest.mark.asyncio
async def test_close_logs_teardown_errors_at_debug(caplog, monkeypatch):
    async with served_mcp() as fake:
        client = MCPClient(MCPConfig(**fake.bearer_config()))
        original = client.session

        @asynccontextmanager
        async def failing_exit(*args, **kwargs):
            async with original(*args, **kwargs) as session:
                yield session
            raise RuntimeError("close boom")

        monkeypatch.setattr(client, "session", failing_exit)
        with caplog.at_level(logging.DEBUG, logger="mirage.core.mcp.client"):
            await client.call_tool("list_items", {})
            await client.close()
        assert any(
            record.levelno == logging.DEBUG
            and record.name == "mirage.core.mcp.client"
            and "close boom" in record.getMessage()
            for record in caplog.records
        )


@pytest.mark.asyncio
async def test_calls_share_one_client():
    async with kept() as (ws, fake):
        for _ in range(3):
            assert (await ws.shell("fx list-items")).exit_code == 0
    assert fake.opens() == 1


@pytest.mark.asyncio
async def test_a_failed_call_drops_the_client_and_the_next_reopens():
    async with kept() as (ws, fake):
        assert (await ws.shell("fx list-items")).exit_code == 0
        fake.expire()
        assert (await ws.shell("fx list-items")).exit_code == 1
        assert (await ws.shell("fx list-items")).exit_code == 0
    assert fake.opens() == 2


@pytest.mark.asyncio
async def test_a_failed_open_is_followed_by_a_successful_call():
    async with kept() as (ws, fake):
        fake.down = True
        assert (await ws.shell("fx list-items")).exit_code == 1
        fake.down = False
        assert (await ws.shell("fx list-items")).exit_code == 0


@pytest.mark.asyncio
async def test_mcp_call_spans_report_failures_without_payloads(monkeypatch):
    provider = TracerProvider()
    exported = InMemorySpanExporter()
    provider.add_span_processor(SimpleSpanProcessor(exported))
    monkeypatch.setattr(trace, "get_tracer", provider.get_tracer)
    async with kept() as (ws, _):
        client = ws.clis()["fx"].client
        with provider.get_tracer("test").start_as_current_span(
            "tool.call"
        ) as tool:
            ok = await client.call_tool("echo_args", {"text": "private"})
            assert not ok.is_error
            assert (await client.call_tool("fail_always", {})).is_error
            with pytest.raises(MCPError, match="no tool"):
                await client.call_tool("no_tool", {})
            assert trace.get_current_span() is tool
    spans = [s for s in exported.get_finished_spans() if s.name == "mcp.call"]
    assert [s.attributes for s in spans] == [
        {},
        {"mirage.operation.failed": True},
        {"mirage.operation.failed": True},
    ]
    for span in spans:
        assert span.parent == tool.get_span_context()
        assert not span.events and span.status.description is None
        assert (span.status.status_code == trace.StatusCode.ERROR) == bool(
            span.attributes
        )


@pytest.mark.asyncio
async def test_an_error_the_server_answered_keeps_the_client():
    async with kept() as (ws, fake):
        assert (await ws.shell("fx list-items")).exit_code == 0
        with pytest.raises(MCPError):
            await ws.clis()["fx"].client.call_tool("no_tool", {})
        assert (await ws.shell("fx list-items")).exit_code == 0
    assert fake.opens() == 1


@pytest.mark.parametrize(
    "error, kept",
    [
        (MCPError(types.INVALID_PARAMS, "x"), True),
        (MCPError(types.METHOD_NOT_FOUND, "x"), True),
        (MCPError(5, "x"), True),
        (MCPError(-32001, "x"), False),
        (MCPError(-32000, "x"), False),
        (MCPError(types.INVALID_REQUEST, "x"), False),
        (RuntimeError("x"), False),
    ],
)
def test_only_an_error_the_server_answered_keeps_the_client(error, kept):
    assert answered(error) is kept


@pytest.mark.parametrize(
    "error, expired",
    [
        (MCPError(types.REQUEST_TIMEOUT, "x"), True),
        (TimeoutError(), True),
        (ExceptionGroup("g", [ValueError("x"), MCPError(-32001, "x")]), True),
        (ExceptionGroup("g", [ValueError("x")]), False),
        (MCPError(-32000, "x"), False),
    ],
)
def test_a_timeout_is_found_inside_any_exception_group(error, expired):
    assert timed_out(error) is expired


@pytest.mark.parametrize(
    "error, reason",
    [
        (
            MCPError(-32603, f"SSE stream failed: {REPLY_TOO_LARGE}"),
            REPLY_TOO_LARGE,
        ),
        (
            MCPError(
                -32700, f"Failed to parse JSON response: {REPLY_ENCODING}"
            ),
            REPLY_ENCODING,
        ),
        (
            ExceptionGroup(
                "g", [ValueError("x"), ValueError(REPLY_TOO_LARGE)]
            ),
            REPLY_TOO_LARGE,
        ),
        (ExceptionGroup("g", [ValueError("x")]), None),
        (MCPError(-32000, "x"), None),
    ],
)
def test_a_refused_reply_is_found_inside_any_exception_group(error, reason):
    assert refusal(error) == reason


@pytest.mark.asyncio
async def test_a_capped_stream_passes_a_body_of_exactly_its_cap():
    stream = CappedStream(
        httpx2.ByteStream(b"x" * 10), [10], httpx2.StreamError
    )
    assert b"".join([chunk async for chunk in stream]) == b"x" * 10


@pytest.mark.asyncio
async def test_a_capped_stream_refuses_the_first_byte_past_its_cap():
    stream = CappedStream(
        httpx2.ByteStream(b"x" * 11), [10], httpx2.StreamError
    )
    with pytest.raises(httpx2.StreamError, match=REPLY_TOO_LARGE):
        _ = [chunk async for chunk in stream]


class _Chunks(httpx2.AsyncByteStream):
    def __init__(self, chunks: list[bytes]) -> None:
        self.chunks = chunks

    async def __aiter__(self) -> AsyncIterator[bytes]:
        for chunk in self.chunks:
            yield chunk


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "split", [False, True], ids=["one-chunk", "later-chunk"]
)
async def test_a_capped_stream_refuses_bytes_after_a_compressed_body(split):
    body = gzip.compress(b"x" * 196608)
    chunks = [body, b"JUNK"] if split else [body + b"JUNK"]
    stream = CappedStream(
        _Chunks(chunks), [MAX_REPLY], httpx2.StreamError, "gzip"
    )
    read = 0
    with pytest.raises(httpx2.StreamError, match=REPLY_ENCODING):
        async for _ in stream:
            read += 1
            assert read < 16


@pytest.mark.asyncio
async def test_a_dropped_client_lets_its_calls_in_flight_run_on():
    async with kept() as (ws, fake):
        ws.create_session("other")
        line = asyncio.create_task(ws.shell("fx wait-forever"))
        for _ in range(500):
            if fake.started:
                break
            await asyncio.sleep(0.01)
        fake.down = True
        failed = await ws.shell("fx list-items", session_id="other")
        assert failed.exit_code == 1
        fake.down = False
        reopened = await ws.shell("fx list-items", session_id="other")
        assert reopened.exit_code == 0
        await asyncio.sleep(0.1)
        assert not line.done()
        assert "DELETE" not in [r["method"] for r in fake.requests]
        await ws.cancel()
        with pytest.raises(MirageAbortError):
            await line
        for _ in range(500):
            if "DELETE" in [r["method"] for r in fake.requests]:
                break
            await asyncio.sleep(0.01)
        assert [r["method"] for r in fake.requests].count("DELETE") == 1
    assert fake.opens() == 2


@pytest.mark.asyncio
async def test_removing_the_cli_closes_its_client():
    async with kept() as (ws, fake):
        assert (await ws.shell("fx list-items")).exit_code == 0
        assert "DELETE" not in [r["method"] for r in fake.requests]
        await ws.unregister_cli("fx")
        assert [r["method"] for r in fake.requests][-1] == "DELETE"


@pytest.mark.asyncio
async def test_a_cancelled_call_leaves_the_client_open():
    async with kept() as (ws, fake):
        line = asyncio.create_task(ws.shell("fx wait-forever"))
        for _ in range(500):
            if fake.started:
                break
            await asyncio.sleep(0.01)
        await ws.cancel()
        with pytest.raises(MirageAbortError):
            await line
        assert (await ws.shell("fx list-items")).exit_code == 0
        for _ in range(500):
            if fake.cancelled:
                break
            await asyncio.sleep(0.01)
    assert fake.opens() == 1
    assert fake.cancelled == ["wait_forever"]


@pytest.mark.asyncio
async def test_native_tool_obeys_the_calling_sessions_network_policy():
    policy = ScriptSource("""
def pre_network(ctx):
    if (ctx["session_id"] == "limited" and ctx["command"] == "fruit"
            and ctx["program"] == ["fruit", "list_items"]):
        return {"kind": "deny", "reason": "offline"}
""")
    async with served_mcp() as fake:
        ws = Workspace({})
        try:
            await ws.register_mcp("fruit", fake.bearer_config())
            limited = await ws.session(
                "limited",
                profile={"policy": {"pre_network": [{"script": policy}]}},
            )
            assert not (await ws.tools.mcp["list_items"].execute({})).is_error
            fake.requests.clear()
            tool = limited.tools.mcp["list_items"]
            assert (await tool.execute({})).is_error
            nested = await run_with_egress(
                None, ws.policies, tool.execute({}), ws.default_session_id
            )
            assert nested.is_error
            assert not fake.requests
            assert (
                await limited.tools.mcp["echo_args"].execute({})
            ).text == "{}"
            assert not (await ws.tools.mcp["list_items"].execute({})).is_error
        finally:
            await ws.close()


@pytest.mark.asyncio
async def test_a_network_policy_judges_each_call_on_its_own_client():
    async with kept(_Offline()) as (ws, fake):
        assert (await ws.shell("fx list-items")).exit_code == 0
        assert (await ws.shell("fx list-items")).exit_code == 0
        assert fake.opens() == 2
        fake.requests.clear()
        line = "echo offline >/dev/null; fx list-items"
        assert (await ws.shell(line)).exit_code == 1
    assert fake.requests == []


@pytest.mark.asyncio
async def test_a_session_held_to_another_rule_never_shares_the_client():
    async with kept() as (ws, fake):
        assert (await ws.shell("fx list-items")).exit_code == 0
        ws.create_session("closed", profile={"network": False})
        fake.requests.clear()
        result = await ws.shell("fx list-items", session_id="closed")
        assert fake.requests == []
    assert result.exit_code == 1


@pytest.mark.asyncio
async def test_oauth_discovers_the_token_endpoint_and_sends_its_token():
    async with served_mcp() as fake:
        oauth = {
            "client_id": "fixture-client",
            "client_secret": "fixture-secret",
        }
        client = MCPClient(MCPConfig(url=fake.url, oauth=oauth))
        try:
            _, tools, _ = await client.list_tools()
        finally:
            await client.close()
    assert tools
    assert fake.grants == [
        f"grant_type=client_credentials&resource={quote(fake.url, safe='')}"
    ]
    assert {r["authorization"] for r in fake.requests} == {
        "Bearer fixture-token"
    }


@pytest.mark.asyncio
async def test_oauth_renews_a_refused_token_and_sends_the_request_again():
    async with served_mcp() as fake:
        fake.issue.append("stale-token")
        oauth = {
            "client_id": "fixture-client",
            "client_secret": "fixture-secret",
            "token_url": fake.url.removesuffix("/mcp") + "/token",
        }
        client = MCPClient(MCPConfig(url=fake.url, oauth=oauth))
        try:
            await client.list_tools()
        finally:
            await client.close()
    assert len(fake.grants) == 2
    assert fake.requests[0]["authorization"] == "Bearer stale-token"
    assert fake.requests[-1]["authorization"] == "Bearer fixture-token"


@pytest.mark.asyncio
async def test_oauth_with_a_wrong_secret_fails_to_list():
    async with served_mcp() as fake:
        oauth = {"client_id": "fixture-client", "client_secret": "nope"}
        with pytest.raises(MCPToolsError, match="cannot list the server's"):
            await mcp_cli({"url": fake.url, "oauth": oauth})


@pytest.mark.asyncio
async def test_a_server_serving_no_templates_lists_none():
    async with served_mcp() as fake:
        client = MCPClient(MCPConfig.model_validate(fake.bearer_config()))
        try:
            assert await client.list_resource_templates() == []
        finally:
            await client.close()


@pytest.mark.asyncio
async def test_a_command_a_machine_runs_serves_mcp_over_its_stdio(tmp_path):
    server = stdio_server(tmp_path)
    machine = LocalMachine()
    config = MCPConfig(**server, machine="box")
    source = await mcp_source(config, machine)
    assert (source.title, [tool.name for tool in source.tools]) == (
        "local",
        ["shout"],
    )
    client = MCPClient(config, machine)
    try:
        for text in ("hi", "again"):
            result = await client.call_tool("shout", {"text": text})
            assert result.structured_content == {"result": text.upper()}
    finally:
        await client.close()
    line = shell_join(["exec", server["command"], *server["args"]])
    assert machine.commands == [line, line]


@pytest.mark.asyncio
async def test_close_bounds_a_hung_stop_and_lets_it_finish(
    tmp_path, monkeypatch
):
    monkeypatch.setattr("mirage.core.mcp.client.CLOSE_TIMEOUT", 0.2)
    held = asyncio.Event()
    machine = LocalMachine(held=held)
    config = MCPConfig(**stdio_server(tmp_path), machine="box")
    client = MCPClient(config, machine)
    try:
        await client.call_tool("shout", {"text": "hi"})
        async with asyncio.timeout(2):
            await client.close()
        assert machine.stopped == 0
    finally:
        held.set()
        async with asyncio.timeout(5):
            await machine.ended.wait()
    assert machine.stopped == 1


@pytest.mark.asyncio
async def test_a_stop_past_the_session_deadline_still_ends_the_server(
    tmp_path,
):
    held = asyncio.Event()
    machine = LocalMachine(held=held)
    config = MCPConfig(**stdio_server(tmp_path), machine="box")
    client = MCPClient(config, machine)
    async with asyncio.timeout(30):
        deadline = asyncio.get_running_loop().time()
        async with client.session(deadline=deadline) as session:
            listed = await session.list_tools()
        assert machine.stopped == 0
        held.set()
        await machine.ended.wait()
    assert [tool.name for tool in listed.tools] == ["shout"]


@pytest.mark.asyncio
async def test_stdio_preserves_the_program_and_each_argument(tmp_path):
    program = tmp_path / "server's shell"
    program.symlink_to("/bin/sh")
    server = stdio_server(tmp_path)
    args = [
        *server["args"],
        "",
        "--stdio",
        "two words",
        'it\'s "quoted"',
        "one\ntwo",
        "$HOME; $(printf expanded) *",
    ]
    report = 'printf "%s\\0" "$@" >seen; exec "$0" "$@"'
    config = MCPConfig(
        command=str(program),
        args=["-c", report, server["command"], *args],
        cwd=str(tmp_path),
        machine="box",
    )
    await mcp_source(config, LocalMachine())
    assert (tmp_path / "seen").read_bytes().decode().split("\0") == [*args, ""]


@pytest.mark.asyncio
async def test_a_server_starts_in_its_cwd_with_its_env_over_the_machine_s(
    tmp_path,
):
    server = stdio_server(tmp_path)
    report = (
        'printf "%s\\n%s\\n%s\\n%s\\n" "$(pwd -P)" "$TOKEN" "$PLACE" "$BASE"'
        ' >seen; exec "$0" "$@"'
    )
    config = MCPConfig(
        command="/bin/sh",
        args=["-c", report, server["command"], *server["args"]],
        cwd=str(tmp_path),
        env={"TOKEN": "t-1", "PLACE": "server"},
        machine="box",
    )
    machine = LocalMachine(env={"PLACE": "machine", "BASE": "b"})
    source = await mcp_source(config, machine)
    assert [tool.name for tool in source.tools] == ["shout"]
    assert (tmp_path / "seen").read_text().splitlines() == [
        str(tmp_path.resolve()),
        "t-1",
        "server",
        "b",
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "machine", [PlainMachine(), None], ids=["plain", "none"]
)
async def test_a_machine_that_cannot_hold_a_command_open_refuses_it(machine):
    config = MCPConfig(command="server", machine="box")
    with pytest.raises(
        MCPToolsError, match="machine 'box' cannot run an MCP server's command"
    ):
        await mcp_source(config, machine)


@pytest.mark.asyncio
@pytest.mark.parametrize("end", ["", "; echo"], ids=["open", "ended"])
async def test_a_stdio_line_past_the_reply_cap_is_refused(end):
    fill = f"head -c {MAX_REPLY + 1} /dev/zero | tr '\\0' x"
    flood = f"{fill}{end}; cat >/dev/null"
    config = MCPConfig(command="/bin/sh", args=["-c", flood], machine="box")
    with pytest.raises(MCPToolsError, match=REPLY_TOO_LARGE):
        await mcp_source(config, LocalMachine())


@pytest.mark.asyncio
async def test_a_stdio_listing_holds_every_line_to_one_reply_cap():
    half = f"head -c {MAX_REPLY // 2 + 1} /dev/zero | tr '\\0' x; echo"
    flood = f"{half}; {half}; cat >/dev/null"
    config = MCPConfig(command="/bin/sh", args=["-c", flood], machine="box")
    with pytest.raises(MCPToolsError, match=REPLY_TOO_LARGE):
        await mcp_source(config, LocalMachine())

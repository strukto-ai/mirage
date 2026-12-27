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

"""Compare OpenAI Agents SDK tools and Codex on MCP-Atlas tasks.

From the repository root, run bash examples/tools/setup_vfsbench.sh once.
Supply OPENAI_API_KEY via --env-file. Running without filters starts 24
billable trials. Use --tasks, --models and --arms for smaller comparisons.

Use --arms direct mirage to compare native SDK MCP with Mirage exec.
Add codex for native Codex Code Mode (tested with Codex CLI 0.165.0).
Codex retains its own built-in instructions and runs in an empty directory.
Each trial uses only the original question and read-only MCP tools.
--all-tasks adds five questions that combine general knowledge with the
same eight CSVs. All clients have web search disabled. Check answers against
the reference claims. This is a local comparison with no model judge.
"""

import argparse
import asyncio
import json
import os
import re
import shutil
import time
from collections.abc import AsyncIterator
from contextlib import AsyncExitStack, asynccontextmanager
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Any

import uvicorn
from agents import (
    Agent,
    FunctionTool,
    ModelSettings,
    OpenAIResponsesModel,
    ProgrammaticToolCallingTool,
    RunConfig,
    Runner,
    Tool,
)
from agents.mcp import MCPServer, MCPServerStreamableHttp
from agents.tool_context import ToolContext
from agents.usage import Usage
from dotenv import dotenv_values
from mcp import Client, StdioServerParameters
from mcp.server import Server, ServerRequestContext
from mcp.types import (
    CallToolRequestParams,
    CallToolResult,
    ListToolsResult,
    PaginatedRequestParams,
)
from openai import AsyncOpenAI
from openai.types.shared import Reasoning

from mirage import MCPTool, MountMode, Workspace
from mirage.agents.openai_agents import code_mode, code_wait
from mirage.runtime.js.quickjs import QuickJsRuntime
from mirage.workspace.agent.operations import MCPTool as MCPOperation

CACHE = Path(__file__).resolve().parents[4] / ".cache"
SPORTS = "fantasy-sports-average"
BARBER = "barber-shop-female-clients"
PHONE = "phone-crime-oldest-woman-suspect"
TASKS = (SPORTS, BARBER, PHONE)
CELTICS = "celtics-game-seven-weekly-profit"
AUGUST = "brazil-tokyo-high-severity-month"
EARNINGS = "animal-business-sarmiento-week"
BACHMAN = "bachman-award-year-crimes"
MOON = "merida-petcare-best-start-day"
EXTRA_TASKS = (CELTICS, AUGUST, EARNINGS, BACHMAN, MOON)

# Standard USD per million tokens, 30-minute cache, December 2026.
# https://developers.openai.com/api/docs/pricing
RATES = {
    "gpt-6-luna": dict(input=0.10, read=0.01, write=0.125, output=0.50),
    "gpt-6.2-sol": dict(input=2.00, read=0.10, write=2.50, output=10.00),
}
ARMS = ("openai", "mirage", "direct", "both")
SERVER = (
    CACHE
    / "atlas-mcp/node_modules/@modelcontextprotocol/server-filesystem/dist/index.js"
)


@asynccontextmanager
async def catalog(
    bench: Path, data: Path
) -> AsyncIterator[tuple[str, list[str], set[str]]]:
    """Relay the same read-only Atlas MCP catalog to every configuration."""
    shared = bench / "task/mcpatlas" / SPORTS / "shared/atlas.json"
    allowed = {
        name.removeprefix("filesystem_")
        for name in json.loads(shared.read_text())["enabled_tools"]
        if name.startswith("filesystem_")
    }
    if not SERVER.is_file():
        raise FileNotFoundError(
            "Run bash examples/tools/setup_vfsbench.sh first"
        )
    async with AsyncExitStack() as stack:
        folder = stack.enter_context(
            TemporaryDirectory(prefix="atlas-", dir="/tmp")
        )
        root = Path(folder).resolve()
        for path in data.glob("*.csv"):
            if not path.is_symlink():
                shutil.copyfile(path, root / path.name)
        params = StdioServerParameters(
            command="node", args=[str(SERVER), str(root)], cwd=root
        )
        upstream = await stack.enter_async_context(Client(params))
        tools = [
            t for t in (await upstream.list_tools()).tools if t.name in allowed
        ]
        if {t.name for t in tools} != allowed:
            raise RuntimeError(
                "The filesystem server does not match the Atlas catalog"
            )
        calls: list[str] = []

        async def listing(
            _ctx: ServerRequestContext[Any],
            _params: PaginatedRequestParams | None,
        ) -> ListToolsResult:
            return ListToolsResult(tools=tools)

        async def call(
            _ctx: ServerRequestContext[Any], request: CallToolRequestParams
        ) -> CallToolResult:
            if request.name not in allowed:
                raise ValueError("Tool unavailable")
            calls.append(request.name)
            return await upstream.call_tool(
                request.name, request.arguments or {}
            )

        relay = Server("atlas", on_list_tools=listing, on_call_tool=call)
        app = relay.streamable_http_app(
            json_response=True, stateless_http=True
        )
        server = uvicorn.Server(
            uvicorn.Config(
                app, host="127.0.0.1", port=0, log_level="error", ws="none"
            )
        )
        task = asyncio.create_task(server.serve())
        try:
            while not server.started:
                if task.done():
                    await task
                    raise RuntimeError("Local MCP server did not start")
                await asyncio.sleep(0.01)
            port = server.servers[0].sockets[0].getsockname()[1]
            yield f"http://127.0.0.1:{port}/mcp", calls, allowed
        finally:
            server.should_exit = True
            await task


def sdk_tool(op: MCPOperation, hosted: bool) -> FunctionTool:
    async def invoke(_ctx: ToolContext[Any], arguments: str) -> str:
        result = await op.execute(json.loads(arguments))
        return result.text

    return FunctionTool(
        name=op.name,
        description=op.description,
        params_json_schema=op.input_schema,
        strict_json_schema=False,
        on_invoke_tool=invoke,
        allowed_callers=["programmatic"] if hosted else None,
    )


def tools_for(ws: Workspace, arm: str) -> list[Tool]:
    tools: list[Tool] = []
    if arm != "mirage":
        tools.extend(
            sdk_tool(op, arm == "openai") for op in ws.tools.mcp.values()
        )
    if arm == "openai":
        tools.append(ProgrammaticToolCallingTool())
    if arm in ("mirage", "both"):
        tools.extend([code_mode(ws, "quickjs"), code_wait(ws, "quickjs")])
    return tools


def passes(task: str, answer: str) -> bool:
    """Check the key facts in each pinned Atlas task's shared/atlas.json."""
    text = answer.lower().replace(",", "").replace("*", "")
    if task == SPORTS:
        return bool(
            "fantasy sports.csv" in text
            and re.search(r"\b(father|dad)\b", text)
            and any(
                abs(float(x) - 5154 / 51) <= 0.005
                for x in re.findall(r"\b\d+\.\d+\b", text)
            )
        )
    if task == BARBER:
        return bool(
            re.search(r"\b48\.39\s*%", text) and re.search(r"\b31\.33\b", text)
        )
    if task == PHONE:
        return all(
            re.search(pattern, text)
            for pattern in (
                r"2021-01-02|jan(?:uary)? 0?2(?:nd)? 2021|0?2 jan(?:uary)? 2021",
                r"\bq1[ -]+2021|first quarter of 2021|2021 q1",
                # Atlas asks for the total. A numerator in a mean is insufficient.
                r"\b4300\b(?!\s*(?:÷|/|divided by))",
            )
        )
    if task == CELTICS:
        return "miami heat" in text and bool(re.search(r"\b6942\b", text))
    if task == AUGUST:
        return all(
            kind in text
            and re.search(
                rf"\b(?:{year}-0?8-0?{day}|aug(?:ust)?\.? 0?{day}"
                rf"(?:st|rd|th)? {year}|0?{day} aug(?:ust)? {year})\b",
                text,
            )
            for year, day, kind in (
                (2014, 3, "robbery"),
                (2017, 5, "burglary"),
                (2019, 25, "kidnapping"),
                (2021, 27, "arson"),
            )
        )
    if task == EARNINGS:
        return bool(re.search(r"\b6112\b", text))
    if task == BACHMAN:
        return all(
            fact in text
            for fact in ("stephen king", "2015", "crime687", "cybercrime")
        )
    if task == MOON:
        phase = re.search(r"\b(?:new moon|moon (?:was|is) new)\b", text)
        return bool(phase) and bool(
            re.search(
                r"\b(?:2023-11-13|13[/-]11[/-]2023|11/13/2023|"
                r"nov(?:ember)?\.? 13(?:th)?(?: 2023)?|13 nov(?:ember)?)\b",
                text,
            )
        )
    raise ValueError(task)


def usage_stats(model: str, usage: Usage) -> dict[str, int | float]:
    """Estimate standard token charges. Reasoning is part of output."""
    rates = RATES[model]
    details = usage.input_tokens_details
    reads, writes = details.cached_tokens, details.cache_write_tokens
    ordinary = usage.input_tokens - reads - writes
    if ordinary < 0:
        raise ValueError("Invalid cache counts")
    inputs = (
        ordinary * rates["input"]
        + reads * rates["read"]
        + writes * rates["write"]
    )
    output = usage.output_tokens * rates["output"]
    reasoning = usage.output_tokens_details.reasoning_tokens * rates["output"]
    return {
        "requests": usage.requests,
        "input_tokens": usage.input_tokens,
        "cached_tokens": reads,
        "cache_write_tokens": writes,
        "output_tokens": usage.output_tokens,
        "reasoning_tokens": usage.output_tokens_details.reasoning_tokens,
        "total_tokens": usage.input_tokens + usage.output_tokens,
        "model_usd": round((inputs + output) / 1e6, 10),
        "reasoning_usd": round(reasoning / 1e6, 10),
    }


def program_stats(source: str) -> dict[str, Any]:
    return {
        "chars": len(source),
        "mentions": re.findall(
            r"\b(?:ALL_TOOLS|tool_search|store|load|Promise\.all)\b", source
        ),
    }


async def codex_trial(
    url: str, key: str, model: str, prompt: str
) -> dict[str, Any]:
    """Run native Codex in an empty folder with its own disposable home."""
    with TemporaryDirectory(prefix="atlas-codex-") as folder:
        root = Path(folder).resolve()
        home, work = root / "home", root / "work"
        home.mkdir()
        work.mkdir()
        (home / "config.toml").write_text(f"""model = "{model}"
model_reasoning_effort = "max"
model_provider = "benchmark"
model_reasoning_summary = "none"
web_search = "disabled"
[agents]
max_threads = 1
[model_providers.benchmark]
name = "OpenAI"
base_url = "https://api.openai.com/v1"
wire_api = "responses"
env_key = "BENCHMARK_API_KEY"
requires_openai_auth = false
supports_websockets = false
request_max_retries = 0
stream_max_retries = 0
[tools.experimental_request_user_input]
enabled = false
[tools.update_plan]
enabled = false
[mcp_servers.atlas]
url = "{url}"
required = true
[features]
code_mode = true
code_mode_only = true
code_mode_tool_search = true
shell_tool = false
goals = false
multi_agent = false
sleep_tool = false
tool_suggest = false
view_image = false
image_generation = false
current_time_reminder = false
""")
        answer = root / "answer.txt"
        start = time.perf_counter()
        process = await asyncio.create_subprocess_exec(
            "codex",
            "exec",
            "--json",
            "--skip-git-repo-check",
            "--sandbox",
            "read-only",
            "--output-last-message",
            str(answer),
            prompt,
            cwd=work,
            env={
                "HOME": str(root),
                "CODEX_HOME": str(home),
                "TMPDIR": str(root),
                "PATH": os.environ["PATH"],
                "LANG": "en_US.UTF-8",
                "TERM": "dumb",
                "BENCHMARK_API_KEY": key,
            },
            stdin=asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        try:
            stdout, stderr = await asyncio.wait_for(process.communicate(), 300)
        finally:
            if process.returncode is None:
                process.kill()
                await process.wait()
        elapsed = time.perf_counter() - start
        events = [json.loads(line) for line in stdout.splitlines()]
        if process.returncode:
            errors = [e["message"] for e in events if e["type"] == "error"]
            message = errors[-1] if errors else stderr.decode(errors="replace")
            raise RuntimeError(message.replace(key, "<redacted>")[-350:])
        (totals,) = (
            e["usage"] for e in events if e["type"] == "turn.completed"
        )
        (path,) = home.glob("sessions/**/rollout-*.jsonl")
        return {
            **codex_usage(path, model, totals),
            "seconds": round(elapsed, 2),
            "answer": answer.read_text().strip(),
        }


def codex_usage(
    path: Path, model: str, totals: dict[str, int]
) -> dict[str, Any]:
    """Cross-check the CLI totals against this thread's per-response records."""
    responses: dict[str, dict[str, int]] = {}
    calls: list[str] = []
    programs: list[dict[str, Any]] = []
    contexts = set()
    for line in path.read_text().splitlines():
        event = json.loads(line)
        payload = event["payload"]
        if event["type"] == "turn_context":
            contexts.add((payload["model"], payload["effort"]))
        if event["type"] == "token_usage_record":
            responses[payload["response_id"]] = payload["usage"]
        if event["type"] != "response_item":
            continue
        if payload["type"] in ("custom_tool_call", "function_call"):
            calls.append(payload["name"])
            if (
                payload["type"] == "custom_tool_call"
                and payload["name"] == "exec"
            ):
                programs.append(program_stats(payload["input"]))
    if contexts != {(model, "max")} or not responses:
        raise ValueError("Could not verify Codex model, effort or usage")
    if any(u["input_tokens"] > 272_000 for u in responses.values()):
        raise ValueError("Expected short-context input")
    for name, total in totals.items():
        if sum(u[name] for u in responses.values()) != total:
            raise ValueError(f"Codex usage mismatch for {name}")
    usage = Usage(
        requests=len(responses),
        input_tokens=totals["input_tokens"],
        output_tokens=totals["output_tokens"],
    )
    usage.input_tokens_details.cached_tokens = totals["cached_input_tokens"]
    usage.input_tokens_details.cache_write_tokens = totals[
        "cache_write_input_tokens"
    ]
    usage.output_tokens_details.reasoning_tokens = totals[
        "reasoning_output_tokens"
    ]
    return {
        "programs": programs,
        "tools": calls,
        "turns": [
            {
                "input": u["input_tokens"],
                "cached": u["cached_input_tokens"],
                "written": u["cache_write_input_tokens"],
                "output": u["output_tokens"],
                "reasoning": u["reasoning_output_tokens"],
            }
            for u in responses.values()
        ],
        **usage_stats(model, usage),
    }


async def trial(
    args: argparse.Namespace,
    client: AsyncOpenAI,
    model: str,
    arm: str,
    prompt: str,
    task: str,
) -> dict[str, Any]:
    async with (
        catalog(args.bench, args.data) as (url, calls, allowed),
        AsyncExitStack() as stack,
    ):
        if arm == "codex":
            run = await codex_trial(url, client.api_key, model, prompt)
            return {
                **run,
                "mcp_calls": calls,
                "check": passes(task, run["answer"]),
            }
        tools: list[Tool] = []
        servers: list[MCPServer] = []
        if arm == "direct":
            server = await stack.enter_async_context(
                MCPServerStreamableHttp(
                    name="atlas", params={"url": url}, cache_tools_list=True
                )
            )
            servers.append(server)
            exposed = [t.name for t in await server.list_tools()]
            if set(exposed) != allowed:
                raise RuntimeError("Unexpected native MCP tool names")
        else:
            home = os.getenv("MIRAGE_QUICKJS_HOME", str(CACHE / "quickjs"))
            ws = Workspace(
                {},
                mode=MountMode.EXEC,
                machines=[QuickJsRuntime(config={"home": home})],
                network={"allowed_domains": ["127.0.0.1"]},
            )
            stack.push_async_callback(ws.close)
            await ws.add_tools({"atlas": MCPTool(url)})
            if set(ws.tools.mcp) != allowed:
                raise RuntimeError("Unexpected MCP tool names")
            tools = tools_for(ws, arm)
            exposed = [tool.name for tool in tools]
        agent = Agent(
            name="Analyst",
            model=OpenAIResponsesModel(model=model, openai_client=client),
            tools=tools,
            mcp_servers=servers,
            model_settings=ModelSettings(
                reasoning=Reasoning(effort="max"), store=False
            ),
        )
        start = time.perf_counter()
        result = await Runner.run(
            agent,
            prompt,
            max_turns=12,
            run_config=RunConfig(tracing_disabled=True),
        )
        elapsed = time.perf_counter() - start
        if any(r.usage.input_tokens > 272_000 for r in result.raw_responses):
            raise ValueError("Expected short-context input")
        usage = result.context_wrapper.usage
        items = [
            item
            for response in result.raw_responses
            for item in response.output
        ]
        return {
            "seconds": round(elapsed, 2),
            "exposed_tools": exposed,
            "exec_output_chars": [
                len(item.output)
                for item in result.new_items
                if item.type == "tool_call_output_item"
                and isinstance(item.raw_item, dict)
                and item.raw_item.get("type") == "custom_tool_call_output"
                and isinstance(item.output, str)
            ],
            "programs": [
                program_stats(item.input)
                for item in items
                if item.type == "custom_tool_call" and item.name == "exec"
            ],
            "turns": [
                {
                    "input": response.usage.input_tokens,
                    "cached": response.usage.input_tokens_details.cached_tokens,
                    "written": response.usage.input_tokens_details.cache_write_tokens,
                    "output": response.usage.output_tokens,
                    "reasoning": response.usage.output_tokens_details.reasoning_tokens,
                    "calls": [
                        item.name
                        for item in response.output
                        if item.type in ("function_call", "custom_tool_call")
                    ],
                }
                for response in result.raw_responses
            ],
            **usage_stats(model, usage),
            "tools": [
                item.name
                if item.type in ("function_call", "custom_tool_call")
                else item.type
                for item in items
                if item.type not in ("message", "reasoning")
            ],
            "mcp_calls": calls,
            "answer": result.final_output,
            "check": passes(task, result.final_output),
        }


async def main() -> None:
    parser = argparse.ArgumentParser(
        description=__doc__,
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    parser.add_argument(
        "--bench", type=Path, default=CACHE / "vfs-bench/vfs-bench-1"
    )
    parser.add_argument("--data", type=Path)
    selection = parser.add_mutually_exclusive_group()
    selection.add_argument(
        "--tasks", nargs="+", choices=(*TASKS, *EXTRA_TASKS), default=TASKS
    )
    selection.add_argument(
        "--all-tasks",
        dest="tasks",
        action="store_const",
        const=(*TASKS, *EXTRA_TASKS),
        help="Run all eight questions using the same eight CSVs.",
    )
    parser.add_argument(
        "--env-file", type=Path, default=Path(".env.development")
    )
    parser.add_argument(
        "--output", type=Path, default=Path(".cache/code-mode-benchmark.json")
    )
    parser.add_argument(
        "--models", nargs="+", choices=tuple(RATES), default=tuple(RATES)
    )
    parser.add_argument(
        "--arms",
        nargs="+",
        choices=(*ARMS, "codex"),
        default=ARMS,
        help="openai uses hosted JavaScript, mirage uses QuickJS, direct uses "
        "the native MCP client, both offers QuickJS and function tools, and "
        "codex runs the installed Codex CLI in Code Mode.",
    )
    args = parser.parse_args()
    if args.data is None:
        args.data = (
            args.bench / "submodule/mcp-atlas/services/agent-environment/data"
        )
    tasks = {}
    for task in args.tasks:
        shared = args.bench / "task/mcpatlas" / task / "shared"
        atlas = json.loads((shared / "atlas.json").read_text())
        tasks[task] = {
            "atlas_id": atlas["task"],
            "prompt": (shared / "task.md").read_text(),
            "claims": atlas["claims"],
        }
    report: dict[str, Any] = {
        "tasks": tasks,
        "instructions": None,
        "catalog": "Atlas filesystem MCP (read-only)",
        "effort": "max",
        "direct_client": "agents.mcp.MCPServerStreamableHttp",
        "usd_per_million": RATES,
        "runs": [],
    }
    args.output.parent.mkdir(parents=True, exist_ok=True)
    key = dotenv_values(args.env_file, interpolate=False).get("OPENAI_API_KEY")
    if not key:
        raise SystemExit(
            "OPENAI_API_KEY is missing from the specified env file"
        )
    async with AsyncOpenAI(
        api_key=key,
        base_url="https://api.openai.com/v1",
        max_retries=0,
        timeout=180,
    ) as client:
        for task, spec in tasks.items():
            for arm in args.arms:
                for model in args.models:
                    print(f"Running {task} {model} {arm}", flush=True)
                    row: dict[str, Any] = {
                        "task": task,
                        "model": model,
                        "arm": arm,
                    }
                    try:
                        row.update(
                            await trial(
                                args, client, model, arm, spec["prompt"], task
                            )
                        )
                    except Exception as exc:
                        message = str(exc).replace(key, "<redacted>")[:400]
                        row["error"] = f"{type(exc).__name__} {message}"
                    report["runs"].append(row)
                    args.output.write_text(json.dumps(report, indent=2) + "\n")
                    print(json.dumps(row), flush=True)
    for model in args.models:
        for arm in args.arms:
            runs = [
                r
                for r in report["runs"]
                if r["model"] == model and r["arm"] == arm and "error" not in r
            ]
            passed = sum(r["check"] for r in runs)
            usd = sum(r["model_usd"] for r in runs)
            reasoning = sum(r["reasoning_tokens"] for r in runs)
            print(
                f"{model} {arm}   {passed}/{len(tasks)} checks   "
                f"${usd:.6f} estimated   {reasoning:,} reasoning tokens"
            )
    if any(
        "error" in row or not row["check"] or not row["mcp_calls"]
        for row in report["runs"]
    ):
        raise SystemExit(1)


if __name__ == "__main__":
    asyncio.run(main())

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

# QUERY_TEMPLATE, GRADER_TEMPLATE and decrypt come from openai/simple-evals
# browsecomp_eval.py at 5e623c2b40 (MIT; see
# licenses/third_party/simple-evals.txt).

import argparse
import asyncio
import base64
import csv
import hashlib
import io
import json
import math
import os
import re
import time
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import asynccontextmanager
from dataclasses import asdict, dataclass, field
from functools import partial
from typing import cast

import aiofiles
import aiohttp
import httpx2
from anthropic import AsyncAnthropic
from anthropic.types.beta import (
    BetaMessage,
    BetaMessageParam,
    BetaToolChoiceParam,
    BetaToolResultBlockParam,
    BetaToolUnionParam,
)
from dotenv import load_dotenv
from mcp import ClientSession
from mcp.client.streamable_http import streamable_http_client
from pydantic import SecretStr

from mirage import MountMode, Workspace
from mirage.commands.cli.builtin.tvly import TVLY
from mirage.core.tavily.config import TavilyConfig
from mirage.policy import CommandContext, Deny, Policy
from mirage.types import JsonValue
from mirage.vfs.ram import RAMVFS

load_dotenv(".env.development")

DATASET = (
    "https://openaipublic.blob.core.windows.net/simple-evals/"
    "browse_comp_test_set.csv"
)
TAVILY_MCP = "https://mcp.tavily.com/mcp/"
MCP_TOOLS = ("tavily_search", "tavily_extract")
TVLY_VERBS = ("search", "extract")
MODEL = "claude-opus-5-5"
JUDGE = "claude-sonnet-5-5"
OUTPUT_CAP = 8000
NETWORK: dict[str, list[str]] = {"allowed_domains": ["api.tavily.com"]}
CREDIT_USD = 0.008

CLI_SYSTEM = f"""You research questions in a virtual terminal. Web search \
and page reading are commands in it, and the only way to the web:

  tvly search "query" [--max-results N] [--include-domains a.org,b.com]
  tvly extract URL [URL ...] [--query "what to look for"]

Both print plain text, and --json prints the raw response for jq. Save a \
page before reading it (tvly extract URL > /work/name.md), then pull out \
only the lines you need with grep -n -i, sed -n, head, wc, sort and uniq. \
Files under /work last for the whole task, so keep notes there too. A \
command's output is cut at {OUTPUT_CAP:,} characters."""

MCP_SYSTEM = """You research questions with Tavily's web search and page \
extraction tools, tavily_search and tavily_extract. They are your only way \
to the web."""

QUERY_TEMPLATE = """
{Question}

Your response should be in the following format:
Explanation: {{your explanation for your final answer}}
Exact Answer: {{your succinct, final answer}}
Confidence: {{your confidence score between 0% and 100% for your answer}}
""".strip()

GRADER_TEMPLATE = (
    "Judge whether the following [response] to [question] is correct or not "
    "based on the precise and unambiguous [correct_answer] below.\n\n"
    "[question]: {question}\n\n"
    "[response]: {response}\n\n"
    "Your judgement must be in the format and criteria specified below:\n\n"
    "extracted_final_answer: The final exact answer extracted from the "
    "[response]. Put the extracted answer as 'None' if there is no exact, "
    "final answer to extract from the response.\n\n"
    "[correct_answer]: {correct_answer}\n\n"
    "reasoning: Explain why the extracted_final_answer is correct or "
    "incorrect based on [correct_answer], focusing only on if there are "
    "meaningful differences between [correct_answer] and the "
    "extracted_final_answer. Do not comment on any background to the "
    "problem, do not attempt to solve the problem, do not argue for any "
    "answer different than [correct_answer], focus only on whether the "
    "answers match.\n\n"
    "correct: Answer 'yes' if extracted_final_answer matches the "
    "[correct_answer] given above, or is within a small margin of error for "
    "numerical problems. Answer 'no' otherwise, i.e. if there if there is "
    "any inconsistency, ambiguity, non-equivalency, or if the extracted "
    "answer is incorrect.\n\n\n"
    "confidence: The extracted confidence score between 0|\\%| and "
    "100|\\%| from [response]. Put 100 if there is no confidence score "
    "available."
)

LAST_TURN = (
    "This is your last turn: no more tool calls. Give your final answer "
    "now, in the format the question asks for."
)


@dataclass(frozen=True)
class Price:
    """US dollars per million tokens of one model.

    Args:
        input (float): uncached input.
        cache_write (float): input written to the 5-minute cache.
        cache_read (float): input read from the cache.
        output (float): output, thinking included.
    """

    input: float
    cache_write: float
    cache_read: float
    output: float


PRICES = {"claude-opus-5-5": Price(4.00, 5.00, 0.20, 20.00)}


@dataclass
class Step:
    turn: int
    tool: str
    input: dict[str, JsonValue]
    chars: int


@dataclass
class Run:
    index: int
    topic: str
    arm: str
    turns: int = 0
    tool_calls: int = 0
    tavily_credits: int = 0
    tool_chars: int = 0
    input_tokens: int = 0
    cache_writes: int = 0
    cached_tokens: int = 0
    output_tokens: int = 0
    peak_context: int = 0
    seconds: float = 0.0
    answer: str = ""
    correct: bool = False
    error: str = ""
    contexts: list[int] = field(default_factory=list)
    steps: list[Step] = field(default_factory=list)


def cost(run: Run, price: Price) -> float:
    """What a run cost in US dollars: the agent's tokens and its Tavily
    credits at the pay-as-you-go rate, the judge left out.

    Args:
        run (Run): the run.
        price (Price): the agent model's prices.
    """
    fresh = run.input_tokens - run.cache_writes - run.cached_tokens
    tokens = (
        fresh * price.input
        + run.cache_writes * price.cache_write
        + run.cached_tokens * price.cache_read
        + run.output_tokens * price.output
    )
    return tokens / 1e6 + run.tavily_credits * CREDIT_USD


def credits(verb: str, depth: str, count: int) -> int:
    """Tavily credits for a search of ``count`` queries or an extract of
    ``count`` URLs: each query costs 1, every 5 URLs cost 1, and
    ``advanced`` depth doubles either. A URL that fails costs nothing, so
    an extract counts as an upper bound.

    Args:
        verb (str): ``search`` or ``extract``.
        depth (str): the request's search or extract depth.
        count (int): the queries or URLs sent.
    """
    rate = 2 if depth == "advanced" else 1
    units = count if verb == "search" else math.ceil(count / 5)
    return rate * max(units, 1)


def option_value(ctx: CommandContext, flag: str) -> str:
    """The value a command line gives a long option, or ``""``.

    Args:
        ctx (CommandContext): the command as policy sees it.
        flag (str): the option, such as ``--depth``.
    """
    words = list(ctx.words)
    for at, word in enumerate(words):
        name, eq, value = word.text.partition("=")
        if word.kind != "option" or name != flag:
            continue
        if eq:
            return value
        follows = words[at + 1] if at + 1 < len(words) else None
        return follows.text if follows and follows.kind == "value" else ""
    return ""


@dataclass
class Arm:
    system: str
    tools: list[BetaToolUnionParam]
    call: Callable[[str, dict[str, JsonValue]], Awaitable[tuple[str, bool]]]


class TavilyCalls(Policy):
    """Refuses every tvly verb but search and extract, and counts the
    Tavily credits the allowed ones spend.

    Args:
        run (Run): the counters to fill.
    """

    def __init__(self, run: Run) -> None:
        self.run = run

    async def pre_command(self, ctx: CommandContext) -> Deny | None:
        if ctx.command != "tvly":
            return None
        verb = next((w.text for w in ctx.words if w.kind == "subcommand"), "")
        if verb not in TVLY_VERBS:
            return Deny("this task searches and extracts only")
        flag = "--depth" if verb == "search" else "--extract-depth"
        operands = sum(w.kind == "operand" for w in ctx.words)
        self.run.tavily_credits += credits(
            verb, option_value(ctx, flag), operands
        )
        return None


class Terminal:
    """The CLI arm: one bash tool over a Mirage workspace with tvly.

    Args:
        tavily_key (str): the key the workspace's tvly carries.
        run (Run): the counters to fill.
        prefix (str): the log prefix of this question and arm.
    """

    def __init__(self, tavily_key: str, run: Run, prefix: str) -> None:
        self.ws = Workspace(
            {"/": RAMVFS()},
            mode=MountMode.WRITE,
            network=NETWORK,
            policies=[TavilyCalls(run)],
        )
        self.ws.register_cli(
            "tvly", TVLY, TavilyConfig(api_key=SecretStr(tavily_key))
        )
        self.session_id: str | None = None
        self.prefix = prefix

    async def call(
        self, name: str, args: dict[str, JsonValue]
    ) -> tuple[str, bool]:
        """Run one bash tool call: a line, or a restart.

        Args:
            name (str): the tool, always bash.
            args (dict[str, JsonValue]): the tool's input.
        """
        if args.get("restart"):
            self.session_id = f"shell-{time.monotonic_ns()}"
            self.ws.create_session(self.session_id)
            return "Shell restarted.", False
        command = str(args["command"])
        print(f"{self.prefix} $ {command}")
        result = await self.ws.shell(command, session_id=self.session_id)
        text = await result.stdout_str() + await result.stderr_str()
        if result.exit_code != 0:
            text += f"\n[exit {result.exit_code}]"
        if len(text) > OUTPUT_CAP:
            text = (
                f"{text[:OUTPUT_CAP]}\n[cut at {OUTPUT_CAP:,} of "
                f"{len(text):,} characters: redirect to a file and read it "
                "in parts]"
            )
        return text or "(no output)", False


@asynccontextmanager
async def open_cli(
    tavily_key: str, run: Run, prefix: str
) -> AsyncIterator[Arm]:
    """A fresh workspace for one question.

    Args:
        tavily_key (str): the key the workspace's tvly carries.
        run (Run): the counters to fill.
        prefix (str): the log prefix of this question and arm.
    """
    terminal = Terminal(tavily_key, run, prefix)
    await terminal.ws.shell("mkdir -p /work")
    try:
        yield Arm(
            CLI_SYSTEM,
            [{"type": "bash_20250124", "name": "bash"}],
            terminal.call,
        )
    finally:
        await terminal.ws.close()


async def call_mcp(
    session: ClientSession,
    run: Run,
    prefix: str,
    name: str,
    args: dict[str, JsonValue],
) -> tuple[str, bool]:
    """Send one tool call to Tavily's MCP server.

    Args:
        session (ClientSession): the MCP session.
        run (Run): the counters to fill.
        prefix (str): the log prefix of this question and arm.
        name (str): the tool.
        args (dict[str, JsonValue]): the tool's input.
    """
    print(f"{prefix} {name} {json.dumps(args, ensure_ascii=False)}")
    if name not in MCP_TOOLS:
        return f"{name} is not available in this task", True
    urls = args.get("urls")
    depth = args.get("search_depth") or args.get("extract_depth")
    run.tavily_credits += credits(
        name.removeprefix("tavily_"),
        str(depth or ""),
        len(urls) if isinstance(urls, list) else 1,
    )
    result = await session.call_tool(name, args)
    text = "".join(c.text for c in result.content if c.type == "text")
    return text or "(no output)", bool(result.is_error)


@asynccontextmanager
async def open_mcp(
    tavily_key: str, run: Run, prefix: str
) -> AsyncIterator[Arm]:
    """A fresh session with Tavily's MCP server for one question.

    Args:
        tavily_key (str): the key sent to the server.
        run (Run): the counters to fill.
        prefix (str): the log prefix of this question and arm.
    """
    headers = {"Authorization": f"Bearer {tavily_key}"}
    timeout = httpx2.Timeout(150.0)
    async with httpx2.AsyncClient(headers=headers, timeout=timeout) as http:
        async with streamable_http_client(TAVILY_MCP, http_client=http) as (
            read,
            write,
        ):
            async with ClientSession(read, write) as session:
                await session.initialize()
                listed = await session.list_tools()
                tools: list[BetaToolUnionParam] = [
                    {
                        "name": tool.name,
                        "description": tool.description or "",
                        "input_schema": tool.input_schema,
                    }
                    for tool in listed.tools
                    if tool.name in MCP_TOOLS
                ]
                yield Arm(
                    MCP_SYSTEM, tools, partial(call_mcp, session, run, prefix)
                )


ARMS = {"cli": open_cli, "mcp": open_mcp}


def decrypt(ciphertext: str, password: str) -> str:
    """XOR a base64 field with the SHA-256 of the row's canary.

    Args:
        ciphertext (str): the base64 field.
        password (str): the row's canary string.
    """
    data = base64.b64decode(ciphertext)
    digest = hashlib.sha256(password.encode()).digest()
    key = digest * (len(data) // len(digest))
    key += digest[: len(data) % len(digest)]
    return bytes(a ^ b for a, b in zip(data, key)).decode()


async def load_rows() -> list[dict[str, str]]:
    """Download the BrowseComp test set."""
    async with aiohttp.ClientSession() as http:
        async with http.get(DATASET) as response:
            response.raise_for_status()
            text = await response.text()
    return list(csv.DictReader(io.StringIO(text)))


def text_of(message: BetaMessage) -> str:
    """The text blocks of a reply, joined.

    Args:
        message (BetaMessage): the reply.
    """
    return "".join(b.text for b in message.content if b.type == "text")


async def solve(
    client: AsyncAnthropic,
    model: str,
    arm: Arm,
    question: str,
    max_turns: int,
    run: Run,
) -> str:
    """Let the model work one question through one arm's tools.

    Args:
        client (AsyncAnthropic): the Claude client.
        model (str): the agent's model.
        arm (Arm): the arm's prompt, tools and executor.
        question (str): the decrypted BrowseComp question.
        max_turns (int): model requests allowed for this question.
        run (Run): the counters to fill.
    """
    messages: list[BetaMessageParam] = [
        {"role": "user", "content": QUERY_TEMPLATE.format(Question=question)}
    ]
    for turn in range(1, max_turns + 1):
        last = turn == max_turns
        if last and turn > 1:
            messages.append({"role": "system", "content": LAST_TURN})
        choice: BetaToolChoiceParam = (
            {"type": "none"} if last else {"type": "auto"}
        )
        reply = await client.beta.messages.create(
            model=model,
            max_tokens=16000,
            system=arm.system,
            tools=arm.tools,
            tool_choice=choice,
            messages=messages,
            output_config={"effort": "high"},
            cache_control={"type": "ephemeral"},
        )
        usage = reply.usage
        cached = usage.cache_read_input_tokens or 0
        writes = usage.cache_creation_input_tokens or 0
        context = usage.input_tokens + writes + cached
        run.turns += 1
        run.input_tokens += context
        run.cache_writes += writes
        run.cached_tokens += cached
        run.contexts.append(context)
        run.output_tokens += usage.output_tokens
        run.peak_context = max(run.peak_context, context)
        messages.append({"role": "assistant", "content": reply.content})
        if reply.stop_reason != "tool_use":
            return text_of(reply)
        results: list[BetaToolResultBlockParam] = []
        for block in reply.content:
            if block.type != "tool_use":
                continue
            args = cast("dict[str, JsonValue]", block.input)
            text, is_error = await arm.call(block.name, args)
            run.tool_calls += 1
            run.tool_chars += len(text)
            run.steps.append(Step(turn, block.name, args, len(text)))
            results.append(
                {
                    "type": "tool_result",
                    "tool_use_id": block.id,
                    "content": text,
                    "is_error": is_error,
                }
            )
        messages.append({"role": "user", "content": results})
    return ""


async def judge(
    client: AsyncAnthropic, question: str, answer: str, response: str
) -> bool:
    """Grade a response with BrowseComp's grader prompt.

    Args:
        client (AsyncAnthropic): the Claude client.
        question (str): the decrypted question.
        answer (str): the decrypted gold answer.
        response (str): the agent's final text.
    """
    prompt = GRADER_TEMPLATE.format(
        question=question, correct_answer=answer, response=response
    )
    reply = await client.beta.messages.create(
        model=JUDGE,
        max_tokens=4096,
        messages=[{"role": "user", "content": prompt}],
        output_config={"effort": "low"},
    )
    match = re.search(r"correct: (yes|no)", text_of(reply))
    return match is not None and match.group(1) == "yes"


def exact_answer(response: str) -> str:
    """The ``Exact Answer:`` line of a response, or its last line.

    Args:
        response (str): the agent's final text.
    """
    match = re.search(r"Exact Answer:\s*(.+)", response)
    if match:
        return match.group(1).strip()
    lines = response.strip().splitlines()
    return lines[-1] if lines else ""


async def run_one(
    client: AsyncAnthropic,
    args: argparse.Namespace,
    tavily_key: str,
    gate: asyncio.Semaphore,
    index: int,
    row: dict[str, str],
    arm_name: str,
) -> Run:
    """Run and grade one question through one arm.

    Args:
        client (AsyncAnthropic): the Claude client.
        args (argparse.Namespace): the parsed flags.
        tavily_key (str): the Tavily API key.
        gate (asyncio.Semaphore): bounds the questions run at once.
        index (int): the question's row in the test set.
        row (dict[str, str]): the encrypted row.
        arm_name (str): ``cli`` or ``mcp``.
    """
    run = Run(index=index, topic=row["problem_topic"], arm=arm_name)
    prefix = f"[#{index} {arm_name}]"
    question = decrypt(row["problem"], row["canary"])
    answer = decrypt(row["answer"], row["canary"])
    async with gate:
        started = time.monotonic()
        try:
            async with ARMS[arm_name](tavily_key, run, prefix) as arm:
                response = await solve(
                    client, args.model, arm, question, args.max_turns, run
                )
            run.seconds = time.monotonic() - started
            run.answer = exact_answer(response)
            run.correct = await judge(client, question, answer, response)
        except Exception as error:
            run.seconds = time.monotonic() - started
            run.error = f"{type(error).__name__}: {error}"
    verdict = "correct" if run.correct else run.error or "wrong"
    print(
        f"{prefix} {verdict}: {run.answer!r} (gold {answer!r}), "
        f"{run.turns} turns, {run.tool_calls} tool calls, "
        f"{run.tavily_credits} Tavily credits, {run.seconds:.0f} s"
    )
    return run


def summarize(runs: list[Run], arms: list[str], price: Price | None) -> None:
    """Print each arm's totals, then how the arms split question by
    question.

    Args:
        runs (list[Run]): every graded run.
        arms (list[str]): the arms, in the order to print them.
        price (Price | None): the agent model's prices, if known.
    """
    header = (
        f"{'arm':<5}{'correct':>9}{'turns':>7}{'calls':>7}{'credits':>9}"
        f"{'tool chars':>12}{'input tok':>12}{'cached':>12}{'output':>9}"
        f"{'peak ctx':>10}{'time s':>8}{'cost $':>9}"
    )
    print(header)
    for arm in arms:
        mine = [r for r in runs if r.arm == arm]
        spent = f"{sum(cost(r, price) for r in mine):.2f}" if price else "-"
        print(
            f"{arm:<5}"
            f"{f'{sum(r.correct for r in mine)}/{len(mine)}':>9}"
            f"{sum(r.turns for r in mine):>7}"
            f"{sum(r.tool_calls for r in mine):>7}"
            f"{sum(r.tavily_credits for r in mine):>9}"
            f"{sum(r.tool_chars for r in mine):>12,}"
            f"{sum(r.input_tokens for r in mine):>12,}"
            f"{sum(r.cached_tokens for r in mine):>12,}"
            f"{sum(r.output_tokens for r in mine):>9,}"
            f"{max((r.peak_context for r in mine), default=0):>10,}"
            f"{sum(r.seconds for r in mine):>8.0f}"
            f"{spent:>9}"
        )
    if len(arms) != 2:
        return
    first, second = arms
    right = {(r.index, r.arm) for r in runs if r.correct}
    split = {"both": 0, f"{first} only": 0, f"{second} only": 0, "neither": 0}
    for index in sorted({r.index for r in runs}):
        a, b = (index, first) in right, (index, second) in right
        if a and b:
            split["both"] += 1
        elif a:
            split[f"{first} only"] += 1
        elif b:
            split[f"{second} only"] += 1
        else:
            split["neither"] += 1
    print(", ".join(f"{name}: {count}" for name, count in split.items()))


async def main() -> None:
    parser = argparse.ArgumentParser(
        description="BrowseComp through Tavily's MCP tools and through "
        "tvly in a Mirage virtual terminal."
    )
    parser.add_argument("--offset", type=int, default=0)
    parser.add_argument("--limit", type=int, default=10)
    parser.add_argument("--arms", default="cli,mcp")
    parser.add_argument("--max-turns", type=int, default=40)
    parser.add_argument("--concurrency", type=int, default=4)
    parser.add_argument("--model", default=MODEL)
    parser.add_argument("--out", help="write one JSON line per run here")
    args = parser.parse_args()
    arms = args.arms.split(",")

    tavily_key = os.environ["TAVILY_API_KEY"]
    client = AsyncAnthropic()
    rows = (await load_rows())[args.offset : args.offset + args.limit]
    gate = asyncio.Semaphore(args.concurrency)
    runs = await asyncio.gather(
        *(
            run_one(client, args, tavily_key, gate, index, row, arm)
            for index, row in enumerate(rows, start=args.offset)
            for arm in arms
        )
    )
    if args.out:
        async with aiofiles.open(args.out, "w") as out:
            for run in runs:
                await out.write(json.dumps(asdict(run)) + "\n")
    print(f"\n=== {len(rows)} questions, {args.model} ===")
    summarize(runs, arms, PRICES.get(args.model))


if __name__ == "__main__":
    asyncio.run(main())

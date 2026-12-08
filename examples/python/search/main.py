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

import argparse
import asyncio
import json
import os
import time
from collections.abc import Callable
from dataclasses import asdict

import aiofiles
from dotenv import load_dotenv
from openai import AsyncOpenAI

from .agent import solve
from .browsecomp import decrypt, exact_answer, judge, load_rows, prompt_for
from .constants import CREDIT_USD, MODEL, PRICES
from .cost import TokenCounter, run_cost
from .jina_code import open_jina_code
from .jina_mcp import open_jina, open_jina_one_call
from .tavily_mcp import open_tavily
from .terminal import (
    open_jina_python_terminal,
    open_jina_terminal,
    open_terminal,
)
from .types import Run

ARMS = {
    "cli": open_terminal,
    "mcp": open_tavily,
    "jina-cli": open_jina_terminal,
    "jina-mcp": open_jina,
    "jina-mcp-one-call": open_jina_one_call,
    "jina-cli-python": open_jina_python_terminal,
    "jina-code": open_jina_code,
}
KEYS = {
    "cli": "TAVILY_API_KEY",
    "mcp": "TAVILY_API_KEY",
    "jina-cli": "JINA_API_KEY",
    "jina-mcp": "JINA_API_KEY",
    "jina-mcp-one-call": "JINA_API_KEY",
    "jina-cli-python": "JINA_API_KEY",
    "jina-code": "JINA_API_KEY",
}


async def run_one(
    client: AsyncOpenAI,
    counter: TokenCounter,
    args: argparse.Namespace,
    gate: asyncio.Semaphore,
    index: int,
    row: dict[str, str],
    arm_name: str,
) -> Run:
    """Run and grade one question through one arm.

    Args:
        client (AsyncOpenAI): the OpenAI client.
        counter (TokenCounter): counts each tool result's tokens.
        args (argparse.Namespace): the parsed flags.
        gate (asyncio.Semaphore): bounds the questions run at once.
        index (int): the question's row in the test set.
        row (dict[str, str]): the encrypted row.
        arm_name (str): a key of ``ARMS``.
    """
    run = Run(index=index, topic=row["problem_topic"], arm=arm_name)
    prefix = f"[#{index} {arm_name}]"
    question = decrypt(row["problem"], row["canary"])
    answer = decrypt(row["answer"], row["canary"])
    async with gate:
        started = time.monotonic()
        try:
            key = os.environ[KEYS[arm_name]]
            async with ARMS[arm_name](key, run, prefix) as arm:
                response = await solve(
                    client,
                    args.model,
                    PRICES.get(args.model),
                    counter,
                    arm,
                    prompt_for(question),
                    args.max_turns,
                    run,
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


def summarize(runs: list[Run], arms: list[str], priced: bool) -> None:
    """Print the arms side by side: results, the model's tokens, then the
    model's and Tavily's cost, and how the arms split question by question.

    Args:
        runs (list[Run]): every graded run.
        arms (list[str]): the arms, in the order to print them.
        priced (bool): whether the agent model's prices are known.
    """
    groups = [[r for r in runs if r.arm == arm] for arm in arms]

    def row(label: str, value: Callable[[list[Run]], str]) -> None:
        print(f"{label:<24}" + "".join(f"{value(g):>14}" for g in groups))

    def dollars(
        value: Callable[[list[Run]], float],
    ) -> Callable[[list[Run]], str]:
        return lambda g: f"{value(g):,.2f}" if priced else "-"

    def per_correct(g: list[Run]) -> str:
        right = sum(r.correct for r in g)
        if not priced or not right:
            return "-"
        return f"{sum(run_cost(r) for r in g) / right:,.2f}"

    print(f"{'':<24}" + "".join(f"{arm:>14}" for arm in arms))
    print("results")
    row("  correct", lambda g: f"{sum(r.correct for r in g)}/{len(g)}")
    row("  turns", lambda g: f"{sum(r.turns for r in g):,}")
    row("  tool calls", lambda g: f"{sum(r.tool_calls for r in g):,}")
    row("  time s", lambda g: f"{sum(r.seconds for r in g):,.0f}")
    print("model tokens")
    row("  input", lambda g: f"{sum(r.input_tokens for r in g):,}")
    row("    cache reads", lambda g: f"{sum(r.cached_tokens for r in g):,}")
    row("    cache writes", lambda g: f"{sum(r.cache_writes for r in g):,}")
    row(
        "    uncached",
        lambda g: (
            f"{sum(r.input_tokens - r.cached_tokens - r.cache_writes for r in g):,}"
        ),
    )
    row("  output", lambda g: f"{sum(r.output_tokens for r in g):,}")
    row("    reasoning", lambda g: f"{sum(r.reasoning_tokens for r in g):,}")
    row("  tool output", lambda g: f"{sum(r.tool_tokens for r in g):,}")
    row(
        "  peak context",
        lambda g: f"{max((r.peak_context for r in g), default=0):,}",
    )
    print("cost $")
    row("  model", dollars(lambda g: sum(r.model_usd for r in g)))
    row("  Tavily credits", lambda g: f"{sum(r.tavily_credits for r in g):,}")
    row(
        "  Tavily",
        lambda g: f"{sum(r.tavily_credits for r in g) * CREDIT_USD:,.2f}",
    )
    row("  total", dollars(lambda g: sum(run_cost(r) for r in g)))
    row("  per correct answer", per_correct)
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
    parser.add_argument("--examples", type=int, default=10)
    parser.add_argument("--arms", default="cli,mcp")
    parser.add_argument("--max-turns", type=int, default=40)
    parser.add_argument("--concurrency", type=int, default=4)
    parser.add_argument("--model", default=MODEL)
    parser.add_argument("--out", help="write one JSON line per run here")
    args = parser.parse_args()
    load_dotenv(".env.development")
    arms = args.arms.split(",")
    client = AsyncOpenAI()
    counter = TokenCounter(client, args.model)
    rows = await load_rows(args.examples)
    gate = asyncio.Semaphore(args.concurrency)
    tasks = [
        run_one(client, counter, args, gate, index, row, arm)
        for index, row in rows
        for arm in arms
    ]
    runs: list[Run] = []
    async with aiofiles.open(args.out or os.devnull, "w") as out:
        for done in asyncio.as_completed(tasks):
            run = await done
            runs.append(run)
            await out.write(json.dumps(asdict(run)) + "\n")
            await out.flush()
    print(f"\n=== {len(rows)} questions, {args.model} ===")
    summarize(runs, arms, args.model in PRICES)


if __name__ == "__main__":
    asyncio.run(main())

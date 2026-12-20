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

"""Query a public zero-auth Streamable HTTP MCP server from Mirage code mode.

This example pairs a Mirage ``Workspace`` with the public read-only
``battle.training`` Streamable HTTP MCP endpoint
(``https://api.battle.training/mcp``). No API key or OAuth setup is required
for read-only inspection calls (``list_ladders`` and ``get_ladder``).

Usage::

    python examples/tools/battle_training_mcp.py
    python examples/tools/battle_training_mcp.py --dry-run
"""

from __future__ import annotations

import argparse
import asyncio
import os
from typing import Any

BATTLE_TRAINING = "https://api.battle.training/mcp"

FETCH_ARENA = """
import asyncio
import json

ladders_res, ladder_res = await asyncio.gather(
    mcp__battle_training__list_ladders(),
    mcp__battle_training__get_ladder(),
)

for label, res in (("list_ladders", ladders_res), ("get_ladder", ladder_res)):
    if res["isError"]:
        raise RuntimeError(f"{label} failed: {res['content'][0]['text']}")

ladders_data = json.loads(ladders_res["content"][0]["text"])
ladder_data = json.loads(ladder_res["content"][0]["text"])
store(
    "arena",
    {
        "ladders": ladders_data.get("ladders", []),
        "entries": ladder_data.get("entries", []),
    },
)
print(
    "Fetched",
    len(ladders_data.get("ladders", [])),
    "ladders and",
    len(ladder_data.get("entries", [])),
    "ranked bots",
)
"""

SUMMARIZE_ARENA = """
arena = load("arena")
open_ladders = [
    item["slug"]
    for item in arena["ladders"]
    if item.get("status") == "open"
]
print("Open ladders:", ", ".join(open_ladders) or "none")
for entry in arena["entries"][:5]:
    print(
        f"#{entry['rank']:>2} {entry['bot']:<20} "
        f"rating={entry['rating']} games={entry['games']}"
    )
"""


def build_tool_config(mcp_url: str) -> dict[str, Any]:
    """Return the Mirage ``Workspace.add_tools`` mapping for the MCP server."""
    return {
        "battle_training": {
            "source": {"mcp": mcp_url},
        }
    }


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description=(
            "Inspect public battle.training ladders through Mirage code mode."
        ),
    )
    parser.add_argument(
        "--url",
        default=os.environ.get("BATTLE_TRAINING_MCP_URL", BATTLE_TRAINING),
        help=(
            f"Streamable HTTP MCP endpoint URL (default: {BATTLE_TRAINING})."
        ),
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Print the tool configuration and exit without network calls.",
    )
    return parser.parse_args(argv)


async def run_example(mcp_url: str) -> None:
    """Attach the public MCP server to a Mirage workspace and run code mode."""
    from mirage import MountMode, Workspace, code_mode
    from mirage.runtime.python.monty import MontyRuntime

    ws = Workspace({}, mode=MountMode.EXEC, machines=[MontyRuntime()])
    try:
        await ws.add_tools(build_tool_config(mcp_url))
        session = await ws.session("battle-training-demo")
        read_only = sorted(
            name
            for name in session.tools.mcp
            if name.startswith("battle_training")
        )
        print(f"Registered {len(read_only)} MCP tools from {mcp_url}")
        code = code_mode(session)
        for program in (FETCH_ARENA, SUMMARIZE_ARENA):
            result = await code.execute({"code": program})
            if result.is_error:
                raise RuntimeError(result.text)
            print(result.text, end="")
    finally:
        await ws.close()


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    if args.dry_run:
        cfg = build_tool_config(args.url)
        print("Dry-run tool config:", cfg)
        print("Code-mode programs:", len((FETCH_ARENA, SUMMARIZE_ARENA)))
        return 0
    asyncio.run(run_example(args.url))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

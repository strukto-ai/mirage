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

"""Discover native MCP tools and call them from Code Mode.

Run with uv run --project python --extra monty python examples/tools/code_mode.py.
Add --deepwiki to read a public wiki over the network.
"""

import argparse
import asyncio
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

import uvicorn
from mcp.server import MCPServer

from mirage import MountMode, Workspace, code_mode
from mirage.runtime.python.monty import MontyRuntime

DEEPWIKI = "https://mcp.deepwiki.com/mcp"
weather = MCPServer("weather", log_level="WARNING")


@weather.tool()
def get_weather(city: str) -> dict[str, str | int]:
    """Return a sample temperature for Tokyo or Paris."""
    return {"city": city, "celsius": {"Tokyo": 23, "Paris": 17}[city]}


@asynccontextmanager
async def serve(server: MCPServer) -> AsyncIterator[str]:
    """Serve the example tool on a temporary loopback port."""
    app = server.streamable_http_app(json_response=True, stateless_http=True)
    http = uvicorn.Server(
        uvicorn.Config(
            app, host="127.0.0.1", port=0, log_level="error", ws="none"
        )
    )
    task = asyncio.create_task(http.serve())
    try:
        while not http.started:
            if task.done():
                await task
                raise RuntimeError("MCP server did not start")
            await asyncio.sleep(0.01)
        port = http.servers[0].sockets[0].getsockname()[1]
        yield f"http://127.0.0.1:{port}/mcp"
    finally:
        http.should_exit = True
        await task


COLLECT = """
import asyncio
import json

results = await asyncio.gather(
    get_weather(city="Tokyo"),
    get_weather(city="Paris"),
)
readings = []
for result in results:
    body = result["content"][0]["text"]
    if result["isError"]:
        raise RuntimeError(body)
    readings.append(json.loads(body))
store("readings", readings)
print("Saved", len(readings), "readings")
"""

COMPARE = """
a, b = load("readings")
print(a["city"], "minus", b["city"], "=", a["celsius"] - b["celsius"], "°C")
"""

WIKI = """
result = await read_wiki_structure(repoName="openai/openai-agents-python")
body = result["content"][0]["text"]
if result["isError"]:
    raise RuntimeError(body)
print("\\n".join(body.splitlines()[:5]))
"""


async def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--deepwiki", action="store_true")
    args = parser.parse_args()
    ws = Workspace({}, mode=MountMode.EXEC, machines=[MontyRuntime()])
    try:
        async with serve(weather) as url:
            await ws.register_mcp("weather", {"url": url})
            if args.deepwiki:
                await ws.register_mcp("deepwiki", {"url": DEEPWIKI})
            session = await ws.session("demo")
            for name, tool in session.tools.mcp.items():
                print(name, list(tool.input_schema["properties"]))
            code = code_mode(session)
            programs = [COLLECT, COMPARE]
            if args.deepwiki:
                programs.append(WIKI)
            for program in programs:
                result = await code.execute({"code": program})
                if result.is_error:
                    raise RuntimeError(result.text)
                print(result.text, end="")
    finally:
        await ws.close()


if __name__ == "__main__":
    asyncio.run(main())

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
import copy
import importlib.util
import tempfile
from pathlib import Path

import demo_server
import openapi_to_mirage

from mirage import CLI, RAMVFS, OpenAPISpecError, Workspace, openapi_cli
from mirage.core.openapi.spec import build_source

# Serves demo_server.py, installs its spec as the `notes` CLI, and runs a few
# lines; then shows a spec refused for an undocumented operation, and the
# same CLI written out by openapi_to_mirage.py. Run from the repo root:
#
#   ./python/.venv/bin/python examples/python/cli/openapi/demo.py

LINES = [
    "notes --help",
    "notes create-note --help",
    'notes create-note \'{"title": "Buy milk", "tags": ["home"]}\'',
    'notes create-note \'{"title": "Ship the CLI", "tags": ["work"]}\'',
    "notes list-notes '{\"tag\": \"home\"}' | jq -r '.[].title'",
    "notes get-note '{\"id\": 2}'",
    "notes delete-note '{\"id\": 2}'",
    "notes get-note '{\"id\": 2}'",
    "notes list-notes '{\"nope\": 1}'",
]


async def run(ws: Workspace, line: str) -> None:
    result = await ws.shell(line)
    print(f"$ {line}")
    print((result.stdout or b"").decode(), end="")
    print((result.stderr or b"").decode(), end="")
    print(f"[exit {result.exit_code}]\n")


def load_cli(path: Path, attr: str) -> CLI:
    spec = importlib.util.spec_from_file_location(path.stem, path)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return getattr(module, attr)


async def main() -> None:
    async with demo_server.served() as url:
        config = {"spec": f"{url}/openapi.json", "base_url": url}
        ws = Workspace({"/data": RAMVFS()})
        ws.register_cli("notes", await openapi_cli(config), config)
        try:
            for line in LINES:
                await run(ws, line)
        finally:
            await ws.close()

        undocumented = copy.deepcopy(demo_server.SPEC)
        del undocumented["paths"]["/notes/{id}"]["get"]["summary"]
        try:
            build_source(undocumented)
        except OpenAPISpecError as error:
            print(f"refused: {error}\n")

        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "notes_cli.py"
            out.write_text(
                await openapi_to_mirage.generate(
                    "notes", config["spec"], None, ["listNotes"]
                )
            )
            ws = Workspace({"/data": RAMVFS()})
            ws.register_cli("notes", load_cli(out, "NOTES"), config)
            try:
                await run(ws, "notes --help")
            finally:
                await ws.close()


if __name__ == "__main__":
    asyncio.run(main())

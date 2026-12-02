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
import importlib.util
import tempfile
from pathlib import Path

import openapi_to_mirage

from mirage import CLI, RAMVFS, OpenAPISpecError, Workspace, openapi_cli
from mirage.accessor.openapi import OpenAPIAccessor
from mirage.core.openapi.config import OpenAPIConfig
from mirage.core.openapi.spec import load_document

# Installs GitHub's REST API from its published OpenAPI spec and runs a few
# reads that need no token; shows the whole spec refused (it has more than
# 1024 operations) and the same CLI written out by openapi_to_mirage.py.
# Run from the repo root:
#
#   ./python/.venv/bin/python examples/python/cli/openapi/demo.py

SPEC = (
    "https://raw.githubusercontent.com/github/rest-api-description/main/"
    "descriptions/api.github.com/api.github.com.json"
)
BASE = "https://api.github.com"
CONFIG = {
    "spec": SPEC,
    "base_url": BASE,
    "tags": ["licenses", "meta"],
    "headers": {"User-Agent": "mirage-openapi-example"},
}
LINES = [
    "github --help",
    "github licenses-get --help",
    'github licenses-get \'{"license": "mit"}\' | jq -c "{key, name, spdx_id}"',
    "github licenses-get-all-commonly-used '{\"per_page\": 3}' | jq -r '.[].key'",
    "github meta-get-zen",
    'github licenses-get \'{"license": "no-such-license"}\'',
    "github licenses-get '{\"nope\": 1}'",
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
    async with OpenAPIAccessor(OpenAPIConfig(spec=SPEC, base_url=BASE)) as api:
        document = load_document(await api.fetch_spec())

    try:
        await openapi_cli({"spec": SPEC, "base_url": BASE}, document)
    except OpenAPISpecError as error:
        print(f"the whole spec is refused: {error}\n")

    ws = Workspace({"/data": RAMVFS()})
    ws.register_cli("github", await openapi_cli(CONFIG, document), CONFIG)
    try:
        for line in LINES:
            await run(ws, line)
    finally:
        await ws.close()

    with tempfile.TemporaryDirectory() as tmp:
        out = Path(tmp) / "github_cli.py"
        out.write_text(
            await openapi_to_mirage.generate(
                "github", SPEC, ["licenses"], None, document
            )
        )
        ws = Workspace({"/data": RAMVFS()})
        ws.register_cli("github", load_cli(out, "GITHUB"), CONFIG)
        try:
            await run(ws, "github --help")
        finally:
            await ws.close()


if __name__ == "__main__":
    asyncio.run(main())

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
"""The config-plane suite: one snake_case block through both registries.

Every other integ case is a shell line run against a mount the runner
built by hand in its own idiom, so the entry point a YAML block actually comes
through -- ``build_vfs`` here, ``buildVfs`` in
``integ/config/run.ts`` -- was exercised by nothing. This suite hands the
same mapping to that entry point on both hosts and compares what came out: the
redacted snapshot state for a config both must accept, or the refusal's
``<VFS>: <field>`` prefix for one both must refuse. Keys are compared
in python's wire spelling; the TypeScript runner folds its camelCase state
back through the rename map the spec dump records.
"""

import asyncio
import inspect
import json
import sys
from pathlib import Path
from typing import Any

from aiohttp import web
from aiohttp.test_utils import TestServer

from mirage.config import WorkspaceConfig, discover_tools, resolve_secrets
from mirage.core.api.client import api_request, status_error
from mirage.types import PathSpec
from mirage.vfs.ram import RAMVFS
from mirage.vfs.registry import build_vfs
from mirage.workspace.workspace import Workspace

HOST = "python"
SUITE = Path(__file__).parent / "cases.json"


def _problems(
    case: dict[str, Any], state: dict[str, Any] | None, error: str | None
) -> list[str]:
    """Judge one case's outcome against its expectation.

    Args:
        case (dict[str, Any]): the case as written in ``cases.json``.
        state (dict[str, Any] | None): the built VFS's redacted
            config, or None when the build refused.
        error (str | None): the refusal message, or None when it built.

    Returns:
        list[str]: one line per mismatch, empty when the case passed.
    """
    expect = case["expect"]
    label = f"config/{case['id']}"
    if "refused" in expect:
        if error is None:
            return [
                f"{label}: expected a refusal containing "
                f"{expect['refused']!r}, but the config was accepted"
            ]
        if expect["refused"] not in error:
            return [
                f"{label}: refusal {error!r} does not contain "
                f"{expect['refused']!r}"
            ]
        return []
    if error is not None:
        return [
            f"{label}: expected the config to be accepted, "
            f"refused with {error!r}"
        ]
    assert state is not None
    out = []
    for key, want in expect.get("state", {}).items():
        if key not in state:
            out.append(f"{label}: state lacks {key!r}")
        elif state[key] != want:
            out.append(
                f"{label}: state[{key!r}] = {state[key]!r}, expected {want!r}"
            )
    for key in expect.get("absent", []):
        if key in state:
            out.append(
                f"{label}: state carries {key!r} = {state[key]!r}, "
                "expected it dropped"
            )
    return out


class BodyRAM(RAMVFS):
    """A file whose body comes from the local HTTP service.

    Args:
        url (str): the fixture response URL.
    """

    def __init__(self, url: str) -> None:
        super().__init__()
        self.url = url

    async def read(
        self, path: PathSpec, offset: int = 0, size: int | None = None
    ) -> bytes:
        text = await api_request(
            "GET", self.url, error_of=status_error, read="text"
        )
        return text.encode()


async def _workspace(case: dict[str, Any]) -> list[str]:
    try:
        config = WorkspaceConfig.model_validate(case["config"])
        resolved = await resolve_secrets(config)
        kwargs = resolved.to_workspace_kwargs(await discover_tools(resolved))
    except ValueError as exc:
        return _problems(case, None, str(exc))
    if "body_bytes" not in case:
        try:
            ws = Workspace(**kwargs)
        except ValueError as exc:
            return _problems(case, None, str(exc))
        try:
            if "command" in case:
                result = await ws.shell(case["command"])
                return _problems(
                    case,
                    {
                        "stdout": (result.stdout or b"").decode(),
                        "stderr": (result.stderr or b"").decode(),
                        "exit_code": result.exit_code,
                    },
                    None,
                )
            return _problems(
                case, {"max_body_bytes": ws.registry.body_limit}, None
            )
        finally:
            await ws.close()

    hits = []

    async def answer(request):
        hits.append(1)
        return web.Response(text="x" * case["body_bytes"])

    app = web.Application()
    app.router.add_get("/", answer)
    async with TestServer(app) as server:
        kwargs["mounts"] = {"/body": BodyRAM(str(server.make_url("/")))}
        ws = Workspace(**kwargs)
        try:
            await ws.vfs.write("/body/file", b"")
            result = await ws.shell("cat /body/file")
            assert hits, "the mount read never reached the service"
            return _problems(
                case,
                {
                    "stdout": (result.stdout or b"").decode(),
                    "stderr": (result.stderr or b"").decode(),
                    "exit_code": result.exit_code,
                },
                None,
            )
        finally:
            await ws.close()


async def _run(case: dict[str, Any]) -> list[str]:
    if case["vfs"] == "workspace":
        return await _workspace(case)
    try:
        vfs = build_vfs(case["vfs"], dict(case["config"]))
    except Exception as exc:
        return _problems(case, None, str(exc))
    state = vfs.get_state()
    if inspect.isawaitable(state):
        state = await state
    close = getattr(vfs, "close", None)
    if close is not None:
        closed = close()
        if inspect.isawaitable(closed):
            await closed
    config = state.get("config") if isinstance(state, dict) else None
    if not isinstance(config, dict):
        return [f"config/{case['id']}: state carries no config mapping"]
    return _problems(case, config, None)


async def main() -> int:
    suite = json.loads(SUITE.read_text())
    passed = 0
    failures: list[str] = []
    for case in suite["cases"]:
        if HOST not in case.get("hosts", ["python", "typescript"]):
            continue
        problems = await _run(case)
        if problems:
            failures.extend(problems)
            print(f"FAIL config/{case['id']}")
        else:
            passed += 1
            print(f"ok config/{case['id']}")
    print(f"\n{passed} passed, {len(failures)} failed")
    for line in failures:
        print(f"  {line}")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))

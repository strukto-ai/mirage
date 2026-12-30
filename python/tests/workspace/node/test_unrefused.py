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

import dataclasses
from collections.abc import Callable, Coroutine
from typing import Any

import pytest
from pydantic import BaseModel, ConfigDict

from mirage import Context, MountMode, Workspace
from mirage.commands.cli.types import CLI, CLIHandler
from mirage.commands.spec.types import Argument, CommandSpec
from mirage.io import IOResult
from mirage.io.yield_budget import YieldBudget
from mirage.policy import HandOff
from mirage.secrets import registry
from mirage.secrets.registry import register_secrets
from mirage.secrets.types import ResolvedSecret
from mirage.shell.parse import parse
from mirage.vfs.ram import RAMVFS
from mirage.workspace.node import occurrence
from mirage.workspace.node.unrefused import unrefused_nodes
from mirage.workspace.workspace.fill import line_nodes

FetchFn = Callable[[Any, str], Coroutine[Any, Any, ResolvedSecret]]


class FakeConfig(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")


@pytest.fixture(autouse=True)
def fresh_custom(monkeypatch):
    monkeypatch.setattr(registry, "_REGISTERED", {})


def counting_source(fields: dict[str, str]) -> tuple[list[str], FetchFn]:
    calls: list[str] = []

    async def fetch(config: FakeConfig, ref: str) -> ResolvedSecret:
        calls.append(ref)
        return ResolvedSecret(fields=dict(fields))

    return calls, fetch


def _ruled(verb: str, name: str, reason: str) -> dict[str, Any]:
    return {"commands": {name: {"decision": verb, "reason": reason}}}


def _policed_ws(deny: str, env) -> Workspace:
    return Workspace(
        {"/": RAMVFS()},
        mode=MountMode.WRITE,
        env=env,
        profiles={"p": _ruled("deny", deny, f"{deny} is off")},
        profile="p",
    )


async def _print_token(config: None, paths, texts, ctx: Context):
    return f"{ctx.flags.get('token')}\n".encode(), IOResult()


def _probe_cli() -> CLI:
    return CLI(
        spec=CommandSpec(
            name="probe",
            arguments=(
                Argument("--token", env="CLI_ROOT"),
                Argument("texts", nargs="*", metavar=""),
            ),
        ),
        handlers={"": CLIHandler(fn=_print_token)},
    )


@pytest.mark.asyncio
async def test_the_policy_pass_places_a_stored_body_once(monkeypatch):
    calls, fetch = counting_source({"TOKEN": "t0"})
    register_secrets("fake", FakeConfig, fetch)
    ws = _policed_ws("printenv", {"TOKEN": {"from": "fake", "ref": "r"}})
    placed: list[Any] = []
    root_frame = occurrence.root_frame

    def counted(node: Any, *args: Any) -> Any:
        placed.append(node)
        return root_frame(node, *args)

    monkeypatch.setattr(occurrence, "root_frame", counted)
    counts = []
    try:
        session = ws.get_session(ws.default_session_id)
        for size in (5, 50):
            await ws.shell(
                "f() {\n" + "echo $TOKEN\ng() { :; }\n" * size + "}"
            )
            budget = YieldBudget()
            nodes = await line_nodes(parse("f"), session, budget)
            placed.clear()
            served = await unrefused_nodes(
                nodes,
                session,
                ws.registry,
                ws.namespace,
                HandOff(),
                budget,
                False,
            )
            assert len(served) == 2 * size + 1
            counts.append(len(placed))
        assert counts[0] == counts[1]
    finally:
        await ws.close()


CAT_REFUSED = {"mounts": {"/secret": {"commands": {"cat": "deny"}}}}


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("line", "shadowed", "profile"),
    [
        (
            "probe",
            "probe",
            {"paths": {"hide": ["/secret"]}, "commands": {"*": "allow"}},
        ),
        ("probe", "probe", {"commands": {"*": "deny"}}),
        (
            "timeout 5 printenv TOKEN",
            "timeout",
            {"commands": {"printenv": "deny"}},
        ),
        ("cat secret", "cat", CAT_REFUSED),
        ("timeout 5 cat secret", "cat", CAT_REFUSED),
        ("eval 'cat secret'", "cat", CAT_REFUSED),
        ("/tmp/cat secret", "cat", CAT_REFUSED),
    ],
)
async def test_the_policy_pass_takes_how_the_line_runs(
    line, shadowed, profile
):
    # A function shadows the command, so only a program run is refused.
    ws = Workspace(
        {"/": RAMVFS()},
        mode=MountMode.WRITE,
        profiles={"p": profile},
    )
    try:
        service = dataclasses.replace(_probe_cli(), config_model=FakeConfig)
        ws.register_cli("probe", service, config={})
        session = ws.create_session("s", profile="p")
        await ws.shell(f"{shadowed}() {{ :; }}", session_id="s")
        assert shadowed in session.functions
        root = parse(line)
        for as_program, served in ((False, [root]), (True, [])):
            assert (
                await unrefused_nodes(
                    [root],
                    session,
                    ws.registry,
                    ws.namespace,
                    HandOff(),
                    YieldBudget(),
                    as_program,
                )
                == served
            )
    finally:
        await ws.close()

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
import dataclasses
import io
import json
import tracemalloc
from collections.abc import Awaitable, Callable, Coroutine
from typing import Any

import pytest
from pydantic import BaseModel, ConfigDict, SecretStr

from mirage import (
    Action,
    CommandContext,
    Context,
    Deny,
    MountMode,
    Policy,
    Workspace,
)
from mirage.commands.cli.types import CLI, CLIHandler
from mirage.commands.spec.types import Argument, CommandSpec, FlagValue
from mirage.io import IOResult, yield_budget
from mirage.io.network import NetworkRule, network_bound
from mirage.io.yield_budget import YieldBudget
from mirage.observe.log_entry import EVENT_COMMAND, EVENT_RESULT
from mirage.policy import HandOff
from mirage.policy.match import Outcome
from mirage.policy.types import Decision, RouteContext, Scope
from mirage.runtime.base import Runtime
from mirage.runtime.mixin import LineExecutorMixin
from mirage.runtime.python.monty import MontyRuntime
from mirage.runtime.types import RunResult, ScriptSource
from mirage.secrets import registry
from mirage.secrets.errors import SecretsError
from mirage.secrets.registry import register_secrets
from mirage.secrets.types import ResolvedSecret
from mirage.shell.parse import parse
from mirage.shell.variable import ManagedRef, ShellVar, VarAttr
from mirage.types import HiddenVars, Limit, Visibility
from mirage.utils.abort import MirageAbortError
from mirage.vfs.ram import RAMVFS
from mirage.workspace.mount.namespace.ram import RAMNamespaceStore
from mirage.workspace.node import occurrence
from mirage.workspace.node.explain import unrefused_nodes
from mirage.workspace.session import SessionState
from mirage.workspace.snapshot.state import to_state_dict
from mirage.workspace.workspace import execute
from mirage.workspace.workspace.fill import (
    AtOnce,
    fill_names,
    line_nodes,
    planning_session,
)
from tests.fixtures.held_loop import HeldLoop, run_on_held_loop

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


async def slow_fetch(config: FakeConfig, ref: str) -> ResolvedSecret:
    await asyncio.sleep(0.3)
    return ResolvedSecret(fields={"TOKEN": "t0"})


def dead_source() -> FetchFn:
    async def fetch(config: FakeConfig, ref: str) -> ResolvedSecret:
        raise RuntimeError("connection refused")

    return fetch


def _ws(env, **kw) -> Workspace:
    return Workspace(
        {"/": RAMVFS()}, mode=kw.pop("mode", MountMode.WRITE), env=env, **kw
    )


@pytest.mark.asyncio
async def test_lazy_fetches_only_when_referenced_and_only_once():
    calls, fetch = counting_source({"TOKEN": "t0"})
    register_secrets("fake", FakeConfig, fetch)
    ws = _ws({"TOKEN": {"from": "fake", "ref": "r"}})
    try:
        assert (await ws.shell("echo hi")).exit_code == 0
        assert calls == []
        io = await ws.shell("echo $TOKEN")
        assert (await io.stdout_str()) == "t0\n"
        assert calls == ["r"]
        io = await ws.shell("echo $TOKEN")
        assert (await io.stdout_str()) == "t0\n"
        assert calls == ["r"]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_managed_value_is_fetched_under_the_workspace_network():
    bound: list[NetworkRule | None] = []

    async def fetch(config: FakeConfig, ref: str) -> ResolvedSecret:
        bound.append(network_bound())
        return ResolvedSecret(fields={"TOKEN": "t0"})

    register_secrets("fake", FakeConfig, fetch)
    ws = _ws({"TOKEN": {"from": "fake", "ref": "r"}}, network=False)
    try:
        io = await ws.shell("echo $TOKEN")
        assert (await io.stdout_str()) == "t0\n"
        assert bound == [ws.registry.network]
        assert bound[0] is not None
    finally:
        await ws.close()


class _WatchedStore(RAMNamespaceStore):
    """A session store that keeps the network rule each save runs under."""

    def __init__(self) -> None:
        super().__init__()
        self.bound: list[NetworkRule | None] = []

    async def cas_set(
        self, key: str, fields: dict[str, Any], expected_generation: int
    ) -> bool:
        self.bound.append(network_bound())
        return await super().cas_set(key, fields, expected_generation)


@pytest.mark.asyncio
async def test_a_managed_line_saves_its_question_outside_the_network():
    # The session store is the host's own, which the workspace's lines may
    # have no way to reach.
    _, fetch = counting_source({"TOKEN": "t0"})
    register_secrets("fake", FakeConfig, fetch)
    store = _WatchedStore()
    asked: list[list[NetworkRule | None]] = []

    async def approve(record: Decision) -> Decision:
        asked.append(list(store.bound))
        return dataclasses.replace(record, outcome=Outcome.ALLOW)

    ws = _ws(
        {"TOKEN": {"from": "fake", "ref": "r"}},
        network=False,
        session_store=store,
        profiles={
            "p": {
                "commands": {"printenv": {"decision": "ask", "reason": "why"}}
            }
        },
        profile="p",
        on_ask=approve,
    )
    try:
        await ws.shell("true")
        store.bound.clear()
        io = await ws.shell("printenv TOKEN")
        assert (await io.stdout_str()) == "t0\n"
        assert asked == [[None]]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_fetch_before_the_run_spends_the_line_deadline():
    register_secrets("fake", FakeConfig, slow_fetch)
    ws = _ws(
        {"TOKEN": {"from": "fake", "ref": "r"}},
        command_limits={"@line": Limit(timeout_seconds=0.2)},
    )
    try:
        io = await ws.shell("echo $TOKEN")
        assert io.exit_code == 124
        assert "line: timed out after 0.2s" in (await io.stderr_str())
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_whole_env_command_fetches_an_unspelled_name():
    calls, fetch = counting_source({"TOKEN": "t0"})
    register_secrets("fake", FakeConfig, fetch)
    ws = _ws({"TOKEN": {"from": "fake", "ref": "r"}})
    try:
        assert (await ws.shell("ls /")).exit_code == 0
        assert calls == []
        io = await ws.shell("env")
        assert "TOKEN=t0" in (await io.stdout_str())
        assert calls == ["r"]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_eager_joins_every_line_a_lazy_sibling_waits():
    calls, fetch = counting_source({"E": "ev", "L": "lv"})
    register_secrets("fake", FakeConfig, fetch)
    ws = _ws(
        {
            "E": {"from": "fake", "ref": "re", "fetch": "eager"},
            "L": {"from": "fake", "ref": "rl"},
        }
    )
    try:
        assert (await ws.shell("echo hi")).exit_code == 0
        assert calls == ["re"]
        session = ws.get_session(ws.default_session_id)
        assert session.vars["E"].value == "ev"
        assert session.vars["L"].value is None
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_two_names_one_secret_is_one_fetch():
    calls, fetch = counting_source({"user": "u", "pass": "p"})
    register_secrets("fake", FakeConfig, fetch)
    ws = _ws(
        {
            "DB_USER": {"from": "fake", "ref": "db", "key": "user"},
            "DB_PASS": {"from": "fake", "ref": "db", "key": "pass"},
        }
    )
    try:
        io = await ws.shell("echo $DB_USER:$DB_PASS")
        assert (await io.stdout_str()) == "u:p\n"
        assert calls == ["db"]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_key_defaults_to_the_variable_name():
    calls, fetch = counting_source({"API": "v"})
    register_secrets("fake", FakeConfig, fetch)
    ws = _ws({"API": {"from": "fake", "ref": "r"}})
    try:
        io = await ws.shell("echo $API")
        assert (await io.stdout_str()) == "v\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_missing_key_names_both_sides():
    calls, fetch = counting_source({"a": "1", "b": "2"})
    register_secrets("fake", FakeConfig, fetch)
    ws = _ws({"T": {"from": "fake", "ref": "r", "key": "c"}})
    try:
        io = await ws.shell("echo $T")
        assert io.exit_code == 1
        err = io.stderr.decode()
        assert "T" in err and "'c'" in err and "a, b" in err
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_per_session_env_is_that_sessions_alone():
    calls, fetch = counting_source({"S": "sv"})
    register_secrets("fake", FakeConfig, fetch)
    ws = _ws(None)
    try:
        ws._session_mgr.create("s2", env={"S": {"from": "fake", "ref": "r"}})
        io = await ws.shell("echo $S", session_id="s2")
        assert (await io.stdout_str()) == "sv\n"
        assert calls == ["r"]
        assert "S" not in ws.get_session(ws.default_session_id).vars
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_guest_runtime_reads_the_fetched_value():
    calls, fetch = counting_source({"GITHUB_TOKEN": "gt"})
    register_secrets("fake", FakeConfig, fetch)
    ws = _ws(
        {"GITHUB_TOKEN": {"from": "fake", "ref": "r"}},
        mode=MountMode.EXEC,
        machines=[MontyRuntime()],
    )
    try:
        io = await ws.shell(
            "python3 -c 'import os; print(os.environ[\"GITHUB_TOKEN\"])'"
        )
        assert io.exit_code == 0
        assert (await io.stdout_str()) == "gt\n"
        assert calls == ["r"]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_readonly_preset_refuses_with_bash_wording():
    ws = _ws({"EDITOR": {"value": "vi", "readonly": True}})
    try:
        io = await ws.shell("EDITOR=x")
        assert io.exit_code == 1
        assert io.stderr == b"bash: line 1: EDITOR: readonly variable\n"
        io = await ws.shell("unset EDITOR")
        assert io.exit_code == 1
        assert io.stderr == (
            b"bash: line 1: unset: EDITOR: cannot unset: readonly variable\n"
        )
        io = await ws.shell("echo $EDITOR")
        assert (await io.stdout_str()) == "vi\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_export_p_renders_an_unfetched_managed_name_unset():
    # Written straight into the session (no env block), so the fill
    # pass is off and the renderer meets the third state itself.
    ws = _ws(None)
    try:
        session = ws.get_session(ws.default_session_id)
        session.vars["T"] = ShellVar(
            None,
            frozenset({VarAttr.EXPORT}),
            managed=ManagedRef("fake", "r", "T", False),
        )
        io = await ws.shell("export -p")
        assert "declare -x T\n" in (await io.stdout_str())
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_cmdsub_fetches_through_the_inner_fill():
    calls, fetch = counting_source({"TOKEN": "t0"})
    register_secrets("fake", FakeConfig, fetch)
    ws = _ws({"TOKEN": {"from": "fake", "ref": "r"}})
    try:
        io = await ws.shell("x=$(echo $TOKEN); echo $x")
        assert (await io.stdout_str()) == "t0\n"
        assert calls == ["r"]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_subshell_export_detaches_only_the_fork():
    calls, fetch = counting_source({"TOKEN": "t0"})
    register_secrets("fake", FakeConfig, fetch)
    ws = _ws({"TOKEN": {"from": "fake", "ref": "r"}})
    try:
        io = await ws.shell("(export TOKEN=y; echo $TOKEN)")
        assert (await io.stdout_str()) == "y\n"
        parent = ws.get_session(ws.default_session_id).vars["TOKEN"]
        assert parent.managed is not None
        io = await ws.shell("echo $TOKEN")
        assert (await io.stdout_str()) == "t0\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_write_then_read_detaches_and_serializes_the_value():
    calls, fetch = counting_source({"TOKEN": "t0"})
    register_secrets("fake", FakeConfig, fetch)
    ws = _ws({"TOKEN": {"from": "fake", "ref": "r"}})
    try:
        assert (await ws.shell("export TOKEN=mine")).exit_code == 0
        after_write = len(calls)
        io = await ws.shell("echo $TOKEN")
        assert (await io.stdout_str()) == "mine\n"
        assert len(calls) == after_write
        d = ws.get_session(ws.default_session_id).to_dict()
        assert d["env"]["TOKEN"] == "mine"
        assert "managed" not in d
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_dead_source_fails_only_the_command_that_needs_it():
    register_secrets("fake", FakeConfig, dead_source())
    ws = _ws({"TOKEN": {"from": "fake", "ref": "r"}})
    try:
        io = await ws.shell("echo $TOKEN")
        assert io.exit_code == 1
        # The source's own words stay host-side: the agent learns the
        # variable and the source name, never the exception text.
        assert io.stderr == b"TOKEN: cannot fetch from fake\n"
        assert (await ws.shell("ls /")).exit_code == 0
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_failed_fetch_sets_the_exit_status():
    register_secrets("fake", FakeConfig, dead_source())
    ws = _ws({"TOKEN": {"from": "fake", "ref": "r"}})
    try:
        assert (await ws.shell("true")).exit_code == 0
        assert (await ws.shell("echo $TOKEN")).exit_code == 1
        io = await ws.shell("echo $?")
        assert (await io.stdout_str()) == "1\n"
    finally:
        await ws.close()


def test_an_unknown_source_fails_at_construction():
    with pytest.raises(SecretsError, match="unknown secrets source"):
        _ws({"T": {"from": "nope", "ref": "r"}})
    with pytest.raises(SecretsError, match="unknown secrets source"):
        _ws(None, profiles={"p": {"env": {"T": {"from": "nope", "ref": "r"}}}})


@pytest.mark.asyncio
async def test_a_snapshot_profile_naming_an_unknown_source_fails_to_load(
    monkeypatch,
):
    register_secrets("fake", FakeConfig, dead_source())
    ws = _ws(
        None, profiles={"p": {"env": {"T": {"from": "fake", "ref": "r"}}}}
    )
    buf = io.BytesIO()
    await ws.snapshot(buf)
    await ws.close()
    monkeypatch.setattr(registry, "_REGISTERED", {})
    buf.seek(0)
    with pytest.raises(SecretsError, match="unknown secrets source 'fake'"):
        await Workspace.load(buf)


# A profile's env speaks the workspace env grammar, so a credential a
# profile names is a pointer: fetched when a line reads it, in the default
# session and a created one alike, and written as its pointer by the
# snapshot that carries every declared profile.
@pytest.mark.asyncio
async def test_a_profile_env_pointer_fetches_and_snapshots_as_a_pointer():
    calls, fetch = counting_source({"TOKEN": "t0"})
    register_secrets("fake", FakeConfig, fetch)
    pointer = {"from": "fake", "ref": "r"}
    ws = _ws(None, profiles={"default": {"env": {"TOKEN": pointer}}})
    try:
        ws.create_session("agent")
        for sid in (ws.default_session_id, "agent"):
            io = await ws.shell("echo $TOKEN", session_id=sid)
            assert (await io.stdout_str()) == "t0\n"
        state = await to_state_dict(ws)
        assert state["profiles"]["default"]["env"] == {"TOKEN": pointer}
        assert "t0" not in json.dumps([state["profiles"], state["sessions"]])
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_mutating_export_detaches_without_fetching():
    register_secrets("fake", FakeConfig, dead_source())
    ws = _ws({"TOKEN": {"from": "fake", "ref": "r"}})
    try:
        io = await ws.shell("export TOKEN=local")
        assert io.exit_code == 0
        io = await ws.shell("echo $TOKEN")
        assert (await io.stdout_str()) == "local\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_mutating_forms_do_not_render_the_environment():
    calls, fetch = counting_source({"TOKEN": "t0"})
    register_secrets("fake", FakeConfig, fetch)
    ws = _ws({"TOKEN": {"from": "fake", "ref": "r"}})
    try:
        for line in (
            "set -u",
            "set +u",
            "declare -x OTHER=1",
            "export OTHER=2",
            "printenv PATH",
        ):
            await ws.shell(line)
        assert calls == []
        io = await ws.shell("declare -p TOKEN")
        assert "t0" in (await io.stdout_str())
        assert calls == ["r"]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_printenv_of_the_name_fetches_it():
    calls, fetch = counting_source({"TOKEN": "t0"})
    register_secrets("fake", FakeConfig, fetch)
    ws = _ws({"TOKEN": {"from": "fake", "ref": "r"}})
    try:
        io = await ws.shell("printenv TOKEN")
        assert (await io.stdout_str()) == "t0\n"
        assert calls == ["r"]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_hidden_managed_name_never_fetches():
    calls, fetch = counting_source({"TOKEN": "t0"})
    register_secrets("fake", FakeConfig, fetch)
    ws = _ws({"TOKEN": {"from": "fake", "ref": "r", "fetch": "eager"}})
    try:
        session = ws.get_session(ws.default_session_id)
        session.visibility = Visibility(vars=HiddenVars(names=("TOKEN",)))
        io = await ws.shell("env")
        assert io.exit_code == 0
        assert "TOKEN" not in (await io.stdout_str())
        io = await ws.shell("echo [$TOKEN]")
        assert (await io.stdout_str()) == "[]\n"
        assert calls == []
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_stored_function_body_fills_across_lines():
    calls, fetch = counting_source({"TOKEN": "t0"})
    register_secrets("fake", FakeConfig, fetch)
    ws = _ws({"TOKEN": {"from": "fake", "ref": "r"}})
    try:
        assert (await ws.shell('f() { echo "t:$TOKEN"; }')).exit_code == 0
        assert calls == []
        io = await ws.shell("f")
        assert (await io.stdout_str()) == "t:t0\n"
        assert calls == ["r"]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_function_calling_function_fills_transitively():
    calls, fetch = counting_source({"TOKEN": "t0"})
    register_secrets("fake", FakeConfig, fetch)
    ws = _ws({"TOKEN": {"from": "fake", "ref": "r"}})
    try:
        await ws.shell('inner() { echo "i:$TOKEN"; }')
        await ws.shell("outer() { inner; }")
        assert calls == []
        io = await ws.shell("outer")
        assert (await io.stdout_str()) == "i:t0\n"
        assert calls == ["r"]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_alias_body_fills_on_invocation():
    calls, fetch = counting_source({"TOKEN": "t0"})
    register_secrets("fake", FakeConfig, fetch)
    ws = _ws({"TOKEN": {"from": "fake", "ref": "r"}})
    try:
        assert (await ws.shell("shopt -s expand_aliases")).exit_code == 0
        line = "alias show='echo \"a:$TOKEN\"'"
        assert (await ws.shell(line)).exit_code == 0
        assert calls == []
        io = await ws.shell("show")
        assert (await io.stdout_str()) == "a:t0\n"
        assert calls == ["r"]
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "lines, out",
    [
        (
            (
                "alias show='echo \"a:$TOKEN\"'",
                "f() { show; }",
                "unalias show",
            ),
            "a:t0\n",
        ),
        (
            (
                "alias show='echo b'",
                'f() { cat <(show); echo "$(show)"; }',
                "alias show='echo \"a:$TOKEN\"'",
            ),
            "a:t0\na:t0\n",
        ),
    ],
)
async def test_a_functions_alias_fills_on_invocation(lines, out):
    calls, fetch = counting_source({"TOKEN": "t0"})
    register_secrets("fake", FakeConfig, fetch)
    ws = _ws({"TOKEN": {"from": "fake", "ref": "r"}})
    try:
        for line in ("shopt -s expand_aliases", *lines):
            assert (await ws.shell(line)).exit_code == 0
        io = await ws.shell("f")
        assert (await io.stdout_str()) == out
        assert calls == ["r"]
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "lines, line",
    [
        (
            ("alias echo='printf \"$TOKEN\"'", "f() { :; }", "unalias echo"),
            "echo ok",
        ),
        (
            (
                "alias a='echo \"$TOKEN\"'",
                'f() { echo "$(a)"; }',
                "alias a='echo ok'",
            ),
            "f",
        ),
    ],
)
async def test_a_saved_alias_fetches_nothing_where_it_is_not_read(lines, line):
    calls, fetch = counting_source({"TOKEN": "t0"})
    register_secrets("fake", FakeConfig, fetch)
    ws = _ws({"TOKEN": {"from": "fake", "ref": "r"}})
    try:
        for setup in ("shopt -s expand_aliases", *lines):
            assert (await ws.shell(setup)).exit_code == 0
        io = await ws.shell(line)
        assert (await io.stdout_str()) == "ok\n"
        assert calls == []
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_alias_rest_is_not_a_managed_read():
    calls, fetch = counting_source({"token": "v"})
    register_secrets("fake", FakeConfig, fetch)
    ws = _ws(
        {
            "__mirage_alias_rest__": {
                "from": "fake",
                "ref": "r",
                "key": "token",
            },
        }
    )
    try:
        await ws.shell("shopt -s expand_aliases")
        await ws.shell("alias ll='echo hi'")
        io = await ws.shell("ll")
        assert (await io.stdout_str()) == "hi\n"
        assert calls == []
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_alias_never_fetches_while_expansion_is_off():
    calls, fetch = counting_source({"TOKEN": "t0"})
    register_secrets("fake", FakeConfig, fetch)
    ws = _ws({"TOKEN": {"from": "fake", "ref": "r"}})
    try:
        await ws.shell("alias show='echo $TOKEN'")
        io = await ws.shell("show")
        assert io.exit_code != 0
        assert calls == []
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_invocation_before_redefinition_fills_the_stored_body():
    calls, fetch = counting_source({"TOKEN": "t0"})
    register_secrets("fake", FakeConfig, fetch)
    ws = _ws({"TOKEN": {"from": "fake", "ref": "r"}})
    try:
        assert (await ws.shell('f() { echo "t:$TOKEN"; }')).exit_code == 0
        assert calls == []
        io = await ws.shell("f; f() { :; }")
        assert (await io.stdout_str()) == "t:t0\n"
        assert calls == ["r"]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_every_same_line_redefinition_body_fills():
    calls, fetch = counting_source({"TOKEN": "t0"})
    register_secrets("fake", FakeConfig, fetch)
    ws = _ws({"TOKEN": {"from": "fake", "ref": "r"}})
    try:
        io = await ws.shell('f() { :; }; f; f() { echo "e:$TOKEN"; }; f')
        assert (await io.stdout_str()) == "e:t0\n"
        assert calls == ["r"]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_body_local_mask_never_fetches():
    calls, fetch = counting_source({"TOKEN": "t0"})
    register_secrets("fake", FakeConfig, fetch)
    ws = _ws({"TOKEN": {"from": "fake", "ref": "r"}})
    try:
        io = await ws.shell('f() { local TOKEN=shadow; echo "in:$TOKEN"; }; f')
        assert (await io.stdout_str()) == "in:shadow\n"
        assert calls == []
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_body_mask_leaves_the_line_read_fetching():
    calls, fetch = counting_source({"TOKEN": "t0"})
    register_secrets("fake", FakeConfig, fetch)
    ws = _ws({"TOKEN": {"from": "fake", "ref": "r"}})
    try:
        io = await ws.shell('f() { local TOKEN=shadow; }; f; echo "g:$TOKEN"')
        assert (await io.stdout_str()) == "g:t0\n"
        assert calls == ["r"]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_body_read_before_its_mask_fetches():
    calls, fetch = counting_source({"TOKEN": "t0"})
    register_secrets("fake", FakeConfig, fetch)
    ws = _ws({"TOKEN": {"from": "fake", "ref": "r"}})
    try:
        io = await ws.shell(
            'f() { echo "pre:$TOKEN"; local TOKEN=shadow; }; f'
        )
        assert (await io.stdout_str()) == "pre:t0\n"
        assert calls == ["r"]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_body_assignment_masks_its_own_read():
    calls, fetch = counting_source({"TOKEN": "t0"})
    register_secrets("fake", FakeConfig, fetch)
    ws = _ws({"TOKEN": {"from": "fake", "ref": "r"}})
    try:
        io = await ws.shell('f() { TOKEN=w; echo "in:$TOKEN"; }; f')
        assert (await io.stdout_str()) == "in:w\n"
        assert calls == []
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_body_mask_reading_the_standing_value_fetches():
    calls, fetch = counting_source({"TOKEN": "t0"})
    register_secrets("fake", FakeConfig, fetch)
    ws = _ws({"TOKEN": {"from": "fake", "ref": "r"}})
    try:
        io = await ws.shell('f() { local TOKEN=$TOKEN; echo "in:$TOKEN"; }; f')
        assert (await io.stdout_str()) == "in:t0\n"
        assert calls == ["r"]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_stored_body_mask_holds_across_lines():
    calls, fetch = counting_source({"TOKEN": "t0"})
    register_secrets("fake", FakeConfig, fetch)
    ws = _ws({"TOKEN": {"from": "fake", "ref": "r"}})
    try:
        # The stored statements keep their container, so the body's
        # leading local masks its later reads on a later line exactly
        # as it does when the definition and the call share one.
        line = 'fshadow() { local TOKEN=shadow; echo "s:$TOKEN"; }'
        assert (await ws.shell(line)).exit_code == 0
        io = await ws.shell("fshadow")
        assert (await io.stdout_str()) == "s:shadow\n"
        assert calls == []
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_stored_body_read_before_its_mask_fetches():
    calls, fetch = counting_source({"TOKEN": "t0"})
    register_secrets("fake", FakeConfig, fetch)
    ws = _ws({"TOKEN": {"from": "fake", "ref": "r"}})
    try:
        line = 'fread() { echo "r:$TOKEN"; local TOKEN=shadow; }'
        assert (await ws.shell(line)).exit_code == 0
        io = await ws.shell("fread")
        assert (await io.stdout_str()) == "r:t0\n"
        assert calls == ["r"]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_top_level_declaration_masks():
    calls, fetch = counting_source({"TOKEN": "t0"})
    register_secrets("fake", FakeConfig, fetch)
    ws = _ws({"TOKEN": {"from": "fake", "ref": "r"}})
    try:
        io = await ws.shell("export TOKEN=local; printenv TOKEN")
        assert (await io.stdout_str()) == "local\n"
        assert calls == []
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_top_level_local_is_not_a_mask():
    calls, fetch = counting_source({"TOKEN": "t0"})
    register_secrets("fake", FakeConfig, fetch)
    ws = _ws({"TOKEN": {"from": "fake", "ref": "r"}})
    try:
        io = await ws.shell('local TOKEN=x; echo "t:$TOKEN"')
        assert (await io.stdout_str()) == "t:t0\n"
        assert calls == ["r"]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_tilde_expansion_fetches_home():
    calls, fetch = counting_source({"HOME": "/hh"})
    register_secrets("fake", FakeConfig, fetch)
    ws = _ws({"HOME": {"from": "fake", "ref": "h"}})
    try:
        io = await ws.shell("echo ~/logs")
        assert (await io.stdout_str()) == "/hh/logs\n"
        assert calls == ["h"]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_bare_cd_fetches_home():
    calls, fetch = counting_source({"HOME": "/d"})
    register_secrets("fake", FakeConfig, fetch)
    ws = _ws({"HOME": {"from": "fake", "ref": "h"}})
    try:
        assert (await ws.shell("mkdir /d")).exit_code == 0
        io = await ws.shell("cd; pwd")
        assert (await io.stdout_str()) == "/d\n"
        assert calls == ["h"]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_cd_dash_fetches_oldpwd():
    calls, fetch = counting_source({"OLDPWD": "/d"})
    register_secrets("fake", FakeConfig, fetch)
    ws = _ws({"OLDPWD": {"from": "fake", "ref": "o"}})
    try:
        assert (await ws.shell("mkdir /d")).exit_code == 0
        io = await ws.shell("cd -")
        assert (await io.stdout_str()) == "/d\n"
        assert calls == ["o"]
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line, name", [("cd sub", "sub"), ("cd -- -src", "-src")]
)
async def test_relative_cd_fetches_cdpath(line, name):
    calls, fetch = counting_source({"CDPATH": "/pp"})
    register_secrets("fake", FakeConfig, fetch)
    ws = _ws({"CDPATH": {"from": "fake", "ref": "c"}})
    try:
        assert (await ws.shell(f"mkdir -p /pp/{name}")).exit_code == 0
        io = await ws.shell(line)
        assert (await io.stdout_str()) == f"/pp/{name}\n"
        assert calls == ["c"]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_read_fetches_ifs():
    calls, fetch = counting_source({"IFS": " "})
    register_secrets("fake", FakeConfig, fetch)
    ws = _ws({"IFS": {"from": "fake", "ref": "i"}})
    try:
        io = await ws.shell("echo 'a b' | read v")
        assert io.exit_code == 0
        assert calls == ["i"]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_getopts_fetches_optind():
    calls, fetch = counting_source({"OPTIND": "1"})
    register_secrets("fake", FakeConfig, fetch)
    ws = _ws({"OPTIND": {"from": "fake", "ref": "g"}})
    try:
        io = await ws.shell("getopts ab o")
        assert io.exit_code == 1
        assert calls == ["g"]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_line_mask_beats_an_implicit_read():
    calls, fetch = counting_source({"HOME": "/hh"})
    register_secrets("fake", FakeConfig, fetch)
    ws = _ws({"HOME": {"from": "fake", "ref": "h"}})
    try:
        io = await ws.shell("HOME=/d; echo ~")
        assert (await io.stdout_str()) == "/d\n"
        assert calls == []
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_arith_read_chases_an_earlier_value():
    calls, fetch = counting_source({"TOKEN": "7"})
    register_secrets("fake", FakeConfig, fetch)
    ws = _ws({"TOKEN": {"from": "fake", "ref": "r"}})
    try:
        assert (await ws.shell("name=TOKEN")).exit_code == 0
        assert calls == []
        io = await ws.shell("echo $((name))")
        assert (await io.stdout_str()) == "7\n"
        assert calls == ["r"]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_arith_read_chases_a_same_line_assignment():
    calls, fetch = counting_source({"TOKEN": "7"})
    register_secrets("fake", FakeConfig, fetch)
    ws = _ws({"TOKEN": {"from": "fake", "ref": "r"}})
    try:
        io = await ws.shell("name=TOKEN; echo $((name))")
        assert (await io.stdout_str()) == "7\n"
        assert calls == ["r"]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_arith_chase_respects_a_body_mask():
    calls, fetch = counting_source({"TOKEN": "7"})
    register_secrets("fake", FakeConfig, fetch)
    ws = _ws({"TOKEN": {"from": "fake", "ref": "r"}})
    try:
        io = await ws.shell("f() { local TOKEN=5; echo $((TOKEN)); }; f")
        assert (await io.stdout_str()) == "5\n"
        assert calls == []
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_arith_chase_follows_a_body_masks_value():
    calls, fetch = counting_source({"TOKEN": "7"})
    register_secrets("fake", FakeConfig, fetch)
    ws = _ws({"TOKEN": {"from": "fake", "ref": "r"}})
    try:
        io = await ws.shell("f() { local n=TOKEN; echo $((n)); }; f")
        assert (await io.stdout_str()) == "7\n"
        assert calls == ["r"]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_test_command_numeric_comparison_chases():
    calls, fetch = counting_source({"TOKEN": "7"})
    register_secrets("fake", FakeConfig, fetch)
    ws = _ws({"TOKEN": {"from": "fake", "ref": "r"}})
    try:
        assert (await ws.shell("name=TOKEN")).exit_code == 0
        io = await ws.shell("[[ name -gt 5 ]]; echo $?")
        assert (await io.stdout_str()) == "0\n"
        assert calls == ["r"]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_let_operand_chases():
    calls, fetch = counting_source({"TOKEN": "7"})
    register_secrets("fake", FakeConfig, fetch)
    ws = _ws({"TOKEN": {"from": "fake", "ref": "r"}})
    try:
        assert (await ws.shell("name=TOKEN")).exit_code == 0
        io = await ws.shell("let y=name+1; echo $y")
        assert (await io.stdout_str()) == "8\n"
        assert calls == ["r"]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_arith_chase_follows_a_dynamic_assignment():
    calls, fetch = counting_source({"TOKEN": "7"})
    register_secrets("fake", FakeConfig, fetch)
    ws = _ws({"TOKEN": {"from": "fake", "ref": "r"}})
    try:
        assert (await ws.shell("other=TOKEN")).exit_code == 0
        io = await ws.shell("n=$other; echo $((n))")
        assert (await io.stdout_str()) == "7\n"
        assert calls == ["r"]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_arith_chase_replans_after_a_fetch():
    calls, fetch = counting_source({"A": "B", "B": "7"})
    register_secrets("fake", FakeConfig, fetch)
    ws = _ws(
        {
            "A": {"from": "fake", "ref": "ra", "key": "A"},
            "B": {"from": "fake", "ref": "rb", "key": "B"},
        }
    )
    try:
        # A's fetched value names B, unknowable before the fetch: the
        # second planning pass is what reaches B.
        io = await ws.shell("echo $((A + 1))")
        assert (await io.stdout_str()) == "8\n"
        assert calls == ["ra", "rb"]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_numeric_arithmetic_never_fetches():
    calls, fetch = counting_source({"TOKEN": "7"})
    register_secrets("fake", FakeConfig, fetch)
    ws = _ws({"TOKEN": {"from": "fake", "ref": "r"}})
    try:
        io = await ws.shell("echo $((2 + 2))")
        assert (await io.stdout_str()) == "4\n"
        assert calls == []
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_dynamic_head_fetches_everything_pending():
    calls, fetch = counting_source({"TOKEN": "t0"})
    register_secrets("fake", FakeConfig, fetch)
    ws = _ws({"TOKEN": {"from": "fake", "ref": "r"}})
    try:
        assert (await ws.shell("h=echo")).exit_code == 0
        assert calls == []
        io = await ws.shell("$h hi")
        assert (await io.stdout_str()) == "hi\n"
        assert calls == ["r"]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_copy_carries_the_env_template_to_new_sessions():
    calls, fetch = counting_source({"TOKEN": "t0"})
    register_secrets("fake", FakeConfig, fetch)
    ws = _ws({"TOKEN": {"from": "fake", "ref": "r"}, "MODE": "prod"})
    try:
        twin = await ws.copy()
        try:
            twin.create_session("later")
            io = await twin.shell("echo $MODE:$TOKEN", session_id="later")
            assert (await io.stdout_str()) == "prod:t0\n"
            assert calls == ["r"]
        finally:
            await twin.close()
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_indirect_expansion_fetches_the_target():
    calls, fetch = counting_source({"TOKEN": "t0"})
    register_secrets("fake", FakeConfig, fetch)
    ws = _ws({"TOKEN": {"from": "fake", "ref": "r"}})
    try:
        assert (await ws.shell("name=TOKEN")).exit_code == 0
        assert calls == []
        io = await ws.shell("echo ${!name}")
        assert (await io.stdout_str()) == "t0\n"
        assert calls == ["r"]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_prior_line_nameref_fetches_its_target():
    calls, fetch = counting_source({"TOKEN": "t0"})
    register_secrets("fake", FakeConfig, fetch)
    ws = _ws({"TOKEN": {"from": "fake", "ref": "r"}})
    try:
        session = ws.get_session(ws.default_session_id)
        # Written straight into the session so the declaring line's own
        # opaque-read fetch cannot mask the deref path.
        session.vars["r2"] = ShellVar("TOKEN", frozenset({VarAttr.NAMEREF}))
        io = await ws.shell("echo $r2")
        assert (await io.stdout_str()) == "t0\n"
        assert calls == ["r"]
    finally:
        await ws.close()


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


class DenyNamed(Policy):
    def __init__(self, name: str) -> None:
        self.name = name

    async def pre_command(self, ctx: CommandContext) -> Action | None:
        if ctx.command == self.name:
            return Deny(f"{self.name} is off")
        return None


class DenyLine(Policy):
    def __init__(self, name: str) -> None:
        self.name = name

    async def pre_execute(self, ctx: RouteContext) -> Action | None:
        if any(c.command == self.name for c in ctx.commands):
            return Deny(f"{self.name} is off")
        return None


@pytest.mark.asyncio
async def test_a_coded_line_deny_never_fetches():
    # A policy written in code answers pre_command once, as the command
    # runs, which is after the line's fetch; the line it refuses whole
    # is pre_execute's, which answers before anything is fetched.
    calls, fetch = counting_source({"TOKEN": "t0"})
    register_secrets("fake", FakeConfig, fetch)
    ws = Workspace(
        {"/": RAMVFS()},
        mode=MountMode.WRITE,
        env={"TOKEN": {"from": "fake", "ref": "r"}},
        policies=[DenyLine("printenv")],
    )
    try:
        io = await ws.shell("printenv TOKEN")
        assert io.exit_code == 126
        assert io.decision is not None
        assert "printenv is off" in io.decision.reason
        assert calls == []
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_coded_command_deny_answers_after_the_fetch():
    calls, fetch = counting_source({"TOKEN": "t0"})
    register_secrets("fake", FakeConfig, fetch)
    ws = Workspace(
        {"/": RAMVFS()},
        mode=MountMode.WRITE,
        env={"TOKEN": {"from": "fake", "ref": "r"}},
        policies=[DenyNamed("printenv")],
    )
    try:
        io = await ws.shell("printenv TOKEN")
        assert io.exit_code == 126
        assert io.decision is not None
        assert "printenv is off" in io.decision.reason
        assert calls == ["r"]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_denied_literal_line_never_fetches():
    calls, fetch = counting_source({"TOKEN": "t0"})
    register_secrets("fake", FakeConfig, fetch)
    ws = _policed_ws("printenv", {"TOKEN": {"from": "fake", "ref": "r"}})
    try:
        io = await ws.shell("printenv TOKEN")
        assert io.exit_code == 126
        assert io.decision is not None
        assert "printenv is off" in io.decision.reason
        assert calls == []
        io = await ws.shell("echo $TOKEN")
        assert (await io.stdout_str()) == "t0\n"
        assert calls == ["r"]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_dynamic_word_deny_fetches_before_the_value_gate():
    # The pre-pass reads a line's text; a command carrying a word only
    # expansion can produce is judged at the per-command gate, which
    # reads values. Expansion is what consumes the fetched value, so
    # for such a line the fetch precedes the verdict, the same way the
    # line's earlier commands would already have run.
    calls, fetch = counting_source({"TOKEN": "t0"})
    register_secrets("fake", FakeConfig, fetch)
    ws = _policed_ws("echo", {"TOKEN": {"from": "fake", "ref": "r"}})
    try:
        io = await ws.shell("echo $TOKEN")
        assert io.exit_code == 126
        assert io.decision is not None and "echo is off" in io.decision.reason
        assert calls == ["r"]
    finally:
        await ws.close()


def _asking_ws(name: str, env, on_ask=None) -> Workspace:
    return Workspace(
        {"/": RAMVFS()},
        mode=MountMode.WRITE,
        env=env,
        profiles={"p": _ruled("ask", name, f"{name} needs sign-off")},
        profile="p",
        on_ask=on_ask,
    )


@pytest.mark.asyncio
async def test_asked_literal_line_fetches_only_after_approval():
    # The fetch is itself an effect, so an ask is answered before it:
    # one question, then one fetch, and the gate spends the grant
    # rather than asking again.
    calls, fetch = counting_source({"TOKEN": "t0"})
    register_secrets("fake", FakeConfig, fetch)

    async def approve(record: Decision) -> Decision:
        calls.append("ask")
        return dataclasses.replace(record, outcome=Outcome.ALLOW)

    ws = _asking_ws(
        "printenv", {"TOKEN": {"from": "fake", "ref": "r"}}, approve
    )
    try:
        io = await ws.shell("printenv TOKEN")
        assert (await io.stdout_str()) == "t0\n"
        assert calls == ["ask", "r"]
        assert ws.decisions.pending() == ()
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_asked_literal_line_denied_never_fetches():
    # A host's no arrives before the source is contacted, and the
    # refusal still comes from the gate, in the deny voice.
    calls, fetch = counting_source({"TOKEN": "t0"})
    register_secrets("fake", FakeConfig, fetch)

    async def refuse(record: Decision) -> Decision:
        calls.append("ask")
        return dataclasses.replace(record, outcome=Outcome.DENY)

    ws = _asking_ws(
        "printenv", {"TOKEN": {"from": "fake", "ref": "r"}}, refuse
    )
    try:
        io = await ws.shell("printenv TOKEN")
        assert io.exit_code == 126
        assert io.decision is not None
        assert "printenv needs sign-off" in io.decision.reason
        assert calls == ["ask"]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_asked_literal_line_left_pending_never_fetches():
    # With no host inline, the question is recorded once and the fetch
    # is skipped; the answered replay fetches and runs.
    calls, fetch = counting_source({"TOKEN": "t0"})
    register_secrets("fake", FakeConfig, fetch)
    ws = _asking_ws("printenv", {"TOKEN": {"from": "fake", "ref": "r"}})
    try:
        io = await ws.shell("printenv TOKEN")
        assert io.exit_code == 126
        assert io.stderr == b"printenv: Permission denied\n"
        assert io.decision is not None and io.decision.kind == "pending"
        assert calls == []
        (pending,) = ws.decisions.pending()
        await ws.decisions.answer(pending.id, Outcome.ALLOW, Scope.ONCE)
        again = await ws.shell("printenv TOKEN")
        assert (await again.stdout_str()) == "t0\n"
        assert calls == ["r"]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_denied_function_body_never_fetches():
    # The refusal walk covers the same nodes the read walk covers, so a
    # stored body whose one command is denied contributes no read; the
    # invocation still runs and is refused in place, and the pointer
    # stays live for an allowed line.
    calls, fetch = counting_source({"TOKEN": "t0"})
    register_secrets("fake", FakeConfig, fetch)
    ws = _policed_ws("printenv", {"TOKEN": {"from": "fake", "ref": "r"}})
    try:
        assert (await ws.shell("f() { printenv TOKEN; }")).exit_code == 0
        io = await ws.shell("f")
        assert io.exit_code == 126
        assert io.decision is not None
        assert "printenv is off" in io.decision.reason
        assert calls == []
        io = await ws.shell("echo $TOKEN")
        assert (await io.stdout_str()) == "t0\n"
        assert calls == ["r"]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_denied_transitive_body_never_fetches():
    calls, fetch = counting_source({"TOKEN": "t0"})
    register_secrets("fake", FakeConfig, fetch)
    ws = _policed_ws("printenv", {"TOKEN": {"from": "fake", "ref": "r"}})
    try:
        await ws.shell("inner() { printenv TOKEN; }")
        await ws.shell("outer() { inner; }")
        io = await ws.shell("outer")
        assert io.exit_code == 126
        assert calls == []
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_denied_body_statement_keeps_a_sibling_reader_fetching():
    # A stored body joins the walk one statement per node, so a refusal
    # drops exactly the denied statement's reads and the sibling still
    # sees the value. Seeded directly: the prejudge pass refuses
    # defining such a body under the same policy, while a stored
    # function can predate it (per-session profiles).
    calls, fetch = counting_source({"TOKEN": "t0", "OTHER": "o0"})
    register_secrets("fake", FakeConfig, fetch)
    ws = _policed_ws(
        "printenv",
        {
            "TOKEN": {"from": "fake", "ref": "r"},
            "OTHER": {"from": "fake", "ref": "other"},
        },
    )
    try:
        session = ws.get_session(ws.default_session_id)
        session.functions["f"] = 'f() { printenv OTHER; echo "e:$TOKEN"; }'
        io = await ws.shell("f")
        assert (await io.stdout_str()) == "e:t0\n"
        assert io.decision is not None
        assert "printenv is off" in io.decision.reason
        assert calls == ["r"]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_denied_invocation_skips_the_body_reads():
    # The line's own refusal drops the whole walked set: a body never
    # runs when its invocation is refused, so nothing fetches.
    calls, fetch = counting_source({"TOKEN": "t0"})
    register_secrets("fake", FakeConfig, fetch)
    ws = _policed_ws("f", {"TOKEN": {"from": "fake", "ref": "r"}})
    try:
        await ws.shell("f() { printenv TOKEN; }")
        io = await ws.shell("f")
        assert io.exit_code == 126
        assert calls == []
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_defining_a_denied_body_is_not_judged():
    # A definition stores text: the command inside it neither reads nor
    # answers for the line, so the eager name still fills and no gate
    # question fires for a command that only got stored.
    calls, fetch = counting_source({"TOKEN": "t0", "E": "ev"})
    register_secrets("fake", FakeConfig, fetch)
    ws = _policed_ws(
        "printenv",
        {
            "TOKEN": {"from": "fake", "ref": "r"},
            "EAGER": {
                "from": "fake",
                "ref": "re",
                "key": "E",
                "fetch": "eager",
            },
        },
    )
    try:
        io = await ws.shell("g() { printenv TOKEN; }")
        assert io.exit_code == 0
        assert calls == ["re"]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_asked_function_body_fetches_only_after_approval():
    calls, fetch = counting_source({"TOKEN": "t0"})
    register_secrets("fake", FakeConfig, fetch)

    async def approve(record: Decision) -> Decision:
        calls.append("ask")
        return dataclasses.replace(record, outcome=Outcome.ALLOW)

    ws = _asking_ws(
        "printenv", {"TOKEN": {"from": "fake", "ref": "r"}}, approve
    )
    try:
        await ws.shell("f() { printenv TOKEN; }")
        io = await ws.shell("f")
        assert (await io.stdout_str()) == "t0\n"
        assert calls == ["ask", "r"]
        assert ws.decisions.pending() == ()
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_body_asks_once_for_each_command_past_a_definition():
    # The statements of a body share the frame they are read in, and the
    # definition ahead of them, a place of its own, has no part in it.
    calls, fetch = counting_source({"TOKEN": "t0"})
    register_secrets("fake", FakeConfig, fetch)

    async def approve(record: Decision) -> Decision:
        calls.append("ask")
        return dataclasses.replace(record, outcome=Outcome.ALLOW)

    ws = _asking_ws(
        "printenv", {"TOKEN": {"from": "fake", "ref": "r"}}, approve
    )
    try:
        await ws.shell(
            "f() { g() { printenv TOKEN; } > /o; "
            "printenv TOKEN; printenv TOKEN; }"
        )
        calls.clear()
        io = await ws.shell("f")
        assert (await io.stdout_str()) == "t0\nt0\n"
        assert calls == ["ask", "ask", "r"]
        assert ws.decisions.pending() == ()
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_two_definitions_of_one_text_each_ask_before_the_fetch():
    # Each definition is a place of its own, read by the fill's pass
    # under the place its call runs it, so each asks once and the gate
    # spends the nod the pass claimed rather than asking again.
    calls, fetch = counting_source({"TOKEN": "t0"})
    register_secrets("fake", FakeConfig, fetch)

    async def approve(record: Decision) -> Decision:
        calls.append("ask")
        return dataclasses.replace(record, outcome=Outcome.ALLOW)

    ws = _asking_ws(
        "printenv", {"TOKEN": {"from": "fake", "ref": "r"}}, approve
    )
    try:
        line = "f() { printenv TOKEN; }; f; f() { printenv TOKEN; }; f"
        io = await ws.shell(line)
        assert (await io.stdout_str()) == "t0\nt0\n"
        assert calls == ["ask", "ask", "r"]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_asked_function_body_denied_never_fetches():
    calls, fetch = counting_source({"TOKEN": "t0"})
    register_secrets("fake", FakeConfig, fetch)

    async def refuse(record: Decision) -> Decision:
        calls.append("ask")
        return dataclasses.replace(record, outcome=Outcome.DENY)

    ws = _asking_ws(
        "printenv", {"TOKEN": {"from": "fake", "ref": "r"}}, refuse
    )
    try:
        await ws.shell("f() { printenv TOKEN; }")
        io = await ws.shell("f")
        assert io.exit_code == 126
        assert io.decision is not None
        assert "printenv needs sign-off" in io.decision.reason
        assert calls == ["ask"]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_env_ignore_environment_never_fetches():
    # `env -i` provably starts empty, so it selects nothing, and the
    # replaced scope drops a pending managed entry too: the inner line
    # must not fetch a name the flag just cleared. The flagless
    # invocation keeps the whole-environment read.
    calls, fetch = counting_source({"TOKEN": "t0"})
    register_secrets("fake", FakeConfig, fetch)
    ws = _ws({"TOKEN": {"from": "fake", "ref": "r"}})
    try:
        io = await ws.shell("env -i")
        assert io.exit_code == 0
        assert (await io.stdout_str()) == ""
        inner = await ws.shell("env -i printenv TOKEN")
        assert inner.exit_code == 1
        assert (await inner.stdout_str()) == ""
        assert calls == []
        whole = await ws.shell("env printenv TOKEN")
        assert (await whole.stdout_str()) == "t0\n"
        assert calls == ["r"]
    finally:
        await ws.close()


async def _cli_noop(config, paths, *texts, **flags):
    return None, IOResult()


_PROBE_FLAGS: list[dict[str, FlagValue]] = []


async def _cli_probe(config, paths, texts, ctx):
    _PROBE_FLAGS.append(dict(ctx.flags))
    return None, IOResult()


def _shared_cli_spec() -> CLI:
    return CLI(
        spec=CommandSpec(
            name="mycli",
            subcommands=(
                CommandSpec(
                    name="alpha",
                    arguments=(Argument("--a", env="CLI_SHARED"),),
                ),
            ),
            arguments=(Argument("--token", env="CLI_SHARED"),),
        ),
        handlers={"alpha": CLIHandler(fn=_cli_probe)},
    )


def _cli_spec() -> CLI:
    return CLI(
        spec=CommandSpec(
            name="mycli",
            subcommands=(
                CommandSpec(
                    name="alpha",
                    arguments=(Argument("--a", env="CLI_ALPHA"),),
                ),
                CommandSpec(
                    name="beta",
                    arguments=(Argument("--b", env="CLI_BETA"),),
                ),
            ),
            arguments=(Argument("--token", env="CLI_ROOT"),),
        ),
        handlers={
            "alpha": CLIHandler(fn=_cli_noop),
            "beta": CLIHandler(fn=_cli_noop),
        },
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("mounted", [False, True])
async def test_cli_fetches_only_the_invoked_verb_path(mounted: bool):
    calls, fetch = counting_source(
        {"CLI_ROOT": "r0", "CLI_ALPHA": "a0", "CLI_BETA": "b0"}
    )
    register_secrets("fake", FakeConfig, fetch)
    ws = _ws(
        {
            "CLI_ROOT": {"from": "fake", "ref": "root"},
            "CLI_ALPHA": {"from": "fake", "ref": "alpha"},
            "CLI_BETA": {"from": "fake", "ref": "beta"},
        }
    )
    try:
        if mounted:
            ws.mount("/").register_commands([_cli_spec()])
        else:
            ws.register_cli("mycli", _cli_spec())
        await ws.shell("mycli alpha")
        assert sorted(calls) == ["alpha", "root"]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_cd_on_the_line_fetches_for_the_tree_it_reaches():
    # /a/ and /b/ both serve mycli; only /b/'s reads managed names. /a/'s
    # fetches nothing, and a line that reaches /b/'s after starting on /a/
    # fetches what /b/'s reads.
    calls, fetch = counting_source({"CLI_ROOT": "r0", "CLI_ALPHA": "a0"})
    register_secrets("fake", FakeConfig, fetch)
    env = {
        "CLI_ROOT": {"from": "fake", "ref": "root"},
        "CLI_ALPHA": {"from": "fake", "ref": "alpha"},
    }
    plain = CLI(
        spec=CommandSpec(
            name="mycli", subcommands=(CommandSpec(name="alpha"),)
        ),
        handlers={"alpha": CLIHandler(fn=_cli_noop)},
    )
    ws = Workspace(
        {"/a/": RAMVFS(), "/b/": RAMVFS()}, mode=MountMode.WRITE, env=env
    )
    try:
        ws.mount("/a/").register_commands([plain])
        ws.mount("/b/").register_commands([_cli_spec()])
        await ws.shell("cd /a")
        await ws.shell("mycli alpha")
        assert calls == []
        await ws.shell("cd /b && mycli alpha")
        assert sorted(calls) == ["alpha", "root"]
    finally:
        await ws.close()


class _Sees(Policy):
    def __init__(self) -> None:
        self.seen: list[tuple[bool, list[str]]] = []

    async def pre_command(self, ctx: CommandContext) -> Action | None:
        self.seen.append((ctx.write, [p.virtual for p in ctx.paths]))
        return None


@pytest.mark.asyncio
async def test_only_the_selected_fallback_tree_fetches_its_managed_env():
    calls, fetch = counting_source({"TOKEN": "t0"})
    register_secrets("fake-tree-fallback", FakeConfig, fetch)
    policy = _Sees()
    tokens = []

    async def send(client, paths, texts, ctx):
        tokens.append(ctx.flags["token"])
        return None, IOResult()

    ws = Workspace(
        {"/reader": RAMVFS(), "/write": RAMVFS()},
        mode=MountMode.WRITE,
        env={
            "TOKEN": {"from": "fake-tree-fallback", "ref": "selected"},
            "UNAVAILABLE": {
                "from": "fake-tree-fallback",
                "ref": "must-not-fetch",
            },
        },
        policies=[policy],
    )
    try:
        for prefix, variable, write in (
            ("/reader", "UNAVAILABLE", False),
            ("/write", "TOKEN", True),
        ):
            ws.mount(prefix).register_commands(
                [
                    CLI(
                        spec=CommandSpec(
                            name="remote",
                            arguments=(
                                Argument(
                                    "--token", env=variable, required=True
                                ),
                            ),
                            subcommands=(CommandSpec(name="send"),),
                        ),
                        handlers={"send": CLIHandler(send, write=write)},
                    )
                ]
            )
        result = await ws.shell("remote send")
        assert (result.exit_code, result.stderr or b"") == (0, b"")
        assert calls == ["selected"]
        assert tokens == ["t0"]
        assert policy.seen == [(True, [])]
    finally:
        await ws.close()


# --token is required and comes from the managed TOKEN, so the gate's walk
# reaches a leaf (its write, its files) only once TOKEN is fetched; a TOKEN
# the line assigns is the invocation's and fetches nothing.
TOK = CLI(
    spec=CommandSpec(
        name="tok",
        arguments=(Argument("--token", env="TOKEN", required=True),),
        subcommands=(
            CommandSpec(name="create"),
            CommandSpec(
                name="show",
                arguments=(Argument("paths", type="path", nargs="*"),),
            ),
        ),
    ),
    handlers={
        "create": CLIHandler(fn=_cli_noop, write=True),
        "show": CLIHandler(fn=_cli_noop),
    },
)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line,seen,fetched",
    [
        ("tok create", (True, []), ["r"]),
        ("tok show /x", (False, ["/x"]), ["r"]),
        ("TOKEN=local tok create", (True, []), []),
    ],
)
async def test_a_mounts_tree_is_admitted_under_its_managed_values(
    line: str, seen: tuple[bool, list[str]], fetched: list[str]
):
    calls, fetch = counting_source({"TOKEN": "t0"})
    register_secrets("fake", FakeConfig, fetch)
    policy = _Sees()
    ws = _ws({"TOKEN": {"from": "fake", "ref": "r"}}, policies=[policy])
    try:
        ws.mount("/").register_commands([TOK])
        await ws.shell(line)
        assert (policy.seen, calls) == ([seen], fetched)
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_cli_the_allow_list_refuses_never_fetches():
    # The allow list refuses a command on its own words, whatever runs
    # before it, so nothing is fetched for it: here a CLI that reaches a
    # service, under hides, with no pattern naming it.
    calls, fetch = counting_source({"CLI_ROOT": "r0", "CLI_ALPHA": "a0"})
    register_secrets("fake", FakeConfig, fetch)
    ws = _ws(
        {
            "CLI_ROOT": {"from": "fake", "ref": "root"},
            "CLI_ALPHA": {"from": "fake", "ref": "alpha"},
        },
        profiles={
            "p": {
                "paths": {"hide": ["/secret"]},
                "commands": {"*": "allow"},
            }
        },
        profile="p",
    )
    try:
        service = dataclasses.replace(_cli_spec(), config_model=FakeConfig)
        ws.register_cli("mycli", service, config={})
        io = await ws.shell("mycli alpha")
        assert io.exit_code == 126
        assert calls == []
    finally:
        await ws.close()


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
async def test_a_glob_a_tree_may_admit_keeps_its_fetch():
    # A tree reads a glob unexpanded, and the run may expand it to the
    # operand a tree names, so the command keeps its fetch.
    calls, fetch = counting_source({"CLI_ROOT": "r0"})
    register_secrets("fake", FakeConfig, fetch)
    ws = _ws(
        {"CLI_ROOT": {"from": "fake", "ref": "root"}},
        profiles={
            "p": {
                "commands": {
                    "*": "deny",
                    "probe": {"operands": {"/open.txt": "allow"}},
                }
            }
        },
        profile="p",
    )
    try:
        await ws.vfs.write("/open.txt", b"")
        ws.register_cli("probe", _probe_cli())
        io = await ws.shell("probe /o*.txt")
        assert (io.exit_code, await io.stdout_str()) == (0, "r0\n")
        assert calls == ["root"]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_program_line_fetches_for_the_cli_not_a_function_of_its_name():
    calls, fetch = counting_source({"CLI_ROOT": "r0"})
    register_secrets("fake", FakeConfig, fetch)
    ws = _ws({"CLI_ROOT": {"from": "fake", "ref": "root"}})
    try:
        ws.register_cli("probe", _probe_cli())
        await ws.shell("probe() { echo function; }")
        assert (await (await ws.shell("probe")).stdout_str()) == "function\n"
        assert calls == []
        io = await ws.shell("nice probe")
        assert (await io.stdout_str()) == "r0\n"
        assert calls == ["root"]
    finally:
        await ws.close()


class NiceBox(Runtime, LineExecutorMixin):
    name = "nicebox"
    captures = ("nice",)

    async def run_line(
        self, engine, paths, texts, ctx, output, errors
    ) -> RunResult:
        await output(f"{(ctx.env or {}).get('TOKEN')}\n".encode())
        return RunResult(exit_code=0)


@pytest.mark.asyncio
async def test_a_runtime_line_keeps_its_fetch_past_an_inner_refusal():
    # The pass leaves `env` to the gate where `nice` runs it, which refuses
    # it there, so the line's own command keeps its fetch.
    calls, fetch = counting_source({"TOKEN": "t0"})
    register_secrets("fake", FakeConfig, fetch)
    ws = _ws(
        {"TOKEN": {"from": "fake", "ref": "r"}},
        mode=MountMode.EXEC,
        machines=[NiceBox()],
        profiles={"p": {"commands": {"*": "deny", "nice": "allow"}}},
        profile="p",
    )
    try:
        io = await ws.shell("nice env")
        assert (io.exit_code, io.stderr) == (126, b"env: Permission denied\n")
        assert calls == ["r"]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_supplied_cli_option_skips_its_env():
    calls, fetch = counting_source({"CLI_ROOT": "r0", "CLI_ALPHA": "a0"})
    register_secrets("fake", FakeConfig, fetch)
    ws = _ws(
        {
            "CLI_ROOT": {"from": "fake", "ref": "root"},
            "CLI_ALPHA": {"from": "fake", "ref": "alpha"},
        }
    )
    try:
        ws.register_cli("mycli", _cli_spec())
        # Typed outranks environment: the parser never reads CLI_ROOT
        # when --token is on the line, so nothing may fetch it.
        await ws.shell("mycli --token explicit alpha")
        assert calls == ["alpha"]
        await ws.shell("mycli --token explicit alpha --a explicit2")
        assert calls == ["alpha"]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_abbreviated_option_still_fetches():
    calls, fetch = counting_source({"CLI_ROOT": "r0", "CLI_ALPHA": "a0"})
    register_secrets("fake", FakeConfig, fetch)
    ws = _ws(
        {
            "CLI_ROOT": {"from": "fake", "ref": "root"},
            "CLI_ALPHA": {"from": "fake", "ref": "alpha"},
        }
    )
    try:
        ws.register_cli("mycli", _cli_spec())
        # An abbreviation is never claimed as supplied: the scan stops
        # and the fetch keeps today's shape, over-fetching only.
        await ws.shell("mycli --tok explicit alpha")
        assert sorted(calls) == ["alpha", "root"]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_group_env_option_reaches_the_leaf():
    calls, fetch = counting_source({"CLI_ROOT": "r0"})
    register_secrets("fake", FakeConfig, fetch)
    ws = _ws({"CLI_ROOT": {"from": "fake", "ref": "root"}})
    try:
        _PROBE_FLAGS.clear()
        ws.register_cli(
            "mycli",
            CLI(
                spec=CommandSpec(
                    name="mycli",
                    subcommands=(CommandSpec(name="alpha"),),
                    arguments=(Argument("--token", env="CLI_ROOT"),),
                ),
                handlers={"alpha": CLIHandler(fn=_cli_probe)},
            ),
        )
        io = await ws.shell("mycli alpha")
        assert io.exit_code == 0
        assert calls == ["root"]
        # The walk fills the group level from the same environment the
        # leaf parse reads, so the fetched value reaches the handler.
        assert _PROBE_FLAGS == [{"token": "r0"}]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_shared_env_with_an_unsupplied_reader_still_fetches():
    calls, fetch = counting_source({"CLI_SHARED": "s0"})
    register_secrets("fake", FakeConfig, fetch)
    ws = _ws({"CLI_SHARED": {"from": "fake", "ref": "shared"}})
    try:
        _PROBE_FLAGS.clear()
        ws.register_cli("mycli", _shared_cli_spec())
        # --token is typed, but --a still falls back to the variable
        # the two declare, so it must fetch.
        io = await ws.shell("mycli --token typed alpha")
        assert io.exit_code == 0
        assert calls == ["shared"]
        assert _PROBE_FLAGS == [{"token": "typed", "a": "s0"}]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_shared_env_with_every_reader_supplied_skips_the_fetch():
    calls, fetch = counting_source({"CLI_SHARED": "s0"})
    register_secrets("fake", FakeConfig, fetch)
    ws = _ws({"CLI_SHARED": {"from": "fake", "ref": "shared"}})
    try:
        _PROBE_FLAGS.clear()
        ws.register_cli("mycli", _shared_cli_spec())
        io = await ws.shell("mycli --token typed alpha --a typed2")
        assert io.exit_code == 0
        assert calls == []
        assert _PROBE_FLAGS == [{"token": "typed", "a": "typed2"}]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_append_assignment_fetches_before_extending():
    calls, fetch = counting_source({"TOKEN": "t0"})
    register_secrets("fake", FakeConfig, fetch)
    ws = _ws({"TOKEN": {"from": "fake", "ref": "r"}})
    try:
        # The append alone on its line is a read: it starts from the
        # value it extends, then the write detaches the name.
        assert (await ws.shell("TOKEN+=x")).exit_code == 0
        assert calls == ["r"]
        io = await ws.shell("echo $TOKEN")
        assert (await io.stdout_str()) == "t0x\n"
        assert calls == ["r"]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_getopts_consults_a_managed_opterr():
    calls, fetch = counting_source({"OPTERR": "0"})
    register_secrets("fake", FakeConfig, fetch)
    ws = _ws({"OPTERR": {"from": "fake", "ref": "oe"}})
    try:
        io = await ws.shell("getopts a opt -z")
        assert calls == ["oe"]
        assert (await io.stderr_str()) == ""
        assert io.exit_code == 0
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_alias_invoked_cli_fetches_its_env():
    # The alias value is a textual prefix, so the verb is unknowable
    # until dispatch appends the rest; the walk falls back to the whole
    # spec tree rather than reading "no verb selected".
    calls, fetch = counting_source({"CLI_ROOT": "r0", "CLI_ALPHA": "a0"})
    register_secrets("fake", FakeConfig, fetch)
    ws = _ws(
        {
            "CLI_ROOT": {"from": "fake", "ref": "root"},
            "CLI_ALPHA": {"from": "fake", "ref": "alpha"},
        }
    )
    try:
        ws.register_cli("mycli", _cli_spec())
        await ws.shell("shopt -s expand_aliases")
        await ws.shell("alias n='mycli'")
        assert calls == []
        await ws.shell("n alpha")
        assert "alpha" in calls and "root" in calls
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_shadowed_cli_head_does_not_fetch():
    calls, fetch = counting_source({"CLI_ROOT": "r0"})
    register_secrets("fake", FakeConfig, fetch)
    ws = _ws({"CLI_ROOT": {"from": "fake", "ref": "root"}})
    try:
        ws.register_cli("mycli", _cli_spec())
        await ws.shell("mycli() { echo shadowed; }")
        io = await ws.shell("mycli")
        assert (await io.stdout_str()) == "shadowed\n"
        assert calls == []
        await ws.shell("unset -f mycli")
        await ws.shell("mycli")
        assert calls == ["root"]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_masked_assignment_never_fetches():
    # The line replaces the name before anything can read it, so no
    # source is contacted, and the replacement persists.
    calls, fetch = counting_source({"TOKEN": "t0"})
    register_secrets("fake", FakeConfig, fetch)
    ws = _ws({"TOKEN": {"from": "fake", "ref": "r"}})
    try:
        io = await ws.shell("TOKEN=local; printenv TOKEN")
        assert (await io.stdout_str()) == "local\n"
        assert calls == []
        later = await ws.shell("printenv TOKEN")
        assert (await later.stdout_str()) == "local\n"
        assert calls == []
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_masked_unset_never_fetches():
    calls, fetch = counting_source({"TOKEN": "t0"})
    register_secrets("fake", FakeConfig, fetch)
    ws = _ws({"TOKEN": {"from": "fake", "ref": "r"}})
    try:
        io = await ws.shell("unset TOKEN; printenv TOKEN")
        assert io.exit_code == 1
        assert (await io.stdout_str()) == ""
        assert calls == []
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_env_removal_and_override_never_fetch():
    # `env -u TOKEN` and `env TOKEN=local` both hand the child an
    # environment that cannot observe the standing value, so neither
    # invocation selects the name; the pointer stays pending for a
    # later line that really reads it.
    calls, fetch = counting_source({"TOKEN": "t0"})
    register_secrets("fake", FakeConfig, fetch)
    ws = _ws({"TOKEN": {"from": "fake", "ref": "r"}})
    try:
        removed = await ws.shell("env -u TOKEN printenv TOKEN")
        assert removed.exit_code == 1
        assert (await removed.stdout_str()) == ""
        overridden = await ws.shell("env TOKEN=local printenv TOKEN")
        assert (await overridden.stdout_str()) == "local\n"
        assert calls == []
        real = await ws.shell("printenv TOKEN")
        assert (await real.stdout_str()) == "t0\n"
        assert calls == ["r"]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_prefix_override_never_fetches_and_keeps_the_pointer():
    # `TOKEN=local printenv TOKEN` overrides for that invocation only:
    # no fetch, "local" printed, and the pointer still fetches on the
    # next real read.
    calls, fetch = counting_source({"TOKEN": "t0"})
    register_secrets("fake", FakeConfig, fetch)
    ws = _ws({"TOKEN": {"from": "fake", "ref": "r"}})
    try:
        io = await ws.shell("TOKEN=local printenv TOKEN")
        assert (await io.stdout_str()) == "local\n"
        assert calls == []
        real = await ws.shell("echo $TOKEN")
        assert (await real.stdout_str()) == "t0\n"
        assert calls == ["r"]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_conditional_and_background_masks_do_not_hold():
    # `A=1 && read` runs the read conditionally and `TOKEN=local &`
    # detaches to a subshell where nothing persists: neither position
    # proves a replacement, so the fetch stands.
    calls, fetch = counting_source({"TOKEN": "t0", "A": "a0"})
    register_secrets("fake", FakeConfig, fetch)
    ws = _ws({"TOKEN": {"from": "fake", "ref": "r"}})
    try:
        io = await ws.shell("A=1 && printenv TOKEN")
        assert (await io.stdout_str()) == "t0\n"
        assert calls == ["r"]
    finally:
        await ws.close()
    calls2, fetch2 = counting_source({"TOKEN": "t0"})
    register_secrets("fake2", FakeConfig, fetch2)
    ws2 = _ws({"TOKEN": {"from": "fake2", "ref": "r"}})
    try:
        await ws2.shell("TOKEN=local & printenv TOKEN")
        assert calls2 == ["r"]
    finally:
        await ws2.close()


@pytest.mark.asyncio
async def test_self_read_in_the_prefix_keeps_the_fetch():
    # `TOKEN=$TOKEN` reads before it writes, so the mask may not spend
    # the name.
    calls, fetch = counting_source({"TOKEN": "t0"})
    register_secrets("fake", FakeConfig, fetch)
    ws = _ws({"TOKEN": {"from": "fake", "ref": "r"}})
    try:
        io = await ws.shell("TOKEN=$TOKEN; printenv TOKEN")
        assert (await io.stdout_str()) == "t0\n"
        assert calls == ["r"]
    finally:
        await ws.close()


class AccountConfig(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    account: str = "default"
    token: SecretStr | None = None


def account_source() -> FetchFn:
    async def fetch(config: AccountConfig, ref: str) -> ResolvedSecret:
        seen = config.token.get_secret_value() if config.token else "none"
        return ResolvedSecret(
            fields={"credential": f"{config.account}:{ref}:{seen}"}
        )

    return fetch


@pytest.mark.asyncio
async def test_a_declared_instance_carries_its_config_to_the_fetch():
    register_secrets("acct", AccountConfig, account_source())
    ws = _ws(
        {"TOKEN": {"from": "prod", "ref": "r", "key": "credential"}},
        secrets={"prod": {"source": "acct", "config": {"account": "a1"}}},
    )
    try:
        out = await ws.shell('echo "$TOKEN"')
        assert out.stdout == b"a1:r:none\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_two_instances_of_one_source_stay_apart():
    register_secrets("acct", AccountConfig, account_source())
    ws = _ws(
        {
            "A": {"from": "prod", "ref": "r", "key": "credential"},
            "B": {"from": "test", "ref": "r", "key": "credential"},
        },
        secrets={
            "prod": {"source": "acct", "config": {"account": "a1"}},
            "test": {"source": "acct", "config": {"account": "a2"}},
        },
    )
    try:
        out = await ws.shell('echo "$A"; echo "$B"')
        assert out.stdout == b"a1:r:none\na2:r:none\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_an_instance_config_reads_its_bootstrap_source(monkeypatch):
    monkeypatch.setenv("FILL_PROBE_TOKEN", "s3cr3t")
    register_secrets("acct", AccountConfig, account_source())
    ws = _ws(
        {"TOKEN": {"from": "prod", "ref": "r", "key": "credential"}},
        secrets={
            "prod": {
                "source": "acct",
                "config": {
                    "token": {"from": "env", "key": "FILL_PROBE_TOKEN"}
                },
            }
        },
    )
    try:
        out = await ws.shell('echo "$TOKEN"')
        assert out.stdout == b"default:r:s3cr3t\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_bare_source_name_still_uses_ambient_defaults():
    register_secrets("acct", AccountConfig, account_source())
    ws = _ws(
        {"TOKEN": {"from": "acct", "ref": "r", "key": "credential"}},
        secrets={"prod": {"source": "acct", "config": {"account": "a1"}}},
    )
    try:
        out = await ws.shell('echo "$TOKEN"')
        assert out.stdout == b"default:r:none\n"
    finally:
        await ws.close()


async def slow_bootstrap(calls: list[str]) -> FetchFn:
    async def fetch(config: FakeConfig, ref: str) -> ResolvedSecret:
        calls.append(ref)
        await asyncio.sleep(0.01)
        return ResolvedSecret(fields={"TOKEN": "t"})

    return fetch


class LineBox(Runtime, LineExecutorMixin):
    name = "sandbox"
    captures = ("@line",)

    async def run_line(
        self, engine, paths, texts, ctx, output, errors
    ) -> RunResult:
        await output(b"box")
        return RunResult(exit_code=0)


@pytest.mark.asyncio
async def test_a_whole_line_with_nothing_pending_resolves_nothing():
    """A whole-line program may read any name, so the walk is skipped
    -- but a session with nothing pending still has nothing to fetch,
    and evaluating both arguments read a bootstrap source anyway."""
    calls: list[str] = []
    register_secrets("env", FakeConfig, await slow_bootstrap(calls))
    register_secrets("acct-whole", AccountConfig, account_source())
    ws = Workspace(
        {"/ram": RAMVFS()},
        mode=MountMode.EXEC,
        machines=[LineBox()],
        secrets={
            "prod": {
                "source": "acct-whole",
                "config": {"token": {"from": "env", "key": "TOKEN"}},
            }
        },
        env={"TOKEN": {"from": "prod", "ref": "r", "key": "credential"}},
    )
    try:
        session = ws.get_session(ws.default_session_id)
        session.visibility = Visibility(vars=HiddenVars(names=("TOKEN",)))
        io = await ws.shell("nvidia-smi -L")
        assert io.exit_code == 0
        assert calls == []
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_denied_line_never_resolves_the_block():
    """The managed source was already out of reach for a refused line;
    so is the bootstrap source the declarations themselves read."""
    calls: list[str] = []
    register_secrets("env", FakeConfig, await slow_bootstrap(calls))
    register_secrets("acct-denied", AccountConfig, account_source())
    ws = Workspace(
        {"/": RAMVFS()},
        mode=MountMode.WRITE,
        profiles={"p": _ruled("deny", "printenv", "printenv is off")},
        profile="p",
        secrets={
            "prod": {
                "source": "acct-denied",
                "config": {"token": {"from": "env", "key": "TOKEN"}},
            }
        },
        env={"TOKEN": {"from": "prod", "ref": "r", "key": "credential"}},
    )
    try:
        io = await ws.shell("printenv TOKEN")
        assert io.exit_code == 126
        assert calls == []
        io = await ws.shell('echo "$TOKEN"')
        assert (await io.stdout_str()) == "default:r:t\n"
        assert calls == [""]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_cancelled_waiter_leaves_the_shared_resolution_alone():
    """The resolution task is shared, so a waiter whose own execute()
    is cancelled must not take the other session's line down with it."""
    calls: list[str] = []
    register_secrets("env", FakeConfig, await slow_bootstrap(calls))
    register_secrets("acct-cancel", AccountConfig, account_source())
    ws = _ws(
        {"TOKEN": {"from": "prod", "ref": "r", "key": "credential"}},
        secrets={
            "prod": {
                "source": "acct-cancel",
                "config": {"token": {"from": "env", "key": "TOKEN"}},
            }
        },
    )
    ws.create_session("a")
    ws.create_session("b")
    try:
        doomed = asyncio.create_task(ws.shell('echo "$TOKEN"', session_id="a"))
        survivor = asyncio.create_task(
            ws.shell('echo "$TOKEN"', session_id="b")
        )
        await asyncio.sleep(0)
        doomed.cancel()
        with pytest.raises(asyncio.CancelledError):
            await doomed
        result = await survivor
        assert result.exit_code == 0
        assert (await result.stdout_str()) == "default:r:t\n"
        assert calls == [""]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_an_instance_aliasing_env_redacts_like_env():
    """The summary is told the source behind the instance: an instance
    name is the deployment's word, and `{prod: {source: env}}` must
    hide the host's variable names however few of them there are."""
    register_secrets("env", FakeConfig, small_env({"HOME": "/root"}))
    ws = _ws(
        {"TOKEN": {"from": "prod", "ref": "", "key": "NOPE"}},
        secrets={"prod": {"source": "env"}},
    )
    try:
        result = await ws.shell('echo "$TOKEN"')
        assert result.exit_code == 1
        message = await result.stderr_str()
        assert "1 fields" in message
        assert "HOME" not in message
    finally:
        await ws.close()


def small_env(fields: dict[str, str]) -> FetchFn:
    async def fetch(config: FakeConfig, ref: str) -> ResolvedSecret:
        return ResolvedSecret(fields=dict(fields))

    return fetch


@pytest.mark.asyncio
async def test_concurrent_first_lines_resolve_the_block_once():
    """Two sessions filling at once must share one resolution: the memo
    is written after an await, so caching only the result lets both
    read every bootstrap source, and a rotation between the two reads
    would leave the loser's config on one of the lines."""
    calls: list[str] = []
    register_secrets("env", FakeConfig, await slow_bootstrap(calls))
    register_secrets("acct-race", AccountConfig, account_source())
    ws = _ws(
        {"TOKEN": {"from": "prod", "ref": "r", "key": "credential"}},
        secrets={
            "prod": {
                "source": "acct-race",
                "config": {"token": {"from": "env", "key": "TOKEN"}},
            }
        },
    )
    ws.create_session("a")
    ws.create_session("b")
    try:
        first, second = await asyncio.gather(
            ws.shell('echo "$TOKEN"', session_id="a"),
            ws.shell('echo "$TOKEN"', session_id="b"),
        )
        assert (await first.stdout_str()) == "default:r:t\n"
        assert (await second.stdout_str()) == "default:r:t\n"
        assert calls == [""]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_copy_keeps_the_declared_instances():
    """A snapshot never carries the `secrets:` block, but a copy is
    same-process, so the declarations travel with it; without them the
    restored pointer names an instance no source table knows."""
    register_secrets("acct-copy", AccountConfig, account_source())
    ws = _ws(
        {"TOKEN": {"from": "prod", "ref": "r", "key": "credential"}},
        secrets={"prod": {"source": "acct-copy", "config": {"account": "a1"}}},
    )
    try:
        copy = await ws.copy()
        try:
            result = await copy.shell('echo "$TOKEN"')
            assert result.exit_code == 0
            assert (await result.stdout_str()) == "a1:r:none\n"
        finally:
            await copy.close()
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_from_state_takes_the_block_the_deployment_supplies():
    register_secrets("acct-state", AccountConfig, account_source())
    ws = _ws(
        {"TOKEN": {"from": "prod", "ref": "r", "key": "credential"}},
        secrets={
            "prod": {"source": "acct-state", "config": {"account": "a1"}}
        },
    )
    try:
        state = await to_state_dict(ws)
    finally:
        await ws.close()
    restored = await Workspace.from_state(
        state,
        mounts={"/": RAMVFS()},
        secrets={
            "prod": {"source": "acct-state", "config": {"account": "a2"}}
        },
    )
    try:
        result = await restored.shell('echo "$TOKEN"')
        assert result.exit_code == 0
        assert (await result.stdout_str()) == "a2:r:none\n"
    finally:
        await restored.close()


@pytest.mark.asyncio
async def test_a_non_mapping_secrets_block_is_refused():
    """An untyped REST override can hand over a list, and `.items()`
    on one yields nothing -- the declarations would vanish silently and
    every restored pointer would read as an unknown source."""
    with pytest.raises(SecretsError, match="must be a mapping"):
        _ws({}, secrets=[])


@pytest.mark.asyncio
async def test_an_instance_naming_an_unknown_source_fails_at_construction():
    with pytest.raises(SecretsError, match="unknown secrets source"):
        _ws({}, secrets={"prod": {"source": "nope"}})


@pytest.mark.asyncio
async def test_a_pointer_named_after_a_prototype_member_is_unknown():
    """Free in python; the TypeScript twin needs an own-property check,
    since a plain object answers to `constructor` from its prototype."""
    with pytest.raises(SecretsError, match="unknown secrets source"):
        _ws({"TOKEN": {"from": "constructor", "ref": "", "key": "credential"}})


@pytest.mark.asyncio
async def test_a_pointer_naming_an_instance_needs_no_source_of_that_name():
    register_secrets("acct", AccountConfig, account_source())
    ws = _ws(
        {"TOKEN": {"from": "prod", "ref": "r", "key": "credential"}},
        secrets={"prod": {"source": "acct"}},
    )
    await ws.close()


@pytest.mark.asyncio
async def test_a_bad_instance_config_fails_the_lines_that_read_it():
    """Only those lines: the declarations are read when an admitted
    node wants a value, so a line naming no secret runs and one the
    per-command gate refuses never reaches a bootstrap source. An
    unknown source name still fails at construction; what is left for
    resolution to find is a config the source refuses."""
    register_secrets("acct", AccountConfig, account_source())
    ws = _ws(
        {"TOKEN": {"from": "prod", "ref": "r", "key": "credential"}},
        secrets={"prod": {"source": "acct", "config": {"nonesuch": "x"}}},
    )
    try:
        assert (await ws.shell("echo hi")).exit_code == 0
        out = await ws.shell('echo "$TOKEN"')
        assert out.exit_code == 1
        assert b"secrets.prod" in out.stderr
    finally:
        await ws.close()


def _scripted_ws(env, method: str, source: str) -> Workspace:
    return _ws(
        env,
        profiles={
            "release": {
                "policy": {
                    method: [
                        {"script": ScriptSource(source), "runtime": "monty"}
                    ]
                }
            }
        },
        profile="release",
    )


@pytest.mark.asyncio
async def test_a_profile_policy_keeps_the_masks():
    # The script policy stands at every entry point of every workspace, but
    # none of them refuses a session write, so the fill's masks hold and no
    # source is contacted.
    calls, fetch = counting_source({"TOKEN": "t0"})
    register_secrets("fake", FakeConfig, fetch)
    ws = _scripted_ws(
        {"TOKEN": {"from": "fake", "ref": "r"}},
        "pre_command",
        "def pre_command(ctx):\n    pass\n",
    )
    try:
        io = await ws.shell("TOKEN=local; printenv TOKEN")
        assert (await io.stdout_str()) == "local\n"
        assert calls == []
    finally:
        await ws.close()


class CountingBudget(YieldBudget):
    """A budget that counts the turns planning asks it for."""

    def __init__(self) -> None:
        super().__init__()
        self.asked = 0

    async def run(self) -> None:
        self.asked += 1
        await super().run()


def _planning_session(bodies: dict[str, str], size: int = 0) -> SessionState:
    """A session with stored functions and unfetched managed names.

    Args:
        bodies (dict[str, str]): each function's statements by name.
        size (int): how many names ``P0``, ``P1``, ... it holds with
            ``TOKEN``.
    """
    session = SessionState(session_id="s")
    for name in ("TOKEN", *(f"P{i}" for i in range(size))):
        session.vars[name] = ShellVar(
            None, managed=ManagedRef("fake", "r", name, False)
        )
    for name, body in bodies.items():
        session.functions[name] = f"{name}() {{\n{body}}}"
    return session


async def _plan(session: SessionState, line: str, budget: YieldBudget):
    nodes = await line_nodes(parse(line), session, budget)
    return await fill_names(
        session, nodes, budget, whole=False, cli_env_names=frozenset()
    )


def _chain(length: int) -> str:
    """Assignments that lead ``x{length}`` back to ``x0``.

    Args:
        length (int): how many names the chain passes.
    """
    return "x0=1\n" + "".join(f"x{i + 1}=x{i}\n" for i in range(length))


def _managed_chain(length: int) -> str:
    """Assignments that lead each ``x`` to its own managed name and the next.

    Args:
        length (int): how many names the chain passes.
    """
    return "".join(f"x{i}=P{i}+x{i + 1}\n" for i in range(length))


_LONG_BODIES: dict[str, Callable[[int], dict[str, str]]] = {
    "assignments": lambda n: {"big": "x=1\n" * n},
    "assignments after a command": lambda n: {
        "big": "cat /dev/null\n" + "x=1\n" * n
    },
    "values and reads of one name": lambda n: {
        "big": "".join(f"x={i}\n" for i in range(n)) + ": $((x))\n" * n
    },
    "reads of a chain": lambda n: {"big": _chain(n) + f": $((x{n}))\n" * n},
    "masked reads of a chain": lambda n: {
        "big": _chain(n) + f"{{ y=1; : $((x{n})); }}\n" * n
    },
    "one read of a chain through many managed names": lambda n: {
        "big": _managed_chain(n) + ": $((x0))\n"
    },
    "many reads of a chain to one managed name": lambda n: {
        "big": "x0=TOKEN\n"
        + "".join(f"x{i + 1}=x{i}\n" for i in range(n))
        + "".join(f": $((x{i}))\n" for i in range(n))
    },
    "one read of every name that leads to a managed one": lambda n: {
        "big": _managed_chain(n)
        + ": $(("
        + " + ".join(f"x{i}" for i in range(n))
        + "))\n"
    },
    "a read of each name that leads to a managed one": lambda n: {
        "big": _managed_chain(n)
        + "".join(f": $((x{i}))\n" for i in reversed(range(n)))
    },
    "values that each read the last, after their mask": lambda n: {
        "big": "TOKEN=1\nx0=$((TOKEN))\n"
        + "".join(f"x{i + 1}=$((x{i}))\n" for i in range(n))
    },
    "functions reading a chain": lambda n: {
        "big": _chain(n) + "".join(f"f{i}\n" for i in range(n)),
        **{f"f{i}": f": $((x{n}))\n" for i in range(n)},
    },
}


@pytest.mark.asyncio
@pytest.mark.parametrize("shape", _LONG_BODIES)
async def test_planning_grows_with_a_stored_body_not_its_square(shape):
    asked = []
    for size in (100, 200):
        budget = CountingBudget()
        await _plan(
            _planning_session(_LONG_BODIES[shape](size), size), "big", budget
        )
        asked.append(budget.asked)
    assert asked[0] > 100
    assert asked[1] <= 2.1 * asked[0]


@pytest.mark.asyncio
async def test_planning_takes_a_turn_for_each_name_arithmetic_follows():
    # One as the name is followed, one as what it stands for is looked up.
    asked = []
    for size in (100, 200):
        budget = CountingBudget()
        names = " + ".join(f"x{i}" for i in range(size))
        await _plan(_planning_session({"f": f": $(({names}))\n"}), "f", budget)
        asked.append(budget.asked)
    assert asked[1] - asked[0] == 2 * 100


@pytest.mark.asyncio
async def test_discovery_takes_a_turn_for_each_function_a_statement_names():
    budget = CountingBudget()
    asked = []

    class Stored(dict[str, str]):
        def get(self, name, default=None):
            if name in self:
                asked.append(budget.asked)
            return super().get(name, default)

    names = [f"f{i}" for i in range(20)]
    session = _planning_session({name: "x=1\n" for name in names})
    session.functions = Stored(session.functions)
    await line_nodes(parse("{ " + "; ".join(names) + "; }"), session, budget)
    assert len(asked) == len(set(asked)) == 20


@pytest.mark.asyncio
async def test_a_name_arithmetic_followed_is_not_followed_again():
    # The first read follows x to every managed name. Each later one asks for
    # one turn, beside one for its command word and one for its statement in
    # each of the plan's passes.
    asked = []
    for reads in (1, 101):
        body = "".join(f"x=P{i}\n" for i in range(50)) + ": $((x))\n" * reads
        session = _planning_session({"f": body}, 50)
        budget = CountingBudget()
        assert len(await _plan(session, "f", budget)) == 50
        asked.append(budget.asked)
    passes = 4
    assert asked[1] - asked[0] == 100 * (passes + 2)


@pytest.mark.asyncio
async def test_planning_keeps_what_it_followed_for_one_body_at_a_time():
    # Each function replaces TOKEN and reads a chain to it, so what it
    # followed counts for that function alone.
    peaks = []
    for size in (60, 120):
        session = _planning_session(
            {f"f{i}": "TOKEN=1\n: $((x0))\n" for i in range(size)}
        )
        for i in range(size):
            session.vars[f"x{i}"] = ShellVar(f"x{i + 1}")
        session.vars[f"x{size}"] = ShellVar("TOKEN")
        budget = YieldBudget()
        line = parse("; ".join(f"f{i}" for i in range(size)))
        nodes = await line_nodes(line, session, budget)
        tracemalloc.start()
        try:
            names = await fill_names(
                session, nodes, budget, whole=False, cli_env_names=frozenset()
            )
            peaks.append(tracemalloc.get_traced_memory()[1])
        finally:
            tracemalloc.stop()
        assert names == frozenset()
    assert peaks[1] <= 2.5 * peaks[0]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("line", "kind", "states"),
    [
        (
            "echo $((a))",
            "variables",
            ({"a": "b", "b": "TOKEN"}, {"a": "TOKEN", "b": "1"}),
        ),
        (
            "g; h",
            "functions",
            (
                {"f": "echo $TOKEN", "g": ":"},
                {"f": ":", "g": "echo $TOKEN"},
            ),
        ),
        (
            "g; h",
            "saved aliases",
            (
                {"f": "echo $TOKEN", "g": ":"},
                {"f": ":", "g": "echo $TOKEN"},
            ),
        ),
    ],
    ids=["variables", "functions", "saved aliases"],
)
async def test_a_host_write_never_mixes_two_states_into_one_plan(
    line, kind, states, monkeypatch
):
    # The line reads TOKEN in either state, so TOKEN is fetched whichever
    # turn of planning the host first writes on, and however often it writes
    # one state and puts the other back.
    calls, source = counting_source({"TOKEN": "7"})
    run = YieldBudget.run
    asked = planned = write_from = 0
    session: SessionState | None = None

    async def fetch(config: Any, ref: str) -> ResolvedSecret:
        nonlocal planned, write_from
        planned = max(planned, asked)
        write_from = 0
        return await source(config, ref)

    def write(state: int) -> None:
        assert session is not None
        for name, value in states[state].items():
            if kind == "variables":
                session.vars[name] = ShellVar(value)
            elif kind == "functions":
                session.functions[name] = f"{name}() {{ {value}; }}"
            else:
                session._function_sites[name] = dataclasses.replace(
                    session._function_sites[name],
                    aliases={"al": value},
                )

    async def counted(self: YieldBudget) -> None:
        nonlocal asked
        asked += 1
        if 0 < write_from <= asked:
            write((asked - write_from + 1) % 2)
        await run(self)

    register_secrets("fake", FakeConfig, fetch)
    monkeypatch.setattr(YieldBudget, "run", counted)
    at = 0
    while at <= planned:
        ws = _ws({"TOKEN": {"from": "fake", "ref": "r"}})
        try:
            await ws.shell("f() { al; }; g() { al; }; h() { f; }")
            session = ws.get_session(ws.default_session_id)
            write(0)
            calls.clear()
            asked, write_from = 0, at
            io = await ws.shell(line)
            assert (await io.stdout_str()) == "7\n"
            assert calls == ["r"]
        finally:
            await ws.close()
        at += 1
    assert at > 10


def test_a_plans_session_keeps_what_the_lines_session_held():
    session = _planning_session({"f": ":\n"})
    session.aliases["a"] = "then"
    session.shopts["expand_aliases"] = True
    held = planning_session(session)
    session.vars["TOKEN"] = ShellVar("now")
    session.functions["f"] = "f() { now; }"
    session.aliases["a"] = "now"
    session.shopts["expand_aliases"] = False
    assert held.vars["TOKEN"].value is None
    assert held.functions["f"] == "f() {\n:\n}"
    assert held.aliases["a"] == "then"
    assert held.shopts["expand_aliases"] is True


@pytest.mark.asyncio
async def test_an_approval_names_the_definition_as_it_is_when_asked():
    # The line is judged first, then planned, each asking about both
    # commands. The host drops the function and puts the same text back
    # during the plan's first question, so the definition the body was
    # planned under is gone. The plan asks about `printenv` where its gate
    # will look, and the gate spends that answer.
    calls, fetch = counting_source({"TOKEN": "t0"})
    register_secrets("fake", FakeConfig, fetch)
    session: SessionState | None = None

    async def approve(record: Decision) -> Decision:
        calls.append(record.command)
        if len(calls) == 3:
            assert session is not None
            source = session.functions["f"]
            session.remove_function("f")
            session.functions["f"] = source
        return dataclasses.replace(record, outcome=Outcome.ALLOW)

    ask = {"decision": "ask", "reason": "asked"}
    ws = _ws(
        {"TOKEN": {"from": "fake", "ref": "r"}},
        profiles={"p": {"commands": {"true": ask, "printenv": ask}}},
        profile="p",
        on_ask=approve,
    )
    try:
        await ws.shell("f() { true; printenv TOKEN; }")
        session = ws.get_session(ws.default_session_id)
        io = await ws.shell("f")
        assert (await io.stdout_str()) == "t0\n"
        assert calls == ["true", "printenv", "true", "printenv", "r", "true"]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_cli_a_fetch_uncovers_gets_its_value():
    calls, source = counting_source({"A": "1", "CLI_ROOT": "r0"})
    session: SessionState | None = None

    async def fetch(config: Any, ref: str) -> ResolvedSecret:
        assert session is not None
        session.remove_function("probe")
        return await source(config, ref)

    register_secrets("fake", FakeConfig, fetch)
    ws = _ws(
        {
            "A": {"from": "fake", "ref": "a", "key": "A"},
            "CLI_ROOT": {"from": "fake", "ref": "root"},
        }
    )
    try:
        _install_probe(ws)
        await ws.shell("probe() { :; }")
        session = ws.get_session(ws.default_session_id)
        io = await ws.shell('echo "$A"; probe')
        assert (await io.stdout_str()) == "1\nr0\n"
        assert calls == ["a", "root"]
    finally:
        await ws.close()


class _Body:
    """A stored body that counts the reads of its statements."""

    def __init__(self, node: Any) -> None:
        self._node = node
        self.reads = 0

    @property
    def children(self) -> list[Any]:
        self.reads += 1
        return self._node.children

    def __getattr__(self, name: str) -> Any:
        return getattr(self._node, name)


class _Statement:
    """A statement that stands in a counted body."""

    def __init__(self, node: Any, parent: _Body) -> None:
        self._node = node
        self.parent = parent

    def __getattr__(self, name: str) -> Any:
        return getattr(self._node, name)


@pytest.mark.asyncio
@pytest.mark.parametrize("first", ["", "cat /dev/null\n"])
async def test_a_plan_reads_a_stored_bodys_statements_once(first):
    session = _planning_session({"big": first + "x=1\n" * 20})
    budget = YieldBudget()
    line, *stored = await line_nodes(parse("big"), session, budget)
    body = _Body(stored[0].parent)
    nodes = [line, *(_Statement(node, body) for node in stored)]
    await fill_names(
        session, nodes, budget, whole=False, cli_env_names=frozenset()
    )
    assert body.reads == 1


# What a statement reads before a mask, or past one that is not its own,
# is the standing value; what it reads after its own mask is not.
@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("setup", "line", "fetched"),
    [
        (["f() { y=~; HOME=/b; : $y; }"], "f", ["home"]),
        (["f() { HOME=/b; y=~; : $y; }"], "f", []),
        (["f() { y=$((x)); TOKEN=1; : $y; }"], "f", ["token"]),
        (["f() { TOKEN=1; y=$((x)); : $y; }"], "f", []),
        (["f() { { TOKEN=1; : $((x)); }; }"], "f", []),
        (["f() { { TOKEN=1; : $((x)); }; : $((x)); }"], "f", ["token"]),
        (["f() { TOKEN=1; : $((x)); }"], "f", []),
        (
            ["f() { TOKEN=1; : $((x)); }", "g() { : $((x)); }"],
            "f; g",
            ["token"],
        ),
        (
            ["a=x; b=x", "f() { { TOKEN=1; : $((a)); }; : $((b)); }"],
            "f",
            ["token"],
        ),
        (
            [
                "a=x",
                "f() { TOKEN=1; : $((x)); : $((a)); g; }",
                "g() { : $((a)); }",
            ],
            "f",
            ["token"],
        ),
    ],
)
async def test_a_stored_statement_reads_past_the_masks_before_it(
    setup, line, fetched
):
    calls, fetch = counting_source({"TOKEN": "5", "HOME": "/h"})
    register_secrets("fake", FakeConfig, fetch)
    ws = _ws(
        {
            "TOKEN": {"from": "fake", "ref": "token", "key": "TOKEN"},
            "HOME": {"from": "fake", "ref": "home", "key": "HOME"},
        }
    )
    try:
        for text in ["x=TOKEN", *setup]:
            await ws.shell(text)
        assert calls == []
        assert (await ws.shell(line)).exit_code == 0
        assert calls == fetched
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_an_arithmetic_read_fetches_through_a_nameref():
    session = _planning_session({"f": "TOKEN=1\n: $((x))\n"})
    session.vars["ref"] = ShellVar("TOKEN", frozenset({VarAttr.NAMEREF}))
    session.vars["x"] = ShellVar("ref")
    assert await _plan(session, "f", YieldBudget()) == {"TOKEN"}


def test_a_ready_peer_runs_while_a_long_body_is_planned():
    # The clock stands still while planning computes, so the call bound is
    # what gives the peer its turn.
    session = _planning_session({"big": "x=1\n" * 2400})
    order: list[str] = []

    async def main(loop: HeldLoop) -> None:
        async def peer() -> None:
            order.append("peer")
            while True:
                loop.now += 1
                await asyncio.sleep(0)

        budget = YieldBudget()
        nodes = await line_nodes(parse("big"), session, budget)
        waiting = asyncio.create_task(peer())
        await fill_names(
            session, nodes, budget, whole=False, cli_env_names=frozenset()
        )
        order.append("planned")
        waiting.cancel()

    run_on_held_loop(main)
    assert order == ["peer", "planned"]


@pytest.mark.asyncio
@pytest.mark.parametrize("by", ["its caller", "its session"])
@pytest.mark.parametrize("step", ["line_nodes", "fill_names"])
async def test_an_abort_lands_while_a_line_is_planned(step, by, monkeypatch):
    monkeypatch.setattr(yield_budget, "YIELD_CALLS", 1)
    calls, fetch = counting_source({"TOKEN": "t0"})
    register_secrets("fake", FakeConfig, fetch)
    ws = _ws({"TOKEN": {"from": "fake", "ref": "r"}})
    cancel = asyncio.Event()
    planned = getattr(execute, step)
    finished: list[str] = []
    stopping: list[asyncio.Task[int]] = []

    async def aborted(*args: Any, **kwargs: Any) -> Any:
        if by == "its caller":
            cancel.set()
        else:
            stopping.append(asyncio.create_task(ws.cancel()))
        out = await planned(*args, **kwargs)
        finished.append(step)
        return out

    try:
        await ws.shell(
            "big() {\necho effect > /made\n" + "x=1\n" * 50 + "echo $TOKEN\n}"
        )
        await ws.shell("(exit 7)")
        with monkeypatch.context() as patched:
            patched.setattr(execute, step, aborted)
            with pytest.raises(MirageAbortError):
                await ws.shell("big", cancel=cancel)
        await asyncio.gather(*stopping)
        assert finished == []
        assert calls == []
        assert (await (await ws.shell("echo $?")).stdout_str()) == "7\n"
        assert (await ws.shell("test -e /made")).exit_code == 1
        io = await ws.shell("echo $TOKEN")
        assert (await io.stdout_str()) == "t0\n"
        # Every line the observer saw start, it saw end, the aborted one with
        # its status.
        events = await ws.observer.events()
        types = [event["type"] for event in events]
        assert types.count(EVENT_COMMAND) == types.count(EVENT_RESULT)
        ended = [
            event["exit_code"]
            for event in events
            if event["type"] == EVENT_RESULT
        ]
        assert ended == [0, 7, 130, 0, 1, 0]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_value_an_aborted_line_was_fetching_is_not_written():
    asked, answer = asyncio.Event(), asyncio.Event()

    async def fetch(config: FakeConfig, ref: str) -> ResolvedSecret:
        asked.set()
        await answer.wait()
        return ResolvedSecret(fields={"TOKEN": "late"})

    register_secrets("fake", FakeConfig, fetch)
    ws = _ws({"TOKEN": {"from": "fake", "ref": "r"}})
    cancel = asyncio.Event()
    try:
        line = asyncio.create_task(ws.shell("echo $TOKEN", cancel=cancel))
        await asked.wait()
        cancel.set()
        with pytest.raises(MirageAbortError):
            await line
        answer.set()
        await asyncio.sleep(0)
        session = ws.get_session(ws.default_session_id)
        assert session.vars["TOKEN"].value is None
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_job_that_plans_writes_before_its_line_goes_on(monkeypatch):
    # The turns planning asks for are its own: short of its bound it takes
    # none, and the write after it still counts as the job's first work.
    asked: list[int] = []

    class Recorded(CountingBudget):
        async def run(self) -> None:
            await super().run()
            asked.append(self.asked)

    async def ran() -> str:
        calls, fetch = counting_source({"TOKEN": "t0"})
        register_secrets("fake", FakeConfig, fetch)
        ws = _ws({"TOKEN": {"from": "fake", "ref": "r"}})
        try:
            await ws.shell("f() {\n" + "x=1\n" * 100 + "}")
            asked.clear()
            await ws.shell("eval 'echo hi > /a; f' &")
            io = await ws.shell("cat /a; wait")
            return await io.stdout_str()
        finally:
            await ws.close()

    monkeypatch.setattr(yield_budget, "YIELD_SWITCHES", 10**6)
    with monkeypatch.context() as patched:
        patched.setattr(execute, "YieldBudget", Recorded)
        assert await ran() == "hi\n"
    monkeypatch.setattr(yield_budget, "YIELD_CALLS", max(asked) + 1)
    assert await ran() == "hi\n"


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


@pytest.mark.asyncio
async def test_a_program_line_fetches_nothing_for_a_refused_cli():
    calls, fetch = counting_source({"CLI_ROOT": "r0"})
    register_secrets("fake", FakeConfig, fetch)
    ws = Workspace(
        {"/": RAMVFS()},
        mode=MountMode.WRITE,
        env={"CLI_ROOT": {"from": "fake", "ref": "root"}},
        profiles={"p": {"commands": {"*": "deny", "nice": "allow"}}},
        profile="p",
    )
    try:
        ws.register_cli("probe", _probe_cli())
        await ws.shell("probe() { :; }")
        assert (await ws.shell("nice probe")).exit_code == 126
        assert calls == []
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_cli_refused_in_a_stored_body_drops_only_its_own_reads():
    calls, fetch = counting_source({"CLI_ROOT": "r0", "TOKEN": "t0"})
    register_secrets("fake", FakeConfig, fetch)
    ws = _policed_ws(
        "probe",
        {
            "CLI_ROOT": {"from": "fake", "ref": "root"},
            "TOKEN": {"from": "fake", "ref": "token"},
        },
    )
    try:
        ws.register_cli("probe", _probe_cli())
        session = ws.get_session(ws.default_session_id)
        session.functions["f"] = 'f() { probe; echo "$TOKEN"; }'
        io = await ws.shell("f")
        assert (await io.stdout_str()) == "t0\n"
        assert calls == ["token"]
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


def _install_probe(ws: Workspace) -> None:
    service = dataclasses.replace(_probe_cli(), config_model=FakeConfig)
    ws.register_cli("probe", service, config={})


async def _reinstall_probe(ws: Workspace) -> None:
    _install_probe(ws)


def _cli_reading(env: str | None) -> CLI:
    spec = CommandSpec(name="probe", arguments=[Argument("--token", env=env)])
    return CLI(spec=spec, handlers={"": CLIHandler(fn=_print_token)})


async def _uninstall_probe(ws: Workspace) -> None:
    await ws.unregister_cli("probe")


async def _install_other(ws: Workspace) -> None:
    ws.register_cli("probe", _cli_reading("OTHER_ROOT"))


async def _replace_probe(ws: Workspace) -> None:
    await _uninstall_probe(ws)
    await _install_other(ws)


async def _rewrite_body(ws: Workspace) -> None:
    session = ws.get_session(ws.default_session_id)
    session.functions["f"] = "f() { : $OTHER_ROOT; }"


async def _point_x(ws: Workspace) -> None:
    session = ws.get_session(ws.default_session_id)
    session.vars["x"] = ShellVar("OTHER_ROOT")


async def _shadow_probe(ws: Workspace) -> None:
    session = ws.get_session(ws.default_session_id)
    session.functions["probe"] = "probe() { x=1; }"


async def _uncover_probe(ws: Workspace) -> None:
    ws.get_session(ws.default_session_id).functions.pop("probe")


async def _run_acting(
    monkeypatch,
    ws: Workspace,
    line: str,
    acts: dict[int, Callable[[Workspace], Awaitable[None]]],
    owners: list[YieldBudget] | None = None,
) -> int:
    """Run a line, calling ``acts[n]`` at its nth turn. Returns its turns,
    and adds the budget each was taken from to ``owners``."""
    run = YieldBudget.run
    turns = 0

    async def counted(budget: YieldBudget) -> None:
        nonlocal turns
        turns += 1
        if owners is not None:
            owners.append(budget)
        if turns in acts:
            await acts[turns](ws)
        await run(budget)

    with monkeypatch.context() as patched:
        patched.setattr(YieldBudget, "run", counted)
        await ws.shell(line)
    return turns


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("body", "line", "replace", "again"),
    [
        ("x=1", "nice probe", _uninstall_probe, False),
        ("x=1", "nice probe", _uninstall_probe, True),
        ("printenv CLI_ROOT", "nice probe", _uninstall_probe, True),
        (None, "probe", _shadow_probe, False),
        ("printenv CLI_ROOT", "probe", _uncover_probe, False),
    ],
)
async def test_a_cli_replaced_during_the_plan_is_never_fetched_for(
    monkeypatch, body, line, replace, again
):
    # The profile leaves the CLI out, and refuses printenv. While a function
    # runs in the CLI's place, the policy pass judges that and lets it through.
    # ``again`` installs the CLI anew two turns later, once the pass is over.
    calls, fetch = counting_source({"CLI_ROOT": "r0"})
    register_secrets("fake", FakeConfig, fetch)

    async def turns_replaced_at(at: int) -> int:
        ws = _ws(
            {"CLI_ROOT": {"from": "fake", "ref": "root"}},
            profiles={
                "p": {
                    "paths": {"hide": ["/secret"]},
                    "commands": {"*": "allow", "printenv": "deny"},
                }
            },
            profile="p",
        )
        try:
            _install_probe(ws)
            if body is not None:
                session = ws.get_session(ws.default_session_id)
                session.functions["probe"] = f"probe() {{ {body}; }}"
            acts = {at: replace}
            if again and at:
                acts[at + 2] = _reinstall_probe
            return await _run_acting(monkeypatch, ws, line, acts)
        finally:
            await ws.close()

    alone = await turns_replaced_at(0)
    assert alone > 1
    for at in range(1, alone + 1):
        await turns_replaced_at(at)
        assert calls == [], at


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("wait", "waits"),
    [("ask", ["ask", "other"]), ("root", ["ask", "root", "other"])],
)
async def test_a_cli_replaced_while_its_line_waits_gets_its_value(wait, waits):
    # The host puts another CLI in the first one's place before it answers the
    # question, or while the first one's value is fetched. The policies judge
    # that one too, on the same approval.
    calls, source = counting_source({"CLI_ROOT": "r0", "OTHER_ROOT": "o0"})

    async def fetch(config: Any, ref: str) -> ResolvedSecret:
        if ref == wait:
            await _replace_probe(ws)
        return await source(config, ref)

    register_secrets("fake", FakeConfig, fetch)

    async def approve(record: Decision) -> Decision:
        calls.append("ask")
        if wait == "ask":
            await _replace_probe(ws)
        return dataclasses.replace(record, outcome=Outcome.ALLOW)

    ws = _asking_ws(
        "probe",
        {
            "CLI_ROOT": {"from": "fake", "ref": "root"},
            "OTHER_ROOT": {"from": "fake", "ref": "other"},
        },
        approve,
    )
    try:
        ws.register_cli("probe", _probe_cli())
        io = await ws.shell("probe")
        assert (await io.stdout_str()) == "o0\n"
        assert calls == waits
        assert ws.decisions.pending() == ()
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_body_rewritten_around_a_fetch_is_fetched_for(monkeypatch):
    # The first plan has a name to fetch, so a second one follows. The plans
    # and the policy pass take their turns from one budget, the one with the
    # most. After them, nothing is fetched for.
    calls, fetch = counting_source({"CLI_ROOT": "r0", "OTHER_ROOT": "o0"})
    register_secrets("fake", FakeConfig, fetch)

    async def turns_rewritten_at(
        at: int, owners: list[YieldBudget] | None = None
    ) -> None:
        calls.clear()
        ws = _ws(
            {
                "CLI_ROOT": {"from": "fake", "ref": "root"},
                "OTHER_ROOT": {"from": "fake", "ref": "other"},
            }
        )
        try:
            session = ws.get_session(ws.default_session_id)
            session.functions["f"] = "f() { : $CLI_ROOT; }"
            await _run_acting(
                monkeypatch, ws, "[ -n '' ] && f", {at: _rewrite_body}, owners
            )
        finally:
            await ws.close()

    owners: list[YieldBudget] = []
    await turns_rewritten_at(0, owners)
    assert calls == ["root"]
    plan = max(owners, key=owners.count)
    for at, owner in enumerate(owners, 1):
        await turns_rewritten_at(at)
        assert owner is not plan or "other" in calls, at


@pytest.mark.asyncio
async def test_a_cli_replaced_in_every_policy_pass_does_not_hold_the_line(
    monkeypatch,
):
    # At each of the first 300 turns, the plan's and the pass's, another
    # probe takes the place of the last. The line is planned, never run.
    calls, fetch = counting_source({"CLI_ROOT": "r0", "OTHER_ROOT": "o0"})
    register_secrets("fake", FakeConfig, fetch)
    replaced = 0

    async def replace(ws: Workspace) -> None:
        nonlocal replaced
        replaced += 1
        await ws.unregister_cli("probe")
        env = "OTHER_ROOT" if replaced % 2 else "CLI_ROOT"
        ws.register_cli("probe", _cli_reading(env))

    ws = _ws(
        {
            "CLI_ROOT": {"from": "fake", "ref": "root"},
            "OTHER_ROOT": {"from": "fake", "ref": "other"},
        }
    )
    try:
        ws.register_cli("probe", _cli_reading("CLI_ROOT"))
        session = ws.get_session(ws.default_session_id)
        session.functions["f"] = "f() { probe; }"
        acts = dict.fromkeys(range(1, 301), replace)
        turns = await _run_acting(monkeypatch, ws, "[ -n '' ] && f", acts)
    finally:
        await ws.close()
    assert turns < 300
    assert calls


@pytest.mark.asyncio
async def test_a_source_is_never_asked_for_a_cli_that_is_gone(monkeypatch):
    # The refusal of printenv has the line planned again. The host uninstalls
    # the CLI at each turn, those of the second plan too.
    gone = False
    asked = []

    async def fetch(config, ref):
        asked.append(gone)
        return ResolvedSecret(fields={"CLI_ROOT": "r0"})

    async def uninstall(ws: Workspace) -> None:
        nonlocal gone
        gone = True
        await ws.unregister_cli("probe")

    register_secrets("fake", FakeConfig, fetch)

    async def turns_uninstalled_at(at: int) -> int:
        nonlocal gone
        gone = False
        ws = _ws(
            {
                "CLI_ROOT": {"from": "fake", "ref": "root"},
                "TOKEN": {"from": "fake", "ref": "token"},
            },
            profiles={"p": {"commands": {"*": "allow", "printenv": "deny"}}},
            profile="p",
        )
        try:
            ws.register_cli("probe", _probe_cli())
            session = ws.get_session(ws.default_session_id)
            session.functions["f"] = "f() { printenv TOKEN; probe; }"
            return await _run_acting(
                monkeypatch, ws, "[ -n '' ] && f", {at: uninstall}
            )
        finally:
            await ws.close()

    alone = await turns_uninstalled_at(0)
    assert asked == [False]
    for at in range(1, alone + 1):
        await turns_uninstalled_at(at)
        assert True not in asked, at


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("first", "act"),
    [
        (_cli_reading("CLI_ROOT"), _replace_probe),
        (_cli_reading(None), _replace_probe),
        (None, _install_other),
        (None, _rewrite_body),
        (None, _point_x),
    ],
    ids=[
        "CLI replaced",
        "CLI replaced, read nothing",
        "CLI installed",
        "body rewritten",
        "variable written",
    ],
)
async def test_what_the_host_changes_at_any_turn_of_the_plan_is_fetched_for(
    monkeypatch, first, act
):
    # The body is planned and never run: a CLI that runs cannot be uninstalled
    # before it ends. The plan takes its turns from one budget, the one with
    # the most. After the plan, nothing is fetched for.
    seen: list[tuple[str, bool]] = []
    replaced = False

    async def fetch(config: Any, ref: str) -> ResolvedSecret:
        seen.append((ref, replaced))
        return ResolvedSecret(fields={"CLI_ROOT": "r0", "OTHER_ROOT": "o0"})

    async def replace(ws: Workspace) -> None:
        nonlocal replaced
        await act(ws)
        replaced = True

    register_secrets("fake", FakeConfig, fetch)

    async def turns_replaced_at(
        at: int, owners: list[YieldBudget] | None = None
    ) -> int:
        nonlocal replaced
        replaced = False
        seen.clear()
        ws = _ws(
            {
                "CLI_ROOT": {"from": "fake", "ref": "root"},
                "OTHER_ROOT": {"from": "fake", "ref": "other"},
            }
        )
        try:
            if first is not None:
                ws.register_cli("probe", first)
            session = ws.get_session(ws.default_session_id)
            session.functions["f"] = "f() { probe; probe; : $((x)); }"
            return await _run_acting(
                monkeypatch, ws, "[ -n '' ] && f", {at: replace}, owners
            )
        finally:
            await ws.close()

    owners: list[YieldBudget] = []
    await turns_replaced_at(0, owners)
    plan = max(owners, key=owners.count)
    for at, owner in enumerate(owners, 1):
        await turns_replaced_at(at)
        assert set(seen) <= {("root", False), ("other", True)}, at
        assert owner is not plan or ("other", True) in seen, at


@pytest.mark.asyncio
async def test_no_one_is_asked_about_a_replaced_cli_that_reads_nothing(
    monkeypatch,
):
    # Only a fetch needs the answer before the command runs.
    asked: list[Decision] = []

    async def approve(record: Decision) -> Decision:
        asked.append(record)
        return dataclasses.replace(record, outcome=Outcome.ALLOW)

    async def replace(ws: Workspace) -> None:
        await ws.unregister_cli("probe")
        ws.register_cli("probe", _cli_reading(None))

    _, fetch = counting_source({"TOKEN": "t0"})
    register_secrets("fake", FakeConfig, fetch)

    async def turns_replaced_at(at: int) -> int:
        ws = _ws(
            {"TOKEN": {"from": "fake", "ref": "r"}},
            profiles={
                "p": {
                    "commands": {"probe": {"decision": "ask", "reason": "why"}}
                }
            },
            profile="p",
            on_ask=approve,
        )
        try:
            ws.register_cli("probe", _cli_reading(None))
            session = ws.get_session(ws.default_session_id)
            session.functions["f"] = "f() { probe; }"
            return await _run_acting(
                monkeypatch, ws, "[ -n '' ] && f", {at: replace}
            )
        finally:
            await ws.close()

    for at in range(1, await turns_replaced_at(0) + 1):
        await turns_replaced_at(at)
        assert asked == [], at


@pytest.mark.asyncio
async def test_a_cli_that_comes_and_goes_during_the_plan_is_not_fetched_for(
    monkeypatch,
):
    calls, fetch = counting_source({"OTHER_ROOT": "o0"})
    register_secrets("fake", FakeConfig, fetch)

    async def turns_installed_at(at: int) -> int:
        ws = _ws({"OTHER_ROOT": {"from": "fake", "ref": "other"}})
        try:
            session = ws.get_session(ws.default_session_id)
            session.functions["f"] = "f() { probe; probe; }"
            acts = {at: _install_other, at + 1: _uninstall_probe}
            return await _run_acting(monkeypatch, ws, "[ -n '' ] && f", acts)
        finally:
            await ws.close()

    for at in range(1, await turns_installed_at(-1)):
        await turns_installed_at(at)
        assert calls == [], at


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line", ["f", "x=3; f", "echo $((x)) $TOKEN", "[ -n '' ] && f", "al"]
)
async def test_a_line_nobody_changes_is_planned_once(line, monkeypatch):
    # A second plan takes no turn, so it would hold up every other session.
    again = 0

    async def run(self: AtOnce) -> None:
        nonlocal again
        again += 1

    _, fetch = counting_source({"TOKEN": "7"})
    register_secrets("fake", FakeConfig, fetch)
    monkeypatch.setattr(AtOnce, "run", run)
    ws = _ws({"TOKEN": {"from": "fake", "ref": "r"}})
    try:
        await ws.shell("shopt -s expand_aliases; alias al=f; x=TOKEN")
        await ws.shell("f() { y=1; echo $((x)); }")
        await ws.shell(line)
    finally:
        await ws.close()
    assert again == 0

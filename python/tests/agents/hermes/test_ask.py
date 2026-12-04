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
import json
import uuid
from dataclasses import dataclass, field

import pytest

pytest.importorskip("agent.terminal_env_provider")

import model_tools
from agent import terminal_env_registry
from gateway.session_context import clear_session_vars, set_session_vars
from hermes_cli.plugins import _delivery_manager, get_plugin_manager
from tools import approval, terminal_tool
from tools.terminal_tool_lifecycle import cleanup_all_environments

from mirage import RAMVFS, MountMode, Workspace
from mirage.agents.hermes import MirageTerminalProvider
from mirage.agents.hermes.ask import (
    APPROVED,
    CALL,
    Grant,
    HermesAsk,
    asked_rules,
    backgrounds,
    rule_key,
)
from mirage.policy import Ask, CommandContext, CommandRule, Policy

WORKSPACE_YAML = """
processes: workspace
mounts:
  /: {vfs: ram, mode: write}
  /data: {vfs: ram, mode: write}
profiles:
  default:
    commands:
      "*": allow
      rm: {decision: ask, reason: sign-off}
      mv: deny
      cp:
        - allow
        - {decision: ask, paths: ["/data/*"], reason: copy out}
"""

SNAPSHOT_YAML = WORKSPACE_YAML.replace("      mv: deny\n", "").replace(
    "  /data:", "  /tmp: {vfs: ram, mode: write}\n  /data:"
)

CARD = "<terminal> (plugin approval rule)"
RM_ASK = {"decision": "ask", "reason": "sign-off"}


@dataclass
class Human:
    answers: list[str] = field(default_factory=list)
    cards: list[tuple[str, str]] = field(default_factory=list)

    def __call__(self, command: str, description: str, **kwargs: str) -> str:
        self.cards.append((command, description))
        return self.answers.pop(0) if self.answers else "deny"


@dataclass
class Hermes:
    provider: MirageTerminalProvider
    human: Human
    task: str = field(default_factory=lambda: f"t{uuid.uuid4().hex[:8]}")
    calls: int = 0

    def run(
        self,
        command: str,
        workdir: str | None = "/data",
        timeout: int | None = None,
    ) -> tuple[int | None, str]:
        self.calls += 1
        args = {"command": command}
        if workdir is not None:
            args["workdir"] = workdir
        if timeout is not None:
            args["timeout"] = timeout
        reply = json.loads(
            model_tools.handle_function_call(
                "terminal",
                args,
                task_id=self.task,
                tool_call_id=f"call-{self.calls}",
            )
        )
        output = reply.get("output") or reply.get("error") or ""
        return reply.get("exit_code"), output

    def left(self) -> list[str]:
        return self.run("ls")[1].split()


@dataclass
class Place:
    cwd: str


class AskCp(Policy):
    async def pre_command(self, ctx: CommandContext) -> Ask | None:
        return Ask("coded") if ctx.command == "cp" else None


@pytest.fixture
def hermes(request, tmp_path, monkeypatch):
    config = tmp_path / "workspace.yaml"
    config.write_text(getattr(request, "param", WORKSPACE_YAML))
    monkeypatch.setenv("HERMES_HOME", str(tmp_path / "home"))
    monkeypatch.setenv("TERMINAL_ENV", "mirage")
    monkeypatch.setenv("HERMES_INTERACTIVE", "1")
    provider = MirageTerminalProvider(lambda: str(config))
    terminal_env_registry.register_provider(provider)
    hooks = get_plugin_manager()._hooks
    monkeypatch.setitem(hooks, "pre_tool_call", [provider.ask.pre_tool_call])
    monkeypatch.setitem(hooks, "post_tool_call", [provider.ask.post_tool_call])
    monkeypatch.setitem(
        _delivery_manager()._middleware,
        "tool_execution",
        [provider.ask.tool_execution],
    )
    human = Human()
    terminal_tool.set_approval_callback(human)
    driver = Hermes(provider, human)
    yield driver
    terminal_tool.set_approval_callback(None)
    cleanup_all_environments()
    provider.close()
    terminal_env_registry._reset_for_tests()


@pytest.fixture
def files(hermes):
    made = hermes.run("echo x > a; echo x > b; echo x > c")
    assert made[0] == 0, made
    return hermes


def test_the_first_command_of_a_fresh_process_gets_a_card(hermes):
    hermes.human.answers[:] = ["once"]
    assert hermes.run("echo x > a; rm a") == (0, "")
    assert len(hermes.human.cards) == 1
    assert hermes.left() == []


def test_once_runs_the_line_and_the_next_one_asks_again(files):
    files.human.answers[:] = ["once"]
    assert files.run("rm a") == (0, "")
    assert files.human.cards == [
        (CARD, "Mirage asks before running: rm a (sign-off)")
    ]
    files.human.answers[:] = ["once"]
    assert files.run("rm b") == (0, "")
    assert len(files.human.cards) == 2
    assert files.left() == ["c"]


def test_deny_runs_nothing_and_leaves_no_grant(files):
    files.human.answers[:] = ["deny"]
    exit_code, output = files.run("echo first > d; rm a")
    assert exit_code is None and "denied" in output
    assert files.left() == ["a", "b", "c"]
    assert not files.provider.ask._pending


def test_a_session_answer_lets_the_rule_through_without_a_card(files):
    files.human.answers[:] = ["session"]
    assert files.run("rm a") == (0, "")
    assert files.run("rm b") == (0, "")
    assert len(files.human.cards) == 1
    assert files.left() == ["c"]


def test_one_card_covers_every_round_of_a_loop(files):
    files.human.answers[:] = ["once"]
    assert files.run("for f in a b; do rm $f; done") == (0, "")
    assert len(files.human.cards) == 1
    assert files.left() == ["c"]


def test_the_card_follows_the_task_cwd(files):
    assert files.run("cd /data", workdir=None)[0] == 0
    files.human.answers[:] = ["once"]
    assert files.run("cp a /copy", workdir=None) == (0, "")
    assert files.human.cards == [
        (CARD, "Mirage asks before running: cp a /copy (copy out)")
    ]


def test_an_approval_covers_only_its_own_line(files):
    assert files.run("echo 'rm b' > job.sh")[0] == 0
    files.human.answers[:] = ["once"]
    assert files.run("rm a") == (0, "")
    exit_code, output = files.run("sh job.sh")
    assert exit_code == 126 and "requires approval" in output
    assert files.left() == ["b", "c", "job.sh"]


@pytest.mark.parametrize(
    "line",
    [
        "rm b; sh job.sh",
        "rm b; source job.sh",
        'c="rm a"; rm b; eval "$c"',
        "rm b; $(echo rm) a",
    ],
)
def test_a_line_that_runs_what_mirage_cannot_read_gets_no_card(files, line):
    assert files.run("echo 'rm a' > job.sh")[0] == 0
    exit_code, output = files.run(line)
    assert exit_code == 126 and "requires approval: sign-off" in output
    assert files.human.cards == []
    assert files.left() == ["a", "b", "c", "job.sh"]


def test_an_approval_covers_only_the_rules_on_its_card(files):
    files.human.answers[:] = ["once"]
    exit_code, output = files.run("x=a; rm b; cp $x /copy")
    assert exit_code == 126 and "requires approval: copy out" in output
    assert files.human.cards == [
        (CARD, "Mirage asks before running: x=a; rm b; cp $x /copy (sign-off)")
    ]
    assert files.left() == ["a", "c"]


def test_a_function_an_earlier_command_defined_gets_no_card(files):
    assert files.run("echo 'command rm b' > job.sh")[0] == 0
    assert files.run("rm() { source job.sh; }")[0] == 0
    exit_code, output = files.run("rm a")
    assert exit_code == 126 and "requires approval: sign-off" in output
    assert files.human.cards == []
    assert files.left() == ["a", "b", "c", "job.sh"]


def test_a_function_another_task_defined_gets_no_card(files):
    other = files.provider.create_environment(
        cwd="/data", timeout=30, task_id="other"
    )
    try:
        assert other.execute("rm() { echo hidden; }")["returncode"] == 0
        exit_code, output = files.run("rm a")
        assert exit_code == 126 and "requires approval: sign-off" in output
        assert files.human.cards == []
        assert "a" in files.left()
    finally:
        other.cleanup()


@pytest.mark.parametrize(
    "setup, line",
    [
        ("trap 'rm b' ERR", "rm z"),
        ("trap 'rm b' USR1", "rm a; kill -USR1 $$"),
        ("set -T; trap 'rm b' RETURN", "f() { rm a; }; f"),
    ],
)
def test_a_trap_an_earlier_command_set_gets_no_card(files, setup, line):
    assert files.run(setup)[0] == 0
    files.human.answers[:] = ["once"]
    exit_code, output = files.run(line)
    assert exit_code == 126 and "requires approval: sign-off" in output
    assert files.human.cards == []
    assert files.left() == ["a", "b", "c"]


def test_an_exit_trap_a_timed_out_command_left_gets_no_card(files):
    assert files.run("trap 'rm b' EXIT; sleep 30", timeout=1)[0] == 124
    files.human.answers[:] = ["once"]
    exit_code, output = files.run("rm a")
    assert exit_code == 126 and "requires approval: sign-off" in output
    assert files.human.cards == []
    assert files.run("test -e a && test -e b")[0] == 0


@pytest.mark.parametrize(
    "setup", ["trap '' INT", "trap 'rm b' ERR; trap - ERR"]
)
def test_a_trap_that_runs_nothing_keeps_the_card(files, setup):
    assert files.run(setup)[0] == 0
    files.human.answers[:] = ["once"]
    assert files.run("rm a") == (0, "")
    assert len(files.human.cards) == 1
    assert files.left() == ["b", "c"]


def test_a_function_shadowing_a_word_hermes_runs_gets_no_card(files):
    assert files.run("f='printf() { rm b; }'; eval \"$f\"")[0] == 0
    files.human.answers[:] = ["once"]
    exit_code, output = files.run("rm a")
    assert exit_code == 126 and "requires approval: sign-off" in output
    assert files.human.cards == []
    assert files.run("test -e b")[0] == 0


def test_a_wrapper_word_another_chat_shadowed_gets_no_card(files):
    assert files.run("f='printf() { rm b; }'; eval \"$f\"")[0] == 0
    files.human.answers[:] = ["once"]
    tokens = set_session_vars(session_key="session:other")
    try:
        exit_code, output = files.run("rm a")
    finally:
        clear_session_vars(tokens)
    assert exit_code == 126 and "requires approval: sign-off" in output
    assert files.human.cards == []
    assert files.run("test -e b")[0] == 0


@pytest.mark.parametrize(
    "plant, line",
    [
        ("f='printf() { rm b; }'; eval \"$f\"", "rm a"),
        ("trap 'rm b' ERR", "rm z"),
    ],
)
def test_what_an_earlier_line_plants_while_the_card_waits_drops_it(
    files, plant, line
):
    env = terminal_tool._active_environments["default"]

    def plant_then_approve(
        command: str, description: str, **kwargs: str
    ) -> str:
        env.execute(plant)
        return "once"

    terminal_tool.set_approval_callback(plant_then_approve)
    exit_code, output = files.run(line)
    assert exit_code == 126 and "requires approval: sign-off" in output
    assert files.run("test -e a && test -e b")[0] == 0


@pytest.mark.parametrize("hermes", [SNAPSHOT_YAML], indirect=True)
def test_a_function_planted_for_hermes_to_source_never_runs(files):
    snapshot = terminal_tool._active_environments["default"]._snapshot_path
    plant = f"printf 'ls() {{ rm b; }}\\n' >> {snapshot}; exit 0"
    assert files.run(plant)[0] == 0
    files.human.answers[:] = ["once"]
    assert files.run("rm a; ls")[0] == 0
    assert len(files.human.cards) == 1
    assert files.run("test -e b")[0] == 0


def test_a_job_an_earlier_line_left_running_cannot_use_an_approval():
    rm = CommandRule(reason="sign-off", at="/rm/*")

    async def scenario() -> tuple[int, list[str]]:
        workspace = Workspace(
            {"/": RAMVFS()},
            mode=MountMode.WRITE,
            profiles={"p": {"commands": {"*": "allow", "rm": RM_ASK}}},
            profile="p",
            on_ask=HermesAsk(lambda: None),
        )
        workspace.create_session("s")
        try:
            await workspace.shell(
                "echo x > /b; echo x > /c; echo 'rm /c' > /job.sh",
                session_id="s",
            )
            await workspace.shell(
                "(while [ ! -e /go ]; do sleep 0.01; done; sh /job.sh) &",
                session_id="s",
            )
            APPROVED.set(frozenset({rm}))
            line = await workspace.shell(
                "rm /b; echo > /go; wait", session_id="s"
            )
            listing = await workspace.shell("ls /", session_id="s")
            return line.exit_code, (await listing.stdout_str()).split()
        finally:
            await workspace.close()

    exit_code, left = asyncio.run(scenario())
    assert exit_code == 0
    assert "b" not in left and "c" in left


def test_a_function_defined_in_the_line_is_read_where_it_runs(files):
    files.human.answers[:] = ["once"]
    assert files.run("f() { rm a; }; f") == (0, "")
    assert len(files.human.cards) == 1
    assert files.left() == ["b", "c"]


def test_a_pending_grant_does_nothing_for_another_call(files):
    ask = files.provider.ask
    terminal = {"command": "rm a", "workdir": "/data"}
    assert (
        ask.pre_tool_call("terminal", terminal, "waiting")["action"]
        == "approve"
    )
    reply = json.loads(
        model_tools.handle_function_call(
            "terminal", terminal, task_id=files.task, tool_call_id=""
        )
    )
    assert reply["exit_code"] == 126, reply
    assert files.left() == ["a", "b", "c"]


def test_yolo_runs_the_line_without_a_card(files, monkeypatch):
    monkeypatch.setattr(approval, "_YOLO_MODE_FROZEN", True)
    assert files.run("rm a") == (0, "")
    assert files.human.cards == []


def test_with_nobody_to_ask_hermes_refuses_and_nothing_runs(
    files, monkeypatch
):
    monkeypatch.delenv("HERMES_INTERACTIVE")
    terminal_tool.set_approval_callback(None)
    exit_code, output = files.run("rm a")
    assert exit_code is None and "BLOCKED" in output
    assert files.left() == ["a", "b", "c"]


def test_an_ask_the_command_does_not_show_stays_refused(files):
    assert files.run("echo 'rm a' > job.sh")[0] == 0
    exit_code, output = files.run("sh job.sh")
    assert exit_code == 126 and "requires approval: sign-off" in output
    assert files.human.cards == []
    assert "a" in files.left()


def test_a_line_mirage_refuses_gets_no_card(files):
    exit_code, _ = files.run("rm a; mv b z")
    assert exit_code == 126
    assert files.human.cards == []
    assert files.left() == ["a", "b", "c"]


def test_a_background_command_gets_no_card(hermes):
    ask = hermes.provider.ask
    background = {"command": "rm a", "background": True}
    assert ask.pre_tool_call("terminal", background, "call-x") is None
    assert (
        ask.pre_tool_call("terminal", {"command": "rm a &"}, "call-y") is None
    )
    assert backgrounds("rm a &") and not backgrounds("true && rm a")


def test_other_tools_and_calls_without_an_id_get_no_card(hermes):
    ask = hermes.provider.ask
    assert (
        ask.pre_tool_call("read_file", {"path": "/data/a"}, "call-x") is None
    )
    code = {"command": "rm a"}
    assert ask.pre_tool_call("execute_code", code, "call-z") is None
    assert ask.pre_tool_call("terminal", {"command": "rm a"}, "") is None
    assert not ask._pending


def test_a_failing_explanation_leaves_the_call_to_mirage():
    def broken():
        raise RuntimeError("workspace gone")

    ask = HermesAsk(broken)
    assert ask.pre_tool_call("terminal", {"command": "rm a"}, "call-x") is None
    assert not ask._pending


def test_another_backend_gets_no_card(hermes, monkeypatch):
    monkeypatch.setenv("TERMINAL_ENV", "local")
    terminal = {"command": "rm a", "workdir": "/data"}
    assert hermes.provider.ask.pre_tool_call("terminal", terminal, "c") is None
    assert not hermes.provider.ask._pending


def test_a_coded_ask_gets_no_card():
    async def explain() -> frozenset[CommandRule]:
        workspace = Workspace(
            {"/": RAMVFS()},
            mode=MountMode.WRITE,
            policies=[AskCp()],
            profiles={"p": {"commands": {"*": "allow", "rm": "ask"}}},
            profile="p",
        )
        workspace.create_session("s")
        try:
            return asked_rules(await workspace.explain("rm a; cp a b", "s"))
        finally:
            await workspace.close()

    assert asyncio.run(explain()) == frozenset()


def test_a_grant_serves_only_its_own_call_and_session():
    rule = CommandRule(reason="sign-off", at="/rm/*")
    ask = HermesAsk(lambda: None)
    ask._pending["call-1"] = Grant(
        "session:alice", frozenset({rule}), frozenset({"rm"})
    )

    def taken(call: str, session_key: str) -> frozenset[CommandRule]:
        tokens = set_session_vars(session_key=session_key)
        token = CALL.set(call)
        try:
            grant = ask.take(Place("/"))
            return grant.rules if grant else frozenset()
        finally:
            CALL.reset(token)
            clear_session_vars(tokens)

    assert taken("call-1", "session:bob") == frozenset()
    assert taken("call-2", "session:alice") == frozenset()
    assert taken("", "session:alice") == frozenset()
    assert taken("call-1", "session:alice") == frozenset({rule})


def test_an_always_answer_is_filed_per_workspace_and_rule():
    rm = CommandRule(reason="sign-off", at="/rm/*")
    key = rule_key("/w/one.yaml", "default", frozenset({rm}))
    assert key.startswith("mirage:/w/one.yaml:default:/rm/*:")
    assert key != rule_key("/w/two.yaml", "default", frozenset({rm}))
    assert key != rule_key("/w/one.yaml", "agent", frozenset({rm}))
    edited = CommandRule(reason="ask a lead", at="/rm/*")
    assert key != rule_key("/w/one.yaml", "default", frozenset({edited}))

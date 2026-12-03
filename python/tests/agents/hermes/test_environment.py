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
import threading
import time
from contextvars import copy_context
from functools import partial

import pytest

pytest.importorskip("tools.environments.base")

from tools.environments.base import shell_state_scope
from tools.file_operations import ShellFileOperations
from tools.process_registry import ProcessRegistry

from mirage import RAMVFS, MountMode, Workspace
from mirage.agents.hermes import MirageEnvironment
from mirage.agents.hermes.ask import CALL, HermesAsk

NO_ASK = HermesAsk(lambda: None)


def build_workspace(processes: str) -> Workspace:
    return Workspace(
        {"/tmp": RAMVFS(), "/data": RAMVFS()},
        mode=MountMode.WRITE,
        processes=processes,
    )


@pytest.fixture
def ws():
    workspace = build_workspace("workspace")
    yield workspace
    asyncio.run(workspace.close())


@pytest.fixture
def env(ws):
    environment = MirageEnvironment(
        ws, cwd="/", timeout=30, task_id="t", secrets={}, ask=NO_ASK
    )
    yield environment
    environment.cleanup()


def test_exports_and_cwd_carry_between_commands(env):
    assert env.execute("export A=1; cd /data")["returncode"] == 0
    result = env.execute("echo $A; pwd")
    assert result["returncode"] == 0
    assert result["output"].split() == ["1", "/data"]


def test_a_job_poll_leaves_the_agent_its_session(ws):
    ask = HermesAsk(lambda: None)
    env = MirageEnvironment(
        ws, cwd="/", timeout=30, task_id="t", secrets={}, ask=ask
    )
    try:
        assert env.execute("export A=1")["returncode"] == 0
        token = CALL.set("call-that-started-the-job")
        try:
            poll = threading.Thread(
                target=copy_context().run,
                args=(
                    env.execute,
                    "touch /tmp/polling; until [ -e /tmp/go ]; do :; done",
                ),
                daemon=True,
            )
        finally:
            CALL.reset(token)
        poll.start()
        deadline = time.monotonic() + 10
        while env.execute("test -e /tmp/polling")["returncode"]:
            assert time.monotonic() < deadline
        result = ask.tool_execution(
            partial(env.execute, "echo $A"), tool_call_id="call-now"
        )
        assert result["output"].strip() == "1"
        assert env.execute("touch /tmp/go")["returncode"] == 0
        poll.join()
        assert env.execute("echo $A")["output"].strip() == "1"
    finally:
        env.execute("touch /tmp/go")
        env.cleanup()


def test_a_delegated_task_keeps_its_own_exports(env):
    parent = "export A=parent B=shared; f() { echo fn; }; alias g='echo al'"
    assert env.execute(parent)["returncode"] == 0
    with shell_state_scope(("child",)):
        assert env.execute("export A=child")["returncode"] == 0
    assert env.execute("echo $A-$B")["output"].strip() == "parent-shared"
    with shell_state_scope(("child",)):
        result = env.execute("echo $A-$B-$(f); g")
        assert result["output"].split() == ["child-shared-fn", "al"]


def test_an_alias_carries_to_the_next_command(env):
    assert env.execute("alias greet='echo hi'")["returncode"] == 0
    assert env.execute("greet")["output"].strip() == "hi"


def beside_a_busy_command(env: MirageEnvironment, *commands: str) -> list[str]:
    busy = env._run_bash("echo ready; until [ -e /tmp/free ]; do :; done")
    assert busy.stdout.readline().strip() == "ready"
    try:
        return [env.execute(command)["output"].strip() for command in commands]
    finally:
        env.execute("touch /tmp/free")
        busy.wait(10)
        env.execute("rm /tmp/free")


def test_a_command_beside_a_running_one_sees_the_task_exports(env):
    for line, value in (("export A=1", "1"), ("A=2", "2"), ("unset A", "")):
        assert env.execute(line)["returncode"] == 0
        assert beside_a_busy_command(env, "echo $A") == [value]


def test_a_change_beside_a_running_command_outlives_it(env):
    assert env.execute("export A=1")["returncode"] == 0
    assert beside_a_busy_command(env, "export A=2", "echo $A") == ["", "2"]
    assert env.execute("echo $A")["output"].strip() == "2"


def test_the_task_state_never_waits_on_the_session_lock(env):
    scope, session_id = env._snapshot_path, env._sessions[0]
    loop = env._ws._sync_bridge.loop
    with env._lock:
        bring = env._bring(scope, session_id)
        before = asyncio.run_coroutine_threadsafe(bring, loop).result(10)
        keep = threading.Thread(
            target=env._keep, args=(scope, session_id, before), daemon=True
        )
        keep.start()
        keep.join(10)
        assert not keep.is_alive()


def test_a_timed_out_command_keeps_what_it_defined(env):
    assert env.execute("export A=1")["returncode"] == 0
    timed_out = env.execute("f() { echo kept; }; sleep 30", timeout=1)
    assert timed_out["returncode"] == 124
    assert env.execute("f")["output"].strip() == "kept"


def test_a_removed_function_leaves_no_copy_behind(ws, env):
    assert env.execute("g() { :; }")["returncode"] == 0
    assert beside_a_busy_command(env, "true") == [""]
    assert env.execute("unset -f g")["returncode"] == 0
    assert not [s for s in ws.list_sessions() if "g" in s.functions]


def test_a_delegated_task_side_by_side_starts_from_its_parent(env):
    assert env.execute("export B=shared")["returncode"] == 0
    with shell_state_scope(("child",)):
        assert beside_a_busy_command(env, "echo $B") == ["shared"]


def test_a_function_beside_a_running_one_keeps_its_aliases(env):
    define = "alias ll='echo old'\nf() { ll; }\nalias ll='echo new'"
    assert env.execute(define)["returncode"] == 0
    assert env.execute("f")["output"].strip() == "old"
    assert beside_a_busy_command(env, "f") == ["old"]


def test_exit_code_is_returncode(env):
    assert env.execute("echo out; (exit 7)")["returncode"] == 7


def test_stderr_keeps_its_place_in_the_output(env):
    result = env.execute("echo a; echo b >&2; echo c")
    assert result["output"].split() == ["a", "b", "c"]


def test_stdin_reaches_the_command(env):
    result = env.execute("cat", stdin_data="hello\n")
    assert result["output"].strip() == "hello"


def test_timeout_cancels_the_mirage_line(env):
    result = env.execute("sleep 3; echo late > /data/late", timeout=1)
    assert result["returncode"] == 124
    assert result.get("hermes_timed_out") is True
    time.sleep(4)
    assert env.execute("test -e /data/late")["returncode"] == 1


def test_a_timed_out_command_keeps_what_it_printed(env):
    result = env.execute("echo diagnostic; sleep 5", timeout=1)
    assert result["returncode"] == 124
    assert "diagnostic" in result["output"], result


def test_background_job_is_polled_to_its_exit(env):
    registry = ProcessRegistry()
    session = registry.spawn_via_env(env, "sleep 1; echo done", cwd="/data")
    deadline = time.monotonic() + 20
    status = registry.poll(session.id)
    while status.get("status") != "exited" and time.monotonic() < deadline:
        time.sleep(0.5)
        status = registry.poll(session.id)
    assert status.get("status") == "exited", status
    assert status.get("exit_code") == 0, status
    assert "done" in status.get("output_preview", ""), status


def test_background_job_is_polled_while_a_foreground_command_runs(env):
    registry = ProcessRegistry()
    session = registry.spawn_via_env(env, "sleep 1; echo done", cwd="/data")
    assert env.execute("sleep 15; echo fg", timeout=30)["returncode"] == 0
    deadline = time.monotonic() + 20
    status = registry.poll(session.id)
    while status.get("status") != "exited" and time.monotonic() < deadline:
        time.sleep(0.5)
        status = registry.poll(session.id)
    assert status.get("exit_code") == 0, status
    assert "done" in status.get("output_preview", ""), status


def test_a_workspace_without_cross_session_processes_is_refused():
    workspace = build_workspace("session")
    try:
        with pytest.raises(ValueError, match="processes: workspace"):
            MirageEnvironment(
                workspace,
                cwd="/",
                timeout=30,
                task_id="t",
                secrets={},
                ask=NO_ASK,
            )
        assert not [
            s.session_id
            for s in workspace.list_sessions()
            if s.session_id.startswith("hermes-")
        ]
    finally:
        asyncio.run(workspace.close())


def test_file_tools_round_trip(env):
    ops = ShellFileOperations(env, cwd="/data")
    written = ops.write_file("/data/notes.txt", "one\ntwo\n")
    assert written.error is None, written.error
    assert "two" in ops.read_file("/data/notes.txt").content
    patched = ops.patch_replace("/data/notes.txt", "two", "three")
    assert patched.success, patched.error
    found = ops.search("three", path="/data")
    assert [m.path for m in found.matches] == ["/data/notes.txt"], found


def test_cleanup_closes_the_session(ws, env):
    env.cleanup()
    env.cleanup()
    assert env.execute("echo late")["returncode"] != 0
    assert not [
        s.session_id
        for s in ws.list_sessions()
        if s.session_id.startswith("hermes-t-")
    ]


def test_two_environments_of_one_task_keep_their_own_sessions(ws, env):
    other = MirageEnvironment(
        ws, cwd="/", timeout=30, task_id="t", secrets={}, ask=NO_ASK
    )
    other.cleanup()
    assert env.execute("echo still")["output"].strip() == "still"


def test_cleanup_after_the_workspace_closed_does_not_raise():
    workspace = build_workspace("workspace")
    environment = MirageEnvironment(
        workspace, cwd="/", timeout=30, task_id="t", secrets={}, ask=NO_ASK
    )
    asyncio.run(workspace.close())
    environment.cleanup()

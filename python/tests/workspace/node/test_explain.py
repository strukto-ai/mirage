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


import pytest
from pydantic import BaseModel, ConfigDict

from mirage import Session, Workspace
from mirage.policy import (
    Action,
    Ask,
    CommandContext,
    CommandExplanation,
    Deny,
    Policy,
)
from mirage.policy.match import Outcome
from mirage.policy.types import Scope
from mirage.secrets import registry as secrets_registry
from mirage.secrets.registry import register_secrets
from mirage.secrets.types import ResolvedSecret
from mirage.types import MountMode
from mirage.vfs.ram import RAMVFS
from tests.fixtures.judged_lines import (
    PROFILE,
    LineBox,
    answering,
    commands,
    judged,
)


class _FakeConfig(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")


async def _dead_fetch(config: _FakeConfig, ref: str) -> ResolvedSecret:
    raise RuntimeError("connection refused")


@pytest.mark.asyncio
async def test_explain_answers_each_verb_and_names_the_rule(ws):
    (allowed,) = await judged(ws, "cat /data/a.txt", "s")
    assert allowed.outcome is Outcome.ALLOW
    assert allowed.exit_code == 0
    assert allowed.stderr == ""
    assert allowed.rule is None

    (denied,) = await judged(ws, "rm /data/prod/x.txt", "s")
    assert denied.outcome is Outcome.DENY
    assert denied.rule is not None
    assert denied.reason == "production data is protected"
    assert denied.source == "top"
    assert denied.matched_path == "/data/prod/x.txt"

    (asked,) = await judged(ws, "git push origin main", "s")
    assert asked.outcome is Outcome.ASK
    assert asked.reason == "pushes need sign-off"


@pytest.mark.asyncio
async def test_a_word_the_tree_names_nothing_for_is_a_deny_at_126(ws):
    # The root's own decision speaks for a word the tree names nothing
    # for: a DENY refused in bash's words like any other.
    (missing,) = await judged(ws, "gerp x", "s")
    assert missing.outcome is Outcome.DENY
    assert missing.rule is not None and missing.rule.at == "/*"
    assert missing.source == "top"
    assert missing.exit_code == 126
    assert missing.stderr == "gerp: Permission denied\n"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line", ["timeout 5 sort /data/a.txt", "eval sort /data/a.txt"]
)
async def test_a_word_the_tree_closes_is_refused_where_it_runs(
    line,
):
    # A builtin that runs a word hands it to the gate, which refuses it
    # there, and the dry run says what the run says.
    workspace = Workspace(
        {"/data/": RAMVFS()},
        mode=MountMode.WRITE,
        profiles={
            "r": {
                "commands": {"*": "deny", "timeout": "allow", "eval": "allow"}
            }
        },
    )
    await workspace.vfs.write("/data/a.txt", b"a\n")
    workspace.create_session("s", profile="r")
    try:
        ran = await workspace.shell(line, session_id="s")
        missing = (await judged(workspace, line, "s"))[-1]
    finally:
        await workspace.close()
    said = "sort: Permission denied\n"
    assert (ran.exit_code, ran.stderr) == (126, said.encode())
    assert (missing.exit_code, missing.stderr) == (126, said)
    assert (missing.command, missing.source) == ("sort", "top")


@pytest.mark.asyncio
async def test_explain_reads_every_command_of_a_line(ws):
    first, second = await judged(
        ws, "cat /data/a.txt && rm /data/prod/x.txt", "s"
    )
    assert (first.command, first.outcome) == ("cat", Outcome.ALLOW)
    assert (second.command, second.outcome) == ("rm", Outcome.DENY)


@pytest.mark.asyncio
async def test_explain_reads_a_reserved_word_alias_as_a_command(ws):
    await ws.shell(
        "shopt -s expand_aliases; alias fi='echo works'", session_id="s"
    )
    said = await ws.explain("fi", "s")
    assert [child.command for child in said.node.children] == ["fi"]


@pytest.mark.asyncio
async def test_explain_says_exactly_what_the_run_would_say(ws):
    for line in ("rm /data/prod/x.txt", "git push origin main", "gerp x"):
        ran = await ws.shell(line, session_id="s")
        (said,) = await judged(ws, line, "s")
        assert said.exit_code == ran.exit_code
        assert said.stderr == (ran.stderr or b"").decode()


@pytest.mark.asyncio
async def test_explain_spends_nothing(ws):
    # A dry run of an ask must not put the question to anyone, or the
    # host would field requests for lines nobody typed, and must not
    # spend a grant, or explaining a line would use up its answer.
    for _ in range(3):
        await ws.explain("git push origin main", "s")
    assert ws.decisions.pending() == ()
    assert ws.get_session("s").decisions == ()
    await ws.explain("rm /data/prod/x.txt", "s")
    assert sorted(await ws.vfs.readdir("/data")) == [
        "/data/a.txt",
        "/data/prod",
        "/data/secret.txt",
    ]


@pytest.mark.asyncio
async def test_a_denied_command_stops_the_whole_line(ws):
    # The agent composed the line as one intent, so a rule refusing
    # part of it refuses the intent: judging each command as the
    # dispatcher reached it deleted the first file and refused the
    # second.
    ran = await ws.shell(
        "rm /data/a.txt && rm /data/prod/x.txt", session_id="s"
    )
    assert ran.exit_code == 1
    assert ran.stderr == (
        b"rm: cannot remove '/data/prod/x.txt': Permission denied\n"
    )
    assert "/data/a.txt" in await ws.vfs.readdir("/data")
    recorded = await ws.history(session_id="s")
    assert [(e["type"], e.get("exit_code")) for e in recorded] == [
        ("command", None),
        ("result", 1),
    ]


@pytest.mark.asyncio
async def test_a_word_the_allow_list_leaves_out_leaves_the_line_alone(ws):
    # The closed root refuses a word where it stands, not the line: the
    # stage fails and the rest of the line does what bash does. A typo
    # must not cost an agent the work the line already did.
    ran = await ws.shell("rm /data/a.txt && gerp x", session_id="s")
    assert ran.exit_code == 126
    assert ran.stderr == b"gerp: Permission denied\n"
    assert "/data/a.txt" not in await ws.vfs.readdir("/data")


@pytest.mark.asyncio
async def test_an_asked_command_holds_the_line_until_it_is_answered(ws):
    line = "rm /data/a.txt && cat /data/secret.txt"
    ran = await ws.shell(line, session_id="s")
    assert ran.exit_code == 126
    assert "/data/a.txt" in await ws.vfs.readdir("/data")
    # Exactly one request, from the one pass that judged the line.
    (pending,) = ws.decisions.pending()
    await ws.decisions.answer(pending.id, Outcome.ALLOW, Scope.ONCE)
    # The whole line replays, which is only sound because none of it
    # ran the first time, and the grant is spent exactly once even
    # though two passes now read it.
    again = await ws.shell(line, session_id="s")
    assert again.exit_code == 0
    assert "/data/a.txt" not in await ws.vfs.readdir("/data")
    assert ws.decisions.pending() == ()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("test", "status"),
    [
        ("[[ ! -e /data/secret.txt ]]", "1"),
        ("[[ -e /data/a.txt && -e /data/secret.txt ]]", "0"),
        ("[ ! -e /data/secret.txt ]", "1"),
    ],
)
async def test_an_asked_test_runs_once_on_its_one_nod(test, status):
    # Every reader of the line reads a test by the run's own tokens and
    # grammar, a [[ ]] a leaf at a time, so the question the pass asked
    # is the one the gate answers: the line runs once, on one nod.
    ws = Workspace({"/data/": RAMVFS()}, mode=MountMode.WRITE)
    await ws.vfs.write("/data/a.txt", b"a\n")
    await ws.vfs.write("/data/secret.txt", b"s\n")
    ws.create_session(
        "s",
        profile={
            "commands": {
                "*": {
                    "decision": "ask",
                    "reason": "nod",
                    "paths": ["/data/secret.txt"],
                }
            }
        },
    )
    line = f"echo before; {test}; echo rc=$?"
    held = await ws.shell(line, session_id="s")
    assert (held.exit_code, held.stdout) == (126, b"")
    (pending,) = ws.decisions.pending()
    await ws.decisions.answer(pending.id, Outcome.ALLOW, Scope.ONCE)
    ran = await ws.shell(line, session_id="s")
    assert ran.stdout == f"before\nrc={status}\n".encode()
    assert ws.decisions.pending() == ()
    await ws.close()


@pytest.mark.asyncio
async def test_a_cd_earlier_in_the_line_moves_what_later_rules_read(ws):
    # The line is judged before it runs, so the pass has to walk a
    # literal `cd` itself or a rule about /data/prod would answer about
    # whatever directory the session happened to be in.
    ran = await ws.shell("cd /data/prod && rm x.txt", session_id="s")
    assert ran.exit_code == 1
    assert ran.stderr == b"rm: cannot remove 'x.txt': Permission denied\n"


@pytest.mark.asyncio
async def test_explain_reads_a_cd_the_same_way_the_run_does(ws):
    # explain and the pass that decides the line share one walk, so a
    # host asking about a line and the agent typing it cannot be told
    # different things about where the line ends up.
    line = "cd /data/prod && rm x.txt"
    _, removed = await judged(ws, line, "s")
    assert removed.outcome is Outcome.DENY
    ran = await ws.shell(line, session_id="s")
    assert removed.exit_code == ran.exit_code
    assert removed.stderr == (ran.stderr or b"").decode()


@pytest.mark.asyncio
async def test_the_hold_reaches_only_as_far_as_the_text_does(ws):
    # The pass reads the text of a line and the gate reads its values,
    # so a path the runtime computes is invisible here and the hold
    # lapses. The ask still fires, at the gate, once the earlier
    # commands have run. Pinned rather than only documented, because
    # the cost lands on the replay: approving this re-runs a line whose
    # first half is already done.
    ran = await ws.shell(
        "S=/data/secret.txt; rm /data/a.txt && cat $S", session_id="s"
    )
    assert ran.exit_code == 126
    assert "/data/a.txt" not in await ws.vfs.readdir("/data")
    assert len(ws.decisions.pending()) == 1


@pytest.mark.asyncio
async def test_a_cd_in_a_subshell_does_not_move_later_commands(ws):
    # bash restores the cwd when the subshell exits, so carrying the cd
    # past it refused a line that was never going to touch /data/prod.
    ran = await ws.shell("(cd /data/prod && ls) && rm x.txt", session_id="s")
    assert ran.exit_code == 1
    assert b"production data is protected" not in (ran.stderr or b"")
    assert "/data/prod/x.txt" in await ws.vfs.readdir("/data/prod")


@pytest.mark.asyncio
async def test_a_grant_the_session_holds_shows_the_line_running(ws):
    ran = await ws.shell("git push origin main", session_id="s")
    assert ran.exit_code == 126
    (pending,) = ws.decisions.pending()
    await ws.decisions.answer(pending.id, Outcome.ALLOW, Scope.SESSION)
    # The document still says ask, because that is what it says; the
    # exit code says 0, because that is what the line would now do.
    (asked,) = await judged(ws, "git push origin main", "s")
    assert asked.outcome is Outcome.ASK
    assert asked.exit_code == 0
    assert asked.stderr == ""
    said = await ws.explain("git push origin main", "s")
    assert (said.outcome, said.reason, said.exit_code, said.decision) == (
        Outcome.ASK,
        "pushes need sign-off",
        0,
        None,
    )


@pytest.mark.asyncio
async def test_a_grant_does_not_outlive_a_line_that_fails_before_it_runs(
    monkeypatch,
):
    # The host allows the cat inline, and then the secret the echo reads
    # cannot be fetched, so the line fails between the preflight and the
    # run: no gate runs at all. The sweep covers that stretch too, or
    # the next cat would run on a nod given to a line that never did.
    monkeypatch.setattr(secrets_registry, "_REGISTERED", {})
    register_secrets("fake", _FakeConfig, _dead_fetch)
    asked: list[str] = []
    ws = Workspace(
        {"/data/": RAMVFS()},
        mode=MountMode.WRITE,
        profiles={"r": PROFILE},
        env={"TOKEN": {"from": "fake", "ref": "r"}},
        on_ask=answering(asked, Outcome.ALLOW),
    )
    try:
        await ws.vfs.write("/data/secret.txt", b"s\n")
        ws.create_session("s", profile="r")
        ran = await ws.shell(
            "cat /data/secret.txt && echo $TOKEN", session_id="s"
        )
        assert ran.exit_code == 1
        assert ran.stderr == b"TOKEN: cannot fetch from fake\n"
        assert len(asked) == 1
        assert ws.decisions.list("s") == ()
        again = await ws.shell("cat /data/secret.txt", session_id="s")
        assert again.exit_code == 0
        assert again.stdout == b"s\n"
        assert len(asked) == 2
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_an_expanded_name_is_explained_as_the_route_reads_it():
    # The executor judges a name once expanded, so explain says nothing
    # about it; a runtime that takes the line whole reads it as typed and
    # refuses it under a rule, and explain then says exactly that.
    line = 'X=echo; "$X" hi'
    for whole, profile, code in (
        (False, PROFILE, 0),
        (True, {}, 0),
        (True, PROFILE, 126),
    ):
        ws = Workspace(
            {"/data/": RAMVFS()},
            mode=MountMode.EXEC,
            profiles={"r": profile},
            machines=[LineBox()] if whole else None,
        )
        try:
            ws.create_session("s", profile="r")
            said = await judged(ws, line, "s")
            ran = await ws.shell(line, session_id="s")
            assert ran.exit_code == code
            assert [(e.exit_code, e.stderr) for e in said if e.exit_code] == (
                [(code, await ran.stderr_str())] if code else []
            )
        finally:
            await ws.close()


@pytest.mark.asyncio
async def test_explain_reads_a_line_as_the_runtime_it_is_placed_on():
    # A line placed on the workspace meets the per-command gate, which
    # reads a name once expanded, though the default runtime takes lines
    # whole; explain read the default and refused the name as unreadable.
    ws = Workspace(
        {"/data/": RAMVFS()},
        mode=MountMode.EXEC,
        profiles={"r": PROFILE},
        machines=[LineBox()],
        route_policy=lambda ctx: "workspace",
    )
    try:
        ws.create_session("s", profile="r")
        line = 'X=echo; "$X" hi'
        said = await ws.explain(line, "s")
        ran = await ws.shell(line, session_id="s")
        assert (ran.exit_code, ran.stdout) == (0, b"hi\n")
        assert said.exit_code == 0
        assert [c.exit_code for c in commands(said.node)] == [0] * len(
            commands(said.node)
        )
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line, outcome, count",
    [
        ("cd /data && echo hi | cat", Outcome.ALLOW, 3),
        ("cd /data && git push origin main", Outcome.ASK, 2),
    ],
)
async def test_explain_names_the_line_runtime_for_every_command_it_takes(
    line, outcome, count
):
    ws = Workspace(
        {"/data/": RAMVFS()},
        mode=MountMode.EXEC,
        profiles={"r": PROFILE},
        machines=[LineBox()],
    )
    try:
        ws.create_session("s", profile="r")
        said = await ws.explain(line, "s")
        machines = [c.machine for c in commands(said.node)]
        assert said.outcome == outcome
        assert machines == ["sandbox"] * count
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_path_the_pass_cannot_read_is_left_to_the_gate():
    # Read as typed in the cwd the pass last knew, `$F` and a relative
    # word after `cd "$d"` matched the rule's glob, refusing whole lines
    # that remove only an allowed file, and `.` read as a mount root. A
    # path a word names outright stays read though it is the lost cwd;
    # a grep pattern spelling that cwd names no path.
    sealed = {
        "commands": {
            "grep": {
                "decision": "deny",
                "reason": "sealed",
                "paths": ["/data/prod"],
            }
        }
    }
    ws = Workspace(
        {"/data/": RAMVFS()},
        mode=MountMode.EXEC,
        profiles={"r": PROFILE, "g": sealed},
    )
    try:
        ws.create_session("s", profile="r")
        ws.create_session("g", profile="g")
        ws.create_session("t")
        await ws.shell(
            "mkdir /data/prod; touch /data/x /data/w", session_id="t"
        )
        for session, line, code in (
            ("s", "cd /data/prod; F=/data/x; rm $F; echo ok", 0),
            ("s", 'cd /data/prod; d=/data; cd "$d" && rm w; echo ok', 0),
            ("s", 'd=/data; cd "$d" && rm /data/prod/y; echo ok', 1),
            (
                "s",
                'cd /data/prod; mkdir v; cd v; d=/data; cd "$d" && rm -r '
                "/data/prod/v; echo ok",
                1,
            ),
            (
                "g",
                'mkdir -p /data/q; cd /data/prod; d=/data/q; cd "$d" && '
                "grep -r -e /data/prod; echo ok",
                0,
            ),
            (
                "t",
                'cd /data; d=prod; cd "$d" && tar -cf /data/t.tar . && echo ok',
                0,
            ),
        ):
            said = await judged(ws, line, session)
            ran = await ws.shell(line, session_id=session)
            err = await ran.stderr_str()
            assert ran.exit_code == code, err
            assert ran.stdout == (b"" if code else b"ok\n")
            assert [(e.exit_code, e.stderr) for e in said if e.exit_code] == (
                [(code, err)] if code else []
            )
    finally:
        await ws.close()


class _AskRm(Policy):
    async def pre_command(self, ctx: CommandContext) -> Action | None:
        return Ask("sign-off") if ctx.command == "rm" else None


class _DenyRm(Policy):
    async def pre_command(self, ctx: CommandContext) -> Action | None:
        return Deny("no") if ctx.command == "rm" else None


class _Broken(Policy):
    async def pre_command(self, ctx: CommandContext) -> Action | None:
        raise RuntimeError("broken")


@pytest.mark.asyncio
async def test_explain_shows_every_policys_answer_in_chain_order():
    ws = Workspace(
        {"/data/": RAMVFS()},
        mode=MountMode.WRITE,
        policies=[_AskRm(), _DenyRm()],
    )
    try:
        said = await ws.explain("rm /data/x")
        [rm] = said.node.children
        assert isinstance(rm, CommandExplanation)
        # The Ask comes first and is still shown: no answer stops the
        # loop, and the Deny is what the line meets.
        assert rm.answers == (
            Ask("sign-off", policy="_AskRm"),
            Deny("no", policy="_DenyRm"),
        )
        # A policy's refusal is the command's: the line itself runs,
        # and exits as the refused command does.
        assert (rm.exit_code, rm.decision and rm.decision.reason) == (
            126,
            "no",
        )
        assert (said.outcome, said.reason, said.exit_code) == (
            Outcome.DENY,
            "no",
            126,
        )
        assert await Session(ws, None).explain.shell("rm /data/x") == said
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("whole_line", [False, True])
async def test_explanation_reports_answers_after_denial(
    whole_line, monkeypatch
):
    later: list[str] = []
    ask = _AskRm()
    original = ask.pre_command

    async def recorded(ctx):
        later.append(ctx.command)
        return await original(ctx)

    monkeypatch.setattr(ask, "pre_command", recorded)
    box = LineBox()
    ws = Workspace(
        {"/data/": RAMVFS()},
        mode=MountMode.EXEC if whole_line else MountMode.WRITE,
        policies=[_DenyRm(), ask],
        machines=[box] if whole_line else [],
    )
    try:
        line = "rm /data/x"
        [rm] = await judged(ws, line)
        assert rm.answers == (
            Deny("no", policy="_DenyRm"),
            Ask("sign-off", policy="_AskRm"),
        )
        assert later == ["rm"]
        later.clear()
        ran = await ws.shell(line)
        assert ran.decision is not None and ran.decision.reason == "no"
        assert later == []
        assert box.lines == []
        assert not ws.decisions.pending()
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_policy_that_fails_explains_as_a_deny():
    ws = Workspace(
        {"/data/": RAMVFS()}, mode=MountMode.WRITE, policies=[_Broken()]
    )
    try:
        said = await ws.explain("echo hi")
        ran = await ws.shell("echo hi")
        [echo] = said.node.children
        assert isinstance(echo, CommandExplanation)
        assert echo.decision is not None and ran.decision is not None
        assert (echo.outcome, echo.decision.kind) == (Outcome.DENY, "failed")
        assert (echo.exit_code, echo.stderr) == (
            ran.exit_code,
            await ran.stderr_str(),
        )
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_explain_reads_a_scope_that_spells_a_byte_past_utf8():
    # `env` runs printf as a scope of its own, spelled from the expanded
    # words, and `$'\xff'` expands to a byte no UTF-8 encodes.
    workspace = Workspace({"/data/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        said = await workspace.explain("env printf '%d\\n' $'\\x27\\xff'")
        (env,) = said.node.children
        (scope,) = env.children
        (printf,) = scope.children
        assert (said.exit_code, printf.command) == (0, "printf")
        assert printf.words[-1].text == "'\udcff"
    finally:
        await workspace.close()

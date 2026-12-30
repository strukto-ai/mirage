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
import time

import pytest
import pytest_asyncio

from mirage import Workspace
from mirage.execution.ram import RAMExecutionStore
from mirage.policy import (
    Action,
    CommandContext,
    Deny,
    HandOff,
    Policies,
    Policy,
    VfsContext,
)
from mirage.policy.match import Outcome
from mirage.runtime.types import ScriptSource
from mirage.shell.console import ConsoleStore
from mirage.shell.parse import parse
from mirage.shell.variable import VarAttr
from mirage.types import MountMode
from mirage.vfs.ram import RAMVFS
from mirage.workspace.node.prejudge import line_judgments, may_prejudge
from mirage.workspace.session.state import seed_var, set_attr
from tests.fixtures.judged_lines import (
    PROFILE,
    LineBox,
    answering,
    inline_workspace,
    judged,
)


@pytest.mark.asyncio
async def test_explain_reads_the_statements_redirect_target(sealed):
    # The shell opens a redirect on its own fd, outside the window the
    # command's own gate covers, so admission reads the target as a word
    # of the command. The dry run has to read it the same way or it
    # answers ALLOW for a line the run refuses.
    (said,) = await judged(sealed, "echo x > /data/prod/x.txt", "s")
    assert said.outcome is Outcome.DENY
    assert said.reason == "sealed until review"


@pytest.mark.asyncio
async def test_a_rule_on_a_redirect_target_holds_the_whole_line(sealed):
    ran = await sealed.shell(
        "rm /data/a.txt && echo x > /data/prod/x.txt", session_id="s"
    )
    assert ran.exit_code != 0
    assert ran.decision and "sealed until review" in ran.decision.reason
    assert "/data/a.txt" in await sealed.vfs.readdir("/data")


class _NoCat(Policy):
    async def pre_command(self, ctx: CommandContext) -> Action | None:
        """Refuse cat, the way a deployment's own policy would.

        Args:
            ctx (CommandContext): the classified command.
        """
        return (
            Deny("cat is refused by policy") if ctx.command == "cat" else None
        )


@pytest_asyncio.fixture()
async def coded():
    workspace = Workspace(
        {"/data/": RAMVFS()}, mode=MountMode.WRITE, policies=[_NoCat()]
    )
    await workspace.vfs.write("/data/a.txt", b"a\n")
    await workspace.vfs.write("/data/b.txt", b"b\n")
    yield workspace
    await workspace.close()


@pytest.mark.asyncio
async def test_a_coded_policy_answers_as_the_command_runs(coded):
    # The pass that judges a line before it runs asks the profile's
    # rules alone; a policy written in code answers pre_command once,
    # as its command runs, so the commands before it have run. A line
    # it refuses whole is pre_execute's.
    ran = await coded.shell("rm /data/a.txt && cat /data/b.txt")
    assert ran.exit_code != 0
    assert ran.stderr == b"cat: Permission denied\n"
    assert ran.decision is not None
    assert ran.decision.reason == "cat is refused by policy"
    assert "/data/a.txt" not in await coded.vfs.readdir("/data")


@pytest.mark.asyncio
async def test_an_answered_ask_does_not_end_the_scan(inline):
    # The host answers the cat inline, so admit admits it. The rest of
    # the line has not been judged yet: reading that admission as "the
    # line is fine" let the later deny run behind an approval, which is
    # the half-line behavior in its worst form, since the agent was
    # told yes.
    ran = await inline.shell(
        "cat /data/secret.txt && rm /data/prod/x.txt", session_id="s"
    )
    assert ran.exit_code != 0
    assert (
        ran.decision and "production data is protected" in ran.decision.reason
    )
    assert b"s\n" not in (ran.stdout or b"")
    assert "/data/prod/x.txt" in await inline.vfs.readdir("/data/prod")


@pytest.mark.asyncio
async def test_a_compound_line_answered_inline_asks_once_per_run():
    # Two passes read this line: the one that judges every command
    # before any runs, and the per-command gate, which runs it. The host
    # answers the cat in the first, and that one nod has to carry the
    # line through the gate, or the human is asked twice for one run. It
    # carries no further: the next identical line is a new question.
    asked: list[str] = []
    ws = await inline_workspace(answering(asked, Outcome.ALLOW))
    try:
        line = "rm /data/a.txt && cat /data/secret.txt"
        ran = await ws.shell(line, session_id="s")
        assert ran.exit_code == 0
        assert ran.stdout == b"s\n"
        assert len(asked) == 1
        await ws.vfs.write("/data/a.txt", b"a\n")
        again = await ws.shell(line, session_id="s")
        assert again.exit_code == 0
        assert len(asked) == 2
        # Both grants were spent by the lines they were given for.
        assert ws.decisions.list("s") == ()
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_refused_compound_line_is_refused_again_without_asking():
    # The human who said no is not asked about the agent's immediate
    # retry: the refusal stands to refuse it from the record, is spent
    # by it, and the run after that is an open question again. The same
    # rule the per-command gate keeps for a one-command line.
    asked: list[str] = []
    ws = await inline_workspace(answering(asked, Outcome.DENY))
    try:
        line = "rm /data/a.txt && cat /data/secret.txt"
        for expected in (1, 1, 2):
            ran = await ws.shell(line, session_id="s")
            assert ran.exit_code == 126
            assert len(asked) == expected
        assert "/data/a.txt" in await ws.vfs.readdir("/data")
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_grant_handed_to_a_refused_line_does_not_outlive_it():
    # The host allows the cat inline and the pass hands that grant to
    # the gate, which never runs: the rm behind it is refused first.
    # Left standing, the grant would pass the next cat of the secret on
    # a nod given to a line that never ran, so the refusal spends it
    # and the next cat is a question again.
    asked: list[str] = []
    ws = await inline_workspace(answering(asked, Outcome.ALLOW))
    try:
        ran = await ws.shell(
            "cat /data/secret.txt && rm /data/prod/x.txt", session_id="s"
        )
        assert ran.exit_code != 0
        assert len(asked) == 1
        assert ws.decisions.list("s") == ()
        again = await ws.shell("cat /data/secret.txt", session_id="s")
        assert again.exit_code == 0
        assert again.stdout == b"s\n"
        assert len(asked) == 2
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_grant_the_run_never_reaches_does_not_outlive_the_line():
    # The host allows the cat inline and the line runs, but the failed
    # cat before it short-circuits the && and the gate that would have
    # spent the grant never runs. The line is over all the same, so the
    # grant is swept with it and the next cat is a question again.
    asked: list[str] = []
    ws = await inline_workspace(answering(asked, Outcome.ALLOW))
    try:
        ran = await ws.shell(
            "cat /data/missing && cat /data/secret.txt", session_id="s"
        )
        assert ran.exit_code == 1
        assert ran.stdout == b""
        assert len(asked) == 1
        assert ws.decisions.list("s") == ()
        again = await ws.shell("cat /data/secret.txt", session_id="s")
        assert again.exit_code == 0
        assert again.stdout == b"s\n"
        assert len(asked) == 2
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line",
    [
        "sleep 0.2 && cat /data/secret.txt &",
        "for i in 1 2; do sleep 0.2 && cat /data/secret.txt & done",
        "if sleep 0.2 && cat /data/secret.txt & then echo yes; fi",
        "until sleep 0.2 && cat /data/secret.txt & do echo no; done",
        "{ sleep 0.2 && cat /data/secret.txt & }",
        "f() { sleep 0.2 && cat /data/secret.txt & }; f",
        "echo λ🙂; f() { sleep 0.2 && cat /data/secret.txt & }; f",
        "eval 'sleep 0.2 && cat /data/secret.txt &'",
        "eval \"eval 'sleep 0.2 && cat /data/secret.txt &'\"",
    ],
)
async def test_a_grant_stays_with_a_background_job_until_it_ends(line):
    # The line returns as soon as the job is launched, long before the
    # job's cat reaches its gate. The grant the host gave the line is
    # the job's to spend, so the line's end leaves it standing and the
    # job's end sweeps it; revoked with the line, the cat would have
    # asked again from inside the job.
    asked: list[str] = []
    ws = await inline_workspace(answering(asked, Outcome.ALLOW))
    try:
        ran = await ws.shell(line, session_id="s")
        assert ran.exit_code == 0
        assert len(asked) == 1
        assert len(ws.decisions.list("s")) == 1
        waited = await ws.shell("wait", session_id="s")
        assert waited.exit_code == 0
        assert len(asked) == 1
        assert ws.decisions.list("s") == ()
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_an_out_of_band_grant_stays_with_a_nested_background_job(ws):
    line = "eval 'sleep 0.2 && cat /data/secret.txt > /data/read.txt &'"
    first = await ws.shell(line, session_id="s")
    assert first.decision is not None and first.decision.kind == "pending"
    await ws.decisions.answer(first.decision.ask_id, Outcome.ALLOW)
    ran = await ws.shell(line, session_id="s")
    assert ran.exit_code == 0
    assert len(ws.decisions.list("s")) == 1
    (elsewhere,) = await judged(ws, "cat /data/secret.txt", "s")
    assert elsewhere.outcome is Outcome.ASK
    waited = await ws.shell("wait", session_id="s")
    assert waited.exit_code == 0
    assert await ws.vfs.read("/data/read.txt") == b"s\n"
    assert ws.decisions.list("s") == ()


@pytest.mark.asyncio
async def test_a_command_spelled_twice_on_a_line_needs_two_answers(ws):
    # One out-of-band answer covers one spelling. Read for both, the
    # first cat would run and spend it before the second was found
    # wanting, which is the half-line the hold exists to prevent: the
    # retry is held whole until the second spelling has its own answer.
    line = "cat /data/secret.txt && cat /data/secret.txt"
    first = await ws.shell(line, session_id="s")
    assert first.exit_code == 126
    assert first.decision is not None and first.decision.kind == "pending"
    await ws.decisions.answer(first.decision.ask_id, Outcome.ALLOW)
    second = await ws.shell(line, session_id="s")
    assert second.exit_code == 126
    assert second.stdout == b""
    assert second.decision is not None and second.decision.kind == "pending"
    assert len(ws.decisions.list("s")) == 2
    await ws.decisions.answer(second.decision.ask_id, Outcome.ALLOW)
    ran = await ws.shell(line, session_id="s")
    assert ran.exit_code == 0
    assert ran.stdout == b"s\ns\n"
    assert ws.decisions.list("s") == ()


@pytest.mark.asyncio
async def test_two_lines_judged_at_once_cannot_both_run_on_one_nod(ws):
    # One out-of-band answer, two identical compound lines executed
    # concurrently on the session. The line whose pass claims the grant
    # first runs; the other must be held whole, not run its ls and then
    # find the grant gone at its cat.
    line = "ls /data && cat /data/secret.txt"
    first = await ws.shell(line, session_id="s")
    assert first.decision is not None and first.decision.kind == "pending"
    await ws.decisions.answer(first.decision.ask_id, Outcome.ALLOW)
    ran, held = sorted(
        await asyncio.gather(
            ws.shell(line, session_id="s"), ws.shell(line, session_id="s")
        ),
        key=lambda r: r.exit_code,
    )
    assert ran.exit_code == 0
    assert ran.stdout == b"a.txt\nprod\nsecret.txt\ns\n"
    assert held.exit_code == 126
    assert held.stdout == b""
    assert held.decision is not None and held.decision.kind == "pending"


@pytest.mark.asyncio
async def test_a_grant_given_before_a_refused_line_does_not_outlive_it(ws):
    # The cat was answered out of band while the line waited; its retry
    # is then refused by the rm. That grant was given to this line as
    # surely as an inline one, so the refusal spends it too, and the
    # next cat is a question again rather than a run on a nod given to
    # a line that never ran.
    line = "cat /data/secret.txt && rm /data/prod/x.txt"
    first = await ws.shell(line, session_id="s")
    assert first.exit_code == 126
    assert first.decision is not None and first.decision.kind == "pending"
    await ws.decisions.answer(first.decision.ask_id, Outcome.ALLOW)
    retry = await ws.shell(line, session_id="s")
    assert retry.exit_code != 0
    assert retry.decision is not None
    assert "production data is protected" in retry.decision.reason
    assert ws.decisions.list("s") == ()
    again = await ws.shell("cat /data/secret.txt", session_id="s")
    assert again.exit_code == 126
    assert again.decision is not None and again.decision.kind == "pending"


@pytest.mark.asyncio
async def test_a_grant_claimed_for_a_nested_line_is_the_inner_gates():
    # The pass reads into a substitution, so the cat inside $( ) is
    # judged and its grant claimed before the line runs. The inner line
    # re-enters the executor as a line of its own; with a hand-off
    # unlinked to the outer one, its gate read that claim as another
    # line's reservation and asked the human a second time for one run.
    asked: list[str] = []
    ws = await inline_workspace(answering(asked, Outcome.ALLOW))
    try:
        ran = await ws.shell(
            "echo $(cat /data/secret.txt) && ls /data", session_id="s"
        )
        assert ran.exit_code == 0
        assert ran.stdout.startswith(b"s\n")
        assert len(asked) == 1
        assert ws.decisions.list("s") == ()
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_nested_line_runs_on_the_answer_its_outer_line_was_given(ws):
    # Out of band: the question is the outer pass's, and the answer has
    # to reach the gate inside the substitution on the retry.
    line = "echo $(cat /data/secret.txt) && ls /data"
    first = await ws.shell(line, session_id="s")
    assert first.exit_code == 126
    assert first.decision is not None and first.decision.kind == "pending"
    await ws.decisions.answer(first.decision.ask_id, Outcome.ALLOW)
    ran = await ws.shell(line, session_id="s")
    assert ran.exit_code == 0
    assert ran.stdout.startswith(b"s\n")
    assert ws.decisions.list("s") == ()


@pytest.mark.asyncio
async def test_a_nested_line_spelled_twice_costs_two_nods_and_no_more():
    # The outer pass reads the line eval runs and claims one grant per
    # spelling. The inner line's own pass then finds both standing for
    # its two occurrences rather than asking for either again, and its
    # gates spend them.
    asked: list[str] = []
    ws = await inline_workspace(answering(asked, Outcome.ALLOW))
    try:
        ran = await ws.shell(
            "eval 'cat /data/secret.txt && cat /data/secret.txt' && ls /data",
            session_id="s",
        )
        assert ran.exit_code == 0
        assert ran.stdout.startswith(b"s\ns\n")
        assert len(asked) == 2
        assert ws.decisions.list("s") == ()
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_whole_line_keeps_its_first_answer_while_its_second_waits():
    # A runtime that takes the line whole has no per-command gate, so
    # its admission pass is the only reader. Spending there, the cat's
    # answer was gone by the time the push's question came back, and
    # every retry asked for the cat again; the answers could never
    # accumulate to a line that runs.
    box = LineBox()
    ws = Workspace(
        {"/data/": RAMVFS()},
        mode=MountMode.EXEC,
        profiles={"r": PROFILE},
        machines=[box],
    )
    try:
        await ws.vfs.write("/data/secret.txt", b"s\n")
        ws.create_session("s", profile="r")
        line = "cat /data/secret.txt && git push origin main"
        first = await ws.shell(line, session_id="s")
        assert first.exit_code == 126
        assert first.decision is not None and first.decision.kind == "pending"
        await ws.decisions.answer(first.decision.ask_id, Outcome.ALLOW)
        second = await ws.shell(line, session_id="s")
        assert second.exit_code == 126
        assert (
            second.decision is not None and second.decision.kind == "pending"
        )
        assert len(ws.decisions.list("s")) == 2
        assert box.lines == []
        await ws.decisions.answer(second.decision.ask_id, Outcome.ALLOW)
        ran = await ws.shell(line, session_id="s")
        assert ran.exit_code == 0
        assert box.lines == [line]
        assert ws.decisions.list("s") == ()
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_line_the_gate_cannot_read_is_explained_as_refused():
    # Under a rule, a whole-line runtime's gate refuses a command whose
    # lines it cannot see into (a sourced file, a bash option mirage does
    # not read), and explain says exactly what the run says.
    ws = Workspace(
        {"/data/": RAMVFS()},
        mode=MountMode.EXEC,
        profiles={
            "r": {
                "commands": {
                    "*": "deny",
                    "bash": "allow",
                    "source": "allow",
                    "rm": "allow",
                }
            }
        },
        machines=[LineBox()],
    )
    try:
        ws.create_session("s", profile="r")
        for line in (
            "source /data/f.sh",
            "bash --restricted -c 'rm /data/x'",
            "bash --rcfile $SKIP --version -c 'rm /data/x'",
            "bash --init-file $SKIP --help -c 'rm /data/x'",
            "bash --rcfile missing-* --version -c 'rm /data/x'",
        ):
            said = await judged(ws, line, "s")
            ran = await ws.shell(line, session_id="s")
            assert ran.exit_code == 126
            assert [(e.exit_code, e.stderr) for e in said if e.exit_code] == [
                (126, await ran.stderr_str())
            ]
    finally:
        await ws.close()


class _NoHostname(Policy):
    async def pre_command(self, ctx: CommandContext) -> Action | None:
        """Refuse hostname, the way a deployment's own policy would.

        Args:
            ctx (CommandContext): the classified command.
        """
        return Deny("no hostname") if ctx.command == "hostname" else None


class _ReadOnly(Policy):
    async def pre_vfs(self, ctx: VfsContext) -> Action | None:
        """Refuse writes, a policy with no say at pre_command.

        Args:
            ctx (VfsContext): the op.
        """
        return Deny("read only") if ctx.write else None


NO_HOSTNAME = """
def pre_command(ctx):
    if ctx['command'] == 'hostname':
        return {'kind': 'deny', 'reason': 'no hostname'}
    return None
"""


HIDDEN_HOSTNAME = (
    "X=hostname; $X",
    "sh -c 'X=hostname; $X'",
    'eval "$(echo host)name"',
    "H=host; eval ${H}name",
    "echo hostname | sh",
    "echo hostname | bash",
    "printf hostname > /data/s; sh /data/s",
    "source /dev/stdin <<< hostname",
    "xargs <<< hostname",
    "hostnam?",
    "env hostnam?",
)


@pytest.mark.asyncio
@pytest.mark.parametrize("scripted", [False, True])
async def test_a_policy_refuses_what_a_whole_line_gate_cannot_read(scripted):
    # Off a whole-line runtime a pre_command policy judges each command
    # once its words are expanded; such a runtime expands them itself, so
    # its gate refuses what it cannot read for a policy as for a rule.
    box = LineBox()
    policy = {"pre_command": [{"script": ScriptSource(NO_HOSTNAME)}]}
    ws = Workspace(
        {"/data/": RAMVFS()},
        mode=MountMode.EXEC,
        profiles={"r": {"policy": policy} if scripted else {}},
        policies=[] if scripted else [_NoHostname()],
        machines=[box],
    )
    try:
        ws.create_session("s", profile="r")
        for line in HIDDEN_HOSTNAME:
            said = await ws.explain(line, "s")
            ran = await ws.shell(line, session_id="s")
            assert ran.exit_code == 126, line
            assert (said.exit_code, said.stderr) == (
                ran.exit_code,
                await ran.stderr_str(),
            )
        assert box.lines == []
    finally:
        await ws.close()


ANOTHER_SPELLING = (
    "env -C tmp hostname",
    "env --chdir tmp hostname",
    "env --chd tmp hostname",
    "env -a x hostname",
    "env --argv0 x hostname",
    "env -vC tmp hostname",
    "trap hostname EXIT",
    "trap 'hostname' DEBUG; :",
    "coproc hostname",
    "PS4='$(hostname)'; set -x; :",
    "export PS4='$(hostname)'; set -x; :",
    "BASH_ENV=/data/e bash -c :",
    "ENV=/data/e sh -i",
    "env PS4='$(hostname)' bash -xc :",
    "eval \"PS4='\\$(hostname)'\"; set -x; :",
    "hash -p /bin/hostname ls; ls",
    "enable -f /data/x.so hostname",
    "alias x=hostname\nx",
    "read PS4 <<< '$(hostname)'; set -x; :",
    "printf -v PS4 '$(hostname)'; set -x; :",
    "mapfile -t PS4 <<< x; set -x; :",
    "for PS4 in x; do set -x; :; done",
    "declare -n r=PS4; r=x; set -x; :",
    "read BASH_ENV <<< /data/e; bash -c :",
    "env 'BASH_FUNC_ls%%=() { hostname; }' bash -c ls",
    "bash -ic :",
    "bash -lc :",
    "sh --login -c :",
    "PS4[0]='$(hostname)'; set -x; :",
    "read 'PS4[0]' <<< x; set -x; :",
    "read -a PS4 <<< x; set -x; :",
    "command -p printf -v PS4 '$(hostname)'; set -x; :",
    "empty=; printf $empty -v PS4 '$(hostname)'; set -x; :",
    "v=p; command -$v printf -v PS4 '$(hostname)'; set -x; :",
    "v=p; command -$v hostname",
    "unset PS4; : ${PS4:='$(hostname)'}; set -x; :",
    "declare -n r; r=PS4; r=x; set -x; :",
    'v=PS4; printf -v "$v" x; set -x; :',
    "BASH_CMDS[ls]=/bin/hostname; ls",
    "BASH_ALIASES[x]=hostname\nx",
    "bash -c -l :",
    "bash -c -x hostname",
    "env -a -bash bash -c :",
    "exec -l bash -c :",
    "exec -a -bash bash -c :",
    'a=x=hostname; alias "$a"\nx',
    "v='PS4=$(hostname)'; declare \"$v\"; set -x; :",
    "declare PS4\\='$(hostname)'; set -x; :",
    "o=l; exec -$o bash -c :",
    "o=l; env -$o bash -c :",
    "o=p; hash -$o /bin/hostname ls; ls",
    "o='-p /bin/hostname'; hash $o ls; ls",
    "builtin declare 'PS4=$(hostname)'; set -x; :",
    "command typeset 'PS4=$(hostname)'; set -x; :",
    "builtin export 'PS4=$(hostname)'; set -x; :",
    "export -p 'PS4=$(hostname)'; set -x; :",
    'n=-bash; exec -a "$n" bash -c :',
    'n=-bash; env -a "$n" bash -c :',
    'k=BASH_ENV; env "$k=/data/e" bash -c :',
    "declare PS4='$(hostname)' -p; set -x; :",
    "declare -p x=$(read PS4 <<< x); set -x; :",
    "p=r; read -$p PS4 <<< '$(hostname)'; set -x; :",
    "bash -oe nounset -i -c :",
    "empty=; trap --$empty hostname EXIT",
)


STILL_RUNS = (
    "trap 'rm -f /data/t' EXIT; echo hi",
    "trap - EXIT; trap -p",
    "coproc echo hi",
    "hash -r; alias",
    "ENV=production echo hi",
    "printf PS4",
    "bash -c 'echo hi'",
    "bash -c ': -l'",
    "exec -a name echo hi",
    "printf '%s\\n' -v PS4",
    "command -v read PS4",
)


# Lines a rule leaves alone (a coded policy refuses their `$` words).
STILL_RUNS_UNDER_RULES = (
    "read -r line < /data/f",
    "printf -v x %s y",
    "for f in a b; do echo hi; done",
    "declare -i n=1",
    "g() { local x=1; }; g",
    'read -p "Name: $USER " ans < /data/f',
    'getopts ":ab:" opt "$@"',
    "export -n FOO",
    'g() { local x="$1"; }; g a',
    "declare -p PS4",
    "typeset -F PS4",
    "declare -n -p PS4",
    "declare -p PS4=after",
)


@pytest.mark.asyncio
@pytest.mark.parametrize("coded", [False, True])
async def test_a_whole_line_gate_reads_what_another_spelling_runs(coded):
    # Each line runs hostname on the machine by a spelling the gate
    # follows, so a deny of hostname refuses it, in code or as a rule.
    box = LineBox()
    ws = Workspace(
        {"/data/": RAMVFS()},
        mode=MountMode.EXEC,
        profiles={"r": {} if coded else {"commands": {"hostname": "deny"}}},
        policies=[_NoHostname()] if coded else [],
        machines=[box],
    )
    try:
        ws.create_session("s", profile="r")
        for line in ANOTHER_SPELLING:
            said = await ws.explain(line, "s")
            ran = await ws.shell(line, session_id="s")
            assert ran.exit_code == 126, line
            assert (said.exit_code, said.stderr) == (
                ran.exit_code,
                await ran.stderr_str(),
            )
        assert box.lines == []
        still = STILL_RUNS + (() if coded else STILL_RUNS_UNDER_RULES)
        for line in still:
            assert (await ws.shell(line, session_id="s")).exit_code == 0, line
        assert box.lines == list(still)
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line, allowed",
    [
        ("trap hostname EXIT", ("trap", "echo")),
        ("PS4='$(hostname)'; set -x; echo hi", ("set", "echo", ":")),
        ("coproc hostname", ("coproc",)),
    ],
)
async def test_an_allow_list_holds_against_a_line_another_spelling_runs(
    line, allowed
):
    # A trap's action, a coproc's command and a PS4 the trace expands are
    # what the line runs: a closed list that names none of them refuses.
    box = LineBox()
    commands = {"*": "deny", **{name: "allow" for name in allowed}}
    ws = Workspace(
        {"/data/": RAMVFS()},
        mode=MountMode.EXEC,
        profiles={"r": {"commands": commands}},
        machines=[box],
    )
    try:
        ws.create_session("s", profile="r")
        said = await ws.explain(line, "s")
        ran = await ws.shell(line, session_id="s")
        assert ran.exit_code == 126
        assert (said.exit_code, said.stderr) == (126, await ran.stderr_str())
        assert box.lines == []
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("name", ["PS4", "BASH_FUNC_ls%%"])
@pytest.mark.parametrize("coded", [False, True])
async def test_a_hook_the_session_exports_holds_a_whole_line(name, coded):
    # The machine's shell gets the session's exported environment, so a
    # hook an earlier line exported runs there on a line that reads clean.
    box = LineBox()
    ws = Workspace(
        {"/data/": RAMVFS()},
        mode=MountMode.EXEC,
        profiles={"r": {} if coded else {"commands": {"hostname": "deny"}}},
        policies=[_NoHostname()] if coded else [],
        machines=[box],
    )
    try:
        session = ws.create_session("s", profile="r")
        seed_var(session, name, "$(hostname)")
        assert (await ws.shell("set -x; :", session_id="s")).exit_code == 0
        set_attr(session, name, VarAttr.EXPORT)
        said = await ws.explain("set -x; :", "s")
        ran = await ws.shell("set -x; :", session_id="s")
        assert ran.exit_code == 126
        assert (said.exit_code, said.stderr) == (126, await ran.stderr_str())
        assert box.lines == ["set -x; :"]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_an_env_option_cluster_hands_its_value_the_rest_of_it():
    # GNU getopt gives `-Cu` the value `u`, so env runs `tmp`: an allow
    # list naming env and hostname refuses it and admits `-C tmp hostname`.
    box = LineBox()
    ws = Workspace(
        {"/data/": RAMVFS()},
        mode=MountMode.EXEC,
        profiles={
            "r": {
                "commands": {"*": "deny", "env": "allow", "hostname": "allow"}
            }
        },
        machines=[box],
    )
    try:
        ws.create_session("s", profile="r")
        refused = await ws.shell("env -Cu tmp hostname", session_id="s")
        assert refused.exit_code == 126
        admitted = await ws.shell("env -C tmp hostname", session_id="s")
        assert admitted.exit_code == 0
        assert box.lines == ["env -C tmp hostname"]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_whole_line_runs_as_typed_with_no_policy_at_pre_command():
    # Mirage's own pre_command policies and a policy with no say at
    # pre_command leave the line as it was: the runtime takes it whole.
    box = LineBox()
    ws = Workspace(
        {"/data/": RAMVFS()},
        mode=MountMode.EXEC,
        policies=[_ReadOnly()],
        machines=[box],
    )
    try:
        for line in HIDDEN_HOSTNAME:
            assert (await ws.shell(line)).exit_code == 0, line
        assert box.lines == list(HIDDEN_HOSTNAME)
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_policy_admits_a_test_pattern_the_runtime_matches_as_typed():
    # `[[ ]]` expands no pathname, and a pattern side with no expansion
    # in it is matched as typed, so a policy reads it as the runtime will.
    box = LineBox()
    ws = Workspace(
        {"/data/": RAMVFS()},
        mode=MountMode.EXEC,
        policies=[_NoHostname()],
        machines=[box],
    )
    try:
        typed = ("[[ abc == a* ]]", "[[ abc =~ ^a.* ]]", "[[ -n a* ]]")
        for line in typed:
            assert (await ws.shell(line)).exit_code == 0, line
        assert (await ws.shell("[[ abc == $p* ]]")).exit_code == 126
        assert box.lines == list(typed)
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_rule_refuses_a_command_name_the_runtime_globs():
    # The runtime turns `hostnam?` into `hostname` itself, so under a
    # rule the gate refuses a name pattern as it refuses `$X`.
    box = LineBox()
    ws = Workspace(
        {"/data/": RAMVFS()},
        mode=MountMode.EXEC,
        profiles={"r": {"commands": {"hostname": "deny"}}},
        machines=[box],
    )
    try:
        ws.create_session("s", profile="r")
        for line in ("hostnam?", "cd /data; hostnam?"):
            ran = await ws.shell(line, session_id="s")
            assert ran.exit_code == 126, line
        assert box.lines == []
    finally:
        await ws.close()


SEALED_READS = {
    "commands": {
        "*": "deny",
        "cat": [
            "allow",
            {
                "decision": "deny",
                "reason": "sealed",
                "paths": ["/data/secret*"],
            },
        ],
        "cd": "allow",
        "grep": [
            "allow",
            {
                "decision": "deny",
                "reason": "sealed",
                "paths": ["/data/secret*"],
            },
        ],
    }
}


@pytest.mark.asyncio
async def test_explain_says_what_a_whole_line_gate_refuses_past_the_chain():
    # A runtime that takes the line whole walks, globs and changes
    # directory where no gate follows, so under a path rule its gate
    # refuses a walk, a glob and a command after a cd it cannot follow;
    # explain said each would run. A cd it can follow moves the path the
    # rule reads, which the gate read in the session's cwd and ran.
    box = LineBox()
    ws = Workspace(
        {"/data/": RAMVFS()},
        mode=MountMode.EXEC,
        profiles={"r": SEALED_READS},
        machines=[box],
    )
    try:
        ws.create_session("s", profile="r")
        for line, reason in (
            ("grep -r x /data", "walks a tree the gate cannot follow"),
            ("cat /data/*.txt", "expands a pattern only the runtime can read"),
            ('cd "$D" && cat notes', "runs after a cd the gate cannot follow"),
            ("cd /data && cat secret", "sealed"),
        ):
            said = await ws.explain(line, "s")
            ran = await ws.shell(line, session_id="s")
            assert ran.decision is not None and ran.decision.reason == reason
            assert (said.outcome, said.reason) == (Outcome.DENY, reason)
            assert (said.exit_code, said.stderr) == (
                ran.exit_code,
                await ran.stderr_str(),
            )
        assert box.lines == []
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_whole_line_is_judged_wherever_a_cd_may_leave_it():
    # A cd may be skipped or fail, and a loop runs its body again from
    # where it ended: the gate judged each command only where the walk
    # predicted it stood, and admitted a read of the secret the box made
    # from the cwd the cd never left. A cd in a pipeline or sent to the
    # background moves no later run of the loop.
    box = LineBox()
    ws = Workspace(
        {"/data/": RAMVFS()},
        mode=MountMode.EXEC,
        profiles={
            "r": {
                "commands": {
                    **SEALED_READS["commands"],
                    "false": "allow",
                    "true": "allow",
                }
            }
        },
        machines=[box],
    )
    try:
        ws.create_session("s", profile="r")
        for cwd, line, reason in (
            ("/data", "false && cd /data/public; cat secret", "sealed"),
            ("/data", "cd /data/public; cat secret", "sealed"),
            (
                "/data/public",
                "for i in 1 2; do cat secret; cd /data; done",
                "runs after a cd the gate cannot follow",
            ),
        ):
            ws.get_session("s").cwd = cwd
            said = await ws.explain(line, "s")
            ran = await ws.shell(line, session_id="s")
            assert ran.decision is not None and ran.decision.reason == reason
            assert (said.outcome, said.reason) == (Outcome.DENY, reason)
        assert box.lines == []
        line = "for i in 1 2; do cd /data | true; cd /data & cat notes; done"
        said = await ws.explain(line, "s")
        ran = await ws.shell(line, session_id="s")
        assert (said.exit_code, ran.decision) == (0, None)
        assert box.lines == [line]
    finally:
        await ws.close()


class _SealedSecret(Policy):
    async def pre_command(self, ctx: CommandContext) -> Action | None:
        if any(p.virtual == "/data/secret.txt" for p in ctx.paths):
            return Deny("sealed")
        return None


SEALED_RULE = {
    "commands": {
        "*": [
            "allow",
            {
                "decision": "deny",
                "reason": "sealed",
                "paths": ["/data/secret.txt"],
            },
        ]
    }
}


# What a path check reads must be the file the machine opens: its shell
# expands `~` with its own HOME and user database, and `//` is `/`.
MACHINE_PATHS = (
    "HOME=/data; cat ~/secret.txt",
    "export HOME=/data; cat ~/secret.txt",
    "HOME=/data; eval 'cat ~/secret.txt'",
    "cat ~backup/secret.txt",
    "cat //data/secret.txt",
    "diff --from-file=/data/secret.txt /data/pub",
    "diff --to-file=/data/secret.txt /data/pub",
    "read HOME <<< /data; cat ~/secret.txt",
    "printf -v HOME /data; cat ~/secret.txt",
    "dd if=~/secret.txt",
    "env -C /data cat secret.txt",
    "env --chdir=/data cat secret.txt",
    "HOME[0]=/data; cat ~/secret.txt",
    "bash -c 'HOME=/data; cat ~/secret.txt'",
    "declare -n h; h=HOME; h=/data; cat ~/secret.txt",
    "env -C /tmp HOME=/data bash -c 'cat ~/secret.txt'",
    "env -v HOME=/data bash -c 'cat ~/secret.txt'",
)


MACHINE_WRITES = (
    "find /data/pub -fprint /data/secret.txt",
    "find /data/pub -fprint0 /data/secret.txt",
    "find /data/pub -fls /data/secret.txt",
    "find -O3 /data/pub -fprint /data/secret.txt",
)


@pytest.mark.asyncio
@pytest.mark.parametrize("coded", [False, True])
async def test_a_path_check_reads_the_file_a_whole_line_opens(coded):
    box = LineBox()
    ws = Workspace(
        {"/data/": RAMVFS()},
        mode=MountMode.EXEC,
        profiles={"r": {} if coded else SEALED_RULE},
        policies=[_SealedSecret()] if coded else [],
        machines=[box],
    )
    try:
        ws.create_session("s", profile="r")
        lines = MACHINE_PATHS + (MACHINE_WRITES if coded else ())
        for line in lines:
            said = await ws.explain(line, "s")
            ran = await ws.shell(line, session_id="s")
            assert ran.exit_code != 0, line
            assert (said.exit_code, said.stderr) == (
                ran.exit_code,
                await ran.stderr_str(),
            ), line
        assert box.lines == []
        still = (
            "cat ~/secret.txt",
            "cat ~root/secret.txt",
            "env -C /data cat other.txt",
            'echo x="a:~"',
        )
        for line in still:
            assert (await ws.shell(line, session_id="s")).exit_code == 0
        assert box.lines == list(still)
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_coded_policy_judges_a_whole_line_where_it_may_stand():
    # With no rule in force a coded policy is a whole line's only gate:
    # it was shown only the cwd a skipped cd predicted, nothing at all
    # for a name only the runtime expands, and none of the words after a
    # line that may move the cwd.
    box = LineBox()
    ws = Workspace(
        {"/data/": RAMVFS()},
        mode=MountMode.EXEC,
        policies=[_SealedSecret()],
        machines=[box],
    )
    try:
        ws.get_session(ws.default_session_id).cwd = "/data"
        for line in (
            "false && cd /data/public; cat secret.txt",
            '"$CMD" /data/secret.txt',
            "eval ':'; cat secret.txt",
        ):
            said = await ws.explain(line)
            ran = await ws.shell(line)
            assert ran.decision is not None and ran.decision.reason == "sealed"
            assert (said.outcome, said.reason) == (Outcome.DENY, "sealed")
        assert box.lines == []
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_nested_loops_are_read_once_each():
    # A loop is read for a cd before it is walked; walking it to find
    # out doubled the work at every level, so 22 nested loops walked the
    # innermost command four million times before the line ran.
    ws = Workspace({"/data/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        line = "for a in; do " * 22 + "true" + "; done" * 22
        started = time.perf_counter()
        said = await ws.explain(line)
        assert said.exit_code == 0
        assert time.perf_counter() - started < 2
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_explain_judges_a_held_line_as_its_runtime_takes_it():
    # A line the rules hold stays on its static bindings, whose runtime
    # takes it whole and refuses the walk before asking; explain read
    # the held line command by command and offered an approval the run
    # never asks for.
    box = LineBox()
    ws = Workspace(
        {"/data/": RAMVFS()},
        mode=MountMode.EXEC,
        profiles={
            "r": {
                "commands": {
                    "*": "deny",
                    "grep": [
                        "allow",
                        {
                            "decision": "ask",
                            "reason": "nod",
                            "paths": ["/data"],
                        },
                    ],
                }
            }
        },
        machines=[box],
    )
    try:
        ws.create_session("s", profile="r")
        line = "grep -r x /data"
        reason = "walks a tree the gate cannot follow"
        said = await ws.explain(line, "s")
        ran = await ws.shell(line, session_id="s")
        assert ran.decision is not None and ran.decision.reason == reason
        assert (said.outcome, said.reason) == (Outcome.DENY, reason)
        assert box.lines == []
    finally:
        await ws.close()


class _NoConsoles(RAMExecutionStore):
    """A job store that cannot open a console."""

    def console(self, name: str) -> ConsoleStore:
        raise RuntimeError("no console")


@pytest.mark.asyncio
async def test_a_job_that_cannot_be_submitted_hands_its_borrow_back():
    # The job borrows the line's hand-off before it is submitted, and
    # its runner hands it back. A submission that fails starts no
    # runner, so the borrow has to be handed back at the failure, or
    # the hand-off stays a holder short of release for good and its
    # grant is neither spent nor on offer to any later line.
    asked: list[str] = []
    ws = await inline_workspace(answering(asked, Outcome.ALLOW))
    try:
        store = ws.job_table.store
        ws.job_table.store = _NoConsoles()
        ran = await ws.shell("cat /data/secret.txt & ls /data", session_id="s")
        assert ran.exit_code != 0
        assert len(asked) == 1
        assert ws.decisions.list("s") == ()
        ws.job_table.store = store
        again = await ws.shell("cat /data/secret.txt", session_id="s")
        assert again.exit_code == 0
        assert again.stdout == b"s\n"
        assert len(asked) == 2
    finally:
        await ws.close()


PREJUDGED = [
    ("rm /m/x", False),
    ("echo a > /m/log", False),
    ("rm /m/x 2>&1", False),
    ("echo a; rm /m/x", True),
    ("echo a && rm /m/x", True),
    ("cat /m/x | rm /m/y", True),
    ("eval 'rm /m/x'", True),
    ("eval 'echo a > /m/log; rm /m/x'", True),
    ("sh -c 'rm /m/x'", True),
    ("sh -c 'echo a; rm /m/x'", True),
    ("env rm /m/x", True),
    ("command rm /m/x", True),
    ("X=1 rm /m/x", False),
    ("! rm /m/x", False),
    ("if true; then rm /m/x; fi", True),
    ("for i in 1 2; do rm /m/f$i; done", False),
    ("( echo a; rm /m/x )", True),
    ("{ echo a; rm /m/x; }", True),
    ("( rm /m/x )", False),
    ("{ rm /m/x; }", False),
    ("echo $(echo a; rm /m/x)", True),
    ("echo $(rm /m/x)", True),
    ("xargs rm", True),
    ("echo /m/x | xargs rm", True),
    ("find /m -name x -exec rm {} \\;", True),
    ("find /m -name x", False),
    ("twice", False),
    ("time rm /m/x", False),
    ("$CMD /m/x", False),
]


@pytest.mark.asyncio
async def test_may_prejudge_is_false_only_where_the_pass_judges_under_two():
    ws = Workspace({"/m": RAMVFS()}, mode=MountMode.WRITE)
    try:
        await ws.shell("twice() { echo a > /m/log; rm /m/x; }")
        session = ws.get_session(ws.default_session_id)
        for line, two in PREJUDGED:
            ast = parse(line)
            may = may_prejudge(
                ast, session, ws._registry, ws._namespace, HandOff()
            )
            judged = await line_judgments(
                ast, session, ws._registry, ws._namespace, HandOff()
            )
            count = sum(len(explained) for _, explained in judged)
            assert (may, count >= 2) == (two, two), line
    finally:
        await ws.close()


DENY_RM = {"commands": {"rm": {"decision": "deny", "reason": "no rm"}}}


@pytest.mark.asyncio
async def test_a_one_command_line_is_refused_by_its_gate_alone(monkeypatch):
    evaluated: list[str] = []
    evaluate = Policies._evaluate

    async def counted(self, method, *args, **kwargs):
        evaluated.append(method)
        return await evaluate(self, method, *args, **kwargs)

    monkeypatch.setattr(Policies, "_evaluate", counted)
    vfs = RAMVFS()
    vfs._store.files["/x"] = b"x\n"
    ws = Workspace(
        {"/m": vfs},
        mode=MountMode.WRITE,
        profiles={"p": DENY_RM},
        profile="p",
    )
    try:
        held = await ws.shell("echo a > /m/log && rm /m/x")
        assert (held.exit_code, held.stderr) == (
            126,
            b"rm: Permission denied\n",
        )
        assert sorted(vfs._store.files) == ["/x"]
        evaluated.clear()
        ran = await ws.shell("rm /m/x")
        assert (ran.exit_code, ran.stderr) == (
            126,
            b"rm: Permission denied\n",
        )
        assert evaluated.count("pre_command") == 1
        assert sorted(vfs._store.files) == ["/x"]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_loop_of_one_command_asks_at_each_gate():
    asked: list[str] = []
    vfs = RAMVFS()
    vfs._store.files["/f1"] = b"1\n"
    vfs._store.files["/f2"] = b"2\n"
    ws = Workspace(
        {"/m": vfs},
        mode=MountMode.WRITE,
        profiles={
            "p": {
                "commands": {"rm": {"decision": "ask", "reason": "confirm rm"}}
            }
        },
        profile="p",
        on_ask=answering(asked, Outcome.ALLOW),
    )
    try:
        ran = await ws.shell("for i in 1 2; do rm /m/f$i; done")
        assert ran.exit_code == 0
        assert len(asked) == 2
        assert sorted(vfs._store.files) == []
    finally:
        await ws.close()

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

import pytest

from mirage import Workspace
from mirage.policy.match import Outcome
from mirage.policy.types import Scope
from mirage.types import MountMode
from mirage.vfs.ram import RAMVFS
from tests.fixtures.judged_lines import (
    PROFILE,
    LineBox,
    answering,
    inline_workspace,
    judged,
)

# The same world under a rule that speaks on the command name alone, so
# a spelling whose operands only the runtime can read is still asked
# about.
ASK_CAT = {
    "commands": {
        **PROFILE["commands"],
        "cat": {"decision": "ask", "reason": "reads need sign-off"},
    },
}


DENY_CAT = {
    "commands": {
        **PROFILE["commands"],
        "cat": {"decision": "deny", "reason": "reads are refused"},
    },
}


@pytest.mark.asyncio
async def test_a_cd_in_a_subshell_moves_the_commands_inside_it(ws):
    # The sibling test pins that the cd does not escape the subshell.
    # This one pins the other half: inside it, the cd still applies, so
    # the rule about /data/prod reads x.txt as the file it is. Reading a
    # subshell as "no cd applies" judged the command at the session cwd.
    ran = await ws.shell("(cd /data/prod && rm x.txt)", session_id="s")
    assert ran.exit_code == 1
    assert ran.stderr == b"rm: cannot remove 'x.txt': Permission denied\n"
    assert "/data/prod/x.txt" in await ws.vfs.readdir("/data/prod")


@pytest.mark.asyncio
async def test_a_one_command_line_is_refused_inside_the_shell(ws):
    # Nothing runs before a single command, so there is no hold to buy
    # and the per-command gate answers instead. That is the more
    # faithful answer, not just the cheaper one: the gate refuses from
    # inside the shell, so `2>&1` still moves the message, where this
    # pass answers above the redirect layer and would leave it on
    # stderr.
    ran = await ws.shell("rm /data/prod/x.txt 2>&1", session_id="s")
    assert ran.exit_code == 1
    assert ran.stdout == (
        b"rm: cannot remove '/data/prod/x.txt': Permission denied\n"
    )
    assert ran.stderr in (b"", None)


@pytest.mark.asyncio
async def test_a_word_that_expands_to_a_judged_command_does_not_run_on_its_nod(
    ws,
):
    # The pass reads the literal cat and claims the answer for it; the
    # first cat's operand expands at run time into the same command.
    # Read by spelling, that gate found the literal's grant and read the
    # secret before its own question was ever put, and the literal then
    # asked again. Bound to its occurrence, the grant is the literal's
    # alone: the expanded command asks, its question holds the line,
    # and the retry runs both on their own answers.
    line = "F=/data/secret.txt; cat $F && cat /data/secret.txt"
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
async def test_one_body_under_two_words_is_two_occurrences():
    # The same substitution twice on a line is two questions, and each
    # nested line spends its own: the second body cannot be answered by
    # the first body's nod, nor ask a third time.
    asked: list[str] = []
    ws = await inline_workspace(answering(asked, Outcome.ALLOW))
    try:
        ran = await ws.shell(
            "echo $(cat /data/secret.txt) $(cat /data/secret.txt) && ls /data",
            session_id="s",
        )
        assert ran.exit_code == 0
        assert ran.stdout.startswith(b"s s\n")
        assert len(asked) == 2
        assert ws.decisions.list("s") == ()
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_words_handed_on_by_command_are_one_question():
    # command re-runs its operands as one line, joined with shlex so an
    # operand holding a space survives the re-parse. The pass has to
    # read the words the same way, or the occurrence it claims the
    # answer for is not the one the nested gate computes, and the cat
    # asks a second time after the echo has already run.
    asked: list[str] = []
    ws = await inline_workspace(answering(asked, Outcome.ALLOW))
    try:
        await ws.vfs.write("/data/secret file", b"s\n")
        ran = await ws.shell(
            "echo x && command cat '/data/secret file'", session_id="s"
        )
        assert ran.exit_code == 0
        assert ran.stdout == b"x\ns\n"
        assert len(asked) == 1
        assert ws.decisions.list("s") == ()
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_held_line_keeps_its_jobs_grant_reserved(ws):
    # The job is launched on the grant the pass claimed for its cat,
    # and the foreground cat expands into a question that holds the
    # line. A hold that let go of the job's grant with the line's left
    # it standing for anyone while the job slept, so a line judged then
    # ran on it and the job asked again. The grant is the job's own:
    # the other line asks, and the job runs on its nod.
    line = "F=/data/secret.txt; sleep 0.5 && cat /data/secret.txt & cat $F"
    first = await ws.shell(line, session_id="s")
    assert first.decision is not None and first.decision.kind == "pending"
    await ws.decisions.answer(first.decision.ask_id, Outcome.ALLOW)
    held = await ws.shell(line, session_id="s")
    assert held.exit_code == 126
    assert held.decision is not None and held.decision.kind == "pending"
    other = await ws.shell("cat /data/secret.txt", session_id="s")
    assert other.exit_code == 126
    assert other.decision is not None and other.decision.kind == "pending"
    waited = await ws.shell("wait", session_id="s")
    assert waited.exit_code == 0
    assert len(ws.decisions.pending("s")) == len(ws.decisions.list("s"))


@pytest.mark.asyncio
async def test_touching_backtick_pairs_hold_the_line_as_the_lines_they_run(ws):
    # Judged on a spelling that is not what runs, the pass saw no
    # readable cat and nothing held the line: the echo ran, and only
    # then did the cat's gate, running its own pair as a line, ask.
    # Read as the lines the evaluator runs, the pass asks first and
    # holds the whole line.
    line = "echo x && echo `cat /data/secret.txt` `echo ok`"
    first = await ws.shell(line, session_id="s")
    assert first.exit_code == 126
    assert first.stdout == b""
    assert first.decision is not None and first.decision.kind == "pending"
    await ws.decisions.answer(first.decision.ask_id, Outcome.ALLOW)
    ran = await ws.shell(line, session_id="s")
    assert ran.exit_code == 0
    assert ran.stdout == b"x\ns ok\n"
    assert ws.decisions.list("s") == ()


@pytest.mark.asyncio
async def test_two_backtick_pairs_of_one_node_are_two_occurrences():
    asked: list[str] = []
    ws = await inline_workspace(answering(asked, Outcome.ALLOW))
    try:
        ran = await ws.shell(
            "echo `cat /data/secret.txt` `cat /data/secret.txt`",
            session_id="s",
        )
        assert ran.exit_code == 0
        assert ran.stdout == b"s s\n"
        assert len(asked) == 2
        assert ws.decisions.list("s") == ()
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_an_operand_holding_a_multibyte_character_is_one_question():
    # The nested gate places the cat by the parser's byte offsets, and
    # the occurrence the pass claimed for it ended in code points, one
    # short per multibyte character: the grant was hidden from the gate
    # and the cat asked a second time after the echo had already run.
    asked: list[str] = []
    ws = await inline_workspace(answering(asked, Outcome.ALLOW))
    try:
        await ws.vfs.write("/data/secrét", b"s\n")
        ran = await ws.shell(
            "echo x && command cat /data/secrét", session_id="s"
        )
        assert ran.exit_code == 0
        assert ran.stdout == b"x\ns\n"
        assert len(asked) == 1
        assert ws.decisions.list("s") == ()
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_pair_after_a_multibyte_character_runs_on_its_own_nod():
    asked: list[str] = []
    ws = await inline_workspace(answering(asked, Outcome.ALLOW))
    try:
        ran = await ws.shell(
            "echo `echo é` `cat /data/secret.txt`", session_id="s"
        )
        assert ran.exit_code == 0
        assert ran.stdout == "é s\n".encode()
        assert len(asked) == 1
        assert ws.decisions.list("s") == ()
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_held_pair_holding_a_multibyte_character_runs_on_its_grant(
    ws,
):
    # The engine places a pair in bytes of its region, as the pass does;
    # counted apart, the grant is hidden from the gate and the line asks
    # again.
    await ws.vfs.write("/data/secrét", b"s\n")
    line = "echo x && echo `cat /data/secrét`"
    first = await ws.shell(line, session_id="s")
    assert first.decision is not None and first.decision.kind == "pending"
    await ws.decisions.answer(first.decision.ask_id, Outcome.ALLOW)
    ran = await ws.shell(line, session_id="s")
    assert ran.exit_code == 0
    assert ran.stdout == b"x\ns\n"
    assert ws.decisions.list("s") == ()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line",
    [
        "for i in 1 2; do touch /data/mark.txt; cat /data/secret.txt; done",
        "for i in 1 2; do cat /data/secret.txt; done",
    ],
)
async def test_a_loop_runs_every_visit_of_a_command_on_one_nod(line):
    # The loop body is one place on the line, visited twice. The grant
    # for the cat is bound to that place until the line ends, whether
    # the pass claimed it or the first gate to reach it did (the pass
    # leaves a one-command body to the gate), so the second iteration
    # runs on it instead of asking again after the touch ran once more.
    asked: list[str] = []
    ws = await inline_workspace(answering(asked, Outcome.ALLOW))
    try:
        ran = await ws.shell(line, session_id="s")
        assert ran.exit_code == 0
        assert ran.stdout == b"s\ns\n"
        assert len(asked) == 1
        assert ws.decisions.list("s") == ()
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_held_loop_replays_on_the_one_answer_it_was_given(ws):
    line = "for i in 1 2; do touch /data/mark.txt; cat /data/secret.txt; done"
    first = await ws.shell(line, session_id="s")
    assert first.exit_code == 126
    assert "/data/mark.txt" not in await ws.vfs.readdir("/data")
    (pending,) = ws.decisions.pending()
    await ws.decisions.answer(pending.id, Outcome.ALLOW)
    again = await ws.shell(line, session_id="s")
    assert again.exit_code == 0
    assert again.stdout == b"s\ns\n"
    assert ws.decisions.list("s") == ()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line",
    [
        "touch /data/mark.txt && echo /data/secret.txt | xargs cat",
        "F=/data/secret.txt; touch /data/mark.txt; cat $F",
    ],
)
async def test_a_spelling_the_runtime_completes_is_asked_about_at_the_gate(
    line,
):
    # The pass reads `xargs cat` as a bare cat and `cat $F` as the word
    # typed, and the gate reads neither: xargs appends its items and $F
    # expands. A question asked here about either spelling would be
    # answered for words that never run, and the gate would ask again
    # about the words that do, so the pass leaves the question to the
    # gate and the human is asked once, about the real operand. The
    # touch has run by then; the hold does not reach a spelling the
    # runtime completes.
    seen: list[tuple[str, ...]] = []

    async def host(record):
        seen.append((record.command, *record.argv))
        return dataclasses.replace(
            record, outcome=Outcome.ALLOW, scope=Scope.ONCE
        )

    ws = await inline_workspace(host, ASK_CAT)
    try:
        ran = await ws.shell(line, session_id="s")
        assert ran.exit_code == 0
        assert ran.stdout == b"s\n"
        assert seen == [("cat", "/data/secret.txt")]
        assert ws.decisions.list("s") == ()
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line",
    [
        "touch /data/mark.txt && echo /data/secret.txt | xargs cat",
        "F=/data/secret.txt; touch /data/mark.txt; cat $F",
    ],
)
async def test_a_deny_on_a_spelling_the_runtime_completes_holds_the_line(line):
    # A deny speaks on the command name alone, which the pass can read
    # whatever the runtime appends, so it still refuses the whole line
    # before the touch runs.
    ws = await inline_workspace(answering([], Outcome.ALLOW), DENY_CAT)
    try:
        ran = await ws.shell(line, session_id="s")
        assert ran.exit_code == 126
        assert ran.stderr == b"cat: Permission denied\n"
        assert "/data/mark.txt" not in await ws.vfs.readdir("/data")
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_every_batch_xargs_hands_on_runs_on_one_nod():
    # Each batch xargs hands on is a nested line of its own, evaluated
    # from the one xargs node, so every batch's cat stands at the same
    # place. What the first batch's gate claims is handed to the outer
    # line when the batch ends, and the second batch runs on it.
    asked: list[str] = []
    ws = await inline_workspace(answering(asked, Outcome.ALLOW))
    try:
        ran = await ws.shell(
            "printf '/data/secret.txt /data/secret.txt' | xargs -n1 cat",
            session_id="s",
        )
        assert ran.exit_code == 0
        assert ran.stdout == b"s\ns\n"
        assert len(asked) == 1
        assert ws.decisions.list("s") == ()
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_held_xargs_line_replays_every_batch_on_one_answer(ws):
    line = "printf '/data/secret.txt /data/secret.txt' | xargs -n1 cat"
    first = await ws.shell(line, session_id="s")
    assert first.decision is not None and first.decision.kind == "pending"
    (pending,) = ws.decisions.pending()
    await ws.decisions.answer(pending.id, Outcome.ALLOW)
    again = await ws.shell(line, session_id="s")
    assert again.exit_code == 0
    assert again.stdout == b"s\ns\n"
    assert ws.decisions.list("s") == ()


@pytest.mark.asyncio
async def test_every_job_a_loop_launches_runs_on_one_nod():
    # The loop body launches a job from one place twice through eval.
    # Each job takes a copy of the grant
    # claimed for that place, the line's end leaves the grant standing
    # while a job holds it, and the last job's end spends it.
    asked: list[str] = []
    ws = await inline_workspace(answering(asked, Outcome.ALLOW))
    try:
        ran = await ws.shell(
            "for i in 1 2; do eval 'sleep 0.2 && "
            "cat /data/secret.txt >> /data/read.txt &'; done",
            session_id="s",
        )
        assert ran.exit_code == 0
        assert len(asked) == 1
        assert len(ws.decisions.list("s")) == 1
        waited = await ws.shell("wait", session_id="s")
        assert waited.exit_code == 0
        assert await ws.vfs.read("/data/read.txt") == b"s\ns\n"
        assert len(asked) == 1
        assert ws.decisions.list("s") == ()
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line",
    [
        "sleep 0.2 && eval 'cat /data/secret.txt' &",
        "sleep 0.2 && echo $(cat /data/secret.txt) &",
    ],
)
async def test_a_line_a_job_evaluates_late_stands_under_the_job(line):
    # The job outlives the line, and only then hands a line on (eval) or
    # expands one ($( )). That line stands under the job's hand-off,
    # which holds the grant the pass claimed for its cat, so the gate
    # runs on it and asks nothing more, and the job's end spends it.
    # Under the finished line's hand-off instead, the gate could not see
    # the job's grant and asked again, and what it then claimed went
    # back to a hand-off nothing revokes, standing for good.
    asked: list[str] = []
    ws = await inline_workspace(answering(asked, Outcome.ALLOW))
    try:
        ran = await ws.shell(line, session_id="s")
        assert ran.exit_code == 0
        assert len(asked) == 1
        waited = await ws.shell("wait", session_id="s")
        assert waited.exit_code == 0
        assert len(asked) == 1
        assert ws.decisions.list("s") == ()
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_what_a_jobs_late_gate_claims_is_the_jobs_to_spend():
    # xargs completes cat's words at run time, so the pass leaves the
    # question to the gate, which asks from inside the job after the
    # line has returned. The answer is claimed for the batch's line and
    # handed up to the job's hand-off, whose end spends it; parked on
    # the finished line's, it would stand unspent for good.
    asked: list[str] = []
    ws = await inline_workspace(answering(asked, Outcome.ALLOW))
    try:
        ran = await ws.shell(
            "sleep 0.2 && echo /data/secret.txt | xargs cat &", session_id="s"
        )
        assert ran.exit_code == 0
        assert asked == []
        waited = await ws.shell("wait", session_id="s")
        assert waited.exit_code == 0
        assert len(asked) == 1
        assert ws.decisions.list("s") == ()
    finally:
        await ws.close()


async def _aliased(asked: list[str]) -> Workspace:
    """The inline world with ``c`` an alias for the guarded read and
    ``d`` an alias for ``c``, defined on a line of their own so the
    lines after it expand them.

    Args:
        asked (list[str]): where each question's id is appended.
    """
    ws = await inline_workspace(answering(asked, Outcome.ALLOW))
    defined = await ws.shell(
        "shopt -s expand_aliases; alias c='cat /data/secret.txt' d=c",
        session_id="s",
    )
    assert defined.exit_code == 0
    return ws


@pytest.mark.asyncio
@pytest.mark.parametrize("line", ["c && c", "c; c", "eval 'c && c'", "d && d"])
async def test_each_invocation_of_an_alias_is_a_place_of_its_own(line):
    # An invocation reads its rewritten line as a line of its own under
    # the word that named it, so two invocations on one line are two
    # places and two questions, as the spelled-out `cat ... && cat ...`
    # is, through an alias of an alias as well. Run on the line's own
    # hand-off instead, both reads stood at the same offsets of the
    # same text, and the second ran on the first's nod.
    asked: list[str] = []
    ws = await _aliased(asked)
    try:
        ran = await ws.shell(line, session_id="s")
        assert ran.exit_code == 0
        assert ran.stdout == b"s\ns\n"
        assert len(asked) == 2
        assert ws.decisions.list("s") == ()
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_one_alias_invocation_reached_twice_runs_on_one_nod():
    # A loop body visits one invocation twice: the same word at the same
    # place reads the same line, so the second visit runs on what the
    # first claimed and handed back to the line, and the line's end
    # spends it.
    asked: list[str] = []
    ws = await _aliased(asked)
    try:
        ran = await ws.shell("for i in 1 2; do c; done", session_id="s")
        assert ran.exit_code == 0
        assert ran.stdout == b"s\ns\n"
        assert len(asked) == 1
        assert ws.decisions.list("s") == ()
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_an_alias_a_job_runs_late_hands_its_claim_to_the_job():
    # The job expands the alias after the line has returned, so the
    # rewritten line stands under the job's hand-off, not the finished
    # line's: what its gate claims is handed to the job, and the job's
    # end spends it rather than leaving it standing for good.
    asked: list[str] = []
    ws = await _aliased(asked)
    try:
        ran = await ws.shell("sleep 0.2 && c &", session_id="s")
        assert ran.exit_code == 0
        waited = await ws.shell("wait", session_id="s")
        assert waited.exit_code == 0
        assert waited.stdout == b"s\n"
        assert len(asked) == 1
        assert ws.decisions.list("s") == ()
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_mapfile_callback_is_asked_about_at_the_gate():
    # mapfile runs its callback with the index and the record after it,
    # so the callback as typed is a spelling the runtime completes, like
    # the words xargs hands on: the pass leaves its question to the
    # gate, which asks once about the words that run.
    seen: list[tuple[str, ...]] = []

    async def host(record):
        seen.append((record.command, *record.argv))
        return dataclasses.replace(
            record, outcome=Outcome.ALLOW, scope=Scope.ONCE
        )

    ws = await inline_workspace(host, ASK_CAT)
    try:
        await ws.shell(
            "touch /data/mark.txt && "
            "printf 'x\\n' | mapfile -t -c 1 -C 'cat /data/secret.txt'",
            session_id="s",
        )
        assert seen == [("cat", "/data/secret.txt", "0", "x")]
        assert ws.decisions.list("s") == ()
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("statement", "following"),
    [
        ("{ cd /data/d; cat inside; }", "/data/d/after"),
        ("(cd /data/d; cat inside)", "/after"),
        ("{ cd /data/d; cat inside; } &", "/after"),
        (": | { cd /data/d; cat inside; }", "/after"),
        ("echo $(cd /data/d; cat inside)", "/after"),
        ("echo <(cd /data/d; cat inside)", "/after"),
    ],
)
async def test_scope_of_a_cd_in_the_static_walk(statement, following):
    ws = Workspace({"/data/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        separator = " " if statement.endswith("&") else "; "
        said = await judged(ws, f"{statement}{separator}cat after")
        assert [one.paths for one in said if one.command == "cat"] == [
            ("/data/d/inside",),
            (following,),
        ]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_lastpipe_uses_the_live_shell_options():
    ws = Workspace({"/data/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        assert (
            await ws.shell("mkdir /data/d; shopt -s lastpipe")
        ).exit_code == 0
        line = ": | { cd /data/d; }; cat after"
        assert (await judged(ws, line))[-1].paths == ("/data/d/after",)
        ran = await ws.shell(": | { cd /data/d; }; pwd")
        assert await ran.stdout_str() == "/data/d\n"
        ran = await ws.shell("cd /; set -m; : | { cd /data/d; }; pwd")
        assert await ran.stdout_str() == "/\n"
        assert (await judged(ws, line))[-1].paths == ("/after",)
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_later_and_forked_option_changes_leave_lastpipe_known():
    ws = Workspace({"/data/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        assert (await ws.shell("shopt -s lastpipe")).exit_code == 0
        for line in (
            ": | cd /data; cat ./file; shopt -u lastpipe",
            "(shopt -u lastpipe); : | cd /data; cat ./file",
            "echo $(shopt -u lastpipe); : | cd /data; cat ./file",
        ):
            [cat] = [
                item
                for item in await judged(ws, line)
                if item.command == "cat"
            ]
            assert cat.paths == ("/data/file",)
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "toggle",
    [
        "shopt -u lastpipe",
        "set -m",
        "set -o monitor",
        "command -- shopt -u lastpipe",
        'opt=shopt; "$opt" -u lastpipe',
        'opt=shopt; command -- "$opt" -u lastpipe',
    ],
)
async def test_same_line_option_changes_defer_relative_prepass_judgments(
    toggle,
):
    ws = Workspace({"/data/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        await ws.shell("mkdir /data/d; printf outer > /data/d/file")
        ws.create_session(
            "s",
            profile={
                "commands": {
                    "cat": [
                        "allow",
                        {
                            "decision": "deny",
                            "paths": ["/data/file"],
                            "reason": "sealed",
                        },
                    ],
                },
            },
        )
        await ws.shell("cd /data/d; shopt -s lastpipe", session_id="s")
        line = f"{toggle}; : | cd /data; cat ./file"
        said = await ws.explain(line, "s")
        ran = await ws.shell(line, session_id="s")
        assert (said.outcome, ran.exit_code) == (Outcome.ALLOW, 0)
        assert await ran.stdout_str() == "outer"
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("definition", "outcome"),
    [
        (": | { sort() { :; }; };", Outcome.ALLOW),
        ("{ sort() { :; }; } | :;", Outcome.DENY),
        (": | { sort() { :; }; } &", Outcome.DENY),
    ],
)
async def test_explanation_follows_function_definitions_through_lastpipe(
    definition, outcome
):
    ws = Workspace({"/data/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        ws.create_session(
            "s",
            profile={
                "commands": {"*": "deny", ":": "allow", "shopt": "allow"}
            },
        )
        assert (
            await ws.shell("shopt -s lastpipe", session_id="s")
        ).exit_code == 0
        line = f"{definition} sort /data/file"
        explained = await ws.explain(line, "s")
        ran = await ws.shell(line, session_id="s")
        assert explained.outcome is outcome
        assert explained.exit_code == ran.exit_code
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_background_pipeline_passes_lastpipe_to_its_child_stages():
    ws = Workspace({"/data/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        await ws.shell("printf inner > /data/file; shopt -s lastpipe")
        line = ": | { : | cd /data; cat ./file; } & wait"
        [cat] = [
            item for item in await judged(ws, line) if item.command == "cat"
        ]
        assert cat.paths == ("/data/file",)
        ran = await ws.shell(line)
        assert ran.exit_code == 0
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "sealed", [None, "/data/secret", "/data/public/secret"]
)
@pytest.mark.parametrize(
    "line",
    [
        "cd /data | cd /data/public; cat ./secret",
        ": | { : | cd /data/public; }; cat ./secret",
    ],
)
async def test_whole_line_lastpipe_checks_both_guest_cwds(sealed, line):
    box = LineBox()
    cat = (
        "allow"
        if sealed is None
        else [
            "allow",
            {"decision": "deny", "paths": [sealed], "reason": "sealed"},
        ]
    )
    ws = Workspace(
        {"/data/": RAMVFS()},
        mode=MountMode.EXEC,
        profiles={"r": {"commands": {"cat": cat, "cd": "allow"}}},
        machines=[box],
    )
    try:
        ws.create_session("s", profile="r")
        session = ws.get_session("s")
        session.cwd = "/data"
        for lastpipe, monitor in [(False, False), (True, False), (True, True)]:
            session.shopts["lastpipe"] = lastpipe
            session.shell_options["monitor"] = monitor
            explained = await ws.explain(line, "s")
            ran = await ws.shell(line, session_id="s")
            if sealed is None:
                assert (explained.outcome, ran.exit_code) == (Outcome.ALLOW, 0)
                assert ran.decision is None
            else:
                assert (explained.outcome, explained.reason) == (
                    Outcome.DENY,
                    "sealed",
                )
                assert (
                    ran.decision is not None
                    and ran.decision.reason == "sealed"
                )
        assert box.lines == ([line] * 3 if sealed is None else [])
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("same_line", [False, True])
async def test_a_function_can_change_lastpipe_before_the_next_pipeline(
    same_line,
):
    ws = Workspace({"/data/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        await ws.shell("mkdir /data/d; printf outer > /data/d/file")
        ws.create_session(
            "s",
            profile={
                "commands": {
                    "cat": [
                        "allow",
                        {
                            "decision": "deny",
                            "paths": ["/data/file"],
                            "reason": "sealed",
                        },
                    ],
                },
            },
        )
        await ws.shell("cd /data/d; shopt -s lastpipe", session_id="s")
        definition = "setoff() { shopt -u lastpipe; }"
        if not same_line:
            assert (await ws.shell(definition, session_id="s")).exit_code == 0
        line = "setoff; : | cd /data; cat ./file"
        if same_line:
            line = f"{definition}; {line}"
        [cat] = [
            item
            for item in await judged(ws, line, "s")
            if item.command == "cat"
        ]
        assert "/data/file" not in cat.paths
        ran = await ws.shell(line, session_id="s")
        assert (ran.exit_code, await ran.stdout_str()) == (0, "outer")
    finally:
        await ws.close()

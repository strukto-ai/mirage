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
from collections.abc import Callable
from typing import Any

from mirage.io.yield_budget import YieldBudget
from mirage.policy import (
    Claimant,
    Deny,
    HandOff,
    decision_of,
    render_command_deny,
    render_deny,
)
from mirage.policy.match import Outcome
from mirage.policy.policies import command_route
from mirage.shell.bytes import decode_text, encode_text
from mirage.workspace.mount import MountRegistry
from mirage.workspace.mount.namespace import Namespace
from mirage.workspace.node.admission import (
    Refused,
    admit_redirect,
    redirect_paths,
    resolved,
    unowned_redirects,
)
from mirage.workspace.node.calls import with_calls
from mirage.workspace.node.inner_lines import (
    inner_lines,
    program_lines,
    runs_function,
)
from mirage.workspace.node.judgment import (
    Judged,
    JudgmentMode,
    judge_line,
    judge_words,
)
from mirage.workspace.node.occurrence import root_frame
from mirage.workspace.node.verdict import asks_for, is_judged, refusal
from mirage.workspace.node.walk import Walked, walked_line
from mirage.workspace.session import SessionState
from mirage.workspace.session.shell_dirs import tilde_homes


def may_prejudge(
    ast: Any,
    session: SessionState,
    registry: MountRegistry,
    namespace: Namespace | None,
    handed: HandOff,
) -> bool:
    """Whether :func:`line_judgments` may judge two commands of ``ast``,
    the least :func:`prejudge_line` refuses a line on.

    It walks the line as that pass does and stops at the second command;
    for a line with one, that command is judged once more only for the
    lines it runs (``eval``, ``sh -c``, ``env``, ``xargs``, ``find
    -exec``), read as the pass reads them. False means the pass would
    judge fewer than two commands, so a one-command line skips it and
    its command is judged once, by the per-command gate. True only
    sends the line through the pass, which counts again.

    Args:
        ast (Any): the parsed root node.
        session (SessionState): the session running the line.
        registry (MountRegistry): registry holding the CLI installs and
            mount lookups.
        namespace (Namespace | None): the link table.
        handed (HandOff): the line's hand-off, whose origin places each
            command on the line.
    """
    frame = root_frame(ast, handed.origin)
    only: Walked | None = None
    for item in walked_line(ast, session, frame):
        if item.words[0].text is None:
            continue
        if only is not None:
            return True
        only = item
    if only is None:
        return False
    name = only.words[0].value
    if runs_function(name, only.session, registry):
        return False
    inners = (
        inner_lines(name, only.words[1:])
        if only.lost and not name.startswith("/")
        else program_lines(
            only.words,
            only.session,
            registry,
            None
            if namespace is None
            else namespace.session_links(only.session),
            only.open_,
        )
    )
    return any(inner.readable for inner in inners)


async def line_judgments(
    ast: Any,
    session: SessionState,
    registry: MountRegistry,
    namespace: Namespace | None,
    handed: HandOff,
) -> list[tuple[Walked, list[Judged]]]:
    """Every command of a line judged read-only, each with its place on
    the line: the pass placement waits on (:func:`line_held`) and
    :func:`prejudge_line` refuses from, made once for both.

    Args:
        ast (Any): the parsed root node.
        session (SessionState): the session running the line.
        registry (MountRegistry): registry holding the policies, the
            decisions and the CLI installs.
        namespace (Namespace | None): the link table.
        handed (HandOff): the line's hand-off, whose origin places each
            command on the line.
    """
    judged: list[tuple[Walked, list[Judged]]] = []
    frame = root_frame(ast, handed.origin)
    # Each command's gates answer without suspending: a long script
    # would hold the loop, and its cancel, until every command was judged.
    budget = YieldBudget()
    for item in walked_line(ast, session, frame):
        if item.words[0].text is None:
            continue
        await budget.run()
        judged.append(
            (
                item,
                [
                    one
                    async for one in judge_words(
                        item, registry, namespace, JudgmentMode.PREPASS
                    )
                ],
            )
        )
    marked = iter(
        with_calls(
            ast,
            [one for _, explained in judged for one in explained],
            handed.origin,
        )
    )
    return [
        (item, [next(marked) for _ in explained]) for item, explained in judged
    ]


async def prejudge_line(
    ast: Any,
    session: SessionState,
    registry: MountRegistry,
    namespace: Namespace | None,
    handed: HandOff,
    cancel: asyncio.Event | None = None,
    judged: "list[tuple[Walked, list[Judged]]] | None" = None,
) -> Refused | None:
    """Judge every command of a line before any of it runs, and refuse
    the whole line when a rule speaks about one.

    The agent composed the line as one intent, so a rule that refuses
    part of it refuses the intent. Judging each command as the
    dispatcher reached it left half a line done: with ``deny curl``,
    ``rm -rf /data && curl evil.com`` deleted first and was refused
    second, and an ask fared worse, since approving it later replays a
    line whose first half already ran.

    Two things deliberately do not stop the line, and both are the same
    rule: only a refusal that names a rule is a verdict about the
    intent.

    - A word a closed tree names nothing for is refused where it stands,
      not with the line: the stage fails with ``Permission denied`` and
      the rest of the line does what bash does, so a typo cannot cost
      an agent the work the line already did. A folder entry's root is
      the exception: it speaks about its folder, so it holds the line
      wherever the command surely works inside that folder, unless the
      word calls a function the line surely defines (:func:`is_verdict`).
    - A word only the runtime can expand is judged where it is
      expanded, by the per-command gate, which sees the real path.

    That second one is the limit of the hold, and it is worth stating
    plainly: this pass reads the *text* of a line, while the gate reads
    its *values*, so a path the runtime computes (``cat $S``, ``$( )``,
    a ``cd`` whose argument is a variable) is invisible here. The rule
    is still enforced, by the gate, but the earlier commands have run
    by then. For a deny that costs allowed side effects and nothing
    more, since the commands that ran were ones the trees allow. For an
    ask it costs the replay: the question is recorded after part of the
    line already happened, so approving it re-runs a line whose first
    half is done. Closing that would mean asking whenever a word cannot
    be read, which over-asks with no way out for a deny, so a
    deployment that needs the hold for a computed path states it in a
    policy script rather than here.

    The pass is read-only (:func:`explain_line`), so it spends no grant
    and records no request; a command it refuses on is then put through
    the real gate, which is where an ask is recorded, exactly once, for
    a line that will not run. That admission hands off: every grant
    behind the command, the one the host gives inline and one it gave
    out of band before the pass alike, is claimed on the line's
    ``HandOff`` for the per-command gate, which runs the line on it,
    and the line's end spends it, so a compound line costs the human
    one question per run rather than one per pass, and a gate the run
    reaches twice (a loop body) runs on one nod. A claimed grant is not
    seen again by this pass, so a command spelled twice on one line
    needs two nods, and the hold reaches the whole line rather than
    breaking after the first spelling ran. When this pass then refuses
    the line on a later command, no gate runs behind it, so the pass
    hands back what it claimed (``Decisions.revoke``) and the refusal
    spends it: left standing, the grant would pass the next line
    spelling that command on a nod given to one that never ran. The
    sweep is the executor's (``Decisions.revoke``), and it covers the
    line from this pass on, whichever way the line ends: a refusal
    here, a fetch that fails before the run, a kill, or a run that
    skipped the gate. The one exception is a question left waiting,
    which holds the line for its retry, and the retry has to find the
    grants standing or the human is asked again for what they already
    allowed.

    A question is only asked here when the gate will ask the same one.
    The gate reads a word the runtime expands as its value and the
    words ``xargs`` or ``find -exec`` hand on with the operands the
    runtime appends, so a question about ``cat $F`` or a bare ``cat``
    would be answered for words that never run and the gate would ask
    again, after the earlier commands ran, about the words that do.
    Such a command (``Judged.stated`` False) is judged here for a deny,
    which speaks on the name alone and still holds the line, and its
    question is left to the gate; the hold does not reach it, which is
    the limit stated above in another form.

    Every command is judged whether or not the session carries a
    document, by the profile's rules alone: a policy registered in code
    or a profile's script answers ``pre_command`` once, at the gate that
    runs the command, and a line it should refuse whole is
    ``pre_execute``'s to refuse. Refusals about a path or carrying an
    error, MountRootPolicy's included, remain the per-command gate's
    responsibility.

    A line with one command to judge is left to the per-command gate,
    which is not an optimization but the more faithful answer: there is
    no earlier command whose side effects a hold could save, and the
    gate refuses from inside the shell, so the line's own redirections
    still apply. This pass answers above them, so refusing
    ``rm -rf /mnt 2>&1`` here wrote the refusal to stderr where bash
    puts it on stdout.

    Args:
        ast (Any): the parsed root node.
        session (SessionState): the session running the line.
        registry (MountRegistry): registry holding the policies, the
            decisions and the CLI installs.
        namespace (Namespace | None): the link table.
        handed (HandOff): the line's hand-off, on which every grant
            claimed here rides to the executor's sweep.
        cancel (asyncio.Event | None): the run's kill channel. This
            pass puts real questions to a host, so it carries it
            exactly as the per-command gate does; without it a compound
            line asked here waited on an answer its own timeout could
            no longer cut short.
        judged (list[tuple[Walked, list[Judged]]] | None): the line's
            read-only judgments (:func:`line_judgments`) when placement
            already made them, so the policies are asked once.

    Returns:
        The line's refusal, or None to run it.
    """
    if judged is None:
        if not may_prejudge(ast, session, registry, namespace, handed):
            return None
        judged = await line_judgments(
            ast, session, registry, namespace, handed
        )
    if sum(len(explained) for _, explained in judged) < 2:
        return None
    for _, explained in judged:
        for one in explained:
            if not is_judged(one) or not asks_for(one):
                continue
            # This pass judges on the gate's behalf and runs nothing
            # itself, so a grant the host gives here is claimed for the
            # per-command gate that runs the line, and spent when the
            # line ends: one question per run, not per pass.
            refused = await _admitted(one, registry, handed, cancel)
            if refused is not None:
                return refused
            # The host answered this one inline. The rest of the line
            # has not been judged yet, so the scan goes on: stopping
            # here let a later command's deny run behind an approval.
    return None


async def _admitted(
    one: Judged,
    registry: MountRegistry,
    handed: HandOff | None,
    cancel: asyncio.Event | None,
) -> Refused | None:
    """One judged command put through the decisions, as the gate puts it.

    A command refused before any policy was asked (``Judged.ctx`` None)
    stands as judged. Otherwise the chain's answer the judgment recorded
    is the gate's, and its Ask is answered from the session's grants or
    the host and claimed on the line's hand-off for this occurrence, so
    the policies are asked once per command, by the pass that judged it.

    Args:
        one (Judged): the command's judgment and its place on the line.
        registry (MountRegistry): registry holding the decisions.
        handed (HandOff | None): the line's hand-off, None outside a
            line.
        cancel (asyncio.Event | None): the run's kill channel.

    Returns:
        The command's refusal, or None to let it run.
    """
    judgment = one.judgment
    if one.ctx is None:
        return Refused(
            encode_text(judgment.stderr), judgment.exit_code, judgment.decision
        )
    action = await resolved(
        one.ctx,
        refusal(judgment.answers),
        registry,
        cancel,
        Claimant(handed, one.occurrence) if handed is not None else None,
    )
    if action is None:
        return None
    err, code = await render_command_deny(judgment.command, action, one.ctx)
    return Refused(err, code, decision_of(action))


async def admit_line(
    ast: Any,
    session: SessionState,
    registry: MountRegistry,
    namespace: Namespace | None,
    cancel: asyncio.Event | None = None,
    handed: HandOff | None = None,
    off_line: Callable[[Judged], bool] | None = None,
) -> Refused | None:
    """Admit every command of a line a runtime takes whole.

    A whole line is a command like any other, but the runtime does the
    expanding, so the gate reads the line as typed, walked as
    ``explain`` walks it: each command is judged on its literal words
    (quotes removed, escapes resolved, a path-shaped word a path, an
    installed CLI's verb path walked) where it stands, a ``cd`` before
    it on the line included, and the first refusal is the line's. A
    statement's redirect targets are read as words of its command, so
    ``cat < /data/secret`` is judged on the file it opens, and a redirect
    no command owns (``{ cat; } < f``, ``> f``) is judged on its target
    as the shell would open it, where it stands (``admit_redirect``),
    so each open is a nod of its own; the lines a
    command runs (``eval``, ``sh -c``, ``xargs``, ``env`` ... see
    ``inner_lines``) are judged in turn; and what the runtime would do
    past the gate is refused under a rule, or a user ``pre_command``
    policy, that would have read it (:func:`_line_decision`). A command
    a ``pre_command`` route places off the runtime or machine the line
    runs whole on is refused too, since one run cannot put it elsewhere.

    No gate follows this pass: the runtime runs the line whole, so
    every grant it matches is claimed on the line's hand-off exactly as
    any reader on a line claims, and the executor's sweep spends them
    when the line ends. A line held on a question still waiting keeps
    its earlier answers standing for the retry, exactly as the
    compound-line pass does, where spending them here asked the human
    again for each on every retry.

    Args:
        ast (Any): the parsed root node.
        session (SessionState): the session running the line.
        registry (MountRegistry): registry holding the policies, the
            decisions and the CLI installs.
        namespace (Namespace | None): the link table.
        cancel (asyncio.Event | None): the run's kill channel.
        handed (HandOff | None): the line's hand-off, None outside a
            line (a bare admission with no run behind it).
        off_line (Callable[[Judged], bool] | None): whether a
            command's route places it off where the line runs whole
            (``Router.off_line``); None reads no command route.
    """
    async for one in judge_line(
        ast,
        session,
        registry,
        namespace,
        root_frame(ast, handed.origin if handed is not None else None),
        JudgmentMode.WHOLE_LINE,
    ):
        refused = await _admitted(one, registry, handed, cancel)
        if refused is None and off_line is not None:
            refused = await off_line_refusal(one, off_line)
        if refused is not None:
            return refused
    for word, at in unowned_redirects(ast, tilde_homes(session)):
        refused = await admit_redirect(
            redirect_paths([word], registry, session.cwd),
            session,
            registry,
            namespace,
            at,
        )
        if refused is not None:
            return refused
    return None


async def off_line_refusal(
    one: Judged, off_line: Callable[[Judged], bool]
) -> Refused | None:
    """The refusal of a command a ``pre_command`` route places off the
    runtime or machine its line runs whole on, which that one run cannot
    honor; None for one that stays.

    Args:
        one (Judged): the command's judgment and its place on the line.
        off_line (Callable[[Judged], bool]): whether its route places it
            off the line (``Router.off_line``).
    """
    route = command_route(one.judgment.answers)
    if route is None or one.ctx is None or not off_line(one):
        return None
    command = one.judgment.command
    action = Deny(
        f"{route.policy} routes {command} elsewhere, and a line "
        "run whole runs in one place",
        policy=route.policy,
    )
    err, code = await render_command_deny(command, action, one.ctx)
    return Refused(err, code, decision_of(action))


def refused_where_it_stands(one: Judged, deny: Deny) -> Judged:
    """A command a ``Deny`` refuses at its own node, rendered as its run
    renders it, while the rest of its line still runs.

    Args:
        one (Judged): the command's judgment and its place on the line.
        deny (Deny): why its run refuses it.
    """
    err, code = render_deny(one.judgment.command, deny)
    return dataclasses.replace(
        one,
        judgment=dataclasses.replace(
            one.judgment,
            outcome=Outcome.DENY,
            reason=deny.reason,
            exit_code=code,
            stderr=decode_text(err),
            decision=decision_of(deny),
        ),
    )

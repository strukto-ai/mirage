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
from collections.abc import Sequence

from mirage.commands.spec.types import WordKind
from mirage.policy import Ask, Claimant, CommandContext, Deny, HandOff, Route
from mirage.policy.match import Outcome
from mirage.policy.match.rule import operand_paths
from mirage.policy.policies import settled
from mirage.utils.key_prefix import under_path
from mirage.workspace.mount import MountRegistry
from mirage.workspace.node.admission import redirect_asked, resolved
from mirage.workspace.node.judgment import Judged, Judgment, refuses
from mirage.workspace.node.walk import Walked


def is_verdict(one: Judged) -> bool:
    """Whether an explanation refuses the line's intent, rather than
    just failing one command.

    A deny a tree states for a command it names, and whole-command
    policy refusals, hold the line. Filesystem refusals, about a path or
    carrying an error, wait for the per-command gate, where earlier
    commands have established the live cwd and namespace.
    Rule-less DENY results also wait, and so does a top-level tree
    root's own decision (``by_default``): an unavailable head word, a
    command no tree names, or words only the runtime can expand fail
    where they occur rather than against the whole line. A mount
    entry's root speaks about its folder, as a root leaf with paths
    speaks about those paths, so it holds the line where the command
    surely works inside that folder (``in_folder``), except for a word
    the line defines as a function (``Judged.defined``): the call runs
    the function, whose body's commands are each judged, and the gate
    sees whether it does. The call's redirect targets are not the
    body's: the shell opens them whatever the body does, so one a tree
    refuses, or asks about by the call's own rule (``_opens_held``),
    holds the line still.

    Args:
        one (Judged): one command's explanation and its place.
    """
    expl = one.judgment
    if expl.exit_code == 0 or (
        by_default(expl)
        and ((one.defined and not _opens_held(one)) or not in_folder(one))
    ):
        return False
    if expl.rule is not None and expl.outcome is Outcome.DENY:
        return True
    # Filesystem refusals use the live cwd and fail only their command.
    denied = next((a for a in expl.answers if isinstance(a, Deny)), None)
    if denied is not None and (
        denied.path is not None or denied.error is not None
    ):
        return False
    return expl.rule is not None or expl.outcome is Outcome.ALLOW


def by_default(expl: Judgment) -> bool:
    """Whether a tree's root decided the command by its own decision,
    which speaks for every command the tree names nothing for. A root
    leaf with paths states a rule about those paths, and holds the line.

    Args:
        expl (Judgment): one command's explanation.
    """
    rule = expl.rule
    return (
        rule is not None
        and not rule.paths
        and rule.at.split("/")[1:2] == ["*"]
    )


def in_folder(one: Judged) -> bool:
    """Whether the leaf that decided the command belongs to a mount
    entry's tree, and the command surely works inside that folder: a
    word of its own names an absolute path there, or the walk knows
    where it stands (``Judged.placed``) and its cwd or a path it reaches
    is there, or, every path word being absolute, a path it reaches
    through a link is there, or it walks or moves a whole tree from an
    absolute path the folder lies under (``grep -r x /a`` for a folder
    ``/a/b``, but not ``mv``'s destination, ``_destination``), as the
    matcher's ``touches`` reads it. Where the walk only guesses the
    cwd (after ``cd -``, ``cd "$d"``, a ``cd`` that may fail), the
    per-command gate judges the command in the cwd the shell really has.

    Args:
        one (Judged): one command's explanation and its place.
    """
    rule = one.judgment.rule
    if rule is None or not rule.mount:
        return False
    ctx = one.ctx
    if ctx is None:
        return True
    if one.placed and any(
        under_path(path, rule.mount)
        for path in (ctx.cwd, *(p.virtual for p in ctx.paths))
    ):
        return True
    if all(
        word.path is None or word.text.startswith("/") for word in ctx.words
    ) and any(under_path(p.virtual, rule.mount) for p in ctx.paths):
        return True
    walks = ctx.walks or ctx.subtree
    into = None if ctx.walks else _destination(ctx)
    return any(
        word.path is not None
        and word.text.startswith("/")
        and (
            under_path(word.path.virtual, rule.mount)
            or (
                walks
                and word.path.virtual != into
                and under_path(rule.mount, word.path.virtual)
            )
        )
        for word in ctx.words
    )


def _destination(ctx: CommandContext) -> str | None:
    """The directory a move puts its sources into, which it does not
    move as a tree: ``mv -t``'s target, or else the last of two or more
    operands, as the matcher's ``touches`` leaves it out.

    Args:
        ctx (CommandContext): the classified command.
    """
    if ctx.command != "mv" or ctx.move_target is not None:
        return ctx.move_target
    operands = operand_paths(ctx)
    return operands[-1].virtual if len(operands) >= 2 else None


def _opens_held(one: Judged) -> bool:
    """Whether a redirect target of the command is one the session's
    trees refuse as they judge a redirect no command owns
    (``redirect_asked``), inside any mount entry whose root speaks, or
    ask about by the rule that decided the command, so the line's one
    question is the redirect's. An ask from another entry is the
    redirect's own question, which the gate asks as it opens. An
    absolute target counts always, a relative one where the walk knows
    where the command stands (``Judged.placed``), as :func:`in_folder`
    reads a path.

    Args:
        one (Judged): one command's explanation and its place.
    """
    ctx = one.ctx
    session = one.session
    if ctx is None or session is None:
        return False
    return any(
        word.kind is WordKind.REDIRECT
        and word.path is not None
        and (one.placed or word.text.startswith("/"))
        and (asked := redirect_asked([word.path], session, one.namespace))
        is not None
        and (
            isinstance(asked.answer, Deny)
            or asked.answer.rule == one.judgment.rule
        )
        for word in ctx.words
    )


def uncovered(expl: Judgment) -> bool:
    """Whether the profile refuses a command no tree names (by a root's
    own decision, or a CLI that reaches a service, ``unlisted_service``),
    on its own words, which nothing that runs before it on the line can
    change.

    Args:
        expl (Judgment): one command's explanation.
    """
    return (
        expl.outcome is Outcome.DENY
        and (expl.source == "commands" or by_default(expl))
        and refuses(expl)
    )


def asks_for(one: Judged) -> bool:
    """Whether the pass may answer a command's question on the gate's
    behalf: it may when the gate will read the words the pass read, and
    a deny is always the pass's to enforce, since it speaks on the name
    alone. What is left is a question about a spelling the runtime
    completes, which is the gate's: asked here, it would be answered
    for words that never run.

    Args:
        one (Judged): the command's explanation and its place.
    """
    return one.stated or refuses(one.judgment)


def is_judged(one: Judged) -> bool:
    """Whether the compound-line pass puts a command through the gate.

    A verdict is, so the line is refused whole. So is a command that
    would run, because "would run" may mean a standing grant answers
    its ask, and only the gate can claim that grant for this line: read
    but not claimed, one nod answered every spelling of the command on
    the line, and a grant given to a line that was then refused stood
    for the next one. What stays out is the rule-less DENY, which
    :func:`is_verdict` explains is answered where it happens.

    Args:
        one (Judged): one command's explanation and its place.
    """
    return one.judgment.exit_code == 0 or is_verdict(one)


async def verdict_refuses(
    judged: Judged,
    registry: MountRegistry,
    handed: HandOff,
    cancel: asyncio.Event | None,
) -> bool:
    """Whether a verdict's answer refuses the command, putting an
    unanswered ask's question to the host.

    The rules' own answer the pass recorded is read, the first deny
    else the first ask, the way the gate picks it. A deny refuses
    outright. An ask's settled record is read without being spent
    (``Decisions.held``), so the gate that then runs the line consumes
    the same answer, in its own voice and behind the line's
    redirections; an unanswered rule is raised through the same decisions
    the gate reads, so the answer lands exactly once and the gate does
    not ask again.

    Args:
        judged (Judged): the verdict's explanation and its occurrence.
        registry (MountRegistry): registry holding the decisions.
        handed (HandOff): the line's hand-off, on which an answer given
            here is claimed for the gate.
        cancel (asyncio.Event | None): the run's kill channel.
    """
    ctx = judged.ctx
    if ctx is None:
        return True
    asked = settled(judged.judgment.answers)
    if not isinstance(asked, Ask):
        return isinstance(asked, Deny)
    claimant = Claimant(handed, judged.occurrence)
    standing = registry.decisions.held(ctx, asked, claimant)
    if standing is None:
        return False
    if isinstance(standing, Deny):
        return True
    # hand_off: this pass exists to decide whether a secret is fetched, and
    # the gate behind it still has to admit the line. An answer given here is
    # claimed for that gate, which runs on it -- so the host is asked once.
    return await resolved(ctx, asked, registry, cancel, claimant) is not None


async def line_held(
    judged: list[tuple[Walked, list[Judged]]],
    registry: MountRegistry,
    handed: HandOff,
    cancel: asyncio.Event | None = None,
) -> bool:
    """Whether the line's admission holds it back, which is what
    placement waits on: admission comes first, so a line the rules
    refuse, or that waits on the host, is never shown to a placing
    policy.

    A verdict (:func:`is_verdict`) that refuses holds the line. A
    question is put to the host now, on the line's hand-off, so the gate
    that later runs the command finds the answer claimed for it and
    does not ask again; one still waiting holds the line, and a question
    the gate will ask about other words (``Judged.stated`` False) is
    left to it. A word a closed tree names nothing for fails where it stands
    while the rest of its line runs, so it does not hold the line, except
    where a folder entry's root refuses it inside that folder
    (:func:`is_verdict`).

    Args:
        judged (list[tuple[Walked, list[Judged]]]): the line's read-only
            judgments (:func:`line_judgments`).
        registry (MountRegistry): registry holding the decisions.
        handed (HandOff): the line's hand-off, on which an answer given
            here is claimed for the gate.
        cancel (asyncio.Event | None): the run's kill channel.
    """
    for _, explained in judged:
        for one in explained:
            expl = one.judgment
            if not is_verdict(one) or expl.exit_code == 0:
                continue
            if refuses(expl):
                return True
            asked = settled(expl.answers)
            if one.ctx is None or not isinstance(asked, Ask) or not one.stated:
                continue
            action = await resolved(
                one.ctx,
                asked,
                registry,
                cancel,
                Claimant(handed, one.occurrence),
            )
            if action is not None:
                return True
    return False


def holds(judged: Sequence[Judged]) -> bool:
    """Whether some command's judgment is a verdict that refuses it or
    waits on the host (:func:`is_verdict`), the line-level answer
    placement waits on.

    Args:
        judged (Sequence[Judged]): a line's judgments and their places.
    """
    return any(
        is_verdict(one) and one.judgment.exit_code != 0 for one in judged
    )


def refusal(answers: tuple[Deny | Ask | Route, ...]) -> Deny | Ask | None:
    """What a command's answers come to as the gate reads them: the
    first Deny (two routes that disagree among them), else the first
    Ask; a route the answers agree on refuses nothing.

    Args:
        answers (tuple[Deny | Ask | Route, ...]): the command's answers.
    """
    verdict = settled(answers)
    return None if isinstance(verdict, Route) else verdict

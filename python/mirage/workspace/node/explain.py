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
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from typing import Any

from mirage.context.session_context import voice_name
from mirage.policy import (
    Ask,
    CommandExplanation,
    Deny,
    Occurrence,
    Pending,
    ShellExplanation,
    ShellNode,
)
from mirage.policy.decisions import is_pending
from mirage.policy.match import Outcome
from mirage.policy.match.decide import source_of
from mirage.shell.bytes import decode_text, encode_text
from mirage.shell.helpers import get_text
from mirage.shell.node_kind import ScopeKind, scope_kind
from mirage.shell.parse import parse
from mirage.shell.parse.names import walk_tree
from mirage.shell.types import NodeType
from mirage.workspace.mount import MountRegistry
from mirage.workspace.mount.namespace import Namespace
from mirage.workspace.node.admission import (
    redirect_asked,
    redirect_paths,
    redirect_refused,
)
from mirage.workspace.node.calls import (
    drops_functions,
    runs_a_function,
    with_calls,
)
from mirage.workspace.node.constants import SHAPES, STRICTNESS
from mirage.workspace.node.judgment import (
    Judged,
    Judgment,
    JudgmentMode,
    judge_line,
)
from mirage.workspace.node.line_status import Traced, line_status
from mirage.workspace.node.occurrence import root_frame
from mirage.workspace.node.verdict import (
    asks_for,
    by_default,
    is_verdict,
    refusal,
)
from mirage.workspace.node.walk import walked_line
from mirage.workspace.session import SessionState


@dataclass(frozen=True, slots=True)
class Opened:
    """A redirect no command owns (``{ cat; } < f``, ``> f``), as the dry
    run judges it: what opening its target would do, and the statement
    it redirects.

    Args:
        judgment (Judgment): what the open would do, ``command`` empty.
        occurrence (Occurrence): where the redirected statement stands.
    """

    judgment: Judgment
    occurrence: Occurrence


async def explain_line(
    ast: Any,
    session: SessionState,
    registry: MountRegistry,
    namespace: Namespace | None,
    mode: JudgmentMode = JudgmentMode.EXPLAIN,
) -> list[Judged]:
    """What every command of a line would do, in the order the gate
    reads them, each where it stands, without running any of it
    (:func:`explained_line` turns them into the public tree).

    The dry run of the gate: the same visibility check, the same
    context, the same policy chain and the same outcome table, so a
    host reading this and an agent typing the line cannot be told
    different things. What it deliberately does not do is the half of
    admission that costs something, since a line nobody typed must not
    consume a grant or put a question to a host.

    The words are read literally, as ``admit_line`` reads them, so
    nothing is expanded and no ``$( )`` runs.

    Args:
        ast (Any): the parsed root node.
        session (SessionState): the session running the line.
        registry (MountRegistry): registry holding the policies, the
            decisions and the CLI installs.
        namespace (Namespace | None): the link table.
        mode (JudgmentMode): how this judgment reads the commands and policies.
    """
    judged = [
        one
        async for one in judge_line(
            ast,
            session,
            registry,
            namespace,
            root_frame(ast, None),
            mode,
        )
    ]
    return with_calls(ast, judged, None)


def explain_redirects(
    ast: Any,
    session: SessionState,
    registry: MountRegistry,
    namespace: Namespace | None,
) -> list[Opened]:
    """Every redirect of a line no command owns that the session's trees
    refuse or ask about, judged where its statement stands, a ``cd``
    before it on the line included, as ``admit_redirect`` judges it when
    the shell opens it, without asking anyone: an ask reads the session's
    standing grants and stops there (``Decisions.held``), as a command's
    does in :func:`_explained`. A function call's redirects count as no
    command's too (:func:`runs_a_function`), as the gate judges them,
    unless the line can drop a function (:func:`drops_functions`). A
    target only the runtime can expand (``> $f``), or a relative one
    after a ``cd`` the walk could not follow or of a call in a function
    body, whose cwd is its caller's, is left to the run.

    Args:
        ast (Any): the parsed root node.
        session (SessionState): the session running the line.
        registry (MountRegistry): registry holding the decisions.
        namespace (Namespace | None): the link table.
    """
    out: list[Opened] = []
    calls = not drops_functions(walk_tree(ast))
    for item in walked_line(ast, session, opens=True):
        if item.words and not (calls and runs_a_function(item, registry)):
            continue
        at = item.occurrence
        row = encode_text(at.source)[: at.start].count(b"\n") + 1
        voice = f"{voice_name(item.session)}: line {row}: "
        unsure = item.lost or (bool(item.words) and item.deferred)
        for word in item.redirects:
            if unsure and not word.value.startswith("/"):
                continue
            targets = redirect_paths([word], registry, item.session.cwd)
            asked = redirect_asked(targets, item.session, namespace)
            if asked is None:
                continue
            answer = asked.answer
            action: Deny | Pending | None = (
                registry.decisions.held(asked.question, answer)
                if isinstance(answer, Ask)
                else answer
            )
            rule = answer.rule
            judgment = Judgment(
                command="",
                argv=asked.question.argv,
                outcome=(
                    Outcome.ASK if isinstance(answer, Ask) else Outcome.DENY
                ),
                rule=rule,
                reason=answer.reason,
                source="" if rule is None else source_of(rule),
                matched_path=asked.named,
                paths=asked.question.argv,
                answers=(answer,),
            )
            if action is not None:
                refusal = redirect_refused(targets, asked.named, action, voice)
                judgment = dataclasses.replace(
                    judgment,
                    exit_code=refusal.exit_code,
                    stderr=decode_text(refusal.stderr),
                    decision=refusal.decision,
                )
            out.append(Opened(judgment, at))
    return out


def explained_line(
    line: str,
    judged: Sequence[Judged],
    verdicts: Sequence[Judged],
    placed_of: Callable[[Judged], str],
    whole_line: bool = False,
    aliases: frozenset[str] = frozenset(),
    opened: Sequence[Opened] = (),
    *,
    session: SessionState,
) -> ShellExplanation:
    """A line's public explanation: its verdict and its parse tree, with
    every command's explanation where the command stands.

    A line the profile's rules hold (:func:`holds`) runs none of it, so
    its verdict is the first command, in the order the gate reads them,
    whose refusal holds it, as the run reports it. A runtime that takes
    the line whole runs none of it once any command is refused
    (:func:`admit_line`), so there every refusal is the line's, and a
    line it runs carries the first ask an approval lets through.

    Otherwise the line runs, and a command refused where it stands (a
    word a closed tree names nothing for, a policy's own
    ``pre_command`` refusal) or a redirect no command owns that its tree
    refuses (``opened``) fails while the rest goes on. The outcome is
    then the strictest of every command and every such redirect, deny
    over ask over allow; the reason, source and decision are the first
    part's that gives it, in line order; the exit code and stderr are
    the run's, read off the line's own control flow
    (:func:`line_status`), on the assumption that every command let
    through succeeds. A line nothing refuses or asks about exits 0 here,
    since what it returns then is its commands' own business.

    Every scope a command reads its words in (the typed line, a
    ``$( )`` body, a ``bash -c`` string) is parsed on its own, as the
    nested line will be; a judgment is placed on the command at its span
    in that scope, and a nested scope under the command holding it.

    Args:
        line (str): the line as given.
        judged (Sequence[Judged]): :func:`explain_line`'s judgments.
        verdicts (Sequence[Judged]): the judgments the run holds the
            line on: the profile's rules alone (``JudgmentMode.PREPASS``), or
            ``judged`` itself for a runtime that takes the line whole,
            whose gate asks every policy.
        placed_of (Callable[[Judged], str]): the machine that would run
            a command, empty for the workspace.
        whole_line (bool): whether a runtime takes the line whole.
        aliases (frozenset[str]): the alias names the session expands,
            which each scope is parsed with.
        opened (Sequence[Opened]): the line's redirects no command owns
            that its trees refuse or ask about (:func:`explain_redirects`).
        session (SessionState): the shell whose pipeline options are read.
    """
    scopes: dict[tuple[Occurrence | None, str], list[Judged]] = {}
    for one in judged:
        at = one.occurrence
        scopes.setdefault((at.parent, at.source), []).append(one)
    root = next((key for key in scopes if key[0] is None), (None, line))
    node = _scope_node("line", root, scopes, placed_of, aliases)
    # The run holds a line only on a verdict the pass may give on the
    # gate's behalf (``prejudge_line``): a question about words the
    # runtime completes (``find -exec``, ``xargs``) is the gate's, asked
    # where it runs, so it holds nothing here either.
    held = next(
        (
            one
            for one in verdicts
            if one.judgment.exit_code
            and (whole_line or (is_verdict(one) and asks_for(one)))
        ),
        None,
    )
    if held is not None:
        judgment = held.judgment
        outcome, reason, source = _verdict_of(judgment)
        return ShellExplanation(
            line=line,
            node=node,
            outcome=outcome,
            reason=reason,
            source=source,
            decision=judgment.decision,
            exit_code=judgment.exit_code,
            stderr=judgment.stderr,
        )
    if whole_line:
        asked = next(
            (
                one
                for one in verdicts
                if not one.judgment.exit_code
                and _verdict_of(one.judgment)[0] is Outcome.ASK
            ),
            None,
        )
        if asked is None:
            return ShellExplanation(line=line, node=node)
        outcome, reason, source = _verdict_of(asked.judgment)
        return ShellExplanation(
            line=line, node=node, outcome=outcome, reason=reason, source=source
        )
    tree = parse(line, aliases)
    commands: dict[tuple[int, int], list[Judgment]] = {}
    keys: list[tuple[int, int, int] | None] = []
    for one in judged:
        at = one.occurrence
        if at.parent is None:
            listed = commands.setdefault((at.start, at.end), [])
            keys.append((at.start, at.end, len(listed)))
            listed.append(one.judgment)
        else:
            keys.append(None)
    redirects: dict[tuple[int, int], list[Judgment]] = {}
    for open_ in opened:
        at = open_.occurrence
        if at.parent is None:
            redirects.setdefault((at.start, at.end), []).append(open_.judgment)
    traced = line_status(tree, commands, redirects, session)
    calling = [
        _calls_function(one, key, traced)
        for one, key in zip(judged, keys, strict=True)
    ]
    parts = _in_line_order(
        [one for one, call in zip(judged, calling, strict=True) if not call],
        opened,
    )
    strictest = max(
        (_verdict_of(part)[0] for part in parts),
        key=STRICTNESS.__getitem__,
        default=Outcome.ALLOW,
    )
    if strictest is Outcome.ALLOW:
        return ShellExplanation(line=line, node=node)
    first = next(part for part in parts if _verdict_of(part)[0] is strictest)
    outcome, reason, source = _verdict_of(first)
    return ShellExplanation(
        line=line,
        node=node,
        outcome=outcome,
        reason=reason,
        source=source,
        decision=first.decision,
        exit_code=traced.exit_code,
        stderr="".join(part.stderr for part in traced.ran),
    )


def _calls_function(
    one: Judged, key: tuple[int, int, int] | None, traced: Traced
) -> bool:
    """Whether a judgment is a tree root's own decision about a command
    that calls a function, which no root's own decision speaks for
    (``is_tool``); a rule that names the function still does. The walk
    reads the line before any definition runs, so it judges every such
    call as a tool. A command the fold reached is a call when the
    function was defined where it stands (:class:`Traced`); one in a
    function's body when the function was defined at every call of that
    body; any other, in a substitution or a line a command runs, when
    the function was defined where that command stands.

    Args:
        one (Judged): one command's judgment and place.
        key (tuple[int, int, int] | None): its span and place on the
            typed line, None for one a nested line runs.
        traced (Traced): what the line does.
    """
    if key is not None and key in traced.reached:
        return key in traced.calls
    judgment = one.judgment
    start = _line_start(one.occurrence)
    visible = traced.bodies.get(start, traced.at.get(start, frozenset()))
    return judgment.command in visible and by_default(judgment)


def _in_line_order(
    judged: Sequence[Judged], opened: Sequence[Opened]
) -> list[Judgment]:
    """Every command's judgment and every unowned redirect's, in the
    order the line reaches them: a command where its statement starts
    on the typed line (one a nested line runs, where the command that
    runs it does), a redirect where the statement it opens for starts,
    since the shell opens it before the statement runs.

    Args:
        judged (Sequence[Judged]): the line's command judgments, in the
            order the gate reads them.
        opened (Sequence[Opened]): the line's unowned redirects.
    """
    placed = [
        (_line_start(one.occurrence), one.judgment) for one in judged
    ] + [(_line_start(open_.occurrence), open_.judgment) for open_ in opened]
    placed.sort(key=lambda pair: pair[0])
    return [judgment for _, judgment in placed]


def _line_start(at: Occurrence) -> int:
    """Where on the typed line a part stands: its own start, or for a
    part a nested line runs, the start of what runs that line.

    Args:
        at (Occurrence): the part's occurrence.
    """
    while at.parent is not None:
        at = at.parent
    return at.start


def _verdict_of(judgment: Judgment) -> tuple[Outcome, str, str]:
    """A command's outcome, reason and source as its explanation states
    them: the refusal it meets (``ASK`` for a question waiting on the
    host, ``DENY`` for any other, a policy that failed included), else
    the ask an approval lets through, else ``DENY`` for a command no
    tree names. The reason and source are the deciding answer's,
    which a coded policy may give over the document's own.

    Args:
        judgment (Judgment): the command's judgment.
    """
    decider = refusal(judgment.answers)
    if decider is not None and decider.rule is not None:
        source = source_of(decider.rule)
    else:
        source = "commands" if judgment.source == "commands" else ""
    refused = judgment.decision
    if refused is not None:
        outcome = Outcome.ASK if is_pending(refused) else Outcome.DENY
        return outcome, refused.reason, source
    if isinstance(decider, Ask):
        return Outcome.ASK, decider.reason, source
    if judgment.exit_code:
        return Outcome.DENY, "", source
    return Outcome.ALLOW, "", source


def _scope_node(
    kind: str,
    key: tuple[Occurrence | None, str],
    scopes: dict[tuple[Occurrence | None, str], list[Judged]],
    placed_of: Callable[[Judged], str],
    aliases: frozenset[str],
) -> ShellNode:
    """One scope of a line as a node: its text parsed, the commands
    judged in it placed by span, and the scopes evaluated from it placed
    under the command holding them.

    Args:
        kind (str): ``line`` or ``substitution``.
        key (tuple[Occurrence | None, str]): the scope: the occurrence
            its text was evaluated from, and the text.
        scopes (dict[tuple[Occurrence | None, str], list[Judged]]): every
            scope's judgments.
        placed_of (Callable[[Judged], str]): the machine that would run
            a command.
        aliases (frozenset[str]): the alias names each scope is parsed
            with.
    """
    parent, text = key
    mine: dict[tuple[int, int], list[Judged]] = {}
    for one in scopes.get(key, []):
        mine.setdefault((one.occurrence.start, one.occurrence.end), []).append(
            one
        )
    nested: list[tuple[Occurrence, tuple[Occurrence | None, str]]] = []
    for other in scopes:
        at = other[0]
        if at is not None and at.parent == parent and at.source == text:
            nested.append((at, other))
    nested.sort(key=lambda pair: (pair[0].start, pair[0].end))

    def take(start: int, end: int) -> list[ShellNode]:
        inside = [
            pair
            for pair in nested
            if start <= pair[0].start and pair[0].end <= end
        ]
        for pair in inside:
            nested.remove(pair)
        return [
            _scope_node(
                "line"
                if (at.start, at.end) == (start, end)
                else "substitution",
                other,
                scopes,
                placed_of,
                aliases,
            )
            for at, other in inside
        ]

    def convert(node: Any) -> list[ShellNode | CommandExplanation]:
        start, end = node.start_byte, node.end_byte
        if node.type in (NodeType.COMMAND, NodeType.TEST_COMMAND):
            kids = tuple(take(start, end))
            ones = mine.pop((start, end), [])
            if not ones:
                return [ShellNode("command", get_text(node), kids)]
            return [
                _command_of(
                    one, get_text(node), kids if i == 0 else (), placed_of
                )
                for i, one in enumerate(ones)
            ]
        if scope_kind(node) == ScopeKind.SUBSTITUTION:
            return list(take(start, end))
        inner = [
            part for child in node.named_children for part in convert(child)
        ]
        shape = SHAPES.get(node.type)
        if shape is None:
            return inner
        return [ShellNode(shape, get_text(node), tuple(inner))]

    children: list[ShellNode | CommandExplanation] = convert(
        parse(text, aliases)
    )
    # The shell's own spelling: a scope's text can carry a byte no UTF-8
    # encodes (`env` running `$'\xff'`), and the offsets are the
    # parser's, counted on these bytes.
    raw = encode_text(text)
    for (start, end), ones in mine.items():
        spoken = decode_text(raw[start:end])
        children.extend(
            _command_of(one, spoken, (), placed_of) for one in ones
        )
    children.extend(take(0, len(raw)))
    return ShellNode(kind, text, tuple(children))


def _command_of(
    one: Judged,
    text: str,
    children: tuple[ShellNode, ...],
    placed_of: Callable[[Judged], str],
) -> CommandExplanation:
    """One command's public explanation.

    Args:
        one (Judged): the command's judgment and place.
        text (str): its source text.
        children (tuple[ShellNode, ...]): the scopes it runs in turn.
        placed_of (Callable[[Judged], str]): the machine that would run
            it, empty for the workspace.
    """
    judgment = one.judgment
    outcome, reason, source = _verdict_of(judgment)
    machine = placed_of(one)
    return CommandExplanation(
        command=judgment.command,
        words=judgment.words,
        exit_code=judgment.exit_code,
        stderr=judgment.stderr,
        outcome=outcome,
        reason=reason,
        source=source,
        answers=judgment.answers,
        decision=judgment.decision,
        machine=machine,
        text=text,
        children=children,
    )

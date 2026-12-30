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
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Any

from mirage.shell.helpers import (
    get_case_items,
    get_case_word,
    get_function_name,
    get_if_branches,
    get_text,
    is_backgrounded,
    literal_word,
)
from mirage.shell.node_kind import (
    NodeKind,
    ScopeKind,
    background_pipeline,
    connection_runs_right,
    node_kind,
    scope_kind,
)
from mirage.shell.types import NodeType
from mirage.workspace.node.constants import INERT, REDIRECT_TYPES
from mirage.workspace.node.judgment import Judgment
from mirage.workspace.node.verdict import by_default
from mirage.workspace.node.walk import (
    changes_pipeline_options,
    pipeline_walk,
    stage_forks,
    words_of,
)
from mirage.workspace.session import SessionState
from mirage.workspace.session.shell_dirs import tilde_homes


@dataclass(frozen=True, slots=True)
class Traced:
    """What a line does as :func:`line_status` follows it.

    Args:
        exit_code (int): what the line would return.
        ran (tuple[Judgment, ...]): the refusals it would print, in
            order.
        calls (frozenset[tuple[int, int, int]]): the judgments, by span
            and place among their span's, of the commands that call a
            function the shell has defined when they run.
        reached (frozenset[tuple[int, int, int]]): the judgments the
            fold reached, run or skipped.
        at (Mapping[int, frozenset[str]]): for each node the fold
            enters, by where it starts, the functions defined when it
            runs, which is what a line it runs in turn sees.
        bodies (Mapping[int, frozenset[str]]): for each definition the
            line runs, by where it starts, the functions defined at
            every command that calls it, which is what its body sees.
    """

    exit_code: int
    ran: tuple[Judgment, ...]
    calls: frozenset[tuple[int, int, int]]
    reached: frozenset[tuple[int, int, int]]
    at: Mapping[int, frozenset[str]]
    bodies: Mapping[int, frozenset[str]]


def line_status(
    tree: Any,
    commands: Mapping[tuple[int, int], Sequence[Judgment]],
    redirects: Mapping[tuple[int, int], Sequence[Judgment]],
    session: SessionState,
) -> Traced:
    """The exit code a line would return and the refusals it would print
    on the way, read off the line's control flow with every command let
    through taken to succeed: a list returns its last statement's
    status, ``&&`` and ``||`` skip what bash skips, a pipeline returns
    its last stage's (its last failing one under ``pipefail``), ``!``
    inverts a command or a whole pipeline, an ``if`` runs the branch its
    condition picks, a loop its body once when its condition lets it in,
    a ``case`` the arm its word certainly matches (an arm before it
    whose pattern is a glob leaves it unknown, and none runs), a
    statement sent to the background (``&``) 0, and a node whose
    redirect no command owns is refused fails with 1 without running. A
    function definition, a call to a function and the lines a command
    runs in turn (``$( )``, ``bash -c``, ``eval``) answer 0.

    The fold also follows which functions the shell has defined: a
    definition counts once it runs, one in a subshell or a pipeline
    stage or a substitution is gone when that child shell ends, and one
    on a branch the line skips never counts; a function's body sees the
    functions defined at every call of it, and a line a command runs in
    turn the functions defined where that command stands, its own
    substitutions folded as child shells before it. A tree root's own
    decision about a command that calls such a function is no refusal
    (``is_tool``).

    Args:
        tree (Any): the line, parsed.
        commands (Mapping[tuple[int, int], Sequence[Judgment]]): each
            command's judgments on the typed line, by span.
        redirects (Mapping[tuple[int, int], Sequence[Judgment]]): the
            judgments of the redirects no command owns, by the span of
            the node they open for.
        session (SessionState): the shell whose pipeline options are read.
    """
    ran: list[Judgment] = []
    calls: set[tuple[int, int, int]] = set()
    reached: set[tuple[int, int, int]] = set()
    defined: set[str] = set()
    at: dict[int, frozenset[str]] = {}
    starts: dict[str, list[int]] = {}
    seen: dict[str, set[str]] = {}

    def refused(judgments: Sequence[Judgment], runs: bool) -> int:
        first = next((j for j in judgments if j.exit_code), None)
        if first is None or not runs:
            return 0
        ran.append(first)
        return first.exit_code

    pipeline = pipeline_walk()
    homes = tilde_homes(session)
    # The status fold uses the session's pipefail at line entry.
    pipefail = session.shell_options.get("pipefail", False)

    def forked(
        node: Any, runs: bool, *, body: bool = False, background: bool = False
    ) -> int:
        nonlocal pipeline
        kept = set(defined)
        outer = pipeline
        pipeline = dataclasses.replace(outer, background=background)
        try:
            return (
                statements(node.children, runs) if body else status(node, runs)
            )
        finally:
            pipeline = outer
            defined.clear()
            defined.update(kept)

    def statements(nodes: Sequence[Any], runs: bool) -> int:
        code = 0
        for node in nodes:
            if not node.is_named or node.type in INERT:
                continue
            if is_backgrounded(node):
                forked(node, False, background=background_pipeline(node))
                code = 0
            else:
                code = status(node, runs)
        return code

    def command(span: tuple[int, int], runs: bool) -> int:
        kept: list[Judgment] = []
        for place, judgment in enumerate(commands.get(span, ())):
            key = (*span, place)
            reached.add(key)
            if judgment.command in defined and by_default(judgment):
                calls.add(key)
                if judgment.command in seen:
                    seen[judgment.command] &= defined
                else:
                    seen[judgment.command] = set(defined)
            else:
                kept.append(judgment)
        return refused(kept, runs)

    def status(node: Any, runs: bool) -> int:
        kind = node_kind(node)
        scope = scope_kind(node, kind)
        span = (node.start_byte, node.end_byte)
        at.setdefault(node.start_byte, frozenset(defined))
        code = refused(redirects.get(span, ()), runs)
        if code:
            return code
        if kind in (NodeKind.COMMAND, NodeKind.TEST):
            for sub in _substitutions(node.children):
                status(sub, runs)
            code = command(span, runs)
            if kind == NodeKind.COMMAND and not pipeline.options_may_change:
                head = next(
                    (
                        c
                        for c in node.named_children
                        if c.type == NodeType.COMMAND_NAME
                    ),
                    None,
                )
                name = None if head is None else literal_word(head)
                if (
                    head is not None
                    and name is None
                    or name in session.functions
                    or name in pipeline.functions
                    or name in ("shopt", "set", "command", "builtin")
                ):
                    pipeline.options_may_change = changes_pipeline_options(
                        words_of(node, homes), session, pipeline
                    )
            return code
        if kind == NodeKind.REDIRECT:
            for sub in _substitutions(node.named_children[1:]):
                status(sub, runs)
            body = node.named_children[:1]
            if not body or body[0].type in REDIRECT_TYPES:
                return 0
            return status(body[0], runs)
        if kind == NodeKind.LIST:
            left, op, right = (
                node.children[0],
                node.children[1],
                node.children[-1],
            )
            code = status(left, runs)
            goes = connection_runs_right(op.type, code)
            later = status(right, runs and goes)
            return later if goes else code
        if scope == ScopeKind.PIPELINE:
            stages = list(node.named_children)
            negated = (
                bool(stages) and stages[0].type == NodeType.NEGATED_COMMAND
            )
            if negated:
                stages[0] = stages[0].named_children[-1]
            codes = [
                forked(stage, runs)
                if stage_forks(index == len(stages) - 1, session, pipeline)
                else status(stage, runs)
                for index, stage in enumerate(stages)
            ]
            if pipefail:
                code = next((c for c in reversed(codes) if c), 0)
            else:
                code = codes[-1] if codes else 0
            return (0 if code else 1) if negated else code
        if kind == NodeKind.NEGATED:
            return 0 if statements(node.children, runs) else 1
        if scope in (ScopeKind.FORK, ScopeKind.SUBSTITUTION):
            return forked(node, runs, body=True)
        if kind == NodeKind.IF:
            branches, else_body = get_if_branches(node)
            code = 0
            taken = False
            for head, body in branches:
                live = runs and not taken
                hit = statements(head, live) == 0 and live
                result = statements(body, hit)
                if hit:
                    code, taken = result, True
            if else_body is not None:
                live = runs and not taken
                result = statements(else_body, live)
                if live:
                    code = result
            return code
        if scope == ScopeKind.REPEATED and kind in (
            NodeKind.WHILE,
            NodeKind.UNTIL,
        ):
            loop = [
                c for c in node.named_children if c.type == NodeType.DO_GROUP
            ]
            head = [c for c in node.children if c.type != NodeType.DO_GROUP]
            until = kind == NodeKind.UNTIL
            entered = runs and (statements(head, runs) == 0) != until
            code = statements(loop, entered)
            return code if entered else 0
        if scope == ScopeKind.DEFERRED:
            name = get_function_name(node)
            pipeline.functions |= {name}
            if runs:
                defined.add(name)
                starts.setdefault(name, []).append(node.start_byte)
            return 0
        if kind == NodeKind.CASE:
            arm = _case_arm(node)
            code = 0
            for index, (_, body, _) in enumerate(get_case_items(node)):
                hit = runs and index == arm
                result = statements(body, hit)
                if hit:
                    code = result
            return code
        if scope == ScopeKind.REPEATED:
            loop = [
                c for c in node.named_children if c.type == NodeType.DO_GROUP
            ]
            return statements(loop, runs)
        return statements(node.children, runs)

    code = status(tree, True)
    return Traced(
        code,
        tuple(ran),
        frozenset(calls),
        frozenset(reached),
        at,
        {
            start: frozenset(seen.get(name, ()))
            for name, places in starts.items()
            for start in places
        },
    )


def _substitutions(nodes: Sequence[Any]) -> list[Any]:
    """The outermost substitutions (``$( )``, ``<( )``) among a command's
    words or a statement's redirects, which run, each in a child shell,
    before the command does.

    Args:
        nodes (Sequence[Any]): the words or redirects, parsed.
    """
    found: list[Any] = []
    for node in nodes:
        if scope_kind(node) == ScopeKind.SUBSTITUTION:
            found.append(node)
        else:
            found.extend(_substitutions(node.children))
    return found


def _case_arm(node: Any) -> int | None:
    """The arm of a ``case`` its word certainly matches: the first whose
    pattern is the word itself or a bare ``*``, when the word is literal
    and no arm before it holds a pattern only the shell's matcher can
    decide (a glob, a quote, an expansion). None when no arm is certain.

    Args:
        node (Any): the ``case_statement``.
    """
    word = literal_word(get_case_word(node))
    if word is None:
        return None
    for index, (patterns, _, _) in enumerate(get_case_items(node)):
        for pattern in patterns:
            text = get_text(pattern)
            if text == "*" or text == word:
                return index
            if any(mark in text for mark in "*?[]\\'\"$`"):
                return None
    return None

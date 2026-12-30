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

from dataclasses import dataclass
from enum import StrEnum
from typing import Any

from mirage.shell.constants import REDIRECT_NODE_TYPES
from mirage.shell.helpers import get_pipeline_stages, get_redirects
from mirage.shell.types import NodeType as NT
from mirage.shell.types import TSNodeLike


class NodeKind(StrEnum):
    """Statement kinds the executor dispatches on.

    `node_kind` owns every node-type check, including the
    lookahead that distinguishes `select` from `for`, `until` from
    `while` and a `(( ))` command from a `{ }` group.
    """

    COMMENT = "comment"
    PROGRAM = "program"
    TIMED = "timed"
    COMMAND = "command"
    PIPELINE = "pipeline"
    LIST = "list"
    REDIRECT = "redirect"
    SUBSHELL = "subshell"
    COMPOUND = "compound"
    ARITH = "arith"
    IF = "if"
    FOR = "for"
    CFOR = "cfor"
    SELECT = "select"
    WHILE = "while"
    UNTIL = "until"
    CASE = "case"
    FUNCTION_DEF = "function_def"
    DECLARATION = "declaration"
    UNSET = "unset"
    TEST = "test"
    NEGATED = "negated"
    VAR_ASSIGN = "var_assign"
    VAR_ASSIGNS = "var_assigns"
    UNSUPPORTED = "unsupported"


class ScopeKind(StrEnum):
    """How a statement or word body can reach the enclosing shell."""

    SHARED = "shared"
    FORK = "fork"
    PIPELINE = "pipeline"
    SUBSTITUTION = "substitution"
    REPEATED = "repeated"
    DEFERRED = "deferred"


_SCOPE_KINDS = {
    NodeKind.SUBSHELL: ScopeKind.FORK,
    NodeKind.PIPELINE: ScopeKind.PIPELINE,
    NodeKind.FOR: ScopeKind.REPEATED,
    NodeKind.CFOR: ScopeKind.REPEATED,
    NodeKind.SELECT: ScopeKind.REPEATED,
    NodeKind.WHILE: ScopeKind.REPEATED,
    NodeKind.UNTIL: ScopeKind.REPEATED,
    NodeKind.FUNCTION_DEF: ScopeKind.DEFERRED,
}


def scope_kind(node: TSNodeLike, kind: NodeKind | None = None) -> ScopeKind:
    """Classify a parsed node's execution scope."""
    if node.type in (NT.COMMAND_SUBSTITUTION, NT.PROCESS_SUBSTITUTION):
        return ScopeKind.SUBSTITUTION
    return _SCOPE_KINDS.get(kind or node_kind(node), ScopeKind.SHARED)


def background_pipeline(node: TSNodeLike) -> bool:
    """Whether the shell spawned for a background job owns a pipeline,
    rather than run a list that ends in one (``a && b <f | c &``), which
    the parse puts inside it."""
    command = (
        get_redirects(node)[0]
        if node.type == NT.REDIRECTED_STATEMENT
        else node
    )
    return (
        command is not None
        and node_kind(command) == NodeKind.PIPELINE
        and get_pipeline_stages(command).lead is None
    )


@dataclass(frozen=True, slots=True)
class PipelineScope:
    lastpipe: bool
    monitor: bool
    background_pipeline: bool


def pipeline_stage_forks(last: bool, scope: PipelineScope) -> bool:
    """Only the last stage of a foreground pipeline can run in its caller."""
    return (
        not last
        or not scope.lastpipe
        or scope.monitor
        or scope.background_pipeline
    )


def connection_runs_right(op: str | None, status: int) -> bool:
    """Whether the left status lets the next command of a list run."""
    if op == NT.AND:
        return status == 0
    if op == NT.OR:
        return status != 0
    return True


_SIMPLE_KINDS = {
    NT.COMMENT: NodeKind.COMMENT,
    NT.PROGRAM: NodeKind.PROGRAM,
    NT.TIMED_STATEMENT: NodeKind.TIMED,
    NT.COMMAND: NodeKind.COMMAND,
    NT.PIPELINE: NodeKind.PIPELINE,
    NT.LIST: NodeKind.LIST,
    NT.REDIRECTED_STATEMENT: NodeKind.REDIRECT,
    NT.SUBSHELL: NodeKind.SUBSHELL,
    NT.COMPOUND_STATEMENT: NodeKind.COMPOUND,
    NT.IF_STATEMENT: NodeKind.IF,
    NT.CASE_STATEMENT: NodeKind.CASE,
    NT.FUNCTION_DEFINITION: NodeKind.FUNCTION_DEF,
    NT.DECLARATION_COMMAND: NodeKind.DECLARATION,
    NT.UNSET_COMMAND: NodeKind.UNSET,
    NT.TEST_COMMAND: NodeKind.TEST,
    NT.NEGATED_COMMAND: NodeKind.NEGATED,
    NT.VARIABLE_ASSIGNMENT: NodeKind.VAR_ASSIGN,
    NT.VARIABLE_ASSIGNMENTS: NodeKind.VAR_ASSIGNS,
    NT.C_STYLE_FOR_STATEMENT: NodeKind.CFOR,
}

# Statement kinds that are not pipelines of their own: they run other
# statements and report the last one's status, so `${PIPESTATUS[@]}`
# after them is whatever the last pipeline inside them left (bash:
# `{ false | true; }` keeps `1 0`, `! false | true` keeps `1 0`).
# Everything else, a simple command, a function call, a subshell, an
# assignment, a `(( ))`, is a pipeline of one segment and stamps its
# own status. A redirected statement is not here because it is as
# transparent as what it redirects (`pipeline_transparent` looks
# inside). A list is not here either: its left side is closed by the
# list handler and its right side by the list's own boundary, so
# `false | true && true` reports the `true`; a list that short-circuits
# carries its left pipeline to that boundary (`carry_status`).
_PIPELINE_TRANSPARENT_KINDS = frozenset(
    {
        NodeKind.COMPOUND,
        NodeKind.IF,
        NodeKind.FOR,
        NodeKind.CFOR,
        NodeKind.SELECT,
        NodeKind.WHILE,
        NodeKind.UNTIL,
        NodeKind.CASE,
        NodeKind.NEGATED,
        NodeKind.TIMED,
        NodeKind.FUNCTION_DEF,
    }
)


def pipeline_transparent(node: Any) -> bool:
    """Whether a statement leaves ``PIPESTATUS`` to the pipelines inside
    it rather than stamping its own exit status.

    Args:
        node (Any): parsed node of the statement that just finished.
    """
    kind = node_kind(node)
    if kind == NodeKind.REDIRECT:
        # A redirected statement is as transparent as what it redirects:
        # `{ false | true; } >f` keeps the group's record, while
        # `echo hi >f` and `cat </missing` are a simple command's own
        # one-segment status whether or not the redirect opened. A bare
        # redirect (`>f`) runs the empty command, one segment too.
        inner = next(
            (
                child
                for child in node.named_children
                if child.type not in REDIRECT_NODE_TYPES
            ),
            None,
        )
        return inner is not None and pipeline_transparent(inner)
    return kind in _PIPELINE_TRANSPARENT_KINDS


_SIMPLE_COMMAND_KINDS = frozenset(
    {
        NodeKind.COMMAND,
        NodeKind.DECLARATION,
        NodeKind.UNSET,
        NodeKind.VAR_ASSIGN,
        NodeKind.VAR_ASSIGNS,
    }
)


# What a redirect, a ``!`` and a ``time`` leave to the statement they are on.
_WRAPPING_KINDS = frozenset(
    {NodeKind.REDIRECT, NodeKind.NEGATED, NodeKind.TIMED}
)


def simple_command(node: Any) -> bool:
    """Whether a statement is a simple command: a command word, a
    function call or a declaration, not a compound command.

    A child shell forked to run one (a pipeline stage, a ``&`` job) is
    that command, so an error that ends it reports the status the shell
    itself would exit with (``: ${U?} &`` is 127); a compound command
    forked the same way reports a subshell's (``{ : ${U?}; } &`` is 1).

    Args:
        node (Any): parsed node of the statement.
    """
    kind = node_kind(node)
    if kind == NodeKind.REDIRECT:
        inner = next(
            (
                child
                for child in node.named_children
                if child.type not in REDIRECT_NODE_TYPES
            ),
            None,
        )
        return inner is None or simple_command(inner)
    return kind in _SIMPLE_COMMAND_KINDS


def runs_exit_action(node: TSNodeLike, background_stage: bool = False) -> bool:
    """Whether a shell forked for one statement, a pipeline stage or a
    job, runs the EXIT action the statement sets as it ends. bash's does
    after a simple command, a subshell or a group, though not after a
    group that is a stage of a background pipeline, and leaves without it
    after any other compound command or a list.

    Args:
        node (TSNodeLike): the statement.
        background_stage (bool): it is a stage of a background pipeline.
    """
    while node_kind(node) in _WRAPPING_KINDS and node.named_children:
        node = node.named_children[0]
    kind = node_kind(node)
    return (
        kind in _SIMPLE_COMMAND_KINDS
        or kind == NodeKind.SUBSHELL
        or (kind == NodeKind.COMPOUND and not background_stage)
    )


def node_kind(node: Any) -> NodeKind:
    """Classify a parsed node into the shared statement kind.

    Args:
        node (Any): parsed node.

    Returns:
        NodeKind: statement kind, or UNSUPPORTED for node types
        neither walker implements (future grammar additions).
    """
    ntype = node.type
    simple = _SIMPLE_KINDS.get(ntype)
    if simple == NodeKind.COMPOUND and node.children:
        if node.children[0].type == NT.ARITH_OPEN:
            return NodeKind.ARITH
    if simple is not None:
        return simple
    if ntype == NT.FOR_STATEMENT:
        if node.children and node.children[0].type == NT.SELECT:
            return NodeKind.SELECT
        return NodeKind.FOR
    if ntype == NT.WHILE_STATEMENT:
        if node.children and node.children[0].type == NT.UNTIL:
            return NodeKind.UNTIL
        return NodeKind.WHILE
    return NodeKind.UNSUPPORTED

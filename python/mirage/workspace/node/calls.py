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
from collections.abc import Iterable, Mapping, Sequence
from typing import Any

from mirage.policy import Occurrence
from mirage.shell.helpers import (
    get_function_name,
    is_backgrounded,
    literal_word,
)
from mirage.shell.parse.names import walk_tree
from mirage.shell.types import NodeType
from mirage.workspace.lookup.constants import SHELL_ONLY_BUILTINS
from mirage.workspace.mount import MountRegistry
from mirage.workspace.node.constants import FUNCTION_DROPPERS, WORD_TYPES
from mirage.workspace.node.inner_lines import runs_function
from mirage.workspace.node.judgment import Judged
from mirage.workspace.node.verdict import by_default, in_folder
from mirage.workspace.node.walk import Walked


def drops_functions(nodes: Iterable[Any]) -> bool:
    """Whether a line has a word that can take a function away or run
    text in this shell (``FUNCTION_DROPPERS``), so which names are
    functions where a command stands is the run's to know.

    Args:
        nodes (Iterable[Any]): the line's nodes.
    """
    return any(
        node.type == NodeType.UNSET_COMMAND
        or (
            node.type in WORD_TYPES and literal_word(node) in FUNCTION_DROPPERS
        )
        for node in nodes
    )


def runs_a_function(item: Walked, registry: MountRegistry) -> bool:
    """Whether a walked command calls a function: one the session holds
    (``runs_function``), or one the line defines before it, which
    shadows the name as a held one does unless the shell keeps the name
    (``SHELL_ONLY_BUILTINS``).

    Args:
        item (Walked): the command, where it stands.
        registry (MountRegistry): registry holding the command layers.
    """
    head = item.words[0].text
    return head is not None and (
        runs_function(head, item.session, registry)
        or (
            item.pipeline is not None
            and head in item.pipeline.functions
            and head not in SHELL_ONLY_BUILTINS
        )
    )


def with_calls(
    tree: Any, judged: Sequence[Judged], origin: Occurrence | None
) -> list[Judged]:
    """The line's judgments with ``Judged.defined`` set on a word the
    line has surely made a function call by the time it runs. The rule
    is kept narrow so it never has to follow the shell: the word heads
    a simple command of the line itself or of a function body the line
    defines; the line defines a function of that name before it as one
    of its top-level statements, not sent to the background, so under
    no ``&&``, ``||``, ``!``, pipeline, compound command or
    substitution, where it may not run or may not last; and no word of
    the line, nor any command it is judged to run, can take a function
    away or run text in this shell (``FUNCTION_DROPPERS``). Anything
    else stays a folder's refusal, held with the line. The words of such
    a call that a wrapper's grammar reads as a command
    (``timeout 1 rm f``) never run, so they are let through with it. It
    is worked out
    only when a folder entry's root refuses some command, the one
    verdict ``defined`` changes.

    Args:
        tree (Any): the line, parsed.
        judged (Sequence[Judged]): the line's command judgments.
        origin (Occurrence | None): the node the line was evaluated
            from, None for a typed line.
    """
    if not any(
        one.judgment.exit_code and by_default(one.judgment) and in_folder(one)
        for one in judged
    ):
        return list(judged)
    base = tree.start_byte
    defined: dict[str, int] = {}
    for node in tree.named_children:
        if is_backgrounded(node):
            continue
        definition = node
        if node.type == NodeType.REDIRECTED_STATEMENT and node.named_children:
            definition = node.named_children[0]
        if definition.type == NodeType.FUNCTION_DEFINITION:
            defined.setdefault(
                get_function_name(definition), node.end_byte - base
            )
    if not defined:
        return list(judged)
    nodes = list(walk_tree(tree))
    if any(
        one.judgment.command in FUNCTION_DROPPERS for one in judged
    ) or drops_functions(nodes):
        return list(judged)
    heads = {
        (node.start_byte - base, node.end_byte - base): literal_word(head)
        for node in nodes
        if node.type == NodeType.COMMAND
        for head in node.named_children
        if head.type == NodeType.COMMAND_NAME
    }
    bodies = frozenset(
        node.start_byte - base
        for node in nodes
        if node.type == NodeType.FUNCTION_DEFINITION
    )
    calls = [
        _calls_defined(one, origin, defined, heads, bodies) for one in judged
    ]
    callers = [
        one.occurrence for one, call in zip(judged, calls, strict=True) if call
    ]
    return [
        dataclasses.replace(
            one, defined=call or _runs_under(one.occurrence, callers)
        )
        for one, call in zip(judged, calls, strict=True)
    ]


def _runs_under(at: Occurrence, callers: Sequence[Occurrence]) -> bool:
    """Whether a command is spelled by the words of a call to a function
    (``timeout() { ls; }; timeout 1 rm f``), which runs the function and
    never the command.

    Args:
        at (Occurrence): the command's occurrence.
        callers (Sequence[Occurrence]): the occurrences of words that
            surely call a function.
    """
    parent = at.parent
    while parent is not None:
        if parent in callers:
            return True
        parent = parent.parent
    return False


def _calls_defined(
    one: Judged,
    origin: Occurrence | None,
    defined: Mapping[str, int],
    heads: Mapping[tuple[int, int], str | None],
    bodies: frozenset[int],
) -> bool:
    """Whether a judgment is about the head word of a simple command
    that stands, on the line or in a function body the line defines,
    after the line's top-level definition of a function of that name.

    Args:
        one (Judged): one command's judgment and place.
        origin (Occurrence | None): the node the line was evaluated
            from, None for a typed line.
        defined (Mapping[str, int]): where each function the line
            defines at its top level first ends.
        heads (Mapping[tuple[int, int], str | None]): each simple
            command's head word, by its span.
        bodies (frozenset[int]): where each function definition on the
            line starts.
    """
    at = one.occurrence
    offset = 0
    if at.parent != origin:
        parent = at.parent
        if (
            parent is None
            or parent.parent != origin
            or parent.start not in bodies
        ):
            return False
        offset = parent.start
    name = one.judgment.command
    end = defined.get(name)
    span = (offset + at.start, offset + at.end)
    return end is not None and end <= span[0] and heads.get(span) == name

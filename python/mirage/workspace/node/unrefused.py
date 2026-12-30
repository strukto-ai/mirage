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
from collections.abc import Sequence
from typing import Any

from mirage.io.yield_budget import YieldBudget
from mirage.policy import HandOff
from mirage.shell.parse import opaque_reads, referenced_names
from mirage.workspace.mount import MountRegistry
from mirage.workspace.mount.namespace import Namespace
from mirage.workspace.node.judgment import JudgmentMode, judge_words
from mirage.workspace.node.occurrence import Frame, gate_frame
from mirage.workspace.node.verdict import (
    asks_for,
    is_verdict,
    uncovered,
    verdict_refuses,
)
from mirage.workspace.node.walk import Walked, walked_line
from mirage.workspace.session import SessionState


def _defines_function(node: Any) -> bool:
    """Whether the node defines a function anywhere in its tree.

    A definition's body is walked by ``walked_line`` like any other
    scope, but it runs at invocation, not here, so a command inside one
    must not be read as the node's own: judging it would refuse a line
    that only stores text, and the read walks already charge nothing
    for it.

    Args:
        node (Any): the parsed node to scan.
    """
    stack = [node]
    while stack:
        current = stack.pop()
        if current.type == "function_definition":
            return True
        stack.extend(current.named_children)
    return False


def _sole_literal_command(
    node: Any,
    line: Any,
    session: SessionState,
    handed: HandOff,
    frames: dict[int, Frame],
) -> Walked | None:
    """The node's one fully-literal command, when nothing else in the
    node can read a name.

    A walked node's reads can be discounted only when the whole node is
    one command, every word and redirect of it is literal, it defines
    nothing, and its tree reads no name any other way: such a node
    reads only what that one command's own grammar reads, so a refusal
    of the command is a refusal of every read the node contributes.
    Anything less provable -- a second command, a word only the runtime
    can expand, a ``$NAME`` anywhere -- returns None, and the caller
    keeps the node, because some part of it may still run and read.

    Args:
        node (Any): one walked node (the line's tree or a stored body).
        line (Any): the root of the line's own tree.
        session (SessionState): the session the line runs in.
        handed (HandOff): the line's hand-off.
        frames (dict[int, Frame]): the frames the pass has read
            (``gate_frame``).
    """
    if _defines_function(node):
        return None
    frame = gate_frame(node, line, session, handed, frames)
    items = list(walked_line(node, session, frame))
    if len(items) != 1:
        return None
    item = items[0]
    if any(word.text is None for word in (*item.words, *item.redirects)):
        return None
    if referenced_names(node) or opaque_reads(node):
        return None
    return items[0]


async def _command_refused(
    item: Walked,
    registry: MountRegistry,
    namespace: Namespace | None,
    handed: HandOff,
    cancel: asyncio.Event | None,
    line: bool = False,
) -> bool:
    """Whether one walked command is refused on its text, resolving an
    unanswered ask through the decisions the gate reads.

    Args:
        item (Walked): the command's words, redirect targets, the
            session it is judged in and its place on the line.
        registry (MountRegistry): registry holding the policies, the
            decisions and the CLI installs.
        namespace (Namespace | None): the link table.
        handed (HandOff): the line's hand-off.
        cancel (asyncio.Event | None): the run's kill channel.
        line (bool): whether the command is the whole line, which runs
            nothing at all once a tree's root refuses it.
    """
    explained = [
        one
        async for one in judge_words(
            dataclasses.replace(item, intrinsic=False),
            registry,
            namespace,
            JudgmentMode.PREPASS,
        )
    ]
    # The profile refusing the line's one command on words no glob
    # can change means nothing runs. A line it hands on, or a line handed
    # on to it, is not enough: what runs it may not ask the gate.
    globbed = any(word.glob for word in (*item.words, *item.redirects))
    if line and explained and not globbed and uncovered(explained[0].judgment):
        return True
    for judged in explained:
        # A question about a spelling the runtime completes is the
        # gate's (``asks_for``); the node is kept, and over-keeping
        # only ever over-fetches.
        if not is_verdict(judged) or not asks_for(judged):
            continue
        if await verdict_refuses(judged, registry, handed, cancel):
            return True
    return False


async def unrefused_nodes(
    nodes: Sequence[Any],
    session: SessionState,
    registry: MountRegistry,
    namespace: Namespace | None,
    handed: HandOff,
    budget: YieldBudget,
    as_program: bool,
    cancel: asyncio.Event | None = None,
) -> list[Any]:
    """The walked nodes whose reads an env-plane fetch still serves.

    The fill derives its fetch set from this same list (``line_nodes``:
    the line's own tree first, then every stored body and alias
    expansion its words can invoke), and a fetch serves a command that
    is going to run, so refusals are judged over the same nodes reads
    are. One rule for every node: when it is one fully-literal command
    with no other read in it (``_sole_literal_command``), the gate is
    asked here on exactly the words it will read at run time, and a
    refusal discounts every read the node contributes. The line's own
    refusal drops the whole list, because nothing runs at all; a
    refused body or alias drops just itself, because the invocation
    still runs and is refused in place. A node this pass cannot prove
    silent is kept, and over-keeping only ever over-fetches.

    An ASK is resolved rather than skipped, because the fetch is itself
    an effect: contacting a secret store for a line the host then
    refuses would do a piece of exactly what was refused. A settled
    answer is read without being spent; an unanswered rule is put to
    the host now, through the same decisions the gate reads, so the answer
    lands exactly once -- an approval keeps the node and the gate
    consumes the grant, while a denial or a question left waiting drops
    it, and the line still runs into the gate, which refuses in place
    with its wording and its redirections.

    Args:
        nodes (Sequence[Any]): the line's walked set (``line_nodes``),
            the line's own tree first.
        session (SessionState): the session running the line.
        registry (MountRegistry): registry holding the policies, the
            decisions and the CLI installs.
        namespace (Namespace | None): the link table.
        handed (HandOff): the line's hand-off, on which an approval
            given here is claimed for the gate.
        budget (YieldBudget): the plan's turns.
        as_program (bool): how the line runs, as its plan read it.
        cancel (asyncio.Event | None): the run's kill channel, carried
            because an unanswered ask is put to the host here.
    """
    out: list[Any] = []
    frames: dict[int, Frame] = {}
    for position, node in enumerate(nodes):
        await budget.run()
        # Each node is read in the frame of its own tree: the line's,
        # or the one a stored body was parsed from, which is the frame
        # its gate will read it in. An alias expansion is parsed here
        # with a rest word no reader can spell (``line_nodes``), so it
        # is never one literal command and its frame goes unread; its
        # gate reads it under the word that invoked it.
        item = _sole_literal_command(node, nodes[0], session, handed, frames)
        if item is None:
            out.append(node)
            continue
        judged = dataclasses.replace(
            item, as_program=as_program if item.session is session else None
        )
        if await _command_refused(
            judged, registry, namespace, handed, cancel, position == 0
        ):
            if position == 0:
                return []
            continue
        out.append(node)
    return out

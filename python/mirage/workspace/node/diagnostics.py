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

from collections.abc import Awaitable, Callable

from mirage.io.memory import check_memory
from mirage.shell.bytes import encode_text
from mirage.shell.console import Channel
from mirage.shell.helpers import get_text
from mirage.shell.types import TSNodeLike
from mirage.shell.voice import shell_voice
from mirage.workspace.evaluation import EvaluationContext


def diagnostic_stderr(
    node: TSNodeLike | None, context: EvaluationContext
) -> bytes:
    """The stderr a statement's expansions left, in the order they spoke.

    A text diagnostic is worded as bash words it, prefixed with the
    builtin the statement names when bash names one; bytes (a
    substitution's own stderr) pass through verbatim.

    Args:
        node (TSNodeLike | None): the statement the diagnostics belong
            to, None for a compound command, which names no builtin.
        context (EvaluationContext): the evaluation holding them.
    """
    if not context.frame.diagnostics:
        return b""
    prefix = None
    parts: list[bytes] = []
    for message in context.frame.diagnostics:
        if isinstance(message, str):
            if prefix is None:
                prefix = _diagnostic_prefix(node)
            message = encode_text(prefix + message + "\n")
        parts.append(message)
    return b"".join(parts)


async def speak(
    context: EvaluationContext,
) -> Callable[[bytes], Awaitable[None]] | None:
    """Write what the running statement's words have said, ahead of what
    comes next: a substitution, or the command itself.

    Args:
        context (EvaluationContext): the evaluation holding it.

    Returns:
        Callable[[bytes], Awaitable[None]] | None: what writes there after
        it, for a substitution, whose stderr is its shell's; None when it
        is all kept for the statement's end.
    """
    if context.frame.errors is None:
        return None
    node, sink = context.frame.errors
    spoken = context.frame.spoken
    held = sum(len(part) for part in spoken)

    async def say(data: bytes) -> None:
        nonlocal held
        held += len(data)
        check_memory(held)
        spoken.append(data)
        await sink.emit(Channel.STDERR, data)

    said = diagnostic_stderr(node, context)
    context.frame.diagnostics.clear()
    if said:
        await say(said)
    return say


def _diagnostic_prefix(node: TSNodeLike | None) -> str:
    head = get_text(node).split(None, 1)[0] if node is not None else ""
    if head in {
        "export",
        "declare",
        "local",
        "readonly",
        "read",
        "printf",
        "let",
    }:
        return f"{shell_voice()}{head}: "
    return shell_voice()

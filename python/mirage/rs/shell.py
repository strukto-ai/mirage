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

from collections.abc import Iterable, Mapping
from typing import Literal, TypeAlias

from mirage._rs import ShellNode, ShellParse, ShellTree
from mirage._rs import print_parsed_function as _print_parsed_function
from mirage._rs import print_shell_function as _print_shell_function
from mirage._rs import print_shell_job as _print_shell_job
from mirage._rs import print_shell_node as _print_shell_node
from mirage.io.yield_budget import turn
from mirage.shell.bytes import decode_text, encode_text

RawValue: TypeAlias = str | dict[int, str] | dict[str, str] | None
Managed: TypeAlias = tuple[str, str, str, bool]
ShellRecord: TypeAlias = tuple[RawValue, str, Managed | None]
# A C-style for expression's nodes and the sibling that ends its text.
ShellSlot: TypeAlias = tuple[list[ShellNode], ShellNode | None]

PrintMode = Literal["command", "loop_head", "case_head"]


def _alias_pairs(aliases: Mapping[str, str]) -> list[tuple[bytes, bytes]]:
    return [
        (key.encode("utf-8"), encode_text(value))
        for key, value in aliases.items()
    ]


def print_shell_function(
    name: str, source: str, aliases: Mapping[str, str]
) -> str:
    """Send shell bytes and alias pairs to the native function printer."""
    return decode_text(
        _print_shell_function(
            encode_text(name), encode_text(source), _alias_pairs(aliases)
        )
    )


def print_parsed_function(
    name: str, node: ShellNode, aliases: Mapping[str, str]
) -> str:
    """Print the definition owning a checked native shell node."""
    return decode_text(
        _print_parsed_function(encode_text(name), node, _alias_pairs(aliases))
    )


def print_shell_node(node: ShellNode, mode: PrintMode) -> str:
    """Print a checked native shell node."""
    return decode_text(_print_shell_node(node, mode))


def print_shell_job(node: ShellNode) -> list[str]:
    """Print the stages of a job from a checked native shell node."""
    return [decode_text(text) for text in _print_shell_job(node)]


def parse_shell(
    source: str | bytes, aliases: Iterable[str] = (), extglob: bool = True
) -> ShellTree:
    """Parse a line with mirage's own bash parser.

    The tree reads the line with each heredoc body folded into it as a
    ``<`` redirect from a double-quoted word and its line continuations
    dropped; its nodes walk as ``TSNodeLike``, and ``error`` holds bash's
    refusal of a line it cannot read.

    Args:
        source (str | bytes): the program; in text, a lone surrogate
            stands for the byte it escapes.
        aliases (Iterable[str]): the names the shell expands as aliases;
            one is a command where a command starts, never a reserved word.
        extglob (bool): whether extglob's pattern groups are on.
    """
    if isinstance(source, str):
        source = source.encode("utf-8", "surrogateescape")
    return ShellTree(source, list(aliases), extglob)


async def parse_shell_async(
    source: str, aliases: Iterable[str], extglob: bool
) -> ShellTree:
    """Let the line's task receive cancellation between parser batches."""
    parse = ShellParse(
        source.encode("utf-8", "surrogateescape"), list(aliases), extglob
    )
    try:
        while (tree := parse.advance()) is None:
            await turn()
        # A timer can become due in the final batch or during layout.
        try:
            await turn()
            return tree
        finally:
            del tree
    finally:
        # An exception traceback can keep the coroutine frame alive.
        del parse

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

import re
from collections.abc import Sequence

from mirage.shell.helpers import get_text
from mirage.shell.types import NodeType as NT
from mirage.shell.types import TSNodeLike

NAME_RE = re.compile(r"[A-Za-z_][A-Za-z0-9_]*")
ESCAPED_RE = re.compile(r"\\.", re.DOTALL)
# What stands in a word's bare spelling for anything not typed bare: an
# escaped character, or a whole quoted or expanded piece.
QUOTED = "\0"


def _bare(node: TSNodeLike) -> str:
    """A word as typed, with one ``QUOTED`` for each escaped character
    and for each quoted or expanded piece, so what is left is only what
    bash reads as syntax.

    Args:
        node (TSNodeLike): the word's node.
    """
    pieces = node.children if node.type == NT.CONCATENATION else [node]
    return "".join(
        ESCAPED_RE.sub(QUOTED, get_text(piece))
        if piece.type in (NT.WORD, NT.NUMBER)
        else QUOTED
        for piece in pieces
    )


def _closing(spelled: str, at: int) -> int | None:
    """Where the bracket opened at ``at`` closes, over any pair nested
    inside it; None when it never does.

    Args:
        spelled (str): a word's bare spelling.
        at (int): the index of the opening bracket.
    """
    depth = 0
    for index in range(at, len(spelled)):
        if spelled[index] == "[":
            depth += 1
        elif spelled[index] == "]":
            depth -= 1
            if depth == 0:
                return index
    return None


def _assigns(node: TSNodeLike) -> bool:
    """Whether bash reads a word as an assignment: a name, a subscript
    perhaps, then ``=`` or ``+=``, all of it typed bare. The subscript
    runs to the bracket that closes it, whatever is nested, quoted or
    expanded inside: ``k[a[1]]=``, ``k[']']=`` and ``k[$(echo ])]=`` are
    assignments, ``k[a[1]=`` and ``k[a][b]=`` are not (bash 5.2).

    Args:
        node (TSNodeLike): the word's node.
    """
    spelled = _bare(node)
    name = NAME_RE.match(spelled)
    if name is None:
        return False
    at = name.end()
    if spelled.startswith("[", at):
        close = _closing(spelled, at)
        if close is None:
            return False
        at = close + 1
    return spelled.startswith(("=", "+="), at)


def assignment_words(parts: Sequence[TSNodeLike]) -> list[bool]:
    """Which words of a command bash reads as assignments. Such a word
    neither splits nor globs: ``alias ll=ls*`` keeps its star and
    ``alias k=$v`` stays one word, as the same words after ``export``
    do.

    The reading is the parser's, made on the words as typed: the command
    word spelled ``alias`` with nothing quoted, and a word opening with
    a bare name and its ``=``. So ``\\alias k=*``, ``alias 'k'=*``,
    ``alias $n=*`` and ``command alias k=*`` split and glob like any
    other word, and so does a name that is no identifier (``alias
    ll-a=*``), bash 5.2. export, declare, typeset, readonly and local
    are not read here: the grammar parses their assignments as
    assignments.

    Args:
        parts (Sequence[TSNodeLike]): the command's word nodes, name
            first, the env prefix dropped.
    """
    if not parts or get_text(parts[0]) != "alias":
        return [False] * len(parts)
    return [at > 0 and _assigns(part) for at, part in enumerate(parts)]

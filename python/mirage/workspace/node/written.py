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

from collections.abc import Sequence
from typing import Any

from mirage.shell.helpers import get_text
from mirage.shell.types import NodeType
from mirage.workspace.node.constants import DECLARES, NAMEREFS, STORES
from mirage.workspace.node.inner_lines import Word, read_word
from mirage.workspace.node.walk import words_of


def written(ast: Any, names: frozenset[str]) -> tuple[Any, str] | None:
    """The first node anywhere on a line (a function body or a
    substitution's included) that sets one of ``names``, with the name:
    an assignment, a loop variable, a ``declare -n`` aimed at one, or a
    builtin storing into one (``read``, ``mapfile``, ``readarray``,
    ``getopts``, ``printf -v``); None when there is none.

    Args:
        ast (Any): the parsed root node.
        names (frozenset[str]): the variables asked about.
    """
    stack = [ast]
    while stack:
        node = stack.pop()
        name = _sets(node, names)
        if name is not None:
            return node, name
        kids = node.children
        if node.type == NodeType.DECLARATION_COMMAND:
            # The declaration read its assignments' names; only their
            # values are left to walk.
            kids = [
                part
                for kid in kids
                for part in (
                    kid.children
                    if kid.type == NodeType.VARIABLE_ASSIGNMENT
                    else [kid]
                )
            ]
        stack.extend(reversed(kids))
    return None


def _sets(node: Any, names: frozenset[str]) -> str | None:
    """The one of ``names`` a node sets itself (an element of it
    included), None when it sets none. A node setting a variable the gate
    cannot name (a ``declare -n`` nameref, a store into a word only the
    run expands) answers with its command's name.

    Args:
        node (Any): one parsed node.
        names (frozenset[str]): the variables asked about.
    """
    kids = node.children
    if node.type == NodeType.EXPANSION and not any(
        k.type in (":=", "=") for k in kids
    ):
        return None
    if node.type in (
        NodeType.VARIABLE_ASSIGNMENT,
        NodeType.FOR_STATEMENT,
        NodeType.EXPANSION,
    ):
        for kid in kids[:3]:
            if kid.type == NodeType.SUBSCRIPT and kid.children:
                kid = kid.children[0]
            if kid.type == NodeType.VARIABLE_NAME and get_text(kid) in names:
                return get_text(kid)
        return None
    if node.type == NodeType.DECLARATION_COMMAND:
        head = get_text(kids[0]) if kids else ""
        # An assignment is read by its name, the value aside; any other
        # word is a flag or a NAME[=VALUE] the builtin parses at run time.
        words = [
            (
                Word(
                    get_text(k.children[0]) + "=",
                    get_text(k.children[0]) + "=",
                )
                if k.type == NodeType.VARIABLE_ASSIGNMENT
                else Word(get_text(k), get_text(k))
                if k.type == NodeType.VARIABLE_NAME
                else read_word(k, None)
            )
            for k in kids[1:]
        ]
        return _declared(head, words, names)
    if node.type != NodeType.COMMAND:
        return None
    words = words_of(node, None)
    while words and words[0].value in ("command", "builtin"):
        words = words[1:]
        while words and words[0].value[:1] == "-" and words[0].value != "-":
            option = words[0].value
            words = words[1:]
            if option == "--":
                break
            if "v" in option or "V" in option:
                # `command -v`/`-V` only looks names up.
                return None
    if not words:
        return None
    head = words[0].value
    if head in DECLARES:
        return _declared(head, words[1:], names)
    if head == "printf":
        words = _printf_target(words[1:])
    elif head in STORES:
        words = _stored(head, words[1:])
    else:
        return None
    for word in words:
        if word.text is None:
            return head
        if word.text.split("[", 1)[0] in names:
            return word.text.split("[", 1)[0]
    return None


def _declared(
    head: str, words: Sequence[Word], names: frozenset[str]
) -> str | None:
    """The one of ``names`` a declaration builtin's words set, as
    ``_sets`` answers; none when ``declare``, ``typeset`` or ``local``
    only prints (``-p``, ``-f``, ``-F``).

    Args:
        head (str): the builtin, one of ``DECLARES``.
        words (Sequence[Word]): its words after the name, flags and
            NAME[=VALUE] operands the builtin parses at run time.
        names (frozenset[str]): the variables asked about.
    """
    if head in NAMEREFS:
        for word in words:
            if word.text is None or word.text[:1] != "-" or word.text == "--":
                break
            if any(flag in word.text for flag in "pfF"):
                return None
    for word in words:
        if word.text is None:
            return head
        if head in NAMEREFS and word.text[:1] == "-" and "n" in word.text:
            return head
        name = word.text.split("=", 1)[0].split("[", 1)[0]
        if name in names:
            return name
    return None


def _printf_target(args: Sequence[Word]) -> list[Word]:
    """The variable ``printf -v`` stores into, read off its options
    before the format; none when it prints.

    Args:
        args (Sequence[Word]): the words after ``printf``.
    """
    for at, word in enumerate(args):
        if word.text is None:
            # The run may expand it to an option, `-v NAME` among them.
            return [word]
        if word.value[:1] != "-" or word.value in ("-", "--"):
            return []
        if word.value == "-v":
            return list(args[at + 1 : at + 2])
        if word.value.startswith("-v"):
            rest = word.value[2:]
            return [Word(rest, rest)]
    return []


def _stored(head: str, args: Sequence[Word]) -> list[Word]:
    """The words a storing builtin stores into: ``read``'s operands and
    its ``-a`` array, ``mapfile``'s array, ``getopts``'s name after its
    optstring; an option's value is no target.

    Args:
        head (str): the builtin, one of ``STORES``.
        args (Sequence[Word]): the words after it.
    """
    valued = STORES[head]
    targets: list[Word] = []
    i = 0
    while i < len(args) and args[i].value[:1] == "-" and args[i].value != "-":
        word = args[i]
        i += 1
        if word.text is None:
            # The run may expand it to options that store into anything.
            return [word]
        if word.value == "--":
            break
        for at, flag in enumerate(word.value[1:], 1):
            if flag not in valued:
                continue
            rest = word.value[at + 1 :]
            value = (
                Word(rest, rest)
                if rest
                else (args[i] if i < len(args) else None)
            )
            if not rest:
                i += 1
            if flag == "a" and value is not None:
                targets.append(value)
            break
    operands = list(args[i:])
    if head == "getopts":
        operands = operands[1:2]
    elif head != "read":
        operands = operands[:1]
    return [*targets, *operands]

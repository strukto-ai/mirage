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
from collections.abc import Iterator

from mirage.commands.spec.types import Argument, CommandSpec

ENTRY_ACTIONS = frozenset({"store", "store_true", "append", "extend"})


def _entry_argument(argument: Argument) -> bool:
    option = argument.names[0].startswith("-")
    return (
        argument.action in ENTRY_ACTIONS
        and argument.env is None
        and not argument.provided_by
        and not argument.text_when
        and not argument.numeric_shorthand
        and argument.short_value
        and not argument.attached_only
        and all(re.fullmatch(r"[^|\s]+", c) for c in argument.choices)
        and argument.nargs in ((None,) if option else (None, "?", "*"))
    )


def entry_node(node: CommandSpec) -> bool:
    """Whether one line states the node's whole grammar: a subcommand
    whose every argument is a plain flag, boolean, repeatable flag or
    operand, or a group that takes no options over such subcommands.

    Args:
        node (CommandSpec): the node.
    """
    if node.subcommands:
        return not node.arguments and all(
            entry_node(child) for child in node.subcommands
        )
    return (
        not node.old_option_style
        and node.operand_base is None
        and not node.ignore_tokens
        and all(_entry_argument(argument) for argument in node.arguments)
    )


def leaves(
    node: CommandSpec, path: tuple[str, ...] = ()
) -> Iterator[tuple[tuple[str, ...], CommandSpec]]:
    """Every subcommand under ``node`` that runs, with its verbs.

    Args:
        node (CommandSpec): the node.
        path (tuple[str, ...]): the verbs from the root to ``node``.
    """
    if not node.subcommands:
        yield path, node
        return
    for child in node.subcommands:
        yield from leaves(child, (*path, child.name))

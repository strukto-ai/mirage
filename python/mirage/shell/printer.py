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


from collections.abc import Callable, Mapping

from mirage.rs.shell import (
    PrintMode,
    print_parsed_function,
    print_shell_function,
    print_shell_job,
    print_shell_node,
)
from mirage.shell.parse.program import shell_node
from mirage.shell.types import NodeType, TSNodeLike


class _Aliases:
    def __init__(
        self, values: Mapping[str, str], parse: Callable[[str], TSNodeLike]
    ) -> None:
        self.values = values
        self.parse = parse


def stored_function_text(
    name: str, source: str, aliases: Mapping[str, str] | None = None
) -> str:
    """Render a stored function as ``declare -f`` and ``type`` print it.

    Args:
        name (str): the function's stored name.
        source (str): its definition as shell source.
        aliases (Mapping[str, str] | None): the aliases it was read with.
    """
    return print_shell_function(name, source, aliases or {})


def function_text(
    name: str, body: list[TSNodeLike], aliases: _Aliases | None = None
) -> str:
    """Render a function from its parsed body.

    Args:
        name (str): the displayed function name.
        body (list[TSNodeLike]): the defining program's body nodes.
        aliases (_Aliases | None): the alias values from definition time.
    """
    first = body[0]
    native = shell_node(first)
    if native is None and first.type == NodeType.REDIRECTED_STATEMENT:
        children = first.children
        if first.parent is None and children:
            native = shell_node(children[0])
    if native is None:
        raise ValueError("shell printer requires a parsed node")
    return print_parsed_function(
        name, native, aliases.values if aliases else {}
    )


def _live_text(node: TSNodeLike, mode: PrintMode) -> str:
    native = shell_node(node)
    if native is None:
        raise ValueError("shell printer requires a parsed node")
    return print_shell_node(native, mode)


def loop_head(node: TSNodeLike) -> str:
    """A ``for`` or ``select`` loop's first line as ``set -x`` prints it.

    Args:
        node (TSNodeLike): the loop.
    """
    return _live_text(node, "loop_head")


def case_head(node: TSNodeLike) -> str:
    """A ``case`` statement's first line as ``set -x`` prints it.

    Args:
        node (TSNodeLike): the case statement.
    """
    return _live_text(node, "case_head")


def job_texts(node: TSNodeLike) -> list[str]:
    """What ``jobs`` names a background job by: the text of each stage of
    a pipeline, or of the one command it is, as the shell prints them.

    Args:
        node (TSNodeLike): the job's command.
    """
    native = shell_node(node)
    if native is None:
        raise ValueError("shell printer requires a parsed node")
    return print_shell_job(native)


def command_text(node: TSNodeLike) -> str:
    """A command as the shell reports it in a job diagnostic.

    Args:
        node (TSNodeLike): the command or its redirected parent.
    """
    return _live_text(node, "command")

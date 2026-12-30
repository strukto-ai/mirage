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
from collections.abc import Mapping

from mirage.commands.builtin.utils.constants import STDIN_OPERAND
from mirage.commands.cli.types import CLI
from mirage.commands.spec import CommandSpec
from mirage.commands.spec.constants import (
    STDIN_DASH_COMMANDS,
    STDIN_DASH_LEADING,
)
from mirage.commands.spec.standard import (
    has_injected_help,
    has_injected_version,
)
from mirage.commands.spec.types import FlagValue
from mirage.commands.types import Command, CommandFnResult, Context
from mirage.core.api.base import BackendClient, ConfigClient
from mirage.errors.fs import enoent
from mirage.io.types import ByteSource, IOResult
from mirage.types import PathSpec
from mirage.workspace.executor.command.handler import HandlerVoice


async def _tree_root(
    client: BackendClient,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> CommandFnResult:
    """A command tree's root, which never runs: the executor walks the
    tree and runs the leaf the line names (``MountEntry.run_leaf``).

    Args:
        client (BackendClient): the mount's client.
        paths (list[PathSpec]): path operands.
        texts (list[str]): text operands.
        ctx (Context): the command's context.
    """
    name = ctx.spec.name if ctx.spec is not None else "?"
    raise RuntimeError(f"{name}: a command tree runs the leaf its walk names")


def tree_command(cli: CLI) -> Command:
    """The command a mount registers for a command tree: its root, under
    the tree's name.

    The tree runs on the mount's client, so it declares none of an
    installation's own: no config, no client, no script, no runtime.

    Args:
        cli (CLI): the tree.

    Raises:
        ValueError: The tree declares an installation's own setting.
    """
    name = cli.spec.name
    for setting, own in (
        ("config_model", cli.config_model is not None),
        ("client", cli.client is not ConfigClient),
        ("script", cli.script is not None),
        ("program", cli.program is not None),
    ):
        if own:
            raise ValueError(
                f"cli {name!r}: a command tree on a mount runs on the "
                f"mount's client; it cannot declare {setting}"
            )
    return Command(
        name=name,
        spec=cli.spec,
        vfs=None,
        filetype=None,
        fn=_tree_root,
        write=any(
            handler.write or handler.write_when or handler.write_if is not None
            for handler in cli.handlers.values()
        ),
    )


def answers_itself(cmd: Command, flags: Mapping[str, FlagValue]) -> bool:
    """Whether a line asks for the help or version mirage gives a command
    that declares none, so its handler never runs.

    Args:
        cmd (Command): the command.
        flags (Mapping[str, FlagValue]): the line's options.
    """
    return (flags.get("help") is True and has_injected_help(cmd.spec)) or (
        flags.get("version") is True and has_injected_version(cmd.spec)
    )


def stdin_operands(cmd_name: str, count: int) -> int:
    """How many leading operands of a line name standard input by ``-``.

    Args:
        cmd_name (str): the command.
        count (int): how many operands the line has.
    """
    if cmd_name not in STDIN_DASH_COMMANDS:
        return 0
    return STDIN_DASH_LEADING.get(cmd_name, count)


def named_by(flags: Mapping[str, FlagValue]) -> list[PathSpec]:
    """The files a line's options name, without one the parser read as
    standard input.

    Args:
        flags (Mapping[str, FlagValue]): the line's options.
    """
    return [
        item
        for value in flags.values()
        for item in (value if isinstance(value, list) else [value])
        if isinstance(item, PathSpec) and item.virtual != STDIN_OPERAND.virtual
    ]


def missing(
    voice: HandlerVoice, path: PathSpec
) -> tuple[ByteSource | None, IOResult]:
    """What a command says that met a file that is not there.

    Args:
        voice (HandlerVoice): how the command words a failure.
        path (PathSpec): the file, as the line named it.
    """
    printed, stderr, code = voice.fail(enoent(path))
    return printed, IOResult(exit_code=code, stderr=stderr)


def named_spec(cmd: Command, cmd_name: str) -> CommandSpec:
    """The grammar a handler sees at ``ctx.spec``, named for the command
    it runs as (python3 or python, js or node).

    Args:
        cmd (Command): the handler about to run.
        cmd_name (str): the command name the mount runs.
    """
    if cmd.spec.name == cmd_name:
        return cmd.spec
    return dataclasses.replace(cmd.spec, name=cmd_name)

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

from collections.abc import Collection, Mapping
from dataclasses import dataclass, field, replace
from types import MappingProxyType
from typing import Any, Callable, Literal, NamedTuple

from pydantic import BaseModel

from mirage.accessor.base import Accessor, NOOPAccessor
from mirage.commands.cli.mcp.types import MCPSource
from mirage.commands.spec.compile import argument_dest, compile_spec
from mirage.commands.spec.flag_view import FlagBag
from mirage.commands.spec.types import (
    Argument,
    CommandSpec,
    FlagValue,
    WordKind,
)
from mirage.core.openapi.types import OpenAPISource
from mirage.runtime.constants import HOST, IN_PROCESS, SCRIPT_MACHINES
from mirage.runtime.types import ScriptSource
from mirage.types import Limit, PathSpec

# The group-level flag bag the walk accumulates, keyed by canonical
# dashed spelling like ParsedArgs.flags.
WalkFlagBag = FlagBag[FlagValue]


class HelpCommandRoot(CommandSpec):
    """A CLI where leading help flags dispatch to the help command with its topics."""


@dataclass(frozen=True)
class DefaultCommandRoot(CommandSpec):
    """A CLI whose first subcommand handles options supplied at the root.

    The first subcommand takes the line only when it opens with an option
    and one of its words names a trigger, ``--name``, ``--name=...`` or the
    bare ``-n`` of its first letter: ast-grep runs ``run`` so for a pattern
    or a kind, and answers any other line at the root.

    Args:
        triggers (tuple[str, ...]): the option names, without dashes, that
            select the first subcommand.
    """

    triggers: tuple[str, ...] = ()


@dataclass(frozen=True)
class GroupedCommand(CommandSpec):
    """A clap node with argument groups. One of the required group's
    options must be typed, and clap's usage lines name them together as
    ``<--a <A>|--b <B>>``. The other groups are the ones clap's derive
    makes of each flattened struct: clap names one in the usage line of a
    refused ``--flag=value`` once a member has been typed, in place of
    its members.

    Args:
        required_group (tuple[str, ...]): the group's options, by canonical
            spelling, in the order clap names them.
        groups (tuple[tuple[str, ...], ...]): the other groups, each its
            members (option spellings and operand names) in clap's order.
        empty_operands (tuple[str, ...]): operands clap lets take no value
            (``num_args(0..)``), whose usage slot stays square once typed.
    """

    required_group: tuple[str, ...] = ()
    groups: tuple[tuple[str, ...], ...] = ()
    empty_operands: tuple[str, ...] = ()


@dataclass(frozen=True)
class OptionalCommandRoot(GroupedCommand):
    """A clap tree root whose verb may be left out, as himalaya's: its
    usage lines name ``[COMMAND]`` where clap's other roots say
    ``<COMMAND>``, and a bare line prints its help on stdout and exits 0
    where another clap root refuses it on stderr with exit 2."""


FlagKind = Literal["str", "int", "float", "bool", "json"]


@dataclass(frozen=True)
class FlagInput:
    """One option of a flag-mode leaf and the property of the argument
    object it sets.

    Args:
        option (str): the option's spelling, such as ``--pull-number``.
        key (str): the property it sets, as the schema spells it.
        kind (FlagKind): how its text becomes a JSON value: as a string,
            a whole or other number, a boolean or a JSON text.
        many (bool): whether it repeats, one item per occurrence.
        negation (str | None): a boolean's ``--no-`` spelling, which sets
            it false; None when it has none.
        required (bool): whether a boolean must be given one way or the
            other; the parser checks every other required option itself.
    """

    option: str
    key: str
    kind: FlagKind
    many: bool = False
    negation: str | None = None
    required: bool = False


@dataclass(frozen=True)
class CLIHandler:
    """Execution and policy for one command path.

    Args:
        fn (Callable | None): callback receiving ``(accessor, paths,
            texts, ctx)``, the same ``Context`` a command gets; None only
            for a script installation.
        write (bool): whether invoking the command may mutate state.
        write_when (tuple[str, ...]): options, by canonical spelling,
            that make a leaf otherwise read-only a writer on the line
            that carries them.
        limit (Limit | None): default execution and output limits.
    """

    fn: Callable[..., Any] | None = None
    write: bool = False
    limit: Limit | None = None
    write_when: tuple[str, ...] = ()

    def writes(self, options: Collection[str]) -> bool:
        """Whether this invocation may mutate state.

        Args:
            options (Collection[str]): the options the line carries, by
                canonical spelling (``leaf_options``).
        """
        return self.write or any(o in options for o in self.write_when)


@dataclass(frozen=True)
class CLI:
    """Bind a command tree to handlers and installation configuration.

    Args:
        spec (CommandSpec): the shared grammar, including subcommands.
        handlers (Mapping[str, CLIHandler]): canonical paths below the
            root, separated by spaces; the root leaf uses an empty key.
        config_model (type[BaseModel] | None): installation config schema.
        vfs_only (bool): configured handlers access files exclusively through
            the workspace dispatcher.
        accessor (Callable[..., Accessor]): builds the install's
            accessor from its validated config, once per install; a CLI
            that reaches no service keeps ``NOOPAccessor``.
        script (ScriptSource | None): program owning the whole installation.
        machine (str): the machine it runs on: ``in_process``, or for a
            script also ``host``.
        runtime (str | None): the runtime that runs the script on that
            machine; None for the first that speaks its language.
        mcp (MCPSource | None): the MCP tool list the tree was built
            from, so a snapshot rebuilds it without the server.
        openapi (OpenAPISource | None): the operations the tree was
            built from, so a snapshot rebuilds it without the spec.
        flat (bool): install each subcommand as a command of its own
            rather than under one head word; the install's name then
            names the entry, not a command.
    """

    spec: CommandSpec
    handlers: Mapping[str, CLIHandler] = field(default_factory=dict)
    config_model: type[BaseModel] | None = None
    accessor: Callable[..., Accessor] = NOOPAccessor
    script: ScriptSource | None = None
    machine: str = IN_PROCESS
    runtime: str | None = None
    mcp: MCPSource | None = None
    openapi: OpenAPISource | None = None
    vfs_only: bool = False
    flat: bool = False

    def __post_init__(self) -> None:
        handlers = dict(self.handlers)
        if self.script is not None:
            handlers.setdefault("", CLIHandler())
            if not self.spec.arguments:
                object.__setattr__(
                    self, "spec", replace(self.spec, add_help=False)
                )
        object.__setattr__(self, "handlers", MappingProxyType(handlers))
        _validate_cli(self)


def placement_error(
    machine: str, runtime: str | None, script: bool
) -> str | None:
    """Why a CLI cannot run where it is placed; None when it can.

    A handler or MCP CLI runs in Mirage's own process. A script runs on
    a machine whose runtime Mirage hands it to, under the rules a
    ``machines:`` entry of that provider follows.

    Args:
        machine (str): the machine it runs on.
        runtime (str | None): the runtime it names there.
        script (bool): whether a script serves the CLI.
    """
    if not script:
        if machine != IN_PROCESS:
            return f"runs on {IN_PROCESS} only, not {machine!r}"
        if runtime is not None:
            return "runtime names what runs a script; it takes script"
        return None
    if machine not in SCRIPT_MACHINES:
        return (
            f"a script runs on {', '.join(SCRIPT_MACHINES)}, not {machine!r}"
        )
    if machine == HOST and runtime is not None:
        return "a host runs its own programs, not a runtime"
    return None


def _validate_cli(cli: CLI) -> None:
    """Validate bindings and every node before installing a CLI.

    Args:
        cli (CLI): definition being constructed.
    """
    name = cli.spec.name
    if cli.script is not None and cli.mcp is not None:
        raise ValueError(f"cli {name!r}: an MCP tree takes no script")
    if cli.script is not None and cli.openapi is not None:
        raise ValueError(f"cli {name!r}: an OpenAPI tree takes no script")
    if cli.script is not None:
        if cli.spec.subcommands:
            raise ValueError(
                f"cli {name!r}: a script serves the whole program"
            )
        if cli.config_model is not None:
            raise ValueError(
                f"cli {name!r}: script config is opaque; it cannot declare config_model"
            )
        if cli.accessor is not NOOPAccessor:
            raise ValueError(
                f"cli {name!r}: a script reaches its service itself; "
                "it cannot declare accessor"
            )
        if any(handler.fn is not None for handler in cli.handlers.values()):
            raise ValueError(
                f"cli {name!r}: a node takes fn or script, not both"
            )
    if cli.flat and (cli.script is not None or not cli.spec.subcommands):
        raise ValueError(f"cli {name!r}: only subcommands can be flat")
    if cli.flat and cli.spec.arguments:
        raise ValueError(
            f"cli {name!r}: a flat CLI's own arguments would be unreachable"
        )
    refused = placement_error(cli.machine, cli.runtime, cli.script is not None)
    if refused is not None:
        raise ValueError(f"cli {name!r}: {refused}")
    leaves = _validate_tree(cli.spec, (), {})
    missing = leaves - cli.handlers.keys()
    extra = cli.handlers.keys() - leaves
    if missing:
        raise ValueError(
            f"cli {name!r}: missing handlers for {sorted(missing)!r}"
        )
    if extra:
        raise ValueError(
            f"cli {name!r}: handlers do not name leaves: {sorted(extra)!r}"
        )
    if cli.script is None and any(
        handler.fn is None for handler in cli.handlers.values()
    ):
        raise ValueError(f"cli {name!r}: each leaf needs a handler fn")


def _validate_tree(
    node: CommandSpec,
    path: tuple[str, ...],
    ancestors: Mapping[str, Argument | None],
) -> set[str]:
    """Validate a command tree and return its canonical leaf paths.

    Args:
        node (CommandSpec): root or child grammar.
        path (tuple[str, ...]): canonical path below the root.
        ancestors (Mapping[str, Argument | None]): destinations already
            supplied by parents, each with the option that declares it.
            A node may repeat its parent's very object, which is how a
            program's global option stays legal at every level.
    """
    if not node.name or any(ch.isspace() for ch in node.name):
        raise ValueError(
            f"cli name {node.name!r} must be a single non-empty word"
        )
    for alias in node.aliases:
        if not alias or any(ch.isspace() for ch in alias):
            raise ValueError(
                f"cli {node.name!r}: alias {alias!r} must be a single non-empty word"
            )
    compiled = compile_spec(node)
    options = {argument_dest(option): option for option in compiled.options}
    own = {dest: options.get(dest) for dest in compiled.dest.values()}
    for dest in own.keys() & ancestors.keys():
        if own[dest] is None or own[dest] is not ancestors[dest]:
            raise ValueError(
                f"option {dest!r} collides with subcommand {' '.join(path)!r}"
            )
    if not node.subcommands:
        return {" ".join(path)}
    if compiled.positional or compiled.rest is not None:
        raise ValueError(
            f"cli {node.name!r}: positional arguments belong on leaves"
        )
    seen: set[str] = set()
    leaves: set[str] = set()
    for child in node.subcommands:
        for word in (child.name, *child.aliases):
            if word in seen:
                raise ValueError(
                    f"cli {node.name!r}: duplicate subcommand {word!r}"
                )
            seen.add(word)
        leaves.update(
            _validate_tree(child, (*path, child.name), {**ancestors, **own})
        )
    return leaves


@dataclass(frozen=True, slots=True)
class WalkWord:
    """One word a walk consumed before its leaf: a verb, a group option
    or a group option's value.

    Args:
        kind (WordKind): SUBCOMMAND, OPTION or VALUE.
        option (str | None): for an option word carrying its value
            attached (``-Cb``, ``--file=x``), the option as typed.
        path (PathSpec | None): the PATH value the word carries,
            resolved as the run resolves it.
    """

    kind: WordKind
    option: str | None = None
    path: PathSpec | None = None


@dataclass(frozen=True)
class WalkResult:
    """A resolved leaf and remaining argv, or a rendered help/refusal.

    Args:
        leaf (CommandSpec | None): resolved grammar; None for rendered output.
        path (tuple[str, ...]): canonical subcommand names below the head.
        words (tuple[WalkWord, ...]): what each word the walk consumed
            before the leaf's is, in argv order.
        group_flags (WalkFlagBag): group flags keyed by canonical spelling.
        present (tuple[str, ...]): the group flags the line carries, typed
            or filled from the environment, never a declared default.
        operand_bases (tuple[PathSpec, ...]): ordered directory changes.
        argv (tuple[str, ...]): remaining words for the leaf parser.
        output (bytes): rendered help or refusal when leaf is None.
        stream (Literal["stdout", "stderr"]): destination for output.
        exit_code (int): exit status for rendered output.
    """

    leaf: "CommandSpec | None" = None
    path: tuple[str, ...] = ()
    words: tuple["WalkWord", ...] = ()
    group_flags: WalkFlagBag = field(default_factory=FlagBag)
    present: tuple[str, ...] = ()
    operand_bases: tuple[PathSpec, ...] = ()
    argv: tuple[str, ...] = ()
    output: bytes = b""
    stream: Literal["stdout", "stderr"] = "stdout"
    exit_code: int = 0


class LeafParse(NamedTuple):
    """How a CLI leaf's words are parsed, the one setting the run and a
    policy's reading of the line share.

    Args:
        spec (CommandSpec): the grammar to parse with: the leaf, with
            the injected ``--help`` or a script's pass-through rest.
        mirage_help (bool): whether the injected ``--help`` is
            mirage's to answer.
        unknown_is_operand (bool): whether an undeclared dashed word is
            an operand; under the cobra dialect it is an error.
        abbreviations (tuple[str, ...] | None): git's full long-option
            table for the verb, which resolves an abbreviated long
            option; None for any other program.
    """

    spec: CommandSpec
    mirage_help: bool
    unknown_is_operand: bool
    abbreviations: tuple[str, ...] | None


def flat_commands(cli: CLI) -> dict[str, CLI]:
    """The commands a flat CLI installs: each subcommand, and each of
    its aliases, as a CLI of its own whose root is that subcommand.

    Args:
        cli (CLI): the flat CLI.
    """
    commands: dict[str, CLI] = {}
    for sub in cli.spec.subcommands:
        handlers = {
            ("" if path == sub.name else path.removeprefix(f"{sub.name} ")): h
            for path, h in cli.handlers.items()
            if path == sub.name or path.startswith(f"{sub.name} ")
        }
        command = CLI(
            spec=replace(sub, usage_style=cli.spec.usage_style),
            handlers=handlers,
            config_model=cli.config_model,
            accessor=cli.accessor,
            machine=cli.machine,
            runtime=cli.runtime,
            vfs_only=cli.vfs_only,
        )
        for word in (sub.name, *sub.aliases):
            commands[word] = command
    return commands

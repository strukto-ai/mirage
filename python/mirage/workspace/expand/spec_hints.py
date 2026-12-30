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

import logging
from collections.abc import Mapping, Sequence
from dataclasses import replace
from typing import NamedTuple

from mirage.commands.builtin.utils.stream import is_stdin
from mirage.commands.cli.walk import walk
from mirage.commands.spec import SPECS, constants
from mirage.commands.spec.builtins import is_search_command, registered_spec
from mirage.commands.spec.parser import parse_command
from mirage.commands.spec.types import CommandSpec, ValueType, WordKind
from mirage.rs.find import find_layout
from mirage.shell.errors import DiscardSignal
from mirage.types import PathSpec
from mirage.utils.errors import CycleError
from mirage.utils.glob_walk import unmark_globs
from mirage.view.types import SessionAccess
from mirage.workspace.dispatcher.reader import NamespaceReader
from mirage.workspace.expand.classify.path import classify_bare_path
from mirage.workspace.expand.globs import (
    GlobOptions,
    expand_boundary_globs,
    resolve_globs,
)
from mirage.workspace.mount import MountEntry, MountRegistry

logger = logging.getLogger(__name__)


class CommandGrammar(NamedTuple):
    spec: CommandSpec | None
    search_mount: MountEntry | None = None
    mixed_search: bool = False
    expanded: dict[int, list[str | PathSpec] | DiscardSignal] | None = None


def search_targets(
    name: str,
    spec: CommandSpec,
    registry: MountRegistry,
    cwd: str,
    argv: Sequence[str],
) -> dict[int, PathSpec]:
    """Classify builtin positional targets by their original argument slot."""
    literal = [unmark_globs(word) for word in argv]
    parsed = parse_command(spec, literal, cwd, name)
    targets: dict[int, PathSpec] = {}
    for slot, word in enumerate(argv):
        if (
            parsed.word_roles[slot] is not WordKind.OPERAND
            or parsed.word_kinds[slot] != "path"
            or not word
        ):
            continue
        path = classify_bare_path(word, registry, cwd)
        if isinstance(path, PathSpec) and not is_stdin(path):
            targets[slot] = path
    return targets


async def spec_for_command(
    name: str,
    registry: MountRegistry,
    cwd: str,
    argv: Sequence[str] | None = None,
    reader: NamespaceReader | None = None,
    glob_options: GlobOptions | None = None,
    shell_globs: bool = False,
    access: SessionAccess | None = None,
) -> CommandGrammar:
    """Find the spec that classifies a mount command's words.

    Installed CLIs own their grammar. A mount command uses the selected
    invocation's spec, whether flat or a tree, so the same registration
    classifies the words and runs the command. A fallback flat command
    without declared arguments leaves path inference to the cwd/shared
    grammar; injected help/version options do not declare operand roles.

    Args:
        name (str): expanded command name.
        registry (MountRegistry): mount registry.
        cwd (str): current working directory.
        argv (Sequence[str] | None): actual invocation words, None for discovery.
        reader (NamespaceReader | None): session-visible owners and links.
        glob_options (GlobOptions | None): when given, expand target globs
            that the shell would expand before admission.
        shell_globs (bool): all path globs need shell expansion.
        access (SessionAccess | None): owner of the command selection.
    """
    install = registry.tools.get(name)
    if install is not None:
        return CommandGrammar(install.cli.spec)
    literal = None if argv is None else [unmark_globs(word) for word in argv]
    mount = (
        registry.command_mount(name, [], cwd, access)
        if literal is None
        else registry.invocation_mount(name, [], cwd, literal, access)
    )
    local = _local_spec(name, registry, cwd, mount)
    if (
        not is_search_command(name)
        or reader is None
        or argv is None
        or literal is None
        or (mount is not None and mount.cli_for(name) is not None)
    ):
        return CommandGrammar(local)

    spec = registered_spec(name, SPECS[name])
    kinds = (
        spec_word_kinds(local, list(argv), name) if local is not None else []
    )
    owners: set[str] = set()
    operands: list[PathSpec] = []
    expanded: dict[int, list[str | PathSpec] | DiscardSignal] = {}
    for slot, path in search_targets(name, spec, registry, cwd, argv).items():
        group: list[str | PathSpec] = [path]
        if path.pattern and glob_options is not None:
            try:
                if shell_globs or path.dotted:
                    group = await resolve_globs(
                        group, registry, links=reader, options=glob_options
                    )
                else:
                    group = await expand_boundary_globs(
                        group, registry, reader
                    )
            except DiscardSignal as exc:
                # The selected grammar may still read this slot as text.
                expanded[slot] = exc
                continue
            if group != [path]:
                expanded[slot] = group
        for target in group:
            if not isinstance(target, PathSpec):
                continue
            virtual = unmark_globs(target.virtual)
            if not reader.visible(virtual):
                continue
            try:
                effective = reader.follow(virtual)
            except CycleError as exc:
                logger.debug(
                    "cannot determine search owner for %s: %s", virtual, exc
                )
                continue
            owner = reader.mount_of(effective)
            if owner is not None:
                owners.add(owner)
                if slot < len(kinds) and kinds[slot] == "path":
                    operands.append(replace(target, virtual=effective))
    if len(owners) > 1:
        return CommandGrammar(spec, mixed_search=True, expanded=expanded)
    selected = registry.invocation_mount(name, operands, cwd, literal, access)
    selected_spec = selected.spec_for(name) if selected is not None else None
    return CommandGrammar(
        selected_spec or local,
        selected if operands else None,
        expanded=expanded,
    )


def _local_spec(
    name: str, registry: MountRegistry, cwd: str, mount: MountEntry | None
) -> CommandSpec | None:
    if mount is not None:
        spec = mount.spec_for(name)
        if spec is not None and (
            mount.cli_for(name) is not None
            or any(
                arg is not constants.HELP_OPTION
                and arg is not constants.VERSION_OPTION
                for arg in spec.arguments
            )
        ):
            return spec
    spec = registry.mount_for(cwd).spec_for(name)
    if spec is not None:
        return spec
    return SPECS.get(name)


def spec_word_kinds(
    spec: CommandSpec,
    argv: list[str],
    name: str = "",
    env: Mapping[str, str] | None = None,
) -> list[ValueType | None]:
    """Classify argv words into per-position operand kinds.

    Delegates to parse_command so flag syntax (clusters, --flag=value,
    multiple flags, provided_by) classifies identically to dispatch.
    Kinds are positional, not value sets, so the same word can be TEXT
    in one slot and PATH in another (`grep '*.txt' *.txt`). A flag token
    is TEXT even when it carries a path (`sort -o/data/s1.txt`): the
    parser resolves the value, and the shape heuristic would read the
    whole word as a path under the cwd.

    find's ``-exec`` is the one grammar a spec cannot state (an option
    whose argument is a program, up to a terminator), so its words are
    overridden to TEXT here: the rest slot would otherwise read
    ``echo``, ``{}`` and ``;`` as start points. A command tree's words
    are walked first, as its line runs: the verbs and group options are
    TEXT, and the leaf's words are its grammar's, its undeclared dashed
    words operands, as a CLI leaf parses them, under the session
    environment the run walks with: a required group option it fills
    would otherwise stop the walk short of the leaf.

    Examples:
        cat file.txt           → [PATH]
        grep pattern file.txt  → [TEXT, PATH]
        find /data -name *.txt → [PATH, TEXT, TEXT]
        sort -o/d/s.txt in.txt → [TEXT, PATH]

    Args:
        spec (CommandSpec): command specification with flags/positional/rest.
        argv (list[str]): command arguments (without command name).
        name (str): the command name, which is what says the words are
            find's.
        env (Mapping[str, str] | None): the session environment a
            command tree's walk reads ``Argument.env`` from.
    """
    # parse_command classifies ignore_tokens as TEXT itself, so there is
    # nothing to override here: leaving them None sent `find \( ... \)`
    # back to the shape heuristic, which read "(" as the bare path "/(".
    literal = [unmark_globs(word) for word in argv]
    if spec.subcommands:
        result = walk(name, spec, literal, "/", env)
        if result.leaf is None:
            return ["str"] * len(literal)
        lead: list[ValueType | None] = ["str"] * (
            len(literal) - len(result.argv)
        )
        return lead + list(
            parse_command(
                result.leaf,
                list(result.argv),
                cwd="/",
                cmd_name=name,
                env=env,
                unknown_is_operand=True,
            ).word_kinds
        )
    kinds = list(
        parse_command(
            spec, literal, cwd="/", cmd_name=name, env=env
        ).word_kinds
    )
    if name == "find":
        for start, end in find_layout(literal).spans:
            for i in range(start, end + 1):
                kinds[i] = "str"
    return kinds


def spec_word_bases(
    spec: CommandSpec,
    argv: list[str],
    cwd: str,
    name: str = "",
    env: Mapping[str, str] | None = None,
) -> list[str | None] | None:
    """Per-position base directories for a spec that declares one.

    tar's -C is a chdir for the operands typed after it, so those words
    are not relative to the session cwd at all. The parser already walks
    the line positionally, so it is what says where each word stood;
    this asks it, and only for the one command family that can answer
    (None everywhere else, so 92 of 93 specs pay nothing). A command
    tree's leaf declares its own, so a tree is walked to the leaf first,
    as ``spec_word_kinds`` walks it.

    Args:
        spec (CommandSpec): command specification.
        argv (list[str]): command arguments (without command name).
        cwd (str): the working directory the line was typed under.
        name (str): the command name.
        env (Mapping[str, str] | None): the session environment a
            command tree's walk reads ``Argument.env`` from.
    """
    literal = [unmark_globs(word) for word in argv]
    if spec.subcommands:
        result = walk(name, spec, literal, cwd, env)
        if result.leaf is None or result.leaf.operand_base is None:
            return None
        lead: list[str | None] = [None] * (len(literal) - len(result.argv))
        return lead + list(
            parse_command(
                result.leaf,
                list(result.argv),
                cwd=cwd,
                cmd_name=name,
                env=env,
                unknown_is_operand=True,
            ).word_bases
        )
    if spec.operand_base is None:
        return None
    return list(parse_command(spec, literal, cwd=cwd, env=env).word_bases)

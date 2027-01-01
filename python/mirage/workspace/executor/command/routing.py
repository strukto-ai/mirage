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
import functools
from collections.abc import Callable, Sequence

from mirage.commands.builtin.constants import PROGRAM_FILE_KEYS
from mirage.commands.builtin.generic.awk import is_assignment
from mirage.commands.builtin.generic.grep import recurses
from mirage.commands.builtin.generic.rg import run_mode
from mirage.commands.builtin.utils.paths import dot_refusal
from mirage.commands.builtin.utils.stream import attached_stat, stdin_target
from mirage.commands.cli.types import CLI
from mirage.commands.spec import SPECS, parse_command, parse_to_kwargs
from mirage.commands.spec.builtins import is_builtin_grammar, is_search_command
from mirage.commands.spec.constants import (
    OWN_OPTION_LOOP,
    REFUSED,
    STDIN_DASH_COMMANDS,
    STDIN_DASH_LEADING,
)
from mirage.commands.spec.flag_view import FlagView
from mirage.commands.spec.types import CommandSpec, WordKind
from mirage.errors.classify import classify
from mirage.errors.types import FsCondition
from mirage.io.async_line_iterator import SharedInput
from mirage.io.types import (
    ByteSource,
    DeviceInput,
    DirectoryInput,
    UnreadableInput,
)
from mirage.rs.find import find_layout
from mirage.shell.constants import STDIN_ENTRY, STDIN_PATHS
from mirage.types import Follow, PathSpec, StatFn
from mirage.workspace.dispatcher.reader import NamespaceReader
from mirage.workspace.expand.classify.path import classify_bare_path
from mirage.workspace.mount import MountRegistry

# The commands that follow an operand naming standard input to what it has
# open, where their options follow a link; any other reads it as its input.
STDIN_FOLLOWERS = frozenset({"ls", "dir", "vdir", "find", "du"})

# Commands a bare invocation points at the working directory, mapped to
# the typed spelling their synthetic operand carries. GNU find/tree/du/
# ls behave exactly as if `.` had been typed (./-prefixed output); GNU
# grep -r and bare rg print bare relative names (empty raw). Two gates:
# grep only defaults under -r/-R (and ignores stdin, GNU's rule); rg
# yields to an attached stdin, even an empty one (its readable-stdin
# rule), unless `-f -` reads it for patterns or --files lists. All pinned on
# debian:stable-slim / ripgrep 14.
CWD_DEFAULT_RAW = {
    "grep": "",
    "rg": "",
    "find": ".",
    "tree": ".",
    "du": ".",
    "ls": ".",
    "dir": ".",
    "vdir": ".",
}

# The path options whose file the handler itself reads or writes through
# the dispatcher, keyed by command, valued by kwarg name: curl's -o and
# -D, jq's --rawfile and --slurpfile, rg's --ignore-file, and grep's
# --exclude-from, which the executor reads with the pattern files. Like a
# program file, such a file is no operand of the mount the line runs on, so
# it routes nothing: the line runs where its positional operands (or the
# cwd) put it, and `-o` and `-D` on two mounts, or `--slurpfile` over a
# process substitution, is not cross-mount.
DISPATCH_FLAG_KEYS: dict[str, tuple[str, ...]] = {
    "curl": ("output", "dump_header"),
    "grep": ("exclude_from",),
    "rg": ("ignore_file",),
    "jq": ("rawfile", "slurpfile"),
}


def default_cwd_operand(
    parts: list[str | PathSpec],
    cmd_name: str,
    registry: MountRegistry,
    cwd: str,
    stdin: ByteSource | None,
) -> PathSpec | None:
    """The synthetic cwd operand for a CWD_DEFAULT_RAW command typed bare.

    Injected before routing, so mount resolution, fan-out across
    descendant mounts, and :func:`respell_raw` treat it exactly like a
    typed operand; backends never see the difference.

    Args:
        parts (list[str | PathSpec]): classified command words.
        cmd_name (str): command name (a CWD_DEFAULT_RAW key).
        registry (MountRegistry): mount registry resolving the cwd.
        cwd (str): session working directory.
        stdin (ByteSource | None): the line's stdin, consulted for rg.
    """
    spec = SPECS.get(cmd_name)
    if spec is None:
        return None
    # A typed `-` goes back to the parser as itself, as it does from
    # `parse_flags`, so `rg -f -` reads as stdin rather than a file `/-`.
    argv = [
        ("-" if p.raw_path == "-" else p.virtual)
        if isinstance(p, PathSpec)
        else p
        for p in parts[1:]
    ]
    if cmd_name == "find":
        # Only the words before the expression can be start points: an
        # `-exec` command word or a `-newer` reference is the parser's.
        # -files0-from names the start points in their place.
        start = find_layout(argv).start
        if "-files0-from" in argv[start:]:
            return None
        argv = argv[:start]
    parsed = parse_command(spec, argv, cwd, cmd_name)
    if parsed.paths():
        return None
    if (
        cmd_name == "rg"
        and run_mode(FlagView(parse_to_kwargs(parsed), spec=spec))
        == "type_list"
    ):
        # --type-list reads no path, so there is no cwd to walk.
        return None
    if (
        cmd_name == "du"
        and FlagView(parse_to_kwargs(parsed), spec=spec).raw("files0_from")
        is not None
    ):
        # The list names the operands in the cwd's place.
        return None
    if cmd_name == "grep":
        fl = FlagView(parse_to_kwargs(parsed), spec=spec)
        if not recurses(fl):
            return None
    elif (
        cmd_name == "rg"
        and stdin is not None
        and not isinstance(stdin, (DeviceInput, DirectoryInput))
        and not (isinstance(stdin, UnreadableInput) and stdin.closed)
    ):
        fl = FlagView(parse_to_kwargs(parsed), spec=spec)
        # `-f -` reads the attached stdin for patterns first, and --files
        # lists rather than searches, and either leaves ripgrep nothing to
        # do with stdin but walk the cwd instead. A stdin that is no file,
        # FIFO or socket (`< /dev/null`, `< dir`), or no descriptor at all
        # (`<&-`), is not searched either (grep_cli::is_readable_stdin,
        # ripgrep 14.1.1).
        if "-" not in fl.as_list("file") and not fl.as_bool("files"):
            return None
    operand = classify_bare_path(".", registry, cwd)
    if not isinstance(operand, PathSpec):
        return None
    return dataclasses.replace(operand, raw_path=CWD_DEFAULT_RAW[cmd_name])


async def walked_stdin(
    parts: list[str | PathSpec],
    stdin: ByteSource | None,
    stat: StatFn,
    follow: Callable[[str], str],
) -> list[str | PathSpec]:
    """A command's words with each operand whose dots lead to standard
    input (``nope/../dev/stdin``) walked, and one the walk refuses marked
    so: no dispatched read of the descriptor would walk it.

    Args:
        parts (list[str | PathSpec]): the classified words.
        stdin (ByteSource | None): the command's standard input.
        stat (StatFn): stats a path through the workspace.
        follow (Callable[[str], str]): the namespace's link resolution.
    """
    words = list(parts)
    for at, word in enumerate(parts):
        if (
            not isinstance(word, PathSpec)
            or word.virtual not in STDIN_PATHS
            or word.dotted is None
        ):
            continue
        refusal = await dot_refusal(
            functools.partial(attached_stat, stat, stdin), word, follow
        )
        if refusal is None:
            continue
        why = classify(refusal)
        words[at] = dataclasses.replace(
            word,
            walk_error="ENOTDIR"
            if why is FsCondition.ENOTDIR
            else "ELOOP"
            if why is FsCondition.ELOOP
            else "ENOENT",
        )
    return words


def followed_stdin(
    parts: list[str | PathSpec],
    stdin: ByteSource | None,
    follows: Follow,
) -> list[str | PathSpec]:
    """A command's words with each operand naming standard input resolved
    as Linux resolves its link to the descriptor. The descriptor's own
    entry (``/dev/fd/0``) is not there with no descriptor open (``<&-``).
    A slash after the name lands on the directory a redirect opened
    (``< dir``), and is a walk that fails anywhere else: ENOTDIR on what
    is open, ENOENT on none. A command that follows the link
    (``follows``) lands on what the descriptor has open, a file, device
    or directory, or on a directory alone where it follows only to one
    (ls); an operand that lands keeps the name typed, and one neither
    resolves stands as the link itself.

    Args:
        parts (list[str | PathSpec]): the classified words.
        stdin (ByteSource | None): the command's standard input.
        follows (Follow): how the command resolves an operand's last
            component.
    """
    directory = (
        stdin
        if isinstance(stdin, DirectoryInput)
        else stdin.directory
        if isinstance(stdin, SharedInput)
        else None
    )
    folder = directory.path if directory is not None else None
    target = stdin_target(stdin)
    words: list[str | PathSpec] = []
    for word in parts:
        if (
            not isinstance(word, PathSpec)
            or word.virtual not in STDIN_PATHS
            or word.walk_error is not None
        ):
            words.append(word)
            continue
        slash = word.raw_path.endswith("/")
        lands = (
            folder
            if slash or follows is Follow.DIRECTORY
            else target
            if follows is Follow.LAST and target and target.startswith("/")
            else None
        )
        if lands is not None:
            words.append(
                dataclasses.replace(
                    PathSpec.from_str_path(lands), raw_path=word.raw_path
                )
            )
        elif target is None and (
            slash or follows is Follow.LAST or word.virtual == STDIN_ENTRY
        ):
            words.append(dataclasses.replace(word, walk_error="ENOENT"))
        elif slash:
            words.append(dataclasses.replace(word, walk_error="ENOTDIR"))
        else:
            words.append(word)
    return words


def path_flag_scopes(
    cmd_name: str, argv: list[str], cwd: str
) -> list[PathSpec]:
    spec = SPECS.get(cmd_name)
    if spec is None:
        return []
    parsed = parse_command(spec, argv, cwd, cmd_name)
    kwargs = parse_to_kwargs(parsed)
    flag_paths = list(parsed.path_flag_values)
    # A program file and a dispatched option's file are read or written
    # through the dispatcher, not on the line's mount. A pair's name
    # slots are words, never resolved paths, so they match nothing here.
    for key in (
        PROGRAM_FILE_KEYS.get(cmd_name),
        *DISPATCH_FLAG_KEYS.get(cmd_name, ()),
    ):
        if key is None:
            continue
        value = kwargs.get(key)
        for item in value if isinstance(value, list) else [value]:
            if isinstance(item, str) and item in flag_paths:
                flag_paths.remove(item)
    return [
        PathSpec(virtual=value, directory=value, vfs_path="", raw_path=value)
        for value in flag_paths
    ]


def positional_scopes(
    cmd_name: str, argv: list[str], cwd: str, words: list[str | PathSpec]
) -> list[PathSpec]:
    """The path operands a line names positionally, flag values left out.

    Classification turns every path-shaped word into a PathSpec,
    including the value of a path-valued flag, so the classified word
    list cannot tell ``tar -xf a.tar -C /mnt`` (extract INTO a mount)
    from ``tar -cf a.tar /mnt`` (archive a whole mount). Only the spec
    knows which slot a word filled, so this asks it and keeps the
    classified spec for each surviving operand, whose ``raw_path`` is
    what a message should name.

    Args:
        cmd_name (str): command name.
        argv (list[str]): the words after the command name, as typed.
        cwd (str): working directory the line was typed under.
        words (list[str | PathSpec]): the same words, classified.
    """
    spec = SPECS.get(cmd_name)
    if spec is None:
        return [p for p in words if isinstance(p, PathSpec)]
    parsed = parse_command(spec, argv, cwd, cmd_name)
    by_virtual = {p.virtual: p for p in words if isinstance(p, PathSpec)}
    return [
        by_virtual.get(
            value,
            PathSpec(
                virtual=value, directory=value, vfs_path="", raw_path=value
            ),
        )
        for value in parsed.paths()
    ]


def option_loop_exits(
    cmd_name: str, spec: CommandSpec | None, argv: list[str], cwd: str
) -> bool:
    """Whether a handler's option loop must exit before reading operands.

    Help, version and deferred refusals leave no input files to route.
    The handler still decides which answer or earlier binding error wins.

    Args:
        cmd_name (str): command name.
        spec (CommandSpec | None): the registered command's grammar.
        argv (list[str]): words after the command name.
        cwd (str): working directory.
    """
    if (
        spec is None
        or cmd_name not in OWN_OPTION_LOOP
        or not is_builtin_grammar(cmd_name, spec)
    ):
        return False
    parsed = parse_command(spec, argv, cwd, cmd_name)
    fl = FlagView(parse_to_kwargs(parsed), spec=spec)
    return bool(fl.occurrences("help", "version", REFUSED))


def routed_operands(
    cmd_name: str,
    argv: list[str],
    cwd: str,
    words: list[str | PathSpec],
    path_scopes: list[PathSpec],
) -> list[PathSpec]:
    """The classified path words that route a line.

    Classification makes a dispatched option's file a path word like any
    other, so a command in DISPATCH_FLAG_KEYS routes by its positional
    operands alone; every other command by all its path words.

    Args:
        cmd_name (str): command name.
        argv (list[str]): the words after the command name, as typed.
        cwd (str): working directory the line was typed under.
        words (list[str | PathSpec]): the same words, classified.
        path_scopes (list[PathSpec]): the line's classified path words.
    """
    if cmd_name not in DISPATCH_FLAG_KEYS:
        return path_scopes
    return positional_scopes(cmd_name, argv, cwd, words)


def routable_scopes(cmd_name: str, scopes: list[PathSpec]) -> list[PathSpec]:
    """Drop the operands that name no path from a line's routing words.

    An awk ``var=value`` operand is an assignment awk makes when its
    input reaches it, so it routes nowhere: ``awk p /data/a x=1
    /data/b`` runs on /data like the same line without it. A lone ``-``
    is standard input to the commands in ``STDIN_DASH_COMMANDS``, so it
    routes nowhere either, past ``STDIN_DASH_LEADING``'s leading
    operands only where it names an output (split's PREFIX). Builtin
    searches also read named stdin aliases from the descriptor.

    Args:
        cmd_name (str): command name.
        scopes (list[PathSpec]): the line's routing path words.
    """
    if is_search_command(cmd_name):
        return [
            path
            for path in scopes
            if path.raw_path != "-" and path.virtual not in STDIN_PATHS
        ]
    if cmd_name in STDIN_DASH_COMMANDS:
        leading = STDIN_DASH_LEADING.get(cmd_name, len(scopes))
        scopes = [
            s
            for index, s in enumerate(scopes)
            if s.raw_path != "-" or index >= leading
        ]
    if cmd_name != "awk":
        return scopes
    return [s for s in scopes if not is_assignment(s.raw_path)]


def operands_span_mounts(
    operands: list[PathSpec], reader: NamespaceReader
) -> bool:
    """Whether the followed, routable operands span visible owners."""
    first_owner = None
    for path in operands:
        owner = reader.mount_of(path)
        if owner is None:
            continue
        if first_owner is None:
            first_owner = owner
        elif first_owner != owner:
            return True
    return False


def merge_scopes(
    positional: list[PathSpec], flag_scopes: list[PathSpec]
) -> list[PathSpec]:
    """Combine positional and path-flag scopes, keeping operand order.

    Args:
        positional (list[PathSpec]): Path operands parsed from the argv tail.
        flag_scopes (list[PathSpec]): Paths carried by path-valued flags.
    """
    merged = list(positional)
    seen = {p.virtual for p in merged}
    for scope in flag_scopes:
        if scope.virtual not in seen:
            seen.add(scope.virtual)
            merged.append(scope)
    return merged


def command_tree(
    registry: MountRegistry,
    name: str,
    cwd: str,
    argv: Sequence[str] | None = None,
) -> CLI | None:
    """The command tree a head word walks: an installed CLI's, else one
    the mount serving the name registered (``MountEntry.cli_for``).

    The invocation selector chooses the mount when argv is supplied;
    discovery without argv keeps the first registered grammar. A tree's
    walk, not the flat parser, says which of its words are paths.

    Args:
        registry (MountRegistry): registry holding the CLI installs and
            the mounts.
        name (str): expanded command name.
        cwd (str): session working directory.
        argv (Sequence[str] | None): actual words select the invocation;
            None discovers the first registered grammar.
    """
    install = registry.tools.get(name)
    if install is not None:
        return install.cli
    if not registry.serves_tree(name):
        return None
    mount = (
        registry.command_mount(name, [], cwd)
        if argv is None
        else registry.invocation_mount(name, [], cwd, argv)
    )
    tree = mount.cli_for(name) if mount is not None else None
    return tree if isinstance(tree, CLI) else None


def operand_paths(
    cmd_name: str, words: Sequence[str | PathSpec], cwd: str
) -> list[PathSpec]:
    """The classified path words a builtin's grammar reads as path operands.

    Read by position, so neither an option's value nor a text operand
    (grep's pattern) counts even where its spelling repeats a path
    operand's, and a word the classifier left as text never counts.

    Args:
        cmd_name (str): command name.
        words (Sequence[str | PathSpec]): the classified words after it.
        cwd (str): working directory the line was typed under.
    """
    spec = SPECS.get(cmd_name)
    if spec is None:
        return [p for p in words if isinstance(p, PathSpec)]
    argv = [p.virtual if isinstance(p, PathSpec) else p for p in words]
    parsed = parse_command(spec, argv, cwd, cmd_name)
    return [
        p
        for p, role, kind in zip(words, parsed.word_roles, parsed.word_kinds)
        if isinstance(p, PathSpec)
        and role is WordKind.OPERAND
        and kind == "path"
    ]

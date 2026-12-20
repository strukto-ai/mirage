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
from collections.abc import Callable, Iterator, Sequence
from dataclasses import replace

from mirage.commands.builtin.general import COMMANDS as GENERAL_COMMANDS
from mirage.commands.builtin.generic_bind.factory import GENERIC_COMMANDS
from mirage.commands.cli.walk import node_help, owns_argv
from mirage.commands.spec.types import CommandSpec, UsageStyle
from mirage.context import effective_path_mode
from mirage.policy.match.decide import decide
from mirage.policy.types import CommandContext, CommandRead, Outcome
from mirage.types import MountMode, PathSpec
from mirage.utils.hidden import is_glob, path_visible
from mirage.workspace.documentation.constants import (
    ASKS,
    CHANGES,
    INDEX_KEY,
    INTRO,
    READS,
    REFUSED,
    WALKS,
)
from mirage.workspace.documentation.types import Change
from mirage.workspace.executor.command.reading import read_line
from mirage.workspace.lookup import line_facts
from mirage.workspace.mount.mount import MountEntry
from mirage.workspace.mount.registry import MountRegistry
from mirage.workspace.node.admission import unlisted_service
from mirage.workspace.session.session import SessionState

SHARED = frozenset(c.name for c in (*GENERIC_COMMANDS, *GENERAL_COMMANDS))
SEARCHES = ("grep -r", "rg")
FINDS = ("grep", "rg")
ANSWERS = (
    "search_files",
    "files_containing",
    "lines_containing",
    *(op for op, _ in ASKS),
)


def listed(
    registry: MountRegistry, session: SessionState
) -> Iterator[tuple[MountEntry, str, MountMode]]:
    """The mounts the documents describe, each with its prefix and the
    mode in force there: every one the session sees but mirage's
    commands, history and documents.

    Args:
        registry (MountRegistry): the workspace's live mount registry.
        session (SessionState): the session bound by the caller.
    """
    for mount in sorted(registry.visible_mounts(), key=lambda m: m.prefix):
        prefix = mount.prefix.rstrip("/") or "/"
        if (
            prefix in {"/usr/bin", "/.bash_history"}
            or mount.vfs.name in {"history", "bin", "document"}
            or not path_visible(session.visibility, prefix)
        ):
            continue
        yield (
            mount,
            prefix,
            effective_path_mode(prefix, mount.prefix, mount.mode),
        )


def allowed(
    session: SessionState,
    registry: MountRegistry,
    cwd: str,
    words: Sequence[str],
    inside: bool = False,
    node: bool = False,
) -> bool:
    """Whether the session's profile lets a line of ``words`` run in
    ``cwd``: the documents name nothing the profile refuses.

    Args:
        session (SessionState): the session the documents are for.
        registry (MountRegistry): the mounts and CLIs, whose grammars
            read the line as execution reads it, and which refuse a CLI
            reaching a service as execution refuses it under a profile
            that hides paths.
        cwd (str): where the line would run.
        words (Sequence[str]): the command and its words; empty for a
            redirection, which no rule names.
        inside (bool): whether the line names a file under ``cwd``, so
            that a rule written for paths there speaks; a CLI names none.
        node (bool): whether ``words`` are a command tree's name and a
            subcommand path from its spec, judged as that node: the
            options a node requires are no part of the question, so no
            line is read.
    """
    if not words:
        return True
    name, argv = words[0], list(words[1:])
    paths = (
        (PathSpec.from_str_path(cwd.rstrip("/") + "/<file>"),)
        if inside
        else ()
    )
    facts = line_facts(name, words, cwd)
    tokens: tuple[str, ...]
    program: tuple[str, ...]
    read: CommandRead | None
    if node:
        path = tuple(words)
        tokens, program, read = path, path, CommandRead(path)
    else:
        reading = read_line(registry, name, argv, argv, cwd)
        tokens, program, read = (
            reading.tokens,
            reading.program,
            reading.read,
        )
    ctx = CommandContext(
        command=name,
        paths=paths,
        argv=tuple(argv),
        cwd=cwd,
        tokens=tokens,
        program=program,
        read=read,
        subtree=facts.subtree,
        move_target=facts.move_target,
    )
    if unlisted_service(ctx, registry, session):
        return False
    return decide(ctx, session.commands).outcome is not Outcome.DENY


def runnable(
    session: SessionState,
    registry: MountRegistry,
    path: str,
    words: Sequence[str],
    claimed: Sequence[tuple[str, ...]] = (),
    node: bool = False,
) -> bool:
    """Whether the profile lets some line of ``words`` do its work on a
    file under ``path``.

    Args:
        session (SessionState): the session the document is for.
        registry (MountRegistry): the mounts and CLIs that read a line.
        path (str): the path described.
        words (Sequence[str]): the command and its words.
        claimed (Sequence[tuple[str, ...]]): longer commands answered on
            their own, so a form starting with one does not count here.
        node (bool): whether ``words`` name a command tree's node
            (``allowed``).
    """
    line = tuple(words)
    return not any(line[: len(k)] == k for k in claimed) and allowed(
        session, registry, path, line, True, node
    )


def admitted(
    session: SessionState, registry: MountRegistry, path: str, change: Change
) -> bool:
    """Whether the profile lets ``change`` run at ``path``. A longer form
    another change names counts for that change alone where it runs on
    other ops (``tee -a`` appends where ``tee`` writes); one running on
    more ops (``rm -r``) does this change's work on a file too.

    Args:
        session (SessionState): the session the document is for.
        registry (MountRegistry): the mounts and CLIs that read a line.
        path (str): the path described.
        change (Change): the change.
    """
    size = len(change.command)
    claimed = [
        other.command
        for other in CHANGES
        if len(other.command) > size
        and other.command[:size] == change.command
        and not all(
            any(set(ops) <= set(more) for more in other.needs)
            for ops in change.needs
        )
    ]
    return runnable(session, registry, path, change.command, claimed)


def uses(
    session: SessionState,
    registry: MountRegistry,
    mount: MountEntry,
    path: str,
    name: str,
) -> tuple[bool, bool]:
    """Whether the profile lets the mount's own command ``name`` run at
    ``path`` without changing files, and whether it lets it change them.
    A command tree answers leaf by leaf, each by its own ``write``.

    Args:
        session (SessionState): the session the document is for.
        registry (MountRegistry): the mounts and CLIs that read a line.
        mount (MountEntry): the mount holding ``path``.
        path (str): the path described.
        name (str): the command.
    """
    tree = mount.cli_for(name)
    if tree is None:
        ok = runnable(session, registry, path, (name,))
        writes = mount.may_write(name)
        return ok and not writes, ok and writes
    leaves = [
        (
            handler.write,
            runnable(
                session, registry, path, (name, *verbs.split()), node=True
            ),
        )
        for verbs, handler in tree.handlers.items()
        if handler.fn is not None
    ]
    return (
        any(ok and not write for write, ok in leaves),
        any(ok and write for write, ok in leaves),
    )


def writers(
    session: SessionState,
    registry: MountRegistry,
    mount: MountEntry,
    path: str,
) -> list[str]:
    """The mount's own commands that the profile lets change files at
    ``path``.

    Args:
        session (SessionState): the session the document is for.
        registry (MountRegistry): the mounts and CLIs that read a line.
        mount (MountEntry): the mount holding ``path``.
        path (str): the path described.
    """
    return [
        name
        for name in sorted(set(mount.commands()) - SHARED)
        if uses(session, registry, mount, path, name)[1]
    ]


def works(mount: MountEntry, change: Change) -> bool:
    return any(all(mount.answers(op) for op in ops) for ops in change.needs)


def code(text: str) -> str:
    return "`" + text.replace("|", "\\|") + "`"


def listing(items: Sequence[str]) -> str:
    if len(items) < 2:
        return "".join(items)
    return ", ".join(items[:-1]) + " and " + items[-1]


def agree(items: Sequence[str], verb: str) -> str:
    return verb if len(items) > 1 else verb + "s"


def fenced(text: str, info: str) -> str:
    """``text`` in a code fence longer than any fence line inside it,
    spaces around one included.

    Args:
        text (str): the block's content.
        info (str): the fence's info string.
    """
    lines = (s.strip() for s in text.split("\n"))
    fence = "`" * max(
        3,
        max((len(s) for s in lines if s and set(s) == {"`"}), default=0) + 1,
    )
    return f"{fence}{info}\n{text}\n{fence}"


def table(head: tuple[str, str], rows: Sequence[tuple[str, str]]) -> str:
    lines = [f"| {head[0]} | {head[1]} |", "| --- | --- |"]
    lines.extend(f"| {path} | {text} |" for path, text in rows)
    return "\n".join(lines)


def granted(
    session: SessionState,
    registry: MountRegistry,
    mount: MountEntry,
    path: str,
    mode: MountMode,
) -> MountMode:
    """The mode VFS.md states for ``path``: ``read`` where a write mode
    lets no command the profile allows change a file there, neither a
    Unix one nor one of the mount's own.

    Args:
        session (SessionState): the session the document is for.
        registry (MountRegistry): the mounts and CLIs that read a line.
        mount (MountEntry): the mount holding ``path``.
        path (str): the path described.
        mode (MountMode): the mode in force at ``path``.
    """
    if (
        mode == MountMode.WRITE
        and not writers(session, registry, mount, path)
        and not any(
            works(mount, c)
            for c in CHANGES
            if admitted(session, registry, path, c)
        )
    ):
        return MountMode.READ
    return mode


def plain(mount: MountEntry) -> bool:
    """Whether the mount is plain files to an agent: no layout of its
    own and nothing it answers in place of reading them. Which VFS holds
    such files changes nothing a command does, so the documents leave
    its name out.

    Args:
        mount (MountEntry): the mount described.
    """
    return not mount.vfs.vfs_md.strip() and not any(
        mount.answers(op) for op in ANSWERS
    )


def description(mount: MountEntry, mode: MountMode) -> str:
    """What VFS.md's first table says of a path: its mode, after its VFS
    unless that is plain files.

    Args:
        mount (MountEntry): the mount holding the path.
        mode (MountMode): the mode VFS.md states for it.
    """
    if plain(mount):
        return mode.value
    return f"{code(mount.vfs.name)}, {mode.value}"


def search_forms(
    runs: Callable[[Sequence[str]], bool], whole_word: bool
) -> dict[str, list[str]]:
    """Group search commands that the session can run with the same flags."""
    forms: dict[str, list[str]] = {}
    for name in SEARCHES:
        words = name.split()
        suffix = ""
        if whole_word:
            flags = [code(f) for f in ("-w", "-x") if runs([*words, f])]
            if not flags:
                continue
            suffix = " with " + " or ".join(flags)
        elif not runs(words):
            continue
        forms.setdefault(suffix, []).append(code(name))
    return forms


def supported(
    session: SessionState,
    registry: MountRegistry,
    mount: MountEntry,
    path: str,
    mode: MountMode,
) -> str:
    """What one path supports, as VFS.md states it.

    Args:
        session (SessionState): the session the document is for.
        registry (MountRegistry): the mounts and CLIs that read a line.
        mount (MountEntry): the mount holding ``path``.
        path (str): the path described.
        mode (MountMode): the mode VFS.md states for it.
    """

    def runs(words: Sequence[str]) -> bool:
        return runnable(session, registry, path, words)

    reads = [code(c) for c in READS if runs((c,))]
    changes = [c for c in CHANGES if admitted(session, registry, path, c)]
    working = [
        c.label for c in changes if mode != MountMode.READ and works(mount, c)
    ]
    unrestricted = len(reads) == len(READS) and len(changes) == len(CHANGES)
    if unrestricted and working and 2 * len(working) > len(changes):
        parts = ["Almost all Unix commands."]
    else:
        text = "Commands that read files"
        if reads:
            text += f" ({', '.join(reads)} and the rest)"
        if working:
            text += f", and {listing(working)}"
        parts = [text + "."]
    name = code(mount.vfs.name)
    if mount.answers("search_files") or mount.answers("files_containing"):
        forms = search_forms(runs, mount.vfs.whole_word_search)
        for word_text, searches in forms.items():
            query = (
                "can ask SQLite"
                if mount.vfs.name == "sql"
                else f"{agree(searches, 'ask')} {name}"
            )
            parts.append(
                f"{listing(searches)}{word_text} {query} which files may match."
            )
        if forms and mount.vfs.name == "sql":
            parts.append("Postgres searches walk the files.")
    finds = [code(c) for c in FINDS if runs((c,))]
    if finds and mount.answers("lines_containing"):
        parts.append(
            f"{listing(finds)} {agree(finds, 'ask')} {name} for the "
            "matching lines."
        )
    asks = []
    for op, command in ASKS:
        if not mount.answers(op) or not runs(command.split()):
            continue
        if mount.vfs.name == "wandb" and op == "first_lines":
            parts.append(
                "`head` can preview up to one page of lines from "
                "`history.jsonl`. Byte counts, larger line counts and other "
                "files use a regular read."
            )
        else:
            asks.append(code(command))
    if asks:
        parts.append(
            f"{listing(asks)} {agree(asks, 'ask')} {name} instead of "
            "reading a file."
        )

    def offered(name: str) -> bool:
        reads, writes = uses(session, registry, mount, path, name)
        return reads or (writes and mode != MountMode.READ)

    own = [
        code(n) for n in sorted(set(mount.commands()) - SHARED) if offered(n)
    ]
    if own:
        parts.append(f"Also {listing(own)}.")
    return " ".join(parts)


def limitations(
    session: SessionState,
    registry: MountRegistry,
    mount: MountEntry,
    path: str,
    mode: MountMode,
) -> str:
    """Where one path differs from a local filesystem.

    Args:
        session (SessionState): the session the document is for.
        registry (MountRegistry): the mounts and CLIs that read a line.
        mount (MountEntry): the mount holding ``path``.
        path (str): the path described.
        mode (MountMode): the mode VFS.md states for it.
    """

    def runs(words: Sequence[str]) -> bool:
        return runnable(session, registry, path, words)

    parts: list[str] = []
    if mode == MountMode.READ:
        parts.append("Read only: no command changes files.")
    else:
        changes = [c for c in CHANGES if admitted(session, registry, path, c)]
        missing = [c.label for c in changes if not works(mount, c)]
        if missing and len(missing) == len(changes):
            parts.append("No Unix command changes files.")
        elif missing:
            parts.append(f"Not supported: {', '.join(missing)}.")
    vfs = mount.vfs
    searches: list[str] = []
    if mount.answers("search_files") or mount.answers("files_containing"):
        forms = search_forms(runs, vfs.whole_word_search)
        searches = [name for group in forms.values() for name in group]
    if searches:
        reads = f"{listing(searches)} {agree(searches, 'read')}"
        if vfs.whole_word_search:
            parts.append(f"For substring searches, {reads} every file.")
        if vfs.searchable is not None:
            globs = listing([code(g) for g in vfs.searchable])
            parts.append(
                f"{code(vfs.name)} answers only for {globs}; "
                f"{reads} every other file."
            )
    if (
        searches
        and mount.answers("search_files")
        and vfs.search_limit is not None
    ):
        cap = (
            f"after {vfs.search_limit} files"
            if vfs.search_limit >= 0
            else "only when complete"
        )
        parts.append(f"Indexed searches stop {cap} by default.")
    if vfs.walk_limit >= 0:
        limit = vfs.walk_limit
        walks = [code(c) for c in WALKS if runs(c.split())]
        refused = [code(c) for c in REFUSED if runs(c.split())]
        text = (
            f"{listing(walks)} {agree(walks, 'stop')} after {limit} files; "
            "a glob matching more"
            if walks
            else f"A glob matching more than {limit} files"
        )
        text += (
            f", {listing(refused)} are refused" if refused else " is refused"
        )
        parts.append(text + ".")
    return " ".join(parts) or "None."


def companions(
    registry: MountRegistry, mount: MountEntry, prefix: str
) -> list[str]:
    """The mount's notes on a companion CLI whose program is installed,
    each naming the head it is installed under (the first by name when
    it is installed twice). An MCP or OpenAPI tree is its own program,
    whatever its head, so it never takes a builtin's note.

    Args:
        registry (MountRegistry): the mounts and the installed CLIs.
        mount (MountEntry): the mount whose layout the notes join.
        prefix (str): the path the layout describes.
    """
    installed = sorted(registry.tools.items().items())
    notes: list[str] = []
    for program, note in mount.vfs.cli_md.items():
        head = next(
            (h for h, i in installed if i.cli.spec.name == program), None
        )
        if head is not None:
            fill = {"prefix": prefix, "cli": head}
            notes.append(
                re.sub(r"\{(prefix|cli)\}", lambda m: fill[m.group(1)], note)
            )
    return notes


def vfs_md(registry: MountRegistry, session: SessionState) -> str:
    """Describe the current namespace without enumerating backend data:
    each path, its layout, and the Unix commands it supports.

    Args:
        registry (MountRegistry): the workspace's live mount registry.
        session (SessionState): the session bound by the caller.
    """
    paths: list[tuple[str, str]] = []
    layouts: list[str] = []
    commands: list[tuple[str, str]] = []
    limits: list[tuple[str, str]] = []
    vis = session.visibility
    for mount, prefix, mode in listed(registry, session):
        shown = granted(session, registry, mount, prefix, mode)
        paths.append((code(prefix), description(mount, shown)))
        commands.append(
            (code(prefix), supported(session, registry, mount, prefix, shown))
        )
        limits.append(
            (
                code(prefix),
                limitations(session, registry, mount, prefix, shown),
            )
        )
        # Backend prose is not a permission document. Under a restricted
        # view it can advertise hidden paths or verbs, so describe only
        # structured facts rather than interpolate unrestricted guidance.
        if (
            vis.paths is None
            and vis.shown is None
            and session.commands is None
            and mode == mount.mode
            and mount.vfs.vfs_md.strip()
        ):
            layout = (
                "\n".join(
                    (
                        mount.vfs.vfs_md.replace("{prefix}", prefix)
                        .strip("\n")
                        .rstrip(),
                        *companions(registry, mount, prefix),
                    )
                )
                .strip("\n")
                .rstrip()
            )
            # A backtick or line break in the prefix could close a code
            # span or fence it is put in, so such a layout stays text.
            if {"`", "\n", "\r"} & set(prefix):
                layout = fenced(layout, "text")
            layouts.append(f"### {code(prefix)}\n\n{layout}")
        if vis.shown is not None:
            for entry in vis.shown.entries:
                if (
                    entry.mode is None
                    or is_glob(entry.path)
                    or not path_visible(vis, entry.path)
                ):
                    continue
                if registry.try_mount_for(entry.path) is mount:
                    effective = granted(
                        session,
                        registry,
                        mount,
                        entry.path,
                        effective_path_mode(
                            entry.path, mount.prefix, mount.mode
                        ),
                    )
                    at = code(entry.path)
                    paths.append((at, description(mount, effective)))
                    commands.append(
                        (
                            at,
                            supported(
                                session, registry, mount, entry.path, effective
                            ),
                        )
                    )
                    limits.append(
                        (
                            at,
                            limitations(
                                session, registry, mount, entry.path, effective
                            ),
                        )
                    )
    parts = [
        "---\nname: workspace-filesystem\ndescription: The virtual "
        "filesystem layout of this workspace.\n---",
        "# Virtual Filesystem",
        INTRO,
    ]
    if not paths:
        parts.append("No paths are visible.")
    else:
        parts.append(table(("Path", "Description"), paths))
        if layouts:
            parts.append("## VFS Layout")
            parts.extend(layouts)
        parts.extend(
            [
                "## Supported Unix Commands for VFS",
                "Unix commands work on each path as on a local filesystem, "
                "as far as the path supports them:",
                table(("Path", "Supported"), commands),
                "## Limitations of Unix Commands for VFS",
                "Where a path differs from a local filesystem:",
                table(("Path", "Limitations"), limits),
            ]
        )
    parts.append("Run `man <cmd>` or `<cmd> --help` for one command's usage.")
    return "\n\n".join(parts) + "\n"


def cli_pages(
    head: str,
    node: CommandSpec,
    style: UsageStyle,
    session: SessionState,
    registry: MountRegistry,
    path: tuple[str, ...] = (),
) -> list[str]:
    """The help pages of one CLI node and the descendants the profile
    refuses ``--help`` above. A node gets a page when the profile allows
    it or leads to a descendant it allows, so a group's own options stay
    documented; a page lists only the children leading to an allowed
    one. A node the profile allows answers ``--help`` for what is under
    it, so it stops there, but for a child whose ``--help`` would not
    answer (``answers_help``), which keeps its page.

    Args:
        head (str): the CLI's installed name.
        node (CommandSpec): the node.
        style (UsageStyle): the CLI's help layout.
        session (SessionState): the session the skill is for.
        registry (MountRegistry): the workspace's live CLI registry.
        path (tuple[str, ...]): the verbs from the root to ``node``.
    """
    children = [
        (
            child,
            cli_pages(
                head, child, style, session, registry, (*path, child.name)
            ),
        )
        for child in node.subcommands
    ]
    pages: list[str] = []
    words = (head, *path)
    kept = tuple(child for child, found in children if found)
    helps = allowed(session, registry, session.cwd, words, node=True)
    if kept or helps:
        name = " ".join(words)
        help_text = node_help(
            name, replace(node, subcommands=kept), style
        ).rstrip()
        pages.append(f"## `{name}`\n\n{fenced(help_text, 'text')}")
    for child, found in children:
        skip = helps and answers_help(
            (*words, child.name), child, session, registry
        )
        pages.extend(found[1:] if skip else found)
    return pages


def answers_help(
    words: tuple[str, ...],
    node: CommandSpec,
    session: SessionState,
    registry: MountRegistry,
) -> bool:
    """Whether ``<words> --help`` shows ``node``'s help page: it is built
    with help and the profile lets that line run, flags read as
    execution reads them.

    Args:
        words (tuple[str, ...]): the CLI's name and the verbs to ``node``.
        node (CommandSpec): the subcommand.
        session (SessionState): the session the skill is for.
        registry (MountRegistry): the workspace's live CLI registry.
    """
    return node.add_help and allowed(
        session, registry, session.cwd, (*words, "--help")
    )


def help_route(
    words: tuple[str, ...],
    node: CommandSpec,
    session: SessionState,
    registry: MountRegistry,
) -> bool | None:
    """Whether ``node`` leads to a subcommand the profile lets run; None
    when ``--help`` would not answer on the way to one: at ``node`` or at
    a subcommand under it.

    Args:
        words (tuple[str, ...]): the CLI's name and the verbs to ``node``.
        node (CommandSpec): the subcommand.
        session (SessionState): the session the skill is for.
        registry (MountRegistry): the workspace's live CLI registry.
    """
    if not node.subcommands:
        if not allowed(session, registry, session.cwd, words, node=True):
            return False
    else:
        found = [
            help_route((*words, child.name), child, session, registry)
            for child in node.subcommands
        ]
        if None in found:
            return None
        if not any(found):
            return False
    return True if answers_help(words, node, session, registry) else None


def cli_index(
    head: str,
    spec: CommandSpec,
    session: SessionState,
    registry: MountRegistry,
) -> list[str] | None:
    """The first-level subcommands of one CLI that lead to one the
    profile lets run, for its index line, empty when none does; None
    when the CLI keeps its help pages instead: its root runs (a program
    parsing its own arguments among them) or takes options of its own,
    or ``--help`` would not answer on the way to a subcommand it lists.

    Args:
        head (str): the CLI's installed name.
        spec (CommandSpec): the CLI's root.
        session (SessionState): the session the skill is for.
        registry (MountRegistry): the workspace's live CLI registry.
    """
    if spec.arguments or not spec.subcommands:
        return None
    names: list[str] = []
    for child in spec.subcommands:
        found = help_route((head, child.name), child, session, registry)
        if found is None:
            return None
        if found:
            names.append(child.name)
    return names


def skill_md(registry: MountRegistry, session: SessionState) -> str:
    """Render the skill: the registered CLIs the session's profile lets
    it run, from their specs. A CLI whose first-level subcommands each
    answer ``--help`` gets one line naming them; any other keeps its help
    pages.

    Args:
        registry (MountRegistry): the workspace's live CLI registry.
        session (SessionState): the session the skill is for.
    """
    front = (
        "---\nname: workspace-commands\ndescription: The CLIs registered "
        "in this workspace and how to call them.\n---"
    )
    lines: list[str] = []
    sections: list[str] = []
    for head, install in sorted(registry.tools.items().items()):
        spec = install.cli.spec
        names = cli_index(head, spec, session, registry)
        if names is not None:
            if names:
                lines.append(f"{head} ({len(names)}): {' '.join(names)}")
            continue
        pages = cli_pages(head, spec, spec.usage_style, session, registry)
        if not pages:
            continue
        if owns_argv(install.cli):
            pages.append(
                "This program parses its own arguments; "
                "only its registered description is available here."
            )
        sections.append("\n\n".join(pages))
    if lines:
        parts = [front, "# Commands", INDEX_KEY, "\n".join(lines)]
    elif sections:
        parts = [
            front,
            "# Available commands",
            "These commands are registered with this shell; `--help` "
            "after a command or subcommand shows its usage.",
        ]
    else:
        parts = [front, "# Available commands", "No CLIs are registered."]
    return "\n\n".join((*parts, *sections)) + "\n"

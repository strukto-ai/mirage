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

import asyncio
import dataclasses
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from typing import Any

from mirage.commands.cli.types import CLI
from mirage.commands.cli.walk import leaf_options, reaches_service, walk
from mirage.commands.spec.builtins import is_builtin_grammar, is_search_command
from mirage.commands.spec.types import CommandSpec, ValueType
from mirage.context.session_context import (
    current_caller,
    is_program_invocation,
    session_access,
)
from mirage.io.types import ByteSource
from mirage.io.yield_budget import YieldBudget
from mirage.policy import (
    Abandoned,
    AdmissionRules,
    Ask,
    Claimant,
    CommandContext,
    CommandRule,
    CommandWord,
    Deny,
    Occurrence,
    Pending,
    Route,
    Scope,
    ask_rule,
    decision_of,
    policy_denied,
    render_command_deny,
    resolve_limit,
)
from mirage.policy.builtin.permissions import PermissionsPolicy
from mirage.policy.decisions import call_of
from mirage.policy.match import (
    Outcome,
    io_moved,
    io_reach,
    io_refusal,
    naming_rules,
    not_allowed,
    redirect_ruling,
)
from mirage.policy.policies import command_route, settled
from mirage.policy.types import CommandNode
from mirage.rs.policy import Encoded
from mirage.runtime.types import RouteDecision, RuntimeIdentity
from mirage.shell.bytes import encode_text
from mirage.shell.constants import SIGPIPE
from mirage.shell.helpers import (
    get_parts,
    get_redirects,
    get_text,
    literal_word,
)
from mirage.shell.types import NodeType as NT
from mirage.shell.types import Redirect, RedirectKind, TSNodeLike
from mirage.shell.voice import shell_voice
from mirage.types import Follow, LineFacts, PathSpec, PolicyDecision
from mirage.utils import glob_walk
from mirage.utils.errors import MirageAbortError
from mirage.utils.filetype import get_extension
from mirage.utils.hidden import path_visible
from mirage.workspace.dispatcher.reader import NamespaceReader
from mirage.workspace.executor.builtins.condition.constants import TEST_NAMES
from mirage.workspace.executor.builtins.condition.errors import CondRefused
from mirage.workspace.executor.builtins.condition.operands import file_operands
from mirage.workspace.executor.builtins.links.links import follow_paths
from mirage.workspace.executor.command.reading import (
    context_words,
    line_paths,
    read_line,
)
from mirage.workspace.executor.command.routing import (
    CWD_DEFAULT_RAW,
    command_tree,
    default_cwd_operand,
    merge_scopes,
    path_flag_scopes,
    routable_scopes,
    routed_operands,
)
from mirage.workspace.executor.command.types import LineReading
from mirage.workspace.executor.traps import ignored_signals
from mirage.workspace.expand.classify import classify_parts
from mirage.workspace.expand.classify.path import classify_bare_path
from mirage.workspace.expand.spec_hints import (
    spec_for_command,
    spec_word_bases,
    spec_word_kinds,
)
from mirage.workspace.lookup import (
    SLASH_KEEPS_LAST,
    Consumer,
    WordPolicy,
    is_tool,
    line_facts,
    runs_as,
    word_policy,
)
from mirage.workspace.lookup.constants import (
    INTERPRETER_NAMES,
    WRITING_PROGRAMS,
)
from mirage.workspace.lookup.lookup import lookup, path_program
from mirage.workspace.mount import MountRegistry
from mirage.workspace.mount.errors import MountCommandAmbiguous
from mirage.workspace.mount.namespace import Namespace
from mirage.workspace.node.inner_lines import (
    Word,
)
from mirage.workspace.node.occurrence import occurrence_of
from mirage.workspace.session import SessionState, env_snapshot
from mirage.workspace.tools.types import CLIInstall

# The nodes a redirected statement may wrap whose last command is the
# one the redirect binds to. A `!` wraps one command, so it is its own
# last one: `! cat < f` parses as redirected(negated(cat), < f).
REDIRECT_CHAIN = frozenset({NT.LIST, NT.PIPELINE, NT.NEGATED_COMMAND})

# The nodes a redirect binds to as their own, judged with them: the
# chain's last command, or the shell's test. Any other statement under a
# redirect (a group, a loop, a subshell, an ``if``, an assignment, or
# none) leaves its redirect to ``admit_redirect``.
REDIRECT_OWNERS = frozenset({NT.COMMAND, NT.TEST_COMMAND})


@dataclass(frozen=True, slots=True)
class Refused:
    """What the command plane prints when a line does not get to run.

    Args:
        stderr (bytes): the message, newline-terminated.
        exit_code (int): 126 for a whole-command refusal or an
            unanswered ask, the operand code (1, tar 2) for a refusal
            about a path or carrying an error.
        decision (PolicyDecision | None): the record the result carries
            beside stderr; None for the filesystem's own error.
    """

    stderr: bytes
    exit_code: int
    decision: PolicyDecision | None = None


def _norm(virtual: str) -> str:
    return virtual.rstrip("/") or "/"


@dataclass(frozen=True, slots=True)
class Admitted:
    """A command the gate let through, and what its own I/O may touch.

    The gate judged the paths the line names; a walk below them
    reaches entries no rule has seen, so the dispatcher binds this to
    the session context for the command's run and the commands tier
    asks it before each read, write or listing (``EntryGate``). The
    paths the gate already judged pass, since the line was admitted on
    them; every other entry is judged by ``io_refusal`` under the same
    precedence the gate applied to the line, and a refusal is the
    dispatcher's ``PolicyDenied`` (EACCES, the path, the reason on its
    record), which every command renders as GNU's ``Permission
    denied``.

    Args:
        rules (AdmissionRules | None): the session's admission rules.
        ctx (CommandContext): what ``pre_command`` judged the command on,
            which ``post_command`` extends with what came back.
        judged (frozenset[str]): the virtual paths the gate judged.
        granted (tuple[CommandRule, ...]): the ask rules the line runs
            under a grant for: the one the entry point answered for this
            line, and the session's standing ones.
        route (Route | None): where ``pre_command`` placed the command
            over its line's placement; None when no policy placed it.
    """

    rules: AdmissionRules | None
    ctx: CommandContext
    judged: frozenset[str]
    granted: tuple[CommandRule, ...]
    route: Route | None = None
    _named: list[Encoded | None] = field(
        default_factory=list, init=False, repr=False, compare=False
    )

    def named(self) -> Encoded | None:
        """The command's walk through the trees (``naming_rules``),
        asked on the first entry it reaches and kept for the rest of its
        run."""
        if not self._named:
            self._named.append(naming_rules(self.rules, self.ctx))
        return self._named[0]

    def scopes(self, virtual: str) -> bool:
        """Whether anything at or under this path could be refused for
        the running command: a rule in force at any path its scope could
        cover. The dispatcher checks coded file policies separately.

        Args:
            virtual (str): absolute virtual path of a walk's start point.
        """
        return self.rules is not None and io_reach(
            self.rules, self.named(), virtual, self.granted
        )

    def check(self, virtual: str) -> None:
        """Raise ``PolicyDenied`` when a rule in force refuses this entry
        for the running command.

        Args:
            virtual (str): absolute virtual path of the entry.
        """
        reason = self.refusal(virtual)
        if reason is not None:
            raise policy_denied(
                Deny(reason, policy=PermissionsPolicy.__name__), virtual
            )

    def refusal(self, virtual: str) -> str | None:
        """The reason a rule in force refuses this entry, None when the
        line was admitted on it or nothing refuses it.

        Args:
            virtual (str): absolute virtual path of the entry.
        """
        if _norm(virtual) in self.judged:
            return None
        if self.rules is None:
            return None
        return io_refusal(self.rules, self.named(), virtual, self.granted)

    def check_moved(
        self, src: str, dst: str, names: Sequence[str] = ("",)
    ) -> list[str]:
        """Raise ``PolicyDenied`` when a rule in force covers a name in a
        moved folder at one end of the move only (``io_moved``); return
        the names below which one still could.

        Args:
            src (str): absolute virtual path of the folder.
            dst (str): absolute virtual path it moves to.
            names (Sequence[str]): names in it; an empty one is the
                folder itself.
        """
        if self.rules is None:
            return []
        kept, below = io_moved(
            self.rules, self.named(), src, dst, names, self.granted
        )
        if kept is not None:
            virtual, reason = kept
            raise policy_denied(
                Deny(reason, policy=PermissionsPolicy.__name__), virtual
            )
        return below


def _seen(
    session: SessionState,
    specs: list[PathSpec],
    unread: frozenset[str] = frozenset(),
) -> tuple[PathSpec, ...]:
    """The paths of a line the session can see.

    A hidden path is nonexistent for the session, so no policy may
    learn of it either: a rule scoped to it must not fire (the reason
    would say the path is there), an ask must not be raised for it (a
    request would name it to the host), and the line runs on to the
    dispatcher, which answers ENOENT like any other absent path. A path the
    reader could not read goes the same way, since the line may never
    name it.

    Args:
        session (SessionState): the session running the line.
        specs (list[PathSpec]): the paths as the gate collected them.
        unread (frozenset[str]): virtual paths the reader cannot vouch
            for, as ``gate`` takes them.
    """
    return tuple(
        p
        for p in specs
        if p.virtual not in unread
        and path_visible(session.visibility, p.virtual)
    )


def _seen_words(
    session: SessionState,
    words: tuple[CommandWord, ...],
    unread: frozenset[str],
) -> tuple[CommandWord, ...]:
    """The words a policy is shown, a path ``_seen`` drops taken off the
    word that names it, so a policy reads the word and never the path.

    Args:
        session (SessionState): the session running the line.
        words (tuple[CommandWord, ...]): the command's words.
        unread (frozenset[str]): virtual paths the reader cannot vouch
            for, as ``gate`` takes them.
    """
    shown = {
        p.virtual
        for p in _seen(
            session, [w.path for w in words if w.path is not None], unread
        )
    }
    return tuple(
        w
        if w.path is None or w.path.virtual in shown
        else dataclasses.replace(w, path=None)
        for w in words
    )


def unlisted_service(
    ctx: CommandContext, registry: MountRegistry, session: SessionState
) -> bool:
    """Whether the profile leaves out a CLI that reaches a service.

    Such a CLI (an account or script CLI) reaches its service by id, past
    every hide, so under a profile that hides paths it runs only where
    the profile's top-level tree names it at its root with an allow
    somewhere in that node. ``*`` does not count, and neither does
    inline permissions' tree, which only tightens. What the node says of
    the line is the tree's to judge, so what is left here is whether the
    profile names the command at all.

    Args:
        ctx (CommandContext): the classified command.
        registry (MountRegistry): the registry holding the CLIs.
        session (SessionState): the session running the line.
    """
    if not ctx.tool or session.visibility.paths is None:
        return False
    install = registry.tools.registration(ctx.command)
    if install is None or (
        isinstance(install, CLIInstall) and not reaches_service(install.cli)
    ):
        return False
    rules = session.commands
    return rules is None or not any(
        _yields_allow(scoped.tree.subcommands[ctx.command])
        for scoped in rules.trees
        if not scoped.mount
        and not scoped.inline
        and ctx.command in scoped.tree.subcommands
    )


def _yields_allow(node: CommandNode) -> bool:
    return (
        any(leaf.decision is Outcome.ALLOW for leaf in node.decision)
        or any(map(_yields_allow, node.subcommands.values()))
        or any(map(_yields_allow, node.operands.values()))
    )


def _tree_writes(
    name: str,
    tree: CLI,
    args: list[str],
    reading: LineReading,
    session: SessionState,
) -> bool:
    """Whether a command tree's leaf the line reaches may change state,
    read off the line's own reading when that reading is this tree's,
    else off a walk under the session environment.

    Args:
        name (str): command name, expanded.
        tree (CLI): the command tree.
        args (list[str]): the words after the name.
        reading (LineReading): the line read once.
        session (SessionState): the session running the line.
    """
    if reading.read is not None and (
        reading.grammar is not None and reading.grammar.spec is tree.spec
    ):
        handler = tree.handlers.get(" ".join(reading.program[1:]))
        return handler is not None and handler.writes(reading.read.flags)
    env = env_snapshot(session)
    result = walk(name, tree.spec, args, session.cwd, env)
    return result.leaf is not None and tree.handlers[
        " ".join(result.path)
    ].writes(leaf_options(tree, result, session.cwd, env))


def _writes(
    name: str,
    args: list[str],
    operands: Sequence[str | PathSpec],
    reading: LineReading,
    facts: LineFacts,
    session: SessionState,
    registry: MountRegistry,
    namespace: Namespace | None,
    implied: PathSpec | None,
) -> bool:
    """Whether the handler a command resolves to declares that it may
    change state.

    A command tree's leaf (an installed CLI's, or a tree a mount serves)
    as its walk names it, under the session environment its run walks
    with, which fills a group option declaring ``Argument.env``; any
    other mount command as every handler a run of it may reach: on the
    mount that would run it (the mount of the first path the line names,
    else of the working directory), on each path's own mount, which a run
    across mounts hands that path, and on every mount below a path, which
    a walk reaches. Its handler is picked by an operand's extension, so
    each path's counts, and a run follows links before it picks either,
    so a link's target counts beside its name. Mirage's own handler
    counts only when the line's options let it write (``LineFacts.writes``:
    ``sort -o`` writes, ``sort`` does not). A namespace or routed
    program that changes what it names (``WRITING_PROGRAMS``: ``ln``,
    ``chmod`` ...) writes by name.
    A walk the tree refuses runs nothing, and a shell builtin, a function,
    an external program or an unknown name declares nothing.

    Args:
        name (str): command name, expanded.
        args (list[str]): the words after it.
        operands (Sequence[str | PathSpec]): the same words, classified.
        reading (LineReading): the line read once; a tree it read is
            not walked again.
        facts (LineFacts): what the line does, read off its words.
        session (SessionState): the session running the line.
        registry (MountRegistry): registry holding the mounts and the
            CLI installs.
        namespace (Namespace | None): the link table; None outside a
            workspace.
        implied (PathSpec | None): the working-directory operand a bare
            command reads.
    """
    consumer = lookup(name, session, registry)
    if name in WRITING_PROGRAMS and consumer in (
        Consumer.NAMESPACE,
        Consumer.MOUNT,
    ):
        return True
    if consumer is not Consumer.CLI and consumer is not Consumer.MOUNT:
        return False
    tree = command_tree(registry, name, session.cwd, args)
    if tree is not None:
        trees = [tree]
        if consumer is Consumer.MOUNT:
            candidates = registry.invocation_candidates(
                name, [], session.cwd, args, session_access(session)
            )
            trees = []
            for mount in candidates:
                candidate_tree = mount.cli_for(name)
                if candidate_tree is not None:
                    trees.append(candidate_tree)
                elif mount.may_write(name):
                    return True
        return any(
            _tree_writes(name, t, args, reading, session) for t in trees
        )
    runs = runs_as(name, registry)
    # The words that route the run, picked as execution picks them: a
    # stdin `-` and an assignment route nowhere, and a path-valued option,
    # attached or not, routes like an operand.
    named = [
        s
        for s in merge_scopes(
            routable_scopes(
                runs,
                routed_operands(
                    runs,
                    args,
                    session.cwd,
                    list(operands),
                    [p for p in operands if isinstance(p, PathSpec)],
                ),
            ),
            path_flag_scopes(runs, args, session.cwd),
        )
        if s.walk_error != "ENOENT"
    ]
    if namespace is not None and namespace.nodes and named:
        typed = {p.virtual for p in named}
        named += [
            p
            for p in follow_paths(
                namespace.session_links(session),
                list(named),
                facts.follows is not Follow.NONE,
                slash_follows=name not in SLASH_KEEPS_LAST,
            )
            if isinstance(p, PathSpec) and p.virtual not in typed
        ]
    scopes = named or ([implied] if implied is not None else [])
    reached = registry.invocation_candidates(
        runs, scopes[:1], session.cwd, args, session_access(session)
    )
    for scope in scopes:
        owner = registry.try_mount_for(scope.virtual)
        below = scope.virtual.rstrip("/") + "/"
        reached += [
            m
            for m in registry.mounts()
            if m is owner or m.prefix.startswith(below)
        ]
    extensions = {get_extension(p.virtual) for p in named} or {None}
    for mount in reached:
        candidate_tree = mount.cli_for(runs)
        if candidate_tree is not None:
            if _tree_writes(runs, candidate_tree, args, reading, session):
                return True
        elif any(
            mount.may_write(runs, extension, facts.writes)
            for extension in extensions
        ):
            return True
    return False


def _program_named(
    name: str,
    session: SessionState,
    registry: MountRegistry,
    namespace: Namespace | None,
) -> str | None:
    """The name a path-spelled command's program is judged by too: a
    machine execs the path, so a rule or a coded check naming the program
    speaks for it there. None for a word with no slash, and for a
    ``/usr/bin`` path Mirage runs as its program by name
    (``path_program``), judged by that name when it is dispatched.

    Args:
        name (str): the command word, as typed.
        session (SessionState): the session running it.
        registry (MountRegistry): mount registry (the ``/usr/bin`` view).
        namespace (Namespace | None): the link table.
    """
    if "/" not in name:
        return None
    base = name.rsplit("/", 1)[1]
    links = None if namespace is None else namespace.session_links(session)
    if not base or path_program(name, session, registry, links) is not None:
        return None
    return base


async def gate(
    name: str,
    args: list[str],
    operands: Sequence[str | PathSpec],
    session: SessionState,
    registry: MountRegistry,
    namespace: Namespace | None,
    stdin: ByteSource | None = None,
    redirects: Sequence[PathSpec] = (),
    intrinsic: bool = False,
    unread: frozenset[str] = frozenset(),
    every: bool = False,
    rules_only: bool = False,
    line: str = "",
    unwatched: bool = False,
    search_spec: CommandSpec | None = None,
    as_program: bool | None = None,
) -> tuple[CommandContext, Deny | Ask | None, tuple[Deny | Ask | Route, ...]]:
    """Everything the gate decides about one command before anything is
    spent on it: the classified context, and the policy chain's answer
    with the answers it came from.

    Split out of :func:`admit` so a dry run can have the answer without
    the consequences. Nothing here records a request, consumes a grant
    or reaches the host, which is what makes it safe for
    ``explain``; :func:`admit` adds exactly those and renders.

    Args:
        name (str): command name, expanded.
        args (list[str]): the words after it.
        operands (Sequence[str | PathSpec]): the same words, classified.
        session (SessionState): the session running the line.
        registry (MountRegistry): registry holding the policies and the
            CLI installs.
        namespace (Namespace | None): the link table.
        stdin (ByteSource | None): the line's stdin, which decides
            whether a bare ``rg`` reads the working directory.
        redirects (Sequence[PathSpec]): the statement's expanded
            redirect targets, empty when it has none.
        intrinsic (bool): judge a shell-provided operation as a tool even
            when a function shadows its policy name.
        unread (frozenset[str]): virtual paths a reader of the line's
            text cannot vouch for: what a word only the runtime expands
            names, or a relative word after a ``cd`` it could not
            follow. No policy is shown them; the per-command gate reads
            the real ones and passes none.
        every (bool): ask every policy past a Deny, for ``explain``;
            the gate's own answers end at the first Deny.
        rules_only (bool): ask the profile's rules alone, for a pass
            that judges a line before it runs; a policy's own
            ``pre_command`` is asked once, by the gate that runs the
            command.
        line (str): the line the command was parsed from, empty
            outside a line.
        unwatched (bool): no policy can see the command (``_unwatched``):
            the context holds what its run reads, the paths and words its
            line names, and no policy is asked.
        search_spec (CommandSpec | None): the expanded flat search grammar.
        as_program (bool | None): how the session's line runs
            (``is_program_invocation``), from a pass that settled it before
            it waited; None asks. What a rule reads follows it.
            ``CommandContext.write`` does not.

    Returns:
        The context, the chain's answer (the first Deny, else the first
        Ask) and every answer it came from.
    """
    tool = intrinsic or is_tool(name, session, registry, as_program)
    env = env_snapshot(session)
    if (
        search_spec is None
        and is_search_command(name)
        and lookup(name, session, registry, as_program=as_program)
        is Consumer.MOUNT
        and command_tree(registry, name, session.cwd, args) is None
    ):
        spelled = [glob_walk.mark_globs(arg) for arg in args]
        for slot, operand in enumerate(operands[: len(args)]):
            if isinstance(operand, PathSpec) and operand.pattern is not None:
                spelled[slot] = args[slot]
        grammar = await spec_for_command(
            name,
            registry,
            session.cwd,
            spelled,
            reader=namespace.session_links(session)
            if namespace is not None
            else NamespaceReader(
                None,
                registry.mount_rows,
                session.session_id,
                lambda: session.visibility,
            ),
            access=session_access(session),
        )
        search_spec = grammar.spec
    private_search = (
        is_search_command(name)
        and search_spec is not None
        and not is_builtin_grammar(name, search_spec)
    )
    reading = read_line(
        registry, name, args, operands, session.cwd, env, search_spec
    )
    implied = (
        default_cwd_operand(
            [name, *operands], name, registry, session.cwd, stdin
        )
        if not private_search and name in CWD_DEFAULT_RAW
        else None
    )
    # The methods read the session this command is judged in, which for a
    # line explain walks is the walked one, not the stored one.
    views = registry.policies.views
    handles = (
        views(session.session_id, session)
        if views is not None and not unwatched
        else None
    )
    view, vfs, caller = handles or (None, None, None)
    # Each read of the words is a pass over all of them, so a command of
    # a million words yields between them: a cancel or the line's
    # deadline lands before the policies are asked.
    budget = YieldBudget()
    await budget.run()
    facts = (
        LineFacts()
        if private_search
        else line_facts(name, [name, *operands], session.cwd)
    )
    follows = facts.follows is not Follow.NONE
    links = (
        namespace.session_links(session)
        if namespace is not None and namespace.nodes
        else None
    )
    paths = _seen(
        session,
        line_paths(
            name, reading, follows, links, session.cwd, implied, redirects
        ),
        unread,
    )
    words = _seen_words(
        session, context_words(name, reading, redirects), unread
    )
    await budget.run()
    write = not unwatched and _writes(
        name,
        args,
        operands,
        reading,
        facts,
        session,
        registry,
        namespace,
        implied,
    )
    await budget.run()
    ctx = CommandContext(
        command=name,
        paths=paths,
        words=words,
        argv=tuple(args),
        cwd=session.cwd,
        line=line,
        session_id=session.session_id,
        tokens=reading.tokens,
        program=reading.program,
        read=reading.read,
        tool=tool,
        walks=facts.walks,
        write=write,
        subtree=facts.subtree,
        move_target=facts.move_target,
        session=view,
        vfs=vfs,
        caller=caller,
    )
    if unwatched:
        return ctx, None, ()
    said = await registry.policies.answers(
        "pre_command", ctx, every, rules_only
    )
    named = _program_named(name, session, registry, namespace)
    if named is not None:
        # Only a named entry speaks (no tree root), so a name grants nothing;
        # the path's run is placed by its own words, so a route of the name
        # does not move it.
        # Its words are classified by the program's own grammar. The
        # caller read them already: only one it left a pattern still
        # holds a live glob character.
        classified = await classified_words(
            named,
            args,
            session,
            registry,
            [
                not (isinstance(word, PathSpec) and bool(word.pattern))
                for word in operands
            ],
            as_program=as_program,
        )
        own = read_line(
            registry, named, args, classified[1:], session.cwd, env
        )
        own_implied = (
            default_cwd_operand(
                [named, *classified[1:]], named, registry, session.cwd, stdin
            )
            if named in CWD_DEFAULT_RAW
            else None
        )
        own_facts = line_facts(named, [named, *classified[1:]], session.cwd)
        program_ctx = dataclasses.replace(
            ctx,
            command=named,
            tool=False,
            tokens=own.tokens,
            program=own.program,
            read=own.read,
            walks=own_facts.walks,
            write=_writes(
                named,
                args,
                classified[1:],
                own,
                own_facts,
                session,
                registry,
                namespace,
                own_implied,
            ),
            subtree=own_facts.subtree,
            move_target=own_facts.move_target,
            paths=_seen(
                session,
                line_paths(
                    named,
                    own,
                    # The path's program never reaches Mirage's own link
                    # resolution, so it follows links as the path does.
                    follows,
                    links,
                    session.cwd,
                    own_implied,
                    redirects,
                ),
                unread,
            ),
            words=_seen_words(
                session, context_words(named, own, redirects), unread
            ),
        )
        by_name = await registry.policies.answers(
            "pre_command", program_ctx, every, rules_only
        )
        said = (*said, *(a for a in by_name if isinstance(a, (Deny, Ask))))
    answers = tuple(a for a in said if isinstance(a, (Deny, Ask, Route)))
    if unlisted_service(ctx, registry, session):
        refused = Deny(
            not_allowed(reading.program),
            policy=PermissionsPolicy.__name__,
        )
        answers = (refused, *answers)
    verdict = settled(answers)
    return ctx, None if isinstance(verdict, Route) else verdict, answers


async def resolved(
    ctx: CommandContext,
    asked: Deny | Ask | None,
    registry: MountRegistry,
    cancel: asyncio.Event | None,
    claimant: Claimant | None,
) -> Deny | Pending | None:
    """The chain's answer once the decisions have had their say.

    An Ask is the chain's answer only after every Deny had its say; the
    decisions answer it from the session's records or the host, so an
    answer never re-opens a deny. A wait the run's kill cut short is the
    kill landing late, not a ruling, so it raises as every other
    abandoned wait does rather than being rendered as a refusal the
    document never made.

    Args:
        ctx (CommandContext): the context the chain was shown.
        asked (Deny | Ask | None): what the chain answered.
        registry (MountRegistry): registry holding the decisions.
        cancel (asyncio.Event | None): the run's kill channel.
        claimant (Claimant | None): the command and its line, as
            ``admit`` takes it.
    """
    if not isinstance(asked, Ask):
        return asked
    action = await registry.decisions.resolve(ctx, asked, cancel, claimant)
    if isinstance(action, Abandoned):
        raise MirageAbortError()
    return action


async def admit(
    name: str,
    args: list[str],
    operands: Sequence[str | PathSpec],
    session: SessionState,
    registry: MountRegistry,
    namespace: Namespace | None,
    stdin: ByteSource | None = None,
    redirects: Sequence[PathSpec] = (),
    cancel: asyncio.Event | None = None,
    claimant: Claimant | None = None,
    intrinsic: bool = False,
    unread: frozenset[str] = frozenset(),
    rules_only: bool = False,
    gated: (
        tuple[
            CommandContext, Deny | Ask | None, tuple[Deny | Ask | Route, ...]
        ]
        | None
    ) = None,
    search_spec: CommandSpec | None = None,
) -> Refused | Admitted:
    """The command plane's admission of one command: the policy chain,
    then the decisions.

    The one gate every command class passes through, in the tree
    (``_run_argv``, once the words are expanded) and for a line a
    runtime takes whole (``admit_line``, per parsed command). A word
    a closed tree names nothing for is the profile's Deny, like any
    other leaf's; a path the session cannot see is dropped before any
    method, so a rule never names it and the dispatcher answers ENOENT; a Deny
    renders in the outcome table's voice; an Ask is answered by the
    entry point from the session's grants or the host. A command that gets
    through comes back as its ``Admitted`` gate, which its own I/O
    consults for the entries the gate did not see.

    Args:
        name (str): command name, expanded.
        args (list[str]): the words after it.
        operands (Sequence[str | PathSpec]): the same words, classified.
        session (SessionState): the session running the line.
        registry (MountRegistry): registry holding the policies, the
            decisions and the CLI installs.
        namespace (Namespace | None): the link table.
        stdin (ByteSource | None): the line's stdin, which decides
            whether a bare ``rg`` reads the working directory.
        redirects (Sequence[PathSpec]): the statement's expanded
            redirect targets, empty when it has none.
        cancel (asyncio.Event | None): the run's kill channel, carried
            only so a question put to a host cannot outlive the run
            that raised it. Nothing else here waits on anything outside
            mirage.
        intrinsic (bool): the shell provides the operation directly, so
            a function of the same name cannot bypass a tree's root.
        claimant (Claimant | None): the command and its line, None
            outside a line. On a line, every grant behind the command
            is claimed on the line's hand-off for that occurrence,
            whether a pass that judges the line before it runs
            (``prejudge_line``, ``admit_line``) or the gate that runs
            it is reading, and spent when the line ends, so one
            question covers one run rather than one reader; a reader
            outside a line spends what it matched. A refusal needs no
            such care -- the record refuses the agent's retry from the
            decisions either way.
        unread (frozenset[str]): paths no policy is shown, as ``gate``
            takes them.
        rules_only (bool): ask the profile's rules alone, as ``gate``
            takes it.
        gated (tuple | None): what ``gate`` said about this run already,
            asked dry by a construct that evaluated the command itself
            and handed it over, which is read in place of asking again;
            None asks it.
        search_spec (CommandSpec | None): the expanded flat search grammar.
    """
    if gated is None:
        gated = await gate(
            name,
            args,
            operands,
            session,
            registry,
            namespace,
            stdin,
            redirects,
            intrinsic=intrinsic,
            unread=unread,
            rules_only=rules_only,
            line=claimant.occurrence.source if claimant is not None else "",
            unwatched=await _unwatched(name, session, registry),
            search_spec=search_spec,
        )
    ctx, asked, answers = gated
    action = await resolved(ctx, asked, registry, cancel, claimant)
    if action is None:
        granted = [
            r.rule
            for r in session.decisions
            if r.scope is Scope.SESSION and r.outcome is Outcome.ALLOW
        ]
        if isinstance(asked, Ask):
            granted[:0] = asked.rules or (ask_rule(ctx, asked),)
        return Admitted(
            rules=session.commands,
            ctx=ctx,
            judged=frozenset(_norm(p.virtual) for p in ctx.paths),
            granted=tuple(granted),
            route=command_route(answers),
        )
    err, code = await render_command_deny(name, action, ctx)
    return Refused(err, code, decision_of(action))


async def _unwatched(
    name: str, session: SessionState, registry: MountRegistry
) -> bool:
    """Whether no policy can see a command, so its gate asks none: no
    rule is in force, it is no path and no service CLI a hiding profile
    leaves out, no policy's ``pre_command`` watches it (the chain then
    allows it whatever its words) and none reads it after it runs.

    Args:
        name (str): command name, expanded.
        session (SessionState): the session running the line.
        registry (MountRegistry): registry holding the policies and the
            CLI installs.
    """
    if session.commands is not None or "/" in name:
        return False
    if (
        registry.tools.get(name) is not None
        and session.visibility.paths is not None
    ):
        return False
    policies = registry.policies
    sid = session.session_id
    return not (
        await policies.watches_command(name, sid)
        or await policies.wants_for("post_command", sid)
    )


@dataclass(frozen=True, slots=True)
class RedirectAsked:
    """What the session's trees answer about a redirect no command owns
    when they do not simply let it open: the question the decisions read a
    grant against, the trees' answer and the path the rule named.

    Args:
        question (CommandContext): the redirect as the decisions read it.
        answer (Deny | Ask): the trees' answer.
        named (str): the virtual path the answer is about.
    """

    question: CommandContext
    answer: Deny | Ask
    named: str


def redirect_asked(
    targets: Sequence[PathSpec],
    session: SessionState,
    namespace: Namespace | None,
) -> RedirectAsked | None:
    """The trees' answer about the files a redirect no command owns
    opens, read without asking anyone: the half of ``admit_redirect``
    the dry run shares. None when they let it open.

    Args:
        targets (Sequence[PathSpec]): the redirect's targets, expanded.
        session (SessionState): the session running the line.
        namespace (Namespace | None): the link table.
    """
    rules = session.commands
    if rules is None or not targets:
        return None
    links = (
        namespace.session_links(session)
        if namespace is not None and namespace.nodes
        else None
    )
    paths = list(targets)
    if links is not None:
        paths.extend(
            p
            for p in follow_paths(links, list(targets), True)
            if isinstance(p, PathSpec)
        )
    seen = _seen(session, paths)
    ruling = redirect_ruling(seen, rules)
    if ruling.outcome is Outcome.ALLOW:
        return None
    rule = ruling.rule
    assert rule is not None
    named = ruling.matched_path or seen[0].virtual
    question = CommandContext(
        command="",
        paths=seen,
        argv=tuple(p.virtual for p in seen),
        cwd=session.cwd,
        session_id=session.session_id,
    )
    answer: Deny | Ask
    if ruling.outcome is Outcome.ASK:
        answer = Ask(
            ruling.reason,
            rule,
            ruling.asks,
            policy=PermissionsPolicy.__name__,
        )
    else:
        answer = Deny(
            ruling.reason,
            path=named,
            policy=PermissionsPolicy.__name__,
            rule=rule,
        )
    return RedirectAsked(question, answer, named)


def redirect_refused(
    targets: Sequence[PathSpec],
    named: str,
    action: Deny | Pending,
    voice: str,
) -> Refused:
    """A redirect's refusal in bash's voice for a file it could not open
    (``bash: line 1: f: Permission denied``, exit 1), the decision on
    the result.

    Args:
        targets (Sequence[PathSpec]): the redirect's targets.
        named (str): the virtual path the refusal is about.
        action (Deny | Pending): what refuses it.
        voice (str): how the shell leads its diagnostic.
    """
    shown = next((p for p in targets if p.virtual == named), targets[0])
    err = encode_text(f"{voice}{shown.raw_path}: Permission denied\n")
    return Refused(err, 1, decision_of(action))


async def admit_redirect(
    targets: Sequence[PathSpec],
    session: SessionState,
    registry: MountRegistry,
    namespace: Namespace | None,
    at: TSNodeLike | None = None,
) -> Refused | None:
    """The gate of the files a redirect opens that no command owns: a
    compound statement's (``{ cat; } < f``, a loop, a subshell, an
    ``if``) or a bare one (``> f``, ``exec 3< f``). A command's own
    redirects are judged with the command; these have no command, so
    the session's trees alone are asked, and only a root leaf scoped to
    a path the redirect opens, by its paths or by its mount entry's
    folder, speaks (``redirect_ruling``). A coded
    policy is not asked: it judges the open itself, at the dispatcher.

    A hidden target is dropped first, so the open answers ENOENT; links
    are followed as a command's redirect targets are. A deny, or an ask
    the host did not grant, refuses in bash's voice for a redirect it
    could not open (``bash: line 1: f: Permission denied``, exit 1),
    with the decision on the result. An ask is claimed for the place
    the redirect stands on its line (``at``), so each open is a nod of
    its own, as each command is.

    Args:
        targets (Sequence[PathSpec]): the redirect's targets so far,
            expanded.
        session (SessionState): the session running the line.
        registry (MountRegistry): registry holding the decisions.
        namespace (Namespace | None): the link table.
        at (TSNodeLike | None): the target word of the redirect that
            opens them, None for targets no one redirect opens (a line
            judged whole).
    """
    asked = redirect_asked(targets, session, namespace)
    if asked is None:
        return None
    answer = asked.answer
    action: Deny | Pending | None
    if isinstance(answer, Ask):
        caller = current_caller()
        call = call_of(caller, registry.decisions, session.session_id)
        claimant = (
            None
            if call is None
            else Claimant(
                call,
                Occurrence(None, asked.named, 0, 0)
                if at is None
                else occurrence_of(at, call),
            )
        )
        action = await resolved(
            asked.question, answer, registry, caller.stop, claimant
        )
        if action is None:
            return None
    else:
        action = answer
    return redirect_refused(targets, asked.named, action, shell_voice())


async def admit_test(
    name: str,
    words: list[str],
    session: SessionState,
    registry: MountRegistry,
    namespace: Namespace | None,
    cancel: asyncio.Event | None = None,
    claimant: Claimant | None = None,
) -> Admitted:
    """Admit a ``[ ]`` test, or one ``[[ ]]`` leaf, as the command it
    is: the shell evaluates it itself, so no command gate saw its words,
    and a tree or a policy answers it by its own name as
    it answers ``test`` on the same words.

    Args:
        name (str): ``[`` or ``[[``.
        words (list[str]): what it tests, expanded, operators included.
        session (SessionState): the session running the line.
        registry (MountRegistry): registry holding the policies, the
            decisions and the CLI installs.
        namespace (Namespace | None): the link table.
        cancel (asyncio.Event | None): the run's kill channel.
        claimant (Claimant | None): the test and its line, None outside
            a line.

    Raises:
        CondRefused: the gate refused it.
    """
    # What a test tests is expanded already, so no glob character in it
    # is live: `[[ $x == 'a * b' ]]` compares text and names no file.
    classified = await classified_words(
        name, words, session, registry, [True] * len(words)
    )
    verdict = await admit(
        name,
        words,
        classified[1:],
        session,
        registry,
        namespace,
        cancel=cancel,
        claimant=claimant,
        intrinsic=True,
    )
    if isinstance(verdict, Refused):
        raise CondRefused(verdict.stderr, verdict.exit_code, verdict.decision)
    return verdict


async def loop_command_held(
    name: str,
    session: SessionState,
    registry: MountRegistry,
    routing: RouteDecision[RuntimeIdentity] | None,
    consumer: Consumer = Consumer.SESSION,
) -> bool:
    """Whether a command the shell runs itself inside a loop (a test,
    ``echo``, ``printf``, ``:``, ``true``, ``false``, or a call of a
    function) takes the command path whatever the gate says: the session
    holds an alias, which may rewrite it, an ``exec`` bound its stdout,
    where a write goes through the bound descriptor, a limit caps its
    output, which the command path applies (``guard_io``), the shell
    ignores PIPE, where a write to a closed pipe fails the command rather
    than the shell, the name does not resolve to ``consumer`` where the
    line is placed, a machine is named for it, or a post method watches a
    command's run. A call also takes it when a RETURN action would run as
    it returns or ``FUNCNEST`` limits its nesting, and a mount command
    when a run of it naming no path reaches one a backend or a filetype
    registers of its own rather than the one every mount shares.

    Args:
        name (str): the command's name.
        session (SessionState): the session running the line.
        registry (MountRegistry): registry holding the policies and the
            CLI installs.
        routing (RouteDecision | None): the line's placement.
        consumer (Consumer): what the name must resolve to: the shell's
            own builtin, or a function.
    """
    if consumer is Consumer.FUNCTION and (
        session.return_trap or session.env.get("FUNCNEST") is not None
    ):
        return True
    if session.terminal_output:
        limit = resolve_limit(
            name,
            workspace_limits=registry.command_limits,
            profile_limits=session.command_limits,
        )
        if limit is not None and (
            limit.max_lines is not None or limit.max_bytes is not None
        ):
            return True
    if lookup(name, session, registry, routing) is not consumer:
        return True
    if consumer is Consumer.MOUNT and not _shared_command(
        name, session, registry
    ):
        return True
    return await commands_held(session, registry, routing)


def _shared_command(
    name: str, session: SessionState, registry: MountRegistry
) -> bool:
    """Whether a run of ``name`` naming no path reaches the command
    every mount shares itself, read with its own grammar: no backend,
    filetype or caller registers one of its own, whatever that one says of
    its backend, nor a grammar the line would be read with instead.

    Args:
        name (str): the command's name.
        session (SessionState): the session running the line.
        registry (MountRegistry): registry holding the mounts.
    """
    try:
        entry = registry.execution_mount(
            name, [], session.cwd, (), session_access(session)
        )
    except MountCommandAmbiguous:
        return False
    if entry is None:
        return False
    shared = entry.general_command(name)
    return (
        shared is not None
        and entry.resolve_command(name) is shared
        and entry.spec_for(name) is shared.spec
    )


async def commands_held(
    session: SessionState,
    registry: MountRegistry,
    routing: RouteDecision[RuntimeIdentity] | None,
) -> bool:
    """Whether every command the shell runs itself takes the command path,
    whatever its name (``loop_command_held``): the line runs as a program
    (``env``, ``xargs``, ``find -exec``), whose head is the program and not
    the builtin, the session holds an alias, an ``exec`` bound its stdout,
    the shell ignores PIPE, a machine is named for the line, or a post
    method watches a command's run.

    Args:
        session (SessionState): the session running the line.
        registry (MountRegistry): registry holding the policies.
        routing (RouteDecision | None): the line's placement.
    """
    if is_program_invocation(session):
        return True
    if session.aliases or session._alias_view or session._alias_marks:
        return True
    if session.exec_stdout is not None:
        return True
    if SIGPIPE in ignored_signals(session):
        return True
    if routing is not None and routing.machine is not None:
        return True
    policies = registry.policies
    sid = session.session_id
    return await policies.wants_for(
        "post_command", sid
    ) or await policies.wants_for("post_execute", sid)


async def loop_command_gate(
    name: str,
    words: list[str],
    session: SessionState,
    registry: MountRegistry,
    namespace: Namespace | None,
    claimant: Claimant | None,
) -> tuple[CommandContext, Deny | Ask | None, tuple[Deny | Ask | Route, ...]]:
    """The gate's answer, asked dry as the command path asks it, about a
    command the shell runs itself inside a loop, one no check of
    ``loop_command_held`` sends down the command path. A command the gate
    answers nothing runs in the loop; one it answers runs on the command
    path, whose gate reads this answer rather than asking again
    (``admit``'s ``gated``).

    Args:
        name (str): the command's name.
        words (list[str]): the words after its name, expanded, as the
            command takes them (a test's ``]`` included).
        session (SessionState): the session running the line.
        registry (MountRegistry): registry holding the policies and the
            CLI installs.
        namespace (Namespace | None): the link table.
        claimant (Claimant | None): the command and its line, None
            outside a line.
    """
    classified = await classified_words(
        name, words, session, registry, [True] * len(words), namespace
    )
    return await gate(
        name,
        words,
        classified[1:],
        session,
        registry,
        namespace,
        line=claimant.occurrence.source if claimant is not None else "",
    )


async def _word_hints(
    line: list[str],
    session: SessionState,
    registry: MountRegistry,
    namespace: Namespace | None,
    as_program: bool | None = None,
) -> tuple[list[ValueType | None] | None, list[str | None] | None]:
    """The spec's per-position classification hints for a literal line,
    the way ``expand_argv`` computes them for an expanded one.

    Without them a bare filename operand stays text (``cat secret``
    from ``/data`` yields no ``/data/secret`` scope) and a chdir option
    (tar's ``-C``) resolves later words against the wrong base, so a
    rule and the run would disagree about the paths the line names.

    A mount command's spec is read, and so is a native capture's and an
    interpreter's: ``python3 steal.py`` runs on the runtime's own disk
    or a host process, where no dispatcher follows the read, so the
    script slot the spec declares is the one place a path rule can see
    the file. The tree's gate reads a native capture the same way
    (``expand_argv``), and an interpreter it runs itself for the script
    slot alone, since its other words become the program's argv there;
    here the hints reach no runtime word, since the line runs as typed,
    so there is nothing to lose by reading them all.

    Args:
        line (list[str]): the literal words, name first.
        session (SessionState): the session running the line.
        registry (MountRegistry): registry holding the specs.
        namespace (Namespace | None): the session's visible mounts and links.
        as_program (bool | None): how the line runs, as ``lookup`` takes it.
    """
    consumed = registry.match_command_prefix(line, session_access(session))
    joined = " ".join(line[:consumed])
    if joined in TEST_NAMES:
        return file_operands(joined, line[1:]), None
    consumer = lookup(joined, session, registry, as_program=as_program)
    if consumer is Consumer.FUNCTION or not (
        word_policy(consumer) is WordPolicy.MOUNT
        or consumer is Consumer.EXTERNAL
        or joined in INTERPRETER_NAMES
    ):
        return None, None
    # A wrapper's words are the program's it runs.
    runs = runs_as(joined, registry)
    reader = None
    if (
        joined == runs
        and consumer is Consumer.MOUNT
        and is_search_command(runs)
    ):
        reader = (
            namespace.session_links(session)
            if namespace is not None
            else NamespaceReader(
                None,
                registry.mount_rows,
                session.session_id,
                lambda: session.visibility,
            )
        )
    grammar = await spec_for_command(
        runs,
        registry,
        session.cwd,
        line[consumed:],
        reader=reader,
        access=session_access(session),
    )
    spec = grammar.spec
    if not spec:
        return None, None
    extra: list[ValueType | None] = ["str"] * (consumed - 1)
    word_kinds = extra + spec_word_kinds(
        spec, line[consumed:], runs, env_snapshot(session)
    )
    bases = spec_word_bases(
        spec, line[consumed:], session.cwd, runs, env_snapshot(session)
    )
    head: list[str | None] = [None] * (consumed - 1)
    word_bases = None if bases is None else head + bases
    return word_kinds, word_bases


async def classified_words(
    name: str,
    args: list[str],
    session: SessionState,
    registry: MountRegistry,
    literal: Sequence[bool] = (),
    namespace: Namespace | None = None,
    as_program: bool | None = None,
) -> list[str | PathSpec]:
    """One command's literal words, classified the way the runtime would
    classify them, so the gate and the run name the same paths.

    The run classifies a word with every glob character quoting made
    literal under its mark, so only a live one makes a pattern: a quoted
    ``'a * b'`` is text and a quoted ``'/data/a*'`` names that one file.
    A word the caller knows to hold no live glob character is read the
    same way here, and comes back with the marks off.

    Args:
        name (str): the head word.
        args (list[str]): the words after it.
        session (SessionState): the session running the line.
        registry (MountRegistry): registry holding the specs.
        literal (Sequence[bool]): which of ``args`` hold no live glob
            character (a quoted word, an assignment, a word expansion
            already resolved); a word past its end may hold one.
        namespace (Namespace | None): the session's visible mounts and links.
        as_program (bool | None): how the line runs, as ``lookup`` takes it.
    """
    spelled = [
        name,
        *(
            glob_walk.mark_globs(arg)
            if at < len(literal) and literal[at]
            else arg
            for at, arg in enumerate(args)
        ),
    ]
    word_kinds, word_bases = await _word_hints(
        spelled, session, registry, namespace, as_program
    )
    classified = await classify_parts(
        spelled,
        registry,
        session.cwd,
        word_kinds=word_kinds,
        word_bases=word_bases,
    )
    return [glob_walk.literal_word(item) for item in classified]


def redirect_paths(
    words: Sequence[Word], registry: MountRegistry, cwd: str
) -> tuple[PathSpec, ...]:
    """The paths a statement's redirect targets name.

    Shared by admission and by the dry run, because a rule reads a
    redirect the same way in both: a target only the runtime can expand
    names no path here, and one that is not path-shaped is not a file.

    Args:
        words (Sequence[Word]): the redirect targets as the gate reads
            them.
        registry (MountRegistry): registry the paths are classified
            against.
        cwd (str): session working directory.
    """
    targets = [
        classify_bare_path(w.value, registry, cwd)
        for w in words
        if w.text is not None
    ]
    return tuple(p for p in targets if isinstance(p, PathSpec))


def is_bare_exec(command: TSNodeLike | None) -> bool:
    """Whether a redirected statement's command is a bare `exec`, which
    installs its redirects on the shell for every later statement;
    `exec cmd` is a command.

    Args:
        command (TSNodeLike | None): the command node under the
            redirect, or None for a command-less redirect (`> file`).
    """
    if command is None or command.type != NT.COMMAND:
        return False
    named = get_parts(command)
    return (
        len(named) == 1
        and named[0].type == NT.COMMAND_NAME
        and get_text(named[0]) == "exec"
    )


def statement_redirects_raw(node: Any) -> list[Redirect]:
    """Find redirects bound to this command along the last-command chain.
    A bare ``exec`` (``exec 3< f``) has none: it installs them on the
    shell, and ``admit_redirect`` judges each as it opens.

    Args:
        node (Any): the command's parsed node.
    """
    return [] if is_bare_exec(node) else _bound_redirects(node)


def _bound_redirects(node: Any) -> list[Redirect]:
    """The redirects bound to a node along the last-command chain, as
    bash binds them: ``a && { b; } < f`` opens ``f`` for the group, after
    ``a`` ran.

    Args:
        node (Any): the parsed node.
    """
    owner = node
    parent = owner.parent
    while parent is not None and parent.type in REDIRECT_CHAIN:
        if (
            not parent.named_children
            or parent.named_children[-1].start_byte != owner.start_byte
        ):
            return []
        owner = parent
        parent = owner.parent
    if (
        parent is None
        or parent.type != NT.REDIRECTED_STATEMENT
        or not parent.named_children
        or parent.named_children[0].start_byte != owner.start_byte
    ):
        return []
    _, redirects = get_redirects(parent)
    return redirects


def _opens_file(r: Redirect) -> bool:
    """Whether a redirect names a file to open, not a body or a
    descriptor.

    Args:
        r (Redirect): the parsed redirect.
    """
    return (
        r.kind
        not in (
            RedirectKind.HEREDOC,
            RedirectKind.HERESTRING,
            RedirectKind.AMBIGUOUS,
        )
        and not isinstance(r.target, int)
        and r.target_node is not None
    )


def unowned_redirects(
    node: Any, homes: Mapping[str, str] | None
) -> list[tuple[Word, TSNodeLike]]:
    """The literal target of every redirect in a parsed line that no
    command owns, with the target's node: a compound statement's, a bare
    one's, a bare ``exec``'s, an assignment's. A command's own redirects
    are its words (``statement_redirects``); these are read for a line a
    runtime takes whole, where no executor opens them.

    Args:
        node (Any): the parsed line, or any node in it.
        homes (Mapping[str, str] | None): the homes each ``~name``
            names, ``""`` for a bare ``~``.
    """
    out: list[tuple[Word, TSNodeLike]] = []
    stack = [node]
    while stack:
        current = stack.pop()
        stack.extend(reversed(current.named_children))
        if current.type != NT.REDIRECTED_STATEMENT:
            continue
        inner, redirects = get_redirects(current)
        owner = inner
        while owner is not None and owner.type in REDIRECT_CHAIN:
            owner = owner.named_children[-1] if owner.named_children else None
        if (
            owner is not None
            and owner.type in REDIRECT_OWNERS
            and not is_bare_exec(owner)
        ):
            continue
        out.extend(
            (
                Word(str(r.target), literal_word(r.target_node, homes)),
                r.target_node,
            )
            for r in redirects
            if _opens_file(r)
        )
    return out


def opened_by(node: Any, homes: Mapping[str, str] | None) -> tuple[Word, ...]:
    """The literal targets of the redirects no command owns that the
    shell opens as it reaches ``node``: a bare statement's (``> f``), or
    a group's, a loop's, a subshell's, an ``if``'s, an assignment's or a
    bare ``exec``'s, bound along the last-command chain. Empty for a
    command that owns its redirects (``statement_redirects``) and for
    any node no redirect binds to.

    Args:
        node (Any): the parsed node.
        homes (Mapping[str, str] | None): the homes each ``~name``
            names, ``""`` for a bare ``~``.
    """
    if node.type == NT.REDIRECTED_STATEMENT:
        inner, redirects = get_redirects(node)
        if inner is not None:
            return ()
    elif node.type in REDIRECT_CHAIN or (
        node.type in REDIRECT_OWNERS and not is_bare_exec(node)
    ):
        return ()
    else:
        redirects = _bound_redirects(node)
    return tuple(
        Word(str(r.target), literal_word(r.target_node, homes))
        for r in redirects
        if _opens_file(r)
    )


def statement_stdin(node: Any) -> bytes | None:
    """Mark redirected input without opening or expanding its source.

    Args:
        node (Any): the command's parsed node.
    """
    return (
        b"" if any(r.fd == 0 for r in statement_redirects_raw(node)) else None
    )


def statement_redirects(
    node: Any, homes: Mapping[str, str] | None
) -> tuple[Word, ...]:
    """The redirect targets of the statement holding a command, as the
    gate reads its words: the raw text and the literal it names, None
    when only the runtime can expand it (refused wherever a rule reads
    the command's arguments, like any other word). Heredoc and
    herestring bodies are content, not paths, and a numeric target is
    an fd duplication; neither names a file.

    A redirect binds to one command, and which one is a question about
    the tree rather than the statement: ``a && b > f`` and ``a | b > f``
    both parse as a redirected_statement wrapping the whole list, so
    reading only its first child answered ``a`` and left ``b``, the
    command bash actually opens the file for, with no target at all.
    The walk climbs the last-command chain instead, which is bash's own
    rule for a list, a pipeline and a ``!``. A compound (``{ }``, a loop, a
    subshell) redirects every command inside it, which is not a chain,
    so none is claimed here: ``admit_redirect`` judges it as the shell
    opens it, and ``unowned_redirects`` reads it for a line a runtime
    takes whole.

    Args:
        node (Any): the command's parsed node.
        homes (Mapping[str, str] | None): the homes each ``~name``
            names, ``""`` for a bare ``~``.
    """
    return tuple(
        Word(str(r.target), literal_word(r.target_node, homes))
        for r in statement_redirects_raw(node)
        if _opens_file(r)
    )

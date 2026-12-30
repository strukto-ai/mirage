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
import logging
from collections.abc import Iterator, Mapping, Sequence
from typing import ClassVar, Literal, TypeAlias

from mirage.commands.spec.compile import compile_spec
from mirage.context.session_context import is_program_invocation
from mirage.policy.constants import MOUNT_ROOT_COMMANDS
from mirage.policy.types import Outcome
from mirage.runtime.constants import EXTERNAL_COMMANDS
from mirage.runtime.language import LanguageRuntime
from mirage.runtime.mixin import LineExecutorMixin, ProcessExecutorMixin
from mirage.runtime.types import RouteDecision, RuntimeIdentity
from mirage.shell.constants import NESTED_SHELLS
from mirage.utils.errors import CycleError
from mirage.utils.path import resolve_path
from mirage.utils.quote import shell_quote
from mirage.vfs.bin import BinViewVFS
from mirage.workspace.dispatcher.reader import NamespaceReader
from mirage.workspace.lookup.constants import (
    CAPTURABLE_BUILTINS,
    EXEC_WRAPPERS,
    INTERPRETER_NAMES,
    KEYWORDS,
    MACHINE_ONLY_BUILTINS,
    MACHINE_VIEW,
    NAMESPACE_COMMANDS,
    PROGRAM_WRAPPERS,
    ROUTED_COMMANDS,
    RUNNERS,
    SHELL_NAMES,
    SHELL_ONLY_BUILTINS,
    read_wrapper,
)
from mirage.workspace.lookup.types import (
    Consumer,
    ExternalTarget,
    FunctionTarget,
)
from mirage.workspace.mount import MountRegistry
from mirage.workspace.session import SessionState
from mirage.workspace.tools.types import CLIInstall

logger = logging.getLogger(__name__)


@dataclasses.dataclass(frozen=True, slots=True)
class CliTarget:
    install: CLIInstall
    kind: ClassVar[Consumer] = Consumer.CLI


CommandTarget: TypeAlias = (
    ExternalTarget
    | FunctionTarget
    | CliTarget
    | Literal[
        Consumer.SESSION, Consumer.NAMESPACE, Consumer.MOUNT, Consumer.UNKNOWN
    ]
)


def path_program(
    word: str,
    session: SessionState,
    registry: MountRegistry,
    links: NamespaceReader | None = None,
) -> str | None:
    """The program a path-spelled command word runs through the
    ``/usr/bin`` view (``/usr/bin/python3`` runs ``python3``); None for a
    word naming no file the session's view lists, a link loop included.

    Args:
        word (str): the command word, as typed.
        session (SessionState): the session (cwd, its programs).
        registry (MountRegistry): mount registry (the view's mount).
        links (NamespaceReader | None): the session's links, followed
            to the file; None to read the word as typed.
    """
    if "/" not in word:
        return None
    target = resolve_path(word, session.cwd)
    if links is not None:
        try:
            target = links.follow(target)
        except CycleError as exc:
            logger.debug("a link loop names no program: %s", exc)
            return None
    mount = registry.try_mount_for(target)
    if mount is None or not isinstance(mount.vfs, BinViewVFS):
        return None
    name = registry.resolve(target)[1].strip("/")
    if program(name, session, registry) is None:
        return None
    return name


def shell_program(
    word: str,
    session: SessionState,
    registry: MountRegistry | None,
    links: NamespaceReader | None,
) -> bool:
    """Whether the program a command execs (timeout's, xargs's) is a
    nested shell, which then runs as the process it was started in:
    ``bash``, or a path to it (``/bin/bash``).

    Args:
        word (str): the command word.
        session (SessionState): the session it runs in.
        registry (MountRegistry | None): where a path-spelled word finds
            its program; None takes the word as typed.
        links (NamespaceReader | None): the session's links.
    """
    if word in NESTED_SHELLS:
        return True
    if registry is None:
        return False
    return path_program(word, session, registry, links) in NESTED_SHELLS


def is_tool(
    name: str,
    session: SessionState,
    registry: "MountRegistry",
    as_program: bool | None = None,
) -> bool:
    """Whether a command word is a tool a tree's root decision governs.

    Every named command is a subject, shell builtins included: a closed
    tree naming ``cat`` leaves no ``echo`` and no ``cd``. Two kinds of
    word are not, because neither is a name the list could hold: a path
    being executed (its lines are each checked as they run), and the
    agent's own function where the function is what runs, which is any
    name but the shell's own words (cd, export), and its body's lines
    each pass the gate themselves.

    Args:
        name (str): expanded command name.
        session (SessionState): the shell session running the line.
        registry (MountRegistry): mount registry (command registration).
        as_program (bool | None): how the line runs, as ``lookup`` takes it.
    """
    if "/" in name:
        return False
    return (
        lookup(name, session, registry, as_program=as_program)
        is not Consumer.FUNCTION
    )


def runs_programs(
    bindings: Mapping[str, RuntimeIdentity | None],
) -> bool:
    """Whether a line's placement runs programs anywhere past the
    workspace: a machine, or the host.

    Args:
        bindings (Mapping[str, RuntimeIdentity | None]): the line's
            command bindings.
    """
    return any(
        runtime is not None and runtime.reach != "workspace"
        for runtime in bindings.values()
    )


def picks_machine(words: Sequence[str]) -> bool:
    """Whether a command's words are at most one ``--machine``, all that
    a view of its machines reads; any other option is the program's.

    Args:
        words (Sequence[str]): its words, its name excluded.
    """
    return (
        not words
        or (len(words) == 1 and words[0].startswith("--machine="))
        or (len(words) == 2 and words[0] == "--machine")
    )


def denies_by_command(
    name: str, session: SessionState, registry: "MountRegistry"
) -> bool:
    """Whether an unscoped profile rule denies every line of this tool.

    Mount-root refusals are judged first and can depend on glob matches.

    Args:
        name (str): the expanded command name.
        session (SessionState): the session running it.
        registry (MountRegistry): the command registry.
    """
    rules = session.commands
    if (
        name in MOUNT_ROOT_COMMANDS
        or " " in name
        or rules is None
        or not rules.trees
        or name in rules.unread
        or not is_tool(name, session, registry)
    ):
        return False
    for scoped in rules.trees:
        tree = scoped.tree
        if scoped.mount or tree.options or tree.other_options or tree.operands:
            continue
        node = tree.subcommands.get(name)
        if node is not None and (
            node.subcommands
            or node.options
            or node.other_options
            or node.operands
        ):
            continue
        leaves = tree.decision if node is None else node.decision
        if any(
            leaf.decision is Outcome.DENY and not leaf.paths for leaf in leaves
        ):
            return True
    return False


def runtime_refused(
    name: str,
    session: SessionState,
    registry: MountRegistry,
    routing: RouteDecision[RuntimeIdentity] | None = None,
    as_program: bool | None = None,
) -> bool:
    """Whether routing explicitly refused the external runtime for ``name``."""
    if routing is None:
        return False
    bindings = routing.bindings
    key = name if name in bindings else EXTERNAL_COMMANDS
    return (
        key in bindings
        and bindings[key] is None
        and lookup(name, session, registry, as_program=as_program)
        is Consumer.EXTERNAL
    )


def _is_native(runtime: RuntimeIdentity | None, name: str) -> bool:
    """Whether the runtime runs the name as a native program.

    A language runtime that also runs processes (local) still
    interprets its own language's names (python3), so those stay the
    session's builtin; any other name it captures runs natively.

    Args:
        runtime (Runtime | None): the runtime bound to the name.
        name (str): expanded command name.
    """
    if runtime is None or not isinstance(
        runtime, (LineExecutorMixin, ProcessExecutorMixin)
    ):
        return False
    return not (
        isinstance(runtime, LanguageRuntime) and name in runtime.commands
    )


def target_consumer(target: CommandTarget) -> Consumer:
    return target if isinstance(target, Consumer) else target.kind


def external_target(
    name: str, bindings: Mapping[str, RuntimeIdentity | None]
) -> ExternalTarget:
    """A named binding, including an explicit refusal, precedes the catch-all."""
    return ExternalTarget(bindings.get(name, bindings.get(EXTERNAL_COMMANDS)))


def routed_consumer(
    name: str,
    args: Sequence[str],
    session: SessionState,
    registry: MountRegistry,
    routing: RouteDecision[RuntimeIdentity] | None,
) -> tuple[Consumer, RouteDecision[RuntimeIdentity] | None]:
    """``lookup``'s answer, with ``lscpu`` the session's own when it
    picks the machines it answers for.

    Args:
        name (str): expanded command name.
        args (Sequence[str]): its words, argv[0] excluded.
        session (SessionState): shell session (function table).
        registry (MountRegistry): mount registry (command registration).
        routing (RouteDecision | None): the line's placement.
    """
    if _machine_view(name, args, routing):
        return Consumer.SESSION, routing
    return lookup(name, session, registry, routing), routing


def _machine_view(
    name: str,
    args: Sequence[str],
    routing: RouteDecision[RuntimeIdentity] | None,
) -> bool:
    return (
        name == MACHINE_VIEW
        and routing is not None
        and name not in routing.bindings
        and runs_programs(routing.bindings)
        and picks_machine(args)
    )


def resolve_target(
    name: str,
    args: Sequence[str],
    session: SessionState,
    registry: MountRegistry,
    routing: RouteDecision[RuntimeIdentity] | None = None,
) -> CommandTarget:
    """Select the winning registration under the current placement."""
    target = _first_target(name, session, registry, routing)
    # A machine view overrides native or mount execution. Keep a CLI's
    # installation: a glob can spell a selector but classify as a path.
    if (isinstance(target, ExternalTarget) or target is Consumer.MOUNT) and (
        _machine_view(name, args, routing)
    ):
        return Consumer.SESSION
    return target


def runs_on_machine(
    registry: MountRegistry,
    words: Sequence[str | None],
    session: SessionState,
    routing: RouteDecision[RuntimeIdentity],
) -> bool:
    """Whether a job's one program runs past the workspace, with a pid
    of its own there.

    Args:
        registry (MountRegistry): mount registry (command registration).
        words (Sequence[str | None]): the program's words, None for one
            only known when it runs.
        session (SessionState): shell session (function table).
        routing (RouteDecision): the line's placement.
    """
    runtime = program_runtime(registry, words, session, routing)
    return runtime is not None and runtime.reach != "workspace"


def program_runtime(
    registry: MountRegistry,
    words: Sequence[str | None],
    session: SessionState,
    routing: RouteDecision[RuntimeIdentity],
) -> RuntimeIdentity | None:
    """The runtime a command's program runs on: what the executor answers
    when it runs the word, a wrapper's program for a wrapper Mirage runs
    (it execs its program in place), and any program no layer of the
    workspace holds as one a name captures.

    Args:
        registry (MountRegistry): mount registry (command registration).
        words (Sequence[str | None]): the program's words, None for one
            only known when it runs.
        session (SessionState): shell session (function table).
        routing (RouteDecision): the line's placement.
    """
    head = program_head(registry, words, session, routing)
    if head in routing.bindings:
        return routing.bindings[head]
    if lookup(head, session, registry, routing) is Consumer.EXTERNAL:
        return routing.bindings.get(EXTERNAL_COMMANDS)
    return routing.fallback


def program_head(
    registry: MountRegistry,
    words: Sequence[str | None],
    session: SessionState,
    routing: RouteDecision[RuntimeIdentity],
) -> str:
    """The word naming the program a command's words run: the first, or
    the one a chain of wrappers Mirage runs comes to (``nice ./tool``),
    when every word is known before it runs.

    Args:
        registry (MountRegistry): mount registry (command registration).
        words (Sequence[str | None]): the program's words, None for one
            only known when it runs.
        session (SessionState): shell session (function table).
        routing (RouteDecision): the line's placement.
    """
    head = str(words[0])
    args = [word for word in words[1:] if word is not None]
    if len(args) == len(words) - 1:
        head, _ = _unwrapped(head, args, session, registry, routing)
    return head


def _unwrapped(
    head: str,
    args: list[str],
    session: SessionState,
    registry: MountRegistry,
    routing: RouteDecision[RuntimeIdentity],
) -> tuple[str, list[str]]:
    """The program a chain of wrappers Mirage runs comes to, and its
    words: the command itself when it is no such wrapper, and a
    ``/usr/bin`` path the program it names, as the plain path runs it.

    Args:
        head (str): the command name.
        args (list[str]): its words.
        session (SessionState): shell session (function table).
        registry (MountRegistry): mount registry (the ``/usr/bin`` view).
        routing (RouteDecision): the line's placement, where a machine
            that captures a wrapper by name runs it.
    """
    while runs_wrapper(head, args, session, registry, routing):
        at = read_wrapper(head, args)[0]
        if at is None:
            break
        head, args = args[at], args[at + 1 :]
    return path_program(head, session, registry) or head, args


def without_capture(
    routing: RouteDecision[RuntimeIdentity] | None, name: str
) -> RouteDecision[RuntimeIdentity] | None:
    """The line's placement with no runtime capturing ``name``, which is
    how ``builtin`` runs its target: the shell's own builtin, though a
    runtime takes the name by itself (``builtin kill``).

    Args:
        routing (RouteDecision | None): the line's placement.
        name (str): the builtin's name.
    """
    if routing is None or name not in routing.bindings:
        return routing
    bindings = {k: v for k, v in routing.bindings.items() if k != name}
    return dataclasses.replace(routing, bindings=bindings)


def runs_wrapper(
    name: str,
    args: Sequence[str],
    session: SessionState,
    registry: MountRegistry,
    routing: RouteDecision[RuntimeIdentity] | None,
    consumer: Consumer | None = None,
) -> bool:
    """Whether Mirage runs a wrapper itself (``handle_wrapper``): one no
    layer of the workspace holds (a function, a CLI, a mount's command)
    and no machine captures by name, with a program to run, or one that
    answers for itself without one (``nice`` alone prints the niceness).

    Args:
        name (str): expanded command name.
        args (Sequence[str]): its words, argv[0] excluded.
        session (SessionState): shell session (function table).
        registry (MountRegistry): mount registry (CLIs, mount commands).
        routing (RouteDecision | None): the line's placement.
        consumer (Consumer | None): the winner if already selected here.
    """
    bindings: Mapping[str, RuntimeIdentity | None] = (
        routing.bindings if routing is not None else registry.runtime_bindings
    )
    if name not in PROGRAM_WRAPPERS or name in bindings:
        return False
    if consumer is None:
        consumer = lookup(name, session, registry, routing)
    if consumer not in (Consumer.UNKNOWN, Consumer.EXTERNAL):
        return False
    return name in RUNNERS or read_wrapper(name, args)[0] is not None


def _layers(
    name: str,
    session: SessionState,
    registry: MountRegistry,
    routing: RouteDecision[RuntimeIdentity] | None = None,
    as_program: bool | None = None,
) -> Iterator[CommandTarget]:
    """Yield every layer holding the name, most-preferred first.

    The one place precedence is written down: ``lookup`` reads the first
    yield and ``lookup_all`` reads all of them. Lazy on purpose, so the
    winner costs exactly what it did before the split (a name an
    installed CLI answers never reaches the mount lookup). A profile's
    command trees do not narrow it: a word a closed tree names nothing
    for is found, and the policy gate refuses it.

    Args:
        name (str): expanded command name.
        session (SessionState): shell session (function table).
        registry (MountRegistry): mount registry (command registration).
        routing (RouteDecision | None): the line's placement; None
            outside a line, where the static bindings answer.
        as_program (bool | None): whether the name is invoked as a
            program; None reads the caller.
    """
    found = False
    bindings: Mapping[str, RuntimeIdentity | None] = (
        routing.bindings if routing is not None else registry.runtime_bindings
    )
    bound = bindings.get(name)
    native = _is_native(bound, name)
    refused = runtime_refused(name, session, registry, routing, as_program)
    install = registry.tools.get(name)
    if registry.tools.invoked_name == name:
        if install is not None:
            yield CliTarget(install)
        return
    body = (
        session.functions.get(name)
        if install is None or install.shell_enabled
        else None
    )
    # A program invocation considers a function only after all program layers.
    if as_program is None:
        as_program = body is not None and is_program_invocation(session)
    if body is not None and not as_program and name not in SHELL_ONLY_BUILTINS:
        found = True
        yield FunctionTarget(body, session.function_site(name, body))
    if name in SHELL_NAMES and (
        name not in MACHINE_ONLY_BUILTINS or runs_programs(bindings)
    ):
        found = True
        yield (
            ExternalTarget(bound)
            if (native or refused) and name in CAPTURABLE_BUILTINS
            else Consumer.SESSION
        )
    if name in NAMESPACE_COMMANDS:
        found = True
        yield Consumer.NAMESPACE
    if body is not None and not as_program and name in SHELL_ONLY_BUILTINS:
        found = True
        yield FunctionTarget(body, session.function_site(name, body))
    if install is not None:
        found = True
        yield CliTarget(install)
    if (native or refused) and name not in SHELL_NAMES:
        found = True
        yield ExternalTarget(bound)
    if (
        name in ROUTED_COMMANDS
        or registry.mount_for_command(runs_as(name, registry)) is not None
    ):
        found = True
        yield Consumer.MOUNT
    if body is not None and as_program:
        found = True
        yield FunctionTarget(body, session.function_site(name, body))
    fallback = bindings.get(EXTERNAL_COMMANDS)
    fallback_native = isinstance(
        fallback, (LineExecutorMixin, ProcessExecutorMixin)
    )
    if not found and name not in bindings and (fallback_native or refused):
        yield ExternalTarget(fallback)


def _first_target(
    name: str,
    session: SessionState,
    registry: MountRegistry,
    routing: RouteDecision[RuntimeIdentity] | None,
    as_program: bool | None = None,
) -> CommandTarget:
    return next(
        _layers(name, session, registry, routing, as_program),
        Consumer.UNKNOWN,
    )


def lookup(
    name: str,
    session: SessionState,
    registry: MountRegistry,
    routing: RouteDecision[RuntimeIdentity] | None = None,
    as_program: bool | None = None,
) -> Consumer:
    """Route a command name to the layer that consumes it.

    Order mirrors dispatch precedence: a function shadows every name but
    the shell's own words (cd, export), builtins shadow installed CLIs,
    CLIs shadow mount commands, and a name nobody registers is UNKNOWN
    (command not found). Install-time
    collision rules keep the CLI arm honest: a CLI may not take a shell
    builtin's or a general command's name, so the only shadowing a CLI
    can actually exert is over a mount-specific custom command.

    The full landscape, in precedence order. The column to watch is
    what resolves the name: session or workspace state for the named
    layers, operand paths for mounts::

        Consumer   Example              Resolved by          Words
        FUNCTION   deploy() {..}        session.functions    shell-expanded
        SESSION    cd, echo, export     name in SHELL_NAMES  shell-expanded
        NAMESPACE  ln -s, readlink      NAMESPACE_COMMANDS   shell-expanded
        CLI        slack message send   registry.tools        shell-expanded
        MOUNT      grep, cat, du        operand paths        pushdown
        UNKNOWN    bogus                nobody               untouched, 127

    Named process captures select EXTERNAL before mount commands. The
    EXTERNAL_COMMANDS capture handles names no preceding layer owns.

    This is the winner only. A name can sit in more than one layer at
    once (a function shadowing an installed CLI); ``lookup_all`` reports
    them all, which is what ``type -a`` prints. Reading one item off the
    generator is what makes that sharing free: the lookups after the
    winner never run, so dispatch pays exactly what it did when this was
    a chain of ``if`` arms.

    Args:
        name (str): expanded command name.
        session (SessionState): shell session (function table).
        registry (MountRegistry): mount registry (command registration).
        routing (RouteDecision | None): the line's placement; None
            outside a line, where the static bindings answer.
        as_program (bool | None): whether the name is invoked as a
            program; None reads the caller.
    """
    return target_consumer(
        _first_target(name, session, registry, routing, as_program)
    )


def lookup_all(
    name: str,
    session: SessionState,
    registry: MountRegistry,
    routing: RouteDecision[RuntimeIdentity] | None = None,
) -> list[Consumer]:
    """Every layer holding the name, most-preferred first.

    Empty when nothing holds it, where ``lookup`` says UNKNOWN. Only
    introspection (``type -a``, ``which -a``) needs this: dispatch runs
    the winner and never asks what it shadowed.

    Args:
        name (str): expanded command name.
        session (SessionState): shell session (function table).
        registry (MountRegistry): mount registry (command registration).
        routing (RouteDecision | None): the line's placement; None
            outside a line, where the static bindings answer.
    """
    return [
        target_consumer(target)
        for target in _layers(name, session, registry, routing)
    ]


def program(
    name: str, session: SessionState, registry: MountRegistry
) -> Consumer | None:
    """The layer a name runs from as a program, None when it is none.

    A program is what a real system ships as a file on PATH, so it has
    one under ``/usr/bin`` here: every mount, namespace and CLI command,
    every name a runtime captures by name, and each builtin a real
    system also finds on disk (echo, test, xargs). The shell's own words
    (cd, export, history: ``SHELL_ONLY_BUILTINS``), reserved words,
    functions and aliases have no file, and a shell word keeps none
    when a mount registers the same name, since the builtin is what
    runs. Nor does a name only the external fallback capture takes: it
    takes any word, so like bash's ``command_not_found_handle`` it runs
    a name without making it a program. An interpreter (python3, node)
    is a program only where a language runtime is bound to it: without
    one it answers 127, as it does on a system that never installed it.
    A function shadowing a program leaves the file in place, as it does
    on PATH. ``lscpu`` is one wherever its view of the machines answers
    it: a runtime runs programs and none takes the name itself.

    Args:
        name (str): the command word.
        session (SessionState): shell session (function table, allow
            list).
        registry (MountRegistry): mount registry (command registration).
    """
    if "/" in name or name in KEYWORDS:
        return None
    for target in _layers(name, session, registry):
        consumer = target_consumer(target)
        if consumer is Consumer.FUNCTION:
            continue
        if consumer is Consumer.SESSION and name in SHELL_ONLY_BUILTINS:
            return None
        if (
            consumer is Consumer.SESSION
            and name in INTERPRETER_NAMES
            and not isinstance(
                registry.runtime_bindings.get(name), LanguageRuntime
            )
        ):
            return None
        if (
            consumer is Consumer.EXTERNAL
            and name not in registry.runtime_bindings
        ):
            return None
        return consumer
    if name == MACHINE_VIEW and runs_programs(registry.runtime_bindings):
        return Consumer.SESSION
    return Consumer.UNKNOWN if name in RUNNERS else None


def execs(name: str, session: SessionState, registry: MountRegistry) -> bool:
    """Whether a builtin that execs its operand (xargs, timeout) finds it.

    GNU execs the name, so a shell word with no file on PATH (cd,
    export) is missing there, as is a name nothing provides. A function
    runs too, where it is what the name runs (a shell word shadows
    one): mirage runs the line in the shell, which is how these reach
    it. A path is left to the run, which reports on it.

    Args:
        name (str): the command word.
        session (SessionState): the session it would run in.
        registry (MountRegistry): mount registry (command registration).
    """
    return (
        "/" in name
        or program(name, session, registry) is not None
        or lookup(name, session, registry)
        in (Consumer.FUNCTION, Consumer.EXTERNAL)
    )


def program_note(
    name: str, session: SessionState, registry: MountRegistry
) -> str | None:
    """What a program's ``/usr/bin`` file says about it, None when the
    name is no program.

    One line: what runs the name, and ``--help`` where the program's
    spec answers it, which a mount command's and a CLI's do; a builtin's
    answer varies (``ln --help`` and ``echo --help`` print no help), so
    a builtin's line names none.

    Args:
        name (str): the command word.
        session (SessionState): shell session (function table, allow
            list).
        registry (MountRegistry): mount registry (command registration,
            runtimes).
    """
    consumer = program(name, session, registry)
    if consumer is None:
        return None
    runtime = registry.runtime_bindings.get(name)
    if runtime is not None and (
        consumer is Consumer.EXTERNAL or name in INTERPRETER_NAMES
    ):
        return f"{name} runs on the workspace's {runtime.name} runtime."
    help_line = f" Help: {shell_quote(name)} --help"
    if consumer is Consumer.CLI:
        return f"{name} is a CLI registered with this workspace.{help_line}"
    runs = runs_as(name, registry)
    mount = (
        registry.mount_for_command(runs)
        if consumer is Consumer.MOUNT
        else None
    )
    spec = mount.spec_for(runs) if mount is not None else None
    if spec is not None and any(
        "--help" in o.names for o in compile_spec(spec).options
    ):
        return f"{name} is built into mirage.{help_line}"
    return f"{name} is built into mirage."


def runs_as(name: str, registry: MountRegistry) -> str:
    """The program a command word runs: a wrapper no mount registers
    (``egrep``) runs the program it names, any other word itself.

    Args:
        name (str): the command word.
        registry (MountRegistry): mount registry (command registration).
    """
    if name in EXEC_WRAPPERS and registry.mount_for_command(name) is None:
        return EXEC_WRAPPERS[name][0]
    return name


def programs(session: SessionState, registry: MountRegistry) -> list[str]:
    """Every program name the session can run, sorted: the ``/usr/bin``
    listing.

    The names are gathered from each layer that can hold a program and
    kept only where ``program`` says the name runs as one, so the
    listing and a lookup never disagree. A name only the external
    fallback capture would take cannot be listed, since that capture
    takes any word.

    Args:
        session (SessionState): shell session (function table, allow
            list).
        registry (MountRegistry): mount registry (command registration).
    """
    names = set(SHELL_NAMES) | NAMESPACE_COMMANDS | set(registry.tools.names())
    names |= ROUTED_COMMANDS | set(EXEC_WRAPPERS) | RUNNERS
    names |= {n for n in registry.runtime_bindings if n != EXTERNAL_COMMANDS}
    for mount in registry.mounts():
        names |= {cmd.name.split()[0] for cmd in mount.all_commands()}
    return sorted(
        n for n in names if program(n, session, registry) is not None
    )

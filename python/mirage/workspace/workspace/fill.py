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

from collections.abc import Iterable, Mapping, Sequence, Set
from copy import copy
from dataclasses import dataclass
from functools import partial
from typing import NamedTuple

from mirage.commands.cli.walk import invoked_env_names, supplied_env_names
from mirage.io.yield_budget import YieldBudget
from mirage.runtime.constants import WHOLE_LINE
from mirage.runtime.types import RouteDecision, RuntimeIdentity
from mirage.runtime.workspace import WorkspaceRuntime
from mirage.secrets.errors import SecretsError
from mirage.secrets.registry import fetch_secret
from mirage.secrets.summary import field_summary
from mirage.secrets.types import ResolvedSource
from mirage.shell.bytes import decode_text
from mirage.shell.constants import SHOPT_DEFAULTS
from mirage.shell.helpers import parse_function
from mirage.shell.parse import (
    arith_reads,
    assignment_values,
    command_invocations,
    command_words,
    env_reads,
    identifier_names,
    implicit_reads,
    opaque_reads,
    parse,
    referenced_names,
)
from mirage.shell.parse.names import walk_named_outside_defs
from mirage.shell.types import TSNodeLike
from mirage.shell.variable import ManagedRef, VarAttr, with_value
from mirage.utils.hidden import var_hidden
from mirage.workspace.lookup.lookup import lookup
from mirage.workspace.lookup.types import Consumer
from mirage.workspace.mount import MountRegistry
from mirage.workspace.session import SessionManager, SessionState
from mirage.workspace.session.state import deref
from mirage.workspace.tools.types import CLIInstall

# Appended to an alias value before parsing it for the read walk: the
# rest of the invoking line lands there at dispatch, so the trailing
# command's arguments are statically unknowable, never absent. "$@" is
# bash's own spelling for those words, and it parses as a special
# variable no read walk collects -- a synthetic *name* here would be a
# real variable a workspace could manage, and every alias would read it.
_ALIAS_REST = ' "$@"'

# A substitution runs commands of its own, read when it runs: a prefix
# assignment holding one runs code before the masks land, and one in a
# stored body reads the aliases of that moment, not the body's saved ones.
_SUBSTITUTIONS = frozenset({"command_substitution", "process_substitution"})


def _defined_bodies(node: TSNodeLike) -> dict[str, list[TSNodeLike]]:
    """Function bodies the line itself defines, every one per name.

    A name defined more than once on the line keeps every body: which
    definition an invocation runs depends on where it sits between them
    (``f() { :; }; f; f() { ...; }; f`` runs both), so all of them may
    be selected.

    Args:
        node (TSNodeLike): the parsed line.
    """
    out: dict[str, list[TSNodeLike]] = {}
    stack = [node]
    while stack:
        current = stack.pop()
        if current.type == "function_definition":
            name_node = current.child_by_field_name("name")
            body = current.child_by_field_name("body")
            text = name_node.text if name_node is not None else None
            if text and body is not None:
                out.setdefault(decode_text(text), []).append(body)
        stack.extend(current.named_children)
    return out


async def line_nodes(
    node: TSNodeLike, session: SessionState, budget: YieldBudget
) -> list[TSNodeLike]:
    """The line's tree plus every body its command words can run.

    A body runs at invocation, not where it is defined, so the read
    walks skip definition subtrees; this is where an invoked body joins
    back in. A command word pulls in every body it could select, all
    of them rather than the likeliest: the session's stored function
    AND the line's own redefinition (``f; f() { :; }`` runs the stored
    body first, so neither may shadow the other), and a stored alias's
    expansion, parsed here because dispatch reparses it after this pass
    has already run. The line, and a body it defines, read the live
    aliases, only under ``expand_aliases`` (the gate ``alias_value``
    applies at dispatch); a stored function's body reads the ones its
    definition saved, except in a substitution, which is read when it
    runs and so reads the live ones. Each name resolves once per alias
    table, so mutual recursion terminates; over-selection only ever
    over-fetches, under-selection is the bug.

    Args:
        node (TSNodeLike): the parsed line.
        session (SessionState): the session the line runs in (stored
            functions, aliases, shopts).
        budget (YieldBudget): the plan's turns.
    """
    defined = _defined_bodies(node)
    live: Mapping[str, str] = (
        session.aliases
        if session.shopts.get(
            "expand_aliases", SHOPT_DEFAULTS["expand_aliases"]
        )
        else {}
    )
    nodes: list[TSNodeLike] = [node]
    seen: set[tuple[str, int]] = set()
    expanded: set[tuple[str, int]] = set()
    frontier: list[tuple[TSNodeLike, Mapping[str, str]]] = [(node, live)]
    while frontier:
        await budget.run()
        current, aliases = frontier.pop()
        nested = _SUBSTITUTIONS if aliases is not live else frozenset()
        frontier.extend(
            (child, live)
            for outer in walk_named_outside_defs(current, nested)
            for child in outer.named_children
            if child.type in nested
        )
        plain = command_words(current, nested, plain=True)
        for word in command_words(current, nested):
            await budget.run()
            key = (word, id(aliases))
            found: list[tuple[TSNodeLike, Mapping[str, str]]] = []
            if key not in seen:
                seen.add(key)
                stored = session.functions.get(word)
                site = session._function_sites.get(word)
                saved = (
                    site.aliases
                    if site is not None
                    and site.source == stored
                    and site.aliases is not None
                    else live
                )
                if stored is not None:
                    found.extend(
                        (body, saved)
                        for body in parse_function(
                            stored, partial(parse, aliases=frozenset(saved))
                        )
                    )
                found.extend((body, live) for body in defined.get(word) or ())
            # A quoted head runs past an alias, so the alias is visited
            # apart: a bare use later on (a body's) still expands it.
            if word in aliases and word in plain and key not in expanded:
                expanded.add(key)
                # An alias is a textual prefix: dispatch appends the
                # invocation's rest to the value, so the value's
                # trailing command is parsed with a dynamic rest-word.
                # That keeps its argument list honest -- a CLI named in
                # an alias reads as "verbs unknowable" (whole spec
                # tree) rather than "no verb selected".
                found.append(
                    (
                        parse(
                            aliases[word] + _ALIAS_REST,
                            frozenset(aliases) - {word},
                        ),
                        aliases,
                    )
                )
            nodes.extend(body for body, _ in found)
            frontier.extend(found)
    return nodes


async def guest_bound(
    nodes: Sequence[TSNodeLike],
    decision: RouteDecision[RuntimeIdentity],
    budget: YieldBudget,
) -> bool:
    """Whether any of the line's commands runs on a guest runtime.

    A guest receives the exported environment as one snapshot, so
    every managed name may be read whatever the line spells --
    ``python3 -c 'os.environ[...]'`` never writes a ``$NAME`` the walk
    could see. The workspace runtime is the executor itself, whose commands
    read vars one at a time, so it does not count. Keyed on the walked
    set's own command words (stored function bodies included) because
    the static table binds every captured command in the workspace, not
    this line's.

    Args:
        nodes (Sequence[TSNodeLike]): the line's walked set
            (``line_nodes``).
        decision (RouteDecision): the line's placement decision.
        budget (YieldBudget): the plan's turns.
    """
    bindings = decision.bindings
    if not bindings:
        return False
    words: set[str] = {WHOLE_LINE}
    for node in nodes:
        await budget.run()
        words |= command_words(node)
    for word in words:
        runtime = bindings.get(word)
        if runtime is not None and not isinstance(runtime, WorkspaceRuntime):
            return True
    return False


class CliReads(NamedTuple):
    """The installed CLIs a line runs, and what they read from the env.

    Attributes:
        installs: each one's installation, by the name it runs under.
        names: the env names they read.
    """

    installs: Mapping[str, CLIInstall]
    names: frozenset[str]


def _cli_run(
    name: str,
    session: SessionState,
    registry: MountRegistry,
    as_program: bool,
) -> CLIInstall | None:
    """The installed CLI a command's name runs; None when it runs another
    thing, such as a function of the name.

    Args:
        name (str): the command's name.
        session (SessionState): the session the line runs in.
        registry (MountRegistry): the registry holding the installs.
        as_program (bool): whether the name is invoked as a program.
    """
    install = registry.tools.get(name)
    if install is None:
        return None
    consumer = lookup(name, session, registry, as_program=as_program)
    return install if consumer is Consumer.CLI else None


def still_run(
    installs: Mapping[str, CLIInstall],
    session: SessionState,
    registry: MountRegistry,
    as_program: bool,
) -> bool:
    """Whether each name still runs the installation found for it.

    While the policy pass waits, the host can uninstall a CLI or a function
    can take its name, and the pass then judges what the name runs instead.
    Installing a CLI again makes a new installation, so one found again here
    was there for the pass.

    Args:
        installs (Mapping[str, CLIInstall]): the installations, by name.
        session (SessionState): the session the line runs in.
        registry (MountRegistry): the registry holding the installs.
        as_program (bool): whether the names are invoked as programs.
    """
    return all(
        _cli_run(name, session, registry, as_program) is install
        for name, install in installs.items()
    )


async def cli_reads(
    nodes: Sequence[TSNodeLike],
    session: SessionState,
    registry: MountRegistry,
    as_program: bool,
    budget: YieldBudget,
) -> CliReads:
    """What the line's installed CLIs are about to read from the env.

    An installed CLI reads a managed name through ``Argument.env`` with
    no ``$NAME`` in the line's text, so the fill set has to be told. A
    head word counts only when dispatch would actually run the CLI
    (``lookup``): a function, builtin or namespace command shadowing
    the name wins routing, and a head the session's profile hides never
    runs at all. The invocation's literal words then prune the tree
    (``invoked_env_names``), so ``ntn api get`` contributes the api and
    get chain rather than every sibling verb's options, minus the
    options the invocation itself supplies (``supplied_env_names``):
    typed outranks environment, so the parser never reads those. A tree
    a mount serves is filled when its mount runs it
    (``MountRegistry.fill_env``): which mount's tree a head word reaches
    is known only then, after any ``cd`` before it on the line.

    Args:
        nodes (Sequence[TSNodeLike]): the line's walked set
            (``line_nodes``).
        session (SessionState): the session the line runs in.
        registry (MountRegistry): the registry holding the installs.
        as_program (bool): whether the line's commands are invoked as
            programs, past a function of the name.
        budget (YieldBudget): the plan's turns.
    """
    installs: dict[str, CLIInstall] = {}
    out: set[str] = set()
    for node in nodes:
        await budget.run()
        for head, args in command_invocations(node):
            if head is None:
                continue
            install = _cli_run(head, session, registry, as_program)
            if install is None:
                continue
            installs[head] = install
            literal = [arg for arg in args if arg is not None]
            if len(literal) != len(args):
                names = invoked_env_names(install.cli.spec, None)
            else:
                words = frozenset(
                    arg for arg in literal if not arg.startswith("-")
                )
                names = invoked_env_names(
                    install.cli.spec, words
                ) - supplied_env_names(install.cli.spec, literal)
            out |= names
    return CliReads(installs, frozenset(out))


def _replacement_blocked(part: TSNodeLike) -> bool:
    """Whether an assignment's subtree defeats the masking premise.

    A command or process substitution runs code before the prefix is
    over, and an opaque read (``${!name}``) reads a name no walk can
    spell, so neither may sit inside a masking statement.

    Args:
        part (TSNodeLike): one ``variable_assignment`` node.
    """
    if opaque_reads(part):
        return True
    stack = list(part.named_children)
    while stack:
        current = stack.pop()
        if current.type in _SUBSTITUTIONS:
            return True
        stack.extend(current.named_children)
    return False


def _assignment_masks(stmt: TSNodeLike) -> frozenset[str] | None:
    """The names a standalone assignment statement definitely replaces.

    None when the statement is not a plain replacement: a ``+=`` reads
    the standing value into the result, a subscript writes one element,
    a substitution in the value runs code mid-prefix, and a declaration
    operand that is not an assignment (a flag word, a bare name) leaves
    the statement's effect to the builtin's own rules.

    Args:
        stmt (TSNodeLike): a ``variable_assignment``,
            ``variable_assignments`` or ``declaration_command``
            statement node.
    """
    parts = (
        [stmt]
        if stmt.type == "variable_assignment"
        else list(stmt.named_children)
    )
    names: set[str] = set()
    for part in parts:
        if part.type != "variable_assignment":
            return None
        if any(child.type == "+=" for child in part.children):
            return None
        name_node = part.child_by_field_name("name")
        if name_node is None or name_node.type != "variable_name":
            return None
        text = name_node.text
        if not text:
            return None
        if _replacement_blocked(part):
            return None
        names.add(decode_text(text))
    return frozenset(names)


# The declaring builtins whose plain assignments land like ``X=v``:
# ``declare``/``typeset``/``export``/``readonly`` assign in any
# context. ``local`` is gated on the body flag because outside a
# function it refuses without writing, so the standing value stays
# readable.
_DECLARATION_MASK_HEADS = frozenset(
    {b"declare", b"typeset", b"export", b"readonly"}
)


def _declaration_replaces(stmt: TSNodeLike, in_body: bool) -> bool:
    """Whether a declaration statement's assignments land as writes.

    Args:
        stmt (TSNodeLike): a ``declaration_command`` statement.
        in_body (bool): the statement sits in a function body, where
            ``local`` writes; at top level it refuses without writing.
    """
    head = stmt.children[0].text if stmt.children else None
    if head == b"local":
        return in_body
    return head in _DECLARATION_MASK_HEADS


def _unset_masks(stmt: TSNodeLike) -> frozenset[str] | None:
    """The names a plain ``unset`` statement definitely removes.

    None when anything is unprovable: a flag other than ``-v``/``--``
    (``-f`` touches functions, ``-n`` the nameref itself), an operand
    no static read can spell, or a head that is not ``unset`` at all
    (the grammar parses ``unsetenv`` into the same node type, and no
    builtin answers it).

    Args:
        stmt (TSNodeLike): an ``unset_command`` statement node.
    """
    head = stmt.children[0].text if stmt.children else None
    if head != b"unset":
        return None
    names: set[str] = set()
    for child in stmt.named_children:
        if child.type == "word":
            text = child.text
            if not text or decode_text(text) not in ("-v", "--"):
                return None
        elif child.type == "variable_name":
            text = child.text
            if not text:
                return None
            names.add(decode_text(text))
        else:
            return None
    return frozenset(names)


async def masked_names(
    node: TSNodeLike,
    session: SessionState,
    budget: YieldBudget,
    in_body: bool = False,
) -> dict[str, int]:
    """Names one unit definitely replaces before anything can read them,
    each with the offset its replacing statement ends at.

    The unit's leading run of plain statements that only assign,
    declare-with-value or unset masks its names for everything after:
    the write lands before any command runs, invoked bodies and CLIs
    only run from later statements, and even an opaque read there
    observes the replacement. The prefix ends at the first statement
    that is anything else, that runs in the background (``&`` detaches
    it to a subshell, so nothing persists), or that touches a readonly
    name (the write fails and the standing value stays observable). A
    name read while still unmasked (``TOKEN=$TOKEN``) stays fetched:
    within a statement the read precedes the write. A replaced name stays
    replaced, so its one offset tells every later statement of the unit
    whether the replacement ran before it.

    The unit is the typed line for the top-level prefix, and a defined
    body for that body's own reads (``_own_masks``); ``in_body`` says
    which, because ``local`` writes only inside a function and refuses
    at top level with the standing value still readable.

    Args:
        node (TSNodeLike): the unit's parsed tree -- the line's
            own, one defined body's, or a stored statement's parent
            container.
        session (SessionState): the session the line runs in.
        budget (YieldBudget): the plan's turns.
        in_body (bool): the unit is a function body, where ``local``
            assigns.
    """
    masked: dict[str, int] = {}
    needed: set[str] = set()
    children = node.children
    for idx, stmt in enumerate(children):
        await budget.run()
        if not stmt.is_named or stmt.type == "comment":
            continue
        if stmt.type in ("variable_assignment", "variable_assignments"):
            masks = _assignment_masks(stmt)
        elif stmt.type == "declaration_command":
            masks = (
                _assignment_masks(stmt)
                if _declaration_replaces(stmt, in_body)
                else None
            )
        elif stmt.type == "unset_command":
            masks = _unset_masks(stmt)
        else:
            break
        if masks is None:
            break
        following = children[idx + 1] if idx + 1 < len(children) else None
        if following is not None and following.type == "&":
            break
        readonly = any(
            name in session.vars
            and VarAttr.READONLY in session.vars[name].attrs
            for name in masks
        )
        if readonly:
            break
        for name in referenced_names(stmt):
            for target in (name, deref(session, name)):
                if target not in masked:
                    needed.add(target)
        for name in masks - needed:
            masked.setdefault(name, stmt.end_byte)
    return masked


# A defined body joins the walk as one of these containers; an alias
# parses to a program, the shape the typed line has.
_BODY_CONTAINERS = frozenset({"compound_statement", "subshell"})


@dataclass(frozen=True, slots=True)
class _Body:
    """The stored body a walked unit stands in, for as long as the walk
    stays in it.

    Args:
        id (int | None): its node; None for a unit in no stored body.
        replaced (Mapping[str, int]): the names its leading statements
            replace, with the offset each is replaced by (``masked_names``).
        followed (set[str]): the names arithmetic need not follow again
            for its later units, which come in order
            (``_follow_arithmetic``), added to.
    """

    id: int | None
    replaced: Mapping[str, int]
    followed: set[str]


@dataclass(frozen=True, slots=True)
class _Masks:
    """The names replaced before a walked unit can read them.

    Args:
        own (Mapping[str, int]): those its own leading statements replace.
        body (_Body): the stored body it stands in.
        start (int): the offset it starts at in that body.
    """

    own: Mapping[str, int]
    body: _Body
    start: int

    def lasts(self, name: str) -> bool:
        """Whether the body replaced the name, for its later units too.

        Args:
            name (str): the name read.
        """
        replaced = self.body.replaced.get(name)
        return replaced is not None and replaced <= self.start

    def hides(self, name: str) -> bool:
        """Whether the name was replaced before the unit reads it.

        Args:
            name (str): the name read.
        """
        return name in self.own or self.lasts(name)

    def exposed(self, names: Set[str]) -> set[str]:
        """The names whose standing value the unit reads.

        Args:
            names (Set[str]): the names it reads.
        """
        return {name for name in names if not self.hides(name)}


async def _own_masks(
    node: TSNodeLike,
    session: SessionState,
    last: _Body,
    budget: YieldBudget,
) -> _Masks:
    """A walked unit's own leading masks, discounting its own reads.

    A defined body's prefix masks the body's later reads exactly as the
    line's prefix masks the line's: the body runs its statements in
    order, so ``local TOKEN=x`` shadows before anything after it can
    read, whatever scope the invocation runs in. An alias expansion is
    a program run mid-line, where ``local`` refuses without writing, so
    only the context-free forms mask there. A stored body joins as its
    statements, one node each (the granularity the per-statement policy
    pass judges at), but the stored list keeps the original container
    alive, so each statement recovers its body scope through its
    parent: the prefix that runs before it discounts its reads exactly as
    a same-line body's prefix would. A body's statements follow one
    another in the walked set, so its prefix is read once.

    Args:
        node (TSNodeLike): one walked unit past the line itself.
        session (SessionState): the session the line runs in.
        last (_Body): the body of the unit before, which this one stands
            in too when it is the next statement of it.
        budget (YieldBudget): the plan's turns.
    """
    own: dict[str, int] = {}
    if node.type in _BODY_CONTAINERS:
        own = await masked_names(node, session, budget, in_body=True)
    elif node.type == "program":
        own = await masked_names(node, session, budget)
    parent = node.parent
    if parent is None or parent.type not in _BODY_CONTAINERS:
        return _Masks(own, _Body(None, {}, set()), node.start_byte)
    if parent.id == last.id:
        return _Masks(own, last, node.start_byte)
    replaced = await masked_names(parent, session, budget, in_body=True)
    return _Masks(own, _Body(parent.id, replaced, set()), node.start_byte)


def _spelled_names(
    session: SessionState, name: str, assigned: Mapping[str, Set[str]]
) -> set[str]:
    """The other names an arithmetic read of one name reads next.

    Its nameref target, the names spelled in its session value and in what
    the line's own assignments may leave in it. Any element of an array or
    map value may be the one the recursion lands on (``arr=(TOKEN);
    $((arr))`` reads arr[0]), so every string in the structure counts.

    Args:
        session (SessionState): the session the line runs in.
        name (str): the name read.
        assigned (Mapping[str, Set[str]]): where the line's assignments
            lead each target.
    """
    out = {deref(session, name), *assigned.get(name, ())}
    var = session.vars.get(name)
    value = var.value if var is not None else None
    if isinstance(value, str):
        out.update(identifier_names(value))
    elif isinstance(value, dict):
        for item in value.values():
            out.update(identifier_names(item))
    elif value is not None:
        for element in value.elements.values():
            out.update(identifier_names(element))
    out.discard(name)
    return out


async def _assigned_reads(
    nodes: Sequence[TSNodeLike], budget: YieldBudget
) -> dict[str, set[str]]:
    """The names the line's own assignments may lead each name to.

    Args:
        nodes (Sequence[TSNodeLike]): the line's walked set.
        budget (YieldBudget): the plan's turns.
    """
    assigned: dict[str, set[str]] = {}
    for node in nodes:
        await budget.run()
        for name, literal, reads in assignment_values(node):
            names = assigned.setdefault(name, set())
            names.update(reads)
            if literal is not None:
                names.update(identifier_names(literal))
    return assigned


async def _follow_arithmetic(
    session: SessionState,
    reads: Iterable[str],
    masks: _Masks,
    pending: Mapping[str, ManagedRef],
    assigned: Mapping[str, Set[str]],
    followed: set[str],
    referenced: set[str],
    budget: YieldBudget,
) -> None:
    """Add the pending names one unit's arithmetic may read.

    Arithmetic resolution recurses: a name's value is evaluated as an
    expression of its own, so ``name=TOKEN; echo $((name))`` reads
    TOKEN. The chase follows every name the unit reads so through its
    session value, its nameref target and the line's own assignments,
    tokenizing values with ``identifier_names``. Which value lands is not
    modelled: every candidate counts, which only over-fetches. A pending
    managed name has no value yet, so the chase stops there: what its
    fetched value may spell is unknowable before the fetch. The executor
    closes that hole by planning again once the values land, so a fetched
    value naming another managed variable is reached on the next pass.

    A name is not followed again once nothing it leads to can be added:
    for the rest of the line when every pending name it reached is read,
    for the rest of the body when the others are ones the body replaced
    (``_Masks.lasts``). Where only the unit's own statements replaced
    one, the next unit follows it again.

    Args:
        session (SessionState): the session the line runs in.
        reads (Iterable[str]): the names the unit's arithmetic reads.
        masks (_Masks): the names replaced before the unit reads.
        pending (Mapping[str, ManagedRef]): unfetched managed vars.
        assigned (Mapping[str, Set[str]]): where the line's assignments
            lead each name (``_assigned_reads``).
        followed (set[str]): the names followed for the line, added to.
        referenced (set[str]): the names the line reads, added to.
        budget (YieldBudget): the plan's turns.
    """
    seen: set[str] = set()
    hidden: set[str] = set()
    in_body = False
    frontier = list(reads)
    while frontier:
        await budget.run()
        name = frontier.pop()
        if name in seen or name in followed:
            continue
        if name in masks.body.followed:
            in_body = True
            continue
        seen.add(name)
        if name in pending or deref(session, name) in pending:
            (hidden if masks.hides(name) else referenced).add(name)
        frontier.extend(_spelled_names(session, name, assigned))
    hidden = hidden - referenced
    if not hidden and not in_body:
        followed |= seen
    elif all(masks.lasts(name) for name in hidden):
        masks.body.followed.update(seen)


async def _wanted(
    session: SessionState,
    nodes: Sequence[TSNodeLike],
    pending: Mapping[str, ManagedRef],
    cli_env_names: frozenset[str],
    masked: frozenset[str],
    budget: YieldBudget,
) -> frozenset[str]:
    """The pending names the line's walked set is about to read.

    An opaque read (``opaque_reads``) or a command head no static read
    can spell (``$tool api ...`` -- the program that runs is not
    decidable before expansion, so neither is its read set) selects
    everything pending; otherwise the set is the walk's references
    (nameref targets resolved through the session), the printing forms'
    explicit targets, the implicit reads (``implicit_reads``: a tilde
    reads ``$HOME``, a bare ``cd`` does too), the names an arithmetic
    read reaches through stored values (``_follow_arithmetic``:
    ``name=TOKEN; echo $((name))`` reads TOKEN), the routed CLIs' env
    names, the eager-marked entries, and, when some command renders the
    whole environment, everything pending except what every such render
    provably skips (``env -u TOKEN``, an assignment prefix; the
    ``excluded`` third of ``env_reads``). Each walked unit's reads are
    discounted by that unit's own leading masks first (``_own_masks``:
    a body's ``local`` shadows its own later reads), and the line's
    masked names come off last, the opaque selections included: a
    masked name is replaced before anything at all runs, so whatever
    the line turns out to read observes the replacement, eagerness
    notwithstanding.

    Args:
        session (SessionState): the session the line runs in.
        nodes (Sequence[TSNodeLike]): the line's walked set.
        pending (Mapping[str, ManagedRef]): unfetched managed vars.
        cli_env_names (frozenset[str]): env names the line's installed
            CLIs read (``cli_reads``).
        masked (frozenset[str]): names the line replaces before any
            read (``masked_names``).
        budget (YieldBudget): the plan's turns.
    """
    referenced: set[str] = set()
    printed: set[str] = set()
    implicit: set[str] = set()
    rendered_any = False
    rendered_excluded: frozenset[str] | None = None
    evaluated: dict[int, frozenset[str]] = {}
    for position, node in enumerate(nodes):
        await budget.run()
        if opaque_reads(node) or any(
            head is None for head, _ in command_invocations(node)
        ):
            return frozenset(pending.keys() - masked)
        if reads := arith_reads(node):
            evaluated[position] = reads
    assigned = await _assigned_reads(nodes, budget) if evaluated else {}
    followed: set[str] = set()
    masks = _Masks({}, _Body(None, {}, set()), 0)
    for position, node in enumerate(nodes):
        await budget.run()
        if position:
            masks = await _own_masks(node, session, masks.body, budget)
        rendered, names, excluded = env_reads(node)
        if rendered:
            rendered_any = True
            rendered_excluded = (
                excluded
                if rendered_excluded is None
                else rendered_excluded & excluded
            )
        printed |= masks.exposed(names)
        implicit |= masks.exposed(implicit_reads(node))
        referenced |= masks.exposed(referenced_names(node))
        if position in evaluated:
            await _follow_arithmetic(
                session,
                evaluated[position],
                masks,
                pending,
                assigned,
                followed,
                referenced,
                budget,
            )
    wanted = (
        printed
        | implicit
        | cli_env_names
        | {name for name, ref in pending.items() if ref.eager}
    )
    for name in referenced:
        await budget.run()
        wanted.add(name)
        wanted.add(deref(session, name))
    if rendered_any:
        wanted |= pending.keys() - (rendered_excluded or frozenset())
    return frozenset((wanted & pending.keys()) - masked)


def _pending_of(session: SessionState) -> dict[str, ManagedRef]:
    """The session's unfetched managed names, hidden ones excluded.

    A hidden name never fetches at all: the snapshot filters it and
    expansion reads it as unset, so no fetch could ever be visible.

    Args:
        session (SessionState): the session the line runs in.
    """
    out: dict[str, ManagedRef] = {}
    for name, var in session.vars.items():
        if var.managed is None or var.value is not None:
            continue
        if var_hidden(session.visibility, name):
            continue
        out[name] = var.managed
    return out


def planning_session(session: SessionState) -> SessionState:
    """The session as it stands, for one plan to read.

    A plan takes turns, and what runs at one may write to the session. Read
    from a copy, a plan never mixes two states. Only the tables planning
    reads that change in place are copied: a fork also copies every other
    field a child shell keeps, several times the work.

    Args:
        session (SessionState): the session the line runs in.
    """
    held = copy(session)
    held.vars = session.vars.fork()
    held.functions = dict(session.functions)
    held._function_sites = dict(session._function_sites)
    held.aliases = dict(session.aliases)
    held.shopts = dict(session.shopts)
    return held


def is_current(held: SessionState, session: SessionState) -> bool:
    """Whether the session still is as a plan's copy has it.

    Args:
        held (SessionState): the copy (``planning_session``).
        session (SessionState): the session the line runs in.
    """
    return (
        held.vars.shell.same_vars(session.vars.shell)
        and held.functions == session.functions
        and held._function_sites == session._function_sites
        and held.aliases == session.aliases
        and held.shopts == session.shopts
    )


class AtOnce(YieldBudget):
    """A budget that takes no turn, for a plan nothing may change under."""

    async def run(self) -> None:
        return


async def fill_names(
    session: SessionState,
    nodes: Sequence[TSNodeLike],
    budget: YieldBudget,
    *,
    whole: bool,
    cli_env_names: frozenset[str],
) -> frozenset[str]:
    """The managed names one line is about to read, without fetching.

    Pure planning, split from :func:`fill_env` so the executor can
    consult the admission text-pass between deciding and fetching: a
    line already denied on its literal words never reaches a source.
    Masks come off each unit's own leading prefix: the line's, which
    ``line_nodes`` puts first, masks everything after it (a stored body
    or alias runs at an invocation point, after the masking prefix),
    and a defined body's masks only that body's reads (``_own_masks``).

    Args:
        session (SessionState): the session the line runs in.
        nodes (Sequence[TSNodeLike]): the line's walked set
            (``line_nodes``).
        budget (YieldBudget): the plan's turns.
        whole (bool): the line runs as one opaque program (a whole-line
            runtime), so every managed name may be read.
        cli_env_names (frozenset[str]): env names the line's installed
            CLIs read (``cli_reads``).
    """
    pending = _pending_of(session)
    if not pending:
        return frozenset()
    if whole:
        return frozenset(pending)
    masked = await masked_names(nodes[0], session, budget) if nodes else {}
    return await _wanted(
        session, nodes, pending, cli_env_names, frozenset(masked), budget
    )


async def fill_env(
    session: SessionState,
    names: frozenset[str],
    sources: Mapping[str, ResolvedSource],
    sessions: SessionManager,
) -> None:
    """Fetch the named managed values into the session.

    The session is the truth, not the workspace's declaration: it may
    carry entries the workspace never declared (per-session env, a
    hydrated record), and a var that already holds a value never
    refetches -- which also makes the re-entrant fill of a nested eval
    idempotent. Fetches group by ``(source, ref)``, one await per
    distinct secret, and the fetched value lands directly in
    ``session.vars`` with the pointer kept: this is the one host-tier
    writer, above the agent's gated session view.

    A failed fetch, or a secret without the wanted field, raises
    SecretsError naming the variable and the source -- never the ref,
    never any value, and never the source's own words, which go to the
    host log instead (an SDK error can spell paths or identifiers, and
    stderr is the agent's to read). The executor folds it into the
    line's result (exit 1), so a dead source fails exactly the
    commands that need it.

    Args:
        session (SessionState): the session the line runs in, written here.
        names (frozenset[str]): the fetch set (``fill_names``).
        sources (Mapping[str, ResolvedSource]): the workspace's
            declared instances. A pointer naming one fetches through
            its configured source; a pointer naming none falls back to
            the source of that name, built from ambient defaults.
        sessions (SessionManager): holds the session that ``session`` is,
            or is a copy of for one call: it is given each value too where
            it still waits for it, so the next call fetches none.
    """
    if not names:
        return
    pending = _pending_of(session)
    records = {name: session.vars[name] for name in pending}
    groups: dict[tuple[str, str], list[str]] = {}
    for name in sorted(names & pending.keys()):
        pointer = pending[name]
        groups.setdefault((pointer.source, pointer.ref), []).append(name)
    for (source, ref), group in groups.items():
        listed = ", ".join(group)
        # A declared instance is named by the deployment, so the
        # summary is told the source behind it: `{prod: {source: env}}`
        # must redact like `env`, not like an unknown name.
        declared = sources.get(source)
        provider = declared.source if declared is not None else source
        try:
            secret = await fetch_secret(source, ref, sources)
        except Exception as exc:
            # Not logged, the rule the whole secrets plane keeps: a log
            # is a copy nobody redacted, and the source's own words
            # ride `from exc`.
            raise SecretsError(
                f"{listed}: cannot fetch from {source}"
            ) from exc
        for name in group:
            key = pending[name].key
            value = secret.fields.get(key)
            if value is None:
                raise SecretsError(
                    f"{name}: wanted field {key!r}, the {source} secret "
                    f"has {field_summary(secret.fields, provider)}"
                )
            session.vars[name] = with_value(records[name], value)
            for held in sessions.copies(session.session_id):
                kept = held.vars.get(name)
                if kept is None or kept.value is not None:
                    continue
                if kept.managed == records[name].managed:
                    held.vars[name] = with_value(kept, value)

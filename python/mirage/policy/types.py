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

from collections.abc import Awaitable, Callable, Mapping, Sequence
from dataclasses import dataclass, field
from enum import StrEnum
from typing import Any, ClassVar, Literal, NoReturn, Protocol, TypeVar

from pydantic import BaseModel, ConfigDict, model_validator

from mirage.commands.spec.types import CommandSpec, WordKind
from mirage.runtime.types import ScriptSource
from mirage.secrets.config import SecretRef
from mirage.types import (
    JsonValue,
    Limit,
    Matched,
    MountMode,
    PathSpec,
    PolicyDecision,
    Producer,
    VfsCall,
)
from mirage.view.types import FileView, SessionView

T = TypeVar("T")


class _SealedMap(dict[str, Any]):
    """A tree node's mapping that refuses every write, so a rule set
    reads the same for as long as it lives. A dict, so it serializes,
    copies and pickles as one. Only ``_sealed`` builds one.
    """

    def _refuse(self, *args: Any, **kwargs: Any) -> NoReturn:
        raise TypeError("a rule set cannot change in place; build a new one")

    __setitem__ = __delitem__ = __ior__ = _refuse
    clear = pop = popitem = setdefault = update = _refuse

    def __reduce__(self) -> tuple[type["_SealedMap"], tuple[dict[str, Any]]]:
        return (_SealedMap, (dict(self),))


_EMPTY: Mapping[str, Any] = _SealedMap()


def _sealed(held: Mapping[str, T]) -> Mapping[str, T]:
    """A tree node's mapping as one nobody can change in place, so the
    matcher compiled for its rule set stays its matcher. A mapping this
    already sealed is kept; any other is copied, since a caller may
    still hold what backs it. An empty mapping is the one shared empty,
    since most nodes hold three.

    Args:
        held (Mapping[str, T]): the mapping as built.
    """
    if isinstance(held, _SealedMap):
        return held
    return _SealedMap(held) if held else _EMPTY


class MountRootQuery(Protocol):
    """The one registry question policy methods may ask.

    MountRegistry satisfies this structurally; the narrow protocol keeps
    this package a leaf (no workspace imports), so the registry can host
    a Policies instance without a cycle.
    """

    def is_mount_root(self, path: str) -> bool: ...


class Outcome(StrEnum):
    """What the profile's rules say about one line: the document's own
    three verbs and nothing else.

    ALLOW is silence as well as consent, since a line no tree speaks
    about runs. DENY exits 126 and prints the same line whichever leaf
    refused; the ``decision`` record carries the operator's reason when
    there is one.
    """

    ALLOW = "allow"
    ASK = "ask"
    DENY = "deny"


@dataclass(frozen=True, slots=True)
class Deny:
    """Refuse the command, op or session write, with a reason.

    Rendered by the entry point it fires at. The command plane prints
    bash's own ``<cmd>: Permission denied`` at 126; a Deny about a
    ``path`` prints the command's own line for that path and
    ``Permission denied`` at the command's operand exit code (1, tar
    2); a Deny carrying an ``error`` is that error, its reason the
    command's own diagnostic, ``<cmd>: <reason>``, at the same code.
    The dispatcher raises ``error``, else EACCES; the session view
    EACCES. The reason otherwise rides the result's ``decision`` record,
    so a document deny and a coded one print alike.

    Args:
        reason (str): why, without the command name and without a
            trailing newline; the entry point adds both.
        policy (str): the class name of the policy that spoke,
            stamped by the chain so no policy names itself.
        failed (bool): True when the chain refused on a policy's
            behalf because it raised.
        error (OSError | None): the specific error this refusal is
            (EBUSY on a mount root, EROFS on a read-only mount); None
            for a permission refusal.
        path (str | None): the path the refusal is about, as typed;
            None refuses the command whole.
        rule (CommandRule | None): the profile rule that refused, as an
            Ask carries the rule that asked; None for a coded condition.
        matched (Matched | None): what fired in that rule; not part of
            what the refusal is, so two denials differing only here
            compare equal.
    """

    kind: ClassVar[str] = "deny"

    reason: str
    policy: str = ""
    failed: bool = False
    error: OSError | None = None
    path: str | None = None
    rule: "CommandRule | None" = None
    matched: Matched | None = field(default=None, compare=False)


@dataclass(frozen=True, slots=True)
class Route:
    """Place a line or one command on a machine: the answer
    ``pre_execute`` gives for a line and ``pre_command`` for a command,
    beside a Deny.

    The machine runs every command it captures, as a ``route_policy``
    verdict naming it does; ``workspace`` keeps the line in Mirage. A
    Deny at the stage outranks it, and two policies placing one line on
    different machines refuse it, since neither choice is the line's.

    Args:
        machine (str | None): the machine's name under ``machines:``;
            None leaves each command on its first capturer.
        reason (str): why the line goes there, for ``explain`` to show;
            empty when the policy gives none.
        policy (str): the policy that placed the line; the chain fills
            it in.
    """

    kind: ClassVar[str] = "route"

    machine: str | None = None
    reason: str = ""
    policy: str = ""


@dataclass(frozen=True, slots=True)
class CommandRule:
    """The rule an ask or a refusal is keyed on: a leaf of a profile's
    command tree, or, for a coded Ask, one synthesized over what was
    asked about.

    A leaf is named by its place in the canonical tree, the mount its
    tree belongs to, and its decision, reason and paths. Editing any of
    them makes another rule, so an approval given to the old one no
    longer holds. A coded Ask's rule names the program, path, line or
    host it asked about, in ``commands`` or ``paths``.

    Args:
        reason (str): why, carried on the refusal or the ask; empty on
            a deny leaf that wrote none, whose refusal names what fired.
        decision (Outcome): what the leaf decides; ASK for a coded Ask's
            rule.
        at (str): the leaf's place, a JSON Pointer over the canonical
            tree (``/rm/--recursive/*``, a node's own decision at
            ``/rm/*``); empty for a coded Ask's rule.
        paths (tuple[str, ...]): the paths the leaf covers, anchored to
            its mount; empty covers every path.
        mount (str): the mount prefix of the tree the leaf belongs to;
            empty for a profile's top-level tree and for inline
            permissions.
        commands (tuple[str, ...]): what a coded Ask asked about; empty
            for a leaf.
    """

    reason: str
    decision: Outcome = Outcome.ASK
    at: str = ""
    paths: tuple[str, ...] = ()
    mount: str = ""
    commands: tuple[str, ...] = ()


@dataclass(frozen=True, slots=True)
class HideReason:
    """Why one group of hide entries exists, for the operator only.

    The document may state a hide as ``{patterns: [...], reason: ...}``;
    the patterns compile into the flat hide spec like any other entry,
    and this side table keeps the reason beside them for the host's
    entry points (audit, read-back). It is never rendered to the agent: a hide
    answers ENOENT, and a reason on a nonexistent path would confirm
    the path exists.

    Args:
        patterns (tuple[str, ...]): the group's entries, as compiled
            (a mount section's entries anchored to its root).
        reason (str): why the operator hid them.
    """

    patterns: tuple[str, ...]
    reason: str


@dataclass(frozen=True, slots=True)
class Ruling:
    """The profile's answer about one line, and what produced it.

    Args:
        outcome (Outcome): which verb spoke.
        rule (CommandRule | None): the leaf that spoke; None on ALLOW.
        matched_path (str | None): the operand a path-scoped rule
            matched, as typed, which the GNU line names
            (``rm: cannot remove 'letters.txt': Permission denied``);
            None when the rule reaches the whole line.
        source (str): where in the document the leaf was written, for a
            host reading a decision: ``top`` or ``mounts./repo``. Empty
            on ALLOW.
        asks (tuple[CommandRule, ...]): every ask leaf that spoke for
            the line, over every tree and every path it names, ``rule``
            among them. Only ASK fills it, and the line runs only once
            each has been answered: one nod covers its own leaf and no
            other, so an ask on a destination cannot carry a source past
            the ask written for it. One entry is the ordinary case.
        matched (Matched | None): the subcommand path and options that
            fired; None on ALLOW.
        reason (str): why the line is refused or asked, as the refusal
            carries it: the leaf's reason, else for a deny the words
            that fired (``rm --recursive is not allowed``). Empty on
            ALLOW.
    """

    outcome: Outcome
    rule: CommandRule | None = None
    matched_path: str | None = None
    source: str = ""
    asks: tuple[CommandRule, ...] = ()
    matched: Matched | None = None
    reason: str = ""


@dataclass(frozen=True, slots=True)
class Ask:
    """Go on only with a host approval.

    Every method may answer one. ``PermissionsPolicy`` returns one for an
    ask leaf of a command tree, a custom policy for a coded condition, and
    both route to the workspace's decisions (``Decisions``). A Deny
    from any policy outranks it: the chain keeps looking past an Ask
    for a Deny, so an approval can never re-open a refusal. A later
    Ask's rules are appended to the first one's ``rules``, so every Ask
    a method's chain answers is put to the host. A pre method holds what it
    guards until the host says yes; a post method holds back what came
    back, and the approved rerun repeats the action.

    Args:
        reason (str): why the line needs sign-off, shown to the agent
            in the requires-approval voice and to the host in the
            request.
        rule (CommandRule | None): the document rule that asked; None
            for a coded condition, for which the decisions key a session
            answer on the program that asked.
        rules (tuple[CommandRule, ...]): every rule the line has to be
            granted, ``rule`` among them and usually alone: a line whose
            operands were each asked about by a different rule carries
            them all, as does the first Ask of a chain that answered
            more than one. The entry point asks about them one at a time
            and runs the line only once each is answered, so a nod given
            for one operand cannot carry another. Empty for a coded Ask,
            whose one rule the entry point synthesizes.
        policy (str): the policy that asked, as ``explain`` names it.
    """

    kind: ClassVar[str] = "ask"

    reason: str
    rule: CommandRule | None = None
    rules: tuple[CommandRule, ...] = ()
    policy: str = ""


# The closed vocabulary of policy answers, ranked by kind: Deny (first
# opinion wins), then Ask (defers to the host; a Deny anywhere in the
# chain still wins), then Route and Limit (every Route has to agree;
# every Limit merges to the tightest, Limit.aggr). A method returns an
# Action to state an opinion or None to stay silent; each method accepts
# a fixed set of kinds (VALIDITY), enforced loud.
Action = Deny | Limit | Ask | Route


class Answer(BaseModel):
    """A policy answer as JSON carries it: its kind and its own fields.

    What a policy program prints, and what the server's entry points
    send (``answer_to_dict``, which adds the policy that spoke). A deny
    or an ask may leave the reason out for the default one; a route
    names its machine, and may say why.

    Args:
        kind (Literal["deny", "ask", "route"]): which answer.
        reason (str | None): why.
        machine (str | None): the machine a route places the line on.
    """

    model_config = ConfigDict(extra="forbid", frozen=True)

    kind: Literal["deny", "ask", "route"]
    reason: str | None = None
    machine: str | None = None

    @model_validator(mode="after")
    def _v_fields(self) -> "Answer":
        if self.kind == Route.kind:
            if not self.machine:
                raise ValueError("a route names its machine")
        elif self.machine is not None:
            raise ValueError(f"a {self.kind} carries no machine")
        return self


class Scope(StrEnum):
    """How far an answer reaches.

    ONCE answers the one line that asked and is consumed by it, so the
    next identical line asks again. SESSION answers every line the same
    rule covers for the rest of the session. Nothing reaches further:
    an answer is never inherited by another session, and never
    re-opens a deny rule, which is consulted first.
    """

    ONCE = "once"
    SESSION = "session"


@dataclass(frozen=True, slots=True)
class Decision:
    """One asked line, and the answer to it once a host gives one.

    An entry of the decisions, and the only shape the permissions layer keeps
    about an ask. It is written when a rule asks and rewritten when a
    host answers, so listing what is waiting and reading what was
    settled are the same query over the same records rather than two
    stores that can disagree.

    A retry is matched by comparing ``command``, ``argv`` and ``cwd``
    against what was recorded, not by re-deriving an id, so two lines
    that differ only where the recorded fields differ can never collide.

    Args:
        id (str): names this record, for a host to answer it by.
        session_id (str): the session running the line.
        command (str): the command name.
        argv (tuple[str, ...]): the words after the name, as expanded.
        cwd (str): the session working directory.
        paths (tuple[str, ...]): the virtual paths the line names.
        reason (str): the ask's reason, as the rule worded it.
        rule (CommandRule): the rule that asked, synthesized for a
            coded Ask.
        outcome (Outcome | None): the host's answer, ALLOW or DENY;
            None while nobody has answered. ASK is not an answer, it is
            the question.
        scope (Scope): how far the answer reaches.
        note (str): what the host said when answering, if anything.
    """

    id: str
    session_id: str
    command: str
    argv: tuple[str, ...]
    cwd: str
    paths: tuple[str, ...]
    reason: str
    rule: CommandRule
    outcome: Outcome | None = None
    scope: Scope = Scope.ONCE
    note: str = ""


@dataclass(frozen=True, slots=True)
class Occurrence:
    """Where one command stands: the text it was parsed from, its span
    in that text, and the occurrence of the node that text was evaluated
    from, so the commands of a nested line stand under the word that
    ran them.

    The pass computes one from the line's parse and the gate from the
    node it runs, by one rule (``workspace/node/occurrence``), and the
    decisions only compare them: a grant a pass claims is bound to the
    occurrence it judged, and offered to a reader at that occurrence
    alone. So a word that expands at run time into the same command as
    a literal spelling elsewhere on the line (``$S && cat secret``)
    cannot run on the literal's nod, and one body evaluated under two
    words (``eval 'cat s'; eval 'cat s'``) is two occurrences.

    Args:
        parent (Occurrence | None): the node whose text this command
            was parsed from, None for a typed line.
        source (str): the text the command was parsed from.
        start (int): the command's first byte in that text.
        end (int): the byte after its last.
    """

    parent: "Occurrence | None"
    source: str
    start: int
    end: int


@dataclass(frozen=True, slots=True)
class Claim:
    """One grant a reader of a line matched, and the occurrence it
    matched it for.

    Args:
        occurrence (Occurrence): the command the grant answers.
        decision (Decision): the settled ONCE record.
    """

    occurrence: Occurrence
    decision: Decision


class DecisionOwner:
    """The decisions owning a hand-off, compared only by identity."""

    __slots__ = ()


@dataclass(eq=False, slots=True)
class HandOff:
    """The ONCE grants a line's readers matched to its commands, for the
    line's end to spend.

    One per line, made by the executor and filled by ``Decisions.resolve``
    as a pass or a gate admits a command: every grant it matches, whether
    the host gave it inline just now or out of band before the line, is
    claimed here instead of spent, bound to the occurrence it was
    judged for. A claimed grant is on offer to that occurrence alone,
    so two spellings of one command on a line each need a nod of their
    own, and invisible to every other line of the session while this
    one lives, so two lines judged at once cannot both run on one nod.
    Nothing spends a claim while the line runs: a gate the run reaches
    again at the same place (a loop body) runs on the same nod, and
    every claim, reached or not, is spent when the line ends
    (``Decisions.revoke``). A background job the line launches holds a
    copy of the claims made for the commands inside it on a hand-off
    of its own (``Decisions.split``), since its gates run after the
    line has returned and it ends on its own clock; a grant is spent
    when the last hand-off holding it ends. Compared by identity,
    because the hand-off is the line.

    A line the executor evaluates from inside another (``$( )``,
    ``eval``, ``source``, ``xargs``, the line an alias invocation
    rewrites to) is a line of its own with a hand-off of its own,
    linked to the outer line's through ``parent`` and standing under
    the node that ran it through ``origin``: the outer pass reads into
    the words it runs, so the grants it claimed for them are the inner
    line's to run on, at the occurrences the outer pass computed for
    them, and what the inner line's own gates claim is handed to the
    outer line when it ends (``Decisions.hand_up``), for the next
    evaluation from the same node to run on and the typed line's end
    to spend.

    Args:
        claimed (list[Claim]): the grants matched so far, in the order
            the commands were judged.
        parent (HandOff | None): the hand-off of the line this one was
            evaluated from, None for a typed line.
        origin (Occurrence | None): the node this line's text was
            evaluated from, None for a typed line.
    """

    claimed: list[Claim] = field(default_factory=list)
    parent: "HandOff | None" = None
    origin: Occurrence | None = None


@dataclass(frozen=True, slots=True)
class Claimant:
    """Who reads the decisions: one command of one line.

    A judging pass and the gate that runs the line name themselves the
    same way, so a grant the pass claimed for a command is found by the
    gate for that command and by no other reader.

    Args:
        line (HandOff): the line's hand-off.
        occurrence (Occurrence): the command's place on it.
    """

    line: HandOff
    occurrence: Occurrence


@dataclass(frozen=True, slots=True)
class Pending:
    """The entry point's answer while the host has not decided: the line is
    refused for now, and the id names what to grant.

    Args:
        id (str): the approval id the agent should quote.
        reason (str): the ask's reason.
    """

    id: str
    reason: str


@dataclass(frozen=True, slots=True)
class Abandoned:
    """The question was abandoned: the run that raised it was killed
    while the host was still deciding, so the decisions stopped waiting.

    The record is left waiting, and whatever the host eventually answers
    is dropped rather than recorded — an answer banked against a run
    that no longer exists would be taken by the next identical line with
    nobody asked. The entry point turns this into the same abort every other
    killed wait raises; the decisions state the fact in their own vocabulary
    because execution is not theirs to know about.
    """


class SessionDecisionsQuery(Protocol):
    """The session questions the decisions ask.

    The SessionManager satisfies it structurally, so the decisions read
    and write a session's records by id without this package importing
    the workspace, and always on the registered session rather than the
    fork a line may be running in.
    """

    def decision_sessions(self) -> tuple[str, ...]:
        """Every session id holding records, oldest first."""
        ...

    def decisions_of(self, session_id: str) -> tuple[Decision, ...]:
        """The records a session holds, oldest first.

        Args:
            session_id (str): the session.
        """
        ...

    def set_decisions(
        self, session_id: str, records: tuple[Decision, ...]
    ) -> None:
        """Replace a session's records.

        Args:
            session_id (str): the session.
            records (tuple[Decision, ...]): the new list.
        """
        ...

    async def flush(self) -> None:
        """Persist what changed."""
        ...


@dataclass(frozen=True, slots=True)
class RuleLeaf:
    """One decision a command tree states at one place.

    A leaf with paths speaks only for a path it covers; for any other
    path it says nothing, and the decision from higher up applies.

    Args:
        decision (Outcome): allow, ask or deny.
        reason (str): why, carried on a refusal or an ask; empty for the
            default reason.
        paths (tuple[str, ...]): the paths it covers, in the document's
            path grammar; empty covers every path.
    """

    decision: Outcome
    reason: str = ""
    paths: tuple[str, ...] = ()


@dataclass(frozen=True, slots=True)
class ValueRule:
    """What one value of an option decides.

    Args:
        decision (tuple[RuleLeaf, ...]): what the value decides, in
            place of its option's own decision.
        options (Mapping[str, OptionRule]): options that must also be on
            the line, by canonical name.
    """

    decision: tuple[RuleLeaf, ...] = ()
    options: Mapping[str, "OptionRule"] = field(default_factory=dict)

    def __post_init__(self) -> None:
        object.__setattr__(self, "options", _sealed(self.options))

    def __hash__(self) -> int:
        return hash((self.decision, frozenset(self.options.items())))


@dataclass(frozen=True, slots=True)
class OptionRule:
    """What an option decides at its node and below it.

    Args:
        decision (tuple[RuleLeaf, ...]): what the option decides on its
            own.
        values (Mapping[str, ValueRule]): its values, each key a shell
            glob over the value the line gives.
        options (Mapping[str, OptionRule]): options that must also be on
            the line, by canonical name.
    """

    decision: tuple[RuleLeaf, ...] = ()
    values: Mapping[str, ValueRule] = field(default_factory=dict)
    options: Mapping[str, "OptionRule"] = field(default_factory=dict)

    def __post_init__(self) -> None:
        object.__setattr__(self, "values", _sealed(self.values))
        object.__setattr__(self, "options", _sealed(self.options))

    def __hash__(self) -> int:
        return hash(
            (
                self.decision,
                frozenset(self.values.items()),
                frozenset(self.options.items()),
            )
        )


@dataclass(frozen=True, slots=True)
class CommandNode:
    """One node of a profile's command tree: the root, a command, a
    subcommand, or an operand under one.

    The root's ``subcommands`` are the commands, and its ``decision`` is
    the root ``"*"``, every command the tree does not name. ``operands``
    sit only on a node without subcommands.

    Args:
        decision (tuple[RuleLeaf, ...]): the node's own decision, the
            ``"*"`` of its mapping; empty when it states none.
        subcommands (Mapping[str, CommandNode]): its subcommands, by
            canonical name.
        options (Mapping[str, OptionRule]): its options, by canonical
            name, applying here and below.
        other_options (tuple[RuleLeaf, ...]): the ``"-*"`` entry, for an
            option on the line that no entry on the walk names.
        operands (Mapping[str, CommandNode]): the next operand, each key
            a shell glob over the word the line gives.
    """

    decision: tuple[RuleLeaf, ...] = ()
    subcommands: Mapping[str, "CommandNode"] = field(default_factory=dict)
    options: Mapping[str, OptionRule] = field(default_factory=dict)
    other_options: tuple[RuleLeaf, ...] = ()
    operands: Mapping[str, "CommandNode"] = field(default_factory=dict)

    def __post_init__(self) -> None:
        object.__setattr__(self, "subcommands", _sealed(self.subcommands))
        object.__setattr__(self, "options", _sealed(self.options))
        object.__setattr__(self, "operands", _sealed(self.operands))

    def __hash__(self) -> int:
        return hash(
            (
                self.decision,
                frozenset(self.subcommands.items()),
                frozenset(self.options.items()),
                self.other_options,
                frozenset(self.operands.items()),
            )
        )


@dataclass(frozen=True, slots=True)
class ScopedTree:
    """One command tree of a session and where it applies.

    Args:
        tree (CommandNode): the tree, every name canonical.
        mount (str): the mount prefix whose tree it is, which applies to
            a line working inside the mount; empty for a tree that
            applies everywhere (a profile's top-level tree, inline
            permissions).
        inline (bool): whether inline permissions stated it rather than
            the profile; such a tree only tightens, so it never names a
            command into a session.
    """

    tree: CommandNode
    mount: str = ""
    inline: bool = False


@dataclass(frozen=True, slots=True)
class AdmissionRules:
    """A session's command trees, compiled: the profile's top-level
    tree, each of its mounts' trees, and the inline permissions' trees.

    Each tree is judged on its own and the strictest result wins, so a
    mount's tree or inline permissions only tighten.

    Its hash keys the compiled matcher a line asks, so it is taken
    once: a tree's hash walks every node.

    Args:
        trees (tuple[ScopedTree, ...]): the trees, in document order.
        unread (frozenset[str]): the commands a tree names options or
            subcommands of while no grammar reads them yet, held as
            written for a CLI still to come; a line running one is
            refused as the session's creation would have been.
    """

    trees: tuple[ScopedTree, ...] = ()
    unread: frozenset[str] = frozenset()
    _hash: int | None = field(
        default=None, init=False, repr=False, compare=False
    )

    def __hash__(self) -> int:
        held = self._hash
        if held is None:
            held = hash(self.trees)
            object.__setattr__(self, "_hash", held)
        return held


@dataclass(frozen=True, slots=True)
class ProfileScript:
    """One program of a profile's policy, as a session carries it: the
    program, the runtime it runs on, and the profile it speaks for.

    Compiled off ``SessionProfile.policy`` beside the admission rules,
    one per entry of a method's list, and run by ``ScriptPolicy`` at
    that method with the context as JSON (``script_context``) in
    ``MIRAGE_POLICY_CTX`` and on stdin; ``script_action`` reads the
    answer its function returns.

    Args:
        profile (str): the profile's name, which every refusal about
            its program prints; empty for a profile document passed to
            ``create_session`` without a name.
        script (ScriptSource): the program, as the config loader loaded
            it.
        runtime (str): the runtime the profile named for it.
        config (Mapping[str, Any]): that runtime's settings; empty for
            none.
        env (Mapping[str, str | SecretRef]): the variables the program
            runs with beside ``MIRAGE_POLICY_CTX``, a pointer still the
            pointer; empty for none.
    """

    profile: str
    script: ScriptSource
    runtime: str
    config: Mapping[str, Any] = field(default_factory=dict)
    env: Mapping[str, str | SecretRef] = field(default_factory=dict)


class SessionCommandsQuery(Protocol):
    """The one session question the permissions policy asks.

    The SessionManager satisfies it structurally, so the policy reads
    the layers by session id without this package importing the
    workspace.
    """

    def commands_of(self, session_id: str) -> "AdmissionRules | None":
        """The compiled admission rules of one session; the default
        profile's for an id the manager does not know, the empty id of an
        unbound entry point included.

        Args:
            session_id (str): the session, empty when none is bound.
        """
        ...


# A method a profile's policy names programs for: the pre_ four and the
# post_ four.
# How a connection ended, as post_network reads it.
NetworkEnd = Literal["closed", "refused", "limit", "error"]

ScriptMethod = Literal[
    "pre_execute",
    "pre_command",
    "pre_vfs",
    "pre_network",
    "post_execute",
    "post_command",
    "post_vfs",
    "post_network",
]

# A session's policy programs, by method.
ProfileScripts = Mapping[str, tuple[ProfileScript, ...]]


class SessionScriptsQuery(Protocol):
    """The one session question the script policy asks.

    The SessionManager satisfies it structurally, the same way it
    satisfies ``SessionCommandsQuery``, so the policy reads a session's
    programs by the id the entry point put in the context.
    """

    def scripts_of(self, session_id: str) -> ProfileScripts:
        """The programs of the profile one session runs under, by
        method; the default profile's for an id the manager does not
        know, empty for a profile that states none.

        Args:
            session_id (str): the session, empty when none is bound.
        """
        ...


@dataclass(frozen=True, slots=True)
class FlagFact:
    """One option a command line or a rule pattern carries.

    Args:
        name (str): the option's canonical spelling, its first long name
            (``--recursive`` for ``-r``, ``-R`` and ``--recursive``).
        values (tuple[str, ...]): the values it was given, in order;
            empty for a switch, and in a pattern for an option written
            without its value, which matches any.
    """

    name: str
    values: tuple[str, ...] = ()


@dataclass(frozen=True, slots=True)
class CommandRead:
    """A command line or a rule pattern as its command's grammar reads
    it, which is what a rule pattern is compared on.

    Args:
        path (tuple[str, ...]): the command name and its canonical
            subcommand path (``gh pr list`` for ``gh pr ls``).
        flags (tuple[FlagFact, ...]): the options it carries, at every
            level of the path, in the order they were read.
        operands (tuple[str, ...]): the leaf's operand words as written.
    """

    path: tuple[str, ...]
    flags: tuple[FlagFact, ...] = ()
    operands: tuple[str, ...] = ()


@dataclass(frozen=True, slots=True, eq=False)
class Grammar:
    """The grammar a line was read with, which reads a rule pattern on
    the same command the same way. Compared by identity: the spec is
    chosen per line, so two lines of one name may hold two grammars.

    Args:
        spec (CommandSpec): the command's spec: the root of a command
            tree, else the command's own.
        tree (bool): whether ``spec`` is a command tree that is walked
            subcommand by subcommand.
        passthrough (bool): whether a script owns the leaf's words, so
            none of them is an option mirage reads.
        others (tuple[Grammar, ...]): the other command trees mounts
            serve under this name, any of which may read a line; a rule
            must read the same under each.
    """

    spec: CommandSpec
    tree: bool = False
    passthrough: bool = False
    others: tuple["Grammar", ...] = ()


@dataclass(frozen=True, slots=True)
class CommandWord:
    """One word of a command line, as the grammar read it.

    Args:
        text (str): the word as the command receives it, expanded.
        kind (WordKind): what the word is: the command name, a CLI
            verb, an option, an option's value, an operand or a
            redirect target.
        option (str | None): for a value, the option word that takes
            it, as typed.
        path (PathSpec | None): the path the word names, None for a
            word that names none.
    """

    text: str
    kind: WordKind
    option: str | None = None
    path: PathSpec | None = None

    def to_dict(self) -> dict[str, str | None]:
        """The word as plain data: its text, its kind, the option a
        value belongs to and the virtual path it names, each null where
        it has none."""
        return {
            "text": self.text,
            "kind": self.kind.value,
            "option": self.option,
            "path": self.path.virtual if self.path is not None else None,
        }


@dataclass(frozen=True, slots=True)
class CallerSession:
    """The session a call is made as, as a method reads it.

    Args:
        session_id (str): the session's id.
        cwd (str): its working directory when the method was asked.
    """

    session_id: str
    cwd: str


@dataclass(frozen=True, slots=True)
class PolicyCaller:
    """Who makes the call a method judges, as the method reads it: a
    copy of the facts, so nothing a method does to it reaches the
    session or the call.

    Args:
        session (CallerSession | None): the session the call is made as,
            None for the unbound host view.
        account (str | None): the account a server's request signed in
            as, None outside a server or where it keeps no accounts.
    """

    session: CallerSession | None = None
    account: str | None = None


class CallerSessionQuery(Protocol):
    """The session identity a policy may read, without owning its state."""

    @property
    def session_id(self) -> str: ...

    @property
    def cwd(self) -> str: ...


def policy_caller(
    session: CallerSessionQuery | None, account: str | None = None
) -> PolicyCaller:
    """``session`` as a method's ``ctx.caller`` reads it.

    Args:
        session (CallerSessionQuery | None): the session the call is made as.
        account (str | None): the account the workspace's server holds it
            for, None outside a server or where it keeps no accounts.
    """
    if session is None:
        return PolicyCaller(account=account)
    return PolicyCaller(
        CallerSession(session.session_id, session.cwd), account
    )


@dataclass(frozen=True, slots=True)
class CommandContext:
    """Facts about one classified command, as pre_command methods see it.

    Args:
        line (str): the line the command was parsed from: the line the
            agent typed, or for a command a line runs in turn (``eval``,
            ``$( )``, a function body) that line's text.
        command (str): the command name.
        paths (tuple[PathSpec, ...]): every path the line reaches: its
            words' paths in the order they stand, then values typed
            onto their option and values a default supplied, the link
            targets the command reaches, a bare command's working
            directory and the redirect targets. What a path-pattern
            guard matches on.
        words (tuple[CommandWord, ...]): the command line word by word,
            the name first and redirect targets last, each with its
            kind. A rule that reads a slot (mv's source, ln's target,
            tar's files) reads the operands here: ``tar -xf a.tar -C
            /mnt`` names ``/mnt`` as ``-C``'s value, not as a file.
        argv (tuple[str, ...]): raw argv after the command name; the
            method fires before flag parsing, so shorthand flags are raw
            tokens.
        cwd (str): session working directory.
        session_id (str): the session running the line, set by the
            entry point; empty outside a workspace.
        tokens (tuple[str, ...]): the line as an admission pattern
            reads it, command name first: for an installed CLI the
            verb path replaces the words before it (options before the
            verb dropped, an alias canonicalized), then the leaf's own
            words; for anything else the name and the raw argv.
        program (tuple[str, ...]): the head of ``tokens`` that names
            what runs: the name plus a CLI's verb path.
        tool (bool): whether the word is a tool a tree's root decision
            governs, which every named command is, shell builtins
            included. The entry point clears it for the agent's own
            function where the function is what runs, and for an
            executed path: neither is a name a tree could hold, and
            every line either runs passes the gate itself, so a tree's
            root never decides them.
        walks (bool): whether the command descends its directory
            operands (``find``, ``du``, ``tree``, ``rg``, ``grep -r``,
            ``ls -R``), so a mount whose root sits under one of its
            paths is a mount the line works inside: the executor's
            fan-out reruns the traversal in each descendant mount, and
            no admission fires again there.
        write (bool): whether the handler this command resolves to
            declares that it may change state (``CLIHandler.write``,
            ``Command.write``): an installed CLI's or a mount tree's
            leaf as the walk names it, a mount command as the mount
            that would run it resolves it, and a builtin only when its
            options let it write (``sort -o`` writes, ``sort`` does
            not). False for a shell builtin, a function, an external
            program and an unknown name.
        subtree (bool): whether an operand is a whole subtree the
            command moves or removes (``rm``, ``rmdir``, ``mv``), so a
            path rule judges an ancestor of its scope as the scope.
        move_target (str | None): the directory a ``cp`` or ``mv``
            line names by option (``-t``, ``--target-directory``), as
            its grammar reads the line and resolved in ``cwd``; None
            when it names none.
        read (CommandRead | None): the line as its grammar reads it, the
            facts a tree walks; None for a command no spec describes or a
            line its spec refuses, which a tree walks by its name.
        session (SessionView | None): the session, read only: a write
            through it is refused. Filled when a method is asked.
        vfs (FileView | None): the session's files, read only: a write is
            refused and no method runs again for a read. Filled when a
            method is asked.
        caller (PolicyCaller | None): who makes the call, read only: its
            ``session`` is the session above (``session_id``, ``cwd``).
            Filled when a method is asked.
    """

    command: str
    paths: tuple[PathSpec, ...]
    argv: tuple[str, ...]
    cwd: str
    line: str = ""
    words: tuple[CommandWord, ...] = ()
    session_id: str = ""
    tokens: tuple[str, ...] = ()
    program: tuple[str, ...] = ()
    tool: bool = True
    walks: bool = False
    write: bool = False
    subtree: bool = False
    move_target: str | None = None
    read: CommandRead | None = None
    session: SessionView | None = None
    vfs: FileView | None = None
    caller: PolicyCaller | None = None


@dataclass(frozen=True, slots=True)
class CommandResultContext(CommandContext):
    """One command or CLI that ran, as post_command methods see it: what
    pre_command saw, plus what came back.

    Args:
        exit_code (int): the command's exit code, settled once its
            output drained.
        stderr (str): what it wrote to stderr.
        records (tuple[dict[str, Any], ...]): its op records, as
            ``OpRecord.to_dict`` writes them.
    """

    exit_code: int = 0
    stderr: str = ""
    records: tuple[dict[str, Any], ...] = ()


@dataclass(frozen=True, slots=True)
class RouteContext:
    """One line, as pre_execute methods see it: the line and every
    command in it, each as ``pre_command`` will see it.

    For ``cat /data/logs.txt | python3 process.py`` typed in ``/data``::

        ctx.line == "cat /data/logs.txt | python3 process.py"
        [c.command for c in ctx.commands] == ["cat", "python3"]
        [w.text for w in ctx.commands[1].words] == ["python3", "process.py"]
        [p.virtual for p in ctx.commands[1].paths] == ["/data/process.py"]
        ctx.session.cwd() == "/data"

    A script gets the same as plain data (``script_context``).

    Args:
        line (str): the line as typed.
        commands (tuple[CommandContext, ...]): every command of the
            line in source order, nested ones included, each read as
            the gate that runs it will read it: its words expanded where
            the text alone says what they are, its paths resolved. A
            command whose name only the run expands is left out.
        session_id (str): the session hosting the line.
        session (SessionView | None): the session, read only: a write
            through it is refused.
        vfs (FileView | None): the session's files, read only.
        caller (PolicyCaller | None): who makes the call, read only: its
            ``session`` is the session above.
    """

    line: str
    commands: tuple[CommandContext, ...]
    session_id: str
    session: SessionView | None = None
    vfs: FileView | None = None
    caller: PolicyCaller | None = None


@dataclass(frozen=True, slots=True)
class VfsContext:
    """Facts about one VFS op, as pre_vfs methods see it.

    Fires at the dispatcher (the ``ws.vfs`` facade, which also serves
    FUSE), before any backend or cache I/O, so it holds however the
    mount is reached, including a command or runtime's own file calls.

    Args:
        call (VfsCall): the function called, as ``vfs_call`` declares
            it: its name, effect, target, whether it creates and whether
            it reaches the subtree. A rename's or a copy's destination is
            judged under the same call with ``creates`` set.
        path (PathSpec): the resolved virtual path.
        write (bool): whether the call mutates this path; a copy only
            reads its source.
        prefix (str): the owning mount's prefix.
        session_id (str): the session the dispatcher serves, set by the entry
            point from the session it already resolves for hides and modes;
            empty for the unbound host view.
        mode (MountMode | None): the owning mount's authorization ceiling,
            None at an entry point that judges the mode itself.
        session (SessionView | None): the session, read only.
        vfs (FileView | None): the session's files, read only.
        caller (PolicyCaller | None): who makes the call, read only: its
            ``session`` is the session above.
        machine (str | None): the machine whose files the call acts on,
            by its name under ``machines:``, as far as the mount tells
            before the call runs: the one machine the mount shows, else
            the machine the running command is about. None for a mount
            that is no machine's files, and where only the call itself
            finds which machine holds the name.
    """

    call: VfsCall
    path: PathSpec
    write: bool
    prefix: str
    session_id: str = ""
    mode: MountMode | None = None
    session: SessionView | None = None
    vfs: FileView | None = None
    caller: PolicyCaller | None = None
    machine: str | None = None


@dataclass(frozen=True, slots=True)
class VfsResultContext(VfsContext):
    """One completed VFS op, as post_vfs methods see it: what pre_vfs saw,
    plus what came back.

    Args:
        result (Any): the op's raw result (bytes, FileStat, listing,
            ...); a Deny or an Ask here drops it.
    """

    result: Any = None


@dataclass(frozen=True, slots=True)
class NetworkContext:
    """Facts about one connection the workspace is about to open, as
    pre_network methods see it.

    Fires once per connection, before any byte reaches the server,
    whoever opens it: a builtin command, a builtin or installed CLI, a
    mount's VFS, a runtime or an SDK in the process. The workspace's
    ``network`` lists have already let it through. A client that keeps
    a connection open and sends on it again is judged once, as it
    opens.

    Args:
        host (str): the name the program asked to connect to; empty
            when it connected to a bare address.
        address (str): the address the connection reaches.
        port (int): the port it connects to.
        command (str): the command running when it opened; empty
            outside a command.
        program (tuple[str, ...]): the command name plus a CLI's verb
            path, as ``CommandContext.program`` reads it; empty outside
            a command.
        words (tuple[CommandWord, ...]): the command line word by word
            as its spec read it, as ``CommandContext.words`` holds it;
            empty outside a command.
        line (str): the line the command runs in; empty outside one.
        session_id (str): the session it opens for; empty outside one.
        session (SessionView | None): the session, read only.
        vfs (FileView | None): the session's files, read only.
        caller (PolicyCaller | None): who opens it, read only.
    """

    host: str
    address: str
    port: int
    command: str = ""
    program: tuple[str, ...] = ()
    words: tuple[CommandWord, ...] = ()
    line: str = ""
    session_id: str = ""
    session: SessionView | None = None
    vfs: FileView | None = None
    caller: PolicyCaller | None = None


@dataclass(frozen=True, slots=True)
class NetworkResultContext(NetworkContext):
    """One finished connection, as post_network methods see it: what
    pre_network saw, plus how it went. Asked of each policy whose
    pre_network let the connection through, once, however it ended.

    Args:
        bytes_sent (int): bytes the program sent to the server.
        bytes_received (int): bytes it got back.
        seconds (float): how long the connection was open.
        ended (NetworkEnd): ``closed``; ``refused``, by a later policy;
            ``limit``, cut by a Limit; or ``error``, unreachable or
            broken.
    """

    bytes_sent: int = 0
    bytes_received: int = 0
    seconds: float = 0.0
    ended: NetworkEnd = "closed"


LineSelector = Callable[
    [bytes], Sequence[int] | None | Awaitable[Sequence[int] | None]
]


@dataclass(frozen=True, slots=True)
class ExecuteResultContext(RouteContext):
    """One finished line, as post_execute methods see it: what
    pre_execute saw, plus what came back.

    Fires at the workspace boundary before what the line wrote reaches
    the caller, so a Limit returned here bounds what the caller sees of
    each stream, and a Deny or an Ask drops both.

    Args:
        producer (Producer): provenance of the surviving stream (the
            rightmost command, per shell semantics); a Producer with an
            empty command when no dispatch site stamped one.
        exit_code (int): the line's exit code so far.
        output (bytes): what the line wrote to stdout.
        stderr (bytes): what it wrote to stderr, what the shell says of
            it included, any of which can hold what a command read
            (``cat f >&2``, ``"$(<f)"``: command not found).
        results (dict[str, Any]): what each command returned, as the
            line's execution tree (``ExecutionNode.to_dict``): a leaf
            per command with its exit code, stderr and op records,
            under the operators that joined them.
        select_lines (Callable | None): register a host callback for the
            bounded terminal output of this command. Unavailable for
            other output destinations. Only LF separates lines.
    """

    producer: Producer = Producer(command="")
    exit_code: int = 0
    output: bytes = b""
    stderr: bytes = b""
    results: dict[str, Any] = field(default_factory=dict)
    select_lines: Callable[[LineSelector], None] | None = field(
        default=None, compare=False, repr=False
    )


@dataclass(frozen=True, slots=True)
class WorkspaceContext:
    """One workspace a server is about to build, as pre_workspace methods
    see it: before any of it is built or any secret it names is read.

    Args:
        config (dict[str, JsonValue]): the validated workspace config,
            live tool registration, clone override, or the config a load
            rebuilds from its snapshot and override. Each setting goes by
            its documented name, whichever the caller used. Named
            connections expose their backend and public destinations.
            Secret pointers remain unresolved.
        caller (PolicyCaller | None): who asks, read only: its
            ``account`` is the account the request signed in as.
    """

    config: dict[str, JsonValue]
    caller: PolicyCaller | None = None


VALIDITY: dict[str, frozenset[str]] = {
    "pre_command": frozenset({Deny.kind, Ask.kind, Route.kind}),
    "post_command": frozenset({Deny.kind, Ask.kind}),
    "pre_execute": frozenset({Deny.kind, Ask.kind, Route.kind}),
    "pre_vfs": frozenset({Deny.kind, Ask.kind}),
    "post_vfs": frozenset({Deny.kind, Ask.kind}),
    "post_execute": frozenset({Deny.kind, Ask.kind, Limit.kind}),
    "pre_workspace": frozenset({Deny.kind}),
    "pre_network": frozenset({Deny.kind, Ask.kind, Limit.kind}),
    "post_network": frozenset(),
}


class DryRun(StrEnum):
    """What a dry run's calls are while the policies decide the op it
    explains.

    DECIDING is a policy's own ops: a read runs for real, a refusal
    raises the entry point's error with no question recorded, and a write is
    refused as on a read-only mount, so an explanation changes nothing.
    """

    DECIDING = "deciding"


@dataclass(frozen=True, slots=True, kw_only=True)
class Explanation:
    """What the policies decide about one thing a session would do,
    without doing it: the verdict every explanation carries.

    Produced by the same gates the dispatcher runs, so a host reading
    one and an agent running the call cannot be told different things.
    A line (:class:`ShellExplanation`), each of its commands
    (:class:`CommandExplanation`) and a VFS call
    (:class:`VfsExplanation`) extend it with what is theirs; ``answers``
    holds what the method judging that level said.

    Args:
        outcome (Outcome): ``ALLOW``, ``DENY`` or ``ASK`` (an ask an
            approval already covers stays ``ASK`` with no refusal).
        reason (str): why, in the deciding policy's words; empty when
            nothing refuses or asks.
        source (str): where in the profile the deciding rule is written
            (``top``, ``mounts./runbook``, ``commands`` for a CLI that
            reaches a service and no tree names); empty when no rule
            decided.
        answers (tuple[Deny | Ask | Route, ...]): every policy's answer,
            in the order the chain asks them, each naming its policy;
            the profile's rules answer as ``PermissionsPolicy``. A hide
            is never among them.
        decision (PolicyDecision | None): the record a refused run carries,
            None when it would run.
    """

    outcome: Outcome = Outcome.ALLOW
    reason: str = ""
    source: str = ""
    answers: "tuple[Deny | Ask | Route, ...]" = ()
    decision: PolicyDecision | None = None


@dataclass(frozen=True, slots=True)
class ShellNode:
    """One piece of a line's structure, as the shell parses it.

    Args:
        type (str): ``list`` (``;`` ``&&`` ``||`` ``&``), ``pipeline``,
            ``subshell``, ``group`` (braces and the bodies of ``if``,
            ``for``, ``while``, ``case`` and functions), ``line`` (a line
            a command runs: ``bash -c``, ``eval``, ``xargs``) or
            ``substitution`` (``$( )``, backticks, ``<( )``).
        text (str): the node's source text.
        children (tuple[ShellNode | CommandExplanation, ...]): what it
            holds, in source order.
    """

    type: str
    text: str
    children: "tuple[ShellNode | CommandExplanation, ...]" = ()


@dataclass(frozen=True, slots=True, kw_only=True)
class CommandExplanation(Explanation):
    """One command of a line, explained: whether it may run (its
    ``pre_command`` answers) and where it would run.

    Args:
        answers (tuple[Deny | Ask | Route, ...]): every policy's answer
            to the command (``pre_command``).
        command (str): the program, as the gate read it.
        words (tuple[CommandWord, ...]): the command line word by word,
            each with its kind and the path it names. A path the session
            cannot see is listed like any path no rule matches: it is
            resolved from the cwd alone, links unfollowed, so it names
            nothing the session could not type.
        exit_code (int): what the command would exit with where it
            stands, 0 to run.
        stderr (str): what the agent would read from it, empty to run.
        machine (str): the machine that would run it, by its
            ``machines:`` name, empty when the workspace runs it itself.
        text (str): the command's source text.
        children (tuple[ShellNode, ...]): the lines it runs in turn
            (``$( )`` in its words, a ``bash -c`` string), in source
            order.
    """

    type: ClassVar[str] = "command"

    answers: "tuple[Deny | Ask | Route, ...]" = ()
    command: str
    words: tuple[CommandWord, ...] = ()
    exit_code: int = 0
    stderr: str = ""
    machine: str = ""
    text: str = ""
    children: tuple[ShellNode, ...] = ()


@dataclass(frozen=True, slots=True, kw_only=True)
class ShellExplanation(Explanation):
    """A line, explained: what the agent would read, where the line
    would run (its ``pre_execute`` answers) and every command in it.

    A rule's refusal, or a question still waiting on the host, refuses
    the whole line before any of it runs, as does a placement's refusal;
    the first in the order the gate reads them is the line's,
    byte-identical to the refusal the run reports. Otherwise the line
    runs, and a command refused where it stands (a word the allow list
    leaves out, a policy refusing one path) or a redirect no command
    owns that a tree refuses fails while the rest goes on: the outcome
    is the strictest of them, deny over ask over allow, an approval's
    covered ask included, and the exit code and stderr are what the run
    returns, with every command let through taken to succeed. Each
    command also says what it meets on its own node.

    Args:
        answers (tuple[Deny | Ask | Route, ...]): every policy's
            answer to the line as a whole (``pre_execute``), the route
            policy's first; empty when no policy answers it or a command
            refuses it first.
        line (str): the line as given.
        exit_code (int): what the line would exit with.
        stderr (str): the refusals the agent would read, empty when
            nothing is refused.
        node (ShellNode): the parsed line, of type ``line``.
    """

    answers: "tuple[Deny | Ask | Route, ...]" = ()
    line: str
    exit_code: int = 0
    stderr: str = ""
    node: ShellNode


@dataclass(frozen=True, slots=True, kw_only=True)
class VfsExplanation(Explanation):
    """A VFS call, explained: the POSIX-shaped call on ``session.vfs``
    (``read``, ``pwrite``, ``rename``, ``setxattr``, ...) and what its
    gate (``pre_vfs``) would answer.

    Args:
        answers (tuple[Deny | Ask, ...]): every policy's answer to the
            call (``pre_vfs``).
        call (str): the call's name.
        paths (tuple[str, ...]): its path arguments, as given.
        error (str): the errno name the call would raise (``EACCES``,
            ``EROFS``), empty when it would run.
    """

    answers: "tuple[Deny | Ask, ...]" = ()
    call: str
    paths: tuple[str, ...] = ()
    error: str = ""


class EntryGate(Protocol):
    """What a command's own I/O asks before touching an entry it
    reached below its operands.

    The admission gate judges the paths a line names; a walk (``grep
    -r``, ``find``, ``du``, ``cp -r``, ``tar``) then reaches entries no
    rule has seen. The dispatcher binds the admitted command's gate to
    the session context for the command's run, and the commands tier
    reads it there, so the tier that enforces the rules never imports
    the tier that states them.

    Args:
        granted (tuple[CommandRule, ...]): the ask rules this line runs
            under a grant for. Read by the dispatcher, which sees the same
            entries from below and would otherwise re-derive a verdict
            that knows nothing of the nod the gate already took.
        judged (frozenset[str]): the paths the line names, which the gate
            judged. Read by the dispatcher, which checks a named path
            against the backend under ``read: fresh`` the first time the
            command stats it, and leaves the entries a walk reaches to
            their listings.
    """

    @property
    def granted(self) -> tuple[CommandRule, ...]: ...

    @property
    def judged(self) -> frozenset[str]: ...

    def scopes(self, virtual: str) -> bool:
        """Whether anything at or under this path could be refused for
        the running command, so a native walk there gives way to the
        guarded one; asked per operand.

        Args:
            virtual (str): absolute virtual path of a walk's start point.
        """
        ...

    def check(self, virtual: str) -> None:
        """Raise when a rule in force refuses this entry for the running
        command; return when the command may touch it.

        Args:
            virtual (str): absolute virtual path of the entry.
        """
        ...

    def refusal(self, virtual: str) -> str | None:
        """The reason a rule in force refuses this entry for the running
        command, None when it may touch it: ``check``'s answer, asked
        without refusing, for a reader choosing among places that hold
        the same bytes.

        Args:
            virtual (str): absolute virtual path of the entry.
        """
        ...

    def check_moved(
        self, src: str, dst: str, names: Sequence[str] = ("",)
    ) -> list[str]:
        """Raise when a rule in force covers a name in a moved folder at
        one end of the move only, so the move would take the name out
        from under the rule or put it there; return the names with
        something below them a rule could still cover so.

        Args:
            src (str): absolute virtual path of the folder.
            dst (str): absolute virtual path it moves to.
            names (Sequence[str]): names in it; an empty one is the
                folder itself.
        """
        ...

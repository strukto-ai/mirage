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
import re
from collections.abc import AsyncIterator, Sequence
from dataclasses import dataclass
from enum import StrEnum
from typing import Any

from mirage.policy import (
    AdmissionRules,
    Ask,
    CommandContext,
    CommandRule,
    CommandWord,
    Deny,
    Occurrence,
    Pending,
    Route,
    decision_of,
    render_command_deny,
    render_deny,
)
from mirage.policy.builtin.permissions import PermissionsPolicy
from mirage.policy.decisions import is_pending
from mirage.policy.match import Outcome, has_rules, reads_args, scopes_paths
from mirage.policy.match.decide import source_of
from mirage.policy.policies import settled
from mirage.rs.session import ShellVars
from mirage.shell.bytes import decode_text
from mirage.shell.parse import parse
from mirage.types import PathSpec, PolicyDecision
from mirage.utils.hidden import is_glob
from mirage.utils.path import resolve_path
from mirage.workspace.executor.builtins.alias.alias import expanding_aliases
from mirage.workspace.executor.builtins.env.env import env_child, env_vars
from mirage.workspace.expand.classify.path import classify_bare_path
from mirage.workspace.lookup import line_facts
from mirage.workspace.mount import MountRegistry
from mirage.workspace.mount.namespace import Namespace
from mirage.workspace.node.admission import (
    classified_words,
    gate,
    redirect_paths,
)
from mirage.workspace.node.constants import (
    HOME_VAR,
    HOOK_VARS,
    UNREADABLE_LINES,
)
from mirage.workspace.node.inner_lines import (
    InnerLine,
    Word,
    inner_lines,
    is_hook,
    program_lines,
    runs_function,
    word_literal,
)
from mirage.workspace.node.occurrence import (
    Frame,
    argv_frame,
    line_frame,
    occurrence_in,
    whole_occurrence,
)
from mirage.workspace.node.walk import (
    PipelineWalk,
    Walked,
    after_cd,
    walked_line,
)
from mirage.workspace.node.written import written
from mirage.workspace.session import SessionState
from mirage.workspace.session.shell_dirs import tilde_homes
from mirage.workspace.session.state import env_snapshot

# An unquoted `~` bash expands after an assignment-shaped word's `=` or `:`.
_ASSIGNED_TILDE = re.compile(r"[A-Za-z_][A-Za-z0-9_]*=(?:[^~'\"\\]*[:=])?~")


class JudgmentMode(StrEnum):
    """How a static judgment reads the policy chain and the command."""

    PREPASS = "prepass"
    EXPLAIN = "explain"
    WHOLE_LINE = "whole_line"
    EXPLAIN_WHOLE_LINE = "explain_whole_line"


def takes_whole_line(mode: JudgmentMode) -> bool:
    """Whether this is the gate for a runtime that expands its own line."""
    return mode in (JudgmentMode.WHOLE_LINE, JudgmentMode.EXPLAIN_WHOLE_LINE)


@dataclass(frozen=True, slots=True)
class Judgment:
    """What the gate decides about one command of a line, as the pass
    reads it: the per-command record ``explain`` and the admission pass
    share, which :func:`explained_line` turns into the public tree.

    ``outcome`` is the document's answer and ``rule`` says who gave it.
    A line a closed tree names nothing for arrives as ``DENY`` with the
    root's own leaf as its rule, at 126.

    Args:
        command (str): the head word, as the gate read it.
        argv (tuple[str, ...]): the words after it.
        outcome (Outcome): what the profile's rules say.
        rule (CommandRule | None): the leaf that spoke, None when a
            coded condition did or when nothing did.
        reason (str): the rule's reason, empty when there is no rule.
        source (str): where in the document the rule was written.
        matched_path (str | None): the operand a path-scoped rule
            matched, as typed.
        paths (tuple[str, ...]): the paths the rules were shown, after
            the session's hides dropped what it cannot see.
        exit_code (int): what the line would exit with, 0 to run.
        stderr (str): what the agent would read, empty to run.
        decision (PolicyDecision | None): the record the refused result would
            carry, None when the line would run.
        answers (tuple[Deny | Ask | Route, ...]): every policy's answer
            to the command, in the order the chain asks them.
        words (tuple[CommandWord, ...]): the command line word by word,
            each with its kind and the path it names, redirect targets
            last.
    """

    command: str
    argv: tuple[str, ...] = ()
    outcome: Outcome = Outcome.ALLOW
    rule: CommandRule | None = None
    reason: str = ""
    source: str = ""
    matched_path: str | None = None
    paths: tuple[str, ...] = ()
    exit_code: int = 0
    stderr: str = ""
    decision: PolicyDecision | None = None
    answers: tuple[Deny | Ask | Route, ...] = ()
    words: tuple[CommandWord, ...] = ()


def _denied(command: str, reason: str) -> Judgment:
    """The explanation of a command the gate refuses outright.

    Args:
        command (str): the command's name as typed.
        reason (str): why the gate refuses it.
    """
    deny = Deny(reason)
    err, code = render_deny(command, deny)
    return Judgment(
        command=command,
        outcome=Outcome.DENY,
        reason=reason,
        exit_code=code,
        stderr=decode_text(err),
        decision=decision_of(deny),
    )


def unreadable(raw: str) -> str:
    """Why the gate refuses a word only the runtime can expand.

    Args:
        raw (str): the word as typed.
    """
    return f"cannot read {raw} before the runtime expands it"


async def _explained(
    ctx: CommandContext,
    registry: MountRegistry,
    asked: Deny | Ask | None,
    answers: tuple[Deny | Ask | Route, ...],
) -> Judgment:
    """One command's explanation, read off the answers the gate's chain
    gave and rendered from the same table the gate renders a refusal
    with: the profile's rules (``PermissionsPolicy``) say the outcome
    and the rule that spoke, the chain's answer what the line would do.

    An Ask reads the session's standing grants and stops there
    (``Decisions.held``): a dry run must not spend one, record a
    question or reach the host. An answer that already covers the ask
    leaves the outcome ASK, because that is what the document says,
    with exit 0, because that is what the line would do.

    Args:
        ctx (CommandContext): the classified command.
        registry (MountRegistry): registry holding the decisions.
        asked (Deny | Ask | None): what the policy chain answered.
        answers (tuple[Deny | Ask | Route, ...]): the answers it came
            from.
    """
    document = settled(
        tuple(
            a
            for a in answers
            if isinstance(a, (Deny, Ask))
            and a.policy == PermissionsPolicy.__name__
        )
    )
    rule = document.rule if document is not None else None
    base = Judgment(
        command=ctx.command,
        argv=ctx.argv,
        outcome=(
            Outcome.DENY
            if isinstance(document, Deny)
            else Outcome.ASK
            if isinstance(document, Ask)
            else Outcome.ALLOW
        ),
        rule=rule,
        reason=document.reason if document is not None else "",
        source=(
            source_of(rule)
            if rule is not None
            else "commands"
            if document is not None
            else ""
        ),
        matched_path=document.path if isinstance(document, Deny) else None,
        paths=tuple(p.virtual for p in ctx.paths),
        answers=answers,
    )
    action: Deny | Pending | None = (
        registry.decisions.held(ctx, asked)
        if isinstance(asked, Ask)
        else asked
    )
    if action is None:
        return base
    err, code = await render_command_deny(ctx.command, action, ctx)
    return dataclasses.replace(
        base,
        reason=action.reason if base.reason == "" else base.reason,
        exit_code=code,
        stderr=decode_text(err),
        decision=decision_of(action),
    )


@dataclass(frozen=True, slots=True)
class Judged:
    """One command's explanation and where the command stands.

    The occurrence is what the pass hands the decisions beside the
    explanation: a grant claimed for the command is bound to it, so
    the gate that runs the same occurrence finds it and no other
    reader does.

    Args:
        judgment (Judgment): what the command would do.
        occurrence (Occurrence): the command's place on the line.
        intrinsic (bool): a shell-provided operation with a tool policy.
        stated (bool): whether the gate will read the command in the
            words the pass read: every word literal, and no operand
            the runtime appends. The gate reads ``cat $F`` as the path
            ``$F`` expands to and ``xargs cat`` as ``cat`` plus the
            items on its stdin, so a question the pass asked about
            either spelling would be answered for words that never
            run, and the gate would ask again about the words that do.
            Such a command is judged here for a deny, which speaks on
            the name alone, and asked about at the gate.
        unread (frozenset[str]): the paths no policy was shown
            (``_unread_paths``), so a pass that asks the gate again asks
            about what this explanation judged.
        ctx (CommandContext | None): the context the chain was shown,
            None for a command refused before it, so ``explain`` can
            gather every policy's answer without the gate paying for it.
        session (SessionState | None): the session the command was
            judged in, set beside ``ctx``: for a command a line runs in
            turn (``eval``), the one its own walk reached, so a ``cd``
            before it in that line is where it stands.
        defined (bool): the word calls a function the line surely
            defines before it runs (:func:`with_calls`), so the gate,
            which sees the call, says whether a tree root's own decision
            speaks for it (``is_tool``).
        placed (bool): the walk knows where the command stands: it is
            not in a function body, which runs where it is called, and
            no ``cd`` the walk could not follow, nor one that may have
            been skipped or failed, ran before it (``Walked.lost``,
            ``Walked.elsewhere``, ``Walked.deferred``), so ``ctx.cwd``
            is the shell's.
        namespace (Namespace | None): the link table the command was
            judged against, so a redirect target is followed through its
            links as the run follows it.
    """

    judgment: Judgment
    occurrence: Occurrence
    stated: bool
    intrinsic: bool = False
    unread: frozenset[str] = frozenset()
    ctx: CommandContext | None = None
    session: SessionState | None = None
    defined: bool = False
    placed: bool = True
    namespace: Namespace | None = None


def refuses(expl: Judgment) -> bool:
    """Whether an explanation refuses the command outright, rather than
    reporting a line that would run or a question the host has not
    answered.

    Args:
        expl (Judgment): one command's explanation.
    """
    return expl.exit_code != 0 and not is_pending(expl.decision)


def _strictest(places: list[list[Judged]]) -> list[Judged]:
    """What a command is judged to do where it may stand, the strictest
    first: a place where it is refused, then one where it asks, then
    where the walk predicts it stands.

    Args:
        places (list[list[Judged]]): the command's judgments at each
            place, the predicted one first.
    """
    first = [
        next((one for one in judged if one.judgment.exit_code), None)
        for judged in places
    ]
    for refused in (True, False):
        for judged, one in zip(places, first, strict=True):
            if one is not None and refuses(one.judgment) is refused:
                return judged
    return places[0]


async def judge_line(
    ast: Any,
    session: SessionState,
    registry: MountRegistry,
    namespace: Namespace | None,
    frame: Frame,
    mode: JudgmentMode,
    *,
    stated: bool = True,
    lost: bool = False,
    open_: bool = False,
    pipeline: PipelineWalk | None = None,
    as_program: bool | None = None,
) -> AsyncIterator[Judged]:
    """Every command of a line judged, in the order the gate reads
    them, each with its place on the line, one at a time as
    ``judge_words`` yields them.

    Args:
        ast (Any): the parsed root node.
        session (SessionState): the session running the line.
        registry (MountRegistry): registry holding the policies, the
            decisions and the CLI installs.
        namespace (Namespace | None): the link table.
        frame (Frame): the scope the line is read in.
        mode (JudgmentMode): how this judgment reads the commands and policies.
        stated (bool): whether the line's text reaches here as the gate
            will read it, as ``judge_words`` takes it.
        lost (bool): whether the line begins with its cwd lost, as a
            line a command runs after such a ``cd`` does.
        open_ (bool): whether the runtime appends operands the gate
            cannot read to the line (``mapfile -C``'s callback, which
            runs with the index and the record after it), as
            ``judge_words`` takes it for each of its commands.
        as_program (bool | None): how the line of ``session`` runs, as
            ``judge_words`` takes it.
    """

    def judged(item: Walked, place: SessionState) -> AsyncIterator[Judged]:
        return judge_words(
            dataclasses.replace(
                item,
                session=place,
                stated=stated and item.stated,
                open_=open_,
                as_program=as_program if place is session else None,
            ),
            registry,
            namespace,
            mode,
        )

    whole_line = takes_whole_line(mode)
    if pipeline is None and whole_line:
        # The runtime receives the line, cwd and environment. Its shell
        # options are independent of the workspace's.
        pipeline = PipelineWalk(guest=True)
    # What the machine's shell runs on its own: a hook set on the line, or
    # one the session's environment hands it.
    hooked = written(ast, HOOK_VARS) if whole_line else None
    carried = (
        next((n for n in env_snapshot(session) if is_hook(n)), None)
        if whole_line
        else None
    )
    if (hooked is not None or carried is not None) and (
        has_rules(session.commands)
        or await registry.policies.wants_for(
            "pre_command", session.session_id, coded_only=True
        )
    ):
        node, name = hooked if hooked is not None else (ast, str(carried))
        yield Judged(
            _denied(name, UNREADABLE_LINES), occurrence_in(node, frame), False
        )
        return
    homes = tilde_homes(session)
    if whole_line and (
        written(ast, HOME_VAR) or written(_typed_line(ast, frame), HOME_VAR)
    ):
        # The machine's shell expands a later `~` with the HOME it was set.
        homes = {name: home for name, home in homes.items() if name}
    for item in walked_line(
        ast, session, frame, lost, pipeline=pipeline, homes=homes
    ):
        if not whole_line or not item.elsewhere:
            async for one in judged(item, item.session):
                yield one
            continue
        places = [
            [one async for one in judged(item, place)]
            for place in (item.session, *item.elsewhere)
        ]
        for one in _strictest(places):
            yield one


def _typed_line(ast: Any, frame: Frame) -> Any:
    """The parse of the line a frame's text was typed in: ``ast`` itself
    for a typed line, else the outermost line it was evaluated from.

    Args:
        ast (Any): the parsed root node of the frame's text.
        frame (Frame): the scope the line is read in.
    """
    at = frame.parent
    if at is None:
        return ast
    while at.parent is not None:
        at = at.parent
    return parse(at.source)


def _machine_word(word: Word) -> Word:
    """A word as a whole line's gate reads it: a leading ``~`` the gate
    left unexpanded (a user it does not know, ``~+``, or ``~`` once the
    line set HOME) names what only the machine's shell can say.

    Args:
        word (Word): the word as the walk read it.
    """
    if word.text is None:
        return word
    if word.raw[:1] == word.text[:1] == "~" or _ASSIGNED_TILDE.match(word.raw):
        return Word(word.raw, None, word.glob)
    return word


def _unread_paths(
    words: Sequence[Word],
    kinds: Sequence[str | PathSpec],
    cwd: str,
    lost: bool,
) -> frozenset[str]:
    """The paths a command's words may name that the pass cannot vouch
    for: what a word only the runtime expands names, and, once a ``cd``
    lost the cwd, the cwd and what every relative word names. Judged as
    typed in the cwd the pass last knew, a glob in a rule matched them
    and refused lines that touch only allowed files. A path some word
    names outright as a path stays read: ``rm -rf /data/old`` names
    ``/data/old`` even when that is the cwd a ``cd`` lost, while the
    pattern in ``grep -r -e /data/old`` names no path at all.

    Args:
        words (Sequence[Word]): the command's words after its name, and
            its redirect targets.
        kinds (Sequence[str | PathSpec]): the same words classified, a
            path as a PathSpec.
        cwd (str): the cwd the pass last knew.
        lost (bool): whether a ``cd`` the walk could not follow ran
            before the command.
    """
    unread = {cwd} if lost else set()
    read: set[str] = set()
    for w, kind in zip(words, kinds, strict=True):
        if w.text is None or (lost and not w.value.startswith("/")):
            unread.add(resolve_path(w.value, cwd))
        elif isinstance(kind, PathSpec):
            read.add(kind.virtual)
    return frozenset(unread - read)


def _line_decision(
    name: str,
    args: list[str],
    words: Sequence[Word],
    operands: Sequence[str | PathSpec],
    redirects: Sequence[PathSpec],
    inners: Sequence[InnerLine],
    rules: AdmissionRules | None,
    coded: bool,
    open_: bool,
    lost: bool,
    cwd: str,
) -> str | None:
    """Why a runtime that takes the line whole may not run a command the
    chain did not refuse, None when it may.

    Such a runtime expands, walks, globs and changes directory on its
    own (a remote sandbox's own disk, a host process), where no entry
    gate follows an I/O below the judged words, so a command a rule
    reads must not reach it with any of them in hand. A command a path
    or mount rule reads is refused when it walks (``find``,
    ``grep -r``, ``tar -c``) or names a glob; one a rule reads the
    arguments of when a word only the runtime can expand (a parameter,
    a substitution, an unquoted glob) stands among them, when the
    runtime appends operands (``xargs``, ``find -exec``) or when it runs
    after a ``cd`` the walk could not follow; and any command, under any
    rule, that runs lines the gate cannot read (a sourced file, a
    script, ``eval "$p"``). A user policy answering ``pre_command`` (in
    code, or a profile's program) is shown every command's expanded
    words off such a runtime, so here it refuses as a rule that reads
    every command's arguments does; it is never shown a walk's files,
    so a walk stays. With neither in force nothing is refused on this
    account.

    Args:
        name (str): the command name.
        args (list[str]): the words after it.
        words (Sequence[Word]): the command's words, name first, and
            the statement's redirect targets, as the gate read them.
        operands (Sequence[str | PathSpec]): the words after the name,
            classified.
        redirects (Sequence[PathSpec]): the redirect targets' paths.
        inners (Sequence[InnerLine]): the lines the command runs.
        rules (AdmissionRules | None): the session's admission rules.
        coded (bool): whether a policy other than Mirage's own answers
            ``pre_command`` for the session.
        open_ (bool): whether the runtime appends operands the gate
            cannot read.
        lost (bool): whether a ``cd`` the walk could not follow ran
            before the command.
        cwd (str): the working directory the line runs in.
    """
    if scopes_paths(rules, name):
        if line_facts(name, [name, *args], cwd).reads_subtree:
            return "walks a tree the gate cannot follow"
        if any(
            is_glob(p.raw_path)
            for p in (*operands, *redirects)
            if isinstance(p, PathSpec)
        ):
            return "expands a pattern only the runtime can read"
    if coded or reads_args(rules, name):
        unread = next((w.raw for w in words if w.text is None or w.glob), None)
        if unread is not None:
            return unreadable(unread)
        if open_:
            return "runs on operands the gate cannot read"
        if lost:
            return "runs after a cd the gate cannot follow"
    if (coded or has_rules(rules)) and any(
        not inner.readable for inner in inners
    ):
        return UNREADABLE_LINES
    return None


async def judge_words(
    item: "Walked",
    registry: MountRegistry,
    namespace: Namespace | None,
    mode: JudgmentMode,
) -> AsyncIterator[Judged]:
    """Judge one command and whatever lines it runs in turn, each with
    its occurrence, one at a time, so a reader that stops at a refusal
    never asks the chain about what comes after it.

    The redirect targets are read as words of the command: the shell
    opens them on its own fds, outside the window the command's own gate
    covers, so a rule about ``/protected`` sees ``echo x > /protected``
    only if they are passed here. A line the command runs (``eval``,
    ``sh -c``) is parsed on its own and read under the command's
    occurrence, exactly as the nested evaluation will stand when it
    runs; words a command runs (``command``, ``env``, ``timeout``,
    ``xargs``) are read as the one line the builtin hands the evaluator,
    spelled as it spells it. For a runtime that takes the line whole
    this is the gate itself (:func:`admit_line`), so what ``explain``
    says about such a line is what its admission does: a deny first,
    then what the runtime would do past the gate (:func:`_line_decision`),
    then an ask.

    Args:
        item (Walked): the read command and its place in the shell.
        registry (MountRegistry): registry holding the policies, the
            decisions and the CLI installs.
        namespace (Namespace | None): the link table.
        mode (JudgmentMode): how this judgment reads the command and policies.
    """
    whole_line = takes_whole_line(mode)
    words = item.words
    redirect_words = item.redirects
    if whole_line:
        words = [_machine_word(w) for w in words]
        redirect_words = tuple(_machine_word(w) for w in redirect_words)
    occurrence = item.occurrence
    session = item.session
    intrinsic = item.intrinsic
    lost = item.lost
    placed = not lost and not item.elsewhere and not item.deferred
    open_ = item.open_
    as_program = item.as_program
    head = words[0]
    rules = session.commands
    if whole_line and await registry.policies.wants_for(
        "post_command", session.session_id
    ):
        # The runtime runs the commands itself: no command's result
        # comes back for a post_command policy to judge.
        yield Judged(
            _denied(
                head.raw,
                "a post_command policy cannot judge a line a runtime "
                "runs whole",
            ),
            occurrence,
            False,
            placed=placed,
        )
        return
    if head.text is None and not whole_line:
        return
    if whole_line and (head.text is None or head.glob) and has_rules(rules):
        yield Judged(
            _denied(head.raw, unreadable(head.raw)),
            occurrence,
            False,
            placed=placed,
        )
        return
    stated = item.stated and all(
        w.text is not None for w in [*words, *redirect_words]
    )
    name = head.value
    args = [w.value for w in words[1:]]
    classified = await classified_words(
        name,
        args,
        session,
        registry,
        [word_literal(w) for w in words[1:]],
        namespace,
        as_program,
    )
    read_words = [*words[1:], *redirect_words]
    kinds = [
        *classified[1:],
        *(
            classify_bare_path(w.value, registry, session.cwd)
            for w in redirect_words
        ),
    ]
    unread = _unread_paths(
        read_words, kinds, session.cwd, lost and not whole_line
    )
    redirects = redirect_paths(redirect_words, registry, session.cwd)
    ctx, asked, answers = await gate(
        name,
        args,
        classified[1:],
        session,
        registry,
        namespace,
        stdin=item.stdin,
        redirects=redirects,
        intrinsic=intrinsic,
        unread=unread,
        every=mode in (JudgmentMode.EXPLAIN, JudgmentMode.EXPLAIN_WHOLE_LINE),
        rules_only=mode is JudgmentMode.PREPASS,
        line=occurrence.source,
        as_program=as_program,
    )
    # After a lost cd, a relative path names no file the pass can place.
    inners = (
        []
        if runs_function(name, session, registry, as_program)
        else inner_lines(name, words[1:])
        if lost and not name.startswith("/")
        else program_lines(
            words,
            session,
            registry,
            None if namespace is None else namespace.session_links(session),
            open_,
            as_program,
        )
    )
    if name == "trap" and not whole_line:
        # Mirage's shell judges a trap's action when it fires.
        inners = []
    coded = whole_line and await registry.policies.wants_for(
        "pre_command", session.session_id, coded_only=True
    )
    refused = (
        _line_decision(
            name,
            args,
            [head, *read_words],
            classified[1:],
            redirects,
            inners,
            rules,
            coded,
            open_,
            lost,
            session.cwd,
        )
        if whole_line and not isinstance(asked, Deny)
        else None
    )
    if refused is not None:
        yield Judged(
            dataclasses.replace(_denied(name, refused), words=ctx.words),
            occurrence,
            stated,
            intrinsic,
            unread,
            placed=placed,
        )
        return
    yield Judged(
        dataclasses.replace(
            await _explained(ctx, registry, asked, answers),
            words=ctx.words,
        ),
        occurrence,
        stated,
        intrinsic,
        unread,
        ctx,
        session,
        placed=placed,
        namespace=namespace,
    )
    # env's command runs in the environment env builds for it, and a
    # nested shell's line in a new shell started from this one.
    child = env_child(args, session) if name == "env" and inners else None
    inner_session = session
    if child is not None and not isinstance(child, str):
        inner_session = session.fork()
        inner_session.vars = ShellVars.of(
            env_vars(session, child[1]), session.ids.random_u32
        )
    elif name in ("sh", "bash") and inners:
        inner_session = session.new_shell()
    elif (name == "command" or "/" in name) and inners and inners[0].argv:
        inner_session = session.fork()
        inner_session.functions.pop(inners[0].argv[0].value, None)
        inner_session.aliases.pop(inners[0].argv[0].value, None)
    pipeline: PipelineWalk | None
    if name in ("sh", "bash"):
        pipeline = PipelineWalk(guest=whole_line)
    else:
        pipeline = (
            None
            if item.pipeline is None
            else dataclasses.replace(item.pipeline)
        )
    for inner in inners:
        if not inner.readable:
            continue
        if inner.line is not None:
            async for one in judge_line(
                parse(inner.line, expanding_aliases(inner_session)),
                inner_session,
                registry,
                namespace,
                line_frame(inner.line, occurrence),
                mode,
                stated=stated and not inner.open,
                lost=lost,
                open_=inner.open,
                pipeline=pipeline,
                as_program=as_program if inner_session is session else None,
            ):
                yield one if placed else dataclasses.replace(one, placed=False)
        else:
            argv = list(inner.argv)
            within = whole_occurrence(
                argv_frame([w.value for w in argv], occurrence)
            )
            place, moved = inner_session, lost
            if inner.chdir is not None:
                # `env -C` runs its command where `cd` would have gone.
                place, moved, _ = after_cd(
                    [Word("cd", "cd"), inner.chdir], inner_session, lost, ()
                )
            async for one in judge_words(
                Walked(
                    argv,
                    (),
                    place,
                    within,
                    stated=stated and not inner.open,
                    lost=moved,
                    open_=inner.open,
                    pipeline=pipeline,
                    as_program=as_program if place is session else None,
                ),
                registry,
                namespace,
                mode,
            ):
                yield one if placed else dataclasses.replace(one, placed=False)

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
from collections.abc import Generator, Iterator, Mapping, Sequence
from dataclasses import dataclass
from typing import Any

from mirage.context.session_context import current_caller
from mirage.policy import Occurrence
from mirage.shell.helpers import (
    get_function_name,
    get_parts,
    get_text,
    input_substitution_redirect,
    is_backgrounded,
    literal_word,
    split_env_prefix,
)
from mirage.shell.node_kind import (
    PipelineScope,
    ScopeKind,
    background_pipeline,
    pipeline_stage_forks,
    scope_kind,
)
from mirage.shell.options import parse_option_word
from mirage.shell.parse import parse
from mirage.shell.types import NodeType
from mirage.shell.variable import VarAttr
from mirage.utils.path import resolve_path
from mirage.workspace.executor.builtins.alias.alias import expanding_aliases
from mirage.workspace.executor.builtins.alias.operands import assignment_words
from mirage.workspace.executor.builtins.getopt import scan_options
from mirage.workspace.node.admission import (
    opened_by,
    statement_redirects,
    statement_stdin,
)
from mirage.workspace.node.constants import CWD_MOVERS, OPENERS, PLACES_LIMIT
from mirage.workspace.node.inner_lines import Word, read_word, reads_of_test
from mirage.workspace.node.occurrence import (
    Frame,
    body_frame,
    definition_frame,
    occurrence_in,
    root_frame,
    segment_frames,
)
from mirage.workspace.session import SessionState
from mirage.workspace.session.shell_dirs import tilde_homes
from mirage.workspace.session.state import env_is_readonly, seed_var, set_attr


@dataclass(slots=True)
class PipelineWalk:
    """Options may change before the static walk reaches a pipeline."""

    background: bool = False
    options_may_change: bool = False
    guest: bool = False
    functions: frozenset[str] = frozenset()


def pipeline_walk() -> PipelineWalk:
    owner = current_caller().process
    return PipelineWalk(background=owner is not None and owner.pipeline)


def stage_forks(
    last: bool,
    session: SessionState,
    pipeline: PipelineWalk,
    *,
    possible: bool = False,
) -> bool:
    return pipeline_stage_forks(
        last,
        PipelineScope(
            lastpipe=(
                possible
                if pipeline.guest or pipeline.options_may_change
                else session.shopts.get("lastpipe", False)
            ),
            monitor=(
                not possible
                if pipeline.guest or pipeline.options_may_change
                else session.shell_options.get("monitor", False)
            ),
            background_pipeline=pipeline.background,
        ),
    )


def changes_pipeline_options(
    words: Sequence[Word], session: SessionState, pipeline: PipelineWalk
) -> bool:
    """Whether a command may toggle lastpipe or job control.

    A literal setter may still be skipped, shadowed or denied. The static
    walk keeps both possibilities until the live executor reads the options.
    """
    if not words:
        return False
    head = words[0].text
    if (
        head is None
        or words[0].glob
        or head in session.functions
        or head in pipeline.functions
    ):
        return True
    index = 0
    while index < len(words) and words[index].text in ("command", "builtin"):
        index += 1
        if index < len(words) and words[index].text == "--":
            index += 1
    if index == len(words):
        return False
    if words[index].text is None or words[index].glob:
        return True
    if words[index].text not in ("shopt", "set"):
        return False
    operands = words[index + 1 :]
    if any(word.text is None or word.glob for word in operands):
        return True
    args = [word.value for word in operands]
    if words[index].text == "shopt":
        scan = scan_options(args, "pqosu")
        option = "monitor" if "o" in scan.letters else "lastpipe"
        return (
            scan.bad is None
            and ("s" in scan.letters) != ("u" in scan.letters)
            and option in scan.operands
        )
    index = 0
    while index < len(args):
        word = parse_option_word(
            args[index], args[index + 1] if index + 1 < len(args) else None
        )
        if word is None:
            break
        if any(option == "monitor" for option, _ in word.settings):
            return True
        index += word.consumed
    return False


@dataclass(frozen=True, slots=True)
class Walked:
    """One command of a walked line, as both readers of the line see
    it: its words, the redirect targets of its statement, the session
    it is judged in, and where it stands.

    Args:
        intrinsic (bool): the shell implements the operation directly.
        words (list[Word]): the command's words, name first.
        redirects (tuple[Word, ...]): the statement's redirect targets.
        stdin (bytes | None): empty when the statement redirects input.
        session (SessionState): the session the command is judged in.
        occurrence (Occurrence): the command's place on the line.
        lost (bool): a ``cd`` the walk could not follow ran before the
            command, so the session's cwd is not where it stands.
        stated (bool): whether the gate admits the command on these
            words once each is literal (``TestRead.stated``).
        elsewhere (tuple[SessionState, ...]): the other places the
            command may stand, where a ``cd`` before it was skipped or
            failed.
        open_ (bool): the runtime appends operands the gate cannot read
            (``xargs``, ``find -exec``, ``mapfile -C``).
        deferred (bool): the command stands in a function body, which
            runs where the function is called, not where the walk reads
            the definition.
        as_program (bool | None): how the line of ``session`` runs, as a
            caller settled it; None leaves the search to ask.
    """

    words: list[Word]
    redirects: tuple[Word, ...]
    session: SessionState
    occurrence: Occurrence
    intrinsic: bool = False
    lost: bool = False
    stdin: bytes | None = None
    stated: bool = True
    elsewhere: tuple[SessionState, ...] = ()
    open_: bool = False
    pipeline: PipelineWalk | None = None
    deferred: bool = False
    as_program: bool | None = None


# Where a scope leaves the shell: the session, whether a `cd` the walk
# could not follow lost the cwd, and the other places a `cd` that may have
# been skipped or failed leaves it.
Stand = tuple[SessionState, bool, tuple[SessionState, ...]]

# A walk yields each command and returns where its scope ends. That is
# how a `cd` reaches the commands after it without escaping the child
# shell it ran in.
Walk = Generator[Walked, None, Stand]


def words_of(node: Any, homes: Mapping[str, str] | None) -> list[Word]:
    """One command node's words, name first, the env prefix dropped.

    Args:
        node (Any): the command's parsed node.
        homes (Mapping[str, str] | None): the homes each ``~name``
            names, ``""`` for a bare ``~``.
    """
    _, parts = split_env_prefix(get_parts(node))
    return [
        read_word(part, homes, assignment=assigned)
        for part, assigned in zip(parts, assignment_words(parts))
    ]


def _seeded(
    node: Any, session: SessionState, homes: Mapping[str, str] | None
) -> SessionState:
    """The session a command runs in: ``session`` with the command's own
    ``NAME=value`` prefix exported, as the executor seeds it before the
    command's gate, so ``pre_execute`` reads the environment
    ``pre_command`` will. A value only the run expands is read as typed,
    as the command's words are, and a readonly name is left as it is.

    Args:
        node (Any): the command's tree-sitter node.
        session (SessionState): the session the command stands in.
        homes (Mapping[str, str] | None): the homes each ``~name``
            names, ``""`` for a bare ``~``.
    """
    assigned, _ = split_env_prefix(get_parts(node))
    if not assigned:
        return session
    seeded = session.fork()
    for part in assigned:
        key, eq, raw = get_text(part).partition("=")
        if not eq or env_is_readonly(seeded, key, False):
            continue
        values = [
            c for c in part.named_children if c.type != NodeType.VARIABLE_NAME
        ]
        seed_var(
            seeded, key, read_word(values[0], homes).value if values else raw
        )
        set_attr(seeded, key, VarAttr.EXPORT)
    return seeded


def _walk_substitution(
    tree: Any,
    session: SessionState,
    homes: Mapping[str, str] | None,
    frame: Frame,
    pipeline: PipelineWalk,
    lost: bool,
    elsewhere: tuple[SessionState, ...],
) -> Walk:
    """Walk a substitution as the evaluator parses and admits it.

    Args:
        tree (Any): the freshly parsed substitution body.
        session (SessionState): the shell whose paths are read.
        homes (Mapping[str, str] | None): the homes each ``~name``
            names, ``""`` for a bare ``~``.
        pipeline (PipelineWalk): the shell's pipeline options and owner.
        frame (Frame): the body's occurrence frame.
        lost (bool): whether the shell's cwd is lost, as ``Walked``
            carries it.
        elsewhere (tuple[SessionState, ...]): the other places the shell
            may stand, as ``Walked`` carries them.
    """
    redirect = input_substitution_redirect(tree)
    if redirect is None:
        return (
            yield from _walk_node(
                tree, session, homes, frame, pipeline, lost, elsewhere
            )
        )
    target = redirect.target_node
    assert target is not None
    yield Walked(
        [Word("cat", "cat")],
        (Word(get_text(target), literal_word(target, homes)),),
        session,
        occurrence_in(tree, frame),
        True,
        lost,
        elsewhere=elsewhere,
    )
    yield from _walk_node(
        target, session, homes, frame, pipeline, lost, elsewhere
    )
    return session, lost, elsewhere


def _walk_node(
    node: Any,
    session: SessionState,
    homes: Mapping[str, str] | None,
    frame: Frame,
    pipeline: PipelineWalk,
    lost: bool = False,
    elsewhere: tuple[SessionState, ...] = (),
) -> Walk:
    """Every command under one node, in source order, each with the
    session it is judged in; returns where the node leaves the shell.

    A ``cd`` reaches the commands after it, and how far is the whole
    question. Pinned against bash: ``( )``, ``$( )`` and ``<( )`` run
    their contents in a child shell, so a ``cd`` inside one applies to
    the rest of that child and is gone when it exits; a pipeline forks
    once per segment unless its last stage runs in this shell, so a
    ``cd`` in one segment never reaches another stage. ``&`` backgrounds
    into a fork. A brace group or an ``if`` body stays in this shell, so its ``cd``
    does escape. Reading a subshell as "no ``cd`` applies" rather than
    "no ``cd`` escapes" judged ``(cd d && tar -c ..)`` at the wrong
    directory, which made ``..`` read as a mount root. A loop or a
    function body runs again from where it ended, so one that moves the
    cwd is walked with it lost.

    The session is returned rather than carried down because that is
    what "escapes" means, and because ``&`` is not a wrapper node: it is
    a token following its command, visible only to whoever holds the
    sibling list.

    A substitution's body is walked in a frame of its own
    (``body_frame``): the nested line that evaluates it parses the body
    alone, under the substitution's node, and the commands in it have
    to be placed here exactly where that line will place them. A
    backtick region is walked as the lines it runs (``segment_frames``),
    each parsed here as the evaluator parses it.

    Args:
        node (Any): the parsed node to walk.
        session (SessionState): the session this node begins in.
        homes (Mapping[str, str] | None): the homes each ``~name``
            names, ``""`` for a bare ``~``.
        pipeline (PipelineWalk): the shell's pipeline options and owner.
        frame (Frame): the scope the node is read in.
        lost (bool): whether the node begins with its cwd lost, as
            ``Walked`` carries it.
        elsewhere (tuple[SessionState, ...]): the other places the node
            may begin in, as ``Walked`` carries them.
    """
    scope = scope_kind(node)
    if scope == ScopeKind.DEFERRED:
        frame = definition_frame(node, frame)
        pipeline.functions |= {get_function_name(node)}
        pipeline = dataclasses.replace(pipeline)
    opened = (
        opened_by(node, homes)
        if node.type in OPENERS
        or (
            node.type == NodeType.COMMAND and get_text(node).startswith("exec")
        )
        else ()
    )
    if opened:
        # The files the shell opens for no command as it reaches the
        # node, where it stands: no command's words, so only a walk
        # that asks for them sees them (``walked_line``).
        yield Walked(
            [],
            opened,
            session,
            occurrence_in(node, frame),
            lost=lost,
            elsewhere=elsewhere,
            pipeline=pipeline,
        )
    if node.type == NodeType.TEST_COMMAND:
        # The shell's own test, judged as a command of its own name, a
        # test at a time as the gate admits it.
        for test in reads_of_test(node, homes):
            yield Walked(
                test.words,
                statement_redirects(node, homes),
                session,
                occurrence_in(node, frame),
                True,
                lost,
                stdin=statement_stdin(node),
                stated=test.stated,
                elsewhere=elsewhere,
                pipeline=pipeline,
            )
        for child in node.children:
            yield from _walk_node(
                child, session, homes, frame, pipeline, lost, elsewhere
            )
        return session, lost, elsewhere
    if node.type == NodeType.COMMAND:
        walked: Stand = session, lost, elsewhere
        words = words_of(node, homes)
        if words:
            yield Walked(
                words,
                statement_redirects(node, homes),
                _seeded(node, session, homes),
                occurrence_in(node, frame),
                lost=lost,
                stdin=statement_stdin(node),
                elsewhere=tuple(_seeded(node, e, homes) for e in elsewhere),
                pipeline=pipeline,
            )
            walked = after_cd(words, session, lost, elsewhere)
        for child in node.children:
            # A substitution among the words runs in its own shell.
            yield from _walk_node(
                child, session, homes, frame, pipeline, lost, elsewhere
            )
        if not pipeline.options_may_change:
            pipeline.options_may_change = changes_pipeline_options(
                words, session, pipeline
            )
        return walked
    if scope in (ScopeKind.FORK, ScopeKind.SUBSTITUTION):
        child_pipeline = dataclasses.replace(pipeline, background=False)
        segments = segment_frames(node, frame)
        if segments:
            # A backtick region is read as the evaluator runs it: its
            # body parsed again once its backslashes are gone, because
            # the node's subtree is not what runs.
            for segment in segments:
                yield from _walk_substitution(
                    parse(segment.text, expanding_aliases(session)),
                    session,
                    homes,
                    segment,
                    child_pipeline,
                    lost,
                    elsewhere,
                )
            return session, lost, elsewhere
        inner = body_frame(node, frame)
        if node.type == NodeType.COMMAND_SUBSTITUTION and inner is not None:
            yield from _walk_substitution(
                parse(inner.text, expanding_aliases(session)),
                session,
                homes,
                Frame(inner.text, 0, inner.parent),
                child_pipeline,
                lost,
                elsewhere,
            )
            return session, lost, elsewhere
        yield from _walk_children(
            node,
            session,
            homes,
            frame if inner is None else inner,
            child_pipeline,
            lost,
            elsewhere,
        )
        return session, lost, elsewhere
    if scope == ScopeKind.PIPELINE:
        stages = node.named_children
        ended = session, lost, elsewhere
        for index, stage in enumerate(stages):
            last = index == len(stages) - 1
            forked = stage_forks(last, session, pipeline)
            child_pipeline = (
                dataclasses.replace(pipeline, background=False)
                if forked
                else pipeline
            )
            after = yield from _walk_node(
                stage, session, homes, frame, child_pipeline, lost, elsewhere
            )
            if not forked:
                ended = after
            elif not stage_forks(last, session, pipeline, possible=True) and (
                pipeline.guest or after[0] is not session or after[1] != lost
            ):
                if pipeline.guest:
                    # The guest may keep its cwd or the last stage's. The
                    # whole-line gate must judge both before handing it off.
                    places = {
                        place.cwd: place
                        for place in (*elsewhere, after[0], *after[2])
                        if place.cwd != session.cwd
                    }
                    ended = (
                        session,
                        after[1] or len(places) > PLACES_LIMIT,
                        tuple(places.values())
                        if len(places) <= PLACES_LIMIT
                        else elsewhere,
                    )
                else:
                    # The live command gate can judge the real path.
                    ended = session, True, elsewhere
        return ended
    if scope in (ScopeKind.REPEATED, ScopeKind.DEFERRED) and _moves(
        node, session, homes, pipeline
    ):
        lost = True
    walk = _walk_children(
        node, session, homes, frame, pipeline, lost, elsewhere
    )
    return (
        yield from _deferred(walk) if scope == ScopeKind.DEFERRED else walk
    )


def _deferred(walk: Walk) -> Walk:
    """A function body's walk, each command marked as standing in it
    (``Walked.deferred``).

    Args:
        walk (Walk): the body's walk.
    """
    while True:
        try:
            item = next(walk)
        except StopIteration as done:
            ended: tuple[SessionState, bool, tuple[SessionState, ...]] = (
                done.value
            )
            return ended
        yield dataclasses.replace(item, deferred=True)


def _moves(
    node: Any,
    session: SessionState,
    homes: Mapping[str, str] | None,
    pipeline: PipelineWalk,
) -> bool:
    """Whether a scope may change cwd across invocations or iterations."""
    stack = [(node, False)]
    moved_in_last_stage = False
    changes_options = False
    while stack:
        current, needs_lastpipe = stack.pop()
        scope = scope_kind(current)
        if scope in (ScopeKind.FORK, ScopeKind.SUBSTITUTION):
            continue
        if scope == ScopeKind.PIPELINE:
            stages = current.named_children
            if stages and not pipeline.background:
                stack.append(
                    (
                        stages[-1],
                        needs_lastpipe
                        or stage_forks(True, session, pipeline, possible=True),
                    )
                )
            continue
        if current.type == NodeType.COMMAND:
            words = words_of(current, homes)
            if words:
                if not needs_lastpipe:
                    changes_options |= changes_pipeline_options(
                        words, session, pipeline
                    )
                after, lost, _ = after_cd(words, session, False, ())
                if lost or after is not session:
                    if not needs_lastpipe:
                        return True
                    moved_in_last_stage = True
        stack.extend(
            (child, needs_lastpipe)
            for child in current.children
            if not is_backgrounded(child)
        )
    return moved_in_last_stage and changes_options


def _list_children(node: Any) -> Iterator[Any]:
    """Walk nested AND-OR lists in source order within one shell scope.

    Keep the original operands so redirects and policy locations still
    resolve against their parents. The enclosing scope handles a trailing &.

    Args:
        node (Any): The list whose operands share this scope.
    """
    pending = [node]
    while pending:
        current = pending.pop()
        if current.type == NodeType.LIST:
            pending.extend(reversed(current.children))
        else:
            yield current


def _walk_children(
    node: Any,
    session: SessionState,
    homes: Mapping[str, str] | None,
    frame: Frame,
    pipeline: PipelineWalk,
    lost: bool,
    elsewhere: tuple[SessionState, ...],
) -> Walk:
    """One scope's children in order, threading the cwd between them;
    returns where the scope ends.

    Args:
        node (Any): the parsed node whose children form the scope.
        session (SessionState): the session the scope begins in.
        homes (Mapping[str, str] | None): the homes each ``~name``
            names, ``""`` for a bare ``~``.
        pipeline (PipelineWalk): the shell's pipeline options and owner.
        frame (Frame): the scope the children are read in.
        lost (bool): whether the scope begins with its cwd lost.
        elsewhere (tuple[SessionState, ...]): the other places the
            scope may begin in.
    """
    children = (
        _list_children(node) if node.type == NodeType.LIST else node.children
    )
    for child in children:
        background = is_backgrounded(child)
        child_pipeline = (
            dataclasses.replace(
                pipeline, background=background_pipeline(child)
            )
            if background
            else pipeline
        )
        ended = yield from _walk_node(
            child, session, homes, frame, child_pipeline, lost, elsewhere
        )
        if not background:
            session, lost, elsewhere = ended
    return session, lost, elsewhere


def after_cd(
    words: list[Word],
    session: SessionState,
    lost: bool,
    elsewhere: tuple[SessionState, ...],
) -> Stand:
    """Where the next command of a line stands, which differs from this
    one only when this command moved the shell.

    ``cd /repo && git commit`` is judged before the line runs, so
    without this the rule about ``/repo`` reads the cwd the session
    happened to be in and answers about the wrong directory. A ``cd``
    may also be skipped (``false && cd d``) or fail, so the shell may
    still stand anywhere it stood before: those places ride along, and a
    runtime that takes the line whole admits a command only where every
    one of them does. A ``cd`` the walk cannot follow (``cd "$d"``,
    ``cd -``, any once the cwd is lost, since it too may fail), a line
    run in this shell (``eval``, ``source``) or the directory stack loses
    the cwd, and what the commands after it name relative to it is the
    per-command gate's to judge, in the real one: judged in the cwd the
    walk last knew, ``cd "$d" && rm x`` refused a line that removes an
    allowed file.

    Args:
        words (list[Word]): the command's words, name first.
        session (SessionState): the session the command was judged in.
        lost (bool): whether the command's cwd was already lost.
        elsewhere (tuple[SessionState, ...]): the other places the
            command may stand.
    """
    name = words[0].value
    if name in ("command", "builtin") and len(words) > 1:
        return after_cd(words[1:], session, lost, elsewhere)
    if name in CWD_MOVERS:
        return session, True, elsewhere
    if name != "cd":
        return session, lost, elsewhere
    target = words[1].text if len(words) == 2 else None
    if lost or target is None or target.startswith("-"):
        return session, True, elsewhere
    predicted = session.fork(cwd=resolve_path(target, session.cwd))
    places: dict[str, SessionState] = {}
    for place in (
        session,
        *elsewhere,
        *(e.fork(cwd=resolve_path(target, e.cwd)) for e in elsewhere),
    ):
        if place.cwd != predicted.cwd:
            places.setdefault(place.cwd, place)
    if len(places) > PLACES_LIMIT:
        return session, True, elsewhere
    return predicted, False, tuple(places.values())


def walked_line(
    ast: Any,
    session: SessionState,
    frame: Frame | None = None,
    lost: bool = False,
    opens: bool = False,
    pipeline: PipelineWalk | None = None,
    homes: Mapping[str, str] | None = None,
) -> Iterator[Walked]:
    """Every command of a line with its redirect targets, the session
    it is judged in and its place on the line.

    The cwd is the one fact that moves as a line runs, and both readers
    of a line need the same answer about it: a host asking what a line
    would do and the pass deciding whether to let it run cannot differ,
    or ``explain`` would report an allow the run then refuses. The
    redirects ride along for the same reason: they are read here so both
    readers judge the file the shell opens, not just the operands.

    Args:
        ast (Any): the parsed root node.
        session (SessionState): the session running the line.
        frame (Frame | None): the scope the line is read in; None
            reads ``ast`` as a line of its own.
        lost (bool): whether the line begins with its cwd lost, as a
            line a command runs after such a ``cd`` does.
        opens (bool): also yield each statement's redirects no command
            owns, as an item with no words, where the statement stands
            (``explain_redirects``).
        homes (Mapping[str, str] | None): the homes each ``~name`` names;
            None for the session's own.
    """
    if frame is None:
        frame = root_frame(ast, None)
    if pipeline is None:
        pipeline = pipeline_walk()
    if homes is None:
        homes = tilde_homes(session)
    for item in _walk_node(ast, session, homes, frame, pipeline, lost):
        if item.words or opens:
            yield item

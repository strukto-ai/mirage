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
from collections.abc import Awaitable, Callable, Iterable, Mapping
from dataclasses import dataclass
from typing import Any, TypeAlias

from mirage.commands.spec.builtins import is_search_command
from mirage.commands.spec.types import CommandSpec, ValueType
from mirage.context.session_context import session_access
from mirage.policy.match import scopes_paths
from mirage.runtime.types import RouteDecision, RuntimeIdentity
from mirage.shell.call_stack import CallStack
from mirage.shell.errors import DiscardSignal
from mirage.shell.types import TSNodeLike
from mirage.types import PathSpec, word_text
from mirage.utils.glob_walk import (
    has_glob,
    literal_word,
    mark_globs,
    unmark_globs,
)
from mirage.workspace.evaluation import EvaluationContext
from mirage.workspace.executor.builtins.alias.operands import (
    assignment_words,
)
from mirage.workspace.executor.builtins.condition.constants import TEST_NAMES
from mirage.workspace.executor.builtins.condition.operands import file_operands
from mirage.workspace.executor.command.routing import command_tree
from mirage.workspace.expand.classify import classify_parts
from mirage.workspace.expand.globs import glob_options, resolve_globs
from mirage.workspace.expand.parts import expand_words
from mirage.workspace.expand.spec_hints import (
    CommandGrammar,
    spec_for_command,
    spec_word_bases,
    spec_word_kinds,
)
from mirage.workspace.lookup import (
    Consumer,
    WordPolicy,
    denies_by_command,
    end_options_after_program,
    runs_as,
    runtime_refused,
    word_policy,
)
from mirage.workspace.lookup.constants import INTERPRETER_NAMES
from mirage.workspace.lookup.lookup import (
    routed_consumer,
    runs_wrapper,
)
from mirage.workspace.lookup.types import FoundFile, OffPath
from mirage.workspace.mount import MountRegistry
from mirage.workspace.mount.namespace import Namespace
from mirage.workspace.session import env_snapshot

# Bash's command search on PATH for a command word under the line's
# placement (``on_path``).
PathSearch: TypeAlias = Callable[
    [str, RouteDecision[RuntimeIdentity] | None],
    Awaitable[FoundFile | OffPath | None],
]


@dataclass(frozen=True, slots=True)
class Argv:
    """One command's expanded argument vector.

    `expand_argv` is the only place allowed to know that word zero of
    an expanded command is its name; every consumer reads named views
    instead of slicing word lists.

    `args` and `operands` are two views of the same final word list and
    always have equal length; they differ only in element type. Glob
    words are resolved by whoever consumes them, exactly once: shell
    consumers get shell-resolved words in both views, mount commands
    keep pattern PathSpecs for backend pushdown.

    Args:
        name (str): expanded command name.
        args (tuple[str, ...]): text view (what builtins consume).
        operands (tuple[str | PathSpec, ...]): classified view (what
            mount dispatch, test, and ln consume).
        prefix (tuple[str, ...]): original words forming the matched name.
        found (FoundFile | OffPath | None): what bash's command search
            found for the name: a file in the workspace, which runs as
            its path would, ``OffPath.MISSING`` for one of Mirage's own
            programs PATH does not reach, None where Mirage's layers
            decide.
        search_grammar (CommandGrammar | None): the selected flat search grammar.
    """

    name: str
    args: tuple[str, ...]
    operands: tuple[str | PathSpec, ...]
    prefix: tuple[str, ...] = ()
    found: FoundFile | OffPath | None = None
    search_grammar: CommandGrammar | None = None

    @property
    def tokens(self) -> tuple[str, ...]:
        """Native argv, preserving word boundaries within a matched name."""
        return (*(self.prefix or (self.name,)), *self.args)

    @property
    def words(self) -> list[str | PathSpec]:
        """Full classified word list, name included."""
        if not self.name and not self.operands:
            return []
        return [self.name, *self.operands]

    def with_operands(self, operands: Iterable[str | PathSpec]) -> "Argv":
        """Return a copy with the classified view replaced.

        Args:
            operands (Iterable[str | PathSpec]): replacement operands
                (e.g. after symlink rewriting).
        """
        return dataclasses.replace(self, operands=tuple(operands))


async def expand_argv(
    parts: list[TSNodeLike],
    context: EvaluationContext,
    execute_fn: Callable[..., Any],
    call_stack: CallStack | None,
    registry: MountRegistry,
    namespace: Namespace | None = None,
    search: PathSearch | None = None,
) -> Argv:
    """Expand, classify, and glob-resolve a command's word nodes.

    Uses the cwd mount's CommandSpec (when it has one for the command)
    to decide which words are TEXT (skip classification) and which are
    PATH (classify even bare filenames). A program's line (a native
    capture, or an interpreter run in-process) is globbed whatever the
    slots, as bash globs it, and its words are then classified for the
    slots the expanded words fill.

    Args:
        parts (list[TSNodeLike]): word nodes after env-prefix stripping.
        context (EvaluationContext): the evaluation's session and frame.
        execute_fn (Callable): evaluator for command substitutions.
        call_stack (CallStack | None): shell call stack.
        registry (MountRegistry): mount registry for classification.
        namespace (Namespace | None): addressing authority holding the
            links, so a glob word sees links and nested mount roots the
            way a listing does.
        search (Callable | None): bash's command search on PATH for the
            name under the line's placement (``on_path``); None searches
            nothing.
    """
    session = context.session
    expanded = await expand_words(
        parts, context, execute_fn, call_stack, assignment_words(parts)
    )
    if not expanded:
        return Argv(name="", args=(), operands=())
    # `set -f` turns pathname expansion off, which is the same word for
    # word as every glob character having been quoted.
    if session.shell_options.get("noglob"):
        expanded = [mark_globs(w) for w in expanded]
    # A command name may span several leading words (git-style, e.g.
    # `gws docs documents get`); the registry says how many.
    consumed = registry.match_command_prefix(expanded, session_access(session))
    name = unmark_globs(" ".join(expanded[:consumed]))

    # Before anything reads the line: an option carrying a program hands
    # the words after it to that program, and POSIX's own `--` is how
    # that handoff is spelled. Only when the interpreter is what runs,
    # though: a shell function of the same name takes the line instead
    # (bash's own rule), and it must receive the words as typed rather
    # than a marker meant for a parser it does not have. `command
    # python3` masks the function for its inner run, which is exactly
    # when the rewrite applies again. A CLI cannot reach here at all,
    # since register_cli refuses a shell builtin's name.
    typed = [unmark_globs(w) for w in expanded[consumed:]]
    consumer, routing = routed_consumer(
        name, typed, session, registry, context.frame.routing
    )
    if runs_wrapper(name, typed, session, registry, routing, consumer):
        consumer = Consumer.EXTERNAL
    found = (
        await search(name, routing)
        if search is not None and consumed == 1
        else None
    )
    if found is OffPath.MISSING:
        consumer = Consumer.UNKNOWN
    # A file runs as a program bash execs, which gets every unquoted glob
    # expanded: one named by its path, or one PATH found.
    runs_file = "/" in name or isinstance(found, FoundFile)
    refused = runtime_refused(name, session, registry, routing)
    if (
        name not in session.functions
        and consumer is not Consumer.EXTERNAL
        and not runs_file
    ):
        expanded = expanded[:consumed] + end_options_after_program(
            name, expanded[consumed:]
        )

    policy = WordPolicy.SHELL if runs_file else word_policy(consumer)
    # A native program gets its words the way bash hands them over, with
    # every unquoted glob already expanded, whatever slot the word fills.
    native = consumer is Consumer.EXTERNAL and not refused
    # So does an interpreter run in-process. The words after its program
    # are that program's argv, handed over as typed, and only its script
    # is a file it opens: the spec's script slot makes that one word a
    # path, so a rule protecting `secret.py` reads `python3 secret.py`
    # however the script is spelled, while `python3 s.py data/in.csv`
    # hands the script `data/in.csv` and a `/tmp/q.txt` beside a script
    # on /workspace names no second mount.
    in_process = consumer is Consumer.SESSION and name in INTERPRETER_NAMES
    # And so does a command tree a mount serves, as the same tree
    # installed as a CLI does: no backend takes its patterns.
    tree = (
        consumer is Consumer.MOUNT
        and command_tree(registry, name, session.cwd, expanded[consumed:])
        is not None
    )
    program = native or in_process or tree or runs_file
    spec: CommandSpec | None = None
    search_grammar: CommandGrammar | None = None
    target_groups: dict[int, list[str | PathSpec] | DiscardSignal] | None = (
        None
    )
    word_kinds: list[ValueType | None] | None = None
    word_bases: list[str | None] | None = None
    glob_opts = glob_options(session)
    denied = refused or (
        not runs_file and denies_by_command(name, session, registry)
    )
    links = None if namespace is None else namespace.session_links(session)
    # Native captures and interpreters still need the spec's path roles
    # for admission.
    if (
        policy is WordPolicy.MOUNT
        or consumer is Consumer.EXTERNAL
        or in_process
    ):
        # A wrapper's words are the program's it runs.
        runs = runs_as(name, registry)
        flat_search = (
            consumer is Consumer.MOUNT
            and is_search_command(runs)
            and not program
        )
        grammar = await spec_for_command(
            runs,
            registry,
            session.cwd,
            expanded[consumed:],
            reader=links if flat_search else None,
            glob_options=None if denied else glob_opts,
            shell_globs=glob_opts.needs_shell
            or scopes_paths(session.commands, name),
            access=session_access(session),
        )
        spec = grammar.spec
        target_groups = grammar.expanded
        if flat_search and spec is not None and not spec.subcommands:
            search_grammar = grammar._replace(expanded=None)
        if spec:
            # Before anything reads the line: an option carrying a
            # program hands the words after it to that program, and
            # POSIX's own `--` is how that is said.
            extra: list[ValueType | None] = ["str"] * (consumed - 1)
            word_kinds = extra + spec_word_kinds(
                spec, expanded[consumed:], runs, env_snapshot(session)
            )
            bases = spec_word_bases(
                spec,
                expanded[consumed:],
                session.cwd,
                runs,
                env_snapshot(session),
            )
            if bases is not None:
                head: list[str | None] = [None] * (consumed - 1)
                word_bases = head + bases
    elif name in TEST_NAMES:
        # test reads its own words: the operand of a file operator is a
        # file however it is spelled, as the gate reads it.
        leading: list[ValueType | None] = ["str"] * (consumed - 1)
        word_kinds = leading + file_operands(name, expanded[consumed:])
    if program:
        # bash globs every unquoted word before the program reads any of
        # them, whatever slot it fills and whatever it looks like:
        # `python3 s.py *.txt` gets the matches, `.*.txt` the dotfiles and
        # `x=*` a file named `x=1`, and a glob that matches nothing stays
        # the word as typed. So a word carrying a live glob character is a
        # pattern here, spec or no spec, rather than a shell word the
        # shape rules read. A quoted one carries marks rather than glob
        # characters, so it stays text.
        tail = expanded[consumed:]
        own = (
            word_kinds[consumed - 1 :]
            if word_kinds is not None
            else [None] * len(tail)
        )
        names: list[ValueType | None] = ["str"] * (consumed - 1)
        globbed: list[ValueType | None] = [
            "path" if has_glob(word) else kind for kind, word in zip(own, tail)
        ]
        word_kinds = names + globbed
        # The shell searches the working directory: an option that bases
        # the program's operands (`-C dir`) bases what matched, which
        # _program_words reads under it, never where the glob looks.
        if word_bases is not None:
            word_bases = [
                None if has_glob(word) else base
                for word, base in zip(expanded[1:], word_bases)
            ]

    classified = await classify_parts(
        expanded,
        registry,
        session.cwd,
        word_kinds=word_kinds,
        word_bases=word_bases,
    )
    glob_refusal: DiscardSignal | None = None
    if target_groups:
        confirmed: list[str | PathSpec] = []
        for index, item in enumerate(classified):
            base = (
                word_bases[index - 1]
                if word_bases is not None and 0 < index <= len(word_bases)
                else None
            )
            group = (
                target_groups.get(index - consumed)
                if isinstance(item, PathSpec)
                and (base is None or base == session.cwd)
                else None
            )
            if isinstance(group, DiscardSignal):
                glob_refusal = group
                break
            if group is None:
                confirmed.append(item)
            else:
                confirmed.extend(group)
        classified = confirmed
    # A glob word is resolved by whoever consumes it, exactly once:
    # WordPolicy.SHELL words get matches here; mount commands keep
    # patterns for backend pushdown; unknown names fail without
    # touching backends.
    if not denied and (
        policy is WordPolicy.SHELL
        or tree
        or glob_opts.needs_shell
        or scopes_paths(session.commands, name)
        or any(
            isinstance(w, PathSpec) and w.pattern and w.dotted
            for w in classified
        )
    ):
        # A backend's resolve_glob speaks bash's defaults only, so a
        # session that turned on nullglob, failglob or globstar has its
        # mount-command globs expanded here too, and the command receives
        # matches the way it does across a mount boundary. So does a
        # command a path-scoped rule names: the admission gate reads the
        # words before the backend would resolve them, and a pattern
        # that only later matches under the rule's path would pass a
        # gate its matches fail. And so does a pattern that walks a `.`
        # or `..`, which no backend key holds.
        words = await resolve_globs(
            classified, registry, links=links, options=glob_opts
        )
    else:
        # A pattern still owes its backend a resolution, so it travels
        # marked and the marks come off there; every other word is done
        # with its quoting and reads literally from here on.
        words = [
            item
            if isinstance(item, PathSpec) and item.pattern
            else literal_word(item)
            for item in classified
        ]
    # A preceding path can still fail during the batch above.
    if glob_refusal is not None:
        raise glob_refusal
    if program and spec:
        words = await _program_words(
            words,
            spec,
            name,
            consumed,
            registry,
            session.cwd,
            env_snapshot(session),
        )
    # The text view renders words as typed (raw_path): bash hands
    # programs their words unchanged, so `echo sub/file.txt` prints the
    # relative form, not the resolved absolute path. Quote removal is
    # part of "as typed": a word never reaches a command marked.
    text_view = [unmark_globs(word_text(p)) for p in words]
    return Argv(
        name=name,
        args=tuple(text_view[consumed:]),
        operands=tuple(words[consumed:]),
        prefix=tuple(unmark_globs(word) for word in expanded[:consumed]),
        found=found,
        search_grammar=search_grammar,
    )


async def _program_words(
    words: list[str | PathSpec],
    spec: CommandSpec,
    name: str,
    consumed: int,
    registry: MountRegistry,
    cwd: str,
    env: Mapping[str, str],
) -> list[str | PathSpec]:
    """Classify a program's words for the argv it receives.

    bash expands every glob before the program parses its argv, so a
    match can fill a slot of another kind than the word it came from:
    `grep *.txt` hands grep its pattern and its files out of one word,
    and a glob's extra matches push every later word into a later slot.
    The spec therefore reads the expanded words, which are literal from
    here on, and each word is classified for the slot it now fills.
    Admission then judges the paths the program opens, and a match in a
    text slot is text, exactly like the same word typed by hand. A glob
    that matched nothing keeps the pattern spec the resolver left in a
    path slot, and is its typed text in a text slot.

    Args:
        words (list[str | PathSpec]): the resolved words, name first.
        spec (CommandSpec): the program's command spec.
        name (str): the expanded command name.
        consumed (int): how many leading words form the name.
        registry (MountRegistry): mount registry for classification.
        cwd (str): working directory the line was typed under.
        env (Mapping[str, str]): the session environment, which fills
            an option the spec reads from it.
    """
    literal = [mark_globs(word_text(w)) for w in words]
    kinds: list[ValueType | None] = ["str"] * (consumed - 1)
    kinds += spec_word_kinds(spec, literal[consumed:], name, env)
    bases = spec_word_bases(spec, literal[consumed:], cwd, name, env)
    head: list[str | None] = [None] * (consumed - 1)
    reread = await classify_parts(
        literal,
        registry,
        cwd,
        word_kinds=kinds,
        word_bases=None if bases is None else head + bases,
    )
    out: list[str | PathSpec] = [words[0]]
    for word, kind, fresh in zip(words[1:], kinds, reread[1:]):
        if not (isinstance(word, PathSpec) and word.pattern):
            out.append(literal_word(fresh))
        elif kind in (None, "path"):
            out.append(_based(word, fresh))
        else:
            out.append(literal_word(word_text(word)))
    return out


def _based(word: PathSpec, fresh: str | PathSpec) -> PathSpec:
    """A glob word that matched nothing, under the program's own base.

    The shell searched the working directory and left the word as typed,
    so the program reads it where it reads a match: under ``-C dir``
    when the spec bases its operands. It stays a pattern, which a
    push-down reads as no entity name.

    Args:
        word (PathSpec): the unmatched word, resolved at the working
            directory.
        fresh (str | PathSpec): the same word read for its slot, base
            applied.
    """
    based = literal_word(fresh)
    if not isinstance(based, PathSpec) or based.virtual == word.virtual:
        return word
    return dataclasses.replace(
        based, pattern=word.pattern, resolved=word.resolved
    )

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

from collections import defaultdict, deque
from collections.abc import Awaitable, Callable, Mapping, Sequence
from dataclasses import replace

from mirage.commands.builtin.generic import diff, du, head, ls, sort, uniq, wc
from mirage.commands.builtin.generic.cp import flags as cp
from mirage.commands.builtin.generic.tail import tail
from mirage.commands.spec import (
    CommandSpec,
    flag_kwarg_name,
    parse_command,
    parse_to_kwargs,
)
from mirage.commands.spec.compile import compile_spec
from mirage.commands.spec.constants import (
    BZIP2_FAMILY,
    OPERAND,
    STANDARD_SPELLINGS,
)
from mirage.commands.spec.flag_view import FlagBag
from mirage.commands.spec.standard import short_first_flag
from mirage.commands.spec.types import FlagValue, WordKind
from mirage.commands.spec.usage import (
    ambiguous_option_error,
    invalid_argument_error,
    invalid_float_error,
    invalid_int_error,
    missing_required_error,
    missing_value_error,
    old_option_error,
    unexpected_value_error,
    unknown_option_error,
    usage_hint,
)
from mirage.commands.types import Context
from mirage.shell.bytes import decode_text, encode_text
from mirage.types import PathSpec
from mirage.utils.path import dotted_spelling, resolve_path
from mirage.workspace.executor.command.types import ParsedCommand

# Expands one path operand as the line's glob rules do: a glob into its
# matches, an unmatched one into itself, like bash.
ExpandFn = Callable[[PathSpec], Awaitable[list[PathSpec]]]

# The builtins whose own option loop checks each option as it is typed,
# each with what that loop refuses before the parser's first refusal. GNU
# reports whichever comes first on the line, so the loop reads the options
# typed before the word the parser refused. Each is handed the line's
# context, its flags as the loop reads them, and the parser's refusals as
# (tape entries read before it, the line getopt printed for it): du's loop
# goes on past every one, and the others stop at the first.
_OPTION_LOOPS: dict[
    str,
    Callable[
        [Context, Sequence[tuple[int, str]]],
        Awaitable[tuple[bytes, int] | None],
    ],
] = {
    "cp": cp.loop_refusal,
    "diff": diff.loop_refusal,
    "du": du.loop_refusal,
    "head": head.loop_refusal,
    "ls": ls.loop_refusal,
    "sort": sort.loop_refusal,
    "tail": tail.loop_refusal,
    "uniq": uniq.loop_refusal,
    "wc": wc.loop_refusal,
}


def synthesize_path_spec(
    value: str, raw_path: str | None = None, cwd: str = "/"
) -> PathSpec:
    """A PathSpec for a path the classifier never saw.

    Covers a relative value cwd-resolved by ``parse_command`` (e.g.
    ``csplit -f part`` -> ``/data/part``) and a spec-classified PATH
    operand the upstream classifier left as text. ``vfs_path``
    stays empty on purpose: the mount stamps the backend key on every
    positional path and path-shaped flag value at execute time
    (``Mount.run_command``), so a parse-time stamp is dead weight —
    proven by running the full suite with this field set to a
    sentinel. The empty name, which only an attached value can spell
    (``--file=``), names nothing, however it resolved: its walk answers
    ENOENT, as a typed ``''`` operand's does.

    Args:
        value (str): the resolved absolute virtual path.
        raw_path (str | None): the value before parser path resolution.
        cwd (str): working directory for the retained dotted spelling.
    """
    return PathSpec(
        virtual=value,
        raw_path=raw_path,
        directory=value[: value.rfind("/") + 1] or "/",
        vfs_path="",
        resolved=True,
        dotted=dotted_spelling(raw_path, cwd)
        if raw_path is not None and resolve_path(raw_path, cwd) == value
        else None,
        walk_error="ENOENT" if raw_path == "" else None,
    )


def take_spelling(
    spellings: dict[str, deque[PathSpec]],
    value: str,
    raw_path: str | None = None,
    cwd: str = "/",
) -> PathSpec:
    """Recover the next classified path with this spelling and role.

    An attached or default value has no classified word. A link target
    normalized by the parser also needs a new path so a keyed backend
    receives the resolved name.

    Args:
        spellings (dict[str, deque[PathSpec]]): classified words for this
            role, in argv order.
        value (str): resolved path returned by the parser.
        raw_path (str | None): spelling passed to the parser.
        cwd (str): working directory for synthesized paths.
    """
    queue = spellings.get(value if raw_path is None else raw_path)
    if queue:
        path = queue.popleft()
        if path.virtual.rstrip("/") == value.rstrip("/"):
            return path
    return synthesize_path_spec(value, raw_path, cwd)


def parse_flags(
    parts: Sequence[str | PathSpec],
    spec: CommandSpec | None,
    cmd_name: str,
    cwd: str,
    env: Mapping[str, str] | None = None,
    *,
    unknown_is_operand: bool = False,
    abbreviations: Sequence[str] | None = None,
) -> ParsedCommand:
    """Parse flags from classified parts, recovering PathSpec for PATH values.

    Args:
        parts (Sequence[str | PathSpec]): expanded command words after the
            command name; path-classified words arrive as PathSpec.
        spec (CommandSpec | None): command spec, from the owning mount on
            the single-mount path or the shared SPECS registry on the
            cross-mount path; None falls back to type separation.
        cmd_name (str): the command whose grammar reads these words.
        cwd (str): current working directory for relative path resolution.
        env (Mapping[str, str] | None): the session environment, so an
            option declaring one gets its value from there. Filled
            inside the parse rather than after it, or an env-supplied
            int would go unchecked and an env-supplied path would stay
            a bare string.
        unknown_is_operand (bool): whether another parser reads this
            line after mirage, passed straight to parse_command. True
            only for an installed CLI's node, whose spec is deliberately
            partial.
        abbreviations (Sequence[str] | None): the program's own
            long-option table, when it resolves abbreviations against it
            (git's parse-options), passed straight to parse_command.

    Returns:
        ParsedCommand: the operands, flags with path values recovered as
            PathSpec, and any option errors in scan order.
    """
    if spec is None:
        return ParsedCommand(
            paths=[part for part in parts if isinstance(part, PathSpec)],
            texts=[part for part in parts if isinstance(part, str)],
            flag_kwargs={},
        )

    argv = [
        item
        if isinstance(item, str)
        else "-"
        if item.raw_path == "-"
        else item.virtual
        for item in parts
    ]
    parsed = parse_command(
        spec,
        argv,
        cwd=cwd,
        cmd_name=cmd_name,
        env=env,
        unknown_is_operand=unknown_is_operand,
        abbreviations=abbreviations,
    )
    # Widens from ParsedFlagValue to FlagValue: PATH values
    # become PathSpec just below.
    values = parse_to_kwargs(parsed)
    flag_kwargs: dict[str, FlagValue] = FlagBag(values)

    # An attached option like --target-directory= can resolve to the
    # same path as a positional dot. Only a detached value can supply
    # its option with a classified path.
    operands: dict[str, deque[PathSpec]] = defaultdict(deque)
    option_values: dict[str, deque[PathSpec]] = defaultdict(deque)
    scope_map: dict[str, PathSpec] = {}
    for index, item in enumerate(parts):
        if isinstance(item, str):
            continue
        scope_map[item.virtual] = item
        stripped = item.virtual.rstrip("/")
        if stripped and stripped != item.virtual:
            scope_map[stripped] = item
        role = parsed.word_roles[index]
        if role is WordKind.OPERAND:
            operands[argv[index]].append(item)
        elif role is WordKind.VALUE:
            option_values[argv[index]].append(item)

    path_options = {
        flag_kwarg_name(name): opt
        for opt in compile_spec(spec).options
        if opt.type == "path"
        for name in opt.names
    }
    for key, value in values.items():
        option = path_options.get(key)
        if option is None:
            if isinstance(value, str) and value in scope_map:
                flag_kwargs[key] = scope_map[value].virtual
            continue
        raw = parsed.raw_path_flags.get(key)
        if isinstance(value, list):
            kinds = option.value_types
            raw_parts = raw if isinstance(raw, list) else []
            flag_kwargs[key] = [
                take_spelling(
                    option_values,
                    part,
                    raw_parts[index] if index < len(raw_parts) else None,
                    cwd,
                )
                if not kinds or kinds[index % len(kinds)] == "path"
                else part
                for index, part in enumerate(value)
            ]
        elif isinstance(value, str):
            flag_kwargs[key] = take_spelling(
                option_values,
                value,
                raw if isinstance(raw, str) else None,
                cwd,
            )

    # Classify positional args: each operand takes its own word. The
    # spelling rides along for a word the classifier left as text
    # (an interpreter's bare script name under the shell's word
    # policy), so the handler still sees it as typed: CPython puts
    # the operand itself in argv[0].
    paths: list[PathSpec] = []
    texts: list[str] = []
    for (value, kind), (raw, _) in zip(parsed.args, parsed.raw_operands):
        if kind == "path":
            paths.append(take_spelling(operands, value, raw, cwd))
        else:
            texts.append(value)
    refused = parsed.invalid_options
    refused_kinds = parsed.option_error_kinds
    if parsed.builtin and cmd_name in BZIP2_FAMILY:
        refused, refused_kinds = _short_first_refusal(spec, argv, cmd_name)
    return ParsedCommand(
        paths=paths,
        texts=texts,
        flag_kwargs=flag_kwargs,
        invalid_options=refused,
        ambiguous_options=parsed.ambiguous_options,
        option_error_kinds=refused_kinds,
        needs_value_options=parsed.needs_value_options,
        invalid_value_options=parsed.invalid_value_options,
        ambiguous_value_options=parsed.ambiguous_value_options,
        invalid_int_options=parsed.invalid_int_options,
        invalid_float_options=parsed.invalid_float_options,
        missing_required_options=parsed.missing_required_options,
        old_option_needs_value=parsed.old_option_needs_value,
        old_option_refusal=parsed.old_option_refusal,
        refused_at=parsed.refused_at,
        missing_required_operands=parsed.missing_required_operands,
        typed_dests=parsed.typed_dests,
        builtin=parsed.builtin,
        env_dests=parsed.env_dests,
    )


def _short_first_refusal(
    spec: CommandSpec, argv: list[str], cmd_name: str
) -> tuple[list[str], list[str]]:
    """A BZIP2_FAMILY program's refusal, as its own flag scan finds it:
    the word that scan stops at, or none.

    Args:
        spec (CommandSpec): the registered spec.
        argv (list[str]): the words after the command name.
        cmd_name (str): the program.
    """
    stop = short_first_flag(spec, argv, STANDARD_SPELLINGS.get(cmd_name, {}))
    if stop is None or stop[1]:
        return [], []
    return [stop[0]], ["invalid"]


async def _operands_as_typed(
    parsed: ParsedCommand, expand: ExpandFn
) -> tuple[FlagBag[FlagValue], list[int]]:
    """The parsed flags with each path operand on their tape as the
    program's argv holds it, a glob spread over its matches and each word
    as typed, and each refusal's place on that tape. That is how a
    program's option loop counts and names its operands: `uniq a b c
    --nope` refuses the extra operand 'c', and so does `uniq ? --nope`
    where a, b and c match.

    Args:
        parsed (ParsedCommand): the parse, its path operands in order.
        expand (ExpandFn): expands a glob operand.
    """
    spellings: dict[str, deque[list[str]]] = defaultdict(deque)
    for path in parsed.paths:
        matches = await expand(path) if path.pattern else [path]
        spellings[path.virtual].append([match.raw_path for match in matches])
    bag = FlagBag(parsed.flag_kwargs)
    places: list[int] = []
    tape: list[tuple[str, str | bool | int]] = []
    for name, value in bag.occurrences:
        places.append(len(tape))
        if name == OPERAND and isinstance(value, str) and spellings[value]:
            tape += [(OPERAND, word) for word in spellings[value].popleft()]
        else:
            tape.append((name, value))
    places.append(len(tape))
    bag.occurrences = tape
    return bag, [places[at] for at in parsed.refused_at]


def _refusals(
    cmd_name: str, parsed: ParsedCommand, builtin: bool
) -> list[tuple[bytes, int]]:
    """Each refusal the parser made, rendered as it is reported, in the
    order the parser made them.

    The kinds tape holds one tag per refusal in scan order and each list
    is in scan order too, so a tag's detail is the next entry of that
    tag's list. "invalid" and "unexpected_value" share invalid_options: a
    boolean long handed a value is not an unrecognized option, and
    getopt_long words it differently (`grep --byte-offset=2`).

    Args:
        cmd_name (str): command name for message shape and exit code.
        parsed (ParsedCommand): parse result carrying the reports.
        builtin (bool): as in :func:`usage_exit_code`.
    """
    taken: dict[str, int] = defaultdict(int)
    rendered: list[tuple[bytes, int]] = []
    for kind in parsed.option_error_kinds:
        group = "invalid" if kind == "unexpected_value" else kind
        at = taken[group]
        taken[group] += 1
        if kind == "ambiguous":
            token, candidates = parsed.ambiguous_options[at]
            rendered.append(
                ambiguous_option_error(cmd_name, token, candidates, builtin)
            )
        elif kind == "unexpected_value":
            rendered.append(
                unexpected_value_error(
                    cmd_name, parsed.invalid_options[at], builtin
                )
            )
        elif kind == "invalid":
            rendered.append(
                unknown_option_error(
                    cmd_name, parsed.invalid_options[at], builtin
                )
            )
        elif kind == "needs_value":
            rendered.append(
                missing_value_error(
                    cmd_name, parsed.needs_value_options[at], builtin
                )
            )
        elif kind == "int":
            option, value = parsed.invalid_int_options[at]
            rendered.append(
                invalid_int_error(cmd_name, option, value, builtin)
            )
        elif kind == "float":
            option, value = parsed.invalid_float_options[at]
            rendered.append(
                invalid_float_error(cmd_name, option, value, builtin)
            )
        elif kind == "value":
            option, value, choices = parsed.invalid_value_options[at]
            rendered.append(
                invalid_argument_error(
                    cmd_name, option, value, choices, builtin=builtin
                )
            )
        elif kind == "ambiguous_value":
            # GNU's other wording for the same refusal, reached only by a
            # word-choice table: the value is a prefix of two candidates
            # or more.
            option, value, choices = parsed.ambiguous_value_options[at]
            rendered.append(
                invalid_argument_error(
                    cmd_name,
                    option,
                    value,
                    choices,
                    kind="ambiguous",
                    builtin=builtin,
                )
            )
    return rendered


def option_error(
    cmd_name: str, parsed: ParsedCommand
) -> tuple[bytes, int] | None:
    """GNU-shaped refusal for option errors the parser reported.

    The builtin find is exempt: its expression tokens are validated by
    parse_find_expression, which raises the GNU predicate error itself.
    A command registered under a builtin's name is refused like any
    other custom command, so every renderer takes the parse's
    ``builtin`` bit.

    Args:
        cmd_name (str): command name for message shape and exit code.
        parsed (ParsedCommand): parse result carrying the reports.
    """
    builtin = parsed.builtin
    if builtin and cmd_name == "find":
        return None
    # An old-style cluster short of an argument outranks every scan error
    # below: tar counts the cluster's needs before argp validates a
    # letter, so `tar Qf` and `tar fQ` both name f, not Q.
    if parsed.old_option_needs_value is not None:
        return old_option_error(
            cmd_name, parsed.old_option_needs_value, builtin
        )
    # head and tail read their first word as an obsolete count before
    # getopt runs, so what they refuse there outranks the scan too.
    if parsed.old_option_refusal is not None:
        return encode_text(parsed.old_option_refusal + "\n"), 1
    refusals = _refusals(cmd_name, parsed, builtin)
    # The first refusal on the line, whichever check made it: GNU stops
    # at the first offending token, so `grep --c --bogus` reports the
    # ambiguity, the reversed line reports --bogus, and `numfmt
    # --from=bad --bogus` reports the value.
    if refusals:
        return refusals[0]
    if parsed.missing_required_options:
        return missing_required_error(
            cmd_name, parsed.missing_required_options[0], builtin
        )
    return None


async def loop_option_error(
    cmd_name: str, parsed: ParsedCommand, ctx: Context, expand: ExpandFn
) -> tuple[bytes, int] | None:
    """:func:`option_error`, with what a builtin's own option loop
    refuses before the parser's first refusal reported ahead of it.

    GNU reports whichever comes first on the line, so the loop reads the
    options typed before the word the parser refused, in the session's
    locale and through its files: `diff -X pats --nope a b` reads pats
    first, and refuses it if it cannot.

    Args:
        cmd_name (str): command name for message shape and exit code.
        parsed (ParsedCommand): parse result carrying the reports.
        ctx (Context): the line's environment, files and input; its
            flags are set here.
        expand (ExpandFn): expands a glob operand, which the loop reads
            as its matches.
    """
    loop = _OPTION_LOOPS.get(cmd_name) if parsed.builtin else None
    if (
        loop is None
        or parsed.old_option_needs_value is not None
        or parsed.old_option_refusal is not None
    ):
        return option_error(cmd_name, parsed)
    refusals = _refusals(cmd_name, parsed, True)
    if refusals:
        if len(parsed.refused_at) != len(refusals):
            raise ValueError(
                f"{cmd_name}: {len(refusals)} refusals at "
                f"{len(parsed.refused_at)} places"
            )
        bag, places = await _operands_as_typed(parsed, expand)
        hint = f"{usage_hint(cmd_name, True)}\n"
        earlier = await loop(
            replace(ctx, flags=bag),
            [
                (at, decode_text(text).removesuffix(hint).rstrip("\n"))
                for at, (text, _) in zip(places, refusals, strict=True)
            ],
        )
        if earlier is not None:
            return earlier
    return option_error(cmd_name, parsed)

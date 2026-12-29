from collections.abc import Iterable, Mapping, Sequence
from dataclasses import replace
from typing import Literal

from mirage.commands.spec import SPECS, flag_kwarg_name
from mirage.commands.spec.builtins import registered_spec
from mirage.commands.spec.flag_view import FlagBag, FlagView, flag_occurrences
from mirage.commands.spec.standard import standard_request
from mirage.commands.spec.types import (
    Argument,
    CommandSpec,
    FlagValue,
    Nargs,
)
from mirage.types import PathSpec
from mirage.workspace.executor.command.flags import option_error, parse_flags
from mirage.workspace.executor.command.types import ParsedCommand
from mirage.workspace.mount import MountEntry


def _options(spec: CommandSpec) -> dict[str, Argument]:
    return {
        name: argument
        for argument in spec.arguments
        for name in argument.names
        if name.startswith("-")
    }


def _takes(argument: Argument) -> Nargs | Literal["nothing"]:
    """What an option takes after it.

    Args:
        argument (Argument): the option.
    """
    if argument.action in ("store_true", "count"):
        return "nothing"
    return argument.nargs


def _spelled(
    option: str, argument: Argument, value: FlagValue
) -> list[str | PathSpec] | None:
    """An option and its value as they are typed, None for a value no words
    spell.

    Args:
        option (str): the option's spelling.
        argument (Argument): its declaration.
        value (FlagValue): its parsed value.
    """
    if value is True:
        return [option]
    if isinstance(value, bool) or value is None:
        return []
    if isinstance(value, int):
        return [option] * value
    if isinstance(value, PathSpec):
        return [option, value]
    if isinstance(value, str):
        if argument.attached_only:
            return [f"{option}{'=' if option[:2] == '--' else ''}{value}"]
        return [option, value]
    words: list[str | PathSpec] = []
    for item in value:
        each = _spelled(option, argument, item)
        if each is None:
            return None
        words += each
    return words


def respelled(
    cmd_name: str,
    spec: CommandSpec,
    flags: Mapping[str, FlagValue],
    texts: Sequence[str],
    paths: Sequence[PathSpec],
    cwd: str,
    before_program: Mapping[str, FlagValue] | None = None,
) -> ParsedCommand | None:
    """One run of a builtin's name, its options read by the builtin's
    grammar, as the mount's own command takes it: each option under the name
    that command declares it by.

    An option the line did not type (the ``-H`` a search across mounts
    labels its files with) is left out where the command declares none. None
    where the command lacks an option the line typed, takes something else
    after it, or would read the same words as other operands.

    Args:
        cmd_name (str): the builtin's name.
        spec (CommandSpec): the mount's own grammar for it.
        flags (Mapping[str, FlagValue]): the options, by the builtin's names.
        texts (Sequence[str]): the text operands.
        paths (Sequence[PathSpec]): the path operands.
        cwd (str): the working directory.
        before_program (Mapping[str, FlagValue] | None): options with the
            original pattern and exclusion file paths.
    """
    if before_program is not None:
        # Only the per-run switches come from the prepared search. Its
        # patterns, globs and diagnostic locations are not command words.
        original = FlagBag(before_program)
        for key in ("with_filename", "no_mmap"):
            if flags.get(key) is True:
                original[key] = True
        flags = original
    declared = {
        flag_kwarg_name(name): argument
        for name, argument in _options(SPECS[cmd_name]).items()
    }
    own = _options(spec)
    typed = {name for name, _ in flag_occurrences(flags)}
    words: list[str | PathSpec] = []
    view = FlagView(flags, spec=SPECS[cmd_name])
    # Occurrences preserve interleaved options. For path options the tape
    # carries text, so take each classified path from the bag in turn.
    path_values = {
        name: iter(view.as_paths(name))
        for name in flags
        if name in declared and declared[name].type == "path"
    }
    for name, value in view.occurrences(*flags):
        if value is None or value is False:
            continue
        if name in path_values:
            path = next(path_values[name], None)
            if path is None:
                return None
            value = path
        argument = declared.get(name)
        option = (
            None
            if argument is None
            else next(
                (
                    each
                    for each in argument.names
                    if each in own
                    and _takes(own[each]) == _takes(argument)
                    and (own[each].type == "path") == (argument.type == "path")
                ),
                None,
            )
        )
        if option is None:
            if name in typed:
                return None
            continue
        spelled = _spelled(option, own[option], value)
        if spelled is None:
            return None
        words += spelled
    parsed = parse_flags([*words, "--", *texts, *paths], spec, cmd_name, cwd)
    if option_error(cmd_name, parsed) is not None or not _same_operands(
        parsed, texts, paths
    ):
        return None
    return replace(parsed, paths=list(paths))


def _same_operands(
    parsed: ParsedCommand, texts: Sequence[str], paths: Sequence[PathSpec]
) -> bool:
    """Whether a parse read these words as its texts and its paths.

    Args:
        parsed (ParsedCommand): the parse.
        texts (Sequence[str]): the texts.
        paths (Sequence[PathSpec]): the paths.
    """
    return parsed.texts == list(texts) and [
        path.virtual for path in parsed.paths
    ] == [path.virtual for path in paths]


def _named_paths(
    paths: Sequence[str | PathSpec], flags: Mapping[str, FlagValue]
) -> tuple[set[int], int]:
    """Classified paths by identity. The parser replaces each literal dash
    with its stdin sentinel, so account for those words by count instead.

    Args:
        paths (Sequence[str | PathSpec]): the input words or parsed operands.
        flags (Mapping[str, FlagValue]): the parsed options, if any.
    """
    values = [
        item
        for value in flags.values()
        for item in (value if isinstance(value, list) else [value])
    ]
    named = set()
    dashes = 0
    for path in (*paths, *values):
        if isinstance(path, PathSpec):
            if path.raw_path == "-":
                dashes += 1
            else:
                named.add(id(path))
    return named, dashes


def read_alike(
    cmd_name: str,
    parts: Sequence[str | PathSpec],
    shared: ParsedCommand,
    mounts: Iterable[MountEntry],
    cwd: str,
) -> tuple[bytes, int] | bool:
    """Whether a line means one thing to the builtin's grammar and to each
    mount that registers its own: the same words are its paths and its texts,
    and they are the words the line was admitted with as paths. A mount that
    lacks an option the line uses refuses it, as it does a line of its own.

    Args:
        cmd_name (str): the builtin's name.
        parts (Sequence[str | PathSpec]): the line's words, name first.
        shared (ParsedCommand): the line as the builtin's grammar reads it.
        mounts (Iterable[MountEntry]): the mounts it reaches.
        cwd (str): the working directory.
    """
    admitted = _named_paths(parts[1:], {})
    if _named_paths(shared.paths, shared.flag_kwargs) != admitted:
        return False
    for mount in mounts:
        spec = mount.own_grammar(cmd_name)
        if spec is None:
            continue
        # A private grammar without a file operand cannot take any part
        # of this read, regardless of which options it understands.
        if shared.paths and not any(
            arg.type == "path" and not arg.names[0].startswith("-")
            for arg in spec.arguments
        ):
            return False
        own = parse_flags(parts[1:], spec, cmd_name, cwd)
        refusal = option_error(cmd_name, own)
        if refusal is not None:
            return refusal
        if _named_paths(
            own.paths, own.flag_kwargs
        ) != admitted or not _same_operands(own, shared.texts, shared.paths):
            return False
    return True


def shared_reading(
    cmd_name: str, parts: Sequence[str | PathSpec], cwd: str
) -> ParsedCommand | None:
    """The line as the builtin's grammar reads it, None where it refuses it or
    asks for its help or version, which no mount answers.

    Args:
        cmd_name (str): the builtin's name.
        parts (Sequence[str | PathSpec]): the line's words, name first.
        cwd (str): the working directory.
    """
    spec = registered_spec(cmd_name, SPECS[cmd_name])
    argv = [part if isinstance(part, str) else part.virtual for part in parts]
    if standard_request(cmd_name, spec, argv[1:]) is not None:
        return None
    parsed = parse_flags(parts[1:], spec, cmd_name, cwd)
    return None if option_error(cmd_name, parsed) is not None else parsed

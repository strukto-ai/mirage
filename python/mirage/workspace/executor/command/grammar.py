from collections.abc import Iterable, Mapping, Sequence
from dataclasses import replace
from typing import Literal

from mirage.commands.spec import SPECS, flag_kwarg_name
from mirage.commands.spec.builtins import registered_spec
from mirage.commands.spec.flag_view import flag_occurrences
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
    """
    declared = {
        flag_kwarg_name(name): argument
        for name, argument in _options(SPECS[cmd_name]).items()
    }
    own = _options(spec)
    typed = {name for name, _ in flag_occurrences(flags)}
    words: list[str | PathSpec] = []
    for name, value in flags.items():
        if value is None or value is False:
            continue
        argument = declared.get(name)
        option = (
            None
            if argument is None
            else next(
                (
                    each
                    for each in argument.names
                    if each in own and _takes(own[each]) == _takes(argument)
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


def _named_paths(parsed: ParsedCommand) -> set[int]:
    """The words a parse read as paths, an option's value among them, each by
    identity.

    Args:
        parsed (ParsedCommand): the parse.
    """
    values = [
        item
        for value in parsed.flag_kwargs.values()
        for item in (value if isinstance(value, list) else [value])
    ]
    return {
        id(path)
        for path in (*parsed.paths, *values)
        if isinstance(path, PathSpec)
    }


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
    admitted = {id(part) for part in parts[1:] if isinstance(part, PathSpec)}
    if _named_paths(shared) != admitted:
        return False
    for mount in mounts:
        spec = mount.own_grammar(cmd_name)
        if spec is None:
            continue
        own = parse_flags(parts[1:], spec, cmd_name, cwd)
        refusal = option_error(cmd_name, own)
        if refusal is not None:
            return refusal
        if not _same_operands(own, shared.texts, shared.paths):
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

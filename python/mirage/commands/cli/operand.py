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

import json
import math
from collections.abc import Sequence

from mirage.commands.cli.types import FlagInput, FlagKind
from mirage.commands.spec.constants import flag_kwarg_name
from mirage.commands.spec.flag_view import FlagView
from mirage.errors.constants import MISS_ERRORS
from mirage.errors.fs import fs_strerror
from mirage.shell.bytes import lossy_text
from mirage.types import JsonValue, PathSpec
from mirage.workspace.files import Files


def first_text(texts: list[str], label: str) -> str:
    """The command's first operand, refused when absent or empty.

    Args:
        texts (list[str]): positional operands as typed.
        label (str): what the operand is, for the message.
    """
    if not texts or not texts[0]:
        raise ValueError(f"{label} is required")
    return texts[0]


# The largest integer a double holds exactly; JSON.parse rounds past it.
MAX_SAFE_INTEGER = 2**53 - 1


def _whole(digits: str) -> int:
    """Read a whole number, refusing one too large for a double, which
    JSON.parse reads as Infinity.

    Args:
        digits (str): the number's digits.
    """
    _finite(digits)
    value = int(digits)
    if abs(value) > MAX_SAFE_INTEGER:
        raise ValueError(f"{digits} is past the largest safe integer")
    return value


def _finite(constant: str) -> float | int:
    """Refuse ``NaN``, ``Infinity`` and a number too large for a double,
    which JSON cannot carry, and a whole number past ``MAX_SAFE_INTEGER``,
    which JSON.parse rounds; read a whole number as an int, as JSON.parse
    does, and any other as a float.

    Args:
        constant (str): the constant or number the parser met.
    """
    value = float(constant)
    if not math.isfinite(value):
        raise ValueError(f"{constant} is not a finite number")
    if value.is_integer():
        if abs(value) > MAX_SAFE_INTEGER:
            raise ValueError(f"{constant} is past the largest safe integer")
        return int(value)
    return value


def json_object(texts: list[str]) -> dict[str, JsonValue]:
    """The one JSON object a leaf takes as its operand; ``{}`` without one.

    Args:
        texts (list[str]): positional operands as typed.

    Raises:
        ValueError: more than one operand, invalid JSON, or JSON that is
            not an object; the message is the reason alone.
    """
    if len(texts) > 1:
        raise ValueError("takes one JSON object")
    value = _json_value(texts[0]) if texts else {}
    if not isinstance(value, dict):
        raise ValueError("JSON must be an object")
    return value


def _json_value(text: str) -> JsonValue:
    """Read one JSON text under the rules ``_finite`` and ``_whole`` set.

    Args:
        text (str): the JSON text.

    Raises:
        ValueError: ``invalid JSON``, whatever the parser's reason.
    """
    try:
        value: JsonValue = json.loads(
            lossy_text(text),
            parse_constant=_finite,
            parse_float=_finite,
            parse_int=_whole,
        )
    except (ValueError, RecursionError):
        # The parser's own wording differs by host, so neither host prints it.
        raise ValueError("invalid JSON") from None
    return value


def _flag_value(kind: FlagKind, text: str) -> JsonValue:
    """One option value as the JSON value its kind reads it as. JSON holds
    text, so a byte that is not UTF-8 is U+FFFD there.

    Args:
        kind (FlagKind): how the option reads its text.
        text (str): the value as typed.
    """
    if kind == "int":
        return _whole(text)
    if kind == "float":
        return _finite(text)
    if kind == "json":
        return _json_value(text)
    if kind == "bool":
        return text == "true"
    return lossy_text(text)


def flag_object(
    inputs: Sequence[FlagInput], flags: FlagView, texts: list[str]
) -> dict[str, JsonValue]:
    """The object a flag-mode leaf's options describe, keyed as its
    schema spells each property; an option left out sets nothing.

    A boolean is true by its option and false by its ``--no-`` option,
    the last one typed winning, or reads ``true`` or ``false`` where it
    has no ``--no-`` option; a repeated option is a list, but typed once
    it sends its value alone where its schema also takes one value, and
    its ``--no-`` option alone sends it empty.

    Args:
        inputs (Sequence[FlagInput]): the leaf's options.
        flags (FlagView): the parsed options, bound to the leaf's spec.
        texts (list[str]): positional operands, which a leaf refuses.

    Raises:
        ValueError: an operand, a required boolean or list given neither
            way, or a value its kind cannot read; the message is the
            reason alone.
    """
    if texts:
        raise ValueError(f"unrecognized arguments: {' '.join(texts)}")
    arguments: dict[str, JsonValue] = {}
    for flag in inputs:
        dest = flag_kwarg_name(flag.option)
        if flag.kind == "file":
            paths: list[JsonValue] = [
                path.virtual for path in flags.as_paths(dest)
            ]
            if paths:
                arguments[flag.key] = paths if flag.many else paths[-1]
            continue
        if flag.negation is not None and not flag.many:
            typed = flags.occurrences(dest, flag_kwarg_name(flag.negation))
            if typed:
                arguments[flag.key] = typed[-1][0] == dest
            elif flag.required:
                raise ValueError(
                    f"option '{flag.option}' or '{flag.negation}' is required"
                )
            continue
        words = flags.as_list(dest)
        if not words:
            if flag.negation is None:
                continue
            if flags.as_bool(flag_kwarg_name(flag.negation)):
                arguments[flag.key] = []
            elif flag.required:
                raise ValueError(
                    f"option '{flag.option}' or '{flag.negation}' is required"
                )
            continue
        try:
            values = [_flag_value(flag.kind, word) for word in words]
        except ValueError as error:
            raise ValueError(f"{flag.option}: {error}") from None
        emptied = flag.negation is not None and flags.as_bool(
            flag_kwarg_name(flag.negation)
        )
        listed = flag.many and not (
            flag.bare_when_one and len(values) == 1 and not emptied
        )
        arguments[flag.key] = values if listed else values[-1]
    return arguments


async def read_operand(
    vfs: Files | None, path: PathSpec, flag: str, label: str = "read"
) -> bytes:
    """Read the workspace file a flag names.

    An account CLI has no mount of its own, so a file on its line is an
    unrelated workspace file, read through the session's files.

    Args:
        vfs (Files | None): the session's files, None outside a workspace.
        path (PathSpec): the flag's value, resolved against the cwd.
        flag (str): the flag as typed, for the message.
        label (str): the action a missing file's message names.

    Raises:
        ValueError: there is no workspace, or the path does not exist.
    """
    if vfs is None:
        raise ValueError(f"{flag} needs a workspace to read files from")
    try:
        return await vfs.read(path)
    except (FileNotFoundError, NotADirectoryError) as exc:
        raise ValueError(
            f"{label} {path.virtual}: {fs_strerror(exc)}"
        ) from None


async def ensure_dir(vfs: Files, path: PathSpec) -> None:
    """Create a directory and every missing directory above it.

    Written out rather than delegated to ``mkdir -p`` because the
    parents flag is a per-backend capability: the ops factory only wires
    ``parents=True`` for backends that declare it, so a plain ``mkdir``
    of ``a/b`` fails on the rest.

    Args:
        vfs (Files): the session's files.
        path (PathSpec): absolute virtual path of the directory.
    """
    missing: list[PathSpec] = []
    current = path
    while current.virtual != "/":
        try:
            await vfs.stat(current)
            break
        except MISS_ERRORS:
            missing.append(current)
            current = current.parent
    for target in reversed(missing):
        try:
            await vfs.mkdir(target)
        except FileExistsError:
            # A parallel download fans out over files that share parents,
            # so two workers can read the same parent as missing and then
            # both create it. EEXIST here says the directory is present,
            # which is what the caller asked for; raising would fail the
            # whole gather over a race that already succeeded.
            continue

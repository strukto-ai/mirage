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

from dataclasses import dataclass, field

from mirage.commands.spec.builtin_specs import SPECS
from mirage.commands.spec.compile import CompiledSpec
from mirage.commands.spec.constants import (
    FLOAT_VALUE,
    INT_VALUE,
    WORD_CHOICE_OPTIONS,
)
from mirage.commands.spec.types import Argument, CommandSpec
from mirage.commands.spec.word_choice import (
    WordChoices,
    WordMatch,
    match_word,
    value_classes,
)


def _word_choice_arguments() -> tuple[Argument, ...]:
    """The builtin ``Argument`` objects whose choices are word choices.

    WORD_CHOICE_OPTIONS names them as (command, spelling) pairs
    because that is how the measurement reads; this resolves each pair
    to the one object the builtin spec declares, so ``word_choice_dests``
    can test ``is`` rather than compare strings. A pair that names no
    option is a rotted entry and fails loudly here, at import.
    """
    found: list[Argument] = []
    for name, spelling in sorted(WORD_CHOICE_OPTIONS):
        options = [o for o in SPECS[name].arguments if spelling in o.names]
        if not options:
            raise ValueError(
                f"WORD_CHOICE_OPTIONS names {name} "
                f"{spelling}, which that spec does not declare"
            )
        found.extend(options)
    return tuple(found)


_WORD_CHOICE_ARGUMENTS = _word_choice_arguments()


def word_choice_dests(spec: CommandSpec) -> frozenset[str]:
    """Which of this spec's choice sets GNU matches as word choices.

    Decided by ``Argument`` identity, not by the command's name: a mount
    may register its own `tee` (commands/registry.py), and a name is not
    an identity. Identity is also the only signal that survives
    registration, which parses an enriched COPY of the spec (config.py
    appends --help/--version, once per backend), while every declared
    Argument stays the same object.

    Read off the spec rather than kept on its CompiledSpec, as the
    TypeScript twin reads it: the tables describe the grammar, and
    whether a choice set is tee's is a fact about which Argument objects
    the spec holds.

    Args:
        spec (CommandSpec): the grammar being parsed.
    """
    return frozenset(
        next((name for name in o.names if name.startswith("--")), o.names[0])
        for o in spec.arguments
        if o.choices and any(o is table for table in _WORD_CHOICE_ARGUMENTS)
    )


@dataclass(slots=True)
class Refusals:
    """The values the per-value checks refused, in the order read.

    ``kinds`` is the scan's shared ``option_error_kinds`` tape: every
    refusal also drops its tag (``int``, ``float``, ``value``) there,
    beside the scan's own tags, so the reporter can tell which list holds
    the FIRST refusal on the line, the one GNU stops at. ``tape`` is the
    flags' occurrence tape and ``at`` how many entries it held when each
    refusal was made.
    """

    kinds: list[str]
    tape: list[tuple[str, str | bool | int]] = field(default_factory=list)
    at: list[int] = field(default_factory=list)
    ints: list[tuple[str, str]] = field(default_factory=list)
    floats: list[tuple[str, str]] = field(default_factory=list)
    values: list[tuple[str, str, WordChoices]] = field(default_factory=list)
    ambiguous_values: list[tuple[str, str, WordChoices]] = field(
        default_factory=list
    )

    def refuse(self, kind: str) -> None:
        """Tag one refusal and keep how far the tape got.

        Args:
            kind (str): the refusal's tag.
        """
        self.at.append(len(self.tape))
        self.kinds.append(kind)


def check_value(
    refusals: Refusals,
    cs: CompiledSpec,
    word_choice_dests: frozenset[str],
    dest: str,
    value: str,
) -> str:
    """Run one value through its dest's int, float and choices checks.

    Int-typed values are refused before choices, argparse's order (type
    conversion runs before the choices test), and one value is refused
    once: a non-numeric value on an int option that also declares
    choices reports the conversion failure, not the choice list.

    A declared ``choices`` set compares the WHOLE word, argparse's rule,
    unless the option declaring it is one of the word-choice tables the
    parser owns, in which case an unambiguous prefix resolves
    to its candidate. The resolved word is what the caller stores, so a
    command reads `none` where the line typed `non` and never learns the
    difference. Which sets those are was settled by ``compile_spec``, by
    ``Argument`` identity rather than by the command's name, so a
    registered command that borrows the name `tee` still compares the
    whole word. ``word_choice_dests`` settled which they are.

    Args:
        refusals (Refusals): the lists to report into.
        cs (CompiledSpec): compiled spec tables.
        word_choice_dests (frozenset[str]): this spec's word-choice sets,
            from word_choice_dests.
        dest (str): the value's dest.
        value (str): the raw value.

    Returns:
        str: the value to store -- the canonical candidate when an
            word-choice prefix resolved, otherwise the value as typed.
    """
    if dest in cs.int_dests and not INT_VALUE.match(value):
        refusals.ints.append((dest, value))
        refusals.refuse("int")
        return value
    if dest in cs.float_dests and not FLOAT_VALUE.match(value):
        refusals.floats.append((dest, value))
        refusals.refuse("float")
        return value
    allowed = cs.choices_by_dest.get(dest)
    if allowed is None:
        return value
    if dest in word_choice_dests:
        match = match_word(value, allowed)
        if isinstance(match, WordMatch):
            return match.word
        if match.kind == "ambiguous":
            refusals.ambiguous_values.append((dest, value, allowed))
            refusals.refuse("ambiguous_value")
            return value
        refusals.values.append((dest, value, allowed))
        refusals.refuse("value")
        return value
    for group in value_classes(allowed):
        if value in group:
            return group[0]
    refusals.values.append((dest, value, allowed))
    refusals.refuse("value")
    return value

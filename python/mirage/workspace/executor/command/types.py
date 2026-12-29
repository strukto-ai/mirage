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

import asyncio
from collections.abc import Awaitable, Sequence
from dataclasses import dataclass, field
from typing import NamedTuple, Protocol, TypedDict, Unpack

from mirage.commands.spec.types import FlagValue
from mirage.commands.spec.word_choice import WordChoices
from mirage.execution.job import JobTable
from mirage.execution.line.handle import LineHandle
from mirage.io import IOResult
from mirage.io.types import ByteSource
from mirage.policy.types import CommandRead, CommandWord, Grammar, HandOff
from mirage.shell.call_stack import CallStack
from mirage.shell.console import JobConsole
from mirage.shell.types import Redirect, TSNodeLike
from mirage.types import PathSpec
from mirage.workspace.evaluation import EvaluationContext
from mirage.workspace.types import ExecutionNode


class ExecuteNodeOpts(TypedDict, total=False):
    """What a caller overrides for the subtree it runs; a key left out
    keeps the walker's own value, a key given as None sets none.

    Args:
        line_handle (LineHandle): the line the subtree runs in.
        sink (JobConsole | None): where the subtree writes as it runs.
        cancel (asyncio.Event | None): the event that aborts it.
        handed (HandOff | None): the hand-off it runs on.
        job_table (JobTable): the job list it and the lines it runs use.
        ends_shell (bool): the subtree is the whole of a child shell,
            which runs its EXIT action when it ends.
        own_diagnostics (bool): whether it flushes its own diagnostics.
        redirects (Sequence[Redirect]): the redirects it runs under after
            any its node holds (``PipelineStages.redirects``).
    """

    line_handle: LineHandle
    sink: JobConsole | None
    cancel: asyncio.Event | None
    handed: HandOff | None
    job_table: JobTable
    ends_shell: bool
    own_diagnostics: bool
    redirects: Sequence[Redirect]


class ExecuteNodeFn(Protocol):
    """The executor's statement runner, re-entered for function bodies.

    ``handle_command`` receives it from the node dispatcher so a shell
    function can execute each statement of its body through the full
    executor without a circular import.
    """

    def __call__(
        self,
        node: TSNodeLike,
        context: EvaluationContext,
        stdin: ByteSource | None,
        call_stack: CallStack,
        **opts: Unpack[ExecuteNodeOpts],
    ) -> Awaitable[tuple[ByteSource | None, IOResult, ExecutionNode]]: ...


@dataclass(slots=True)
class ProgramInput:
    """Options and stdin as a custom search reads them before lowering."""

    flags: dict[str, FlagValue]
    stdin: bytes | None = None


@dataclass(frozen=True, slots=True, kw_only=True)
class ParsedCommand:
    """Classified operands, resolved flags and option errors in scan order."""

    paths: list[PathSpec]
    texts: list[str]
    flag_kwargs: dict[str, FlagValue]
    before_program: ProgramInput | None = None
    invalid_options: list[str] = field(default_factory=list)
    ambiguous_options: list[tuple[str, tuple[str, ...]]] = field(
        default_factory=list
    )
    option_error_kinds: list[str] = field(default_factory=list)
    needs_value_options: list[str] = field(default_factory=list)
    # The two wordings GNU picks between for a refused choice value, in
    # scan order: `invalid argument` for a value that matches no
    # candidate, `ambiguous argument` for one that prefixes candidates
    # spanning two or more values. option_error_kinds orders them
    # against each other and against every other refusal on the line.
    invalid_value_options: list[tuple[str, str, WordChoices]] = field(
        default_factory=list
    )
    ambiguous_value_options: list[tuple[str, str, WordChoices]] = field(
        default_factory=list
    )
    invalid_int_options: list[tuple[str, str]] = field(default_factory=list)
    invalid_float_options: list[tuple[str, str]] = field(default_factory=list)
    missing_required_options: list[str] = field(default_factory=list)
    old_option_needs_value: str | None = None
    old_option_refusal: str | None = None
    # The parse's ``refused_at``: how many tape entries precede each of
    # its refusals, for a program whose own option loop reads them first.
    refused_at: Sequence[int] = ()
    # Only a CLI reads these two: the display names of required operand
    # slots the line left empty, and the dests it actually typed in scan
    # order. Both feed a usage line rendered in another program's
    # dialect, which is why they carry names and order at all.
    missing_required_operands: Sequence[str] = ()
    typed_dests: Sequence[str] = ()
    builtin: bool = False
    env_dests: Sequence[str] = ()


class LineReading(NamedTuple):
    """One command read once, as its grammar reads it: every view a
    policy gets of the line comes from here.

    Args:
        words (tuple[CommandWord, ...]): one per word after the name, in
            argv order, each with its kind, the option it belongs to and
            the path it names.
        supplied (tuple[PathSpec, ...]): PATH option values no word
            typed, which a default or the environment supplied.
        tokens (tuple[str, ...]): the line as an admission pattern reads
            it: a tree's verb path and leaf words, else the raw words.
        program (tuple[str, ...]): the program the line runs: the name
            and a tree's verb path.
        read (CommandRead | None): the line as its grammar reads it, the
            facts a rule pattern is compared on; None for a command no
            spec describes or a line its spec refuses.
        grammar (Grammar | None): the grammar that read it; None with
            ``read``.
    """

    words: tuple[CommandWord, ...]
    supplied: tuple[PathSpec, ...]
    tokens: tuple[str, ...]
    program: tuple[str, ...]
    read: CommandRead | None = None
    grammar: Grammar | None = None

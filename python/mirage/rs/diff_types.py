from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Literal

from mirage.io.types import ByteSource

PairOutcome = Literal["equal", "different"]
InputFactory = Callable[[], Awaitable[ByteSource]]


DiffMode = Literal[
    "normal", "unified", "ed", "context", "rcs", "sides", "merged"
]


@dataclass(frozen=True, slots=True)
class DiffOptions:
    """One pair's comparison and output, as the diff engine reads them;
    each pattern, width and format is spelled one character per byte. A
    merged output writes its old, new and unchanged lines by
    ``line_formats`` and its old, new, unchanged and changed groups by
    ``group_formats``. ``minimal`` (``-d``) searches every line of a
    large pair against every other."""

    mode: DiffMode = "normal"
    context: int = 3
    ignore_case: bool = False
    ignore_all_space: bool = False
    ignore_space_change: bool = False
    ignore_tab_expansion: bool = False
    ignore_trailing_space: bool = False
    strip_trailing_cr: bool = False
    ignore_blank_lines: bool = False
    ignore_lines: tuple[str, ...] = ()
    function_lines: tuple[str, ...] = ()
    show_c_function: bool = False
    expand_tabs: bool = False
    initial_tab: bool = False
    widths: tuple[str, ...] = ()
    suppress_common: bool = False
    left_column: bool = False
    text: bool = False
    brief: bool = False
    minimal: bool = False
    utf8: bool = False
    old_label: str = "a"
    new_label: str = "b"
    old_header: str = ""
    new_header: str = ""
    tab_size: int = 8
    line_formats: tuple[str, str, str] = ("%l\n", "%l\n", "%l\n")
    group_formats: tuple[str, str, str, str] = ("%<", "%>", "%=", "%<%>")


@dataclass(frozen=True, slots=True)
class PairResult:
    """What comparing two inputs found.

    Args:
        outcome (PairOutcome): whether they differ.
        output (tuple[ByteSource, ...]): what the comparison prints.
        status (Literal[0, 1, 2]): diff's exit status for them.
        stderr (tuple[bytes, ...]): what it says on standard error.
        binary (bool): either is binary, and no line of them is shown.
    """

    outcome: PairOutcome
    output: tuple[ByteSource, ...]
    status: Literal[0, 1, 2]
    stderr: tuple[bytes, ...]
    binary: bool = False

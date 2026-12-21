from dataclasses import dataclass


@dataclass(slots=True)
class TailRead:
    """Whether a read error ends the command at the current input."""

    ends: bool


@dataclass(frozen=True, slots=True)
class TailCounts:
    """``-n``/``-c`` split by the end they count from.

    A leading ``+`` counts forward from the start, 1-indexed, so ``+0``
    and ``+1`` both mean the whole input; any other spelling counts back
    from the end.

    Args:
        lines (int | None): lines kept from the end.
        from_line (int | None): the line printing starts at.
        byte_count (int | None): bytes kept from the end.
        from_byte (int | None): the byte printing starts at.
        terminator (int): the byte that ends a line, NUL under ``-z``.
    """

    lines: int | None = None
    from_line: int | None = None
    byte_count: int | None = None
    from_byte: int | None = None
    terminator: int = 10


@dataclass(frozen=True, slots=True)
class TailFlags:
    """The tail flag bag, parsed once.

    Args:
        counts (TailCounts): ``-n``/``-c`` and their ``+N`` forms.
        quiet (bool): ``-q``; never print headers.
        verbose (bool): ``-v``; always print headers.
        follow (bool): ``-f``/``--follow``; keep reading as the file
            grows.
        follow_name (bool): ``--follow=name``/``-F``; a file that goes
            away is reported, and picked up again under ``--retry``.
        retry (bool): ``--retry``/``-F``; keep trying a file that is
            missing or vanishes.
        interval (float): ``-s``; seconds between polls.
        pid (int | None): ``--pid``; a follow ends once this process is
            gone, and 0 names none.
    """

    counts: TailCounts
    quiet: bool = False
    verbose: bool = False
    follow: bool = False
    follow_name: bool = False
    retry: bool = False
    interval: float = 1.0
    pid: int | None = None

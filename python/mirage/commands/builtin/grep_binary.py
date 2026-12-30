from mirage.commands.builtin.types import GrepFlags


def group_line(f: GrepFlags) -> bytes:
    """The line grep prints between two context groups, or nothing.

    GNU separates groups once -A, -B or -C is given, zero included and
    under -o too (grep 3.11: `grep -A0` prints `--` between two lines
    that are not neighbours); -c, -l, -L and -q print no lines.

    Args:
        f (GrepFlags): parsed flags.
    """
    if f.count_only or f.files_only or f.files_without_match or f.quiet:
        return b""
    if f.group_separator is None or (
        f.after_context is None and f.before_context is None
    ):
        return b""
    return f.group_separator + b"\n"

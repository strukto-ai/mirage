import pytest

from mirage.commands.builtin.generic.grep import parse_flags
from mirage.commands.builtin.grep_binary import group_line
from mirage.commands.spec import SPECS
from mirage.commands.spec.flag_view import FlagView


def _flags(**flags):
    return parse_flags(FlagView(flags, spec=SPECS["grep"]), False)


@pytest.mark.parametrize(
    "flags, line",
    [
        ({}, b""),
        ({"after_context": "0"}, b"--\n"),
        ({"context": "1", "group_separator": "=="}, b"==\n"),
        ({"context": "1", "no_group_separator": True}, b""),
        ({"context": "1", "count": True}, b""),
    ],
)
def test_groups_are_separated_only_where_lines_print_with_context(flags, line):
    # grep 3.11: -A0 still separates groups; -c prints no lines to separate.
    assert group_line(_flags(**flags)) == line

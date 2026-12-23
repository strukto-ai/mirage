import re

import pytest

from mirage.commands.builtin.generic.grep import parse_flags
from mirage.commands.builtin.grep_pushdown import compiled_hints, search_terms
from mirage.commands.builtin.grep_stream import open_grep, stream_config
from mirage.commands.spec import SPECS
from mirage.commands.spec.flag_view import FlagView


def test_short_alternative_prevents_filtering() -> None:
    assert search_terms((b"long", b"ab")) is None
    assert search_terms((b"long", b"abc")) == ("long", "abc")


@pytest.mark.parametrize(
    "pattern, flags, w, i, expected",
    [
        ("ada\nbob", 0, True, False, (("ada", "bob"), True)),
        ("conn.*refused", 0, False, False, (("refused",), False)),
        ("Conn.*TOMORROW", re.I, False, True, (("tomorrow",), False)),
        ("Conn.*REFUSED", re.I, False, True, None),
        ("a.b", 0, False, False, None),
        ("café", re.I, True, True, None),
        ("ada", re.I, True, True, (("ada",), True)),
        ("sun", re.I, True, True, None),
        ("sun", re.I | re.ASCII, True, True, (("sun",), True)),
        ("tie", re.I, True, True, None),
        ("TIE", re.I, True, True, None),
        ("ada\ntie", re.I, True, True, None),
        ("tie", 0, True, False, (("tie",), True)),
        ("tie", re.I | re.ASCII, True, True, (("tie",), True)),
    ],
)
def test_containing_hints_only_include_safe_terms(
    pattern, flags, w, i, expected
):
    view = FlagView(
        dict(extended_regexp=True, word_regexp=w, ignore_case=i),
        spec=SPECS["grep"],
    )
    config = stream_config(
        parse_flags(view, False),
        pattern,
        not flags & re.ASCII,
        lookup="containing",
    )
    stream, _ = open_grep(config)
    try:
        hint = compiled_hints(stream).containing
        assert (
            None if hint is None else (hint.texts, hint.whole_word)
        ) == expected
    finally:
        stream.close()

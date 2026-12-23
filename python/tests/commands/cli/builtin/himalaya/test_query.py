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

import pytest

from mirage.commands.cli.builtin.himalaya.query import (
    QueryError,
    Sorter,
    page_slice,
    page_window,
    parse_query,
    sort_headers,
    uid_budget,
)


def criteria(source: str) -> str:
    return parse_query(source).criteria


def test_empty_query_matches_everything():
    query = parse_query("")
    assert query.criteria == "ALL"
    assert query.sorters == ()


def test_text_conditions_become_quoted_imap_keys():
    assert criteria("from alice") == 'FROM "alice"'
    assert criteria("to bob") == 'TO "bob"'
    assert criteria("subject invoice") == 'SUBJECT "invoice"'
    assert criteria("body refund") == 'BODY "refund"'


def test_and_is_implicit_juxtaposition_and_or_is_prefix():
    assert criteria("from alice and to bob") == '(FROM "alice" TO "bob")'
    assert criteria("from alice or to bob") == 'OR FROM "alice" TO "bob"'


def test_and_binds_tighter_than_or():
    assert criteria("from a and to b or subject c") == (
        'OR (FROM "a" TO "b") SUBJECT "c"'
    )


def test_parentheses_regroup():
    assert criteria("from a and (to b or subject c)") == (
        '(FROM "a" OR TO "b" SUBJECT "c")'
    )


def test_not_negates_the_next_condition():
    assert criteria("not flag seen") == "NOT SEEN"


def test_flags_map_to_imap_keywords():
    assert criteria("flag answered") == "ANSWERED"
    assert criteria("flag DRAFT") == "DRAFT"


def test_an_unknown_flag_is_a_keyword_search():
    assert criteria("flag nope") == "KEYWORD nope"


def test_date_condition_is_an_exact_day():
    assert criteria("date 2026-02-03") == "SENTON 03-Feb-2026"


def test_upstream_has_no_before_condition():
    with pytest.raises(QueryError, match="found 'e' expected `body`"):
        parse_query("before 2026-02-03")


def test_after_is_strictly_greater_so_it_asks_for_the_next_day():
    # IMAP SENTSINCE is inclusive; himalaya's `after` is not.
    assert criteria("after 2026-01-01") == "SENTSINCE 02-Jan-2026"


def test_dates_search_the_header_not_the_received_at_timestamp():
    # ON/BEFORE/SINCE would match the mailbox internal date, which is
    # the wrong day for imported or delayed mail.
    for source in ("date 2026-02-03", "after 2026-02-03"):
        assert criteria(source).startswith("SENT")


def test_bad_date_is_a_query_error():
    with pytest.raises(QueryError, match="date format after `date`"):
        parse_query("date 2026-13-40")


def test_quoted_pattern_keeps_spaces_and_defuses_keywords():
    assert criteria('subject "and or not"') == 'SUBJECT "and or not"'


def test_quotes_inside_a_pattern_are_escaped_for_imap():
    assert criteria('subject "say \\"hi\\""') == 'SUBJECT "say \\"hi\\""'


def test_an_unterminated_quote_reads_as_an_unquoted_word():
    assert criteria('subject "open') == 'SUBJECT "\\"open"'


def test_sorters_parse_with_asc_default():
    query = parse_query("order by subject from desc")
    assert query.criteria == "ALL"
    assert query.sorters == (Sorter("subject", False), Sorter("from", True))


def test_filter_and_sort_combine():
    query = parse_query("from alice order by date desc")
    assert query.criteria == 'FROM "alice"'
    assert query.sorters == (Sorter("date", True),)


def test_order_by_without_a_key_keeps_the_default_order():
    assert parse_query("order by").sorters == ()


def test_trailing_tokens_are_rejected():
    with pytest.raises(QueryError, match="expected"):
        parse_query("from alice bogus")


def test_unknown_condition_is_a_query_error():
    with pytest.raises(QueryError, match="found 'e' expected `subject`"):
        parse_query("sender alice")


HEADERS = [
    {
        "uid": "1",
        "subject": "b",
        "date": "Mon, 02 Feb 2026 10:00:00 +0000",
        "from": {"email": "z@x"},
    },
    {
        "uid": "2",
        "subject": "a",
        "date": "Tue, 03 Feb 2026 10:00:00 +0000",
        "from": {"email": "a@x"},
    },
]


def test_no_sorters_orders_by_date_descending():
    assert [h["uid"] for h in sort_headers(HEADERS, ())] == ["2", "1"]


def test_first_sorter_is_the_primary_key():
    ordered = sort_headers(HEADERS, (Sorter("subject", False),))
    assert [h["uid"] for h in ordered] == ["2", "1"]
    ordered = sort_headers(HEADERS, (Sorter("from", True),))
    assert [h["uid"] for h in ordered] == ["1", "2"]


def test_undated_headers_sort_last_rather_than_raising():
    ordered = sort_headers([{"date": "not a date"}, *HEADERS], ())
    assert ordered[-1] == {"date": "not a date"}


def test_a_date_in_an_unknown_zone_sorts_as_utc(new_york_clock):
    headers = [
        {"uid": "1", "date": "Mon, 02 Feb 2026 10:00:00 -0000"},
        {"uid": "2", "date": "Mon, 02 Feb 2026 12:00:00 +0000"},
    ]
    assert [h["uid"] for h in sort_headers(headers, ())] == ["2", "1"]


def test_pages_count_from_one():
    items = [1, 2, 3, 4, 5]
    assert page_slice(items, 1, 2) == [1, 2]
    assert page_slice(items, 3, 2) == [5]
    assert page_slice(items, 9, 2) == []


def test_default_order_only_needs_the_pages_asked_for():
    assert uid_budget(1, 25, (), 200) == 25
    assert uid_budget(3, 25, (), 200) == 75


def test_the_account_window_caps_deep_paging():
    assert uid_budget(40, 25, (), 200) == 200


def test_an_explicit_sort_has_to_consider_the_whole_window():
    assert uid_budget(1, 25, (Sorter("subject", False),), 200) == 200


def test_page_zero_still_costs_one_page():
    assert uid_budget(0, 25, (), 200) == 25


def _message(source: str) -> str:
    with pytest.raises(QueryError) as caught:
        parse_query(source)
    return str(caught.value)


def test_a_report_shows_only_the_failing_line():
    assert _message("subject a\nand\n  zzz qq") == (
        "Error: cannot parse search emails query `subject a\nand\n  zzz qq`\n"
        "   ╭─[ query:3:3 ]\n"
        "   │\n"
        " 3 │   zzz qq\n"
        "   │   ┬  \n"
        "   │   ╰── found 'z' expected space between filters, `and`, `or`, "
        "or end of input\n"
        "───╯\n"
    )


def test_the_gutter_grows_with_the_line_number():
    report = _message("subject a" + "\n" * 10 + "and zzz")
    assert "    ╭─[ query:11:5 ]\n" in report
    assert " 11 │ and zzz\n" in report
    assert report.endswith("\n────╯\n")


def test_a_position_counts_bytes():
    assert "query:1:12 ]" in _message("subject é zz")
    assert _message("subject é and") == (
        "Error: cannot parse search emails query `subject é and`\n"
    )


def test_a_wide_found_character_underlines_its_bytes():
    report = _message("not 日abc")
    assert "   │     ──┬─  \n" in report
    assert "   │       ╰─── found '日' expected" in report


def test_a_label_past_its_line_draws_no_text():
    assert _message("not é") == (
        "Error: cannot parse search emails query `not é`\n"
        "   ╭─[ query:1:5 ]\n"
        "   │\n"
        "   │ \n"
        "───╯\n"
    )


def test_a_keyword_must_be_an_atom():
    assert _message('flag a"b') == 'Invalid IMAP keyword `a"b`'
    assert parse_query("flag custom").criteria == "KEYWORD custom"


def test_a_pattern_with_a_line_break_finds_nothing():
    assert parse_query("subject a\nzzz").criteria == "NOT ALL"


def test_a_mark_on_a_combining_accent_draws_nothing():
    report = _message("subject é x\u0301")
    assert "   │              \n" in report
    assert "   │            ── found 'x' expected" in report


def test_the_margin_counts_a_combining_accent():
    report = _message("not x\u0301 y")
    assert "   │     ┬ \n" in report
    assert "   │     ╰─ found 'x' expected" in report


REPORTS = [
    (
        "subject a\\",
        "Error: cannot parse search emails query `subject a\\`\n"
        "   ╭─[ query:1:11 ]\n"
        "   │\n"
        " 1 │ subject a\\\n"
        "   │           │ \n"
        "   │           ╰─ found end of input expected '\\', ' ', '(', or ')'\n"
        "───╯\n",
    ),
    (
        "subject a\\x",
        "Error: cannot parse search emails query `subject a\\x`\n"
        "   ╭─[ query:1:11 ]\n"
        "   │\n"
        " 1 │ subject a\\x\n"
        "   │           ┬  \n"
        "   │           ╰── found 'x' expected '\\', ' ', '(', or ')'\n"
        "───╯\n",
    ),
    (
        'subject "a\\',
        'Error: cannot parse search emails query `subject "a\\`\n'
        "   ╭─[ query:1:12 ]\n"
        "   │\n"
        ' 1 │ subject "a\\\n'
        "   │            │ \n"
        "   │            ╰─ found end of input expected '\\', '\"', ' ', '(', or ')'\n"
        "───╯\n",
    ),
    (
        'subject "a\\x"',
        'Error: cannot parse search emails query `subject "a\\x"`\n'
        "   ╭─[ query:1:12 ]\n"
        "   │\n"
        ' 1 │ subject "a\\x"\n'
        "   │            ┬  \n"
        "   │            ╰── found 'x' expected '\\', '\"', ' ', '(', or ')'\n"
        "───╯\n",
    ),
    (
        "subject (",
        "Error: cannot parse search emails query `subject (`\n"
        "   ╭─[ query:1:9 ]\n"
        "   │\n"
        " 1 │ subject (\n"
        "   │         ┬  \n"
        "   │         ╰── found '(' expected space after `subject`, or pattern after `subject`\n"
        "───╯\n",
    ),
    (
        "(from a",
        "Error: cannot parse search emails query `(from a`\n"
        "   ╭─[ query:1:8 ]\n"
        "   │\n"
        " 1 │ (from a\n"
        "   │        │ \n"
        "   │        ╰─ found end of input expected backslash, something else, space between filters, `and`, `or`, or nested filter closing ')'\n"
        "───╯\n",
    ),
    (
        "(from a or",
        "Error: cannot parse search emails query `(from a or`\n"
        "   ╭─[ query:1:11 ]\n"
        "   │\n"
        " 1 │ (from a or\n"
        "   │           │ \n"
        "   │           ╰─ found end of input expected space after `or`\n"
        "───╯\n",
    ),
    (
        "(from a or to b",
        "Error: cannot parse search emails query `(from a or to b`\n"
        "   ╭─[ query:1:16 ]\n"
        "   │\n"
        " 1 │ (from a or to b\n"
        "   │                │ \n"
        "   │                ╰─ found end of input expected backslash, something else, space between filters, `and`, `or`, or nested filter closing ')'\n"
        "───╯\n",
    ),
    (
        "from a and",
        "Error: cannot parse search emails query `from a and`\n"
        "   ╭─[ query:1:11 ]\n"
        "   │\n"
        " 1 │ from a and\n"
        "   │           │ \n"
        "   │           ╰─ found end of input expected space after `and`\n"
        "───╯\n",
    ),
    (
        "from a or",
        "Error: cannot parse search emails query `from a or`\n"
        "   ╭─[ query:1:10 ]\n"
        "   │\n"
        " 1 │ from a or\n"
        "   │          │ \n"
        "   │          ╰─ found end of input expected space after `or`\n"
        "───╯\n",
    ),
    (
        "not",
        "Error: cannot parse search emails query `not`\n"
        "   ╭─[ query:1:4 ]\n"
        "   │\n"
        " 1 │ not\n"
        "   │    │ \n"
        "   │    ╰─ found end of input expected space after `not`\n"
        "───╯\n",
    ),
    (
        "not ",
        "Error: cannot parse search emails query `not`\n"
        "   ╭─[ query:1:4 ]\n"
        "   │\n"
        " 1 │ not\n"
        "   │    │ \n"
        "   │    ╰─ found end of input expected space after `not`\n"
        "───╯\n",
    ),
    (
        "order by subject asc x",
        "Error: cannot parse search emails query `subject asc x`\n"
        "   ╭─[ query:1:13 ]\n"
        "   │\n"
        " 1 │ subject asc x\n"
        "   │             ┬  \n"
        "   │             ╰── found 'x' expected space between sorters, `date`, `from`, `to`, or `subject`\n"
        "───╯\n",
    ),
    (
        "order by subject desc x",
        "Error: cannot parse search emails query `subject desc x`\n"
        "   ╭─[ query:1:14 ]\n"
        "   │\n"
        " 1 │ subject desc x\n"
        "   │              ┬  \n"
        "   │              ╰── found 'x' expected space between sorters, `date`, `from`, `to`, or `subject`\n"
        "───╯\n",
    ),
    (
        "order by x",
        "Error: cannot parse search emails query `x`\n"
        "   ╭─[ query:1:1 ]\n"
        "   │\n"
        " 1 │ x\n"
        "   │ ┬  \n"
        "   │ ╰── found 'x' expected `date`, `from`, `to`, `subject`, or end of input\n"
        "───╯\n",
    ),
    (
        "order",
        "Error: cannot parse search emails query `order`\n"
        "   ╭─[ query:1:1 ]\n"
        "   │\n"
        " 1 │ order\n"
        "   │ ┬  \n"
        "   │ ╰── found 'o' expected `not`, `date`, `after`, `from`, `to`, `subject`, `body`, `flag`, or (nested filter)\n"
        "───╯\n",
    ),
    (
        "from a and not",
        "Error: cannot parse search emails query `from a and not`\n"
        "   ╭─[ query:1:15 ]\n"
        "   │\n"
        " 1 │ from a and not\n"
        "   │               │ \n"
        "   │               ╰─ found end of input expected space after `not`\n"
        "───╯\n",
    ),
    (
        "from a or (",
        "Error: cannot parse search emails query `from a or (`\n"
        "   ╭─[ query:1:12 ]\n"
        "   │\n"
        " 1 │ from a or (\n"
        "   │            │ \n"
        "   │            ╰─ found end of input expected `not`, `date`, `after`, `from`, `to`, `subject`, `body`, `flag`, or (nested filter)\n"
        "───╯\n",
    ),
    (
        "flag",
        "Error: cannot parse search emails query `flag`\n"
        "   ╭─[ query:1:5 ]\n"
        "   │\n"
        " 1 │ flag\n"
        "   │     │ \n"
        "   │     ╰─ found end of input expected space after `flag`\n"
        "───╯\n",
    ),
    (
        "subject\ta",
        "Error: cannot parse search emails query `subject\ta`\n"
        "   ╭─[ query:1:8 ]\n"
        "   │\n"
        " 1 │ subject a\n"
        "   │        ┬  \n"
        "   │        ╰── found '\t' expected space after `subject`\n"
        "───╯\n",
    ),
    (
        "subject\t\ta and\tzz",
        "Error: cannot parse search emails query `subject\t\ta and\tzz`\n"
        "   ╭─[ query:1:8 ]\n"
        "   │\n"
        " 1 │ subject     a and  zz\n"
        "   │        ┬     \n"
        "   │        ╰───── found '\t' expected space after `subject`\n"
        "───╯\n",
    ),
    (
        "date",
        "Error: cannot parse search emails query `date`\n"
        "   ╭─[ query:1:5 ]\n"
        "   │\n"
        " 1 │ date\n"
        "   │     │ \n"
        "   │     ╰─ found end of input expected space after `date`\n"
        "───╯\n",
    ),
    (
        "after x",
        "Error: cannot parse search emails query `after x`\n"
        "   ╭─[ query:1:7 ]\n"
        "   │\n"
        " 1 │ after x\n"
        "   │       ┬  \n"
        "   │       ╰── found 'x' expected space after `after`, or pattern after `after`\n"
        "───╯\n",
    ),
    (
        "from a and or",
        "Error: cannot parse search emails query `from a and or`\n"
        "   ╭─[ query:1:12 ]\n"
        "   │\n"
        " 1 │ from a and or\n"
        "   │            ┬  \n"
        "   │            ╰── found 'o' expected space after `and`, `not`, `date`, `after`, `from`, `to`, `subject`, `body`, `flag`, or (nested filter)\n"
        "───╯\n",
    ),
    (
        "from a or or",
        "Error: cannot parse search emails query `from a or or`\n"
        "   ╭─[ query:1:11 ]\n"
        "   │\n"
        " 1 │ from a or or\n"
        "   │           ┬  \n"
        "   │           ╰── found 'o' expected space after `or`, `not`, `date`, `after`, `from`, `to`, `subject`, `body`, `flag`, or (nested filter)\n"
        "───╯\n",
    ),
    (
        "not é\tx y",
        "Error: cannot parse search emails query `not é\tx y`\n"
        "   ╭─[ query:1:5 ]\n"
        "   │\n"
        " 1 │ not é   x y\n"
        "   │     ─┬──  \n"
        "   │      ╰──── found 'é' expected space after `not`, `not`, `date`, `after`, `from`, `to`, `subject`, `body`, `flag`, or (nested filter)\n"
        "───╯\n",
    ),
    (
        "subject a\n\tb\tc zz",
        "Error: cannot parse search emails query `subject a\n"
        "\tb\tc zz`\n"
        "   ╭─[ query:2:6 ]\n"
        "   │\n"
        " 2 │     b  c zz\n"
        "   │          ┬  \n"
        "   │          ╰── found 'z' expected space between filters, `and`, `or`, or end of input\n"
        "───╯\n",
    ),
    (
        'subject "x\\\\" and "y\\"z" or zz',
        'Error: cannot parse search emails query `subject "x\\\\" and "y\\"z" or zz`\n'
        "   ╭─[ query:1:19 ]\n"
        "   │\n"
        ' 1 │ subject "x\\\\" and "y\\"z" or zz\n'
        "   │                   ┬  \n"
        "   │                   ╰── found '\"' expected space after `and`, `not`, `date`, `after`, `from`, `to`, `subject`, `body`, `flag`, or (nested filter)\n"
        "───╯\n",
    ),
]
PARSES = [
    'subject ""',
    "order by subject asc",
    "order by subject from asc to",
    "from a order by",
    "not not flag seen",
    "((from a))",
    "subject a\t\tzz",
    "subject a\r\nzz",
    "order by date desc from",
    "subject 日\t\tzz",
]


# What the real himalaya 2.2.1 printed for `envelope search QUERY`, less the
# second `Error: ` its CLI layer adds and the suggestions after the report:
# escapes, groups left open, a dangling `and`/`or`/`not`, sorters, and tabs,
# which take their width from the character's index in the line.
@pytest.mark.parametrize("source,report", REPORTS, ids=repr)
def test_a_failed_query_reports_like_himalaya(source, report):
    assert _message(source) == report


# Queries the same binary accepted.
@pytest.mark.parametrize("source", PARSES, ids=repr)
def test_a_query_himalaya_accepts_parses(source):
    parse_query(source)


def test_a_page_size_of_zero_takes_the_account_window():
    assert page_window(3, 0, 200) == (1, 200)

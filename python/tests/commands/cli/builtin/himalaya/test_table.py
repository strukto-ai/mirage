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

from mirage.commands.cli.builtin.himalaya.envelopes import envelopes_table
from mirage.commands.cli.builtin.himalaya.table import (
    Cell,
    Row,
    format_size,
    render_table,
    split_line,
)
from mirage.core.email.render import Envelope


def envelope(
    uid: str,
    subject: str,
    sender: tuple[str | None, str],
    date: str,
    size: int,
) -> Envelope:
    name, email = sender
    return {
        "id": uid,
        "message-id": f"m{uid}@example.com",
        "in-reply-to": [],
        "flags": [],
        "subject": subject,
        "from": [{"name": name, "email": email}],
        "to": [{"name": None, "email": "integ@example.com"}],
        "date": date,
        "size": size,
        "has-attachment": None,
    }


# What the real himalaya 2.2.1 printed for `envelope list --json` over four
# messages added to an empty mailbox: a plain sender, a bare address, a
# subject with no space to break at, and double-width CJK text.
ENVELOPES = [
    envelope("4", "hi", ("Dee", "d@example.com"), "2026-02-05T23:59:00Z", 139),
    envelope(
        "3",
        "会議の議事録と次のステップ",
        ("山田太郎", "yamada@example.jp"),
        "2026-02-04T09:15:00-05:00",
        228,
    ),
    envelope(
        "2",
        "https://example.com/a/very/long/path/that/never/breaks",
        (None, "bob@example.com"),
        "2026-02-03T11:30:00+01:00",
        186,
    ),
    envelope(
        "1",
        "Quarterly numbers for the board meeting next week",
        ("Alice Liddell", "alice@example.com"),
        "2026-02-02T10:00:00Z",
        202,
    ),
]

# `mailbox list --counts --json` from the same server, with one long name.
MAILBOXES = [
    ("Inbox", "inbox", 3, 2),
    ("Sent", None, 0, 0),
    ("Trash", "trash", 1, 1),
    ("Archive", None, 1, 0),
    ("Projects/Quarterly reports and other long names", None, 0, 0),
]

# The tables below are the real himalaya's stdout for `envelope list -w N`
# and `mailbox list [--counts] -w N` over that data, byte for byte.
ENVELOPE_TABLES = {
    10: (
        "┌────┬───┬───┬───┬───┬───┐\n"
        "│ ID ┆ … ┆ … ┆ … ┆ … ┆ … │\n"
        "╞════╪═══╪═══╪═══╪═══╪═══╡\n"
        "│ 4  ┆ * ┆ … ┆ … ┆ … ┆ … │\n"
        "│ 3  ┆ * ┆ … ┆ … ┆ … ┆ … │\n"
        "│ 2  ┆ * ┆ … ┆ … ┆ … ┆ … │\n"
        "│ 1  ┆ * ┆ … ┆ … ┆ … ┆ … │\n"
        "└────┴───┴───┴───┴───┴───┘\n"
    ),
    30: (
        "┌────┬────┬────┬────┬────┬───┐\n"
        "│ ID ┆ F… ┆ S… ┆ F… ┆ D… ┆ … │\n"
        "╞════╪════╪════╪════╪════╪═══╡\n"
        "│ 4  ┆ *  ┆ hi ┆ D… ┆ 2… ┆ … │\n"
        "│ 3  ┆ *  ┆ …  ┆ …  ┆ 2… ┆ … │\n"
        "│ 2  ┆ *  ┆ h… ┆ b… ┆ 2… ┆ … │\n"
        "│ 1  ┆ *  ┆ Q… ┆ A… ┆ 2… ┆ … │\n"
        "└────┴────┴────┴────┴────┴───┘\n"
    ),
    40: (
        "┌────┬──────┬──────┬──────┬──────┬─────┐\n"
        "│ ID ┆ FLA… ┆ SUB… ┆ FROM ┆ DATE ┆ SI… │\n"
        "╞════╪══════╪══════╪══════╪══════╪═════╡\n"
        "│ 4  ┆ *    ┆ hi   ┆ Dee  ┆ 202… ┆ 13… │\n"
        "│ 3  ┆ *    ┆ 会…  ┆ 山…  ┆ 202… ┆ 22… │\n"
        "│ 2  ┆ *    ┆ htt… ┆ bob… ┆ 202… ┆ 18… │\n"
        "│ 1  ┆ *    ┆ Qua… ┆ Ali… ┆ 202… ┆ 20… │\n"
        "└────┴──────┴──────┴──────┴──────┴─────┘\n"
    ),
    60: (
        "┌────┬───────┬────────────┬────────────┬───────────┬───────┐\n"
        "│ ID ┆ FLAGS ┆ SUBJECT    ┆ FROM       ┆ DATE      ┆  SIZE │\n"
        "╞════╪═══════╪════════════╪════════════╪═══════════╪═══════╡\n"
        "│ 4  ┆ *     ┆ hi         ┆ Dee        ┆ 2026-02-… ┆ 139 B │\n"
        "│ 3  ┆ *     ┆ 会議の議…  ┆ 山田太郎   ┆ 2026-02-… ┆ 228 B │\n"
        "│ 2  ┆ *     ┆ https://e… ┆ bob@examp… ┆ 2026-02-… ┆ 186 B │\n"
        "│ 1  ┆ *     ┆ Quarterly… ┆ Alice…     ┆ 2026-02-… ┆ 202 B │\n"
        "└────┴───────┴────────────┴────────────┴───────────┴───────┘\n"
    ),
    80: (
        "┌────┬───────┬─────────────────────────┬─────────────────┬─────────────┬───────┐\n"
        "│ ID ┆ FLAGS ┆ SUBJECT                 ┆ FROM            ┆ DATE        ┆  SIZE │\n"
        "╞════╪═══════╪═════════════════════════╪═════════════════╪═════════════╪═══════╡\n"
        "│ 4  ┆ *     ┆ hi                      ┆ Dee             ┆ 2026-02-05… ┆ 139 B │\n"
        "│ 3  ┆ *     ┆ 会議の議事録と次のステ… ┆ 山田太郎        ┆ 2026-02-04… ┆ 228 B │\n"
        "│ 2  ┆ *     ┆ https://example.com/a/… ┆ bob@example.com ┆ 2026-02-03… ┆ 186 B │\n"
        "│ 1  ┆ *     ┆ Quarterly numbers for…  ┆ Alice Liddell   ┆ 2026-02-02… ┆ 202 B │\n"
        "└────┴───────┴─────────────────────────┴─────────────────┴─────────────┴───────┘\n"
    ),
    130: (
        "┌────┬───────┬────────────────────────────────────────────────────────┬─────────────────┬────────────────────────┬───────┐\n"
        "│ ID ┆ FLAGS ┆ SUBJECT                                                ┆ FROM            ┆ DATE                   ┆  SIZE │\n"
        "╞════╪═══════╪════════════════════════════════════════════════════════╪═════════════════╪════════════════════════╪═══════╡\n"
        "│ 4  ┆ *     ┆ hi                                                     ┆ Dee             ┆ 2026-02-05 23:59+00:00 ┆ 139 B │\n"
        "│ 3  ┆ *     ┆ 会議の議事録と次のステップ                             ┆ 山田太郎        ┆ 2026-02-04 09:15-05:00 ┆ 228 B │\n"
        "│ 2  ┆ *     ┆ https://example.com/a/very/long/path/that/never/breaks ┆ bob@example.com ┆ 2026-02-03 11:30+01:00 ┆ 186 B │\n"
        "│ 1  ┆ *     ┆ Quarterly numbers for the board meeting next week      ┆ Alice Liddell   ┆ 2026-02-02 10:00+00:00 ┆ 202 B │\n"
        "└────┴───────┴────────────────────────────────────────────────────────┴─────────────────┴────────────────────────┴───────┘\n"
    ),
    None: (
        "┌────┬───────┬────────────────────────────────────────────────────────┬─────────────────┬────────────────────────┬───────┐\n"
        "│ ID ┆ FLAGS ┆ SUBJECT                                                ┆ FROM            ┆ DATE                   ┆  SIZE │\n"
        "╞════╪═══════╪════════════════════════════════════════════════════════╪═════════════════╪════════════════════════╪═══════╡\n"
        "│ 4  ┆ *     ┆ hi                                                     ┆ Dee             ┆ 2026-02-05 23:59+00:00 ┆ 139 B │\n"
        "│ 3  ┆ *     ┆ 会議の議事録と次のステップ                             ┆ 山田太郎        ┆ 2026-02-04 09:15-05:00 ┆ 228 B │\n"
        "│ 2  ┆ *     ┆ https://example.com/a/very/long/path/that/never/breaks ┆ bob@example.com ┆ 2026-02-03 11:30+01:00 ┆ 186 B │\n"
        "│ 1  ┆ *     ┆ Quarterly numbers for the board meeting next week      ┆ Alice Liddell   ┆ 2026-02-02 10:00+00:00 ┆ 202 B │\n"
        "└────┴───────┴────────────────────────────────────────────────────────┴─────────────────┴────────────────────────┴───────┘\n"
    ),
}

MAILBOX_TABLES = {
    (False, 20): (
        "┌──────┬─────┬─────┐\n"
        "│ ID   ┆ NAM ┆ ROL │\n"
        "│      ┆ E   ┆ E   │\n"
        "╞══════╪═════╪═════╡\n"
        "│ Inb… ┆ In… ┆ in… │\n"
        "│ Sent ┆ Se… ┆     │\n"
        "│ Tra… ┆ Tr… ┆ tr… │\n"
        "│ Arc… ┆ Ar… ┆     │\n"
        "│ Pro… ┆ Pr… ┆     │\n"
        "└──────┴─────┴─────┘\n"
    ),
    (True, 16): (
        "┌───┬───┬───┬───┬───┐\n"
        "│ I ┆ N ┆ R ┆ T ┆ U │\n"
        "│ D ┆ A ┆ O ┆ O ┆ N │\n"
        "│   ┆ M ┆ L ┆ T ┆ R │\n"
        "│   ┆ E ┆ E ┆ A ┆ E │\n"
        "│   ┆   ┆   ┆ L ┆ A │\n"
        "│   ┆   ┆   ┆   ┆ D │\n"
        "╞═══╪═══╪═══╪═══╪═══╡\n"
        "│ … ┆ … ┆ … ┆ 3 ┆ 2 │\n"
        "│ … ┆ … ┆   ┆ 0 ┆ 0 │\n"
        "│ … ┆ … ┆ … ┆ 1 ┆ 1 │\n"
        "│ … ┆ … ┆   ┆ 1 ┆ 0 │\n"
        "│ … ┆ … ┆   ┆ 0 ┆ 0 │\n"
        "└───┴───┴───┴───┴───┘\n"
    ),
    (True, 40): (
        "┌───────┬───────┬───────┬───────┬──────┐\n"
        "│ ID    ┆ NAME  ┆ ROLE  ┆ TOTAL ┆ UNRE │\n"
        "│       ┆       ┆       ┆       ┆ AD   │\n"
        "╞═══════╪═══════╪═══════╪═══════╪══════╡\n"
        "│ Inbox ┆ Inbox ┆ inbox ┆ 3     ┆ 2    │\n"
        "│ Sent  ┆ Sent  ┆       ┆ 0     ┆ 0    │\n"
        "│ Trash ┆ Trash ┆ trash ┆ 1     ┆ 1    │\n"
        "│ Arch… ┆ Arch… ┆       ┆ 1     ┆ 0    │\n"
        "│ Proj… ┆ Proj… ┆       ┆ 0     ┆ 0    │\n"
        "└───────┴───────┴───────┴───────┴──────┘\n"
    ),
    (False, 50): (
        "┌────────────────────┬───────────────────┬───────┐\n"
        "│ ID                 ┆ NAME              ┆ ROLE  │\n"
        "╞════════════════════╪═══════════════════╪═══════╡\n"
        "│ Inbox              ┆ Inbox             ┆ inbox │\n"
        "│ Sent               ┆ Sent              ┆       │\n"
        "│ Trash              ┆ Trash             ┆ trash │\n"
        "│ Archive            ┆ Archive           ┆       │\n"
        "│ Projects/Quarterl… ┆ Projects/Quarter… ┆       │\n"
        "└────────────────────┴───────────────────┴───────┘\n"
    ),
}


@pytest.mark.parametrize("width", list(ENVELOPE_TABLES), ids=str)
def test_envelope_listing_squeezes_like_himalaya(width):
    # 10 leaves no average room past the fitted ID column, 30 and 40 cut
    # every column, 60 and 80 settle some columns at their natural width
    # and split the rest, 130 has room for every column, and None never
    # measures the terminal at all.
    assert envelopes_table(ENVELOPES, False, False, width) == (
        "\n" + ENVELOPE_TABLES[width]
    )


@pytest.mark.parametrize("counts,width", list(MAILBOX_TABLES), ids=str)
def test_mailbox_header_wraps_like_himalaya(counts, width):
    # The header row has no height limit, so a title wider than its column
    # breaks over several lines while the body rows cut to one.
    titles = ["ID", "NAME", "ROLE"] + (["TOTAL", "UNREAD"] if counts else [])
    rows = []
    for name, role, total, unread in MAILBOXES:
        cells = [Cell(name), Cell(name), Cell(role or "")]
        if counts:
            cells += [Cell(str(total)), Cell(str(unread))]
        rows.append(Row(tuple(cells)))
    header = Row(tuple(Cell(title) for title in titles), None)
    assert (
        render_table(header, rows, width) + "\n"
        == (MAILBOX_TABLES[(counts, width)])
    )


def test_split_line_breaks_between_words_and_inside_long_ones():
    assert split_line("Quarterly numbers for the board", 10) == [
        "Quarterly",
        "numbers",
        "for the",
        "board",
    ]
    assert split_line("see https://example.com/long", 12) == [
        "see https://",
        "example.com/",
        "long",
    ]
    assert split_line("x" * 7, 3) == ["xxx", "xxx", "x"]
    # A double-width character never straddles the cut.
    assert split_line("会議の議事録", 5) == ["会議", "の議", "事録"]


def test_a_row_with_no_height_limit_keeps_every_wrapped_line():
    header = Row((Cell("NOTE"),), None)
    body = [Row((Cell("one two three four"),), None)]
    assert render_table(header, body, 12) == (
        "┌──────────┐\n"
        "│ NOTE     │\n"
        "╞══════════╡\n"
        "│ one two  │\n"
        "│ three    │\n"
        "│ four     │\n"
        "└──────────┘"
    )


def test_a_row_cut_to_its_height_marks_the_cut():
    header = Row((Cell("NOTE"),), None)
    body = [Row((Cell("line one\nline two that is long"),), 2)]
    assert render_table(header, body, 14) == (
        "┌────────────┐\n"
        "│ NOTE       │\n"
        "╞════════════╡\n"
        "│ line one   │\n"
        "│ line two…  │\n"
        "└────────────┘"
    )


def test_format_size_uses_binary_units():
    assert format_size(0) == "0 B"
    assert format_size(1023) == "1023 B"
    assert format_size(1024) == "1 KiB"
    assert format_size(1536) == "1.50 KiB"
    assert format_size(5 * 1024 * 1024) == "5 MiB"

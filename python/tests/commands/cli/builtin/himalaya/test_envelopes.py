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

from mirage.commands.cli.builtin.himalaya.envelopes import (
    Envelope,
    envelope_documents,
    envelopes_table,
)

ENVELOPE: Envelope = {
    "id": "7",
    "message-id": None,
    "in-reply-to": [],
    "flags": [
        {"raw": "\\Answered", "iana": "answered"},
        {"raw": "\\Flagged", "iana": "flagged"},
    ],
    "has-attachment": True,
    "subject": "Hi",
    "from": [{"name": None, "email": "a@b.c"}],
    "to": [{"name": "Dee", "email": "d@e.f"}],
    "date": "2026-01-05T09:30:00+01:00",
    "size": 2048,
}


def _rows(table: str) -> list[list[str]]:
    return [
        [cell.strip() for cell in line.strip("│").split("┆")]
        for line in table.splitlines()
        if line.startswith("│")
    ]


def test_senders_by_default():
    rows = _rows(envelopes_table([ENVELOPE], False, False, None))
    assert rows[0] == ["ID", "FLAGS", "SUBJECT", "FROM", "DATE", "SIZE"]
    assert rows[1][0] == "7"
    assert rows[1][3] == "a@b.c"
    assert rows[1][4] == "2026-01-05 09:30+01:00"
    assert rows[1][5] == "2 KiB"


def test_flag_glyphs_keep_their_columns():
    table = envelopes_table([ENVELOPE], False, False, None)
    assert "*R!" in table
    seen: Envelope = {**ENVELOPE, "flags": [{"raw": "\\Seen", "iana": "seen"}]}
    assert _rows(envelopes_table([seen], False, False, None))[1][1] == ""


def test_recipient_and_attachment_columns():
    rows = _rows(envelopes_table([ENVELOPE], True, True, None))
    assert rows[0][2] == "ATT"
    assert rows[1][2] == "@"
    assert rows[0][4] == "TO"
    assert rows[1][4] == "Dee"


def test_an_attachment_it_could_not_tell_is_a_question_mark():
    unsure: Envelope = {**ENVELOPE, "has-attachment": None}
    none: Envelope = {**ENVELOPE, "has-attachment": False}
    assert _rows(envelopes_table([unsure], True, False, None))[1][2] == "?"
    assert _rows(envelopes_table([none], True, False, None))[1][2] == ""


def test_a_message_without_a_date_leaves_the_cell_empty():
    undated: Envelope = {**ENVELOPE, "date": None}
    assert _rows(envelopes_table([undated], False, False, None))[1][4] == ""
    utc: Envelope = {**ENVELOPE, "date": "2026-01-05T09:30:00Z"}
    assert _rows(envelopes_table([utc], False, False, None))[1][4] == (
        "2026-01-05 09:30+00:00"
    )


FULL = {
    "from": {"name": "Alice", "email": "alice@example.com"},
    "subject": "Hello",
    "date": "",
    "body_text": "hi there",
    "body_html": "<p>hi there</p>",
    "snippet": "hi there",
    "uid": "101",
    "flags": [],
    "internal_date": "07-Aug-2026 20:54:05 +0000",
    "has_attachments": True,
    "attachments": [
        {"filename": "a.txt", "content_type": "text/plain", "size": 3}
    ],
}


def test_an_envelope_carries_no_body():
    # Listing a mailbox fetches every full source, because attachment
    # metadata lives in the MIME structure, but the listing itself is the
    # envelope: 25 HTML bodies do not belong in it (#1067).
    [row] = envelope_documents([FULL])
    assert "body_text" not in row
    assert "body_html" not in row
    assert "snippet" not in row
    assert "internal_date" not in row


def test_an_envelope_keeps_identifiers_headers_and_flags():
    [row] = envelope_documents([FULL])
    assert row["id"] == "101"
    assert row["subject"] == "Hello"
    assert row["from"] == [{"name": "Alice", "email": "alice@example.com"}]
    assert row["flags"] == []
    assert row["has-attachment"] is None


def test_an_envelope_reports_attachments_only_when_asked():
    [row] = envelope_documents([FULL], with_attachment=True)
    assert row["has-attachment"] is True


def test_an_envelope_uses_upstreams_field_forms():
    message = dict(
        FULL,
        date="Tue, 06 Jan 2026 08:45:00 +0200",
        message_id="<a@b>",
        in_reply_to="<x@y> <z@w>",
        flags=["\\Flagged", "\\Recent", "custom", "\\Seen"],
        raw_size=42,
    )
    [row] = envelope_documents([message])
    assert row["message-id"] == "a@b"
    assert row["in-reply-to"] == ["x@y", "z@w"]
    assert row["date"] == "2026-01-06T08:45:00+02:00"
    assert row["size"] == 42
    assert row["flags"] == [
        {"raw": "\\Seen", "iana": "seen"},
        {"raw": "\\Flagged", "iana": "flagged"},
        {"raw": "custom", "iana": None},
    ]


def test_keywords_sort_by_code_point():
    message = dict(FULL, flags=["b", "éa", "_x", "Z-1", "zz", "a"])
    [row] = envelope_documents([message])
    raws = [flag["raw"] for flag in row["flags"]]
    assert raws == ["_x", "a", "b", "Z-1", "zz", "éa"]


def test_utc_dates_use_z():
    message = dict(FULL, date="Tue, 06 Jan 2026 08:45:00 GMT")
    [row] = envelope_documents([message])
    assert row["date"] == "2026-01-06T08:45:00Z"


def test_an_unreadable_date_renders_as_null():
    [row] = envelope_documents([dict(FULL, date="soon")])
    assert row["date"] is None

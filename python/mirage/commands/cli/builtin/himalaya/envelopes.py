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

from datetime import datetime, timedelta, timezone
from email.utils import parsedate_to_datetime
from typing import Any, TypedDict

from mirage.commands.cli.builtin.himalaya.table import (
    Cell,
    Row,
    format_size,
    render_table,
)


class EnvelopeFlag(TypedDict):
    raw: str
    iana: str | None


class EnvelopeAddress(TypedDict):
    name: str | None
    email: str


Envelope = TypedDict(
    "Envelope",
    {
        "id": str,
        "message-id": str | None,
        "in-reply-to": list[str],
        "flags": list[EnvelopeFlag],
        "subject": str,
        "from": list[EnvelopeAddress],
        "to": list[EnvelopeAddress],
        "date": str | None,
        "size": int,
        "has-attachment": bool | None,
    },
)

UNSEEN_CHAR = "*"
REPLIED_CHAR = "R"
FLAGGED_CHAR = "!"
ATTACHMENT_CHAR = "@"

_IANA_FLAGS = (
    "seen",
    "answered",
    "flagged",
    "draft",
    "deleted",
    "forwarded",
    "junk",
    "not-junk",
    "phishing",
    "important",
    "mdn-sent",
)
_IANA_BY_BARE_NAME = {name.replace("-", ""): name for name in _IANA_FLAGS}


def _normalized_id(raw: str) -> str | None:
    trimmed = raw.strip()
    if trimmed.startswith("<") and trimmed.endswith(">"):
        trimmed = trimmed[1:-1].strip()
    return trimmed or None


def _message_ids(raw: str) -> list[str]:
    if "<" in raw:
        chunks = [c.split(">", 1)[0] for c in raw.split("<") if ">" in c]
    else:
        chunks = raw.split()
    return [found for c in chunks if (found := _normalized_id(c)) is not None]


def _flag_documents(flags: list[str]) -> list[EnvelopeFlag]:
    """A message's flags as upstream renders them.

    Classified against the IANA registry, one entry per flag, IANA flags
    first in the registry's order and keywords after them by name.
    ``\\Recent`` is the server's own bookkeeping and is left out.

    Args:
        flags (list[str]): the flags as the server spelled them.
    """
    found: dict[str, EnvelopeFlag] = {}
    for raw in flags:
        if raw.lower() == "\\recent":
            continue
        bare = raw[1:] if raw[:1] in ("\\", "$") else raw
        iana = _IANA_BY_BARE_NAME.get(bare.lower())
        found.setdefault(iana or raw.lower(), {"raw": raw, "iana": iana})
    return sorted(found.values(), key=_flag_rank)


def _flag_rank(flag: EnvelopeFlag) -> tuple[int, str]:
    iana = flag["iana"]
    if iana is not None:
        return _IANA_FLAGS.index(iana), ""
    return len(_IANA_FLAGS), str(flag["raw"]).lower()


def _addresses(entries: list[dict[str, str]]) -> list[EnvelopeAddress]:
    return [
        {"name": entry.get("name") or None, "email": entry["email"]}
        for entry in entries
        if entry.get("email")
    ]


def _rfc3339(date: str) -> str | None:
    """A ``Date:`` header as RFC 3339, None when it cannot be read.

    Args:
        date (str): the header's text.
    """
    try:
        parsed = parsedate_to_datetime(date)
    except (TypeError, ValueError):
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    text = parsed.isoformat()
    return f"{text[:-6]}Z" if text.endswith("+00:00") else text


def _envelope_document(
    message: dict[str, Any], with_attachment: bool
) -> Envelope:
    """Project a fetched message onto upstream himalaya's envelope.

    Args:
        message (dict): a fetched message from ``fetch_headers``.
        with_attachment (bool): whether --has-attachment asked for it,
            None being upstream's answer otherwise.
    """
    return {
        "id": message["uid"],
        "message-id": _normalized_id(message.get("message_id") or ""),
        "in-reply-to": _message_ids(message.get("in_reply_to") or ""),
        "flags": _flag_documents(message.get("flags", [])),
        "subject": message.get("subject", ""),
        "from": _addresses([message.get("from") or {}]),
        "to": _addresses(message.get("to", [])),
        "date": _rfc3339(message.get("date", "")),
        "size": message.get("raw_size", 0),
        "has-attachment": (
            message["has_attachments"] if with_attachment else None
        ),
    }


def envelope_documents(
    messages: list[dict[str, Any]], with_attachment: bool = False
) -> list[Envelope]:
    """The envelope records a listing shows, one per message.

    Args:
        messages (list[dict[str, Any]]): parsed messages.
        with_attachment (bool): fill ``has-attachment``.
    """
    return [_envelope_document(one, with_attachment) for one in messages]


def _flags_cell(flags: list[EnvelopeFlag]) -> str:
    names = {flag["iana"] for flag in flags}
    return (
        (" " if "seen" in names else UNSEEN_CHAR)
        + (REPLIED_CHAR if "answered" in names else " ")
        + (FLAGGED_CHAR if "flagged" in names else " ")
    )


def _date_cell(value: str | None) -> str:
    if not value:
        return ""
    stamp = datetime.fromisoformat(value.replace("Z", "+00:00"))
    offset = stamp.utcoffset() or timedelta(0)
    sign = "-" if offset < timedelta(0) else "+"
    minutes = abs(int(offset.total_seconds())) // 60
    return (
        f"{stamp:%Y-%m-%d %H:%M}{sign}{minutes // 60:02d}:{minutes % 60:02d}"
    )


def _address_cell(entries: list[EnvelopeAddress]) -> str:
    return ", ".join(entry["name"] or entry["email"] for entry in entries)


def envelopes_table(
    documents: list[Envelope],
    with_attachment: bool,
    recipient: bool,
    max_width: int | None,
) -> str:
    """The listing a human reads.

    Args:
        documents (list[Envelope]): the rendered envelopes.
        with_attachment (bool): show the ATT column.
        recipient (bool): show recipients instead of senders.
        max_width (int | None): the width to squeeze the table into.
    """
    titles: list[Cell] = [Cell("ID"), Cell("FLAGS")]
    if with_attachment:
        titles.append(Cell("ATT"))
    titles += [
        Cell("SUBJECT"),
        Cell("TO" if recipient else "FROM"),
        Cell("DATE"),
        Cell("SIZE", right=True),
    ]
    rows = []
    for document in documents:
        cells = [Cell(document["id"]), Cell(_flags_cell(document["flags"]))]
        if with_attachment:
            attached = document["has-attachment"]
            cells.append(
                Cell(
                    ATTACHMENT_CHAR
                    if attached
                    else ""
                    if attached is False
                    else "?"
                )
            )
        cells += [
            Cell(document["subject"]),
            Cell(_address_cell(document["to" if recipient else "from"])),
            Cell(_date_cell(document["date"])),
            Cell(format_size(document["size"]), right=True),
        ]
        rows.append(Row(tuple(cells)))
    table = render_table(Row(tuple(titles)), rows, max_width, frozenset({0}))
    return f"\n{table}\n"

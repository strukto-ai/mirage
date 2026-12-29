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


import base64
import json
import mimetypes
import re
from collections.abc import Callable, Iterable, Mapping
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from typing import Any

from mocks.errors import ToolRefusal
from mocks.service import wire_time

# Where the benchmark's own Slack links to.
WORKSPACE_HOST = "workspace.slack.com"
JOINS = frozenset({"channel_join", "channel_leave"})
ROOM_TYPES = ("public_channel", "private_channel", "mpim", "im")
CONCISE = ("ts", "type", "text", "channel", "user", "thread_ts", "subtype")
TOKEN = re.compile(
    r'(?P<phrase>-?"[^"]*")'
    r"|(?P<dash>-?)(?P<op>from|to|in|with):<[@#](?P<named>[^>]*)>"
    r"|(?P<word>\S+)",
    re.IGNORECASE,
)
MODIFIER = re.compile(
    r"(-?)(from|to|in|with|has|is|before|after|on|during|creator|hasmy|type)"
    r":(\S+)",
    re.IGNORECASE,
)
PERMALINK = re.compile(
    r"https://[^/]+/archives/([^/]+)/p(\d{10})(\d+)(?:\?\S*)?"
)
BOUND = re.compile(r"[0-9]{10}(\.[0-9]{1,6})?")
WINDOW = re.compile(r"(\d{1,5})([dw])")
MONTHS = (
    "january february march april may june july august september october "
    "november december"
).split()

Row = Mapping[str, Any]


class SlackError(ToolRefusal):
    """What Slack refuses a call with; the message is the refusal as the
    benchmark's server answers it.

    Args:
        code (str): Slack's error code.
        warning (str | None): what of the call it is about.
        body (Row | None): the refusal, where it is no ``ok: false``.
    """

    def __init__(
        self,
        code: str,
        warning: str | None = None,
        body: Row | None = None,
    ) -> None:
        said = {"warning": warning} if warning else {}
        super().__init__(
            json.dumps(body or {"ok": False, "error": code, **said})
        )
        self.code = code


def cursor_at(offset: int) -> str:
    """The cursor of the page that starts at ``offset``.

    Args:
        offset (int): how many rows come before it.
    """
    return base64.b64encode(f"page:{offset}".encode()).decode()


def offset_of(cursor: str | None) -> int:
    """How many rows come before the page a cursor names.

    Args:
        cursor (str | None): a cursor of ``cursor_at``, or none.
    """
    if not cursor:
        return 0
    try:
        kind, _, offset = base64.b64decode(cursor).decode().partition(":")
        if kind == "page" and offset.isdecimal():
            return int(offset)
    except ValueError as exc:
        raise SlackError("invalid_cursor") from exc
    raise SlackError("invalid_cursor")


def paged(key: str, rows: list, cursor: str | None, limit: int) -> dict:
    """One page of ``rows``, with what tells a reader of the next.

    Args:
        key (str): what the answer calls the rows.
        rows (list): every row.
        cursor (str | None): where the page starts.
        limit (int): how many rows it holds.
    """
    start = offset_of(cursor)
    more = start + limit < len(rows)
    return {
        "ok": True,
        key: rows[start : start + limit],
        "has_more": more,
        "total_count": len(rows),
        "response_metadata": {
            "next_cursor": cursor_at(start + limit) if more else ""
        },
    }


def page_size(limit: int | str | None, default: int, most: int) -> int:
    """How many rows a page holds.

    Args:
        limit (int | str | None): what the caller asks for.
        default (int): the size when they ask for none.
        most (int): the largest.
    """
    try:
        asked = int(limit or 0)
    except ValueError as exc:
        raise SlackError(
            "invalid_limit", f"limit={limit!r} is not a count"
        ) from exc
    return min(asked, most) if asked > 0 else default


def bound(value: str | None, name: str, upper: bool = False) -> str | None:
    """A time bound with all six digits of a message's fraction; an upper
    one of whole seconds closes at the end of its second.

    Args:
        value (str | None): the bound as the caller spells it.
        name (str): the argument it came in.
        upper (bool): whether it is the last moment, not the first.
    """
    value = (value or "").strip()
    if not value:
        return None
    if not BOUND.fullmatch(value):
        raise SlackError(
            "invalid_arguments",
            f'{name}: {value!r} is not a Slack timestamp (e.g. "'
            '1234567890.123456" or 10-digit Unix seconds)',
        )
    seconds, _, fraction = value.partition(".")
    if not fraction and upper:
        fraction = "999999"
    return f"{seconds}.{fraction.ljust(6, '0')}"


def among(value: str | None, name: str, allowed: tuple[str, ...]) -> None:
    """Refuse an argument that is none of the values it takes.

    Args:
        value (str | None): what the caller gave.
        name (str): the argument.
        allowed (tuple[str, ...]): what it takes.
    """
    if value is not None and value not in allowed:
        raise SlackError(
            "invalid_arguments",
            f"{name}: {value!r} is not one of {', '.join(allowed)}",
        )


def kind_of(room: Row) -> str:
    """Which of ``ROOM_TYPES`` a conversation is.

    Args:
        room (Row): the conversation, as Slack's API answers it.
    """
    if room.get("is_im"):
        return "im"
    # The mock names no group DM, and a channel has no ``is_im``.
    if "is_im" in room:
        return "mpim"
    return "private_channel" if room["is_private"] else "public_channel"


def profile(user: Row | None) -> dict | None:
    """The short profile a row carries of a person.

    Args:
        user (Row | None): the person, as Slack's API answers them.
    """
    if user is None:
        return None
    return {
        "id": user["id"],
        "name": user["name"],
        "real_name": user["real_name"],
        "display_name": user["profile"]["display_name"],
        "email": user["profile"].get("email"),
    }


def user_row(user: Row) -> dict:
    """A person as the benchmark's server answers them.

    Args:
        user (Row): the person, as Slack's API answers them.
    """
    short = profile(user) or {}
    return {
        "id": user["id"],
        "name": user["name"],
        "real_name": user["real_name"],
        "display_name": short["display_name"],
        "profile": {
            "email": short["email"],
            "image_72": "",
            "display_name": short["display_name"],
            "real_name": user["real_name"],
        },
        "is_bot": user["is_bot"],
        "is_admin": user["is_admin"],
        "is_restricted": False,
        "is_ultra_restricted": False,
        "deleted": user["deleted"],
        "tz": user.get("tz"),
    }


def room_row(room: Row, me: str) -> dict:
    """A conversation as the benchmark's server answers it, a DM with who
    it is with.

    Args:
        room (Row): the conversation, as Slack's API answers it.
        me (str): the ID of who asks.
    """
    kind = kind_of(room)
    row = {
        "id": room["id"],
        "name": room.get("name", ""),
        "is_channel": kind.endswith("channel"),
        "is_private": kind != "public_channel",
        "is_im": kind == "im",
        "is_mpim": kind == "mpim",
        "is_archived": room.get("is_archived", False),
        "is_general": room.get("name") == "general",
        "num_members": room.get(
            "num_members", 1 if room.get("user") == me else 2
        ),
        "created": room["created"],
    }
    for key in ("topic", "purpose"):
        value = room.get(key, {}).get("value")
        if value:
            row[key] = {"value": value}
    if kind == "im":
        row["user"] = room["user"]
    return row


def room_info(room: Row) -> dict:
    """The conversation a message row carries.

    Args:
        room (Row): the conversation, as Slack's API answers it.
    """
    kind = kind_of(room)
    return {
        "id": room["id"],
        "name": None if kind == "im" else room.get("name", ""),
        "is_private": kind != "public_channel",
        "is_im": kind == "im",
        "is_mpim": kind == "mpim",
    }


def permalink(channel: str, ts: str, root: str | None = None) -> str:
    """A message's link.

    Args:
        channel (str): its conversation's ID.
        ts (str): its timestamp.
        root (str | None): its thread's, when it is in one.
    """
    link = (
        f"https://{WORKSPACE_HOST}/archives/{channel}/p{ts.replace('.', '')}"
    )
    return f"{link}?thread_ts={root}&cid={channel}" if root else link


def file_row(file: Row, user: str | None, zone: str | None) -> dict:
    """A file as the benchmark's server answers it.

    Args:
        file (Row): the file, as Slack's API answers it.
        user (str | None): the ID of who shared it.
        zone (str | None): the env's IANA zone.
    """
    kept = ("id", "name", "title", "filetype", "size")
    kind = mimetypes.guess_type(file["name"])[0] or file["mimetype"]
    return {
        **{key: file[key] for key in kept},
        "mimetype": kind,
        "mimeType": kind,
        "created": file["timestamp"],
        "created_time": moment(str(file["timestamp"]), zone),
        "user": user,
        "channels": file.get("channels", []),
        "permalink": f"https://{WORKSPACE_HOST}/files/{user}/{file['id']}/{file['name']}",
    }


def moment(ts: str, zone: str | None) -> str | None:
    """When a timestamp is, in the env's zone.

    Args:
        ts (str): the timestamp.
        zone (str | None): the env's IANA zone, None for UTC.
    """
    return wire_time(datetime.fromtimestamp(float(ts), UTC).isoformat(), zone)


def plain_message(message: Row, channel: str) -> dict:
    """A message as a write answers it.

    Args:
        message (Row): the message, as Slack's API answers it.
        channel (str): its conversation's ID.
    """
    row = {
        "ts": message["ts"],
        "type": "message",
        "text": message["text"],
        "channel": channel,
        "user": message["user"],
    }
    if message.get("thread_ts", message["ts"]) != message["ts"]:
        row["thread_ts"] = message["thread_ts"]
    if message.get("reply_count"):
        for key in ("reply_count", "reply_users_count", "latest_reply"):
            row[key] = message[key]
    if message.get("subtype"):
        row["subtype"] = message["subtype"]
    if message.get("reactions"):
        # The published ones say how many reacted, not who.
        row["reactions"] = [
            {k: v for k, v in r.items() if v} for r in message["reactions"]
        ]
    return row


def message_row(
    message: Row, room: Row, users: Mapping[str, Row], zone: str | None
) -> dict:
    """A message as a read answers it.

    Args:
        message (Row): the message, as Slack's API answers it.
        room (Row): its conversation.
        users (Mapping[str, Row]): the workspace's people, by ID.
        zone (str | None): the env's IANA zone.
    """
    row = plain_message(message, room["id"])
    root = row.get("thread_ts") or (row["ts"] if "reply_count" in row else "")
    row |= {
        "channel_info": room_info(room),
        "user_profile": profile(users.get(message["user"])),
        "time": moment(row["ts"], zone),
        "permalink": permalink(room["id"], row["ts"], root),
    }
    if message.get("files"):
        row["files"] = [
            file_row(f, message["user"], zone) for f in message["files"]
        ]
    if "latest_reply" in row:
        row["latest_reply_time"] = moment(row["latest_reply"], zone)
    return row


def matching(
    query: str,
    rows: Iterable[Row],
    texts: Callable[[Row], list[str | None]],
) -> list[Row]:
    """The rows of a directory that hold every term of a query, and none
    it puts a ``-`` before.

    Args:
        query (str): the terms, a quoted phrase being one.
        rows (Iterable[Row]): the directory.
        texts (Callable[[Row], list[str | None]]): what a row is searched
            by.
    """
    terms = [
        (bool(m[1]), (m[2] or m[3] or "").lower())
        for m in re.finditer(r'(-?)(?:"([^"]*)"|(\S+))', query)
    ]

    def holds(row: Row, term: str) -> bool:
        return any(term in str(t or "").lower() for t in texts(row))

    return [r for r in rows if all(holds(r, term) != no for no, term in terms)]


def user_texts(user: Row) -> list[str | None]:
    """What a person is searched by.

    Args:
        user (Row): the person.
    """
    names = user["profile"]
    return [
        user["name"],
        user["real_name"],
        names["display_name"],
        names.get("email"),
    ]


def room_texts(room: Row) -> list[str]:
    """What a channel is searched by: its name, also with its hyphens and
    underscores read as spaces, its topic and its purpose.

    Args:
        room (Row): the channel.
    """
    return [
        room["name"],
        re.sub("[-_]", " ", room["name"]),
        room["topic"]["value"],
        room["purpose"]["value"],
    ]


def day(value: str, now: datetime) -> datetime:
    """The day a date filter names.

    Args:
        value (str): ``YYYY-MM-DD``, ``today`` or ``yesterday``.
        now (datetime): the time it is.
    """
    today = now.replace(hour=0, minute=0, second=0, microsecond=0)
    word = value.lower().strip()
    if word in ("today", "yesterday"):
        return today - timedelta(days=word == "yesterday")
    try:
        return datetime.strptime(word, "%Y-%m-%d").replace(tzinfo=now.tzinfo)
    except ValueError as exc:
        raise SlackError(
            "invalid_date", f"{value!r} — expected YYYY-MM-DD"
        ) from exc


def next_day(at: datetime) -> datetime:
    """The day after one.

    Args:
        at (datetime): the day's start.
    """
    try:
        return at + timedelta(days=1)
    except OverflowError as exc:
        raise SlackError("invalid_date", f"{at:%Y-%m-%d}") from exc


def period(value: str, now: datetime) -> tuple[datetime, datetime]:
    """The span a ``during:`` filter names, its end not in it.

    Args:
        value (str): a month, a month and year, a year, ``YYYY-MM`` or a
            day.
        now (datetime): the time it is.
    """
    words = value.lower().replace(",", " ").split()
    named = [MONTHS.index(w) + 1 for w in words if w in MONTHS]
    years = [int(w) for w in words if re.fullmatch(r"\d{4}", w)]
    year_month = re.fullmatch(r"(\d{4})[-/](\d{1,2})", value.strip())
    if year_month:
        years, named = [int(year_month[1])], [int(year_month[2])]
    elif len(named) + len(years) != len(words) or not words:
        start = day(value.replace("/", "-"), now)
        return start, next_day(start)
    if named and not years:
        years = [now.year - (named[0] > now.month)]
    try:
        first = datetime(
            years[0], named[0] if named else 1, 1, tzinfo=now.tzinfo
        )
        if not named:
            return first, first.replace(year=first.year + 1)
        return first, (first + timedelta(days=32)).replace(day=1)
    except (ValueError, OverflowError) as exc:
        raise SlackError("invalid_date_period", repr(value)) from exc


@dataclass
class Asked:
    """What a search asks for: the words the mock looks for, the phrases
    no hit may hold, and the modifiers, each with the values it names;
    ``dm`` is an argument's, not a query's."""

    words: list[str] = field(default_factory=list)
    unwanted: list[str] = field(default_factory=list)
    named: dict[str, list[str]] = field(default_factory=dict)

    def names(self, op: str) -> list[str]:
        """What a modifier names, over the whole query.

        Args:
            op (str): the modifier, its ``-`` with it.
        """
        return self.named.get(op, [])

    def add(self, op: str, value: str | None) -> None:
        """Ask for one more value of a modifier.

        Args:
            op (str): the modifier.
            value (str | None): the value, or none.
        """
        if value:
            self.named.setdefault(op, []).append(value)


def asked(query: str) -> Asked:
    """A search query's words and modifiers.

    Args:
        query (str): the query, in Slack's search syntax.
    """
    out, month = Asked(), False
    for found in TOKEN.finditer(query):
        if found["op"]:
            op = f"{found['dash']}{found['op'].lower()}"
            if op in ("-to", "-with"):
                raise SlackError(
                    "query_operators_unsupported",
                    f"'{found[0]}' is not supported here.",
                )
            out.add(op, found["named"].split("|")[0].strip())
            continue
        word = found["phrase"] or found["word"]
        if month and re.fullmatch(r"\d{4}", word):
            out.named["during"][-1] += f" {word}"
            month = False
            continue
        month = False
        if found["phrase"] and word.startswith("-"):
            # One of signs alone would find every message.
            if re.search(r"\w", word):
                out.unwanted.append(word[1:])
            continue
        modifier = MODIFIER.fullmatch(word.replace('"', ""))
        if found["phrase"] or modifier is None:
            out.words.append(word)
            continue
        op, value = modifier[2].lower(), modifier[3]
        known = op not in ("creator", "hasmy", "type") and (
            not modifier[1] or op in ("in", "from")
        )
        if op == "is":
            known = known and value.lower() == "thread"
        if op == "has":
            known = known and (
                value.lower() in ("link", "file")
                or re.fullmatch(r":\S+:", value) is not None
            )
        if not known:
            raise SlackError(
                "query_operators_unsupported",
                f"'{word}' is not supported here.",
            )
        out.add(f"{modifier[1]}{op}", value)
        month = op == "during" and value.lower() in MONTHS
    return out


def joined(
    query: str | None, keywords: list[str] | None, filters: str | None
) -> str:
    """The one query a search's arguments make.

    Args:
        query (str | None): a whole query.
        keywords (list[str] | None): words that must all match.
        filters (str | None): Slack's search modifiers.
    """
    if query is None and keywords is None and filters is None:
        raise SlackError(
            "invalid_arguments", "keywords / filters: give at least one"
        )
    parts = [query, *(keywords or []), filters]
    return " ".join(p.strip() for p in parts if p and p.strip())

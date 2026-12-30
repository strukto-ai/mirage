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

import json
import re
from collections.abc import Callable, Iterable
from datetime import UTC, date, datetime, time, timedelta, tzinfo
from types import NoneType
from typing import Any
from zoneinfo import ZoneInfo

from mocks.errors import ToolRefusal

OFFSET = "offset:"
READER = "reader"
ROLES = (
    "freeBusyReader",
    "reader",
    "writerWithoutPrivateAccess",
    "writer",
    "owner",
)
CANCELLED = "cancelled"
# What the ID of one instance of a series has after the series' own.
INSTANCE = re.compile(r"_\d{8}(T\d{6}Z)?")
# What an answer says of an event that says nothing of it.
EVENT = {
    "kind": "calendar#event",
    "status": "confirmed",
    "summary": "",
    "description": None,
    "location": None,
    "attendees": [],
    "visibility": None,
    "transparency": None,
    "recurrence": [],
    "recurringEventId": None,
    "originalStartTime": None,
    "sequence": 0,
    "hangoutLink": None,
    "reminders": {"useDefault": True},
    "colorId": None,
    "guestsCanInviteOthers": True,
    "guestsCanModify": False,
    "guestsCanSeeOtherGuests": True,
    "extendedProperties": None,
    "conferenceData": None,
    "attachments": [],
    "eventType": "default",
    "source": None,
    "anyoneCanAddSelf": False,
    "attendeesOmitted": False,
    "privateCopy": False,
}
# What a caller may send of each part of a body; the rest is a mistake.
FIELDS = {
    "event": {
        *EVENT,
        "etag",
        "id",
        "iCalUID",
        "htmlLink",
        "created",
        "updated",
        "creator",
        "organizer",
        "start",
        "end",
        "endTimeUnspecified",
        "locked",
    },
    "event.time": {"date", "dateTime", "timeZone"},
    "event.guest": {
        "id",
        "email",
        "displayName",
        "organizer",
        "self",
        "resource",
        "optional",
        "responseStatus",
        "comment",
        "additionalGuests",
    },
    "event.reminders": {"useDefault", "overrides"},
    "calendar": {
        "kind",
        "etag",
        "id",
        "summary",
        "description",
        "timeZone",
        "dataOwner",
        "autoAcceptInvitations",
    },
    "calendarListEntry": {
        "kind",
        "etag",
        "id",
        "summary",
        "description",
        "location",
        "timeZone",
        "accessRole",
        "primary",
        "deleted",
        "dataOwner",
        "hidden",
        "selected",
        "summaryOverride",
        "colorId",
        "backgroundColor",
        "foregroundColor",
        "defaultReminders",
        "notificationSettings",
        "conferenceProperties",
        "autoAcceptInvitations",
    },
    "aclRule": {"kind", "etag", "id", "role", "scope"},
    "aclRule.scope": {"type", "value"},
}
# The parts of an event that are lists and objects.
SHAPES = {
    "attachments": list,
    "attendees": list,
    "conferenceData": dict,
    "recurrence": list,
    "reminders": dict,
}
# The published fields the mock keeps in an event's ``details``.
DETAILS = (
    "iCalUID",
    "recurringEventId",
    "visibility",
    "transparency",
    "colorId",
    "reminders",
    "sequence",
)
CALENDAR = ("kind", "etag", "id", "summary", "description", "timeZone")
ENTRY = (
    *CALENDAR,
    "summaryOverride",
    "primary",
    "accessRole",
    "colorId",
    "hidden",
    "deleted",
    "defaultReminders",
    "notificationSettings",
)
KINDS = (
    "birthday",
    "default",
    "focusTime",
    "fromGmail",
    "outOfOffice",
    "workingLocation",
)
RESPONSES = ("needsAction", "accepted", "declined", "tentative")
# What the ID of a calendar that is nobody's own ends in, and the color the
# mock gives such a calendar and someone's own.
SHARED = "@group.calendar.google.com"
GIVEN_COLORS = ("14", "3")
REASONS = {400: "invalid", 403: "forbidden", 404: "notFound", 410: "deleted"}

Row = dict[str, Any]


class CalendarError(ToolRefusal):
    """What the Calendar tools refuse a call with; the message is the
    error as the benchmark's Calendar answers it.

    Args:
        code (int): the HTTP status.
        said (str): what is wrong.
        reason (str | None): the API's word for it; the status's own when
            None.
        location (str | None): the argument it is about.
        domain (str): whose word the reason is.
    """

    def __init__(
        self,
        code: int,
        said: str,
        reason: str | None = None,
        location: str | None = None,
        domain: str = "global",
    ) -> None:
        where = (
            {"locationType": "parameter", "location": location}
            if location
            else {}
        )
        error = {
            "domain": domain,
            "reason": reason or REASONS.get(code, "invalid"),
            "message": said,
            **where,
        }
        super().__init__(
            json.dumps(
                {"error": {"errors": [error], "code": code, "message": said}}
            )
        )
        self.code = code
        self.said = said


def refused(status: int, text: str) -> CalendarError:
    """The mock's refusal as the tools answer it.

    Args:
        status (int): the HTTP status.
        text (str): the mock's answer.
    """
    error = json.loads(text)["error"]
    first = (error.get("errors") or [{}])[0]
    return CalendarError(
        status,
        error["message"],
        first.get("reason"),
        first.get("location"),
        first.get("domain", "global"),
    )


def bad_value(name: str, value: Any) -> CalendarError:
    """The refusal of an argument no call can use.

    Args:
        name (str): the argument.
        value (Any): what it was.
    """
    return CalendarError(
        400, f"Invalid Value for {name}: {value}", location=name
    )


def check(part: Any, kind: str, at: str | None = None) -> None:
    """Refuse a body with a field Calendar has none of, which its API
    drops without a word.

    Args:
        part (Any): the body, or a part of it; one that is no object is
            left for the API to refuse.
        kind (str): the part, as ``FIELDS`` names it.
        at (str | None): where in the body it is; ``kind`` when None.
    """
    for name in as_row(part):
        if name not in FIELDS[kind]:
            raise CalendarError(
                400,
                f'Invalid JSON payload received. Unknown name "{name}" at '
                f"'{at or kind}': Cannot find field.",
            )


def check_event(event: Row) -> None:
    """``check`` for an event, its times and its guests. A list or an
    object in another shape is refused too, which the API would drop.

    Args:
        event (Row): the event, or what changes of it.
    """
    check(event, "event")
    for name, shape in SHAPES.items():
        if not isinstance(event.get(name), (shape, NoneType)):
            raise bad_value(name, event[name])
    lines = event.get("recurrence") or []
    if not all(isinstance(line, str) for line in lines):
        raise bad_value("recurrence", lines)
    check(event.get("reminders"), "event.reminders")
    for end in ("start", "end"):
        check(event.get(end), "event.time", f"event.{end}")
    for i, guest in enumerate(event.get("attendees") or []):
        check(guest, "event.guest", f"event.attendees[{i}]")


def zone(name: str) -> ZoneInfo:
    """A time zone by its IANA name.

    Args:
        name (str): the name.
    """
    try:
        return ZoneInfo(name)
    except (LookupError, OSError, ValueError) as exc:
        raise bad_value("timeZone", name) from exc


def bound(name: str, value: str | None) -> datetime | None:
    """A moment an argument gives, None for none.

    Args:
        name (str): the argument.
        value (str | None): the moment.
    """
    if value is None:
        return None
    try:
        moment = datetime.fromisoformat(value)
    except ValueError:
        moment = None
    if moment is None or moment.tzinfo is None:
        raise CalendarError(
            400,
            f"Invalid {name}: '{value[:64]}' is not an RFC 3339 timestamp "
            "with a time zone offset",
            location=name,
        )
    return moment


def window(time_min: str | None, time_max: str | None) -> Row:
    """The span a read asks for, as the API takes it.

    Args:
        time_min (str | None): what the events end after.
        time_max (str | None): what the events start before.
    """
    after, before = bound("timeMin", time_min), bound("timeMax", time_max)
    if after and before and after >= before:
        raise CalendarError(
            400,
            "The specified time range is empty.",
            "timeRangeEmpty",
            "timeMax",
            "calendar",
        )
    return {"timeMin": time_min, "timeMax": time_max}


def page(
    items: list[Row], size: int, token: str | None, most: int
) -> tuple[list[Row], Row]:
    """One page of a list, and what its answer says of the rest.

    Args:
        items (list[Row]): the whole list.
        size (int): how many the page may hold.
        token (str | None): the page, as the one before it names it.
        most (int): how many any page may hold.
    """
    if size < 1:
        raise bad_value("maxResults", size)
    counted = (token or OFFSET + "0").removeprefix(OFFSET)
    if token == "" or not counted.isdecimal():
        raise bad_value("pageToken", token or "''")
    start = int(counted)
    end = start + min(size, most)
    more = {"nextPageToken": f"{OFFSET}{end}"} if end < len(items) else {}
    return items[start:end], {"totalResults": len(items), **more}


def person(row: Row | None) -> Row:
    """An event's organizer or creator, called by their address.

    Args:
        row (Row | None): who, as the API answers it.
    """
    email = (row or {}).get("email")
    own = bool((row or {}).get("self"))
    return {"email": email, "self": own, "displayName": email}


def event_row(
    event: Row, local: Callable[[str | None], str | None] = lambda at: at
) -> Row:
    """An event with every field an answer has, those it says nothing of
    too.

    Args:
        event (Row): the event as the API answers it.
        local (Callable[[str | None], str | None]): a moment in the env's
            time zone.
    """
    return {
        **EVENT,
        **event,
        "originalStartTime": event.get("originalStartTime") or None,
        "organizer": person(event.get("organizer")),
        "creator": person(event.get("creator")),
        "created": local(event.get("created")),
        "updated": local(event.get("updated")),
    }


def guests(event: Row, host: str) -> list[str]:
    """Who an event invites, its organizer apart.

    Args:
        event (Row): the event.
        host (str): the organizer's address.
    """
    host = host.lower()
    found: dict[str, str] = {}
    for guest in event.get("attendees") or []:
        address = guest.get("email") or ""
        if address and address.lower() != host:
            found.setdefault(address.lower(), address)
    return list(found.values())


def moved(event: Row) -> bool:
    """Whether an event is only what is left where one was moved from,
    which has neither an organizer nor its own time.

    Args:
        event (Row): the event as the API answers it.
    """
    return event.get("status") == "cancelled" and "organizer" not in event


def as_row(value: Any) -> Row:
    """A part of what a caller sends, empty when it is no object.

    Args:
        value (Any): the part.
    """
    return value if isinstance(value, dict) else {}


def answer_of(event: Row, guest: str) -> str | None:
    """What a guest of an event answered, None for one it doesn't invite.

    Args:
        event (Row): the event.
        guest (str): their address.
    """
    named = guest.lower()
    listed = event.get("attendees") or []
    found = (g for g in listed if address_of(g) == named)
    return next(found, {}).get("responseStatus")


def host_of(event: Row) -> str:
    """What organizes an event, a person or a calendar someone made, empty
    when the caller may not see it.

    Args:
        event (Row): the event.
    """
    return as_row(event.get("organizer")).get("email") or ""


def same_event(event: Row, theirs: Row, given: str, me: str) -> bool:
    """Whether an event of the caller's is their copy of one on another
    calendar. Two events can have one ID, and the iCalUID made from it.

    Args:
        event (Row): the caller's.
        theirs (Row): the other, empty when the caller can't see it.
        given (str): the calendar it is on.
        me (str): the caller.
    """
    if theirs and event.get("iCalUID") != theirs.get("iCalUID"):
        return False
    host, named = host_of(event).lower(), host_of(theirs)
    repeats, asked = event.get("recurrence"), theirs.get("recurrence")
    if theirs and not theirs.get("recurringEventId"):
        # Without its organizer, an event may repeat and not say so.
        if event.get("recurringEventId") or (
            (named or asked) and bool(repeats) != bool(asked)
        ):
            return False
    if named or not theirs:
        return host == (named or given).lower()
    # The organizer is hidden, so the time has to match.
    return host != me.lower() and all(
        moment(event[k]) == moment(theirs[k]) for k in ("start", "end")
    )


def busy_rule(calendar: str, owner: str) -> Row:
    """The rule by which everyone in a person's domain sees when they are
    busy, as on the benchmark's server.

    Args:
        calendar (str): the calendar's ID.
        owner (str): whose it is.
    """
    return {
        "calendarId": calendar,
        "scope": "domain",
        "value": owner.rpartition("@")[2].lower(),
        "role": ROLES[0],
    }


def address_of(guest: Any) -> str:
    """A guest's address, in lower case.

    Args:
        guest (Any): the guest as a caller sends one.
    """
    return str(as_row(guest).get("email") or "").strip().lower()


def hosted(event: Row, organizer: str) -> Row:
    """An event to write, with its organizer among the guests it names, as
    the benchmark's Calendar keeps one.

    Args:
        event (Row): the event, or what changes of it.
        organizer (str): the organizer's address, or the calendar that is.
    """
    guests = event.get("attendees")
    if (
        organizer.endswith(SHARED)
        or not guests
        or not isinstance(guests, list)
    ):
        return event
    host = organizer.strip().lower()
    accepted = {"responseStatus": "accepted"}
    listed = [
        {**accepted, **g} if address_of(g) == host else g for g in guests
    ]
    if host not in map(address_of, guests):
        listed.append({"email": organizer, **accepted})
    return {**event, "attendees": listed}


def written(row: Row, host: str) -> Row:
    """An event as a write answers it, with whom to tell.

    Args:
        row (Row): the event, by ``event_row``.
        host (str): the organizer's address.
    """
    return {
        **row,
        "organizerEmail": host,
        "guestEmails": guests(row, host),
    }


def moment(at: Row, where: tzinfo = UTC) -> datetime:
    """When an event starts or ends; one that is gone has no time.

    Args:
        at (Row): its ``start`` or ``end``.
        where (tzinfo): the zone a date begins in.
    """
    given = at.get("dateTime") or at.get("date") or "1970-01-01"
    found = datetime.fromisoformat(given)
    return found if found.tzinfo else found.replace(tzinfo=where)


def by_start(event: Row) -> tuple[datetime, str]:
    """What orders events by when they start.

    Args:
        event (Row): the event.
    """
    return moment(event["start"]), event["id"]


def within(
    event: Row, after: str | None, before: str | None, where: tzinfo
) -> bool:
    """Whether an event is in a span.

    Args:
        event (Row): the event.
        after (str | None): what it has to end after.
        before (str | None): what it has to start before.
        where (tzinfo): the calendar's zone.
    """
    start, end = (moment(event[at], where) for at in ("start", "end"))
    return (not after or end > moment({"dateTime": after})) and (
        not before or start < moment({"dateTime": before})
    )


def planned(events: list[Row], original: str) -> list[Row]:
    """The instances that were to start at a time.

    Args:
        events (list[Row]): the instances.
        original (str): the time, or a date for an all-day one.
    """
    try:
        asked = moment({"dateTime": original})
    except ValueError as exc:
        raise bad_value("originalStart", original) from exc
    return [
        event
        for event in events
        if event.get("originalStartTime")
        and moment(event["originalStartTime"]) == asked
    ]


def stamp(event: Row) -> datetime:
    """When an event last changed.

    Args:
        event (Row): the event.
    """
    return datetime.fromisoformat(event["updated"])


def matches(event: Row, query: str | None) -> bool:
    """Whether every word of a query is part of what an event says.

    Args:
        event (Row): the event.
        query (str | None): the words, None for any event.
    """
    said = [event.get(k) for k in ("summary", "description", "location")]
    said.append((event.get("organizer") or {}).get("email"))
    for guest in event.get("attendees") or []:
        said += [guest.get("email"), guest.get("displayName")]
    fields = [text.lower() for text in said if text]
    return all(
        any(word in field for field in fields)
        for word in (query or "").lower().split()
    )


def in_zone(at: Row | None, where: ZoneInfo) -> Row | None:
    """A time as a clock in ``where`` shows it; a date stays.

    Args:
        at (Row | None): the time, as the API answers it.
        where (ZoneInfo): the zone.
    """
    if not at or not at.get("dateTime"):
        return at
    shown = datetime.fromisoformat(at["dateTime"])
    if shown.tzinfo is None:
        return at
    text = shown.astimezone(where).isoformat()
    return {**at, "dateTime": text.replace("+00:00", "Z")}


def zoned(row: Row, where: ZoneInfo) -> Row:
    """An event with its times as a clock in ``where`` shows them.

    Args:
        row (Row): the event.
        where (ZoneInfo): the zone.
    """
    times = ("start", "end", "originalStartTime")
    return {**row, **{k: in_zone(row.get(k), where) for k in times}}


def trimmed(row: Row, most: int) -> Row:
    """An event whose guest list gives way to the reader's own entry when
    it is longer than they asked for.

    Args:
        row (Row): the event, by ``event_row``.
        most (int): the most guests.
    """
    if len(row["attendees"]) <= most:
        return row
    own = [guest for guest in row["attendees"] if guest.get("self")][:1]
    return {**row, "attendees": own, "attendeesOmitted": True}


def days_of(event: Row, where: ZoneInfo) -> tuple[date, date]:
    """The first and the last day an event covers.

    Args:
        event (Row): the event.
        where (ZoneInfo): the zone the days are in.
    """
    start, end = event["start"], event["end"]
    if "date" in start:
        first = date.fromisoformat(start["date"])
        last = date.fromisoformat(end["date"]) - timedelta(days=1)
        return first, max(first, last)
    began, over = moment(start), moment(end)
    first = began.astimezone(where).date()
    # One that ends at midnight does not reach the day that begins there.
    last = (over - timedelta(microseconds=1)).astimezone(where).date()
    return first, max(first, last)


def agenda_row(event: Row, calendar: str, reader: str, where: ZoneInfo) -> Row:
    """A line of an agenda.

    Args:
        event (Row): the event.
        calendar (str): the calendar it is on.
        reader (str): whose agenda it is.
        where (ZoneInfo): the zone its times are in.
    """
    shown = zoned(event, where)
    start, end = shown["start"], shown["end"]
    people = [
        {"email": g.get("email"), "responseStatus": g.get("responseStatus")}
        for g in event.get("attendees") or []
    ]
    mine = next(
        (
            guest["responseStatus"]
            for guest in people
            if (guest["email"] or "").lower() == reader.lower()
        ),
        None,
    )
    status = event.get("status")
    extra = {
        "location": event.get("location"),
        "status": status if status != "confirmed" else None,
        "myResponse": mine,
        "attendees": people,
    }
    return {
        "id": event["id"],
        "calendarId": calendar,
        "summary": event.get("summary") or "",
        "start": start.get("dateTime") or start.get("date"),
        "end": end.get("dateTime") or end.get("date"),
        "allDay": "date" in start,
        **{k: v for k, v in extra.items() if v},
    }


def agenda(
    found: Iterable[tuple[str, Row]],
    first: date,
    days: int,
    reader: str,
    where: ZoneInfo,
) -> list[Row]:
    """The days of an agenda, each with its events, all-day ones first.

    Args:
        found (Iterable[tuple[str, Row]]): each event and its calendar.
        first (date): the first day.
        days (int): how many days.
        reader (str): whose agenda it is.
        where (ZoneInfo): the zone the days are in.
    """
    rows = sorted(
        (
            (
                "date" not in event["start"],
                moment(event["start"]),
                event.get("summary") or "",
                event["id"],
                days_of(event, where),
                agenda_row(event, calendar, reader, where),
            )
            for calendar, event in found
        ),
        key=lambda row: row[:4],
    )
    shown = [first + timedelta(days=n) for n in range(days)]
    return [
        {
            "date": day.isoformat(),
            "events": [
                row for *_, (start, end), row in rows if start <= day <= end
            ],
        }
        for day in shown
    ]


def midnight(day: date, where: ZoneInfo) -> str:
    """When a day begins, as the API takes a moment.

    Args:
        day (date): the day.
        where (ZoneInfo): the zone it is a day of.
    """
    return datetime.combine(day, time.min, where).astimezone(UTC).isoformat()


def picked(row: Row, names: Iterable[str]) -> Row:
    """The fields of an answer the tools show.

    Args:
        row (Row): the answer.
        names (Iterable[str]): the fields.
    """
    return {
        name: row[name]
        for name in names
        if name in row and row[name] not in (None, False, "")
    }


def entry_row(entry: Row) -> Row:
    """A calendar of someone's list as the tools answer it, its color left
    out while it is the one Google gives.

    Args:
        entry (Row): the entry as the API answers it.
    """
    row = picked(entry, ENTRY)
    if row.get("colorId") == GIVEN_COLORS[row["id"].endswith(SHARED)]:
        del row["colorId"]
    return row


def event_fixture(event: Row) -> Row:
    """A published event as the mock's row. The published ``recurrence``
    and ``originalStartTime`` are left out, as the benchmark's own server
    leaves them: every repeat is published as an event of its own.

    Args:
        event (Row): the event.
    """
    people = {
        role: {
            k: v
            for k, v in event[role].items()
            if k in ("email", "displayName")
        }
        for role in ("organizer", "creator")
        if event.get(role)
    }
    kept = {k: event[k] for k in DETAILS if event.get(k) is not None}
    # Whose entry is whose the mock works out for each reader.
    guest_list = [
        {k: v for k, v in guest.items() if k != "self"}
        for guest in event.get("attendees") or []
    ]
    start, end = event["start"], event["end"]
    return {
        "id": event["id"],
        "calendarId": event["calendar_id"],
        "status": event["status"],
        "summary": event.get("summary"),
        "description": event.get("description"),
        "location": event.get("location"),
        "startDate": start.get("date"),
        "startDateTime": start.get("dateTime"),
        "startTimeZone": start.get("timeZone"),
        "endDate": end.get("date"),
        "endDateTime": end.get("dateTime"),
        "endTimeZone": end.get("timeZone"),
        "attendees": json.dumps(guest_list) if guest_list else None,
        "details": json.dumps({**kept, **people}),
        "created": event["created"],
        "updated": event["updated"],
    }


def calendar_rows(data: Row) -> Row:
    """The company's calendars as the mock's rows.

    Args:
        data (Row): the data as the benchmark publishes it.
    """
    calendars = data.get("calendars", [])
    if any(calendar.get("shared_with_emails") for calendar in calendars):
        raise ValueError("no place for a published calendar's shares")
    owners = [calendar["owner_email"] for calendar in calendars]
    return {
        "gmailUsers": [{"email": owner} for owner in dict.fromkeys(owners)],
        "calendars": [
            {
                "id": calendar["id"],
                "summary": calendar["summary"],
                "description": calendar.get("description") or None,
                "timeZone": calendar["timeZone"],
                "accessRole": "owner",
                "owner": None
                if calendar["id"] == calendar["owner_email"]
                else calendar["owner_email"],
            }
            for calendar in calendars
        ],
        "calendarRules": [
            busy_rule(calendar["id"], calendar["owner_email"])
            for calendar in calendars
        ],
        "events": [event_fixture(event) for event in data.get("events", [])],
    }

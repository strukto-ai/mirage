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
from datetime import datetime
from typing import Any
from zoneinfo import ZoneInfo

import httpx
import pytest
from mocks import gcal_wire as wire
from mocks import roster
from mocks.errors import Refused
from mocks.gcal_tools import CalendarTools
from mocks.gcal_wire import CalendarError
from mocks.mock import Mock
from mocks.personal import OwnReads
from sqlalchemy.exc import SQLAlchemyError

PAT, SAM, VAL = "pat.lee@x.com", "sam.ray@x.com", "val@pools.com"
CHICAGO = ZoneInfo("America/Chicago")
NINE = {"dateTime": "2026-07-08T09:00:00-05:00"}
TEN = {"dateTime": "2026-07-08T10:00:00-05:00"}


def event(named: str = "e1", *guests: str, **more: Any) -> dict:
    """An event of Pat's, as Calendar's API answers it.

    Args:
        named (str): its ID.
        *guests (str): who it invites; Pat too, when anyone.
        **more (Any): what else it says.
    """
    listed = [{"email": g, "responseStatus": "needsAction"} for g in guests]
    own = {"email": PAT, "responseStatus": "accepted", "self": True}
    return {
        "id": named,
        "iCalUID": f"{named}@google.com",
        "status": "confirmed",
        "summary": "Pool walk",
        "organizer": {"email": PAT, "self": True},
        "creator": {"email": PAT, "self": True},
        "start": NINE,
        "end": TEN,
        "created": "2026-07-01T14:00:00.000Z",
        "updated": "2026-07-01T14:00:00.000Z",
        **({"attendees": [*listed, own]} if guests else {}),
        **more,
    }


class Api:
    """Calendar's API over the events it is given; it keeps the calls it
    was made.

    Args:
        calendars (dict[str, list[dict]]): the events of each calendar.
        role (str): what the caller may do on one that is not theirs.
    """

    def __init__(
        self, calendars: dict[str, list[dict]], role: str = "writer"
    ) -> None:
        self.calendars = calendars
        self.role = role
        self.calls: list[tuple[str, str, dict]] = []

    def __call__(self, request: httpx.Request) -> httpx.Response:
        path = request.url.path.removeprefix("/calendar/v3/")
        if path == "/token":
            return httpx.Response(200, json={"access_token": "t"})
        body = json.loads(request.content) if request.content else {}
        if request.method != "GET":
            self.calls.append((request.method, path, body))
        if path.startswith("/_world") or path == "/reset":
            return httpx.Response(200, json={})
        _, named, *rest = path.split("/")
        if named not in self.calendars:
            return self.refuse(404, "Not Found")
        held = self.calendars[named]
        if not rest:
            row = {
                "id": named,
                "summary": "Pat",
                "timeZone": "America/Chicago",
            }
            return httpx.Response(200, json=row)
        role = "owner" if named == PAT else self.role
        if request.method != "GET" and role not in wire.ROLES[2:]:
            return self.refuse(403, "You need to have writer access")
        if rest == ["events"] or rest[2:] == ["instances"]:
            if request.method == "GET":
                return self.listed(named, held, request.url.params)
            return httpx.Response(200, json={**event("made"), **body})
        if rest[0] == "acl":
            rule = {"id": f"user:{SAM}", **body}
            held = {
                "etag": "a",
                "items": [{"id": rule["id"], "role": "reader"}],
            }
            return httpx.Response(200, json=rule if body else held)
        found = next((e for e in held if e["id"] == rest[1]), None)
        if found is None:
            return self.refuse(404, "Not Found")
        if request.method == "DELETE":
            if found["status"] == "cancelled":
                return self.refuse(410, "Resource has been deleted")
            return httpx.Response(204)
        return httpx.Response(200, json={**found, **body})

    def listed(
        self, named: str, held: list[dict], asked: httpx.QueryParams
    ) -> httpx.Response:
        """A page of two events.

        Args:
            named (str): the calendar.
            held (list[dict]): its events.
            asked (httpx.QueryParams): the request's parameters.
        """
        start = int(asked.get("pageToken", 0))
        more = {"nextPageToken": str(start + 2)} if held[start + 2 :] else {}
        role = "owner" if named == PAT else self.role
        page = {"accessRole": role, "summary": named, "timeZone": "UTC"}
        return httpx.Response(
            200, json={**page, "items": held[start : start + 2], **more}
        )

    @staticmethod
    def refuse(code: int, said: str) -> httpx.Response:
        """An error as the API answers it.

        Args:
            code (int): the HTTP status.
            said (str): what is wrong.
        """
        error = {"code": code, "message": said}
        return httpx.Response(code, json={"error": error})


class Company:
    """The company as an event tells it; it keeps what it was told."""

    def __init__(self) -> None:
        self.told: list[tuple[list[str], list[dict]]] = []

    async def rostered(self, address: str) -> bool:
        """Whether an address has an account: Ann alone, with no calendar.

        Args:
            address (str): the address.
        """
        return address.lower() == "ann@x.com"

    async def tell(self, met: list, mails: list, at: datetime) -> None:
        """Keep who an event invites and its mails.

        Args:
            met (list): who it invites.
            mails (list): the mails.
            at (datetime): when.
        """
        self.told.append((list(met), mails))


def calendar(api: Api, user: str = PAT) -> CalendarTools:
    """The env over ``api``.

    Args:
        api (Api): Calendar's API.
        user (str): who calls.
    """
    mock = Mock("http://calendar")
    mock.http = httpx.AsyncClient(
        base_url="http://calendar", transport=httpx.MockTransport(api)
    )
    env = CalendarTools(mock)
    env.people = {PAT: PAT, SAM: SAM}
    env.company = Company()
    env.user = lambda: user
    return env


def said(refused: Any) -> dict:
    """The error a refused call answers.

    Args:
        refused (Any): the tool's result.
    """
    assert refused.isError
    return json.loads(refused.content[0].text)["error"]


@pytest.mark.parametrize(
    ("asked", "found"),
    [
        ({}, 1),
        ({"timeMin": TEN["dateTime"]}, 0),
        ({"timeMin": NINE["dateTime"]}, 1),
        ({"timeMax": NINE["dateTime"]}, 0),
        ({"originalStart": "2026-07-08T14:00:00Z"}, 0),
    ],
)
async def test_an_event_that_does_not_repeat_is_its_only_instance(
    asked, found
):
    env = calendar(Api({PAT: [event()]}))
    listed = await env.gcal_list_instances("primary", "e1", **asked)
    assert listed["totalResults"] == found


@pytest.mark.parametrize(
    ("asked", "found"),
    [
        # Chicago's July 8 is 05:00 UTC on the 8th to 05:00 on the 9th.
        ({"timeMin": "2026-07-09T01:00:00Z"}, 1),
        ({"timeMin": "2026-07-09T05:00:00Z"}, 0),
        ({"timeMax": "2026-07-08T04:00:00Z"}, 0),
        ({"timeMax": "2026-07-08T06:00:00Z"}, 1),
    ],
)
async def test_a_whole_day_is_the_calendars_own(asked, found):
    day = {"start": {"date": "2026-07-08"}, "end": {"date": "2026-07-09"}}
    env = calendar(Api({PAT: [event(**day)]}))
    listed = await env.gcal_list_instances("primary", "e1", **asked)
    assert listed["totalResults"] == found


@pytest.mark.parametrize("series", [{}, {"recurrence": ["RRULE:X"]}])
async def test_an_instance_is_found_by_when_it_was_to_start(series):
    env = calendar(Api({PAT: [event(originalStartTime=NINE, **series)]}))
    for asked, found in (("14", 1), ("15", 0)):
        listed = await env.gcal_list_instances(
            "primary", "e1", originalStart=f"2026-07-08T{asked}:00:00Z"
        )
        assert listed["totalResults"] == found
    refused = said(
        await env.gcal_list_instances("primary", "e1", originalStart="x")
    )
    assert refused["code"] == 400


async def test_a_cancelled_event_is_an_instance_only_when_asked():
    env = calendar(Api({PAT: [event(status="cancelled")]}))
    for shown in (False, True):
        listed = await env.gcal_list_instances(
            "primary", "e1", showDeleted=shown
        )
        assert listed["totalResults"] == shown


async def test_an_invitation_lists_its_organizer_and_mails_the_guests():
    api = Api({PAT: []})
    env = calendar(api)
    guests = [{"email": SAM}, {"email": VAL}]
    made = await env.gcal_create_event(
        "primary",
        {"summary": "x", "start": NINE, "end": TEN, "attendees": guests},
        sendUpdates="all",
    )
    [(method, path, body)] = api.calls
    assert (method, path) == ("POST", f"calendars/{PAT}/events")
    own = {"email": PAT, "responseStatus": "accepted"}
    assert body["attendees"] == [*guests, own]
    assert (made["organizerEmail"], made["guestEmails"]) == (PAT, [SAM, VAL])
    [(met, [mail])] = env.company.told
    assert (met, mail["to"]) == ([SAM, VAL], [SAM, VAL])
    assert (mail["kind"], mail["sender"]) == ("calendar_invite", PAT)


@pytest.mark.parametrize(
    ("send", "mailed"),
    [("none", []), ("externalOnly", [[VAL]]), ("all", [[SAM, VAL]])],
)
async def test_every_guest_is_met_whoever_is_mailed(send, mailed):
    env = calendar(Api({PAT: []}))
    guests = [{"email": SAM}, {"email": VAL}]
    await env.gcal_create_event("primary", {"attendees": guests}, send)
    [(met, mails)] = env.company.told
    assert met == [SAM, VAL]
    assert [mail["to"] for mail in mails] == mailed


@pytest.mark.parametrize(
    ("guests", "listed"),
    [
        (None, None),
        ([], []),
        ([{"email": PAT.upper()}], [("accepted", PAT.upper())]),
        (
            [{"email": PAT, "responseStatus": "declined"}],
            [("declined", PAT)],
        ),
    ],
)
def test_an_organizer_is_listed_once_and_only_with_guests(guests, listed):
    asked = {"summary": "x"} | (
        {} if guests is None else {"attendees": guests}
    )
    sent = wire.hosted(asked, PAT)
    found = sent.get("attendees")
    assert (
        found and [(g["responseStatus"], g["email"]) for g in found]
    ) == listed


def test_a_calendar_that_is_nobodys_own_is_no_guest():
    asked = {"attendees": [{"email": SAM}]}
    assert wire.hosted(asked, "abc@group.calendar.google.com") == asked


async def test_a_guest_taken_off_an_event_is_told_it_is_off():
    api = Api({PAT: [event("e1", SAM, VAL)]})
    env = calendar(api)
    await env.gcal_patch_event(
        "primary", "e1", {"attendees": [{"email": SAM}]}, "all"
    )
    kinds = [
        (m["kind"], m["to"]) for _, mails in env.company.told for m in mails
    ]
    assert kinds == [("calendar_update", [SAM]), ("calendar_cancel", [VAL])]


async def test_a_guests_change_to_their_copy_tells_no_one():
    copy = event("e1", SAM, organizer={"email": SAM})
    env = calendar(Api({PAT: [copy]}))
    await env.gcal_patch_event("primary", "e1", {"summary": "y"}, "all")
    assert env.company.told == []


@pytest.mark.parametrize("hard", [False, True])
async def test_a_deleted_event_leaves_the_mock_only_when_asked(hard):
    api = Api({PAT: [event("e1", SAM)]})
    env = calendar(api)
    gone = await env.gcal_delete_event("primary", "e1", hard, "all")
    assert (gone["deleted"], gone["guestEmails"]) == (True, [SAM])
    [(_, [mail])] = env.company.told
    assert mail["kind"] == "calendar_cancel"
    assert mail["event_end"] is None
    assert [m for m, *_ in api.calls] == ["DELETE"] * (1 + hard)
    assert api.calls[-1][1].startswith("/_world/rows/events") == hard


async def test_what_is_left_of_a_moved_event_is_not_shown():
    left = {"id": "e1", "status": "cancelled"}
    env = calendar(Api({PAT: [left, event("e2")]}))
    lost = said(await env.gcal_get_event("primary", "e1"))
    assert (lost["code"], lost["message"]) == (404, "Event not found: e1")
    shown = await env.gcal_list_events("primary", showDeleted=True)
    assert [row["id"] for row in shown["items"]] == ["e2"]


async def test_a_list_is_whole_over_the_apis_pages_and_cut_by_ours():
    held = [event(f"e{n}") for n in range(5)]
    env = calendar(Api({PAT: held}))
    first = await env.gcal_list_events("primary", maxResults=4)
    assert (len(first["items"]), first["totalResults"]) == (4, 5)
    rest = await env.gcal_list_events(
        "primary", maxResults=4, pageToken=first["nextPageToken"]
    )
    assert [row["id"] for row in rest["items"]] == ["e4"]
    assert "nextPageToken" not in rest


@pytest.mark.parametrize("named", ["nobody@x.com", SAM])
async def test_a_calendar_with_only_busy_times_is_not_found(named):
    env = calendar(Api({PAT: [], SAM: [event()]}, "freeBusyReader"))
    lost = said(await env.gcal_list_events(named))
    assert lost["message"] == f"Calendar not found: {named}"
    assert lost["errors"][0]["reason"] == "notFound"


async def test_an_answer_goes_on_the_organizers_list_and_back_to_them():
    api = Api({SAM: [event("e1", SAM)], PAT: []})
    api.calendars[SAM][0] |= {"organizer": {"email": PAT}}
    env = calendar(api, SAM)
    done = await env.gcal_respond_to_event("primary", "e1", SAM, "declined")
    assert (done["responderEmail"], done["responseStatus"]) == (
        SAM,
        "declined",
    )
    [(method, _, body)] = api.calls
    assert method == "PATCH"
    assert {g["email"]: g["responseStatus"] for g in body["attendees"]} == {
        SAM: "declined",
        PAT: "accepted",
    }
    [(met, [mail])] = env.company.told
    assert (met, mail["to"], mail["body"]) == ([], [PAT], "declined")


@pytest.mark.parametrize("change", ["gcal_patch_event", "gcal_update_event"])
async def test_a_change_to_a_hidden_event_is_refused(change):
    hidden = event(visibility="private")
    del hidden["organizer"]
    env = calendar(Api({SAM: [hidden]}, "reader"))
    body = {"summary": "y", "attendees": [{"email": VAL}]}
    refused = said(await getattr(env, change)(SAM, "e1", body))
    assert refused["code"] == 403


@pytest.mark.parametrize("role", ["reader", "freeBusyReader"])
async def test_an_answer_never_lands_on_another_event_of_the_same_id(role):
    theirs = event("abcde", organizer={"email": SAM})
    theirs["attendees"] = [{"email": PAT}]
    copy = {**theirs, "id": "abcde_1"}
    api = Api({PAT: [event("abcde", VAL), copy], SAM: [theirs]}, role)
    await calendar(api).gcal_respond_to_event(SAM, "abcde", PAT, "accepted")
    [(_, path, _)] = api.calls
    assert path == f"calendars/{PAT}/events/abcde_1"


async def test_an_answer_with_no_copy_leaves_the_event_of_the_same_id():
    theirs = event("abcde", organizer={"email": SAM})
    api = Api({PAT: [event("abcde", VAL)], SAM: [theirs]}, "reader")
    refused = said(
        await calendar(api).gcal_respond_to_event(
            SAM, "abcde", PAT, "accepted"
        )
    )
    assert (refused["code"], api.calls) == (403, [])


@pytest.mark.parametrize(
    ("mine", "answered"),
    [
        ({}, True),
        ({"organizer": {"email": PAT, "self": True}}, False),
        ({"start": {"dateTime": "2026-07-08T07:00:00-05:00"}}, False),
        ({"iCalUID": "other@google.com"}, False),
        ({"organizer": {"email": SAM}}, True),
        (
            {
                "organizer": {"email": SAM},
                "start": {"dateTime": "2026-07-08T07:00:00-05:00"},
            },
            False,
        ),
    ],
)
async def test_a_guest_answers_from_a_calendar_that_hides_the_organizer(
    mine, answered
):
    copy = event("v1", organizer={"email": VAL}, attendees=[{"email": PAT}])
    busy = {**copy, "visibility": "private"}
    del busy["organizer"], busy["attendees"]
    api = Api({PAT: [{**copy, **mine}], SAM: [busy]}, "freeBusyReader")
    done = await calendar(api).gcal_respond_to_event(
        SAM, "v1", PAT, "accepted"
    )
    if answered:
        [(_, path, _)] = api.calls
        assert path == f"calendars/{PAT}/events/v1"
    else:
        assert (said(done)["code"], api.calls) == (404, [])


async def test_an_answer_needs_the_same_icaluid_too():
    held = {"organizer": {"email": SAM}, "attendees": [{"email": PAT}]}
    other = event("abcde", iCalUID="x@google.com", **held)
    copy = event("p1", iCalUID="y@google.com", **held)
    theirs = event("abcde", iCalUID="y@google.com", **held)
    api = Api({PAT: [other, copy], SAM: [theirs]}, "reader")
    await calendar(api).gcal_respond_to_event(SAM, "abcde", PAT, "accepted")
    [(_, path, _)] = api.calls
    assert path == f"calendars/{PAT}/events/p1"


def repeated(named: str, *days: str, series: bool = True) -> list[dict]:
    """A daily event of Sam's that Pat is a guest of, and its instances.

    Args:
        named (str): the ID of the series on the calendar it is for.
        *days (str): the days of July that are rows of their own.
        series (bool): whether the series itself is there.
    """
    said = {
        "organizer": {"email": SAM},
        "attendees": [{"email": PAT}],
        "iCalUID": "s1@google.com",
    }
    rows = [
        event(
            f"{named}_202607{day}T140000Z",
            recurringEventId=named,
            originalStartTime={"dateTime": f"2026-07-{day}T09:00:00-05:00"},
            **said,
        )
        for day in days
    ]
    whole = event(named, recurrence=["RRULE:FREQ=DAILY"], **said)
    return [*rows, whole] if series else rows


@pytest.mark.parametrize("series", [True, False])
@pytest.mark.parametrize(
    ("asked", "answered"),
    [("s1_20260709T140000Z", "c1_20260709T140000Z"), ("s1", "c1")],
)
async def test_an_answer_is_for_the_instance_or_the_series_named(
    asked, answered, series
):
    mine = repeated("c1", "08", "09", series=series)
    api = Api({PAT: mine, SAM: repeated("s1", "08", "09")}, "reader")
    done = await calendar(api).gcal_respond_to_event(
        SAM, asked, PAT, "accepted"
    )
    if answered not in [e["id"] for e in mine]:
        assert (said(done)["code"], len(api.calls)) == (403, 1)
        return
    [(_, path, _)] = api.calls
    assert path == f"calendars/{PAT}/events/{answered}"


DAILY = {"recurrence": ["RRULE:FREQ=DAILY"]}


@pytest.mark.parametrize(
    ("theirs", "mine", "role", "answered"),
    [
        (DAILY, [{}], "reader", None),
        (DAILY, [{}, DAILY], "reader", "c1"),
        ({}, [DAILY], "reader", None),
        ({}, [DAILY, {}], "reader", "c1"),
        # Busy times alone don't say whether an event repeats.
        (DAILY, [DAILY], "freeBusyReader", "c0"),
        ({}, [{}], "freeBusyReader", "c0"),
    ],
)
async def test_a_series_is_answered_only_on_a_series(
    theirs, mine, role, answered
):
    said_by = {
        "organizer": {"email": VAL},
        "attendees": [{"email": PAT}],
        "iCalUID": "s1@google.com",
    }
    source = event("s1", **said_by, **theirs)
    if role == "freeBusyReader":
        for hidden in ("organizer", "attendees", "recurrence"):
            source.pop(hidden, None)
    held = [event(f"c{n}", **said_by, **kind) for n, kind in enumerate(mine)]
    api = Api({PAT: held, SAM: [source]}, role)
    done = await calendar(api).gcal_respond_to_event(
        SAM, "s1", PAT, "accepted"
    )
    if answered is None:
        assert said(done)["code"] == 403
        assert not [
            c for c in api.calls if c[1].startswith(f"calendars/{PAT}")
        ]
        return
    [(_, path, _)] = api.calls
    assert path == f"calendars/{PAT}/events/{answered}"


@pytest.mark.parametrize(("theirs", "mine"), [(DAILY, {}), ({}, DAILY)])
async def test_a_series_is_no_copy_of_a_one_off_with_its_id(theirs, mine):
    said_by = {"organizer": {"email": VAL}, "attendees": [{"email": PAT}]}
    held = event("s1", **said_by, **mine)
    source = event("s1", **said_by, **theirs)
    api = Api({PAT: [held], SAM: [source]}, "reader")
    done = await calendar(api).gcal_respond_to_event(
        SAM, "s1", PAT, "accepted"
    )
    assert said(done)["code"] == 403
    assert not [c for c in api.calls if c[1].startswith(f"calendars/{PAT}")]


async def test_one_day_is_found_where_only_busy_times_show():
    busy = repeated("s1", "08", "09")
    for row in busy:
        for hidden in ("organizer", "attendees", "recurrence"):
            row.pop(hidden, None)
    mine = repeated("c1", "08", "09")
    api = Api({PAT: mine, SAM: busy}, "freeBusyReader")
    await calendar(api).gcal_respond_to_event(
        SAM, "s1_20260709T140000Z", PAT, "accepted"
    )
    [(_, path, _)] = api.calls
    assert path == f"calendars/{PAT}/events/c1_20260709T140000Z"


async def test_a_cancelled_event_with_no_time_has_no_copy():
    gone = event("v1", status="cancelled", start={}, end={})
    del gone["organizer"]
    copy = event("v1", organizer={"email": VAL}, attendees=[{"email": PAT}])
    api = Api({PAT: [copy], SAM: [gone]}, "freeBusyReader")
    done = await calendar(api).gcal_respond_to_event(
        SAM, "v1", PAT, "accepted"
    )
    assert (said(done)["code"], api.calls) == (404, [])


async def test_an_answer_to_an_unseen_series_is_not_for_one_day():
    mine = repeated("c1", "08", "09")
    api = Api({PAT: mine})
    await calendar(api).gcal_respond_to_event(SAM, "s1", PAT, "accepted")
    [(_, path, _)] = api.calls
    assert path == f"calendars/{PAT}/events/c1"


async def test_a_guest_answers_from_another_guests_calendar():
    held = {"organizer": {"email": VAL}, "iCalUID": "o1@google.com"}
    mine = event("p1", attendees=[{"email": PAT}], **held)
    api = Api({PAT: [mine], SAM: [event("s1", **held)]}, "reader")
    await calendar(api).gcal_respond_to_event(SAM, "s1", PAT, "accepted")
    [(_, path, _)] = api.calls
    assert path == f"calendars/{PAT}/events/p1"


async def test_a_guest_answers_on_a_calendar_they_cannot_read():
    copy = event("e1", organizer={"email": SAM}, attendees=[{"email": PAT}])
    api = Api({PAT: [event("e0"), copy], SAM: [copy]}, "freeBusyReader")
    env = calendar(api)
    done = await env.gcal_respond_to_event(SAM, "e1", PAT, "accepted")
    assert done["responseStatus"] == "accepted"
    [(_, path, _)] = api.calls
    assert path == f"calendars/{PAT}/events/e1"


@pytest.mark.parametrize("role", ["freeBusyReader", "reader", "writer"])
async def test_a_guest_answers_for_one_instance_on_their_own_copy(role):
    one = "e1_20260528T150000Z"
    theirs = event(one, organizer={"email": SAM})
    api = Api({PAT: [], SAM: [theirs]}, role)
    api.calendars[PAT] = [
        event("e0"),
        event(one, organizer={"email": SAM}, attendees=[{"email": PAT}]),
    ]
    env = calendar(api)

    async def listing(*_: str, **__: str) -> tuple[dict, list]:
        return {}, []

    env.listing = listing
    done = await env.gcal_respond_to_event(SAM, one, PAT, "accepted")
    assert done["responseStatus"] == "accepted"
    [(_, path, _)] = api.calls
    assert path == f"calendars/{PAT}/events/{one}"


TIMES = {"start": NINE, "end": TEN}


@pytest.mark.parametrize(
    ("call", "words"),
    [
        (
            lambda e: e.gcal_create_event("primary", {"title": "x", **TIMES}),
            "\"title\" at 'event'",
        ),
        (
            lambda e: e.gcal_patch_event(
                "primary", "e1", {"start": {"datetime": "x"}}
            ),
            "\"datetime\" at 'event.start'",
        ),
        (
            lambda e: e.gcal_update_event(
                "primary", "e1", {"attendees": [{"mail": SAM}], **TIMES}
            ),
            "\"mail\" at 'event.attendees[0]'",
        ),
        (
            lambda e: e.gcal_patch_event(
                "primary", "e1", {"reminders": {"override": []}}
            ),
            "\"override\" at 'event.reminders'",
        ),
        (
            lambda e: e.gcal_import_event(
                "primary", {"attendee": [], **TIMES}
            ),
            "\"attendee\" at 'event'",
        ),
        (
            lambda e: e.gcal_insert_calendar({"title": "x"}),
            "\"title\" at 'calendar'",
        ),
        (
            lambda e: e.gcal_insert_acl("primary", {"Role": "reader"}),
            "\"Role\" at 'aclRule'",
        ),
        (
            lambda e: e.gcal_patch_calendar("primary", {"title": "x"}),
            "\"title\" at 'calendar'",
        ),
        (
            lambda e: e.gcal_patch_calendar_list_entry(
                "primary", {"color": "1"}
            ),
            "\"color\" at 'calendarListEntry'",
        ),
        (
            lambda e: e.gcal_insert_acl(
                "primary", {"role": "reader", "scope": {"email": SAM}}
            ),
            "\"email\" at 'aclRule.scope'",
        ),
    ],
)
async def test_a_field_calendar_has_none_of_is_refused(call, words):
    api = Api({PAT: [event("e1", SAM)]})
    refused = said(await call(calendar(api)))
    assert refused["code"] == 400
    assert words in refused["message"]
    assert api.calls == []


async def test_an_event_can_be_sent_back_as_it_was_read():
    api = Api({PAT: [event("e1", SAM)]})
    env = calendar(api)
    read = await env.gcal_get_event("primary", "e1")
    await env.gcal_update_event("primary", "e1", read)
    [(method, _, _)] = api.calls
    assert method == "PUT"


async def test_a_change_of_the_guests_keeps_the_organizer_on_the_list():
    api = Api({PAT: [event("e1", SAM)]})
    await calendar(api).gcal_patch_event(
        "primary", "e1", {"attendees": [{"email": SAM}]}
    )
    [(_, _, sent)] = api.calls
    assert [g["email"] for g in sent["attendees"]] == [SAM, PAT]


async def test_an_event_on_a_made_calendar_is_its_owners():
    val, made = "val@pools.com", f"turns{wire.SHARED}"
    host = {"organizer": {"email": made, "self": True}}
    held = event("e1", val, creator={"email": SAM}, **host)
    env = calendar(Api({PAT: [], SAM: [], made: [held]}), SAM)
    env.owners = {made: PAT}
    changed = await env.gcal_patch_event(made, "e1", {"summary": "x"}, "all")
    assert changed["organizerEmail"] == PAT
    [(_, [mail])] = env.company.told
    assert (mail["sender"], mail["organizer"]) == (PAT, PAT)
    env.user = lambda: PAT
    done = await env.gcal_respond_to_event(made, "e1", PAT, "accepted")
    assert done["responseStatus"] == "accepted"
    held["organizer"] = {"email": made}
    env = calendar(Api({val: [held]}), val)
    env.people[val] = val
    env.owners = {made: PAT}
    await env.gcal_respond_to_event("primary", "e1", val, "declined")
    [(_, [mail])] = env.company.told
    assert mail["to"] == [PAT]


async def test_a_published_calendar_beside_the_primary_has_an_owner(
    monkeypatch,
):
    async def record(*_: Any) -> None:
        return None

    monkeypatch.setattr(roster, "record", record)
    env = calendar(Api({}))
    env.mock.spawned = True
    rows = [
        {"id": named, "summary": "x", "timeZone": "UTC", "owner_email": PAT}
        for named in (PAT, "turns")
    ]
    await env.load({"calendars": rows})
    assert env.owners == {"turns": PAT}


async def test_who_makes_a_calendar_owns_it():
    env = calendar(Api({PAT: []}))

    async def api(method: str, path: str, body: dict | None = None) -> dict:
        return {"id": "turns", "timeZone": "UTC", **(body or {})}

    env.api = api
    await env.gcal_insert_calendar({"summary": "Turns"})
    assert env.owners == {"turns": PAT}


async def test_a_change_stands_when_the_gateways_clock_is_down(caplog):
    env = calendar(Api({PAT: [event("e1", SAM)]}))

    async def down() -> None:
        raise httpx.ConnectError("down")

    env.now = down
    with caplog.at_level("WARNING"):
        gone = await env.gcal_delete_event("primary", "e1", True, "all")
    assert gone["deleted"]
    assert "mail" in caplog.text


@pytest.mark.parametrize(
    ("where", "host"),
    [(PAT, SAM), (SAM, PAT), ("turns", SAM)],
    ids=["their calendar", "organizer", "one they made"],
)
async def test_who_is_not_on_the_list_answers_their_own_event(where, host):
    held = event("e1", organizer={"email": host}, attendees=[])
    env = calendar(Api({PAT: [], where: [held]}))
    env.owners = {"turns": PAT}
    done = await env.gcal_respond_to_event(where, "e1", PAT, "accepted")
    assert [g["email"] for g in done["attendees"]] == [PAT]


async def test_a_published_copy_is_found_by_the_organizers_id():
    copy = event("e1_ab12", organizer={"email": SAM}, iCalUID="e1@google.com")
    copy["attendees"] = [{"email": PAT}]
    theirs = event("e1", organizer={"email": SAM})
    api = Api({PAT: [event("e0"), copy], SAM: [theirs]})
    await calendar(api).gcal_respond_to_event(SAM, "e1", PAT, "accepted")
    [(_, path, _)] = api.calls
    assert path == f"calendars/{PAT}/events/e1_ab12"


async def test_a_calendar_is_named_as_its_owner_is():
    held = [event("e1")]
    env = calendar(Api({PAT: [], SAM: held, SAM.upper(): held}))
    gone = await env.gcal_delete_event(SAM.upper(), "e1", True)
    assert gone["calendarId"] == SAM


@pytest.mark.parametrize(
    ("args", "code", "words"),
    [
        (("primary", "e1", SAM, "accepted"), 403, "on behalf of"),
        (("primary", "e1", PAT, "yes"), 400, "invalid responseStatus"),
        ((SAM, "e2", PAT, "accepted"), 403, "not one of its"),
    ],
)
async def test_an_answer_no_one_may_give_is_refused(args, code, words):
    other = event("e2", SAM, organizer={"email": SAM})
    other["attendees"] = other["attendees"][:1]
    other["organizer"]["self"] = True
    env = calendar(Api({PAT: [event("e1", SAM)], SAM: [other]}))
    refused = said(await env.gcal_respond_to_event(*args))
    assert refused["code"] == code
    assert words in refused["message"]


@pytest.mark.parametrize(
    ("role", "notify", "mailed"),
    [("writer", True, 1), ("writer", False, 0), ("none", True, 0)],
)
async def test_a_share_is_mailed_unless_it_gives_nothing(role, notify, mailed):
    api = Api({PAT: []})
    env = calendar(api)

    async def titled(named: str) -> dict:
        return {"summary": "Pat"}

    env.resource = titled
    rule = {"role": role, "scope": {"type": "user", "value": SAM}}
    await env.gcal_insert_acl("primary", rule, notify)
    mails = [mail for _, held in env.company.told for mail in held]
    assert len(mails) == mailed
    assert all(mail["to"] == [SAM] for mail in mails)


async def test_a_share_whose_mail_has_no_title_is_not_made():
    api = Api({PAT: []})
    env = calendar(api)

    async def down(named: str) -> dict:
        raise Refused(503, "down")

    env.resource = down
    rule = {"role": "writer", "scope": {"type": "user", "value": SAM}}
    with pytest.raises(Refused):
        await env.gcal_insert_acl("primary", rule)
    assert api.calls == []


@pytest.mark.parametrize("readable", [True, False])
async def test_a_moved_event_is_told_of_whether_or_not_it_is_read(readable):
    there = {"organizer": {"email": SAM, "self": True}}
    api = Api({PAT: [event("e1", VAL)], SAM: [event("e1", VAL, **there)]})
    env = calendar(api)
    ask = env.api

    async def api_of(method: str, path: str, *more: Any, **named: Any) -> dict:
        if method == "GET" and "sam.ray" in path and "/e1" in path:
            if not readable:
                raise Refused(503, "down")
        answer = await ask(method, path, *more, **named)
        if path.endswith("/move"):
            left = {"status": "cancelled", "organizer": {"email": SAM}}
            return {**answer, **left}
        return answer

    env.api = api_of
    moved = await env.gcal_move_event("primary", "e1", SAM, "all")
    assert (moved["id"], moved["status"]) == ("e1", "confirmed")
    assert moved["organizerEmail"] == SAM
    [(_, [mail])] = env.company.told
    assert (mail["kind"], mail["sender"]) == ("calendar_update", SAM)
    assert VAL in mail["to"]


async def test_an_event_is_made_when_no_one_can_say_who_is_outside():
    env = calendar(Api({PAT: []}))

    async def down(address: str) -> bool:
        if not env.mock.http._transport.handler.calls:
            return False
        raise SQLAlchemyError("down")

    env.company.rostered = down
    made = await env.gcal_create_event(
        "primary", {"attendees": [{"email": VAL}]}, "externalOnly"
    )
    assert made["id"] == "made"


async def test_the_shares_of_a_calendar_are_listed():
    listed = await calendar(Api({PAT: []})).gcal_list_acl("primary")
    assert (listed["etag"], len(listed["items"])) == ("a", 1)


async def test_a_share_that_was_there_already_is_not_mailed_again():
    env = calendar(Api({PAT: []}))
    rule = {"role": "reader", "scope": {"type": "user", "value": SAM}}
    await env.gcal_insert_acl("primary", rule)
    assert env.company.told == []


async def test_an_instance_is_deleted_once_and_keeps_its_row():
    api = Api({PAT: [event("e1", SAM, recurringEventId="e0")]})
    env = calendar(api)
    await env.gcal_delete_event("primary", "e1", True, "all")
    assert [method for method, *_ in api.calls] == ["DELETE"]
    assert len(env.company.told) == 1
    api.calendars[PAT][0]["status"] = "cancelled"
    refused = said(await env.gcal_delete_event("primary", "e1", True, "all"))
    assert refused["code"] == 410


async def test_a_hard_delete_takes_every_instance_that_is_a_row():
    held = [
        event("e1", SAM, status="cancelled"),
        event("e9", recurringEventId="e1"),
        event("e1_20260709T140000Z", status="cancelled"),
        event("e1_20260710", status="cancelled"),
        event("e1_ab12"),
    ]
    api = Api({PAT: held})
    env = calendar(api)
    gone: list[str] = []

    async def remove(_: str, **row: str) -> None:
        gone.append(row["id"])

    env.mock.remove = remove
    await env.gcal_delete_event("primary", "e1", True, "all")
    assert gone == [one["id"] for one in held[:4]]
    assert env.company.told == []


async def test_a_cancelled_event_is_not_deleted_again():
    env = calendar(Api({PAT: [event("e1", SAM, status="cancelled")]}))
    refused = said(await env.gcal_delete_event("primary", "e1"))
    assert refused["code"] == 410
    assert env.company.told == []


async def test_only_a_writer_hard_deletes_a_cancelled_event():
    api = Api({PAT: [], SAM: [event("e1", status="cancelled")]}, "reader")
    env = calendar(api)
    refused = said(await env.gcal_delete_event(SAM, "e1", True))
    assert refused["code"] == 403
    assert [method for method, *_ in api.calls] == ["DELETE"]


async def test_someone_with_no_account_is_told_so():
    env = calendar(Api({}), "eve@y.com")
    refused = await env.gcal_list_events("primary")
    assert refused.isError
    answer = json.loads(refused.content[0].text)
    assert answer["reason"] == "unknown_identity"


async def test_someone_with_an_account_and_no_calendar_gets_one():
    api = Api({"ann@x.com": []})
    env = calendar(api, "ann@x.com")
    await env.gcal_list_events("primary")
    await env.gcal_list_events("primary")
    added = [body for _, path, body in api.calls if path == "/_world/rows"]
    # Everyone in the domain sees when they are busy, as a published one's.
    rule = {
        "calendarId": "ann@x.com",
        "scope": "domain",
        "value": "x.com",
        "role": "freeBusyReader",
    }
    assert added == [
        {"gmailUsers": [{"email": "ann@x.com"}], "calendarRules": [rule]}
    ]


@pytest.mark.parametrize(
    "write",
    [
        lambda e, body: e.gcal_create_event("primary", body),
        lambda e, body: e.gcal_patch_event("primary", "e1", body),
        lambda e, body: e.gcal_import_event("primary", body),
    ],
)
async def test_a_guest_with_no_calendar_has_one_before_the_write(write):
    api = Api({PAT: [event()]})
    env = calendar(api)
    await write(env, {"attendees": [{"email": "Ann@x.com"}, {"email": VAL}]})
    seats = [i for i, (_, path, _) in enumerate(api.calls) if "_world" in path]
    assert seats == [0]
    assert api.calls[0][2]["gmailUsers"] == [{"email": "ann@x.com"}]
    assert len(api.calls) == 2


@pytest.mark.parametrize("named", ["..", ".", ""])
@pytest.mark.parametrize(
    "call",
    [
        lambda e, named: e.gcal_delete_event("primary", named),
        lambda e, named: e.gcal_delete_acl("primary", named),
        lambda e, named: e.gcal_patch_event("primary", named, {}),
        lambda e, named: e.gcal_get_event("primary", named),
        lambda e, named: e.gcal_delete_calendar(named),
    ],
)
async def test_an_id_that_is_no_name_reaches_nothing(call, named):
    api = Api({PAT: [event()]})
    refused = said(await call(calendar(api), named))
    assert refused["code"] == 404
    assert api.calls == []


@pytest.mark.parametrize(
    ("field", "value"),
    [
        ("recurrence", "RRULE:FREQ=DAILY"),
        ("recurrence", [5]),
        ("reminders", "none"),
        ("attendees", {"email": SAM}),
        ("attachments", {"fileUrl": "x"}),
        ("conferenceData", "meet"),
    ],
)
async def test_a_field_of_the_wrong_shape_is_refused(field, value):
    api = Api({PAT: [event()]})
    env = calendar(api)
    for answer in (
        await env.gcal_create_event("primary", {field: value}),
        await env.gcal_patch_event("primary", "e1", {field: value}),
    ):
        refused = said(answer)
        assert (refused["code"], field in refused["message"]) == (400, True)
    assert api.calls == []


async def test_a_write_keeps_its_files_and_its_meeting():
    api = Api({PAT: [event()]})
    env = calendar(api)
    asked = []
    ask = env.request

    async def seen(method: str, path: str, **sent: Any) -> httpx.Response:
        if method != "GET":
            asked.append(sent["params"])
        return await ask(method, path, **sent)

    env.request = seen
    await env.gcal_create_event("primary", {"summary": "x"})
    await env.gcal_patch_event("primary", "e1", {"summary": "x"})
    await env.gcal_update_event("primary", "e1", {"summary": "x"})
    assert [
        (
            p["conferenceDataVersion"],
            p["supportsAttachments"],
            p["sendUpdates"],
        )
        for p in asked
    ] == [(1, "true", "none")] * 3


async def test_a_calendars_id_is_taken_in_any_case():
    crew = "c1@group.calendar.google.com"
    there = {"organizer": {"email": crew, "self": True}}
    api = Api({crew: [event("e1", SAM, **there)]}, "owner")
    env = calendar(api)
    env.owners = {crew: PAT}
    answer = Api.__call__

    def either(request: httpx.Request) -> httpx.Response:
        request.url = request.url.copy_with(
            path=request.url.path.replace(crew.upper(), crew)
        )
        return answer(api, request)

    env.mock.http = httpx.AsyncClient(
        base_url="http://calendar", transport=httpx.MockTransport(either)
    )
    assert await env.calendar(crew.upper()) == crew


@pytest.mark.parametrize(
    ("send", "answer", "mails"),
    [
        ("all", "accepted", ["calendar_rsvp"]),
        ("all", "needsAction", []),
        ("none", "accepted", []),
    ],
)
async def test_a_guest_who_answers_by_a_change_tells_the_organizer(
    send, answer, mails
):
    copy = event("e1", organizer={"email": SAM}, attendees=[{"email": PAT}])
    env = calendar(Api({PAT: [copy]}))
    mine = {"email": PAT, "responseStatus": answer}
    await env.gcal_patch_event("primary", "e1", {"attendees": [mine]}, send)
    told = [mail for _, held in env.company.told for mail in held]
    assert [mail["kind"] for mail in told] == mails
    assert all(m["to"] == [SAM] and m["body"] == answer for m in told)


async def test_an_event_is_made_when_the_gateway_names_no_time():
    env = calendar(Api({PAT: []}))

    async def odd() -> datetime:
        raise KeyError("virtual_time")

    env.now = odd
    made = await env.gcal_create_event(
        "primary", {"attendees": [{"email": SAM}]}, "all"
    )
    assert made["id"] == "made"


@pytest.mark.parametrize(
    "call",
    [
        lambda e: e.gcal_import_event("primary", {"organizer": {"email": 5}}),
        lambda e: e.gcal_insert_calendar_list_entry({"id": 5}),
    ],
)
async def test_an_address_that_is_no_text_does_not_break_a_tool(call):
    answer = await call(calendar(Api({PAT: []})))
    assert isinstance(answer, dict) or said(answer)["code"] in (400, 404)


async def test_every_share_is_read_before_one_is_mailed():
    env = calendar(Api({PAT: []}))
    ask = env.api

    async def paged(method: str, path: str, *more: Any, **named: Any) -> dict:
        if method != "GET" or not path.endswith("/acl"):
            return await ask(method, path, *more, **named)
        params = named.get("params") or {}
        if "pageToken" not in params:
            return {"items": [], "etag": "a", "nextPageToken": "2"}
        rule = {"id": f"user:{SAM}", "role": "reader"}
        return {"items": [rule], "etag": "a"}

    env.api = paged
    rule = {"role": "reader", "scope": {"type": "user", "value": SAM}}
    await env.gcal_insert_acl("primary", rule)
    assert env.company.told == []


async def test_a_move_to_the_calendar_it_is_on_tells_no_one():
    env = calendar(Api({PAT: [event("e1", SAM)]}))
    await env.gcal_move_event("primary", "e1", "primary", "all")
    assert env.company.told == []


def test_an_agenda_puts_an_event_on_each_day_it_reaches():
    whole = event(
        "a", start={"date": "2026-07-08"}, end={"date": "2026-07-09"}
    )
    late = event(
        "b",
        start={"dateTime": "2026-07-08T23:00:00-05:00"},
        end={"dateTime": "2026-07-09T01:00:00-05:00"},
    )
    until = event(
        "c", start=TEN, end={"dateTime": "2026-07-09T00:00:00-05:00"}
    )
    found = [(PAT, e) for e in (late, until, whole)]
    days = wire.agenda(found, datetime(2026, 7, 8).date(), 2, PAT, CHICAGO)
    shown = [[row["id"] for row in day["events"]] for day in days]
    assert shown == [["a", "c", "b"], ["b"]]


@pytest.mark.parametrize(
    ("query", "found"),
    [(None, True), ("walk POOL", True), ("sam.ray", True), ("roof", False)],
)
def test_a_search_needs_each_word_somewhere(query, found):
    assert wire.matches(event("e1", SAM), query) == found


@pytest.mark.parametrize(
    ("named", "color", "shown"),
    [
        (PAT, "14", None),
        (PAT, "3", "3"),
        ("a@group.calendar.google.com", "3", None),
        ("a@group.calendar.google.com", "14", "14"),
    ],
)
def test_a_calendars_color_is_shown_once_it_was_chosen(named, color, shown):
    row = wire.entry_row({"id": named, "colorId": color})
    assert row.get("colorId") == shown


def test_a_published_calendar_keeps_who_it_is_of_and_who_sees_it():
    own = {"id": PAT, "summary": PAT, "timeZone": "UTC", "owner_email": PAT}
    made = {**own, "id": "c1", "summary": "Turns"}
    published = {
        **event("e1", SAM),
        "calendar_id": PAT,
        "recurrence": ["RRULE:FREQ=DAILY"],
    }
    rows = wire.calendar_rows(
        {"calendars": [own, made], "events": [published]}
    )
    assert rows["gmailUsers"] == [{"email": PAT}]
    assert [c["owner"] for c in rows["calendars"]] == [None, PAT]
    assert {r["value"] for r in rows["calendarRules"]} == {"x.com"}
    [held] = rows["events"]
    assert "self" not in held["attendees"]
    assert "recurrence" not in json.loads(held["details"])


def test_a_published_share_is_not_dropped_in_silence():
    shared = {"id": PAT, "owner_email": PAT, "shared_with_emails": [SAM]}
    with pytest.raises(ValueError, match="shares"):
        wire.calendar_rows({"calendars": [shared]})


@pytest.mark.parametrize(
    ("call", "words"),
    [
        (lambda: wire.bound("timeMin", "2026-07-08"), "RFC 3339"),
        (lambda: wire.bound("timeMin", "2026-07-08T09:00:00"), "RFC 3339"),
        (
            lambda: wire.window(NINE["dateTime"], NINE["dateTime"]),
            "range is empty",
        ),
        (lambda: wire.page([], 0, None, 9), "maxResults"),
        (lambda: wire.page([], 1, "zz", 9), "pageToken"),
        (lambda: wire.zone("Mars/Base"), "Mars/Base"),
    ],
)
def test_an_argument_no_read_can_use_is_refused(call, words):
    with pytest.raises(CalendarError, match=words):
        call()


async def test_the_proxy_lets_a_person_read_their_calendar_and_not_write():
    env = calendar(Api({PAT: []}))
    gate = OwnReads("/calendar/", env.enter)
    own = [("Authorization", f"Bearer t:{PAT}")]
    path = "/calendar/v3/calendars/primary/events"
    assert await gate("GET", path, own) == own
    assert await gate("POST", "/token", []) == []
    for method, where, headers, code in (
        ("POST", path, own, 403),
        ("GET", "/_world/rows", own, 403),
        ("GET", path, [("Authorization", "Bearer t:eve@y.com")], 401),
        ("GET", path, [], 401),
    ):
        with pytest.raises(Refused) as refused:
            await gate(method, where, headers)
        assert refused.value.status == code


async def test_a_reader_who_signed_in_at_drive_is_signed_in_here_once():
    issued: list[str] = []

    def mock(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/token":
            asked = httpx.QueryParams(request.content.decode())
            issued.append(asked["refresh_token"])
            return httpx.Response(200, json={"access_token": issued[-1]})
        token = request.headers["authorization"].removeprefix("Bearer ")
        return httpx.Response(200 if token in issued else 401, json={})

    env = calendar(mock)
    asked = httpx.AsyncClient(
        base_url="http://gcalendar",
        transport=httpx.ASGITransport(app=env.proxy(env.mock.http)),
    )
    path = "/calendar/v3/calendars/primary/events"
    for _ in range(2):
        read = await asked.get(
            path, headers={"authorization": f"Bearer default:{PAT}"}
        )
        assert read.status_code == 200
    stranger = await asked.get(
        path, headers={"authorization": "Bearer default:eve@y.com"}
    )
    assert stranger.status_code == 401
    assert issued == [f"default:{PAT}"]


async def test_a_calendar_seen_only_as_busy_is_not_found():
    env = calendar(Api({SAM: [event()]}, "freeBusyReader"))
    refused = said(await env.gcal_get_event(SAM, "e1"))
    assert refused["message"] == f"Calendar not found: {SAM}"


async def test_new_data_drops_the_answers_of_the_old(monkeypatch):
    async def record(*_: Any) -> None:
        return None

    monkeypatch.setattr(roster, "record", record)
    env = calendar(Api({}))
    env.mock.spawned = True
    env.jobs, env.owners = {"j1": {}}, {"c1": PAT}
    await env.load({"calendars": [], "events": []})
    assert (env.jobs, env.owners, env.people) == ({}, {}, {})

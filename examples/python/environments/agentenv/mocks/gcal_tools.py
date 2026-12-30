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

import asyncio
import logging
from collections.abc import Iterable
from contextlib import AbstractContextManager
from datetime import date, datetime, timedelta
from typing import Any, Literal
from urllib.parse import quote

import httpx
from agentenv_protocol import environment_card
from mocks import gcal_wire as wire
from mocks import roster
from mocks.company import Company
from mocks.errors import Refused, UnknownIdentity
from mocks.gateway import ToolGateway
from mocks.gcal_wire import CANCELLED, CalendarError
from mocks.gcal_writes import CalendarWrites
from mocks.google import SignedIn
from mocks.jobs import Jobs
from mocks.mock import Mock
from mocks.personal import OwnReads
from mocks.proxy import Proxied, Proxy
from mocks.service import UNREAD
from mocks.tools import tool
from services import PROXIED_PORT
from sqlalchemy.exc import SQLAlchemyError

logger = logging.getLogger(__name__)

# The most rows of a page: of a list, and of events.
LISTED = 250
EVENTS = 2500
AGENDA_DAYS = 31
PRIMARY = "primary"
# The mock mails and counts no one: this env does (``tell``).
QUIET = {"sendUpdates": "none"}
# Without these the API drops an event's meeting and its files.
WHOLE = {**QUIET, "conferenceDataVersion": 1, "supportsAttachments": "true"}

Row = dict[str, Any]
SendUpdates = Literal["all", "externalOnly", "none"]
Role = Literal[
    "freeBusyReader",
    "reader",
    "writer",
    "writerWithoutPrivateAccess",
    "owner",
]
EventType = Literal[
    "birthday",
    "default",
    "focusTime",
    "fromGmail",
    "outOfOffice",
    "workingLocation",
]


@environment_card(name="gcal")
class CalendarTools(Proxied, SignedIn, Jobs):
    """The company's Google Calendar. Its tools answer in the shapes of
    the benchmark's Calendar server, from Mirage's mock of Calendar's API,
    and an agent's CLI and mount read the same mock."""

    name = "gcalendar"

    def __init__(self, mock: Mock) -> None:
        super().__init__(mock)
        self.company = Company.opened()
        self.admitting = asyncio.Lock()
        self.forget()

    def forget(self) -> None:
        """Drop what this env keeps beside the mock's rows."""
        # Everyone with a calendar here, by their address in lower case.
        self.people: dict[str, str] = {}
        # Who owns each calendar someone made, by its ID.
        self.owners: dict[str, str] = {}
        self.signed_in.clear()
        self.jobs = {}

    @classmethod
    def running(cls) -> AbstractContextManager[Mock]:
        """The mock, which this env alone reaches past the proxy."""
        return Mock.spawn("gws", {}, port=PROXIED_PORT, host="127.0.0.1")

    def proxy(self, upstream: httpx.AsyncClient) -> Proxy:
        """The mock's address for every caller.

        Args:
            upstream (httpx.AsyncClient): the mock, at its own address.
        """
        writes = CalendarWrites(self.admit, ToolGateway(self.clock), upstream)
        gate = OwnReads("/calendar/", self.enter)
        return Proxy(upstream, gate=gate, writes=writes)

    @staticmethod
    def fixture(data: Row) -> Row:
        """Everyone's calendars.

        Args:
            data (Row): the data as the benchmark publishes it.
        """
        return wire.calendar_rows(data)

    async def load(self, data: Row) -> None:
        """Replace everyone's calendars.

        Args:
            data (Row): the data as the benchmark publishes it.
        """
        rows = self.fixture(data)
        async with self.admitting:
            await self.mock.load(rows)
            self.forget()
            owners = [user["email"] for user in rows["gmailUsers"]]
            self.people = {owner.lower(): owner for owner in owners}
            self.owners = {
                row["id"]: row["owner"]
                for row in rows["calendars"]
                if row["owner"]
            }
            await roster.record("gcal", owners)

    async def known(self, address: str) -> str | None:
        """An address as the company's Google spells it, None for one with
        no account.

        Args:
            address (str): the address.
        """
        named = address.strip().lower()
        if named in self.people:
            return self.people[named]
        if self.company is None or not named:
            return None
        return named if await self.company.rostered(address) else None

    async def admit(self, address: str) -> None:
        """Let someone in, with an empty calendar when the benchmark
        publishes none of theirs.

        Args:
            address (str): their address.

        Raises:
            UnknownIdentity: they have no account.
        """
        async with self.admitting:
            person = await self.known(address)
            if person is None:
                raise UnknownIdentity(address, self.name)
            if person.lower() not in self.people:
                await self.mock.add(
                    {
                        "gmailUsers": [{"email": person}],
                        "calendarRules": [wire.busy_rule(person, person)],
                    }
                )
                self.people[person.lower()] = person

    async def enter(self, address: str) -> None:
        """Let someone read their calendar past the proxy. Their ``gws``
        signed in at Drive's mock, and this one honours only a sign-in of
        its own.

        Args:
            address (str): their address, as their token spells it.
        """
        await self.admit(address)
        if address not in self.signed_in:
            await self.sign_in(address)

    async def seat(self, event: Row) -> None:
        """Let in every guest an event names who has an account, as the
        mock puts a guest's copy only on a calendar that is there.

        Args:
            event (Row): the event, or what changes of it.
        """
        for guest in event.get("attendees") or []:
            try:
                await self.admit(wire.address_of(guest))
            except UnknownIdentity as exc:
                logger.debug("a guest has no account here (%s)", exc)

    async def me(self) -> str:
        """Who the call is made as, by the name of their own calendar."""
        user = self.user()
        await self.admit(user)
        return self.people[user.strip().lower()]

    async def api(
        self,
        method: str,
        path: str,
        body: Row | None = None,
        params: Row | None = None,
    ) -> Row:
        """What Calendar's API answers the caller.

        Args:
            method (str): the HTTP method.
            path (str): the path in the API.
            body (Row | None): the JSON body.
            params (Row | None): query parameters; one that is None is left
                out.

        Raises:
            CalendarError: the API refused it.
        """
        sent = {k: v for k, v in (params or {}).items() if v is not None}
        try:
            answer = await self.request(
                method, f"/calendar/v3/{path}", json=body, params=sent
            )
        except Refused as exc:
            if exc.status >= 500:
                raise
            raise wire.refused(exc.status, str(exc)) from exc
        return answer.json() if answer.content else {}

    @staticmethod
    def at(calendar: str, *rest: str) -> str:
        """The path of something of a calendar's.

        Args:
            calendar (str): its ID.
            *rest (str): what of it, part by part.

        Raises:
            CalendarError: a part is empty, which would name what holds it.
        """
        parts = ("calendars", calendar, *rest)
        if not all(parts):
            raise CalendarError(404, "Not Found")
        return "/".join(quote(part, safe="") for part in parts)

    async def listing(
        self, calendar: str, *rest: str, **asked: Any
    ) -> tuple[Row, list[Row]]:
        """Every event a read of a calendar finds, over its pages, and what
        its answer says of the calendar.

        Args:
            calendar (str): its ID.
            *rest (str): the event whose instances to read, None for all.
            **asked (Any): the API's query parameters.

        Raises:
            CalendarError: there is no such calendar, or the caller may
                only see when its events are.
        """
        path = self.at(calendar, "events", *rest)
        asked = {k: v for k, v in asked.items() if v is not None}
        asked = {
            k: str(v).lower() if isinstance(v, bool) else v
            for k, v in asked.items()
        }
        found: list[Row] = []
        try:
            answer = await self.api(
                "GET", path, params={"maxResults": EVENTS, **asked}
            )
        except CalendarError as exc:
            if exc.code != 404 or rest:
                raise
            raise self.lost("Calendar", calendar) from exc
        if answer["accessRole"] == wire.ROLES[0]:
            raise self.lost("Calendar", calendar)
        found += answer["items"]
        while token := answer.get("nextPageToken"):
            answer = await self.api(
                "GET",
                path,
                params={"maxResults": EVENTS, **asked, "pageToken": token},
            )
            found += answer["items"]
        return answer, [event for event in found if not wire.moved(event)]

    @staticmethod
    def lost(what: str, named: str) -> CalendarError:
        """The refusal of an ID nothing the caller may see has.

        Args:
            what (str): ``Calendar`` or ``Event``.
            named (str): the ID.
        """
        return CalendarError(404, f"{what} not found: {named}")

    async def calendar(self, given: str) -> str:
        """The ID of a calendar the caller may read.

        Args:
            given (str): the ID they give, or ``primary``.
        """
        me = await self.me()
        if given == PRIMARY or given.lower() == me.lower():
            return me
        path = self.at(given, "events")
        try:
            head = await self.api("GET", path, params={"maxResults": 1})
        except CalendarError as exc:
            if exc.code != 404:
                raise
            raise self.lost("Calendar", given) from exc
        if head["accessRole"] == wire.ROLES[0]:
            raise self.lost("Calendar", given)
        held = {
            **{named.lower(): named for named in self.owners},
            **self.people,
        }
        return held.get(given.lower(), given)

    async def event(
        self,
        calendar: str,
        event_id: str,
        verb: str = "",
        method: str = "GET",
        body: Row | None = None,
        **params: Any,
    ) -> Row:
        """What the API answers of one event.

        Args:
            calendar (str): the calendar it is on.
            event_id (str): its ID.
            verb (str): what to do to it, such as ``move``.
            method (str): the HTTP method.
            body (Row | None): the JSON body.
            **params (Any): query parameters.
        """
        path = self.at(calendar, "events", event_id, *([verb] if verb else []))
        try:
            event = await self.api(method, path, body, params)
        except CalendarError as exc:
            if exc.code != 404:
                raise
            raise self.lost("Event", event_id) from exc
        if wire.moved(event):
            raise self.lost("Event", event_id)
        return event

    def host(self, event: Row) -> str:
        """The address of who organizes an event: the owner of a calendar
        someone made, which is its events' organizer itself.

        Args:
            event (Row): the event.
        """
        host = wire.host_of(event)
        return self.owners.get(host, host)

    def written(self, event: Row) -> Row:
        """An event as a tool that writes it answers it.

        Args:
            event (Row): the event as the API does.
        """
        return wire.written(self.row(event), self.host(event))

    def row(self, event: Row) -> Row:
        """An event as the tools answer it.

        Args:
            event (Row): the event as the API does.
        """
        return wire.event_row(event, self.local)

    async def tell(
        self,
        kind: str,
        event: Row,
        send: SendUpdates,
        only: Iterable[str] | None = None,
    ) -> None:
        """Mail an event's guests about it, and make those the company
        never met its contacts, mailed or not. A guest's own copy tells no
        one: the event is its organizer's.

        Args:
            kind (str): the mail, as the benchmark's Gmail names it.
            event (Row): the event as the API answers it.
            send (SendUpdates): which guests get it.
            only (Iterable[str] | None): the guests to mail; all when None.
        """
        organizer = wire.as_row(event.get("organizer"))
        host = self.host(event)
        invited = wire.guests(event, host)
        if self.company is None or not invited or not organizer.get("self"):
            return
        to = invited if only is None else list(only)
        if send == "externalOnly":
            try:
                to = [guest for guest in to if await self.known(guest) is None]
            except (SQLAlchemyError, OSError) as exc:
                logger.warning("an event's mail was not sent (%s)", type(exc))
                return
        mail = {
            "to": to,
            "kind": kind,
            "sender": host,
            "organizer": host,
            "event_summary": event.get("summary") or "",
            "event_start": event["start"].get("dateTime"),
            "event_end": None
            if kind == "calendar_cancel"
            else event["end"].get("dateTime"),
        }
        mails = [mail] if to and send != "none" else []
        await self.post(invited, mails)

    async def post(self, met: Iterable[str], mails: list[Row]) -> None:
        """Tell the company of a write, which stands when the gateway's
        clock can't be read, and only a log line says so.

        Args:
            met (Iterable[str]): who the event invites.
            mails (list[Row]): the mails.
        """
        try:
            now = await self.now()
        except UNREAD as exc:
            logger.warning("an event's mail was not sent (%s)", type(exc))
            return
        await self.company.tell(met, mails, now)

    @tool()
    async def gcal_list_calendars(
        self,
        minAccessRole: Role | None = None,
        maxResults: int = 100,
        pageToken: str | None = None,
        showHidden: bool = False,
        showDeleted: bool = False,
    ) -> dict:
        """List the calendars on your calendar list, your own primary one
        (its ID is your address) among them.

        Args:
            minAccessRole (Role | None): only those you may do at least this
                on: freeBusyReader, reader, writerWithoutPrivateAccess,
                writer, owner.
            maxResults (int): 1-250.
            pageToken (str | None): nextPageToken of the page before.
            showHidden (bool): include the hidden ones.
            showDeleted (bool): include those taken off the list.
        """
        await self.me()
        found = await self.entries(minAccessRole, showHidden, showDeleted)
        shown, more = wire.page(found, maxResults, pageToken, LISTED)
        return {"kind": "calendar#calendarList", "items": shown, **more}

    async def entries(
        self, least: Role | None, hidden: bool, deleted: bool
    ) -> list[Row]:
        """The caller's calendar list.

        Args:
            least (Role | None): the least they may do on each.
            hidden (bool): include the hidden ones.
            deleted (bool): include those taken off the list.
        """
        floor = max(wire.ROLES.index(least or wire.READER), 1)
        params = {
            "minAccessRole": wire.ROLES[floor],
            "showHidden": str(hidden).lower(),
            "showDeleted": str(deleted).lower(),
            "maxResults": LISTED,
        }
        found: list[Row] = []
        while True:
            answer = await self.api(
                "GET", "users/me/calendarList", params=params
            )
            found += answer["items"]
            if not answer.get("nextPageToken"):
                break
            params["pageToken"] = answer["nextPageToken"]
        rows = [wire.entry_row(row) for row in found]
        return sorted(rows, key=lambda r: (r.get("summary", ""), r["id"]))

    @tool()
    async def gcal_get_calendar(self, calendarId: str) -> dict:
        """Get one calendar.

        Args:
            calendarId (str): its ID, or "primary" for your own.
        """
        calendar = await self.calendar(calendarId)
        return await self.resource(calendar)

    async def resource(self, calendar: str) -> Row:
        """A calendar as the tools answer it.

        Args:
            calendar (str): its ID.
        """
        answer = await self.api("GET", self.at(calendar))
        return wire.picked(answer, (*wire.CALENDAR, "dataOwner"))

    @tool()
    async def gcal_insert_calendar(self, calendar: dict) -> dict:
        """Create a calendar of your own beside your primary one.

        Args:
            calendar (dict): {summary, description, timeZone}; summary is
                its title and required, timeZone an IANA name, your primary
                calendar's when left out.
        """
        wire.check(calendar, "calendar")
        me = await self.me()
        zone = (await self.resource(me))["timeZone"]
        body = {"timeZone": zone, **calendar}
        made = await self.api("POST", "calendars", body)
        self.owners[made["id"]] = me
        return wire.picked(made, (*wire.CALENDAR, "dataOwner"))

    @tool()
    async def gcal_patch_calendar(self, calendarId: str, patch: dict) -> dict:
        """Change a calendar's title, description or time zone. Only its
        owner can.

        Args:
            calendarId (str): its ID, or "primary".
            patch (dict): any of summary, description (null clears it) and
                timeZone.
        """
        calendar = await self.calendar(calendarId)
        wire.check(patch, "calendar")
        made = await self.api("PATCH", self.at(calendar), patch)
        return wire.picked(made, (*wire.CALENDAR, "dataOwner"))

    async def emptied(self, given: str, method: str, *verb: str) -> Row:
        """Clear or delete a calendar.

        Args:
            given (str): its ID, or ``primary``.
            method (str): the HTTP method.
            *verb (str): the rest of the path.
        """
        calendar = await self.calendar(given)
        head, held = await self.listing(calendar, showDeleted=True)
        await self.api(method, self.at(calendar, *verb))
        return {
            "calendarId": calendar,
            "summary": head["summary"],
            "eventsDeleted": len(held),
        }

    @tool()
    async def gcal_delete_calendar(self, calendarId: str) -> dict:
        """Delete a secondary calendar of yours with all its events. A
        primary one can't be: gcal_clear_calendar empties it."""
        return {"deleted": True, **await self.emptied(calendarId, "DELETE")}

    @tool()
    async def gcal_clear_calendar(self, calendarId: str) -> dict:
        """Delete every event of your primary calendar.

        Args:
            calendarId (str): "primary", or your address.
        """
        done = await self.emptied(calendarId, "POST", "clear")
        return {"cleared": True, **done}

    async def entry(self, method: str, calendar: str, body: Row) -> Row:
        """Change a calendar's entry in the caller's list.

        Args:
            method (str): the HTTP method.
            calendar (str): the calendar's ID.
            body (Row): the entry's fields.
        """
        path = "users/me/calendarList"
        if method != "POST":
            path = f"{path}/{quote(calendar, safe='')}"
        wire.check(body, "calendarListEntry")
        made = await self.api(method, path, {**body, "id": calendar})
        return wire.entry_row(made)

    @tool()
    async def gcal_insert_calendar_list_entry(self, entry: dict) -> dict:
        """Put a calendar you have access to on your calendar list, or
        back on it.

        Args:
            entry (dict): {id, colorId, hidden, selected, summaryOverride,
                defaultReminders, notificationSettings}; id is required.
        """
        if not entry.get("id") or not isinstance(entry["id"], str):
            raise CalendarError(400, "Missing calendar id.", "required")
        calendar = await self.calendar(entry["id"])
        return await self.entry("POST", calendar, entry)

    @tool()
    async def gcal_patch_calendar_list_entry(
        self, calendarId: str, patch: dict
    ) -> dict:
        """Change how a calendar shows on your calendar list.

        Args:
            calendarId (str): its ID, or "primary".
            patch (dict): any of colorId ("1" to "24"), hidden, selected,
                summaryOverride, defaultReminders ([{method, minutes}]) and
                notificationSettings; null clears one.
        """
        calendar = await self.calendar(calendarId)
        return await self.entry("PATCH", calendar, patch)

    @tool()
    async def gcal_update_calendar_list_entry(
        self, calendarId: str, entry: dict
    ) -> dict:
        """Replace how a calendar shows on your calendar list: what the
        entry leaves out goes back to its default.

        Args:
            calendarId (str): its ID, or "primary".
            entry (dict): the fields of gcal_patch_calendar_list_entry.
        """
        calendar = await self.calendar(calendarId)
        return await self.entry("PUT", calendar, entry)

    @tool()
    async def gcal_delete_calendar_list_entry(self, calendarId: str) -> dict:
        """Take a calendar off your calendar list. The calendar itself
        stays; your primary one can't be taken off."""
        calendar = await self.calendar(calendarId)
        summary = (await self.resource(calendar))["summary"]
        path = f"users/me/calendarList/{quote(calendar, safe='')}"
        await self.api("DELETE", path)
        return {"deleted": True, "calendarId": calendar, "summary": summary}

    @tool()
    async def gcal_list_acl(
        self,
        calendarId: str,
        maxResults: int = 100,
        pageToken: str | None = None,
        showDeleted: bool = False,
    ) -> dict:
        """List who a calendar is shared with, as rules.

        Args:
            calendarId (str): its ID, or "primary".
            maxResults (int): 1-250.
            pageToken (str | None): nextPageToken of the page before.
            showDeleted (bool): include deleted rules, whose role is
                "none".
        """
        calendar = await self.calendar(calendarId)
        rules, etag = await self.rules(calendar, showDeleted)
        rules.sort(key=lambda rule: rule["id"])
        shown, more = wire.page(rules, maxResults, pageToken, LISTED)
        return {
            "kind": "calendar#acl",
            "items": shown,
            **more,
            "etag": etag,
        }

    async def rules(
        self, calendar: str, deleted: bool = False
    ) -> tuple[list[Row], str]:
        """Every sharing rule of a calendar, over its pages, and their
        etag.

        Args:
            calendar (str): its ID.
            deleted (bool): include deleted ones.
        """
        params = {"showDeleted": str(deleted).lower(), "maxResults": LISTED}
        found: list[Row] = []
        while True:
            answer = await self.api(
                "GET", self.at(calendar, "acl"), params=params
            )
            found += answer["items"]
            if not answer.get("nextPageToken"):
                return found, answer["etag"]
            params["pageToken"] = answer["nextPageToken"]

    @tool()
    async def gcal_get_acl(self, calendarId: str, ruleId: str) -> dict:
        """Get one sharing rule of a calendar.

        Args:
            calendarId (str): its ID, or "primary".
            ruleId (str): "user:<email>", "group:<email>",
                "domain:<domain>" or "default".
        """
        calendar = await self.calendar(calendarId)
        return await self.api("GET", self.at(calendar, "acl", ruleId))

    async def share(
        self,
        given: str,
        method: str,
        rule_id: str | None,
        body: Row,
        notify: bool,
    ) -> Row:
        """Set a sharing rule, and mail who it lets in when it changes what
        they may do.

        Args:
            given (str): the calendar's ID, or ``primary``.
            method (str): the HTTP method.
            rule_id (str | None): the rule, None for a new one.
            body (Row): the rule.
            notify (bool): whether to mail them.
        """
        calendar = await self.calendar(given)
        wire.check(body, "aclRule")
        wire.check(body.get("scope"), "aclRule.scope")
        path = self.at(calendar, "acl", *([rule_id] if rule_id else []))
        mails = notify and self.company is not None
        # Read first: an error after the share would have it made again.
        before = await self.roles(calendar) if mails else {}
        sharer = await self.me()
        title = (await self.resource(calendar))["summary"] if mails else ""
        rule = await self.api(
            method, path, body, {"sendNotifications": "false"}
        )
        scope = rule["scope"]
        changed = before.get(rule["id"]) != rule["role"]
        if (
            mails
            and changed
            and scope["type"] in ("user", "group")
            and rule["role"] != "none"
        ):
            mail = {
                "to": [scope["value"]],
                "kind": "generic",
                "sender": sharer,
                "subject": f"{sharer} has shared a calendar with you: {title}",
                "body": f'{sharer} has shared the calendar "{title}" with '
                f"you.\nYour access: {rule['role']}",
            }
            await self.post([], [mail])
        return rule

    async def roles(self, calendar: str) -> dict[str, str]:
        """What each sharing rule of a calendar allows, by its ID; empty
        for a calendar whose rules the caller may not read.

        Args:
            calendar (str): its ID.
        """
        try:
            rules, _ = await self.rules(calendar)
        except CalendarError as exc:
            if exc.code != 403:
                raise
            return {}
        return {rule["id"]: rule["role"] for rule in rules}

    @tool()
    async def gcal_insert_acl(
        self, calendarId: str, rule: dict, sendNotifications: bool = True
    ) -> dict:
        """Share a calendar of yours.

        Args:
            calendarId (str): its ID, or "primary".
            rule (dict): {role, scope: {type, value}}; role is one of none,
                freeBusyReader, reader, writerWithoutPrivateAccess, writer
                and owner, and type one of user or group (value is an
                address), domain (a domain) and default (everyone).
            sendNotifications (bool): whether to email who it is shared
                with.
        """
        return await self.share(
            calendarId, "POST", None, rule, sendNotifications
        )

    @tool()
    async def gcal_patch_acl(
        self,
        calendarId: str,
        ruleId: str,
        patch: dict,
        sendNotifications: bool = True,
    ) -> dict:
        """Change the role of a sharing rule of a calendar of yours.

        Args:
            calendarId (str): its ID, or "primary".
            ruleId (str): the rule, as gcal_list_acl gives it.
            patch (dict): {role}.
            sendNotifications (bool): whether to email who it is shared
                with.
        """
        return await self.share(
            calendarId, "PATCH", ruleId, patch, sendNotifications
        )

    @tool()
    async def gcal_update_acl(
        self,
        calendarId: str,
        ruleId: str,
        rule: dict,
        sendNotifications: bool = True,
    ) -> dict:
        """Replace a sharing rule of a calendar of yours; its scope stays.

        Args:
            calendarId (str): its ID, or "primary".
            ruleId (str): the rule, as gcal_list_acl gives it.
            rule (dict): {role, scope: {type, value}}.
            sendNotifications (bool): whether to email who it is shared
                with.
        """
        return await self.share(
            calendarId, "PUT", ruleId, rule, sendNotifications
        )

    @tool()
    async def gcal_delete_acl(self, calendarId: str, ruleId: str) -> dict:
        """Stop sharing a calendar of yours with whom a rule names.

        Args:
            calendarId (str): its ID, or "primary".
            ruleId (str): the rule, as gcal_list_acl gives it.
        """
        calendar = await self.calendar(calendarId)
        path = self.at(calendar, "acl", ruleId)
        await self.api("GET", path)
        await self.api("DELETE", path)
        return {"deleted": True, "calendarId": calendar, "ruleId": ruleId}

    @tool()
    async def gcal_list_events(
        self,
        calendarId: str,
        timeMin: str | None = None,
        timeMax: str | None = None,
        q: str | None = None,
        singleEvents: bool = False,
        maxResults: int = 250,
        pageToken: str | None = None,
        showDeleted: bool = False,
        orderBy: Literal["startTime", "updated"] | None = None,
        timeZone: str | None = None,
        updatedMin: str | None = None,
        eventTypes: list[EventType] | None = None,
        maxAttendees: int | None = None,
        iCalUID: str | None = None,
    ) -> dict:
        """List a calendar's events, the first to start first.

        Args:
            calendarId (str): its ID, or "primary" for your own.
            timeMin (str | None): only events that end after this RFC 3339
                time with its offset, such as 2026-09-12T10:00:00-07:00.
            timeMax (str | None): only events that start before this one.
            q (str | None): only events with all these words, or parts of
                words, in their title, description, location, organizer or
                guests.
            singleEvents (bool): each time a repeating event happens, in
                place of the event that repeats.
            maxResults (int): 1-2500.
            pageToken (str | None): nextPageToken of the page before.
            showDeleted (bool): include cancelled events.
            orderBy (Literal["startTime", "updated"] | None): "startTime"
                needs singleEvents; "updated" puts the last changed last.
            timeZone (str | None): the IANA zone to show times in.
            updatedMin (str | None): only events changed since, cancelled
                ones too.
            eventTypes (list[EventType] | None): only these kinds.
            maxAttendees (int | None): of a longer guest list, show your
                own entry alone.
            iCalUID (str | None): only the event with this iCalUID.
        """
        span = wire.window(timeMin, timeMax)
        since = wire.bound("updatedMin", updatedMin)
        if maxAttendees is not None and maxAttendees < 1:
            raise wire.bad_value("maxAttendees", maxAttendees)
        if orderBy == "startTime" and not singleEvents:
            raise CalendarError(
                400,
                "The requested ordering is not available for the "
                "particular query.",
                location="orderBy",
            )
        where = wire.zone(timeZone) if timeZone is not None else None
        wire.page([], maxResults, pageToken, EVENTS)
        me = await self.me()
        head, found = await self.listing(
            me if calendarId == PRIMARY else calendarId,
            **span,
            singleEvents=singleEvents,
            showDeleted=showDeleted or since is not None,
            iCalUID=iCalUID,
        )
        kept = [
            event
            for event in found
            if wire.matches(event, q)
            and (since is None or wire.stamp(event) >= since)
            and event.get("eventType", "default") in (eventTypes or wire.KINDS)
        ]
        kept.sort(key=wire.stamp if orderBy == "updated" else wire.by_start)
        shown, more = wire.page(kept, maxResults, pageToken, EVENTS)
        rows = [self.row(event) for event in shown]
        if where is not None:
            rows = [wire.zoned(row, where) for row in rows]
        if maxAttendees is not None:
            rows = [wire.trimmed(row, maxAttendees) for row in rows]
        return {
            "kind": "calendar#events",
            "items": rows,
            **more,
            "summary": head["summary"],
            "timeZone": timeZone or head["timeZone"],
            "accessRole": head["accessRole"],
            "defaultReminders": head.get("defaultReminders", []),
        }

    @tool()
    async def gcal_search_events(
        self,
        q: str,
        timeMin: str | None = None,
        timeMax: str | None = None,
        maxResults: int = 100,
    ) -> dict:
        """Search the events of every calendar on your calendar list.

        Args:
            q (str): words, or parts of words, an event has in its title,
                description, location, organizer or guests, all of them;
                empty for every event.
            timeMin (str | None): only events that end after this RFC 3339
                time with its offset.
            timeMax (str | None): only events that start before this one.
            maxResults (int): 1-2500; totalResults counts them all.
        """
        span = wire.window(timeMin, timeMax)
        wire.page([], maxResults, None, EVENTS)
        await self.me()
        found: list[Row] = []
        for entry in await self.entries(None, True, False):
            _, events = await self.listing(entry["id"], **span)
            found += [event for event in events if wire.matches(event, q)]
        found.sort(key=wire.by_start)
        shown, _ = wire.page(found, maxResults, None, EVENTS)
        return {
            "kind": "calendar#eventSearch",
            "items": [self.row(event) for event in shown],
            "totalResults": len(found),
        }

    @tool()
    async def gcal_get_agenda(
        self,
        date: str | None = None,
        days: int = 1,
        calendarIds: list[str] | None = None,
        timeZone: str | None = None,
    ) -> dict:
        """Your agenda: the events of each day, in short, all-day ones
        first.

        Args:
            date (str | None): the first day, YYYY-MM-DD; today when left
                out.
            days (int): 1-31.
            calendarIds (list[str] | None): the calendars; your own ones
                when left out.
            timeZone (str | None): the IANA zone the days are in; your
                primary calendar's when left out.
        """
        if not 1 <= days <= AGENDA_DAYS:
            raise wire.bad_value("days", days)
        me = await self.me()
        if timeZone is None:
            timeZone = (await self.resource(me))["timeZone"]
        where = wire.zone(timeZone)
        first = await self.day(date, where)
        # A day longer each side, for the all-day events of another zone.
        try:
            span = {
                "timeMin": wire.midnight(first - timedelta(days=1), where),
                "timeMax": wire.midnight(
                    first + timedelta(days=days + 1), where
                ),
            }
        except OverflowError as exc:
            raise wire.bad_value("date", date) from exc
        if calendarIds is None:
            own = await self.entries("owner", False, False)
            calendarIds = [entry["id"] for entry in own]
        found: list[tuple[str, Row]] = []
        errors: list[Row] = []
        for given in dict.fromkeys(
            me if named == PRIMARY else named for named in calendarIds
        ):
            try:
                _, events = await self.listing(
                    given, **span, singleEvents=True
                )
            except CalendarError as exc:
                errors.append({"calendarId": given, "message": exc.said})
                continue
            found += [(given, event) for event in events]
        shown = wire.agenda(found, first, days, me, where)
        return {
            "timeZone": timeZone,
            "days": shown,
            **({"errors": errors} if errors else {}),
        }

    async def day(self, given: str | None, where: Any) -> date:
        """The day an agenda begins.

        Args:
            given (str | None): the day, YYYY-MM-DD, None for today.
            where (Any): the zone today is in.
        """
        if given is None:
            return (await self.now()).astimezone(where).date()
        try:
            return datetime.strptime(given, "%Y-%m-%d").date()
        except ValueError as exc:
            raise wire.bad_value("date", given) from exc

    @tool()
    async def gcal_get_event(self, calendarId: str, eventId: str) -> dict:
        """Get one event.

        Args:
            calendarId (str): the calendar it is on, or "primary".
            eventId (str): its ID.
        """
        calendar = await self.calendar(calendarId)
        return self.row(await self.event(calendar, eventId))

    @tool()
    async def gcal_list_instances(
        self,
        calendarId: str,
        eventId: str,
        timeMin: str | None = None,
        timeMax: str | None = None,
        originalStart: str | None = None,
        showDeleted: bool = False,
        maxResults: int = 250,
        pageToken: str | None = None,
    ) -> dict:
        """List each time a repeating event happens; one that doesn't
        repeat is its own only one.

        Args:
            calendarId (str): the calendar it is on, or "primary".
            eventId (str): its ID.
            timeMin (str | None): only those that end after this RFC 3339
                time with its offset.
            timeMax (str | None): only those that start before this one.
            originalStart (str | None): only the one that was to start
                then.
            showDeleted (bool): include cancelled ones.
            maxResults (int): 1-2500.
            pageToken (str | None): nextPageToken of the page before.
        """
        span = wire.window(timeMin, timeMax)
        wire.page([], maxResults, pageToken, EVENTS)
        calendar = await self.calendar(calendarId)
        event = await self.event(calendar, eventId)
        if not event.get("recurrence"):
            where = wire.zone((await self.resource(calendar))["timeZone"])
            held = wire.within(event, timeMin, timeMax, where)
            shown = showDeleted or event["status"] != CANCELLED
            found = [event] if held and shown else []
        else:
            _, found = await self.listing(
                calendar,
                eventId,
                "instances",
                **span,
                showDeleted=showDeleted,
            )
        if originalStart:
            found = wire.planned(found, originalStart)
        found.sort(key=wire.by_start)
        shown, more = wire.page(found, maxResults, pageToken, EVENTS)
        rows = [self.row(event) for event in shown]
        return {"kind": "calendar#events", "items": rows, **more}

    async def busy(
        self, calendars: list[str], time_min: str, time_max: str
    ) -> Row:
        """When calendars are busy.

        Args:
            calendars (list[str]): their IDs.
            time_min (str): the span's start.
            time_max (str): its end.
        """
        span = wire.window(time_min, time_max)
        me = await self.me()
        named = [me if given == PRIMARY else given for given in calendars]
        body = {**span, "items": [{"id": given} for given in named]}
        answer = await self.api("POST", "freeBusy", body)
        found = answer.get("calendars", {})
        for one in found.values():
            one["busy"] = [
                {k: self.local(at) for k, at in slot.items()}
                for slot in one["busy"]
            ]
        return {"kind": "calendar#freeBusy", **span, "calendars": found}

    @tool()
    async def gcal_freebusy_query(
        self, calendarIds: list[str], timeMin: str, timeMax: str
    ) -> dict:
        """See when people are busy, a colleague whose events you can't
        read too.

        Args:
            calendarIds (list[str]): the calendars, a person's by their
                address, "primary" for your own.
            timeMin (str): the start, an RFC 3339 time with its offset.
            timeMax (str): the end, 92 days later at most.
        """
        return await self.busy(calendarIds, timeMin, timeMax)

    @tool()
    async def gcal_submit_freebusy_query(
        self, calendarIds: list[str], timeMin: str, timeMax: str
    ) -> dict:
        """Start a gcal_freebusy_query and return its job_id;
        gcal_get_job_result has the answer."""
        return self.job(await self.busy(calendarIds, timeMin, timeMax))

    @tool()
    async def gcal_get_job_status(self, job_id: str) -> dict:
        """Ask whether a job is ready."""
        self.answer_of(job_id)
        return {"job_id": job_id, "status": "ready"}

    @tool()
    async def gcal_get_job_result(self, job_id: str) -> dict:
        """Fetch a job's answer."""
        return self.answer_of(job_id)

    @tool()
    async def gcal_create_event(
        self,
        calendarId: str,
        event: dict,
        sendUpdates: SendUpdates = "none",
    ) -> dict:
        """Create an event.

        Args:
            calendarId (str): the calendar, or "primary" for your own.
            event (dict): {summary, description, location, start, end,
                attendees, ...}. start and end are required: {dateTime,
                timeZone} with an RFC 3339 dateTime, whose timeZone (IANA)
                can be left out when it has an offset, or {date} for whole
                days, the end one past the last. attendees is a list of
                {email, displayName, optional, responseStatus}; recurrence
                of RRULE, EXDATE or RDATE lines. status is confirmed,
                tentative or cancelled, visibility default, public, private
                or confidential, transparency opaque or transparent. id, if
                given, is 5-1024 of 0-9 and a-v.
            sendUpdates (SendUpdates): which guests to email: "all",
                "externalOnly" or "none".
        """
        calendar = await self.calendar(calendarId)
        path = self.at(calendar, "events")
        wire.check_event(event)
        await self.seat(event)
        event = wire.hosted(event, calendar)
        made = await self.api("POST", path, event, WHOLE)
        await self.tell("calendar_invite", made, sendUpdates)
        return self.written(made)

    @tool()
    async def gcal_import_event(self, calendarId: str, event: dict) -> dict:
        """Add a copy of an event of another calendar to yours. Nobody is
        emailed.

        Args:
            calendarId (str): your calendar, or "primary".
            event (dict): the event as gcal_create_event takes it, with its
                iCalUID, and its organizer ({email}), who stays it; you are
                the organizer or on attendees. Its id here is a new one.
        """
        calendar = await self.calendar(calendarId)
        uid = event.get("iCalUID")
        if uid:
            _, held = await self.listing(calendar, iCalUID=uid)
            if held:
                raise CalendarError(
                    409,
                    "The requested identifier already exists.",
                    "duplicate",
                )
        wire.check_event(event)
        path = self.at(calendar, "events", "import")
        await self.seat(event)
        host = wire.address_of(event.get("organizer")) or calendar
        params = {k: v for k, v in WHOLE.items() if k not in QUIET}
        made = await self.api("POST", path, wire.hosted(event, host), params)
        return self.written(made)

    async def change(
        self,
        method: str,
        given: str,
        event_id: str,
        body: Row,
        send: SendUpdates,
    ) -> Row:
        """Change an event, and tell its guests: those it cancels for or
        takes off the list that it is off for them. A guest who changes
        their answer on their own copy tells the organizer.

        Args:
            method (str): the HTTP method.
            given (str): the calendar, or ``primary``.
            event_id (str): the event.
            body (Row): the event, or what changes of it.
            send (SendUpdates): which guests to email.
        """
        calendar = await self.calendar(given)
        before = await self.event(calendar, event_id)
        wire.check_event(body)
        await self.seat(body)
        # One with a hidden organizer is the API's to refuse.
        body = wire.hosted(body, wire.host_of(before) or calendar)
        me = await self.me()
        after = await self.event(
            calendar, event_id, method=method, body=body, **WHOLE
        )
        said = wire.answer_of(after, me)
        if (
            send == "all"
            and said != wire.answer_of(before, me)
            and not after["organizer"].get("self")
        ):
            await self.rsvp(me, after, said)
        cancels = after["status"] == CANCELLED != before["status"]
        kind = "calendar_cancel" if cancels else "calendar_update"
        await self.tell(kind, after, send)
        kept = {
            guest.lower() for guest in wire.guests(after, self.host(after))
        }
        gone = [
            g
            for g in wire.guests(before, self.host(before))
            if g.lower() not in kept
        ]
        if gone:
            await self.tell("calendar_cancel", before, send, gone)
        return self.written(after)

    @tool()
    async def gcal_update_event(
        self,
        calendarId: str,
        eventId: str,
        event: dict,
        sendUpdates: SendUpdates = "none",
    ) -> dict:
        """Replace an event: what is left out of it is cleared.
        gcal_patch_event changes only what it is given.

        Args:
            calendarId (str): the calendar it is on, or "primary".
            eventId (str): its ID.
            event (dict): the whole event as gcal_create_event takes it;
                start and end are required.
            sendUpdates (SendUpdates): which guests to email: "all",
                "externalOnly" or "none".
        """
        return await self.change(
            "PUT", calendarId, eventId, event, sendUpdates
        )

    @tool()
    async def gcal_patch_event(
        self,
        calendarId: str,
        eventId: str,
        patch: dict,
        sendUpdates: SendUpdates = "none",
    ) -> dict:
        """Change some fields of an event.

        Args:
            calendarId (str): the calendar it is on, or "primary".
            eventId (str): its ID.
            patch (dict): the fields to change, as gcal_create_event takes
                them; null clears one, and attendees and recurrence are
                replaced whole.
            sendUpdates (SendUpdates): which guests to email: "all",
                "externalOnly" or "none".
        """
        return await self.change(
            "PATCH", calendarId, eventId, patch, sendUpdates
        )

    @tool()
    async def gcal_delete_event(
        self,
        calendarId: str,
        eventId: str,
        hardDelete: bool = False,
        sendUpdates: SendUpdates = "none",
    ) -> dict:
        """Delete an event. It stays as a cancelled one, which
        gcal_list_events shows with showDeleted.

        Args:
            calendarId (str): the calendar it is on, or "primary".
            eventId (str): its ID; that of one instance of a repeating
                event cancels it alone.
            hardDelete (bool): leave no cancelled one, unless it is an
                instance.
            sendUpdates (SendUpdates): which guests to email: "all",
                "externalOnly" or "none".
        """
        calendar = await self.calendar(calendarId)
        event = await self.event(calendar, eventId)
        kept = [eventId]
        single = bool(event.get("recurringEventId"))
        if hardDelete and not single:
            _, held = await self.listing(calendar, showDeleted=True)
            kept += [
                e["id"]
                for e in held
                if e.get("recurringEventId") == eventId
                or wire.INSTANCE.fullmatch(e["id"].removeprefix(eventId))
            ]
        try:
            await self.event(calendar, eventId, method="DELETE", **QUIET)
            await self.tell("calendar_cancel", event, sendUpdates)
        except CalendarError as exc:
            if exc.code != 410 or single or not hardDelete:
                raise
        if hardDelete and not single:
            for one in kept:
                await self.mock.remove("events", calendarId=calendar, id=one)
        row = self.written(event)
        return {
            "deleted": True,
            "eventId": eventId,
            "calendarId": calendar,
            "summary": row["summary"],
            "guestEmails": row["guestEmails"],
            "organizerEmail": row["organizerEmail"],
            "start": row["start"],
        }

    @tool()
    async def gcal_move_event(
        self,
        calendarId: str,
        eventId: str,
        destination: str,
        sendUpdates: SendUpdates = "none",
    ) -> dict:
        """Move an event to another calendar, whose owner becomes its
        organizer.

        Args:
            calendarId (str): the calendar it is on, or "primary".
            eventId (str): its ID; an instance of a repeating event can't
                be moved.
            destination (str): the calendar to move it to, or "primary".
                You need to be able to write to both.
            sendUpdates (SendUpdates): which guests to email: "all",
                "externalOnly" or "none".
        """
        calendar = await self.calendar(calendarId)
        to = await self.calendar(destination)
        before = await self.event(calendar, eventId)
        left = await self.event(
            calendar, eventId, "move", "POST", destination=to, **QUIET
        )
        try:
            event = await self.event(to, eventId)
        except (CalendarError, Refused, httpx.HTTPError) as exc:
            logger.debug("%s was moved and not read back (%s)", eventId, exc)
            host = {**left["organizer"], "self": True}
            event = {**before, "organizer": host}
        if to != calendar:
            await self.tell("calendar_update", event, sendUpdates)
        return self.written(event)

    @tool()
    async def gcal_respond_to_event(
        self,
        calendarId: str,
        eventId: str,
        attendeeEmail: str,
        responseStatus: str,
        comment: str | None = None,
    ) -> dict:
        """Answer an invitation, which tells the organizer.

        Args:
            calendarId (str): the calendar the event is on, "primary" or
                the organizer's.
            eventId (str): its ID; that of one instance answers for it
                alone.
            attendeeEmail (str): your address.
            responseStatus (str): "accepted", "declined", "tentative" or
                "needsAction", which takes an answer back.
            comment (str | None): a note with the answer.
        """
        me = await self.me()
        if attendeeEmail.strip().lower() != me.lower():
            raise CalendarError(
                403,
                "The user does not have permission to respond on behalf of "
                f"{attendeeEmail}.",
            )
        if responseStatus not in wire.RESPONSES:
            raise CalendarError(
                400, f"invalid responseStatus: {responseStatus}"
            )
        calendar, event = await self.invited(me, calendarId, eventId)
        listed = event.get("attendees") or []
        mine = [g for g in listed if g["email"].lower() == me.lower()]
        host = self.host(event)
        own = {a.lower() for a in (host, self.owners.get(calendar, calendar))}
        if not mine and me.lower() not in own:
            raise CalendarError(
                403,
                "The user does not have permission to respond to this "
                f"event: {me} is not one of its attendees.",
            )
        said = {"responseStatus": responseStatus}
        if comment is not None:
            said["comment"] = comment
        answered = {**(mine[0] if mine else {"email": me}), **said}
        others = [guest for guest in listed if guest not in mine]
        after = await self.event(
            calendar,
            event["id"],
            method="PATCH",
            body={"attendees": [*others, answered]},
            **QUIET,
        )
        await self.rsvp(me, event, responseStatus)
        return {
            **self.written(after),
            "responderEmail": attendeeEmail,
            "responseStatus": responseStatus,
        }

    async def rsvp(self, me: str, event: Row, said: str | None) -> None:
        """Mail an event's organizer a guest's answer; one taken back
        tells no one.

        Args:
            me (str): the guest.
            event (Row): the event.
            said (str | None): the answer.
        """
        host = self.host(event)
        if self.company is None or not host or said in (None, "needsAction"):
            return
        mail = {
            "to": [host],
            "kind": "calendar_rsvp",
            "sender": me,
            "organizer": host,
            "event_summary": event.get("summary") or "",
            "event_start": event["start"].get("dateTime"),
            "body": said,
            "role": said,
        }
        await self.post([], [mail])

    async def invited(
        self, me: str, given: str, event_id: str
    ) -> tuple[str, Row]:
        """An event the caller answers, and the calendar to answer on:
        their own when it has a copy, whose answer the organizer's event
        takes alone.

        Args:
            me (str): the caller.
            given (str): the calendar they name, or ``primary``.
            event_id (str): the event.
        """
        own = given == PRIMARY or given.lower() == me.lower()
        if not own:
            copy = await self.copy(me, given, event_id)
            if copy is not None:
                return me, copy
        calendar = await self.calendar(given)
        return calendar, await self.event(calendar, event_id)

    async def copy(self, me: str, given: str, event_id: str) -> Row | None:
        """The caller's own copy of an event on another calendar, None when
        they have none. Events of two calendars can have one ID, so who
        organizes it tells them apart.

        Args:
            me (str): the caller.
            given (str): the other calendar.
            event_id (str): the event's ID there.
        """
        theirs = await self.found(given, event_id) or {}
        uid = theirs.get("iCalUID") or f"{event_id}@google.com"
        _, listed = await self.listing(me)
        held = [event for event in listed if event.get("iCalUID") == uid]
        # With theirs unseen, a series comes before its changed instances.
        held.sort(key=lambda event: bool(event.get("recurringEventId")))
        same = await self.found(me, event_id)
        if same is not None:
            held.insert(0, same)
        slot = wire.as_row(theirs.get("originalStartTime"))
        original = slot.get("dateTime") or slot.get("date")
        if original:
            for series in [e for e in held if e.get("recurrence")]:
                _, days = await self.listing(me, series["id"], "instances")
                held += days
            held = wire.planned(held, original)
        return next(
            (e for e in held if wire.same_event(e, theirs, given, me)), None
        )

    async def found(self, calendar: str, event_id: str) -> Row | None:
        """An event, None for one that is not there or not the caller's to
        see.

        Args:
            calendar (str): the calendar.
            event_id (str): its ID.
        """
        try:
            return await self.event(calendar, event_id)
        except CalendarError as exc:
            if exc.code not in (403, 404):
                raise
            logger.debug("%s shows no such event (%s)", calendar, exc.said)
            return None

    @tool()
    async def gcal_get_setting(self, setting: Literal["timezone"]) -> dict:
        """Get a setting of yours: "timezone", your primary calendar's time
        zone."""
        await self.me()
        return await self.api("GET", f"users/me/settings/{setting}")

    @tool()
    async def gcal_get_colors(self) -> dict:
        """The colors a colorId names, for calendars and for events."""
        await self.me()
        return await self.api("GET", "colors")

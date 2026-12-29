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
import base64
import json
import logging
import re
import uuid
from collections.abc import Mapping
from contextlib import AbstractContextManager
from datetime import datetime, timedelta
from typing import Any

import httpx
from agentenv_protocol import DeferredCall, Defers, environment_card
from mocks import slack_wire as wire
from mocks.gateway import ToolGateway
from mocks.mock import Mock
from mocks.proxy import Proxied, Proxy
from mocks.service import Service
from mocks.slack import Reads, channel_row, slack_rows
from mocks.slack_wire import SlackError
from mocks.slack_writes import SlackWrites
from mocks.tools import tool
from services import PROXIED_PORT

logger = logging.getLogger(__name__)

PAGE = 1000
# A channel's or a group DM's name, as the benchmark takes one.
NAME = re.compile(r"[a-z0-9_-]{1,80}")
FOUND = 100
AT_ONCE = 16
# What a search with no words looks for: every message.
ANY = "after:1970"
LAST = "9999999999.999999"
# What the mock has no place for.
UNKEPT = ("files", "drafts", "scheduled_messages", "canvases")
DELIVER = "slack_deliver_scheduled_message"

Row = dict[str, Any]


@environment_card(name="slack")
class SlackTools(Proxied, Service):
    """The company's Slack. Its tools answer in the rows of the
    benchmark's Slack server, from Mirage's mock of Slack's Web API, and an
    agent's CLI and mount read the same mock."""

    name = "slack"

    def __init__(self, mock: Mock) -> None:
        super().__init__(mock)
        self.people: dict[str, str] = {}
        # Each conversation's name and maker, and what the mock lacks of a DM.
        self.published: dict[str, Row] = {}
        # Held while a name is looked up and taken.
        self.naming = asyncio.Lock()
        self.jobs: dict[str, tuple[str, dict]] = {}
        self.scheduled: dict[str, Row] = {}

    @classmethod
    def running(cls) -> AbstractContextManager[Mock]:
        """The mock, which this env alone reaches past the proxy."""
        return Mock.spawn("slack", {}, port=PROXIED_PORT, host="127.0.0.1")

    def proxy(self, upstream: httpx.AsyncClient) -> Proxy:
        """The mock's address for every caller.

        Args:
            upstream (httpx.AsyncClient): the mock, at its own address.
        """
        writes = SlackWrites(self, ToolGateway(self.clock), upstream)
        return Proxy(upstream, gate=Reads(self), writes=writes)

    @staticmethod
    def fixture(data: dict) -> dict:
        """The workspace's people, conversations and messages.

        Args:
            data (dict): the data as the benchmark publishes it.
        """
        unkept = [name for name in UNKEPT if data.get(name)]
        if unkept:
            raise ValueError(f"no place for the workspace's {unkept}")
        return slack_rows(
            *(data.get(k, []) for k in ("users", "channels", "messages"))
        )

    async def load(self, data: dict) -> None:
        """Replace the workspace.

        Args:
            data (dict): the data as the benchmark publishes it.
        """
        rows = self.fixture(data)
        await self.mock.load(rows)
        self.people = {
            u["email"].lower(): u["id"] for u in rows["users"] if u["email"]
        }
        self.published = {
            c["id"]: {
                "name": c["name"],
                "creator": c["creator"],
                **({"num_members": len(c["members"])} if c["is_mpim"] else {}),
            }
            for c in data.get("channels", [])
        }
        self.jobs.clear()
        self.scheduled.clear()

    def me(self) -> str:
        """The ID of who a call is made as."""
        email = self.user().lower()
        if email not in self.people:
            refused = {"code": 403, "message": f"{email!r} is not in slack"}
            raise SlackError(
                "unknown_identity",
                body={"reason": "unknown_identity", "error": refused},
            )
        return self.people[email]

    async def api(
        self, method: str, person: str | None = None, **args: Any
    ) -> dict:
        """What Slack's API answers one call.

        Args:
            method (str): the API method.
            person (str | None): the ID of who makes it, None for the
                caller.
            **args (Any): its arguments; one that is None is left out.
        """
        answer = await self.mock.http.post(
            f"/api/{method}",
            data={k: str(v) for k, v in args.items() if v is not None},
            headers=self.auth(person),
        )
        answer.raise_for_status()
        body = answer.json()
        if not body["ok"]:
            raise SlackError(body["error"])
        return body

    def auth(self, person: str | None = None) -> dict[str, str]:
        """The header of a person's own token.

        Args:
            person (str | None): their ID, None for the caller.
        """
        token = f"xoxp-default.{person or self.me()}"
        return {"Authorization": f"Bearer {token}"}

    async def every(self, method: str, key: str, **args: Any) -> list:
        """Every row a paged method has, over all of its pages.

        Args:
            method (str): the API method.
            key (str): what its answer calls the rows.
            **args (Any): its arguments.
        """
        rows, cursor = [], None
        while cursor != "":
            page = await self.api(method, limit=PAGE, cursor=cursor, **args)
            rows += page[key]
            cursor = page["response_metadata"]["next_cursor"]
        return rows

    async def users(self) -> dict[str, Row]:
        """The workspace's people, by ID."""
        return {u["id"]: u for u in await self.every("users.list", "members")}

    async def rooms(self) -> dict[str, Row]:
        """The conversations the caller sees, by ID."""
        rows = await self.every(
            "conversations.list",
            "channels",
            types=",".join(wire.ROOM_TYPES),
        )
        return {r["id"]: self.titled(r) for r in rows}

    def titled(self, room: Row) -> Row:
        """A conversation, with the name of a group DM, which the mock
        doesn't keep.

        Args:
            room (Row): the conversation, as Slack's API answers it.
        """
        if wire.kind_of(room) != "mpim":
            return room
        return {**room, **self.published.get(room["id"], {})}

    def room_row(self, room: Row) -> Row:
        """A conversation as the benchmark's server answers it.

        Args:
            room (Row): the conversation, as Slack's API answers it.
        """
        row = wire.room_row(room, self.me())
        # A create cut short leaves a conversation whose maker is not kept.
        held = {"creator": None, **self.published.get(room["id"], {})}
        return {**row, **held}

    def person(self, named: str, users: Mapping[str, Row]) -> str:
        """The ID of the person a caller names.

        Args:
            named (str): an ID, an email, a handle, a display or full name
                one person has, or ``me``.
            users (Mapping[str, Row]): the workspace's people.
        """
        name = named.lstrip("@")
        if name in users:
            return name
        if name.lower() == "me":
            return self.me()
        if "@" in name and name.lower() in self.people:
            return self.people[name.lower()]
        for read in (
            lambda u: u["name"],
            lambda u: u["profile"]["display_name"],
            lambda u: u["real_name"].lower(),
        ):
            held = [
                i for i, u in users.items() if read(u) in (name, name.lower())
            ]
            if name and len(held) == 1:
                return held[0]
        raise SlackError("user_not_found", f"user={named!r} did not resolve")

    def room(
        self,
        named: str,
        rooms: Mapping[str, Row],
        users: Mapping[str, Row] | None = None,
    ) -> Row:
        """The conversation a caller names.

        Args:
            named (str): an ID, a channel's name or, given ``users``, the
                person the caller's DM is with.
            rooms (Mapping[str, Row]): the conversations they see.
            users (Mapping[str, Row] | None): the workspace's people.
        """
        if named in rooms:
            return rooms[named]
        name = named.lstrip("#")
        found = [r for r in rooms.values() if name and r.get("name") == name]
        if not found and users:
            try:
                person = self.person(named, users)
            except SlackError as exc:
                logger.debug("%s names no one either (%s)", named, exc)
                person = None
            found = [
                r
                for r in rooms.values()
                if person and r.get("is_im") and r["user"] == person
            ]
        if not found:
            raise SlackError(
                "channel_not_found", f"channel={named!r} did not resolve"
            )
        return found[0]

    async def target(self, named: str) -> tuple[Row, dict[str, Row]]:
        """Where a write to a conversation or a person goes, the caller's
        DM with that person opened when there is none, and the workspace's
        people.

        Args:
            named (str): a conversation or a person.
        """
        users, rooms = await self.users(), await self.rooms()
        try:
            return self.room(named, rooms, users), users
        except SlackError:
            try:
                person = self.person(named, users)
            except SlackError as exc:
                raise SlackError(
                    "channel_not_found", f"channel={named!r} did not resolve"
                ) from exc
        opened = await self.opened([person])
        return (await self.rooms())[opened], users

    async def opened(self, people: list[str], **more: Any) -> str:
        """The ID of the caller's DM or group DM with some people, opened
        when there is none.

        Args:
            people (list[str]): their IDs, without the caller's.
            **more (Any): what else the mock lacks of it.
        """
        at = int((await self.now()).timestamp())
        made = await self.api("conversations.open", users=",".join(people))
        named = made["channel"]["id"]
        if len(people) > 1 and not made.get("already_open"):
            # The mock opens a group DM with no member to name it after, and
            # Mirage then lists no DM at all.
            members = [self.me(), *people]
            row = {
                "id": named,
                "name": f"mpdm-{'--'.join(members)}",
                "is_im": False,
                "is_mpim": True,
                "is_private": True,
                "is_archived": False,
                "topic": "",
                "purpose": "",
                "members": members,
                "created": at,
            }
            await self.mock.remove("channels", id=named)
            await self.mock.add({"channels": [channel_row(row)]})
        if not made.get("already_open") or named not in self.published:
            self.published[named] = {
                "creator": self.me(),
                "created": at,
                **more,
            }
        return named

    async def joined(self, method: str, room: Row, **args: Any) -> dict:
        """A write to a conversation, whose public channel the caller joins
        first when they are not in it: the benchmark's server lets everyone
        write there.

        Args:
            method (str): the API method.
            room (Row): the conversation.
            **args (Any): the method's other arguments.
        """
        try:
            return await self.api(method, **args)
        except SlackError as exc:
            if exc.code != "not_in_channel":
                raise
        await self.api("conversations.join", channel=room["id"])
        return await self.api(method, **args)

    async def as_self(
        self, user: str | None, users: Mapping[str, Row]
    ) -> None:
        """Refuse a write in someone else's name.

        Args:
            user (str | None): whom the caller asks to write as.
            users (Mapping[str, Row]): the workspace's people.
        """
        if user and self.person(user, users) != self.me():
            raise SlackError(
                "permission_denied",
                f"acting user {self.me()!r} may not post as {user!r}",
            )

    async def one(self, channel: str, ts: str) -> Row:
        """One message, a thread's first or a reply.

        Args:
            channel (str): its conversation's ID.
            ts (str): its timestamp.
        """
        try:
            page = await self.api(
                "conversations.replies", channel=channel, ts=ts, limit=1
            )
        except SlackError as exc:
            if exc.code == "thread_not_found":
                raise SlackError("message_not_found") from exc
            raise
        return page["messages"][0]

    async def thread(self, channel: str, ts: str) -> list[Row]:
        """A thread, oldest first, by any message in it.

        Args:
            channel (str): its conversation's ID.
            ts (str): the timestamp of its first message or of a reply.
        """
        first = await self.one(channel, ts)
        root = first.get("thread_ts", ts)
        rows = {
            m["ts"]: m
            for m in await self.every(
                "conversations.replies", "messages", channel=channel, ts=root
            )
        }
        return [rows[at] for at in sorted(rows, key=float)]

    async def root(self, channel: str, ts: str | None) -> str | None:
        """The thread a write answers in.

        Args:
            channel (str): the conversation's ID.
            ts (str | None): any message of the thread, None for no
                thread.
        """
        if ts is None:
            return None
        if not wire.BOUND.fullmatch(ts):
            raise SlackError(
                "invalid_thread_ts",
                "thread_ts must be a Slack timestamp (e.g. "
                '"1700000000.000000")',
            )
        try:
            return (await self.one(channel, ts)).get("thread_ts", ts)
        except SlackError as exc:
            raise SlackError(
                "thread_not_found",
                f"thread_ts={ts} names no message in {channel}",
            ) from exc

    def shown(self, rows: list[Row], response_format: str | None) -> list[Row]:
        """Message rows as detailed as the caller asks for.

        Args:
            rows (list[Row]): the rows.
            response_format (str | None): ``detailed`` or ``concise``.
        """
        if response_format != "concise":
            return rows
        return [{k: r[k] for k in wire.CONCISE if k in r} for r in rows]

    async def history(
        self,
        channel_id: str,
        cursor: str | None,
        size: int,
        oldest: str | None,
        latest: str | None,
        activity: bool,
        window: timedelta | None = None,
    ) -> dict:
        """One page of a conversation, newest first.

        Args:
            channel_id (str): the conversation, or the person whose DM.
            cursor (str | None): where the page starts.
            size (int): how many messages it holds.
            oldest (str | None): the first moment it may show.
            latest (str | None): the last.
            activity (bool): whether it shows who joined and left.
            window (timedelta | None): how far back it reaches.
        """
        users = await self.users()
        try:
            room = self.room(channel_id, await self.rooms(), users)
        except SlackError as exc:
            raise SlackError("channel_not_found") from exc
        since = wire.bound(oldest, "oldest")
        until = wire.bound(latest, "latest", upper=True) or LAST
        if window is not None:
            start = (await self.now() - window).timestamp()
            since = max(since or "", f"{start:.6f}")
        rows: list[Row] = []
        cursor = cursor or None
        while len(rows) < size and cursor != "":
            page = await self.api(
                "conversations.history",
                channel=room["id"],
                cursor=cursor,
                limit=size - len(rows),
                oldest=since,
                latest=until,
                inclusive="true",
            )
            rows += [
                m
                for m in page["messages"]
                if activity or m.get("subtype") not in wire.JOINS
            ]
            cursor = page["response_metadata"]["next_cursor"]
        answer = {
            "ok": True,
            "messages": [
                wire.message_row(m, room, users, self.clock.timezone)
                for m in rows
            ],
            "has_more": bool(cursor),
            "response_metadata": {"next_cursor": cursor or ""},
        }
        if window is not None and not rows:
            held = await self.api(
                "conversations.history", channel=room["id"], limit=1
            )
            if held["messages"]:
                answer["warning"] = "window_empty"
        return answer

    async def replies(
        self,
        channel_id: str,
        ts: str,
        cursor: str | None,
        size: int,
        oldest: str | None,
        latest: str | None,
        activity: bool,
    ) -> dict:
        """One page of a thread, oldest first, its first message on the
        first page.

        Args:
            channel_id (str): the conversation.
            ts (str): any message of the thread.
            cursor (str | None): where the page starts.
            size (int): how many replies it holds.
            oldest (str | None): the first moment a reply may be of.
            latest (str | None): the last.
            activity (bool): whether it shows who joined and left.
        """
        users = await self.users()
        try:
            room = self.room(channel_id, await self.rooms())
        except SlackError as exc:
            raise SlackError("channel_not_found") from exc
        since = float(wire.bound(oldest, "oldest") or 0)
        until = float(wire.bound(latest, "latest", upper=True) or LAST)
        first, *others = await self.thread(room["id"], ts)
        kept = [
            wire.message_row(m, room, users, self.clock.timezone)
            for m in others
            if since <= float(m["ts"]) <= until
            and (activity or m.get("subtype") not in wire.JOINS)
        ]
        page = wire.paged("messages", kept, cursor, size)
        del page["total_count"]
        if not cursor:
            row = wire.message_row(first, room, users, self.clock.timezone)
            page["messages"] = [row, *page["messages"]]
        return page

    async def places(
        self,
        named: list[str],
        rooms: Mapping[str, Row],
        users: Mapping[str, Row],
    ) -> set[str]:
        """The IDs of the conversations a search names: a channel, or the
        caller's DM with a person, none when they have no such DM.

        Args:
            named (list[str]): the names.
            rooms (Mapping[str, Row]): the conversations the caller sees.
            users (Mapping[str, Row]): the workspace's people.
        """
        found = set()
        for name in named:
            try:
                found.add(self.room(name, rooms, users)["id"])
            except SlackError as exc:
                try:
                    self.person(name, users)
                except SlackError:
                    raise SlackError(
                        "channel_not_found", f"in:{name!r} did not resolve"
                    ) from exc
        return found

    async def with_person(
        self, person: str, hits: list[Row], rooms: Mapping[str, Row]
    ) -> list[Row]:
        """The hits in conversations a person takes part in: a DM they are
        in, a thread they started or answered.

        Args:
            person (str): their ID.
            hits (list[Row]): messages, as Slack's search answers them.
            rooms (Mapping[str, Row]): the conversations the caller sees.
        """
        shut = {
            i
            for i, r in rooms.items()
            if wire.kind_of(r) in ("im", "mpim")
            and person in await self.members(i)
        }
        threads = {(m["channel"]["id"], m["root"]) for m in hits if m["root"]}
        held = {
            (channel, root)
            for channel, root in threads
            - {(c, r) for c, r in threads if c in shut}
            if any(
                m["user"] == person for m in await self.thread(channel, root)
            )
        }
        return [
            m
            for m in hits
            if m["channel"]["id"] in shut
            or (m["channel"]["id"], m["root"]) in held
        ]

    async def members(self, channel: str) -> list[str]:
        """The IDs of the people in a conversation.

        Args:
            channel (str): its ID.
        """
        return await self.every(
            "conversations.members", "members", channel=channel
        )

    async def found(
        self, method: str, key: str, words: list[str]
    ) -> list[Row]:
        """Everything Slack's search answers, over all of its pages.

        Args:
            method (str): the API method.
            key (str): what its answer calls the matches.
            words (list[str]): what to look for.
        """
        rows, page, pages = [], 1, 1
        while page <= pages:
            answer = await self.api(
                method, query=" ".join(words) or ANY, count=FOUND, page=page
            )
            rows += answer[key]["matches"]
            pages = answer[key]["paging"]["pages"]
            page += 1
        return rows

    async def files(self, **args: Any) -> dict[str, Row]:
        """The files the caller sees, by ID.

        Args:
            **args (Any): what ``files.list`` takes to name fewer.
        """
        rows, page, pages = {}, 1, 1
        while page <= pages:
            listed = await self.api(
                "files.list", count=PAGE, page=page, **args
            )
            rows |= {f["id"]: f for f in listed["files"]}
            pages = listed["paging"]["pages"]
            page += 1
        return rows

    async def linked(self, link: Any, public: bool, answer: dict) -> dict:
        """The one message a search for its own link finds, whatever else
        the search asks for, as at the benchmark's.

        Args:
            link (Any): the match of the link.
            public (bool): whether public channels alone are searched.
            answer (dict): the answer that finds nothing.
        """
        users, rooms = await self.users(), await self.rooms()
        try:
            room = self.room(link[1], rooms)
            if public and wire.kind_of(room) != "public_channel":
                return answer
            message = await self.one(room["id"], f"{link[2]}.{link[3]}")
        except SlackError as exc:
            logger.debug("%s links to nothing here (%s)", link[0], exc)
            return answer
        row = wire.message_row(message, room, users, self.clock.timezone)
        return {**answer, "messages": [row], "total_count": 1}

    async def search(
        self,
        query: str,
        cursor: str | None = None,
        limit: int = 20,
        after: str | None = None,
        before: str | None = None,
        channel_types: str | None = None,
        content_types: str | None = None,
        include_bots: bool | None = None,
        only_my_channels: bool = False,
        response_format: str | None = None,
        sort: str | None = None,
        sort_dir: str | None = None,
        filters: Mapping[str, str | None] | None = None,
        public: bool = False,
    ) -> dict:
        """One page of what a search finds. The mock finds the words; the
        modifiers, whose names, days and scopes are the benchmark's, are
        kept here.

        Args:
            query (str): the query, in Slack's search syntax.
            cursor (str | None): where the page starts.
            limit (int): how many of each kind it holds.
            after (str | None): the first moment a hit may be of.
            before (str | None): the last.
            channel_types (str | None): the kinds of conversation searched.
            content_types (str | None): messages, files or both.
            include_bots (bool | None): False to leave out bots.
            only_my_channels (bool): whether to search only where the
                caller is a member.
            response_format (str | None): ``detailed`` or ``concise``.
            sort (str | None): ``score`` or ``timestamp``, both by time.
            sort_dir (str | None): ``asc`` for the oldest first.
            filters (Mapping[str, str | None] | None): modifiers given as
                arguments, each over the query's own; ``dm`` names a DM or
                group DM.
        """
        wire.among(sort, "sort", ("score", "timestamp"))
        wire.among(sort_dir, "sort_dir", ("asc", "desc"))
        wire.among(response_format, "response_format", ("detailed", "concise"))
        asked = wire.asked(query)
        over = {op: [v] for op, v in (filters or {}).items() if v}
        for op, other in (("with", "to"), ("dm", "in")):
            if op in over:
                asked.named.pop(other, None)
        asked.named |= over
        types = [
            t.strip() for t in (channel_types or "").split(",") if t.strip()
        ]
        arms = [
            t.strip()
            for t in (content_types or "messages").split(",")
            if t.strip()
        ]
        for name, given, allowed in (
            ("channel_types", types, wire.ROOM_TYPES),
            ("content_types", arms, ("messages", "files")),
        ):
            for value in given:
                wire.among(value, name, allowed)
        size = wire.page_size(limit, 20, 100)
        link = wire.PERMALINK.fullmatch(query.strip())
        if link:
            return await self.linked(
                link, public, wire.paged("messages", [], None, size)
            )
        users, rooms = await self.users(), await self.rooms()
        start = float(wire.bound(after, "after") or 0)
        end = float(wire.bound(before, "before", upper=True) or LAST)
        first, last = self.days(asked, await self.now())
        inside = await self.places(asked.names("in"), rooms, users)
        outside = await self.places(asked.names("-in"), rooms, users)
        dms = {
            i
            for i in await self.places(asked.names("dm"), rooms, users)
            if wire.kind_of(rooms[i]) in ("im", "mpim")
        }
        authors = {self.person(n, users) for n in asked.names("from")}
        barred = {self.person(n, users) for n in asked.names("-from")}
        searched = {
            i
            for i, r in rooms.items()
            if (not types or wire.kind_of(r) in types)
            and (not asked.names("in") or i in inside)
            and (not asked.names("dm") or i in dms)
            and i not in outside
            and (not only_my_channels or self.me() in await self.members(i))
        }

        def kept(at: float, user: str | None) -> bool:
            return (
                start <= at <= end
                and first <= at < last
                and (not authors or user in authors)
                and user not in barred
                and (
                    include_bots is not False
                    or not users.get(user or "", {}).get("is_bot")
                )
            )

        hits: list[Row] = []
        if "messages" in arms:
            dropped = {
                (m["channel"]["id"], m["ts"])
                for phrase in asked.unwanted
                for m in await self.found(
                    "search.messages", "messages", [phrase]
                )
            }
            for m in await self.found(
                "search.messages", "messages", asked.words
            ):
                if (
                    m["channel"]["id"] in searched
                    and (m["channel"]["id"], m["ts"]) not in dropped
                    and kept(float(m["ts"]), m["user"])
                ):
                    _, _, root = m["permalink"].partition("?thread_ts=")
                    hits.append({**m, "root": root})
            hits = await self.narrowed(hits, asked, rooms, users)
            if sort_dir == "asc":
                hits.reverse()
        page = wire.paged("messages", hits, cursor, size)
        page["messages"] = self.shown(
            await self.full(page["messages"], rooms, users), response_format
        )
        if "files" in arms:
            listed = await self.files()
            unwanted = {
                f["id"]
                for phrase in asked.unwanted
                for f in await self.found("search.files", "files", [phrase])
            }
            files = [
                wire.file_row(f, listed[f["id"]]["user"], self.clock.timezone)
                for f in await self.found("search.files", "files", asked.words)
                if f["id"] not in unwanted
                and searched & set(f["channels"])
                and kept(f["timestamp"], listed[f["id"]]["user"])
            ]
            more = wire.paged("files", files, cursor, size)
            page["files"] = more["files"]
            page["files_total_count"] = more["total_count"]
            if more["has_more"]:
                page["has_more"] = True
                page["response_metadata"] = more["response_metadata"]
        return page

    @staticmethod
    def days(asked: wire.Asked, now: datetime) -> tuple[float, float]:
        """The span a search's date modifiers leave, its end not in it.

        Args:
            asked (wire.Asked): the search.
            now (datetime): the time it is.
        """
        first, last = 0.0, float(LAST)
        for value in asked.names("on")[-1:]:
            at = wire.day(value, now)
            return at.timestamp(), wire.next_day(at).timestamp()
        for value in asked.names("during")[-1:]:
            start, end = wire.period(value, now)
            return start.timestamp(), end.timestamp()
        for value in asked.names("after")[-1:]:
            first = wire.next_day(wire.day(value, now)).timestamp()
        for value in asked.names("before")[-1:]:
            last = wire.day(value, now).timestamp()
        return first, last

    async def narrowed(
        self,
        hits: list[Row],
        asked: wire.Asked,
        rooms: Mapping[str, Row],
        users: Mapping[str, Row],
    ) -> list[Row]:
        """The hits that also hold what ``to:``, ``with:``, ``is:`` and
        ``has:`` ask for.

        Args:
            hits (list[Row]): messages, as Slack's search answers them.
            asked (wire.Asked): the search.
            rooms (Mapping[str, Row]): the conversations the caller sees.
            users (Mapping[str, Row]): the workspace's people.
        """
        if asked.names("is"):
            hits = [m for m in hits if m["root"] not in ("", m["ts"])]
        for wanted in asked.names("has"):
            if wanted.lower() == "link":
                hits = [
                    m
                    for m in hits
                    if "http://" in m["text"] or "https://" in m["text"]
                ]
                continue
            rows = await self.messages(hits)
            name = wanted.strip(":")
            hits = [
                m
                for m, row in zip(hits, rows, strict=True)
                if (
                    row.get("files")
                    if wanted.lower() == "file"
                    else name in [r["name"] for r in row.get("reactions", [])]
                )
            ]
        people = asked.names("to") + asked.names("with")
        if people:
            either = [
                await self.with_person(self.person(n, users), hits, rooms)
                for n in people
            ]
            hits = [m for m in hits if any(m in some for some in either)]
        return hits

    async def messages(self, hits: list[Row]) -> list[Row]:
        """Each hit's whole message, whose text a search rewrites.

        Args:
            hits (list[Row]): messages, as Slack's search answers them.
        """
        few = asyncio.Semaphore(AT_ONCE)

        async def whole(hit: Row) -> Row:
            async with few:
                return await self.one(hit["channel"]["id"], hit["ts"])

        return await asyncio.gather(*(whole(h) for h in hits))

    async def full(
        self,
        hits: list[Row],
        rooms: Mapping[str, Row],
        users: Mapping[str, Row],
    ) -> list[Row]:
        """Search hits as the benchmark's server answers them, a DM's with
        who is in it.

        Args:
            hits (list[Row]): messages, as Slack's search answers them.
            rooms (Mapping[str, Row]): the conversations the caller sees.
            users (Mapping[str, Row]): the workspace's people.
        """
        shut = {
            h["channel"]["id"]
            for h in hits
            if wire.kind_of(rooms[h["channel"]["id"]]) in ("im", "mpim")
        }
        rosters = {i: await self.members(i) for i in shut}
        rows = []
        for hit, message in zip(hits, await self.messages(hits), strict=True):
            room = rooms[hit["channel"]["id"]]
            row = wire.message_row(message, room, users, self.clock.timezone)
            if room["id"] in rosters:
                row["participants"] = [
                    wire.profile(users.get(i)) for i in rosters[room["id"]]
                ]
            rows.append(row)
        return rows

    def dm_info(self, room: Row, users: Mapping[str, Row]) -> dict:
        """Who a DM a write went to is with; nothing for a channel.

        Args:
            room (Row): the conversation.
            users (Mapping[str, Row]): the workspace's people.
        """
        if not room.get("is_im"):
            return {}
        person = room["user"]
        info = {
            "channel_id": room["id"],
            "name": users[person]["name"],
            "is_dm": True,
            "user": person,
        }
        return {"channel_info": info}

    async def post(
        self,
        channel_id: str,
        text: str,
        thread_ts: str | None,
        broadcast: bool,
        user: str | None,
    ) -> tuple[Row, Row, dict]:
        """Post a message: the message, where it went, and what every
        tool that posts answers of it.

        Args:
            channel_id (str): a conversation or a person.
            text (str): the message.
            thread_ts (str | None): any message of the thread it answers.
            broadcast (bool): whether a reply also shows in the channel.
            user (str | None): whom the caller asks to post as.
        """
        room, users = await self.target(channel_id)
        await self.as_self(user, users)
        if not text.strip():
            raise SlackError("no_text")
        root = await self.root(room["id"], thread_ts)
        sent = await self.joined(
            "chat.postMessage",
            room,
            channel=room["id"],
            text=text,
            thread_ts=root,
            reply_broadcast="true" if broadcast and root else None,
        )
        message = await self.one(room["id"], sent["ts"])
        return message, room, self.receipt(message, room, users)

    def receipt(
        self, message: Row, room: Row, users: Mapping[str, Row]
    ) -> dict:
        """What every tool that posts answers of the message.

        Args:
            message (Row): the message.
            room (Row): where it is.
            users (Mapping[str, Row]): the workspace's people.
        """
        ts, root = message["ts"], message.get("thread_ts")
        return {
            "ok": True,
            "ts": ts,
            "channel": room["id"],
            "message_link": wire.permalink(room["id"], ts, root),
            "message_context": {"message_ts": ts, "channel_id": room["id"]},
            **self.dm_info(room, users),
        }

    @tool()
    async def slack_channels_list(
        self,
        channel_types: str | None = None,
        cursor: str | None = None,
        limit: int = 100,
        sort: str | None = None,
        exclude_archived: bool = False,
    ) -> dict:
        """List conversations you can see, by ID. channel_types is a
        comma-separated list of public_channel (the default),
        private_channel, im and mpim; a DM names who it is with in user.
        sort takes popularity. Page with response_metadata.next_cursor."""
        types = [t.strip() for t in (channel_types or "").split(",")]
        if channel_types is None:
            types = ["public_channel"]
        if not set(types) <= set(wire.ROOM_TYPES):
            raise SlackError(
                "invalid_types",
                "channel_types: must be a comma-separated list of "
                + ", ".join(wire.ROOM_TYPES),
            )
        if sort not in (None, "popularity"):
            raise SlackError("invalid_sort")
        rows = [
            self.room_row(r)
            for _, r in sorted((await self.rooms()).items())
            if wire.kind_of(r) in types
            and not (exclude_archived and r.get("is_archived"))
        ]
        if sort:
            rows.sort(key=lambda r: -r["num_members"])
        size = max(1, min(limit, 999))
        page = wire.paged("channels", rows, cursor, size)
        del page["total_count"]
        return page

    @tool()
    async def slack_conversations_history(
        self,
        channel_id: str,
        cursor: str | None = None,
        include_activity_messages: bool = False,
        limit: int | str | None = None,
        oldest: str | None = None,
        latest: str | None = None,
    ) -> dict:
        """Get messages of a channel or DM, newest first. channel_id is an
        ID, a channel's name, or a user's ID for your DM with them. limit
        is a count (default 50, max 200) or a time range such as 1d or 1w;
        oldest and latest are timestamps, inclusive. Thread replies are not
        included (read them with slack_conversations_replies). Page with
        response_metadata.next_cursor while has_more is true."""
        window = (
            wire.WINDOW.fullmatch(limit) if isinstance(limit, str) else None
        )
        span = None
        if window:
            count = int(window[1])
            span = timedelta(days=count * (7 if window[2] == "w" else 1))
        size = 200 if window else wire.page_size(limit, 50, 200)
        return await self.history(
            channel_id,
            cursor,
            size,
            oldest,
            latest,
            include_activity_messages,
            span,
        )

    @tool()
    async def slack_read_channel(
        self,
        channel_id: str,
        cursor: str | None = None,
        limit: int | None = None,
        include_activity_messages: bool = False,
        oldest: str | None = None,
        latest: str | None = None,
        response_format: str | None = None,
    ) -> dict:
        """Read messages of a channel or DM, newest first: channel_id is an
        ID, a #name, or a user's ID for your DM with them. limit is at most
        100, the default; oldest and latest are timestamps, inclusive.
        response_format takes detailed and concise. Thread replies are not
        included (read them with slack_read_thread). Page with
        response_metadata.next_cursor while has_more is true."""
        wire.among(response_format, "response_format", ("detailed", "concise"))
        page = await self.history(
            channel_id,
            cursor,
            wire.page_size(limit, 100, 100),
            oldest,
            latest,
            include_activity_messages,
        )
        page["messages"] = self.shown(page["messages"], response_format)
        return page

    @tool()
    async def slack_conversations_replies(
        self,
        channel_id: str,
        thread_ts: str,
        cursor: str | None = None,
        include_activity_messages: bool = False,
        limit: int | str | None = None,
        oldest: str | None = None,
        latest: str | None = None,
    ) -> dict:
        """Get a thread, oldest first, its first message included.
        thread_ts is the ts of any message in it; limit counts replies
        (default 50, max 200)."""
        return await self.replies(
            channel_id,
            thread_ts,
            cursor,
            wire.page_size(limit, 50, 200),
            oldest,
            latest,
            include_activity_messages,
        )

    @tool()
    async def slack_read_thread(
        self,
        channel_id: str,
        message_ts: str,
        limit: int | None = None,
        cursor: str | None = None,
        include_activity_messages: bool = False,
        oldest: str | None = None,
        latest: str | None = None,
        response_format: str | None = None,
    ) -> dict:
        """Read a thread, oldest first, its first message included.
        message_ts is the ts of any message in it; limit counts replies
        (default 100, max 1000). response_format takes detailed and
        concise."""
        wire.among(response_format, "response_format", ("detailed", "concise"))
        page = await self.replies(
            channel_id,
            message_ts,
            cursor,
            wire.page_size(limit, 100, 1000),
            oldest,
            latest,
            include_activity_messages,
        )
        page["messages"] = self.shown(page["messages"], response_format)
        return page

    @tool()
    async def slack_conversations_search_messages(
        self,
        search_query: str | None = None,
        cursor: str | None = None,
        limit: int = 20,
        filter_date_on: str | None = None,
        filter_date_during: str | None = None,
        filter_date_after: str | None = None,
        filter_date_before: str | None = None,
        filter_in_channel: str | None = None,
        filter_in_im_or_mpim: str | None = None,
        filter_threads_only: bool = False,
        filter_users_from: str | None = None,
        filter_users_with: str | None = None,
        sort: str | None = None,
        sort_dir: str | None = None,
    ) -> dict:
        """Search messages in every conversation you can see, newest first
        unless sort_dir is asc. search_query takes words, which must all
        match, and Slack's modifiers (in:, from:, with:, before:, after:,
        on:, during:, is:thread, has:link) or a message's URL; a filter_*
        argument replaces the same modifier, filter_users_with also to:,
        and filter_in_im_or_mpim, which takes a DM or a group DM, in:.
        Dates are YYYY-MM-DD, and during also takes a month or a year."""
        filters = {
            "on": filter_date_on,
            "during": filter_date_during,
            "after": filter_date_after,
            "before": filter_date_before,
            "in": filter_in_channel,
            "dm": filter_in_im_or_mpim,
            "is": "thread" if filter_threads_only else None,
            "from": filter_users_from,
            "with": filter_users_with,
        }
        if not search_query and not any(filters.values()):
            raise SlackError("missing_query_or_filter")
        return await self.search(
            search_query or "",
            cursor,
            limit,
            sort=sort,
            sort_dir=sort_dir,
            filters=filters,
        )

    @tool()
    async def slack_search_public(
        self,
        keywords: list[str] | None = None,
        filters: str | None = None,
        natural_language_query: str | None = None,
        query: str | None = None,
        cursor: str | None = None,
        limit: int = 20,
        after: str | None = None,
        before: str | None = None,
        content_types: str | None = None,
        include_bots: bool | None = None,
        only_my_channels: bool = False,
        response_format: str | None = None,
        sort: str | None = None,
        sort_dir: str | None = None,
    ) -> dict:
        """Search messages in public channels only. The arguments are those
        of slack_search_public_and_private without channel_types."""
        return await self.search(
            wire.joined(query, keywords, filters),
            cursor,
            limit,
            after,
            before,
            "public_channel",
            content_types,
            include_bots,
            only_my_channels,
            response_format,
            sort,
            sort_dir,
            public=True,
        )

    @tool()
    async def slack_search_public_and_private(
        self,
        keywords: list[str] | None = None,
        filters: str | None = None,
        natural_language_query: str | None = None,
        query: str | None = None,
        cursor: str | None = None,
        limit: int = 20,
        after: str | None = None,
        before: str | None = None,
        channel_types: str | None = None,
        content_types: str | None = None,
        include_bots: bool | None = None,
        only_my_channels: bool = False,
        response_format: str | None = None,
        sort: str | None = None,
        sort_dir: str | None = None,
    ) -> dict:
        """Search messages, and files when content_types names them, in
        every conversation you can see, newest first unless sort_dir is
        asc. Give keywords, filters or query. Words must all match (no OR);
        "exact phrase", -word and word* work. filters takes Slack's
        modifiers: in:channel, in:<@U123>, from:<@U123>, to:me,
        before:YYYY-MM-DD, after:, on:, during:month, is:thread, has:link,
        has:file, has::emoji:; files are not narrowed by to:, with:, is: or
        has:. natural_language_query is not used. after and before are Unix
        timestamps,
        inclusive. channel_types is a comma-separated list of
        public_channel, private_channel, im and mpim. response_format takes
        detailed and concise. limit is at most 100. Page with
        response_metadata.next_cursor while has_more is true."""
        return await self.search(
            wire.joined(query, keywords, filters),
            cursor,
            limit,
            after,
            before,
            channel_types,
            content_types,
            include_bots,
            only_my_channels,
            response_format,
            sort,
            sort_dir,
        )

    @tool()
    async def slack_send_message(
        self,
        channel_id: str,
        message: str,
        thread_ts: str | None = None,
        user: str | None = None,
        reply_broadcast: bool = False,
    ) -> dict:
        """Send a message to a channel (ID or #name) or, by their user ID,
        to a person as a DM. thread_ts, the ts of any message in a thread,
        makes it a reply; reply_broadcast also shows the reply in the
        channel."""
        sent, _, body = await self.post(
            channel_id, message, thread_ts, reply_broadcast, user
        )
        kept = ("text", "user", "thread_ts", "subtype")
        body["message"] = {k: sent[k] for k in kept if k in sent}
        if "thread_ts" in sent:
            body["thread_ts"] = sent["thread_ts"]
        return body

    @tool()
    async def slack_conversations_add_message(
        self,
        channel_id: str,
        payload: str,
        content_type: str = "text/markdown",
        thread_ts: str | None = None,
        user_id: str | None = None,
        reply_broadcast: bool = False,
    ) -> dict:
        """Add a message to a channel or DM by channel_id, or to a person
        by their user ID. content_type is text/markdown or text/plain;
        thread_ts and reply_broadcast work as in slack_send_message."""
        if content_type not in ("text", "text/markdown", "text/plain"):
            raise SlackError("invalid_content_type")
        sent, room, body = await self.post(
            channel_id, payload.strip(), thread_ts, reply_broadcast, user_id
        )
        body["message"] = wire.plain_message(sent, room["id"])
        return body

    @tool()
    async def slack_upload_file(
        self,
        channel_id: str,
        filename: str,
        content: str | None = None,
        content_base64: str | None = None,
        title: str | None = None,
        thread_ts: str | None = None,
        initial_comment: str | None = None,
    ) -> dict:
        """Upload a file into a channel, a thread or, by their user ID, a
        person's DM, with an optional message. Give exactly one of content
        (text) and content_base64 (binary)."""
        if (content is None) == (content_base64 is None):
            raise SlackError(
                "invalid_arguments",
                "content: give exactly one of content and content_base64",
            )
        try:
            data = (
                base64.b64decode(content_base64, validate=True)
                if content is None
                else content.encode()
            )
        except ValueError as exc:
            raise SlackError(
                "invalid_arguments", "content_base64: must be valid base64"
            ) from exc
        if not data:
            raise SlackError("no_file_data")
        room, users = await self.target(channel_id)
        root = await self.root(room["id"], thread_ts)
        slot = await self.api(
            "files.getUploadURLExternal", filename=filename, length=len(data)
        )
        stored = await self.mock.http.post(slot["upload_url"], content=data)
        stored.raise_for_status()
        await self.joined(
            "files.completeUploadExternal",
            room,
            files=json.dumps(
                [{"id": slot["file_id"], "title": title or filename}]
            ),
            channel_id=room["id"],
            thread_ts=root,
            initial_comment=initial_comment,
        )
        if root:
            posted = await self.thread(room["id"], root)
        else:
            recent = await self.api(
                "conversations.history", channel=room["id"], limit=FOUND
            )
            posted = recent["messages"]
        message, file = next(
            (m, f)
            for m in posted
            for f in m.get("files", [])
            if f["id"] == slot["file_id"]
        )
        row = wire.file_row(file, message["user"], self.clock.timezone)
        body = self.receipt(message, room, users)
        if root:
            body["thread_ts"] = root
        return {**body, "files": [{**row, "channels": [room["id"]]}]}

    @tool()
    async def slack_read_file(
        self, file_id: str, max_bytes: int = 10_000_000
    ) -> dict:
        """Read a file's content by its ID, cut after max_bytes, as
        truncated says: content holds a text file's text, content_base64
        any other's bytes."""
        if max_bytes < 1:
            raise SlackError(
                "invalid_max_bytes", "max_bytes must be a positive integer"
            )
        file = (await self.files()).get(file_id)
        if file is None:
            raise SlackError("file_not_found")
        answer = await self.mock.http.get(
            f"/files/download/{file_id}", headers=self.auth()
        )
        answer.raise_for_status()
        data = answer.content[:max_bytes]
        cut = len(data) < len(answer.content)
        try:
            answer.content.decode()
            # A cut may split the last character.
            held = {"content": data.decode(errors="ignore")}
        except UnicodeDecodeError as exc:
            logger.debug("%s is no text (%r)", file_id, exc)
            held = {"content_base64": base64.b64encode(data).decode()}
        row = wire.file_row(file, file["user"], self.clock.timezone)
        return {"ok": True, "file": row, "truncated": cut, **held}

    @tool()
    async def slack_list_files(
        self,
        channel: str | None = None,
        user: str | None = None,
        limit: int = 100,
        cursor: str | None = None,
    ) -> dict:
        """List the files you can see, of one channel or one uploader when
        named."""
        room = self.room(channel, await self.rooms()) if channel else {}
        person = self.person(user, await self.users()) if user else None
        found = await self.files(channel=room.get("id"), user=person)
        rows = [
            wire.file_row(f, f["user"], self.clock.timezone)
            for f in found.values()
        ]
        return wire.paged(
            "files", rows, cursor, wire.page_size(limit, 100, 1000)
        )

    @tool()
    async def slack_read_user_profile(
        self,
        user_id: str | None = None,
        include_locale: bool | None = None,
        response_format: str | None = None,
    ) -> dict:
        """Read a person's profile: user_id is an ID, an @name, an email or
        me, the default. response_format takes detailed and concise."""
        wire.among(response_format, "response_format", ("detailed", "concise"))
        users = await self.users()
        user = users[self.person(user_id or "me", users)]
        shape = wire.profile if response_format == "concise" else wire.user_row
        return {"ok": True, "user": shape(user)}

    @tool()
    async def slack_list_channel_members(
        self,
        channel_id: str,
        cursor: str | None = None,
        limit: int = 30,
        include_bots: bool = False,
        include_deleted: bool = False,
        response_format: str | None = None,
    ) -> dict:
        """List the members of a channel or DM, at most 30 a page.
        response_format takes detailed, concise and ids_only; the first two
        leave out bots and deleted users unless asked for."""
        wire.among(
            response_format,
            "response_format",
            ("detailed", "concise", "ids_only"),
        )
        room = self.room(channel_id, await self.rooms())
        rows: list = await self.members(room["id"])
        if response_format != "ids_only":
            users = await self.users()
            held = [
                users[i]
                for i in rows
                if i in users
                and (include_bots or not users[i]["is_bot"])
                and (include_deleted or not users[i]["deleted"])
            ]
            rows = [wire.user_row(u) for u in held]
            if response_format == "concise":
                short = ("id", "name", "display_name")
                rows = [{k: r[k] for k in short} for r in rows]
        page = wire.paged(
            "members", rows, cursor, wire.page_size(limit, 30, 30)
        )
        del page["total_count"]
        return page

    @tool()
    async def slack_search_channels(
        self,
        keywords: list[str] | None = None,
        natural_language_query: str | None = None,
        query: str | None = None,
        limit: int = 20,
        include_private: bool | None = None,
        channel_types: str | None = None,
        cursor: str | None = None,
        include_archived: bool = False,
        response_format: str | None = None,
    ) -> dict:
        """Find channels by name, topic or purpose, at most 20 a page: every
        word must match, and a blank query lists them all.
        natural_language_query is not used. channel_types is a
        comma-separated list of public_channel (the default) and
        private_channel. response_format takes detailed and concise."""
        wire.among(response_format, "response_format", ("detailed", "concise"))
        types = ["public_channel"]
        if include_private:
            types.append("private_channel")
        if channel_types is not None:
            types = [t.strip() for t in channel_types.split(",")]
            for kind in types:
                wire.among(kind, "channel_types", wire.ROOM_TYPES[:2])
        rooms = [
            r
            for r in (await self.rooms()).values()
            if wire.kind_of(r) in types
            and (include_archived or not r["is_archived"])
        ]
        users = await self.users()
        rows = []
        for room in sorted(
            wire.matching(
                wire.joined(query, keywords, None), rooms, wire.room_texts
            ),
            key=lambda r: r["name"],
        ):
            row = self.room_row(room)
            if response_format == "concise":
                short = ("id", "name", "is_private", "is_archived", "creator")
                rows.append({k: row[k] for k in short})
                continue
            link = f"https://{wire.WORKSPACE_HOST}/archives/{room['id']}"
            created = wire.moment(room["created"], self.clock.timezone)
            row |= {
                "permalink": link,
                "channel_type": wire.kind_of(room),
                "creator_profile": wire.profile(users.get(row["creator"])),
                "created_time": created,
            }
            rows.append(row)
        return wire.paged(
            "channels", rows, cursor, wire.page_size(limit, 20, 20)
        )

    @tool()
    async def slack_search_users(
        self,
        keywords: list[str] | None = None,
        natural_language_query: str | None = None,
        query: str | None = None,
        limit: int = 20,
        cursor: str | None = None,
        response_format: str | None = None,
    ) -> dict:
        """Find people by name, display name or email, at most 20 a page:
        every word must match, -word excludes, and a blank query lists
        everyone. natural_language_query is not used. response_format takes
        detailed and concise."""
        wire.among(response_format, "response_format", ("detailed", "concise"))
        shape = wire.profile if response_format == "concise" else wire.user_row
        found = wire.matching(
            wire.joined(query, keywords, None),
            (await self.users()).values(),
            wire.user_texts,
        )
        rows = [shape(u) for u in sorted(found, key=lambda u: u["name"])]
        return wire.paged("users", rows, cursor, wire.page_size(limit, 20, 20))

    @tool()
    async def slack_get_conversation(self, channel: str) -> dict:
        """Read one channel or group DM by its ID or name, or a DM by its
        ID."""
        room = self.room(channel, await self.rooms())
        return {"ok": True, "channel": self.room_row(room)}

    @tool()
    async def slack_create_conversation(
        self,
        name: str,
        is_private: bool = False,
        is_im: bool = False,
        user_ids: list[str] | None = None,
    ) -> dict:
        """Create a channel, or open a DM (is_im) or, with three or more
        user_ids, a group DM. The same people have one group DM, under its
        first name. A private channel takes no user_ids."""
        users = await self.users()
        me = self.me()
        people = {self.person(u, users): None for u in user_ids or []}
        others = [u for u in people if u != me]
        if is_im and len(others) > 1:
            raise SlackError(
                "invalid_arguments",
                "user_ids: a DM (is_im) holds at most two people, the "
                "creator included",
            )
        # You count, as at the benchmark's.
        group = not is_im and len(people) > 2
        if not is_im and not NAME.fullmatch(name):
            raise SlackError("invalid_name")
        if is_private and others and not (is_im or group):
            raise SlackError(
                "not_supported",
                "user_ids: no one can be added to a private channel here",
            )
        async with self.naming:
            taken = {r.get("name") for r in self.published.values()}
            if not is_im and name in taken:
                raise SlackError("name_taken")
            if is_im:
                named = await self.opened(others or [me])
            elif group:
                named = await self.opened(
                    others, name=name, num_members=len(others) + 1
                )
            else:
                made = await self.api(
                    "conversations.create",
                    name=name,
                    is_private=str(is_private).lower(),
                )
                named = made["channel"]["id"]
                self.published[named] = {"name": name, "creator": me}
        if not (is_im or group):
            for other in others:
                await self.api("conversations.join", other, channel=named)
        room = (await self.rooms())[named]
        return {"ok": True, "channel": self.room_row(room)}

    @tool()
    async def slack_get_message_metadata(self, channel: str, ts: str) -> dict:
        """Get one message by its channel and ts, with its thread's ts and
        its permalink."""
        room = self.room(channel, await self.rooms())
        message = await self.one(room["id"], ts)
        root = message.get("thread_ts")
        return {
            "ok": True,
            "ts": ts,
            "channel_id": room["id"],
            "text": message["text"],
            "user": message["user"],
            "thread_ts": None if root == ts else root,
            "permalink": wire.permalink(room["id"], ts, root),
        }

    @tool()
    async def slack_get_reactions(
        self, channel_id: str, message_ts: str
    ) -> dict:
        """Get the reactions to a message: each emoji's name, its count and
        who used it."""
        room = self.room(channel_id, await self.rooms())
        answer = await self.api(
            "reactions.get", channel=room["id"], timestamp=message_ts
        )
        users = await self.users()
        rows = [
            {
                **r,
                "user_profiles": [
                    wire.profile(users.get(u)) for u in r["users"]
                ],
            }
            for r in answer["message"].get("reactions", [])
        ]
        return {"ok": True, "reactions": rows}

    @tool()
    async def slack_add_reaction(
        self,
        channel_id: str,
        message_ts: str,
        emoji: str,
        user: str | None = None,
    ) -> dict:
        """React to a message with an emoji, named without colons. A
        reaction you already made changes nothing."""
        room = self.room(channel_id, await self.rooms())
        await self.as_self(user, await self.users())
        try:
            await self.api(
                "reactions.add",
                channel=room["id"],
                timestamp=message_ts,
                name=emoji,
            )
        except SlackError as exc:
            if exc.code != "already_reacted":
                raise
        return {"ok": True}

    @tool()
    async def slack_remove_reaction(
        self, channel: str, ts: str, name: str, user: str | None = None
    ) -> dict:
        """Take back a reaction you made, by the emoji's name without
        colons."""
        room = self.room(channel, await self.rooms())
        await self.as_self(user, await self.users())
        await self.api(
            "reactions.remove", channel=room["id"], timestamp=ts, name=name
        )
        return {"ok": True}

    @tool()
    async def slack_search_emojis(
        self, query: str, limit: int = 200, cursor: str | None = None
    ) -> dict:
        """Find the workspace's custom emojis by name; commas separate the
        words any of which may match."""
        emoji = (await self.api("emoji.list"))["emoji"]
        terms = [t.strip().lower() for t in query.split(",") if t.strip()]
        rows = [
            {"name": name, "url": url}
            for name, url in sorted(emoji.items())
            if not terms or any(t in name for t in terms)
        ]
        return wire.paged(
            "emojis", rows, cursor, wire.page_size(limit, 200, 200)
        )

    @tool(defers=Defers(DELIVER, "slack_send_message", "delivery"))
    async def slack_schedule_message(
        self,
        channel_id: str,
        message: str,
        post_at: int,
        user: str | None = None,
        thread_ts: str | None = None,
        reply_broadcast: bool = False,
    ) -> dict:
        """Schedule a message to a channel or a person for later: post_at
        is a Unix timestamp, at most 120 days ahead. thread_ts makes it a
        reply, which cannot also show in the channel."""
        room, users = await self.target(channel_id)
        await self.as_self(user, users)
        if not message.strip():
            raise SlackError("no_text")
        root = await self.root(room["id"], thread_ts)
        if root and reply_broadcast:
            raise SlackError(
                "not_supported",
                "reply_broadcast: a scheduled reply shows in its thread only",
            )
        held = await self.joined(
            "chat.scheduleMessage",
            room,
            channel=room["id"],
            text=message,
            post_at=post_at,
            thread_ts=root,
        )
        row = {
            "ok": True,
            "scheduled_message_id": held["scheduled_message_id"],
            "post_at": post_at,
            "channel": room["id"],
            "user": self.me(),
            "thread_ts": root,
            "reply_broadcast": False,
        }
        self.scheduled[row["scheduled_message_id"]] = {**row, "text": message}
        return row

    def delivery(self, arguments: dict, result: dict) -> DeferredCall:
        """The call that tells the gateway of a scheduled message when it
        is posted, as the message its triggers know.

        Args:
            arguments (dict): what the message was scheduled with.
            result (dict): what that answered.
        """
        named = result["scheduled_message_id"]
        sent = {
            "channel_id": result["channel"],
            "message": arguments["message"],
        }
        if result["thread_ts"]:
            sent["thread_ts"] = result["thread_ts"]
        return DeferredCall(
            named, result["post_at"], {"scheduled_message_id": named}, sent
        )

    @tool(name=DELIVER, hidden_by_default=True)
    async def slack_deliver_scheduled_message(
        self, scheduled_message_id: str
    ) -> dict:
        """Answer a scheduled message, once posted, as slack_send_message
        does."""
        held = self.scheduled.get(scheduled_message_id)
        if held is None:
            raise SlackError("invalid_scheduled_message_id")
        await self.retime()
        sender = held["user"]
        method, at = "conversations.history", {}
        if held["thread_ts"]:
            method, at = "conversations.replies", {"ts": held["thread_ts"]}
        page = await self.api(
            method,
            sender,
            channel=held["channel"],
            limit=PAGE,
            oldest=held["post_at"],
            latest=f"{held['post_at']}.999999",
            inclusive="true",
            **at,
        )
        # Those scheduled alike are posted in the order they were scheduled.
        said = ("channel", "user", "post_at", "thread_ts", "text")
        alike = [
            named
            for named, other in self.scheduled.items()
            if all(other[k] == held[k] for k in said)
        ]
        turn = alike.index(scheduled_message_id)
        posted = sorted(
            (
                m
                for m in page["messages"]
                if m["user"] == sender
                and m["text"] == held["text"]
                and m["ts"].startswith(str(held["post_at"]))
            ),
            key=lambda m: float(m["ts"]),
        )
        if turn >= len(posted):
            raise SlackError("invalid_scheduled_message_id", "not posted yet")
        sent = posted[turn]
        users = {
            u["id"]: u
            for u in (await self.api("users.list", sender))["members"]
        }
        info = await self.api(
            "conversations.info", sender, channel=held["channel"]
        )
        body = self.receipt(sent, info["channel"], users)
        body["message"] = {"text": sent["text"], "user": sender}
        return body

    @tool()
    async def slack_list_scheduled_messages(
        self,
        channel: str | None = None,
        user: str | None = None,
        limit: int = 100,
        cursor: str | None = None,
    ) -> dict:
        """List the messages you have scheduled and not yet sent, soonest
        first."""
        room = self.room(channel, await self.rooms()) if channel else {}
        me = self.me()
        mine = not user or self.person(user, await self.users()) == me
        held = await self.every(
            "chat.scheduledMessages.list",
            "scheduled_messages",
            channel=room.get("id"),
        )
        rows = [
            {
                "id": m["id"],
                "user": me,
                "channel": m["channel_id"],
                "text": m["text"],
                "thread_ts": self.scheduled.get(m["id"], {}).get("thread_ts"),
                "post_at": m["post_at"],
                "created": m["date_created"],
            }
            for m in sorted(held, key=lambda m: m["post_at"])
            if mine
        ]
        return wire.paged(
            "scheduled_messages", rows, cursor, wire.page_size(limit, 100, 100)
        )

    @tool()
    async def slack_list_drafts(
        self,
        user: str | None = None,
        channel: str | None = None,
        limit: int = 100,
        cursor: str | None = None,
    ) -> dict:
        """List your saved drafts. This workspace keeps none."""
        return wire.paged("drafts", [], cursor, 100)

    def job(self, answer: dict) -> dict:
        """Keep an answer for whoever asks for it by its job.

        Args:
            answer (dict): the answer.
        """
        named = uuid.uuid4().hex
        self.jobs[named] = (self.me(), answer)
        return {"job_id": named, "status": "pending"}

    def answer_of(self, job_id: str) -> dict:
        """The answer a job of the caller's holds.

        Args:
            job_id (str): the job.
        """
        owner, answer = self.jobs.get(job_id, ("", {}))
        if owner != self.me():
            missing = f"No job '{job_id}'"
            raise SlackError(
                "job_not_found",
                body={"error": "job_not_found", "message": missing},
            )
        return answer

    @tool()
    async def slack_submit_conversations_history(
        self,
        channel_id: str,
        cursor: str | None = None,
        include_activity_messages: bool = False,
        limit: int | str | None = None,
        oldest: str | None = None,
        latest: str | None = None,
    ) -> dict:
        """Start a read of a conversation's history and return its job_id;
        slack_get_job_result has the answer of
        slack_conversations_history."""
        return self.job(
            await self.slack_conversations_history(
                channel_id,
                cursor,
                include_activity_messages,
                limit,
                oldest,
                latest,
            )
        )

    @tool()
    async def slack_submit_search(
        self,
        query: str,
        cursor: str | None = None,
        limit: int = 20,
        after: str | None = None,
        before: str | None = None,
        channel_types: str | None = None,
        content_types: str | None = None,
        include_bots: bool | None = None,
        only_my_channels: bool = False,
        response_format: str | None = None,
        sort: str | None = None,
        sort_dir: str | None = None,
    ) -> dict:
        """Start a search and return its job_id; slack_get_job_result has
        the answer of slack_search_public_and_private."""
        return self.job(
            await self.search(
                query,
                cursor,
                limit,
                after,
                before,
                channel_types,
                content_types,
                include_bots,
                only_my_channels,
                response_format,
                sort,
                sort_dir,
            )
        )

    @tool()
    async def slack_get_job_status(self, job_id: str) -> dict:
        """Ask whether a job is ready."""
        self.answer_of(job_id)
        return {"job_id": job_id, "status": "ready"}

    @tool()
    async def slack_get_job_result(self, job_id: str) -> dict:
        """Fetch a job's answer."""
        return self.answer_of(job_id)

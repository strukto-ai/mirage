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
from collections.abc import Callable
from datetime import datetime
from urllib.parse import parse_qs

import httpx
import pytest
from mocks import slack_wire as wire
from mocks.mock import Mock
from mocks.slack_tools import SlackTools
from mocks.slack_wire import SlackError

NOW = datetime.fromisoformat("2026-07-06T09:00:00-05:00")
PAT, SAM = "U_PAT", "U_SAM"
ROOMS = [
    {
        "id": "C_OPS",
        "name": "ops-desk",
        "is_private": False,
        "is_archived": False,
        "num_members": 1,
        "created": 1,
        "topic": {"value": "Turns"},
        "purpose": {"value": ""},
    },
    {"id": "D_1", "is_im": True, "user": SAM, "created": 1},
]


def person(named: str, name: str) -> dict:
    """A row of ``users.list``.

    Args:
        named (str): the ID.
        name (str): the full name.
    """
    handle = name.lower().replace(" ", ".")
    first = name.split()[0]
    return {
        "id": named,
        "name": handle,
        "real_name": name,
        "profile": {"display_name": first, "email": f"{handle}@x.com"},
        "is_bot": False,
        "is_admin": False,
        "deleted": False,
        "tz": "America/Chicago",
    }


class Api:
    """Slack's API with two people, a channel the caller is not in and a
    DM; it keeps the calls it was made.

    Args:
        pages (list[dict]): what ``conversations.history`` answers, a
            page a call.
    """

    def __init__(self, pages: list[dict] | None = None) -> None:
        self.pages = pages or []
        self.calls: list[tuple[str, dict]] = []
        self.in_channel = False
        self.replied: dict[str, str] = {}
        self.answers: dict[str, Callable[[dict], dict]] = {}
        self.signed: set[str] = set()
        self.stored = b"abcdef"
        self.rows: list[tuple[str, str, dict]] = []
        self.posted: dict[str | None, list[dict]] = {}

    def __call__(self, request: httpx.Request) -> httpx.Response:
        if request.url.path.startswith("/_world/rows"):
            sent = json.loads(request.content or b"{}")
            path = request.url.raw_path.decode()
            self.rows.append((request.method, path, sent))
            kept = self.posted.get(request.url.params.get("scheduledId"), [])
            return httpx.Response(200, json={"rows": kept})
        self.signed.add(request.headers["authorization"])
        method = request.url.path.removeprefix("/api/")
        if method.startswith("/files/download/"):
            return httpx.Response(200, content=self.stored)
        sent = parse_qs(request.content.decode())
        args = {k: v[0] for k, v in sent.items()}
        self.calls.append((method, args))
        return httpx.Response(200, json=self.answer(method, args))

    def answer(self, method: str, args: dict) -> dict:
        """One call's answer.

        Args:
            method (str): the API method.
            args (dict): its arguments.
        """
        end = {"ok": True, "response_metadata": {"next_cursor": ""}}
        people = [person(PAT, "Pat Lee"), person(SAM, "Sam Ray")]
        if method in self.answers:
            return {**end, **self.answers[method](args)}
        if method == "users.list":
            return {**end, "members": people}
        if method == "conversations.list":
            return {**end, "channels": ROOMS}
        if method == "conversations.join":
            self.in_channel = True
            return end
        if method == "chat.postMessage":
            if args["channel"] == "C_OPS" and not self.in_channel:
                return {"ok": False, "error": "not_in_channel"}
            return {**end, "ts": "1783346400.000001"}
        if method == "conversations.replies":
            return {
                **end,
                "messages": [message(args["ts"], "hi", **self.replied)],
            }
        return self.pages.pop(0)


def message(ts: str, text: str, **more: str) -> dict:
    """A message as Slack's API answers it.

    Args:
        ts (str): its timestamp.
        text (str): its text.
        **more (str): its other fields.
    """
    return {"ts": ts, "text": text, "user": PAT, **more}


def slack(api: Api) -> SlackTools:
    """The env over ``api``, used by Pat.

    Args:
        api (Api): Slack's API.
    """
    mock = Mock("http://slack")
    mock.http = httpx.AsyncClient(
        base_url="http://slack", transport=httpx.MockTransport(api)
    )
    env = SlackTools(mock)
    env.acting_user = "pat.lee@x.com"
    env.people = {"pat.lee@x.com": PAT, "sam.ray@x.com": SAM}
    env.user = lambda: env.acting_user
    return env


def test_a_search_query_splits_into_words_and_modifiers():
    asked = wire.asked(
        'rent "past due" -draft from:<@U_SAM|sam> in:#ops -from:pat '
        "during:May 2026 has::eyes: is:thread"
    )
    assert asked.words == ["rent", '"past due"', "-draft"]
    assert asked.named == {
        "from": ["U_SAM"],
        "in": ["#ops"],
        "-from": ["pat"],
        "during": ["May 2026"],
        "has": [":eyes:"],
        "is": ["thread"],
    }


def test_a_modifier_the_benchmark_does_not_take_is_refused():
    with pytest.raises(SlackError, match="query_operators_unsupported"):
        wire.asked("creator:pat")


@pytest.mark.parametrize(
    ("query", "first", "last"),
    [
        ("on:2026-07-01", "2026-07-01", "2026-07-02"),
        ("after:2026-07-01 before:2026-07-04", "2026-07-02", "2026-07-04"),
        ("during:june", "2026-06-01", "2026-07-01"),
        ("during:august", "2025-08-01", "2025-09-01"),
        ("on:yesterday", "2026-07-05", "2026-07-06"),
    ],
)
def test_a_search_names_days_of_the_envs_zone(query, first, last):
    span = SlackTools.days(wire.asked(query), NOW)
    assert span == tuple(
        datetime.fromisoformat(f"{at}T00:00:00-05:00").timestamp()
        for at in (first, last)
    )


@pytest.mark.parametrize(
    ("query", "error"),
    [
        ("during:9999", "invalid_date_period"),
        ("during:9999-12", "invalid_date_period"),
        ("during:9999-12-31", "invalid_date"),
        ("on:9999-12-31", "invalid_date"),
        ("after:9999-12-31", "invalid_date"),
    ],
)
def test_a_span_that_ends_past_the_calendar_is_refused(query, error):
    with pytest.raises(SlackError, match=error):
        SlackTools.days(wire.asked(query), NOW)


@pytest.mark.parametrize("query", ["-to:<@U_PAT>", "-with:<@U_PAT|pat>"])
def test_a_mention_is_excluded_only_where_a_name_is(query):
    with pytest.raises(SlackError, match="query_operators_unsupported"):
        wire.asked(query)


def test_a_page_leads_to_the_next_and_the_last_to_none():
    first = wire.paged("rows", [1, 2, 3], None, 2)
    assert (first["rows"], first["has_more"]) == ([1, 2], True)
    after = first["response_metadata"]["next_cursor"]
    last = wire.paged("rows", [1, 2, 3], after, 2)
    assert (last["rows"], last["has_more"]) == ([3], False)
    assert last["response_metadata"] == {"next_cursor": ""}


@pytest.mark.parametrize("cursor", ["page:-5", "page:x", "row:1", "\xff"])
def test_a_cursor_no_page_gave_is_refused(cursor):
    given = base64.b64encode(cursor.encode("latin-1")).decode()
    with pytest.raises(SlackError, match="invalid_cursor"):
        wire.offset_of(given)


def test_a_channel_is_found_by_its_name_with_a_space_for_a_hyphen():
    assert wire.matching('"ops desk"', ROOMS[:1], wire.room_texts)
    assert wire.matching("turns -ops", ROOMS[:1], wire.room_texts) == []


def test_a_workspace_with_drafts_or_files_is_refused_not_cut():
    with pytest.raises(ValueError, match="drafts"):
        SlackTools.fixture({"drafts": [{"id": "Dr1"}]})


async def test_a_page_of_history_is_filled_past_who_joined():
    joined = message("1783346300.000000", "", subtype="channel_join")
    api = Api(
        [
            {
                "ok": True,
                "messages": [message("1783346400.000000", "a"), joined],
                "response_metadata": {"next_cursor": "older"},
            },
            {
                "ok": True,
                "messages": [message("1783346200.000000", "b")],
                "response_metadata": {"next_cursor": "oldest"},
            },
        ]
    )
    page = await slack(api).slack_conversations_history(
        "ops-desk", limit=2, oldest="1783346000"
    )
    assert [m["text"] for m in page["messages"]] == ["a", "b"]
    assert page["response_metadata"] == {"next_cursor": "oldest"}
    asked = [args for method, args in api.calls if "history" in method]
    # Slack reads forward from an oldest with no latest beside it.
    assert all(args["latest"] == "9999999999.999999" for args in asked)
    assert [args["limit"] for args in asked] == ["2", "1"]


async def test_a_window_of_no_days_holds_no_message():
    end = {"ok": True, "response_metadata": {"next_cursor": ""}}
    held = {**end, "messages": [message("1783346400.000000", "a")]}
    api = Api([{**end, "messages": []}, held])
    page = await slack(api).slack_conversations_history("ops-desk", limit="0d")
    assert (page["messages"], page["warning"]) == ([], "window_empty")
    [asked, _] = [args for method, args in api.calls if "history" in method]
    assert float(asked["oldest"]) > 0


async def test_a_thread_under_who_joined_is_read_with_its_first_message():
    api = Api()
    api.replied = {"subtype": "channel_join"}
    page = await slack(api).slack_read_thread("ops-desk", "1783346400.000000")
    assert [m["subtype"] for m in page["messages"]] == ["channel_join"]


async def test_a_dm_is_read_by_the_person_it_is_with_or_is_not_found():
    page = {
        "ok": True,
        "messages": [message("1783346400.000000", "a")],
        "response_metadata": {"next_cursor": ""},
    }
    env = slack(Api([page]))
    read = await env.slack_conversations_history(SAM)
    assert read["messages"][0]["channel"] == "D_1"
    missed = await env.slack_conversations_history(PAT)
    # The judges take these words for a DM no one has written in.
    assert missed.isError
    assert json.loads(missed.content[0].text) == {
        "ok": False,
        "error": "channel_not_found",
    }


async def test_a_dm_sent_names_the_person_the_triggers_look_for():
    sent = await slack(Api()).slack_send_message(SAM, "hi")
    assert sent["channel"] == "D_1"
    assert sent["channel_info"] == {
        "channel_id": "D_1",
        "name": "sam.ray",
        "is_dm": True,
        "user": SAM,
    }
    assert sent["message"] == {"text": "hi", "user": PAT}


async def test_a_message_to_a_public_channel_joins_it_first():
    api = Api()
    sent = await slack(api).slack_send_message("#ops-desk", "hi")
    assert sent["ok"]
    assert "channel_info" not in sent
    methods = [method for method, _ in api.calls]
    posted = [i for i, m in enumerate(methods) if m == "chat.postMessage"]
    assert methods.index("conversations.join") in range(*posted)


async def test_a_message_is_sent_as_its_caller():
    api = Api()
    await slack(api).slack_send_message(SAM, "hi")
    assert api.signed == {f"Bearer xoxp-default.{PAT}"}


async def test_no_one_posts_in_someone_elses_name():
    api = Api()
    refused = await slack(api).slack_send_message("C_OPS", "hi", user=SAM)
    assert "permission_denied" in refused.content[0].text
    assert "chat.postMessage" not in [method for method, _ in api.calls]


def test_a_scheduled_message_is_told_of_as_the_message_it_becomes():
    held = {
        "scheduled_message_id": "Q1",
        "post_at": 1783346400,
        "channel": "D_1",
        "thread_ts": None,
    }
    call = slack(Api()).delivery({"message": "later"}, held)
    assert call.arguments == {"scheduled_message_id": "Q1"}
    assert call.report_arguments == {"channel_id": "D_1", "message": "later"}
    assert call.at == 1783346400


async def test_a_jobs_answer_is_its_owners_alone():
    env = slack(Api())
    job = env.job({"ok": True})["job_id"]
    assert await env.slack_get_job_result(job) == {"ok": True}
    env.acting_user = "sam.ray@x.com"
    refused = await env.slack_get_job_result(job)
    assert json.loads(refused.content[0].text)["error"] == "job_not_found"


def searching() -> SlackTools:
    """A workspace where a search finds one message of Pat's and one of
    Sam's in the channel, and one of Sam's in a DM Sam has left."""
    api = Api()
    found = [
        {
            "channel": {"id": room},
            "user": user,
            "ts": f"178334640{n}.000000",
            "permalink": "p",
            "text": "a",
        }
        for n, (room, user) in enumerate(
            [("C_OPS", PAT), ("C_OPS", SAM), ("D_1", SAM)]
        )
    ]

    def matches(args: dict) -> dict:
        kept = found[1:2] if args["query"] == '"on hold"' else found
        return {"messages": {"matches": kept, "paging": {"pages": 1}}}

    api.answers = {
        "search.messages": matches,
        "conversations.members": lambda args: {"members": [PAT]},
    }
    env = slack(api)

    async def now() -> datetime:
        return NOW

    env.now = now
    return env


@pytest.mark.parametrize(
    ("query", "filters", "kept"),
    [
        ("a", {}, [0, 1, 2]),
        ("in:#ops-desk from:<@U_SAM>", {}, [1]),
        ('a -"on hold"', {}, [0, 2]),
        ("to:<@U_PAT>", {}, [2]),
        ("to:<@U_PAT>", {"with": SAM}, []),
        ("a", {"dm": "D_1"}, [2]),
        ("in:ops-desk", {"dm": "D_1"}, [2]),
        ("a", {"dm": "ops-desk"}, []),
        ("a", {"dm": "D_1", "in": "ops-desk"}, []),
    ],
)
async def test_a_search_keeps_only_what_it_asks_for(query, filters, kept):
    page = await searching().search(query, filters=filters)
    assert [int(m["ts"][9]) for m in page["messages"]] == kept


@pytest.mark.parametrize("root", [None, "1783346400.000000"])
async def test_a_search_for_a_messages_link_finds_it(root):
    ts = "1783346401.000000"
    api = Api()
    api.answers["conversations.replies"] = lambda args: {
        "messages": [message(args["ts"], "yes")]
    }
    page = await slack(api).search(wire.permalink("C_OPS", ts, root))
    assert [m["ts"] for m in page["messages"]] == [ts]


async def test_a_public_search_does_not_find_a_dm_by_its_link():
    ts = "1783346401.000000"
    api = Api()
    api.answers["conversations.replies"] = lambda args: {
        "messages": [message(args["ts"], "yes")]
    }
    env, link = slack(api), wire.permalink("D_1", ts, None)
    public = await env.slack_search_public(query=link)
    every = await env.slack_search_public_and_private(
        query=link, channel_types="public_channel"
    )
    assert (public["messages"], public["total_count"]) == ([], 0)
    assert [m["ts"] for m in every["messages"]] == [ts]


async def test_a_search_of_a_dm_there_is_not_is_refused():
    refused = await searching().slack_conversations_search_messages(
        filter_in_channel="ops-desk", filter_in_im_or_mpim="D_NOPE"
    )
    assert "channel_not_found" in refused.content[0].text


async def test_a_blank_cursor_is_the_first_page():
    end = {"ok": True, "response_metadata": {"next_cursor": ""}}
    api = Api([{**end, "messages": [message("1783346400.000000", "a")]}])
    page = await slack(api).slack_conversations_history("ops-desk", cursor="")
    assert len(page["messages"]) == 1


async def test_the_oldest_of_many_files_is_found_and_read():
    files = [
        {
            "id": f"F{n}",
            "name": "a.txt",
            "title": "a",
            "filetype": "text",
            "mimetype": "text/plain",
            "size": 6,
            "timestamp": 1783346400,
            "user": PAT,
            "channels": ["C_OPS"],
        }
        for n in range(101)
    ]
    env = searching()
    api = env.mock.http._transport.handler
    api.answers |= {
        "files.list": lambda args: {
            "files": files[50 * (int(args.get("page", 1)) - 1) :][:50],
            "paging": {"pages": 3},
        },
        "search.files": lambda args: {
            "files": {"matches": files[-1:], "paging": {"pages": 1}}
        },
    }
    page = await env.search("a", content_types="files")
    assert [f["id"] for f in page["files"]] == ["F100"]
    page = await env.search('-"on hold"', content_types="files")
    assert page["files"] == []
    whole = await env.slack_read_file("F100")
    assert (whole["content"], whole["truncated"]) == ("abcdef", False)
    for stored, kept in (
        (b"abcdef", {"content": "abc"}),
        ("ab\u00e9".encode(), {"content": "ab"}),
        (b"\xff\xfe\x00\x01", {"content_base64": "//4A"}),
    ):
        api.stored = stored
        cut = await env.slack_read_file("F100", max_bytes=3)
        assert cut["truncated"] and kept.items() <= cut.items()
    refused = await env.slack_read_file("F100", max_bytes=0)
    assert "invalid_max_bytes" in refused.content[0].text


def grouped() -> SlackTools:
    """A workspace of four people, whose channel is ``ops-desk`` and whose
    group DM the mock keeps no name of."""
    api, rooms = Api(), [ROOMS[0]]
    people = [
        person(PAT, "Pat Lee"),
        *(person(f"U_{n}", f"Ann {n}") for n in "ABC"),
    ]

    def opened(args: dict) -> dict:
        group = "," in args["users"]
        named = "G_1" if group else "D_1"
        if named in [r["id"] for r in rooms]:
            return {"already_open": True, "channel": {"id": named}}
        row = {"id": named, "is_im": not group, "created": 0}
        rooms.append(row if group else {**row, "user": args["users"]})
        return {"channel": {"id": named}}

    def created(args: dict) -> dict:
        rooms.append({**ROOMS[0], "id": "C_NEW", "name": args["name"]})
        return {"channel": {"id": "C_NEW"}}

    api.answers = {
        "users.list": lambda args: {"members": people},
        "conversations.open": opened,
        "conversations.create": created,
        "conversations.list": lambda args: {"channels": rooms},
    }
    env = slack(api)
    env.published["C_OPS"] = {"name": "ops-desk", "creator": SAM}

    async def now() -> datetime:
        await asyncio.sleep(0)
        return NOW

    env.now = now
    env.stored = api.rows
    return env


@pytest.mark.parametrize(
    ("people", "held"), [(["U_A", "U_B", "U_C"], 4), ([PAT, "U_A", "U_B"], 3)]
)
async def test_a_new_group_dm_has_its_name_and_everyone_in_it(people, held):
    env = grouped()
    made = await env.slack_create_conversation("trio", user_ids=people)
    row = made["channel"]
    assert (row["name"], row["num_members"]) == ("trio", held)
    assert row["created"] == int(NOW.timestamp())
    assert (await env.slack_get_conversation("trio"))["channel"] == row
    room = (await env.rooms())["G_1"]
    assert wire.room_info(room)["name"] == "trio"
    again = await env.slack_create_conversation("other", user_ids=people)
    assert again["channel"] == row
    # Mirage names a group DM's folder after a member, and lists no DM at all
    # while one has none.
    others = [p for p in people if p != PAT]
    [gone, (*made_by, added)] = env.stored
    [stored] = added["channels"]
    assert gone == ("DELETE", "/_world/rows/channels?id=G_1", {})
    assert made_by == ["POST", "/_world/rows"]
    assert stored["dmUserId"] == others[-1]
    assert stored["membersJson"] == [PAT, *others]
    assert (stored["kind"], stored["isPrivate"]) == ("mpim", True)


@pytest.mark.parametrize(
    ("name", "error"),
    [("ops-desk", "name_taken"), ("Trio!", "invalid_name")],
)
async def test_a_group_dm_takes_only_a_free_name(name, error):
    env = grouped()
    refused = await env.slack_create_conversation(
        name, user_ids=["U_A", "U_B", "U_C"]
    )
    assert error in refused.content[0].text
    await env.slack_create_conversation("trio", user_ids=["U_A", "U_B", "U_C"])
    refused = await env.slack_create_conversation("trio")
    assert "name_taken" in refused.content[0].text


async def test_one_name_is_one_conversations():
    env = grouped()
    made = await asyncio.gather(
        env.slack_create_conversation("trio", user_ids=["U_A", "U_B", "U_C"]),
        env.slack_create_conversation("trio"),
        env.slack_create_conversation("trio", user_ids=[PAT, "U_A", "U_B"]),
    )
    assert sum(isinstance(m, dict) for m in made) == 1
    await env.slack_create_conversation("new-one")
    refused = await env.slack_create_conversation(
        "new-one", user_ids=[PAT, "U_A", "U_B"]
    )
    assert "name_taken" in refused.content[0].text


@pytest.mark.parametrize("name", ["ops-desk", "Bad Name!"])
async def test_a_dm_takes_any_name(name):
    made = await grouped().slack_create_conversation(
        name, is_im=True, user_ids=["U_A"]
    )
    assert made["channel"]["is_im"]


async def test_a_group_dm_the_mock_has_already_gets_its_name():
    env = grouped()
    people = ["U_A", "U_B", "U_C"]
    await env.api("conversations.open", users=",".join(people))
    made = await env.slack_create_conversation("trio", user_ids=people)
    assert made["channel"]["name"] == "trio"


async def test_a_dm_a_message_opens_has_its_time_and_who_opened_it():
    env = grouped()
    await env.target("U_A")
    [row] = [
        env.room_row(r) for r in (await env.rooms()).values() if "user" in r
    ]
    assert (row["creator"], row["created"]) == (PAT, int(NOW.timestamp()))


async def test_a_channel_no_one_could_join_is_still_found():
    api = Api()
    made = {**ROOMS[0], "id": "C_NEW", "name": "new-one"}
    api.answers = {
        "conversations.create": lambda args: {"channel": {"id": "C_NEW"}},
        "conversations.join": lambda args: {
            "ok": False,
            "error": "token_revoked",
        },
        "conversations.list": lambda args: {"channels": [made]},
    }
    env = slack(api)
    refused = await env.slack_create_conversation("new-one", user_ids=[SAM])
    assert "token_revoked" in refused.content[0].text
    [row] = (await env.slack_search_channels(query="new"))["channels"]
    assert row["creator"] == PAT


@pytest.mark.parametrize("form", ["detailed", "concise"])
async def test_a_channel_whose_maker_is_not_known_is_still_found(form):
    found = await slack(Api()).slack_search_channels(
        query="ops", response_format=form
    )
    assert [c["id"] for c in found["channels"]] == ["C_OPS"]


async def test_a_scheduled_reply_is_not_shown_in_the_channel():
    env = slack(Api())
    refused = await env.slack_schedule_message(
        "ops-desk",
        "hi",
        1783346500,
        thread_ts="1783346400.000000",
        reply_broadcast=True,
    )
    assert "not_supported" in refused.content[0].text


async def test_a_delivered_message_is_told_of_as_the_one_posted():
    end = {"ok": True, "response_metadata": {"next_cursor": ""}}
    api = Api([{**end, "messages": [message("1783346400.000001", "later")]}])
    api.answers = {"conversations.info": lambda args: {"channel": ROOMS[1]}}
    api.posted = {"Q1": [{"ts": "1783346400.000001"}]}
    env = slack(api)
    held = {"post_at": 1783346400, "channel": "D_1", "text": "later"}
    env.scheduled["Q1"] = {**held, "user": PAT, "thread_ts": None}
    sent = await env.slack_deliver_scheduled_message("Q1")
    assert sent["channel_info"]["user"] == SAM
    assert sent["message"] == {"text": "later", "user": PAT}


async def test_messages_scheduled_and_sent_alike_are_each_their_own():
    end = {"ok": True, "response_metadata": {"next_cursor": ""}}
    # The first was sent by hand in the second the others were due.
    ts = [f"1783346400.00000{n}" for n in range(3)]
    page = {**end, "messages": [message(t, "later") for t in reversed(ts)]}
    api = Api([page, page])
    api.answers = {"conversations.info": lambda args: {"channel": ROOMS[1]}}
    api.posted = {"Q1": [{"ts": ts[1]}], "Q2": [{"ts": ts[2]}]}
    env = slack(api)
    held = {"post_at": 1783346400, "channel": "D_1", "text": "later"}
    for named in ("Q1", "Q2"):
        env.scheduled[named] = {**held, "user": PAT, "thread_ts": None}
    sent = [await env.slack_deliver_scheduled_message(n) for n in ("Q1", "Q2")]
    assert [s["message_context"]["message_ts"] for s in sent] == ts[1:]


async def test_a_private_channel_and_a_group_dm_keep_their_members():
    room = {
        "id": "G1",
        "name": "p",
        "members": ["U9"],
        "created": 1,
        "creator": "U9",
        "is_private": True,
        "is_archived": False,
        "is_im": False,
        "is_mpim": False,
        "topic": "",
        "purpose": "",
    }
    [row] = SlackTools.fixture({"channels": [room]})["channels"]
    assert "U9" in json.dumps(row)
    env = slack(Api())

    async def load(rows: dict) -> None:
        assert [c["id"] for c in rows["channels"]] == ["G1"]

    env.mock.load = load
    group = {**room, "is_mpim": True, "members": ["U7", "U8", "U9"]}
    people = env.people
    await env.load({"channels": [group]})
    env.people = people
    raw = {"id": "G1", "is_im": False, "created": 0, "user": None}
    assert env.room_row(env.titled(raw))["num_members"] == 3


@pytest.mark.parametrize(
    ("given", "found"),
    [({"query": "null"}, 0), ({"keywords": '["sam"]'}, 1)],
)
async def test_text_that_looks_like_json_reaches_a_tool_as_text(given, found):
    served = slack(Api()).create_app()
    answer = await served.call_tool("slack_search_users", given)
    content = answer[0] if isinstance(answer, tuple) else answer
    assert json.loads(content[0].text)["total_count"] == found

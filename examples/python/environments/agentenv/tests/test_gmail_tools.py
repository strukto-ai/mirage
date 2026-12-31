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
import email
import json
from base64 import urlsafe_b64decode
from datetime import datetime
from email.message import Message
from types import SimpleNamespace
from typing import Any

import httpx
import pytest
from mocks import gmail_wire as wire
from mocks.errors import Refused
from mocks.gmail_tools import GmailTools
from mocks.gmail_wire import INBOX, UNREAD, File, GmailError
from mocks.gmail_writes import GmailWrites
from mocks.landing import Landing
from mocks.mock import Mock
from mocks.personal import OwnReads
from mocks.proxy import Proxy
from sqlalchemy import Column, MetaData, String, Table, create_engine
from sqlalchemy.orm import Session

PAT, SAM = "pat.lee@x.com", "sam.ray@x.com"


def mail(**more: str) -> dict:
    """A message Sam sent Pat, as Gmail's API answers it in full.

    Args:
        **more (str): its other headers, ``_`` for ``-``.
    """
    headers = {
        "From": f"Sam Ray <{SAM}>",
        "To": PAT,
        "Subject": "Turn 3C",
        "Date": "Wed, 01 Jul 2026 14:47:01 +0000",
        "Message-ID": "<1@x>",
    }
    headers |= {k.replace("_", "-"): v for k, v in more.items()}
    return {
        "id": "m1",
        "threadId": "t1",
        "labelIds": ["UNREAD", "INBOX"],
        "internalDate": "1782917221000",
        "sizeEstimate": 5,
        "payload": {
            "mimeType": "text/plain",
            "headers": [{"name": k, "value": v} for k, v in headers.items()],
            "body": {"size": 5, "data": wire.encoded(b"hello")},
        },
    }


def parsed(raw: str) -> Message:
    """A message as a mail reader takes it.

    Args:
        raw (str): the message, as Gmail's API takes one.
    """
    return email.message_from_bytes(urlsafe_b64decode(raw))


class Api:
    """Gmail's API with one message in Pat's mailbox; it keeps the calls
    it was made."""

    def __init__(self, **headers: str) -> None:
        self.headers = headers
        self.calls: list[tuple[str, str, dict]] = []
        self.owners: list[tuple[str, str]] = []
        self.down = False
        self.unread = False
        self.labels = {"UNREAD", "INBOX"}

    def __call__(self, request: httpx.Request) -> httpx.Response:
        path = request.url.path.removeprefix("/gmail/v1/users/me/")
        if path == "/token":
            return httpx.Response(200, json={"access_token": "t"})
        body = json.loads(request.content) if request.content else {}
        self.calls.append((request.method, path, body))
        owner = request.headers.get("authorization", "").rpartition(":")[2]
        self.owners.append((path, owner))
        made = request.method == "GET" and path.endswith("/m2")
        if self.down or (self.unread and made):
            return httpx.Response(503)
        if path == "messages/gone":
            error = {"code": 404, "message": "Requested entity was not found."}
            return httpx.Response(404, json={"error": error})
        if path == "labels":
            labels = [
                {"id": name, "name": name, "type": "system"}
                for name in ("INBOX", "TRASH", "UNREAD")
            ]
            return httpx.Response(200, json={"labels": labels})
        if (request.method, path) == ("GET", "messages"):
            return httpx.Response(200, json={"messages": [{"id": "m1"}]})
        if path == "threads/t1":
            row = {"id": "t1", "historyId": "1", "messages": [self.m1()]}
            return httpx.Response(200, json=row)
        if path == "messages/m2":
            paths = [p for _, p, b in self.calls if "raw" in b]
            sent = self.raw(paths[-1])
            named = {k: sent[k] for k in ("From", "To", "Cc") if sent[k]}
            row = {**mail(**named), "id": "m2", "threadId": "t2"}
            return httpx.Response(200, json=row)
        if path.startswith(("messages/m1/", "threads/t1/")):
            verb = path.rpartition("/")[2]
            self.labels -= {*body.get("removeLabelIds", ())}
            self.labels |= {*body.get("addLabelIds", ())}
            if verb == "trash":
                self.labels = self.labels - {"INBOX"} | {"TRASH"}
            elif verb == "untrash":
                self.labels -= {"TRASH"}
        if path.startswith("threads/t1/"):
            row = {"id": "t1", "messages": [{"id": "m1"}]}
            return httpx.Response(200, json=row)
        if path.startswith("messages/m"):
            return httpx.Response(200, json=self.m1())
        if path in ("drafts/m1", "drafts/m2"):
            row = {"id": path[7:], "message": self.m1()}
            return httpx.Response(200, json=row)
        if path == "drafts":
            made = {"id": "m2", "message": {"id": "m2", "threadId": "t2"}}
            return httpx.Response(200, json=made)
        return httpx.Response(200, json={"id": "m2", "threadId": "t2"})

    def m1(self) -> dict:
        """The message as it is now; one with no label has no
        ``labelIds``, as the mock answers it."""
        row = mail(**self.headers)
        del row["labelIds"]
        labels = sorted(self.labels, reverse=True)
        return {**row, **({"labelIds": labels} if labels else {})}

    def raw(self, path: str) -> Message:
        """The message a call carried.

        Args:
            path (str): the call's path.
        """
        return parsed(next(b["raw"] for _, p, b in self.calls if p == path))


class Shared:
    """The tables another server's mail lands in, with nothing the
    benchmark's own modules do.

    Args:
        rows (list[dict]): what has landed.
    """

    def __init__(self, rows: list[dict]) -> None:
        self.rows = rows
        self.seen: set[str] = set()

    async def arrived(self) -> list[dict]:
        """What landed and is not in the mock yet."""
        return [r for r in self.rows if r["id"] not in self.seen]

    async def rostered(self, address: str) -> bool:
        """Whether an address has an account: Ann alone, with no mail."""
        return address.lower() == "ann@x.com"


def gmail(api: Api) -> GmailTools:
    """The env over ``api``, used by Pat.

    Args:
        api (Api): Gmail's API.
    """
    mock = Mock("http://gmail")
    mock.http = httpx.AsyncClient(
        base_url="http://gmail", transport=httpx.MockTransport(api)
    )
    env = GmailTools(mock)
    env.boxes = {PAT: PAT, SAM: SAM}
    env.held = {PAT, SAM}
    env.names = {PAT: "Pat Lee"}
    env.user = lambda: PAT
    return env


@pytest.mark.parametrize(
    ("headers", "listed"),
    [
        ({"Cc": "", "Bcc": ""}, [PAT]),
        ({"To": f'"Lee, Pat" <{PAT}>, {SAM}', "Cc": PAT.upper()}, [PAT, SAM]),
        ({"To": "", "Bcc": SAM}, [SAM]),
    ],
)
def test_the_triggers_find_everyone_a_mail_went_to(headers, listed):
    assert wire.recipients(mail(**headers)) == listed


@pytest.mark.parametrize(
    ("headers", "everyone", "to"),
    [
        ({}, False, ([SAM], [], [])),
        ({"Reply_To": "ops@x.com"}, False, (["ops@x.com"], [], [])),
        (
            {"To": f"{PAT}, a@y.com", "Cc": f"b@y.com, {SAM}"},
            True,
            ([SAM, "a@y.com"], ["b@y.com"], []),
        ),
        ({"From": PAT, "To": "a@y.com"}, False, (["a@y.com"], [], [])),
        ({"From": PAT, "To": "", "Bcc": SAM}, False, ([], [], [SAM])),
    ],
)
def test_a_reply_goes_to_whoever_the_message_was_with(headers, everyone, to):
    assert wire.reply_to(mail(**headers), PAT, everyone) == to


def test_a_reply_to_ones_own_note_has_no_one_to_go_to():
    with pytest.raises(GmailError, match="cannot determine"):
        wire.reply_to(mail(From=PAT), PAT, True)


def test_a_mail_is_read_back_as_it_was_written():
    file = File('a "b".pdf', "application/pdf", b"\x00\xff")
    made = parsed(
        wire.composed(
            [("To", PAT), ("Cc", ""), ("Subject", "hi\r\nBcc: eve@y.com")],
            "One.\nTwo é.",
            [file],
        )
    )
    assert made["Subject"] == "hi Bcc: eve@y.com"
    assert (made["Bcc"], made["Cc"]) == (None, None)
    text, held = made.get_payload()
    assert text.get_payload(decode=True).decode() == "One.\nTwo é."
    assert held.get_payload(decode=True) == file.data


@pytest.mark.parametrize(
    ("given", "said"),
    [
        ([{"data_b64": "aGk="}], "needs a filename"),
        ([{"filename": "a", "data_b64": "!!"}], "not base64url"),
        ([{"filename": "a", "data_b64": "é"}], "not base64url"),
        ([{"filename": "a"}], "is empty"),
        ([{"filename": "a", "data_b64": "aGk"}] * 2, "listed twice"),
    ],
)
def test_an_attachment_that_cannot_be_sent_is_refused(given, said):
    with pytest.raises(GmailError, match=said):
        wire.attached(given)


def test_an_html_body_is_kept_as_the_text_one_reads():
    html = "<style>p{}</style><p>one</p><p>two &amp; <b>three</b></p>"
    assert wire.html_text(html) == "one\n\ntwo & three"


def test_a_mailbox_with_a_file_that_is_not_there_is_refused_not_cut():
    held = {"attachment_id": "a", "filename": "a", "content_type": "x/y"}
    row = {
        **{k: "" for k in ("id", "threadId", "user_email", "headers")},
        "internalDate": "1",
        "labelIds": [],
        "body": {"text": "x", "html": ""},
        "attachments": [{**held, "rel_path": "gone"}],
    }
    with pytest.raises(KeyError, match="gone"):
        wire.mail_rows({"threads": [{"messages": [row]}]})


async def test_a_mail_to_no_one_at_the_company_gets_a_mailbox_not_a_bounce():
    api = Api()
    sent = await gmail(api).gmail_send_message(
        ["Gus <gus@x.com>", "zed@y.com"], "hi", "there"
    )
    assert sent["senderEmail"] == PAT
    paths = [(m, p) for m, p, _ in api.calls]
    made = paths.index(("POST", "/_world/rows"))
    assert api.calls[made][2] == {"gmailUsers": [{"email": "gus@x.com"}]}
    assert made < paths.index(("POST", "messages/send"))
    assert paths.count(("POST", "/_world/rows")) == 1
    assert api.raw("messages/send")["From"] == f'"Pat Lee" <{PAT}>'


async def test_another_servers_mail_is_in_the_mailbox_before_it_is_read():
    api = Api()
    env = gmail(api)
    env.landing = Shared(
        [
            {
                "id": "n1",
                "user_email": SAM,
                "headers_json": json.dumps(
                    [{"name": "From", "value": "drive@google.com"}]
                ),
                "body_text": "shared",
                "label_ids_json": '["INBOX", "CATEGORY_UPDATES"]',
            }
        ]
    )
    await env.gmail_read_message("m1")
    await env.gmail_read_message("m1")
    paths = [p for _, p, _ in api.calls]
    assert paths == ["messages", "messages/m1", "messages/m1"]
    assert api.raw("messages")["From"] == "drive@google.com"
    [labels] = [b["labelIds"] for _, _, b in api.calls if "labelIds" in b]
    assert labels == ["INBOX", "CATEGORY_UPDATES"]


async def test_a_mail_that_fails_to_come_over_is_tried_again_not_lost():
    api = Api()
    env = gmail(api)
    row = {
        "id": "n1",
        "user_email": SAM,
        "headers_json": "[]",
        "body_text": "shared",
        "label_ids_json": "[]",
    }
    env.landing = Shared([row])
    api.down = True
    with pytest.raises(httpx.HTTPStatusError):
        await env.refresh()
    api.down = False
    await env.refresh()
    await env.refresh()
    assert [p for _, p, _ in api.calls].count("messages") == 2


def landed(named: str, *labels: str) -> dict:
    """A mail to Sam as another server lands it.

    Args:
        named (str): its ID.
        *labels (str): its labels.
    """
    return {
        "id": named,
        "user_email": SAM,
        "headers_json": "[]",
        "body_text": "shared",
        "label_ids_json": json.dumps(labels),
    }


async def test_a_mail_the_mock_refuses_does_not_hold_up_the_next():
    api = Api()
    env = gmail(api)
    lost = {**landed("n0", "INBOX"), "user_email": "+x@y.com"}
    env.landing = Shared([lost, landed("n1", "INBOX")])
    await env.refresh()
    await env.refresh()
    assert [b["labelIds"] for _, _, b in api.calls] == [["INBOX"]]
    assert api.owners == [("messages", SAM)]


@pytest.mark.parametrize(
    ("given", "held"),
    [
        ("Sam.Ray+x@X.com", SAM),
        ("samray@x.com", None),
        ("j.o.e+a@gmail.com", "joe@gmail.com"),
    ],
)
async def test_one_mailbox_has_many_ways_to_write_its_address(given, held):
    env, made = gmail(Api()), []
    env.boxes["joe@gmail.com"] = "joe@gmail.com"

    async def add(rows: dict) -> None:
        made.append(rows)

    env.mock.add = add
    if held:
        assert await env.box(given) == held
    assert await env.open(given) == (held or given)
    assert bool(made) == (held is None)


async def test_a_new_mailbox_is_of_the_address_without_its_tag():
    env, made = gmail(Api()), []

    async def add(rows: dict) -> None:
        made.append(rows)

    env.mock.add = add
    await env.open("new+x@x.com")
    assert made == [{"gmailUsers": [{"email": "new@x.com"}]}]


@pytest.mark.parametrize("what", ["message", "thread"])
@pytest.mark.parametrize(
    ("steps", "left"),
    [
        (["trash"], ["TRASH", "UNREAD"]),
        (["trash", "untrash"], ["INBOX", "UNREAD"]),
        (["trash", "trash", "untrash"], ["INBOX", "UNREAD"]),
        (["untrash", "archive", "untrash"], ["UNREAD"]),
        (["read", "archive", "trash", "untrash"], []),
        (["trash", "archive", "untrash"], ["UNREAD"]),
        (["trash", "out", "trash", "untrash"], ["UNREAD"]),
        (["trash", "out", "untrash"], ["UNREAD"]),
        (["trash", "untrash", "archive", "trash", "untrash"], ["UNREAD"]),
    ],
)
async def test_a_mail_leaves_the_trash_for_where_it_was(what, steps, left):
    api = Api()
    env = gmail(api)
    named = {"message": "m1", "thread": "t1"}[what]
    removed = {"read": UNREAD, "out": "TRASH", "archive": INBOX}
    for step in steps:
        if step in removed:
            call = getattr(env, f"gmail_modify_{what}_labels")
            await call(named, remove_label_ids=[removed[step]])
        else:
            await getattr(env, f"gmail_{step}_{what}")(named)
    assert sorted(api.labels) == left


@pytest.mark.parametrize("label", [INBOX, "TRASH"])
async def test_a_batch_archives_a_mail_in_the_trash(label):
    api = Api()
    env = gmail(api)
    await env.gmail_trash_message("m1")
    await env.gmail_batch_modify_message_labels(
        ["m1"], remove_label_ids=[label]
    )
    await env.gmail_untrash_message("m1")
    assert api.labels == {UNREAD}


@pytest.mark.parametrize(
    "given",
    ["a@y.com; b@y.com", "Doe, Jane <jane@y.com>", "nobody", "+x@y.com"],
)
async def test_a_recipient_no_mail_can_reach_is_refused_not_dropped(given):
    api = Api()
    env = gmail(api)
    for refused in (
        await env.gmail_send_message([given]),
        await env.gmail_send_message(["c@y.com"], cc=[given]),
        await env.gmail_create_draft(bcc=[given]),
        await env.gmail_update_draft("r1", to=[given]),
        await env.gmail_forward_message("m1", [given]),
    ):
        assert refused.isError
        assert "Invalid recipient" in refused.content[0].text
    assert api.calls == []


async def test_a_send_says_and_notes_everyone_it_went_to():
    noted = []

    class Noting(Shared):
        """Tables that note who a mail reaches."""

        async def reached(self, sender: str, to: list, at: datetime) -> list:
            """Note a mail.

            Args:
                sender (str): whose it is.
                to (list): who it goes to.
                at (datetime): when.
            """
            noted.append((sender, to))
            return []

    env = gmail(Api())
    env.landing = Noting([])
    sent = await env.gmail_send_message(["a@y.com"], "hi", cc=[SAM])
    assert noted == [(PAT, ["a@y.com", SAM])]
    assert sent["recipientEmails"] == ["a@y.com", SAM]


@pytest.mark.parametrize("how", ["message", "draft"])
async def test_a_send_that_cannot_be_read_back_is_still_sent(how):
    api = Api()
    env = gmail(api)
    api.unread = True
    if how == "draft":
        sent = await env.gmail_send_draft("m1")
    else:
        sent = await env.gmail_send_message(["a@y.com"], "hi", cc=[SAM])
        assert sent["recipientEmails"] == ["a@y.com", SAM]
        api.unread = False
        [row] = (await env.gmail_list_sent_mail())["messages"]
        assert [one["email"] for one in row["to"]] == ["a@y.com"]
    assert (sent["id"], sent["threadId"], sent["senderEmail"]) == (
        "m2",
        "t2",
        PAT,
    )
    assert [row["id"] for row in env.sent[PAT]] == ["m2"]


async def test_a_mail_or_draft_that_cannot_be_read_back_is_still_made():
    api = Api()
    env = gmail(api)
    api.unread = True
    landed = await env.gmail_insert_email("gus@y.com", "hi", "there")
    drafted = await env.gmail_create_draft(["a@y.com"], "hi")
    assert (landed["id"], drafted["id"]) == ("m2", "m2")


async def test_a_mail_from_outside_lands_unread_in_the_inbox():
    api = Api()
    made = await gmail(api).gmail_insert_email(
        "gus@y.com", "hi", "there", from_name="Gus"
    )
    assert made["id"]
    raw = api.raw("messages")
    assert (raw["From"], raw["To"]) == ('"Gus" <gus@y.com>', PAT)
    assert raw["Message-ID"]
    [labels] = [b["labelIds"] for _, _, b in api.calls if "labelIds" in b]
    assert labels == [INBOX, UNREAD]


def test_a_published_mail_keeps_its_mailbox_and_labels():
    row = {
        "id": "a",
        "threadId": "t",
        "user_email": SAM,
        "headers": [],
        "internalDate": "1",
        "labelIds": ["SENT"],
        "body": {"text": "x", "html": ""},
        "attachments": [],
    }
    users = [{"emailAddress": PAT}, {"emailAddress": SAM}]
    rows = wire.mail_rows({"users": users, "threads": [{"messages": [row]}]})
    [held] = rows["messages"]
    assert (held["mailbox"], held["labels"]) == (SAM, [{"labelId": "SENT"}])


def test_a_landed_mail_is_found_until_it_is_seen():
    rows = Table(
        "messages",
        MetaData(),
        Column("id", String),
        Column("internal_date", String),
    )
    engine = create_engine("sqlite://")
    rows.metadata.create_all(engine)
    tables = Landing(engine, None, None, None, None)
    tables.mailbox = lambda: SimpleNamespace(messages=rows)
    with Session(engine) as session:
        session.execute(
            rows.insert(),
            [
                {"id": "b", "internal_date": "2"},
                {"id": "a", "internal_date": "1"},
            ],
        )
        assert [r["id"] for r in tables.unseen(session)] == ["a", "b"]
        tables.seen.add("a")
        assert [r["id"] for r in tables.unseen(session)] == ["b"]


async def test_two_mails_at_once_to_no_one_make_one_mailbox():
    env, made = gmail(Api()), []

    async def add(rows: dict) -> None:
        await asyncio.sleep(0)
        made.append(rows)

    env.mock.add = add
    opened = await asyncio.gather(env.open("gus@x.com"), env.open("Gus@x.com"))
    assert opened == ["gus@x.com", "gus@x.com"]
    assert made == [{"gmailUsers": [{"email": "gus@x.com"}]}]


@pytest.mark.parametrize(
    ("call", "code", "said"),
    [
        (lambda e: e.gmail_get_message("gone"), 404, "'gone' not found in"),
        (lambda e: e.gmail_get_message("m1", SAM), 403, "not the acting"),
        (lambda e: e.gmail_get_message("m1", format="raw"), 400, "format"),
        (lambda e: e.gmail_send_message([], "hi"), 400, "one recipient"),
        (lambda e: e.gmail_insert_email(SAM), 400, "has a mailbox here"),
        (
            lambda e: e.gmail_insert_email("sam.ray+x@x.com"),
            400,
            "has a mailbox here",
        ),
        (lambda e: e.gmail_insert_email("X <a@y.com>"), 400, "bare address"),
        (lambda e: e.gmail_read_message(), 400, "exactly one"),
    ],
)
async def test_a_refusal_is_the_benchmarks_own_answer(call, code, said):
    refused = await call(gmail(Api()))
    assert refused.isError
    error = json.loads(refused.content[0].text)["error"]
    assert error["code"] == code
    assert said in error["message"]


async def test_someone_with_an_account_but_no_mail_has_an_empty_mailbox():
    env = gmail(Api())
    env.landing = Shared([])
    assert await env.box("Ann@x.com") == "ann@x.com"
    # They may still be written to as someone from outside.
    assert "ann@x.com" not in env.held
    with pytest.raises(GmailError, match="'eve@y.com' not found"):
        await env.box("eve@y.com")


@pytest.mark.parametrize(
    ("method", "path", "user", "status"),
    [
        ("POST", "/gmail/v1/users/me/messages/send", PAT, 403),
        ("PUT", "/_world/rows", PAT, 403),
        ("GET", "/_world/rows/messages", PAT, 403),
        ("GET", "/gmail/%2e%2e/_world/rows/messages", PAT, 403),
        ("GET", "/gmail/v1/users/me/messages", "eve@y.com", 401),
    ],
)
async def test_the_proxy_lets_nothing_but_ones_own_reads_through(
    method, path, user, status
):
    gate = OwnReads("/gmail/", gmail(Api()).admit)
    headers = [("authorization", f"Bearer default:{user}")]
    with pytest.raises(Refused) as refused:
        await gate(method, path, headers)
    assert refused.value.status == status
    assert await gate(
        "GET",
        "/gmail/v1/users/me/profile",
        [("authorization", f"Bearer default:{PAT}")],
    )


async def test_a_gmail_with_its_own_env_answers_at_googles_address():
    asked = SimpleNamespace(drive=[], gmail=[])

    def client(seen: list, name: str) -> httpx.AsyncClient:
        def answer(request: httpx.Request) -> httpx.Response:
            seen.append((str(request.url), request.headers["host"]))
            return httpx.Response(200, json={"from": name})

        return httpx.AsyncClient(
            base_url=f"http://{name}:8090",
            transport=httpx.MockTransport(answer),
        )

    proxy = Proxy(
        client(asked.drive, "drive"),
        elsewhere={"/gmail/": client(asked.gmail, "gmail")},
    )
    google = httpx.AsyncClient(
        base_url="http://gdrive:8090", transport=httpx.ASGITransport(app=proxy)
    )
    mine = await google.get("/gmail/v1/users/me/messages?q=a%20b")
    files = await google.get("/drive/v3/files")
    assert (mine.json(), files.json()) == (
        {"from": "gmail"},
        {"from": "drive"},
    )
    assert asked.gmail == [
        ("http://gmail:8090/gmail/v1/users/me/messages?q=a%20b", "gmail:8090")
    ]
    assert len(asked.drive) == 1


async def test_a_call_given_up_on_does_not_bring_a_mail_in_twice():
    api = Api()
    env = gmail(api)
    env.landing = Shared([landed("n1", "INBOX")])
    taken, answered = asyncio.Event(), asyncio.Event()

    async def slow(*args: Any) -> dict:
        api.calls.append(("POST", "messages", {}))
        taken.set()
        await answered.wait()
        return {}

    env.api = slow
    call = asyncio.create_task(env.refresh())
    await taken.wait()
    call.cancel()
    await asyncio.gather(call, return_exceptions=True)
    answered.set()
    await env.refresh()
    assert len(api.calls) == 1


@pytest.mark.parametrize("draft", [False, True])
async def test_a_conversation_is_joined_by_its_mailboxs_id_of_it(draft):
    api = Api()
    env = gmail(api)
    write = env.gmail_create_draft if draft else env.gmail_send_message
    await write(to=[SAM], subject="a", body="b", thread_id=f"{PAT}/t1")
    path = "drafts" if draft else "messages/send"
    [sent] = [b for _, p, b in api.calls if p == path]
    assert sent.get("message", sent)["threadId"] == "t1"


@pytest.mark.parametrize(
    ("label", "before"), [(INBOX, {"TRASH", UNREAD}), ("TRASH", {UNREAD})]
)
async def test_a_batch_that_half_fails_keeps_what_it_did(label, before):
    api = Api()
    env = gmail(api)
    await env.gmail_trash_message("m1")
    named = env.named

    async def half(owner: str, what: str, given: str, *more: Any) -> dict:
        if given == "m9":
            raise GmailError(500, "down")
        return await named(owner, what, given, *more)

    env.named = half
    refused = await env.gmail_batch_modify_message_labels(
        ["m1", "m9"], remove_label_ids=[label]
    )
    assert refused.isError
    assert api.labels == before
    await env.gmail_untrash_message("m1")
    assert api.labels == {UNREAD}


async def test_a_mail_out_of_the_trash_is_not_put_in_the_inbox():
    api = Api()
    env = gmail(api)
    env.binned = {(PAT, "m1")}
    api.labels = {UNREAD}
    await env.gmail_untrash_message("m1")
    assert api.labels == {UNREAD}
    api.labels = {UNREAD, "TRASH"}
    await env.gmail_untrash_message("m1")
    assert api.labels == {UNREAD}


@pytest.mark.parametrize("what", ["message", "thread"])
@pytest.mark.parametrize("label", [INBOX, "TRASH"])
async def test_a_change_that_cannot_be_read_back_is_kept(what, label):
    api = Api()
    env = gmail(api)
    named = env.named

    async def unread(
        owner: str, what: str, given: str, verb: str = "", *more: Any
    ) -> dict:
        if not verb:
            raise GmailError(503, "down")
        return await named(owner, what, given, verb, *more)

    given = {"message": "m1", "thread": "t1"}[what]
    await getattr(env, f"gmail_trash_{what}")(given)
    env.named = unread
    refused = await getattr(env, f"gmail_modify_{what}_labels")(
        given, remove_label_ids=[label]
    )
    assert refused.isError
    env.named = named
    api.labels = {UNREAD, "TRASH"}
    await getattr(env, f"gmail_untrash_{what}")(given)
    assert api.labels == {UNREAD}


async def test_message_ids_that_differ_by_case_are_two():
    api = Api()
    await gmail(api).gmail_batch_modify_message_labels(
        ["M1", "m1", "m1"], remove_label_ids=[UNREAD]
    )
    changed = [p for _, p, _ in api.calls if p.endswith("/modify")]
    assert changed == ["messages/M1/modify", "messages/m1/modify"]


async def test_a_message_named_twice_is_deleted_once():
    api = Api()
    done = await gmail(api).gmail_batch_delete_messages(["m1", "m1"])
    assert done == {"deleted_count": 1, "not_found": []}
    assert [m for m, _, _ in api.calls] == ["DELETE"]


async def test_a_batch_that_fails_has_nothing_still_under_way():
    env = gmail(Api())
    done = []

    async def do(one: str) -> dict:
        if one == "m1":
            raise GmailError(500, "down")
        for _ in range(9):
            await asyncio.sleep(0)
        done.append(one)
        return {}

    with pytest.raises(GmailError, match="down"):
        await env.each(["m1", "m2"], do)
    assert done == ["m2"]


@pytest.mark.parametrize(
    ("tool", "headers", "body", "more"),
    [
        (
            "gmail_reply_to_message",
            {
                "To": f'"Sam Ray" <{SAM}>',
                "Subject": "Re: Turn 3C",
                "In-Reply-To": "<1@x>",
            },
            "On my way.",
            {"threadId": "t1"},
        ),
        # The CLI copies the others a message was to.
        (
            "gmail_reply_to_message",
            {
                "To": SAM,
                "Cc": '"Cam Lee" <cam@x.com>',
                "Subject": "Re: Turn 3C",
                "In-Reply-To": "<1@x>",
            },
            "On my way.",
            {"threadId": "t1"},
        ),
        (
            "gmail_forward_message",
            {"To": SAM, "Subject": "Fwd: Turn 3C"},
            "See below.\n\n---------- Forwarded message ----------\n"
            f"From: {SAM}\nDate: Wed, 01 Jul 2026 14:47:01 +0000\n"
            "Subject: Turn 3C\n\nhello",
            {},
        ),
    ],
)
async def test_what_the_cli_answers_or_forwards_arrives_as_it_was_written(
    tool, headers, body, more
):
    listed = {"To": f"{PAT}, cam@x.com"} if "Cc" in headers else {}
    api = Api(**listed)
    env = gmail(api)
    made = {}

    async def call(user: str, tool: str, args: dict) -> dict:
        made[tool] = await getattr(env, tool)(**args)
        return made[tool]

    raw = wire.composed(headers.items(), body)
    answer = await httpx.AsyncClient(
        base_url="http://gmail",
        transport=httpx.ASGITransport(
            app=Proxy(
                env.mock.http,
                writes=GmailWrites(env.admit, call, env.mock.http, env.typed),
            )
        ),
    ).post(
        "/gmail/v1/users/me/messages/send",
        json={"raw": raw, **more},
        headers={"Authorization": f"Bearer default:{PAT}"},
    )

    assert answer.json()["id"] == "m2"
    people = [SAM, "cam@x.com"] if "Cc" in headers else [SAM]
    assert [(t, m["recipientEmails"]) for t, m in made.items()] == [
        (tool, people)
    ]
    [sent] = [b for _, p, b in api.calls if p == "messages/send"]
    assert {k: v for k, v in sent.items() if k != "raw"} == more
    mail = parsed(sent["raw"])
    assert {k: mail[k] for k in headers} == headers
    assert mail.get_payload(decode=True).decode() == body
    assert env.typed == {}


async def test_a_reply_and_a_forward_at_once_are_not_mixed_up():
    api = Api()
    env = gmail(api)
    forwarding, replied = asyncio.Event(), asyncio.Event()

    async def call(user: str, tool: str, args: dict) -> dict:
        if tool == "gmail_reply_to_message":
            await forwarding.wait()
            made = await env.gmail_reply_to_message(**args)
            replied.set()
            return made
        forwarding.set()
        await replied.wait()
        return await env.gmail_forward_message(**args)

    cli = httpx.AsyncClient(
        base_url="http://gmail",
        transport=httpx.ASGITransport(
            app=Proxy(
                env.mock.http,
                writes=GmailWrites(env.admit, call, env.mock.http, env.typed),
            )
        ),
    )
    quoted = (
        "x\n\n---------- Forwarded message ----------\n"
        f"From: {SAM}\nDate: Wed, 01 Jul 2026 14:47:01 +0000\n"
        "Subject: Turn 3C\n\nhello"
    )
    reply = {"To": SAM, "Subject": "Re: Turn 3C", "In-Reply-To": "<1@x>"}
    forward = {"To": "cam@x.com", "Subject": "Fwd: Turn 3C"}
    async with asyncio.timeout(10):
        await asyncio.gather(
            *(
                cli.post(
                    "/gmail/v1/users/me/messages/send",
                    json={"raw": wire.composed(headers.items(), body), **more},
                    headers={"Authorization": f"Bearer default:{PAT}"},
                )
                for headers, body, more in (
                    (reply, "x", {"threadId": "t1"}),
                    (forward, quoted, {}),
                )
            )
        )

    sent = [parsed(b["raw"]) for _, p, b in api.calls if p == "messages/send"]
    assert {
        m["Subject"]: (m["To"], m.get_payload(decode=True).decode())
        for m in sent
    } == {"Re: Turn 3C": (SAM, "x"), "Fwd: Turn 3C": ("cam@x.com", quoted)}
    assert env.typed == {}

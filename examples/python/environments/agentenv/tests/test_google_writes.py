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
from email.message import EmailMessage
from email.mime.application import MIMEApplication
from email.mime.multipart import MIMEMultipart
from email.mime.text import MIMEText
from email.policy import SMTP
from typing import Any

import httpx
import pytest
from mocks.errors import UnknownIdentity
from mocks.gcal_tools import CalendarTools
from mocks.gcal_writes import CalendarWrites
from mocks.gmail_tools import GmailTools
from mocks.gmail_writes import GmailWrites
from mocks.personal import OwnReads
from mocks.proxy import Proxy
from standins import Gateway, Upstream, client, mock_at, refusal

ANA = "ana@starpm.com"
KEY = {"Authorization": f"Bearer default:{ANA}"}
MAIL = "/gmail/v1/users/me"
EVENTS = "/calendar/v3/calendars/primary/events"
ROW = {
    "id": "m2",
    "threadId": "t2",
    "labelIds": ["SENT"],
    "snippet": "hello",
    "recipientEmails": ["ben@x.com"],
}
SHOWN = {k: ROW[k] for k in ("id", "threadId", "labelIds")}


async def admit(address: str) -> None:
    if address != ANA:
        raise UnknownIdentity(address, "gmail")


def gmail(gateway: Gateway, upstream: Upstream) -> httpx.AsyncClient:
    mock = mock_at(upstream)
    return client(
        "http://gmail:8090",
        Proxy(
            mock,
            gate=OwnReads("/gmail/", admit),
            writes=GmailWrites(admit, gateway, mock),
        ),
    )


def gcal(gateway: Gateway, upstream: Upstream) -> httpx.AsyncClient:
    mock = mock_at(upstream)
    return client(
        "http://gcalendar:8090",
        Proxy(
            mock,
            gate=OwnReads("/calendar/", admit),
            writes=CalendarWrites(admit, gateway, mock),
        ),
    )


def raw(mail: Any, **headers: str) -> str:
    """A message as the ``gws`` CLI sends one."""
    for name, value in headers.items():
        mail[name.replace("_", "-")] = value
    return base64.urlsafe_b64encode(mail.as_bytes()).decode().rstrip("=")


async def test_an_email_is_taken_apart_for_the_gateway():
    mail = MIMEMultipart(policy=SMTP)
    mail.attach(MIMEText("Hi Ben,\ncafé at 9\n", policy=SMTP))
    sheet = MIMEApplication(b"\x00\x01", "pdf")
    sheet.add_header("Content-Disposition", "attachment", filename="a.pdf")
    mail.attach(sheet)
    gateway = Gateway(GmailTools, gmail_send_message=ROW)
    upstream = Upstream()

    answer = await gmail(gateway, upstream).post(
        f"{MAIL}/messages/send",
        json={
            "raw": raw(
                mail,
                To='"Lee, Ben" <ben@x.com>, cam@x.com',
                Cc="dee@x.com",
                Bcc="eve@x.com",
                Subject="Café – rent",
                Reply_To="desk@x.com",
                In_Reply_To="<1@x>",
                References="<1@x>",
            ),
            "threadId": "t2",
        },
        headers=KEY,
    )

    assert answer.json() == SHOWN
    assert upstream.seen == []
    [(user, tool, args)] = gateway.calls
    assert (user, tool) == (ANA, "gmail_send_message")
    assert args == {
        "to": ['"Lee, Ben" <ben@x.com>', "cam@x.com"],
        "cc": ["dee@x.com"],
        "bcc": ["eve@x.com"],
        "subject": "Café – rent",
        "body": "Hi Ben,\ncafé at 9\n",
        "html_body": "",
        "attachments": [
            {
                "filename": "a.pdf",
                "mime_type": "application/pdf",
                "data_b64": "AAE=",
            }
        ],
        "headers": [{"name": "Reply-To", "value": "desk@x.com"}],
        "thread_id": "t2",
    }


async def test_a_mail_of_html_alone_and_one_of_both_keep_each_part():
    both = MIMEMultipart("alternative")
    both.attach(MIMEText("plain"))
    both.attach(MIMEText("<p>rich</p>", "html"))
    gateway = Gateway(GmailTools, gmail_send_message=ROW)
    cli = gmail(gateway, Upstream())

    for mail in (MIMEText("<p>only</p>", "html"), both):
        await cli.post(
            f"{MAIL}/messages/send",
            json={"raw": raw(mail, To="ben@x.com")},
            headers=KEY,
        )

    sent = [args for _, _, args in gateway.calls]
    assert [(a["body"], a["html_body"]) for a in sent] == [
        ("", "<p>only</p>"),
        ("plain", "<p>rich</p>"),
    ]
    assert all(a["attachments"] == [] for a in sent)
    assert all("thread_id" not in a for a in sent)


async def test_files_with_no_name_and_mails_in_mails_are_carried():
    inner = EmailMessage()
    inner["Subject"] = "inner"
    inner.set_content("deep")
    mail = EmailMessage()
    mail["To"] = "ben@x.com"
    mail.set_content("one\ntwo\n")
    mail.add_attachment(b"\x00", maintype="image", subtype="png")
    mail.add_attachment(inner)
    data = mail.as_bytes(policy=SMTP)
    gateway = Gateway(GmailTools, gmail_send_message=ROW)

    await gmail(gateway, Upstream()).post(
        f"{MAIL}/messages/send",
        json={"raw": base64.urlsafe_b64encode(data).decode()},
        headers=KEY,
    )

    [(_, _, args)] = gateway.calls
    assert args["body"] == "one\ntwo\n"
    image, held = args["attachments"]
    assert (image["filename"], image["data_b64"]) == ("attachment-1", "AA==")
    assert held["mime_type"] == "message/rfc822"
    assert b"Subject: inner" in base64.b64decode(held["data_b64"])


async def test_a_recipient_no_one_can_read_reaches_the_tool_that_refuses_it():
    said = {"error": {"code": 400, "message": "Invalid recipient: 'a b@x'"}}
    gateway = Gateway(GmailTools, gmail_send_message=refusal(said))

    answer = await gmail(gateway, Upstream()).post(
        f"{MAIL}/messages/send",
        json={"raw": raw(MIMEText("x"), To="ben@x.com cam@x.com")},
        headers=KEY,
    )

    assert gateway.calls[0][2]["to"] == ["ben@x.com cam@x.com"]
    assert (answer.status_code, answer.json()) == (400, said)


async def test_a_name_in_other_letters_stays_one_recipient():
    gateway = Gateway(GmailTools, gmail_send_message=ROW)
    named = "=?utf-8?q?Lee=2C_Ren=C3=A9?= <ren@x.com>"

    await gmail(gateway, Upstream()).post(
        f"{MAIL}/messages/send",
        json={"raw": raw(MIMEText("x"), To=f"{named}, ben@x.com")},
        headers=KEY,
    )

    assert gateway.calls[0][2]["to"] == [
        '"Lee, René" <ren@x.com>',
        "ben@x.com",
    ]


async def test_a_coded_name_with_no_one_address_is_not_lost():
    gateway = Gateway(GmailTools, gmail_send_message=ROW)
    odd = "=?utf-8?q?Ren=C3=A9?= <a@x.com> <b@x.com>"

    await gmail(gateway, Upstream()).post(
        f"{MAIL}/messages/send",
        json={"raw": raw(MIMEText("x"), To=odd)},
        headers=KEY,
    )

    assert gateway.calls[0][2]["to"] == [odd]


async def test_a_mail_that_is_one_file_carries_it():
    sheet = MIMEApplication(b"\x00\x01", "pdf")
    sheet.add_header("Content-Disposition", "attachment", filename="a.pdf")
    gateway = Gateway(GmailTools, gmail_send_message=ROW)

    await gmail(gateway, Upstream()).post(
        f"{MAIL}/messages/send",
        json={"raw": raw(sheet, To="ben@x.com")},
        headers=KEY,
    )

    [(_, _, args)] = gateway.calls
    [file] = args["attachments"]
    assert (file["filename"], file["data_b64"]) == ("a.pdf", "AAE=")
    assert args["body"] == ""


UNREAD_TEXT = base64.urlsafe_b64encode(
    b"To: ben@x.com\nContent-Type: text/plain; charset=utf8mb4\n\nhi\n"
).decode()
DRAFT = {"id": "r1", "message": ROW}
LABEL = {
    "id": "L1",
    "name": "Vendors",
    "type": "user",
    "messageListVisibility": "show",
    "labelListVisibility": "labelShow",
    "messagesTotal": 0,
}
KEPT = {k: v for k, v in LABEL.items() if k != "messagesTotal"}
NOTE = {
    "to": ["ben@x.com"],
    "cc": [],
    "bcc": [],
    "subject": "",
    "body": "x",
    "html_body": "",
    "attachments": [],
    "headers": [],
}


@pytest.mark.parametrize(
    ("verb", "path", "body", "tool", "args", "said", "answered"),
    [
        (
            "POST",
            "/drafts",
            {"message": {"raw": raw(MIMEText("x"), To="ben@x.com")}},
            "gmail_create_draft",
            NOTE,
            DRAFT,
            {"id": "r1", "message": SHOWN},
        ),
        (
            "PUT",
            "/drafts/r1",
            {
                "message": {
                    "raw": raw(MIMEText("x"), To="ben@x.com"),
                    "threadId": "t2",
                }
            },
            "gmail_update_draft",
            {**NOTE, "draft_id": "r1"},
            DRAFT,
            {"id": "r1", "message": SHOWN},
        ),
        (
            "POST",
            "/drafts/send",
            {"id": "r1"},
            "gmail_send_draft",
            {"draft_id": "r1"},
            ROW,
            SHOWN,
        ),
        (
            "DELETE",
            "/drafts/r1",
            None,
            "gmail_delete_draft",
            {"draft_id": "r1"},
            {"deleted": True},
            None,
        ),
        (
            "POST",
            "/messages/m%2F2/modify",
            {"addLabelIds": ["L1"], "removeLabelIds": ["INBOX"]},
            "gmail_modify_message_labels",
            {
                "message_id": "m/2",
                "add_label_ids": ["L1"],
                "remove_label_ids": ["INBOX"],
            },
            ROW,
            SHOWN,
        ),
        (
            "POST",
            "/messages/m2/trash",
            None,
            "gmail_trash_message",
            {"message_id": "m2"},
            ROW,
            SHOWN,
        ),
        (
            "POST",
            "/messages/m2/untrash",
            None,
            "gmail_untrash_message",
            {"message_id": "m2"},
            ROW,
            SHOWN,
        ),
        (
            "POST",
            "/messages/batchModify",
            {"ids": ["m1", "m2"], "removeLabelIds": ["UNREAD"]},
            "gmail_batch_modify_message_labels",
            {"message_ids": ["m1", "m2"], "remove_label_ids": ["UNREAD"]},
            {"modified_count": 2},
            None,
        ),
        (
            "POST",
            "/threads/t2/modify",
            {"addLabelIds": ["L1"]},
            "gmail_modify_thread_labels",
            {"thread_id": "t2", "add_label_ids": ["L1"]},
            {"id": "t2"},
            {"id": "t2", "messages": []},
        ),
        (
            "POST",
            "/threads/t2/trash",
            None,
            "gmail_trash_thread",
            {"thread_id": "t2"},
            {"id": "t2"},
            {"id": "t2", "messages": []},
        ),
        (
            "POST",
            "/threads/t2/untrash",
            None,
            "gmail_untrash_thread",
            {"thread_id": "t2"},
            {"id": "t2"},
            {"id": "t2", "messages": []},
        ),
        (
            "POST",
            "/labels",
            {
                "name": "Vendors",
                "labelListVisibility": "labelHide",
                "messageListVisibility": "hide",
                "color": {"textColor": "#000000", "backgroundColor": "#fff"},
            },
            "gmail_create_label",
            {
                "name": "Vendors",
                "label_list_visibility": "labelHide",
                "message_list_visibility": "hide",
                "text_color": "#000000",
                "background_color": "#fff",
            },
            LABEL,
            KEPT,
        ),
        (
            "PATCH",
            "/labels/L1",
            {"name": "Vendors"},
            "gmail_update_label",
            {"label_id": "L1", "name": "Vendors"},
            LABEL,
            KEPT,
        ),
        (
            "DELETE",
            "/labels/L1",
            None,
            "gmail_delete_label",
            {"label_id": "L1"},
            {"deleted": True},
            None,
        ),
    ],
)
async def test_each_gmail_write_is_its_tools_call(
    verb, path, body, tool, args, said, answered
):
    gateway = Gateway(GmailTools, **{tool: said})
    upstream = Upstream(
        t2={"id": "t2", "messages": []},
        r1={"id": "r1", "message": {"threadId": "t2"}},
    )

    answer = await gmail(gateway, upstream).request(
        verb, f"{MAIL}{path}", json=body, headers=KEY
    )

    assert gateway.calls == [(ANA, tool, args)]
    if answered is None:
        assert (answer.status_code, answer.content) == (204, b"")
    else:
        assert (answer.status_code, answer.json()) == (200, answered)
    assert {r.method for r in upstream.seen} <= {"GET"}


@pytest.mark.parametrize(
    ("verb", "path", "body", "status"),
    [
        ("DELETE", "/messages/m2", None, 403),
        ("POST", "/messages/batchDelete", {"ids": ["m2"]}, 403),
        ("POST", "/messages/send", {}, 400),
        ("POST", "/messages/send", {"raw": "!"}, 400),
        ("POST", "/messages/send", {"raw": "eA==", "labelIds": []}, 400),
        ("POST", "/messages/send", {"raw": UNREAD_TEXT}, 400),
        ("POST", "/drafts/send", {"id": "r1", "message": {"raw": "eA"}}, 400),
        ("POST", "/labels", {"name": "a", "colour": "red"}, 400),
        ("POST", "/labels", ["a"], 400),
    ],
)
async def test_what_the_tools_cannot_carry_is_refused_not_cut(
    verb, path, body, status
):
    gateway, upstream = Gateway(GmailTools), Upstream()

    answer = await gmail(gateway, upstream).request(
        verb, f"{MAIL}{path}", json=body, headers=KEY
    )

    assert answer.status_code == answer.json()["error"]["code"] == status
    assert gateway.calls == upstream.seen == []


@pytest.mark.parametrize("key", ["Bearer default:eve@x.com", "Bearer x", ""])
async def test_a_write_of_no_one_the_company_has_is_refused(key):
    gateway, upstream = Gateway(GmailTools), Upstream()

    answer = await gmail(gateway, upstream).post(
        f"{MAIL}/messages/m1/trash", headers={"Authorization": key}
    )

    assert answer.status_code == 401
    assert gateway.calls == upstream.seen == []


async def test_a_mailbox_named_in_the_path_is_the_tools_to_check():
    said = refusal({"error": {"code": 403, "message": "not yours"}})
    gateway = Gateway(GmailTools, gmail_trash_message=said)

    answer = await gmail(gateway, Upstream()).post(
        "/gmail/v1/users/ben%40x.com/messages/m1/trash", headers=KEY
    )

    assert gateway.calls[0][2] == {
        "message_id": "m1",
        "user_email": "ben@x.com",
    }
    assert answer.status_code == 403


async def test_a_refusal_in_plain_words_is_still_googles_shape():
    gateway = Gateway(GmailTools, gmail_trash_message=refusal("disabled"))

    answer = await gmail(gateway, Upstream()).post(
        f"{MAIL}/messages/m1/trash", headers=KEY
    )

    assert answer.status_code == 403
    assert answer.json()["error"]["message"] == "disabled"


EVENT = {"id": "e1", "summary": "Walk", "organizer": {"email": ANA}}
WRITTEN = {**EVENT, "organizerEmail": ANA, "guestEmails": []}


@pytest.mark.parametrize(
    ("verb", "path", "query", "body", "tool", "args"),
    [
        (
            "POST",
            EVENTS,
            {"sendUpdates": "all"},
            {"summary": "Walk"},
            "gcal_create_event",
            {
                "calendarId": "primary",
                "event": {"summary": "Walk"},
                "sendUpdates": "all",
            },
        ),
        (
            "PATCH",
            "/calendar/v3/calendars/ops%40x.com/events/e1",
            {},
            {"location": None},
            "gcal_patch_event",
            {
                "calendarId": "ops@x.com",
                "eventId": "e1",
                "patch": {"location": None},
            },
        ),
        (
            "PUT",
            f"{EVENTS}/e1",
            {"sendNotifications": "true"},
            {"summary": "Walk"},
            "gcal_update_event",
            {
                "calendarId": "primary",
                "eventId": "e1",
                "event": {"summary": "Walk"},
                "sendUpdates": "all",
            },
        ),
        (
            "DELETE",
            f"{EVENTS}/e1",
            {"sendUpdates": "externalOnly"},
            None,
            "gcal_delete_event",
            {
                "calendarId": "primary",
                "eventId": "e1",
                "sendUpdates": "externalOnly",
            },
        ),
    ],
)
async def test_each_calendar_write_is_its_tools_call(
    verb, path, query, body, tool, args
):
    gateway = Gateway(CalendarTools, **{tool: WRITTEN})
    upstream = Upstream(e1=EVENT)

    answer = await gcal(gateway, upstream).request(
        verb, path, params=query, json=body, headers=KEY
    )

    assert gateway.calls == [(ANA, tool, args)]
    if verb == "DELETE":
        assert (answer.status_code, answer.content) == (204, b"")
        assert upstream.seen == []
        return
    # The event as Calendar's API shows it, and not as the tool does.
    assert (answer.status_code, answer.json()) == (200, EVENT)
    [read] = upstream.seen
    at = path if path.endswith("/e1") else f"{path}/e1"
    assert (read.method, read.url.raw_path.decode()) == ("GET", at)
    assert read.headers["authorization"] == KEY["Authorization"]


async def test_an_event_that_cannot_be_read_back_is_still_made():
    gateway = Gateway(CalendarTools, gcal_create_event=WRITTEN)
    mock = httpx.AsyncClient(
        base_url="http://mock",
        transport=httpx.MockTransport(
            lambda request: httpx.Response(404, json={"error": {"code": 404}})
        ),
    )
    writes = CalendarWrites(admit, gateway, mock)
    async with client("http://up", Proxy(mock, writes=writes)) as cli:
        answer = await cli.post(EVENTS, json={"summary": "x"}, headers=KEY)

    assert (answer.status_code, answer.json()) == (200, WRITTEN)


async def test_a_calendar_option_no_tool_has_is_refused():
    gateway = Gateway(CalendarTools)

    answer = await gcal(gateway, Upstream()).post(
        EVENTS, params={"maxAttendees": 1, "alt": "json"}, json={}, headers=KEY
    )

    assert answer.status_code == 400
    assert "maxAttendees" in answer.json()["error"]["message"]
    assert "alt" not in answer.json()["error"]["message"]
    assert gateway.calls == []


@pytest.mark.parametrize(
    ("verb", "path"),
    [
        ("POST", f"{EVENTS}/e1/move"),
        ("POST", f"{EVENTS}/import"),
        ("POST", "/calendar/v3/calendars"),
        ("DELETE", "/calendar/v3/calendars/c1"),
        ("POST", "/calendar/v3/calendars/primary/acl"),
    ],
)
async def test_a_calendar_write_gws_has_no_command_for_is_refused(verb, path):
    gateway, upstream = Gateway(CalendarTools), Upstream()

    answer = await gcal(gateway, upstream).request(
        verb, path, json={}, headers=KEY
    )

    assert answer.status_code == 403
    assert gateway.calls == upstream.seen == []


async def test_asking_who_is_busy_is_a_read():
    gateway, upstream = Gateway(CalendarTools), Upstream()

    answer = await gcal(gateway, upstream).post(
        "/calendar/v3/freeBusy", json={"items": []}, headers=KEY
    )

    assert answer.status_code == 200
    assert [r.url.path for r in upstream.seen] == ["/calendar/v3/freeBusy"]
    assert gateway.calls == []


@pytest.mark.parametrize("name", ["=?utf-8?B?/w==?=", "=?utf-8?B?a?="])
async def test_a_name_no_one_can_decode_is_refused(name):
    lines = f"To: {name} <ben@x.com>\n\nhi\n".encode()
    gateway = Gateway(GmailTools, gmail_send_message=ROW)

    answer = await gmail(gateway, Upstream()).post(
        f"{MAIL}/messages/send",
        json={"raw": base64.urlsafe_b64encode(lines).decode()},
        headers=KEY,
    )

    assert answer.status_code == 400
    assert gateway.calls == []


async def test_a_picture_in_the_body_and_a_mail_that_is_one_mail_are_carried():
    shown = EmailMessage()
    shown.set_content("<img src='cid:a'>", subtype="html")
    shown.add_related(b"\x00", maintype="image", subtype="png", cid="<a>")
    shown.add_attachment(b"\x01", maintype="application", subtype="pdf")
    inner = EmailMessage()
    inner["Subject"] = "inner"
    inner.set_content("deep")
    whole = EmailMessage()
    whole.set_content(inner)
    gateway = Gateway(GmailTools, gmail_send_message=ROW)

    for mail in (shown, whole):
        await gmail(gateway, Upstream()).post(
            f"{MAIL}/messages/send",
            json={"raw": raw(mail, To="ben@x.com")},
            headers=KEY,
        )

    sent = [args for _, _, args in gateway.calls]
    assert [[f["mime_type"] for f in a["attachments"]] for a in sent] == [
        ["image/png", "application/pdf"],
        ["message/rfc822"],
    ]
    assert "<img" in sent[0]["html_body"]


@pytest.mark.parametrize(
    ("asked", "status", "calls"), [("t2", 200, 1), ("t9", 400, 0)]
)
async def test_a_draft_is_not_moved_to_another_conversation(
    asked, status, calls
):
    gateway = Gateway(GmailTools, gmail_update_draft=DRAFT)
    upstream = Upstream(r1={"id": "r1", "message": {"threadId": "t2"}})
    message = {"raw": raw(MIMEText("x"), To="ben@x.com"), "threadId": asked}

    answer = await gmail(gateway, upstream).put(
        f"{MAIL}/drafts/r1", json={"message": message}, headers=KEY
    )

    assert answer.status_code == status
    assert len(gateway.calls) == calls


@pytest.mark.parametrize("held", [404, 503])
async def test_a_draft_that_cannot_be_read_is_not_changed(held):
    gateway = Gateway(GmailTools, gmail_update_draft=DRAFT)
    message = {"raw": raw(MIMEText("x"), To="ben@x.com"), "threadId": "t9"}

    answer = await gmail(gateway, lambda _: httpx.Response(held)).put(
        f"{MAIL}/drafts/ana%40x.com%2Fr1",
        json={"message": message},
        headers=KEY,
    )

    assert answer.status_code == held
    assert gateway.calls == []


async def test_a_delivery_report_keeps_every_block():
    report = (
        b"To: ben@x.com\nMIME-Version: 1.0\n"
        b"Content-Type: multipart/report; report-type=delivery-status;"
        b' boundary="b"\n\n--b\nContent-Type: text/plain\n\nfailed\n'
        b"--b\nContent-Type: message/delivery-status\n\n"
        b"Reporting-MTA: dns; x.com\n\n"
        b"Final-Recipient: rfc822; eve@y.com\nAction: failed\n"
        b"Status: 5.1.1\n\n--b--\n"
    )
    gateway = Gateway(GmailTools, gmail_send_message=ROW)

    await gmail(gateway, Upstream()).post(
        f"{MAIL}/messages/send",
        json={"raw": base64.urlsafe_b64encode(report).decode()},
        headers=KEY,
    )

    [(_, _, args)] = gateway.calls
    [file] = args["attachments"]
    held = base64.b64decode(file["data_b64"]).decode()
    assert held.startswith("Reporting-MTA: dns; x.com\n\nFinal-Recipient:")
    assert "Status: 5.1.1" in held


async def test_a_write_that_cannot_be_read_back_is_still_made():
    made = {"id": "t2", "labelIds": []}
    gateway = Gateway(GmailTools, gmail_trash_thread=made)

    def down(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("down")

    answer = await gmail(gateway, down).post(
        f"{MAIL}/threads/t2/trash", headers=KEY
    )

    assert (answer.status_code, answer.json()) == (200, made)

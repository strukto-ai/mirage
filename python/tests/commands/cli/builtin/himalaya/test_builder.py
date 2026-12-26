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

import re
from email import message_from_bytes
from email.policy import default

import pytest

from mirage.commands.cli.builtin.himalaya.builder import (
    Attachment,
    Compose,
    Source,
    build,
    compose_body,
    has_prefix,
    parse_mailboxes,
    read_body,
    reply_recipients,
)
from mirage.commands.spec.flag_view import FlagView

ORIGINAL = {
    "subject": "Quarterly numbers",
    "from": {"name": "Alice", "email": "alice@example.com"},
    "to": [{"name": "", "email": "me@example.com"}],
    "cc": [{"name": "Bob", "email": "bob@example.com"}],
    "message_id": "<m1@example.com>",
    "references": ["<m0@example.com>"],
    "body_text": "line one\nline two",
}


async def async_bytes(data: bytes):
    yield data


def stable(raw: bytes) -> str:
    text = raw.decode()
    text = re.sub(r"Message-ID: <[^>]*>\r\n", "", text)
    return re.sub(r"Date: [^\r]*\r\n", "", text)


def test_parse_mailboxes_keeps_display_names_apart():
    assert parse_mailboxes('"Doe, J." <j@x>, b@x') == [
        ("Doe, J.", "j@x"),
        (None, "b@x"),
    ]


def test_parse_mailboxes_refuses_what_has_no_address():
    with pytest.raises(ValueError, match="Could not parse address ``"):
        parse_mailboxes("")


def test_has_prefix_keeps_the_colon():
    assert has_prefix("Re: hello", "Re: ")
    assert has_prefix("re: hello", "Re: ")
    # Without the colon in the comparison this would read as prefixed.
    assert not has_prefix("Ready to ship", "Re: ")


def test_compose_body_lays_out_quote_and_signature():
    assert compose_body("mine\n", "a\n> b\n", "", "", "top") == (
        "mine\n\n> a\n>> b"
    )
    assert compose_body("mine", "a", "On Monday:", "", "bottom") == (
        "On Monday:\n> a\n\nmine"
    )
    assert compose_body("mine", "a", "", "", "none") == "mine"
    assert compose_body("", "a", "", "sig\n", "top") == "> a\n\n-- \nsig"


def test_reply_recipients_prefers_reply_to():
    assert reply_recipients(
        {"reply_to": [{"name": "", "email": "r@x"}], "from": ORIGINAL["from"]}
    ) == [(None, "r@x")]
    assert reply_recipients(ORIGINAL) == [("Alice", "alice@example.com")]


def test_build_lays_headers_out_in_upstreams_order():
    raw = build(
        Compose(
            sender="me@x",
            to=("a@x", "B <b@x>"),
            cc=("c@x",),
            subject="Hi",
            body="hello",
        )
    )
    assert stable(raw) == (
        'From: <me@x>\r\nTo: <a@x>, "B" <b@x>\r\nCc: <c@x>\r\nSubject: Hi\r\n'
        'MIME-Version: 1.0\r\nContent-Type: text/plain; charset="utf-8"\r\n'
        "Content-Transfer-Encoding: 7bit\r\n\r\nhello"
    )


def test_build_writes_an_id_and_a_date():
    text = build(Compose(sender="me@x", body="x")).decode()
    assert re.search(r"Message-ID: <[0-9a-f.]+@localhost>\r\n", text)
    assert re.search(r"Date: \w{3}, \d{1,2} \w{3} \d{4} ", text)


def test_a_trailing_space_line_forces_quoted_printable():
    raw = build(Compose(sender="me@x", body="hello", signature="sig"))
    text = stable(raw)
    assert "Content-Transfer-Encoding: quoted-printable" in text
    assert text.endswith("hello\r\n\r\n--=20\r\nsig")


def test_non_ascii_subject_is_an_encoded_word():
    assert "Subject: =?utf-8?B?UsOpc3Vtw6k=?=\r\n" in stable(
        build(Compose(sender="me@x", subject="Résumé", body="x"))
    )


def test_a_reply_threads_and_quotes():
    raw = build(
        Compose(sender="me@x", body="ack"),
        Source(message=ORIGINAL, mode="reply"),
    )
    text = stable(raw)
    assert 'To: "Alice" <alice@example.com>\r\n' in text
    assert "In-Reply-To: <m1@example.com>\r\n" in text
    assert "References: <m0@example.com> <m1@example.com>\r\n" in text
    assert "Subject: Re: Quarterly numbers\r\n" in text
    assert text.endswith("ack\r\n\r\n> line one\r\n> line two")


def test_a_forward_keeps_references_only():
    text = stable(
        build(
            Compose(sender="me@x", to=("x@y",), body=""),
            Source(message=ORIGINAL, mode="forward"),
        )
    )
    assert "In-Reply-To" not in text
    assert "Subject: Fwd: Quarterly numbers\r\n" in text


def test_attachments_build_multipart_mixed():
    raw = build(
        Compose(
            sender="me@x",
            to=("a@x",),
            body="see",
            attachments=(
                Attachment("note.txt", "text/plain", b"note\n"),
                Attachment("a.bin", "application/octet-stream", b"\x00\xff"),
            ),
        )
    )
    text = stable(raw)
    boundary = re.search(r'boundary="([^"]+)"', text).group(1)
    assert 'Content-Disposition: attachment; filename="note.txt"' in text
    assert "Content-Transfer-Encoding: base64\r\n\r\nAP8=\r\n" in text
    assert text.endswith(f"\r\n--{boundary}--\r\n")


TEXT_PART = (
    'MIME-Version: 1.0\r\nContent-Type: text/plain; charset="utf-8"\r\n'
)
SAID_HI = f"{TEXT_PART}Content-Transfer-Encoding: 7bit\r\n\r\nhi"
TO_B = "From: <integ@example.com>\r\nTo: <b@example.com>\r\n"
PLAIN = f"{TO_B}Subject: x\r\n{TEXT_PART}"


def compose_to_b(**fields) -> Compose:
    return Compose(
        **{
            "sender": "integ@example.com",
            "to": ("b@example.com",),
            "subject": "x",
            "body": "hi",
            **fields,
        }
    )


# Every expected message below is what the real himalaya 2.2.1 printed for
# `message compose` with the same flags, less its Message-ID and Date.
@pytest.mark.parametrize(
    "compose,expected",
    [
        pytest.param(
            compose_to_b(subject="Café au lait"),
            f"{TO_B}Subject: =?utf-8?Q?Caf=C3=A9_au_lait?=\r\n{SAID_HI}",
            id="mostly-ascii-subject-is-q-encoded",
        ),
        pytest.param(
            compose_to_b(
                subject="会議の議事録と次のステップについての長い件名が"
                "ここに続きます。さらに長くするための文字列です"
            ),
            f"{TO_B}"
            "Subject: =?utf-8?B?"
            "5Lya6K2w44Gu6K2w5LqL6Yyy44Go5qyh44Gu44K544OG44OD44OX?=\r\n"
            " =?utf-8?B?"
            "44Gr44Gk44GE44Gm44Gu6ZW344GE5Lu25ZCN44GM44GT44GT44Gr57aa44GN?=\r\n"
            " =?utf-8?B?"
            "44G+44GZ44CC44GV44KJ44Gr6ZW344GP44GZ44KL44Gf44KB44Gu5paH5a2X?=\r\n"
            f" =?utf-8?B?5YiX44Gn44GZ?=\r\n{SAID_HI}",
            id="long-cjk-subject-folds-into-b-words",
        ),
        pytest.param(
            compose_to_b(subject="hello "),
            f"{TO_B}Subject: =?utf-8?B?aGVsbG8g?=\r\n{SAID_HI}",
            id="trailing-space-subject-is-encoded",
        ),
        pytest.param(
            compose_to_b(subject="hello\t"),
            f"{TO_B}Subject: =?utf-8?B?aGVsbG8J?=\r\n{SAID_HI}",
            id="trailing-tab-subject-is-encoded",
        ),
        pytest.param(
            compose_to_b(subject="first\nsecond"),
            f"{TO_B}Subject: first second\r\n{SAID_HI}",
            id="a-newline-in-the-subject-becomes-a-space",
        ),
        pytest.param(
            compose_to_b(sender="José García <jose@example.com>"),
            "From: =?utf-8?B?Sm9zw6kgR2FyY8OtYQ==?= <jose@example.com>\r\n"
            f"To: <b@example.com>\r\nSubject: x\r\n{SAID_HI}",
            id="accented-display-name",
        ),
        pytest.param(
            compose_to_b(sender="山田太郎 <y@example.jp>"),
            "From: =?utf-8?B?5bGx55Sw5aSq6YOO?= <y@example.jp>\r\n"
            f"To: <b@example.com>\r\nSubject: x\r\n{SAID_HI}",
            id="cjk-display-name",
        ),
        pytest.param(
            compose_to_b(
                to=(
                    "Alice Liddell <alice@example.com>, Bob Builder "
                    "<bob@example.com>, Carol Danvers <carol@example.com>, "
                    "Dave Grohl <dave@example.com>, Eve Polastri "
                    "<eve@example.com>",
                )
            ),
            "From: <integ@example.com>\r\n"
            'To: "Alice Liddell" <alice@example.com>, "Bob Builder" '
            "<bob@example.com>,\r\n"
            ' "Carol Danvers" <carol@example.com>, "Dave Grohl" '
            "<dave@example.com>,\r\n"
            ' "Eve Polastri" <eve@example.com>\r\n'
            f"Subject: x\r\n{SAID_HI}",
            id="a-long-recipient-list-folds",
        ),
        pytest.param(
            compose_to_b(bcc=("c@example.com",)),
            f"{TO_B}Bcc: <c@example.com>\r\nSubject: x\r\n{SAID_HI}",
            id="bcc",
        ),
        pytest.param(
            compose_to_b(body="Größe: 10 € und mehr Text hier"),
            f"{PLAIN}Content-Transfer-Encoding: base64\r\n\r\n"
            "R3LDtsOfZTogMTAg4oKsIHVuZCBtZWhyIFRleHQgaGllcg==\r\n",
            id="a-body-whose-escapes-outweigh-base64",
        ),
        pytest.param(
            compose_to_b(body="会議の議事録と次のステップ"),
            f"{PLAIN}Content-Transfer-Encoding: base64\r\n\r\n"
            "5Lya6K2w44Gu6K2w5LqL6Yyy44Go5qyh44Gu44K544OG44OD44OX\r\n",
            id="cjk-body",
        ),
        pytest.param(
            compose_to_b(body="a" * 1200),
            f"{PLAIN}Content-Transfer-Encoding: quoted-printable\r\n\r\n"
            + ("a" * 75 + "=\r\n") * 15
            + "a" * 75,
            id="a-line-past-998-octets-gets-soft-breaks",
        ),
        pytest.param(
            compose_to_b(body=("key=value " * 10).strip()),
            f"{PLAIN}Content-Transfer-Encoding: quoted-printable\r\n\r\n"
            "key=3Dvalue key=3Dvalue key=3Dvalue key=3Dvalue key=3Dvalue "
            "key=3Dvalue key=\r\n"
            "=3Dvalue key=3Dvalue key=3Dvalue key=3Dvalue",
            id="an-escape-never-straddles-a-soft-break",
        ),
        pytest.param(
            compose_to_b(body="line with trailing  \nnext \n"),
            f"{PLAIN}Content-Transfer-Encoding: quoted-printable\r\n\r\n"
            "line with trailing =20\r\nnext=20",
            id="trailing-spaces-on-lines",
        ),
        pytest.param(
            compose_to_b(body="ends with a space "),
            f"{PLAIN}Content-Transfer-Encoding: quoted-printable\r\n\r\n"
            "ends with a space=20",
            id="a-body-ending-in-a-space",
        ),
        pytest.param(
            compose_to_b(body="é" * 50 + "x" * 60),
            f"{PLAIN}Content-Transfer-Encoding: base64\r\n\r\n"
            "w6nDqcOpw6nDqcOpw6nDqcOpw6nDqcOpw6nDqcOpw6nDqcOpw6nDqcOpw6nDqcOpw6nDqcOpw6nD\r\n"
            "qcOpw6nDqcOpw6nDqcOpw6nDqcOpw6nDqcOpw6nDqcOpw6nDqcOpw6nDqXh4eHh4eHh4eHh4eHh4\r\n"
            "eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eA==\r\n",
            id="a-long-mostly-high-body-wraps-base64",
        ),
        pytest.param(
            compose_to_b(sender="Alexander Hamilton Ünal <a@example.com>"),
            "From: =?utf-8?Q?Alexander_Hamilton_=C3=9Cnal?= <a@example.com>\r\n"
            f"To: <b@example.com>\r\nSubject: x\r\n{SAID_HI}",
            id="a-mostly-ascii-display-name-is-q-encoded",
        ),
        pytest.param(
            compose_to_b(
                subject="Café au lait with croissants and a long list of "
                "pastries for everyone in the office today"
            ),
            f"{TO_B}"
            "Subject: =?utf-8?Q?"
            "Caf=C3=A9_au_lait_with_croissants_and_a_long_list_of_pa?=\r\n"
            f" =?utf-8?Q?stries_for_everyone_in_the_office_today?=\r\n{SAID_HI}",
            id="a-long-q-subject-splits-into-words",
        ),
        pytest.param(
            compose_to_b(body="a" * 1000 + "\nshort"),
            f"{PLAIN}Content-Transfer-Encoding: quoted-printable\r\n\r\n"
            + ("a" * 75 + "=\r\n") * 13
            + "a" * 25
            + "\r\nshort",
            id="one-long-line-among-short-ones",
        ),
        pytest.param(
            compose_to_b(body="one\rtwo\r\nthree"),
            f"{PLAIN}Content-Transfer-Encoding: 7bit\r\n\r\none\rtwo\r\nthree",
            id="a-bare-carriage-return-stays-7bit",
        ),
        pytest.param(
            compose_to_b(body="one \r\ntwo"),
            f"{PLAIN}Content-Transfer-Encoding: quoted-printable\r\n\r\n"
            "one=20\r\ntwo",
            id="a-trailing-space-before-crlf",
        ),
        pytest.param(
            compose_to_b(body="x" * 74 + "== end"),
            f"{PLAIN}Content-Transfer-Encoding: quoted-printable\r\n\r\n"
            + "x" * 74
            + "=\r\n=3D=3D end",
            id="an-escape-that-would-cross-the-limit-moves-down",
        ),
        pytest.param(
            compose_to_b(
                body="see attached",
                attachments=(
                    Attachment(
                        "résumé.txt",
                        "text/plain",
                        "the résumé text\n".encode(),
                    ),
                    Attachment(
                        "données.bin",
                        "application/octet-stream",
                        b"\x00\x01\xff\xfe binary",
                    ),
                ),
            ),
            f"{TO_B}Subject: x\r\nMIME-Version: 1.0\r\n"
            'Content-Type: multipart/mixed;\r\n boundary="BOUNDARY"\r\n\r\n'
            "\r\n--BOUNDARY\r\n"
            'Content-Type: text/plain; charset="utf-8"\r\n'
            "Content-Transfer-Encoding: 7bit\r\n\r\nsee attached\r\n"
            "--BOUNDARY\r\nContent-Type: text/plain\r\n"
            "Content-Disposition: attachment; "
            "filename*=UTF-8''r%C3%A9sum%C3%A9.txt\r\n"
            "Content-Transfer-Encoding: base64\r\n\r\n"
            "dGhlIHLDqXN1bcOpIHRleHQK\r\n\r\n"
            "--BOUNDARY\r\nContent-Type: application/octet-stream\r\n"
            "Content-Disposition: attachment; "
            "filename*=UTF-8''donn%C3%A9es.bin\r\n"
            "Content-Transfer-Encoding: base64\r\n\r\n"
            "AAH//iBiaW5hcnk=\r\n\r\n--BOUNDARY--\r\n",
            id="non-ascii-attachment-names-use-rfc-2231",
        ),
    ],
)
def test_build_matches_himalaya_compose(compose, expected):
    text = stable(build(compose))
    boundary = re.search(r'boundary="([^"]+)"', text)
    if boundary is not None:
        text = text.replace(boundary.group(1), "BOUNDARY")
    assert text == expected


@pytest.mark.parametrize("value", ["Alice", "a@x, Bob"])
def test_an_address_without_an_email_is_refused(value):
    # The real himalaya's words: "Address `Alice` has no email".
    with pytest.raises(ValueError, match=f"Address `{value}` has no email"):
        parse_mailboxes(value)


def test_a_reply_keeps_an_explicit_subject():
    text = stable(
        build(
            Compose(sender="me@x", subject="Different", body="ack"),
            Source(message=ORIGINAL, mode="reply"),
        )
    )
    assert "Subject: Different\r\n" in text


def test_a_reply_to_a_message_with_no_one_to_answer_has_no_to():
    original = {**ORIGINAL, "from": {"name": "", "email": ""}, "reply_to": []}
    text = stable(
        build(
            Compose(sender="me@x", body="ack"),
            Source(message=original, mode="reply"),
        )
    )
    assert "\r\nTo:" not in text


def test_a_source_without_a_message_id_threads_nothing():
    original = {**ORIGINAL, "message_id": ""}
    text = stable(
        build(
            Compose(sender="me@x", body="ack"),
            Source(message=original, mode="reply"),
        )
    )
    assert "In-Reply-To" not in text
    assert "References" not in text


@pytest.mark.asyncio
async def test_read_body_takes_the_file_before_stdin():
    stdin = async_bytes(b"from stdin")
    assert await read_body(FlagView({}), stdin, "from the file") == (
        "from the file"
    )
    assert await read_body(FlagView({"body": "inline"}), stdin, "f") == (
        "inline"
    )
    assert await read_body(FlagView({}), stdin, None) == "from stdin"
    assert await read_body(FlagView({}), None, None) == ""


def test_a_decoded_name_cannot_break_a_header_line():
    raw = build(
        Compose(
            sender="me@x", to=("=?UTF-8?B?QQ0KQmNjOiB4QHk=?= <a@b>",), body="x"
        )
    )
    assert b'To: "ABcc: x@y" <a@b>\r\n' in raw


def test_a_message_holds_text():
    # A byte that is not UTF-8 goes in as U+FFFD, in each field.
    raw = build(
        Compose(
            sender="A\udcff <a@x.y>",
            to=("T\udcff <t@x.y>",),
            subject="s\udcff",
            body="b\udcff\n",
            signature="g\udcff",
            attachments=(
                Attachment(
                    filename="n\udcff.txt",
                    content_type="text/plain",
                    data=b"\xff",
                ),
            ),
        )
    )
    message = message_from_bytes(raw, policy=default)
    assert message["From"] == "A\ufffd <a@x.y>"
    assert message["To"] == "T\ufffd <t@x.y>"
    assert message["Subject"] == "s\ufffd"
    text, attached = message.iter_parts()
    assert text.get_content().splitlines()[0] == "b\ufffd"
    assert "g\ufffd" in text.get_content()
    assert attached.get_filename() == "n\ufffd.txt"
    assert attached.get_content().encode("utf-8", "surrogateescape")

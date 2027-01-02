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

import pytest

from mirage.core.openapi.media import (
    answer_text,
    body_kind,
    multipart_body,
    sent_type,
    type_of_file,
)
from mirage.core.openapi.types import OpenAPIPart


@pytest.mark.parametrize(
    "media, kind",
    [
        (None, None),
        ("application/json", "json"),
        ("Application/JSON; charset=utf-8", "json"),
        ("application/vnd.api+json", "json"),
        ("text/json", "json"),
        ("application/x-www-form-urlencoded", "form"),
        ("multipart/form-data", "multipart"),
        ("text/plain", "raw"),
        ("*/*", "raw"),
    ],
)
def test_a_media_type_says_how_its_body_is_sent(media, kind):
    assert body_kind(media) == kind


@pytest.mark.parametrize(
    "media, sent",
    [
        ("image/png", "image/png"),
        ("text/plain; charset=utf-8", "text/plain; charset=utf-8"),
        ("image/*", "application/octet-stream"),
        ("*/*", "application/octet-stream"),
    ],
)
def test_a_media_range_is_sent_as_octet_stream(media, sent):
    assert sent_type(media) == sent


@pytest.mark.parametrize(
    "media, body, text",
    [
        ("application/pdf", b"%PDF-1.4\n", None),
        ("Image/PNG; q=1", b"text", None),
        ("font/woff2", b"text", None),
        ("image/png", b"", ""),
        ("image/svg+xml", b"<svg/>\n", "<svg/>"),
        ("text/csv", b"a,b\n", "a,b"),
        ("application/octet-stream", b"text", "text"),
        ("", b"%PDF-1.4", "%PDF-1.4"),
    ],
)
def test_an_answer_is_text_unless_its_type_or_bytes_say_a_file(
    media, body, text
):
    assert answer_text(media, body) == text


@pytest.mark.parametrize(
    "head, media",
    [
        (b"\x89PNG\r\n", "image/png"),
        (b"\xff\xd8\xff\xe0", "image/jpeg"),
        (b"GIF89a", "image/gif"),
        (b"RIFF\n\x00\xff\x00WEBPVP8 ", "image/webp"),
        (b"%PDF-1.7", "application/pdf"),
        (b"RIFF\n\x00\xff\x00WAVE", "application/octet-stream"),
        (b" %PDF-1.7", "application/octet-stream"),
        (b"", "application/octet-stream"),
    ],
)
def test_a_file_is_named_by_what_it_begins_with(head, media):
    assert type_of_file(head) == media


def test_a_multipart_body_quotes_names_and_types_each_part():
    body = multipart_body(
        (
            OpenAPIPart("title", b"T"),
            OpenAPIPart('fi"le', b"\x00\x01", 'a\r\n"b.bin', "image/png"),
        ),
        "B",
    )
    assert body == (
        b"--B\r\n"
        b'Content-Disposition: form-data; name="title"\r\n'
        b"\r\n"
        b"T\r\n"
        b"--B\r\n"
        b'Content-Disposition: form-data; name="fi%22le"; '
        b'filename="a%0D%0A%22b.bin"\r\n'
        b"Content-Type: image/png\r\n"
        b"\r\n"
        b"\x00\x01\r\n"
        b"--B--\r\n"
    )


def test_an_empty_multipart_body_is_only_its_closing_delimiter():
    assert multipart_body((), "B") == b"--B--\r\n"

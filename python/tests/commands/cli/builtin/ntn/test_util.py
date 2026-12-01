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

from mirage.commands.cli.builtin.ntn.util import (
    content_or_stdin,
    first_text,
    parse_json_text,
    property_cell,
    rust_debug,
    upload_output,
)
from mirage.commands.errors import UsageError


async def piped(data: bytes):
    yield data


@pytest.mark.asyncio
async def test_markdown_comes_from_the_flag_then_the_pipe():
    assert await content_or_stdin("# inline", piped(b"piped")) == "# inline"
    assert await content_or_stdin(None, piped(b"# piped")) == "# piped"
    with pytest.raises(UsageError, match="--content or on stdin"):
        await content_or_stdin(None, None)


def test_an_upload_row_leaves_an_absent_value_empty():
    upload = {"id": "u1", "filename": "a.txt", "status": "pending"}
    assert upload_output(upload, False) == b"u1\ta.txt\tpending\t\t\t\t\n"
    assert upload_output(upload, True) == (
        b'{\n  "filename": "a.txt",\n  "id": "u1",\n  "status": "pending"\n}\n'
    )


@pytest.mark.parametrize(
    "text,quoted",
    [
        ('say "hi"', '"say \\"hi\\""'),
        ("a\\b", '"a\\\\b"'),
        ("one\ntwo\r\tthree", '"one\\ntwo\\r\\tthree"'),
        ("bell\x07del\x7f", '"bell\\u{7}del\\u{7f}"'),
        ("café", '"café"'),
    ],
    ids=["quote", "backslash", "breaks-and-tab", "controls", "non-ascii"],
)
def test_rust_debug_escapes_as_rust_does(text, quoted):
    assert rust_debug(text) == quoted


def test_first_text_refuses_a_missing_operand():
    assert first_text(["a", "b"], "page id") == "a"
    with pytest.raises(UsageError, match="page id is required"):
        first_text([], "page id")


@pytest.mark.parametrize(
    "prop,cell",
    [
        ({"type": "title", "title": [{"plain_text": "Hi"}]}, "Hi"),
        ({"type": "checkbox", "checkbox": True}, "✓"),
        ({"type": "checkbox", "checkbox": False}, ""),
        ({"type": "number", "number": 3.0}, "3"),
        ({"type": "number", "number": 2.5}, "2.5"),
        ({"type": "number", "number": None}, ""),
        ({"type": "number", "number": True}, ""),
        ({"type": "select", "select": {"name": "Done"}}, "Done"),
        ({"type": "status", "status": None}, ""),
        (
            {
                "type": "multi_select",
                "multi_select": [{"name": "a"}, {"name": "b"}],
            },
            "a, b",
        ),
        ({"type": "people", "people": None}, ""),
        ({"type": "date", "date": {"start": "2026-02-03"}}, "2026-02-03"),
        ({"type": "date", "date": None}, ""),
        ({"type": "url", "url": "https://x.example"}, "https://x.example"),
        ({"type": "email", "email": None}, ""),
        ({"type": "formula", "formula": False}, ""),
        ({"type": "unique_id", "unique_id": 7}, "7"),
        ("not a property", ""),
    ],
    ids=lambda value: repr(value)[:40],
)
def test_property_cell_renders_each_kind(prop, cell):
    assert property_cell(prop) == cell


def test_parse_json_text_wants_an_object():
    assert parse_json_text("", "--properties") == {}
    assert parse_json_text('{"a": 1}', "--properties") == {"a": 1}
    with pytest.raises(UsageError, match="--properties must be valid JSON"):
        parse_json_text("{", "--properties")
    with pytest.raises(UsageError, match="--properties must be a JSON object"):
        parse_json_text("[1]", "--properties")

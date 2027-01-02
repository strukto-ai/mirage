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
import logging

import pytest

from mirage.core.api.errors import (
    error_body,
    header_secrets,
    without_secrets,
)


def test_error_body_reads_a_json_object_and_nothing_else(caplog):
    assert error_body('{"error": "gone"}') == {"error": "gone"}
    assert error_body("[1]") == {}
    with caplog.at_level(logging.DEBUG, logger="mirage.core.api.errors"):
        assert error_body("<html>s3cret</html>") == {}
        assert error_body("[" * 100_000) == {}
    assert [(r.levelno, r.getMessage()) for r in caplog.records] == [
        (logging.DEBUG, "an error body is not JSON")
    ] * 2


@pytest.mark.parametrize(
    "text",
    [
        'no a/b+c="d" here',
        "no a%2Fb%2Bc%3D%22d%22 here",
        "no a%2fb%2bc%3d%22d%22 here",
        r"no a\/b+c=\"d\" here",
        r"no a/b\u002bc\u003D\u0022d\u0022 here",
    ],
    ids=["as it is", "percent", "lower percent", "as PHP", "as Java"],
)
def test_masks_a_credential_however_it_is_written(text):
    assert without_secrets(text, ['a/b+c="d"']) == "no *** here"


def test_masks_each_character_json_has_a_short_escape_for():
    secret = 'a\b\f\n\r\t"/\\z'
    said = json.dumps({"no": secret})
    assert without_secrets(said, [secret]) == '{"no": "***"}'
    assert without_secrets(f"no {secret}", [secret]) == "no ***"


def test_masks_one_that_holds_another_whole_and_nothing_for_none():
    said = "Bearer abc, abc, ab"
    assert without_secrets(said, ["abc", "Bearer abc", ""]) == "***, ***, ab"
    assert without_secrets(".* é", [".*", "é"]) == "*** ***"
    assert without_secrets("as it was", [""]) == "as it was"


def test_takes_the_value_of_a_header_for_a_credential_by_its_name():
    headers = {
        "authorization": "Bearer one",
        "X-Service-Key": "two",
        "x-auth-token": "three four",
        "Cookie": "sid=five",
        "Notion-Version": "2026-03-11",
        "Accept": "text/plain",
    }
    assert header_secrets(headers) == (
        "Bearer one",
        "one",
        "two",
        "three four",
        "sid=five",
    )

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
import json
from unittest.mock import patch

import pytest

from mirage.core.hf_hub.client import hub_for
from mirage.core.hf_hub.commit import (
    Addition,
    LfsRequiredError,
    UploadInfo,
    commit,
    commit_url,
    payload,
    preupload,
)
from mirage.core.hf_hub.constants import COMMIT_CHUNK
from mirage.core.hf_hub.transport import HfHubError


@pytest.fixture
def mock_post():
    with patch("mirage.core.hf_hub.commit.hub_post") as mock:
        yield mock


@pytest.fixture
def mock_ndjson():
    with patch(
        "mirage.core.hf_hub.commit.hub_post_ndjson", return_value={}
    ) as mock:
        yield mock


def _lines(raw: bytes):
    return [json.loads(line) for line in raw.splitlines()]


def test_commit_url_defaults_to_main(client):
    assert commit_url(client).endswith("/api/models/acme/widget/commit/main")


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "revision,segment", [("dev", "dev"), ("feature/foo", "feature%2Ffoo")]
)
async def test_preupload_and_commit_use_the_same_revision(
    client, mock_post, mock_ndjson, revision, segment
):
    repo = hub_for(client.account, "acme/widget", "dataset", revision)
    mock_post.return_value = {
        "files": [
            {"path": "a.txt", "uploadMode": "regular", "shouldIgnore": False}
        ]
    }
    await commit(repo, additions=[Addition("a.txt", b"hi")], create_pr=True)
    assert mock_post.await_args.args[3] == {"create_pr": "1"}
    assert mock_ndjson.await_args.args[3] == {"create_pr": "1"}
    base = f"{repo.endpoint}/api/datasets/acme/widget"
    assert mock_post.await_args.args[1] == f"{base}/preupload/{segment}"
    assert mock_ndjson.await_args.args[1] == f"{base}/commit/{segment}"


def test_payload_puts_the_header_first():
    lines = _lines(payload([], [], "msg", "body"))
    assert lines[0] == {
        "key": "header",
        "value": {"summary": "msg", "description": "body"},
    }


def test_payload_base64_encodes_a_file():
    lines = _lines(payload([Addition("a.txt", b"hi")], [], "m"))
    assert lines[1]["key"] == "file"
    assert lines[1]["value"]["encoding"] == "base64"
    assert base64.b64decode(lines[1]["value"]["content"]) == b"hi"
    assert lines[1]["value"]["path"] == "a.txt"


def test_payload_spells_a_deletion_as_a_deleted_file():
    lines = _lines(payload([], ["a.txt"], "m"))
    assert lines[1] == {"key": "deletedFile", "value": {"path": "a.txt"}}


def test_payload_is_newline_delimited():
    raw = payload([Addition("a", b"x")], ["b"], "m")
    assert raw.endswith(b"\n")
    assert len(raw.splitlines()) == 3


@pytest.mark.asyncio
async def test_preupload_sends_a_sample_not_the_content(mock_post, client):
    mock_post.return_value = {
        "files": [
            {"path": "a.txt", "uploadMode": "regular", "shouldIgnore": False}
        ]
    }
    modes = await preupload(client, [Addition("a.txt", b"x" * 2000)])
    body = mock_post.await_args.args[2]
    sample = base64.b64decode(body["files"][0]["sample"])
    assert len(sample) == 512
    assert body["files"][0]["size"] == 2000
    assert modes == {"a.txt": UploadInfo("regular", None, False)}


@pytest.mark.asyncio
async def test_preupload_asks_nothing_for_no_additions(mock_post, client):
    assert await preupload(client, []) == {}
    mock_post.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "reply",
    [
        None,
        {"files": {}},
        {"files": []},
        {"files": [None]},
        {"files": [{"path": "a", "shouldIgnore": False}]},
        {"files": [{"path": "a", "uploadMode": "regular"}]},
        {
            "files": [
                {"path": "a", "uploadMode": "regular", "shouldIgnore": "false"}
            ]
        },
    ],
)
async def test_invalid_preupload_never_commits(
    mock_post, mock_ndjson, client, reply
):
    mock_post.return_value = reply
    with pytest.raises(HfHubError, match="preupload"):
        await commit(
            client, additions=[Addition("a", b"hi")], deletions=["old"]
        )
    mock_ndjson.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize("extra", ["a", "unrequested"])
async def test_preupload_rejects_duplicate_or_unrequested_paths(
    mock_post, mock_ndjson, client, extra
):
    mock_post.return_value = {
        "files": [
            {"path": path, "uploadMode": "regular", "shouldIgnore": False}
            for path in ("a", extra)
        ]
    }
    with pytest.raises(HfHubError, match="invalid preupload file"):
        await commit(client, additions=[Addition("a", b"hi")])
    mock_ndjson.assert_not_awaited()


@pytest.mark.asyncio
async def test_skip_ignored_xet_file(mock_post, mock_ndjson, client):
    mock_post.return_value = {
        "files": [
            {
                "path": "a",
                "uploadMode": "xet",
                "shouldIgnore": True,
                "oid": None,
            }
        ]
    }
    assert await commit(client, additions=[Addition("a", b"hi")]) is None
    mock_ndjson.assert_not_awaited()


@pytest.mark.asyncio
async def test_commit_refuses_a_file_the_hub_wants_via_lfs(
    mock_post, mock_ndjson, client
):
    """Committing it anyway would reference content the Hub never
    received: the file would appear in the tree and every read fail."""
    mock_post.return_value = {
        "files": [
            {"path": "big.bin", "uploadMode": "lfs", "shouldIgnore": False}
        ]
    }
    with pytest.raises(LfsRequiredError):
        await commit(client, additions=[Addition("big.bin", b"x")])
    mock_ndjson.assert_not_awaited()


@pytest.mark.asyncio
async def test_commit_posts_ndjson_for_a_regular_file(
    mock_post, mock_ndjson, client
):
    mock_post.return_value = {
        "files": [
            {"path": "a.txt", "uploadMode": "regular", "shouldIgnore": False}
        ]
    }
    mock_ndjson.return_value = {"commitOid": "abc"}
    result = await commit(client, additions=[Addition("a.txt", b"hi")])
    assert result == {"commitOid": "abc"}
    assert mock_post.await_args.args[3] is None
    assert mock_ndjson.await_args.args[3] is None


@pytest.mark.asyncio
@pytest.mark.parametrize("create_pr", [False, True])
async def test_delete_only_commit_skips_preupload(
    mock_post, mock_ndjson, client, create_pr
):
    await commit(client, deletions=["a.txt"], create_pr=create_pr)
    assert mock_ndjson.await_args.args[3] == (
        {"create_pr": "1"} if create_pr else None
    )
    mock_post.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "mode,data,oid",
    [
        ("regular", b"hi", "32f95c0d1244a78b2be1bab8de17906fabb2c4a8"),
        (
            "lfs",
            b"hi",
            "8f434346648f6b96df89dda901c5176b10a6d83961dd3c1ac88b59b2dc327aa4",
        ),
        ("lfs", b"", "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391"),
        (
            "regular",
            b"\x00\xff" + b"x" * 600,
            "e3e299f367bb91e875a9717da73dc05badb1fe7e",
        ),
    ],
)
async def test_unchanged_content_skips_commit(
    mock_post, mock_ndjson, client, mode, data, oid
):
    mock_post.return_value = {
        "files": [
            {
                "path": "same",
                "uploadMode": mode,
                "shouldIgnore": False,
                "oid": oid,
            }
        ]
    }
    assert await commit(client, additions=[Addition("same", data)]) is None
    mock_ndjson.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "paths,expected",
    [
        (
            ("same", "changed", "new", "ignored"),
            [
                ("file", "changed"),
                ("file", "new"),
                ("deletedFile", "obsolete"),
            ],
        ),
        (("same",), [("deletedFile", "obsolete")]),
    ],
)
async def test_commit_keeps_only_changed_operations(
    mock_post, mock_ndjson, client, paths, expected
):
    files = [
        {
            "path": "same",
            "uploadMode": "regular",
            "shouldIgnore": False,
            "oid": "32f95c0d1244a78b2be1bab8de17906fabb2c4a8",
        },
        {
            "path": "changed",
            "uploadMode": "regular",
            "shouldIgnore": False,
            "oid": "old",
        },
        {"path": "new", "uploadMode": "regular", "shouldIgnore": False},
        {"path": "ignored", "uploadMode": "lfs", "shouldIgnore": True},
    ]
    mock_post.return_value = {
        "files": [row for row in files if row["path"] in paths]
    }
    await commit(
        client,
        additions=[Addition(path, b"hi") for path in paths],
        deletions=["obsolete"],
    )
    operations = _lines(mock_ndjson.await_args.args[2])[1:]
    assert [(op["key"], op["value"]["path"]) for op in operations] == expected


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "path,content",
    [
        (".gitignore", "# µ\n" + "*.bin\n" * 100),
        (".gitignore", ""),
        ("sub/.gitignore", "*"),
    ],
)
async def test_preupload_sends_root_gitignore_with_every_chunk(
    mock_post, client, path, content
):
    additions = [Addition(f"part-{i}", b"x") for i in range(COMMIT_CHUNK)]
    additions.append(Addition(path, content.encode()))
    mock_post.side_effect = [
        {
            "files": [
                {
                    "path": a.path,
                    "uploadMode": "regular",
                    "shouldIgnore": False,
                }
                for a in chunk
            ]
        }
        for chunk in (additions[:-1], additions[-1:])
    ]
    await preupload(client, additions)
    assert mock_post.await_count == 2
    for call in mock_post.await_args_list:
        body = call.args[2]
        if path == ".gitignore":
            assert body["gitIgnore"] == content
        else:
            assert "gitIgnore" not in body

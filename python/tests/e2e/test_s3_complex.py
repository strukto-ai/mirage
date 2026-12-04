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

from unittest.mock import patch

import pytest

from mirage.commands.builtin.generic_bind import generic
from mirage.commands.config import Context
from mirage.context import reset_caller, set_mount_gate
from mirage.types import MountMode, PathSpec
from mirage.utils.key_prefix import mount_key
from mirage.vfs.ram import RAMVFS
from mirage.vfs.s3 import S3VFS, S3Config
from mirage.workspace import Workspace
from tests.e2e.s3_mock import S3_SESSION
from tests.fixtures.backend_env import MockAsyncSession
from tests.fixtures.mount_commands import command_files

s3_cat = generic("cat").fn


def _s3_objects() -> dict[str, bytes]:
    return {
        "data/example.json": b'{"company": "Strukto"}\n',
        "data/example.jsonl": (
            b'{"type": "user", "text": "open the mirage docs"}\n'
            b'{"type": "assistant", "text": "done"}\n'
        ),
        "reports/summary.txt": b"alpha report\nbeta report\n",
        "archive/2026/q1/deep.txt": b"deep archive\n",
    }


@pytest.fixture
def backend():
    config = S3Config(
        bucket="test-bucket",
        region="us-east-1",
        aws_access_key_id="fake",
        aws_secret_access_key="fake",
    )
    with patch(S3_SESSION, return_value=MockAsyncSession(_s3_objects())):
        yield S3VFS(config)


@pytest.fixture
def ws(backend):
    return Workspace(
        {
            "/s3/": (backend, MountMode.READ),
            "/tmp/": (RAMVFS(), MountMode.WRITE),
        },
        mode=MountMode.WRITE,
    )


@pytest.mark.asyncio
async def test_find_sort_lists_expected_s3_files(ws):
    io = await ws.shell("find /s3 -maxdepth 2 -type f | sort")
    assert (await io.stdout_str()).strip().splitlines() == [
        "/s3/data/example.json",
        "/s3/data/example.jsonl",
        "/s3/reports/summary.txt",
    ]


@pytest.mark.asyncio
async def test_file_report_through_redirect_chain(ws):
    io = await ws.shell(
        "echo '=== /s3/data/example.json ===' > /tmp/file_report.txt && "
        "file /s3/data/example.json >> /tmp/file_report.txt && "
        "echo >> /tmp/file_report.txt && "
        "echo '=== /s3/data/example.jsonl ===' >> /tmp/file_report.txt && "
        "file /s3/data/example.jsonl >> /tmp/file_report.txt && "
        "echo >> /tmp/file_report.txt && "
        "echo '=== /s3/reports/summary.txt ===' "
        ">> /tmp/file_report.txt && "
        "file /s3/reports/summary.txt >> /tmp/file_report.txt && "
        "echo >> /tmp/file_report.txt && "
        "cat /tmp/file_report.txt"
    )
    assert (await io.stdout_str()).strip().splitlines() == [
        "=== /s3/data/example.json ===",
        "/s3/data/example.json: JSON text data",
        "",
        "=== /s3/data/example.jsonl ===",
        "/s3/data/example.jsonl: New Line Delimited JSON text data",
        "",
        "=== /s3/reports/summary.txt ===",
        "/s3/reports/summary.txt: ASCII text",
    ]


@pytest.mark.asyncio
async def test_wc_report_through_redirect_chain(ws):
    io = await ws.shell(
        "echo -n '/s3/data/example.json ' > /tmp/size_report.txt && "
        "wc -c /s3/data/example.json >> /tmp/size_report.txt && "
        "echo -n '/s3/data/example.jsonl ' >> /tmp/size_report.txt && "
        "wc -c /s3/data/example.jsonl >> /tmp/size_report.txt && "
        "cat /tmp/size_report.txt"
    )
    objects = _s3_objects()
    json_size = len(objects["data/example.json"])
    jsonl_size = len(objects["data/example.jsonl"])
    assert (await io.stdout_str()).strip().splitlines() == [
        f"/s3/data/example.json {json_size} /s3/data/example.json",
        f"/s3/data/example.jsonl {jsonl_size} /s3/data/example.jsonl",
    ]


@pytest.mark.asyncio
async def test_grep_then_jq_with_and_or_list(ws):
    io = await ws.shell(
        "grep -l mirage /s3/data/example.jsonl "
        "> /tmp/search_report.txt && "
        "echo >> /tmp/search_report.txt && "
        "jq .company /s3/data/example.json >> /tmp/search_report.txt || "
        "echo missing > /tmp/search_report.txt; "
        "cat /tmp/search_report.txt"
    )
    assert (await io.stdout_str()).strip().splitlines() == [
        "/s3/data/example.jsonl",
        "",
        '"Strukto"',
    ]


async def _cat(backend: S3VFS, paths: list[PathSpec]):
    """cat on the mount at /s3, its output left as it streams."""
    ctx = Context(vfs=command_files(Workspace({"/s3/": backend})))
    token = set_mount_gate("/s3/", MountMode.READ)
    try:
        return await s3_cat(backend.accessor, paths, [], ctx)
    finally:
        reset_caller(token)


def _resolved(original: str) -> PathSpec:
    return PathSpec(
        vfs_path=mount_key(original, "/s3"),
        virtual=original,
        directory=original,
        resolved=True,
    )


@pytest.mark.asyncio
async def test_cat_multifile_prints_each_file_in_order(backend):
    """Multi-file cat on a streaming backend prints each file whole, in
    operand order, and leaves the cache to the dispatcher."""
    a = _resolved("/s3/reports/summary.txt")
    b = _resolved("/s3/archive/2026/q1/deep.txt")
    source, io = await _cat(backend, [a, b])

    combined = b"".join([chunk async for chunk in source])
    assert combined == b"alpha report\nbeta report\ndeep archive\n"


@pytest.mark.asyncio
async def test_cat_single_file_streams(backend):
    """The single-file path stays a stream so large files never
    materialize."""
    a = _resolved("/s3/reports/summary.txt")
    source, io = await _cat(backend, [a])
    assert not isinstance(source, bytes)

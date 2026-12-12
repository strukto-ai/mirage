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

import pytest

from mirage import MountMode, Workspace
from mirage.cache.file.config import CacheConfig
from mirage.cache.index import IndexCacheStore
from mirage.commands.cli.builtin.gws import GWS
from mirage.types import FileStat, FileType, ReadPolicy, ReadSpec
from mirage.utils.clock import ManualClock
from mirage.vfs.gdrive import GoogleDriveConfig, GoogleDriveVFS
from mirage.workspace.files import Files
from tests.fixtures.google_account import TOKEN

DOC = "application/vnd.google-apps.document"


def _make_gdrive_ops(google_account) -> tuple[Files, IndexCacheStore]:
    # The store to seed is the one the mount runs the driver under.
    vfs = GoogleDriveVFS(config=google_account.config(GoogleDriveConfig))
    ws = Workspace({"/gdrive/": vfs}, mode=MountMode.READ)
    return ws.vfs, ws.mount("/gdrive/").index_store


def _row(name: str, file_id: str, resource_type: str) -> FileStat:
    return FileStat(
        name=name,
        type=FileType.FILE,
        modified="2026-04-01T00:00:00Z",
        extra={"file_id": file_id, "resource_type": resource_type},
    )


@pytest.mark.asyncio
async def test_read_gdoc_via_filetype_cascade(google_account):
    made = await google_account.create("Report", DOC)
    ops, index = _make_gdrive_ops(google_account)
    await index.set_dir(
        "/gdrive/docs",
        [("report.gdoc.json", _row("report.gdoc.json", made, "gdrive/gdoc"))],
    )
    result = await ops.read("/gdrive/docs/report.gdoc.json")
    parsed = json.loads(result)
    assert parsed["documentId"] == made


@pytest.mark.asyncio
async def test_read_plain_file_falls_through(google_account):
    made = await google_account.upload("notes.txt", b"plain content")
    ops, index = _make_gdrive_ops(google_account)
    await index.set_dir(
        "/gdrive",
        [("notes.txt", _row("notes.txt", made, "gdrive/file"))],
    )
    # A cold read through the dispatcher fills the cache, so it asks for the
    # md5 its entry is stamped with, as a command's read does. The two go
    # out together, so the fake may meet them in either order.
    await google_account.run.record_requests()
    result = await ops.read("/gdrive/notes.txt")
    assert result == b"plain content"
    assert sorted(await google_account.log()) == [
        ("get", made),
        ("media", made),
    ]


@pytest.mark.asyncio
async def test_readdir(google_account):
    ops, index = _make_gdrive_ops(google_account)
    await index.set_dir(
        "/gdrive/docs",
        [
            (
                "report.gdoc.json",
                _row("report.gdoc.json", "doc123", "gdrive/gdoc"),
            )
        ],
    )
    await google_account.run.record_requests()
    result = await ops.readdir("/gdrive/docs")
    assert "/gdrive/docs/report.gdoc.json" in result
    assert await google_account.log() == []


@pytest.mark.asyncio
async def test_readable_views_refresh_with_cli_and_external_writes(
    google_account,
):
    account = google_account
    folder = await account.folder("team")
    await account.create("Memo", DOC, folder)
    sheet = await account.create(
        "Budget", "application/vnd.google-apps.spreadsheet", folder
    )
    url = f"/v4/spreadsheets/{sheet}"
    title = "Sam's #1"
    await account.run.call(
        "POST",
        url + ":batchUpdate",
        json={
            "requests": [{"addSheet": {"properties": {"title": title}}}],
        },
    )
    await account.run.call(
        "POST",
        url + "/values:batchUpdate",
        json={
            "valueInputOption": "RAW",
            "data": [
                {
                    "range": "'Sam''s #1'!A1",
                    "values": [["one\nline", "a,b"], [], [42]],
                }
            ],
        },
    )
    clock = ManualClock(start=1700000000)
    vfs = GoogleDriveVFS(
        account.config(GoogleDriveConfig, readable_views=True)
    )
    ws = Workspace(
        {"/gd": vfs},
        mode=MountMode.WRITE,
        cache=CacheConfig(),
        clock=clock,
        read=ReadSpec(policy=ReadPolicy.BOUNDED, ttl=1),
    )
    ws.register_cli(
        "gws", GWS, config={"access_token": TOKEN, "api_base": account.run.url}
    )

    async def out(command: str) -> str:
        result = await ws.shell(command)
        assert result.exit_code == 0, await result.stderr_str()
        return await result.stdout_str()

    try:
        await account.run.record_requests()
        assert await out("ls /gd/team") == (
            "Budget.gsheet\nBudget.gsheet.json\nMemo.gdoc.json\nMemo.gdoc.txt\n"
        )
        calls = await account.run.requests()
        assert calls and all("/drive/" in r for r in calls)
        await account.run.record_requests()
        read = f'cat "/gd/team/Budget.gsheet/{title}.jsonl"'
        content = '["one\\nline","a,b"]\n[]\n["42"]\n'
        assert await out(read) == content
        calls = await account.run.requests()
        assert len(calls) == 2 and "/values/" in calls[1]
        assert await account.run.params("GET", "/v4/spreadsheets/:id") == [
            {"fields": "sheets(properties(sheetId,title,sheetType))"}
        ]
        await account.run.record_requests()
        assert await out(read) == content
        assert await account.run.requests() == []
        first = "cat /gd/team/Budget.gsheet/Sheet1.jsonl"
        assert await out(first) == ""
        native = "cat /gd/team/Budget.gsheet.json"
        assert json.loads(await out(native))["spreadsheetId"] == sheet
        params = json.dumps(
            {
                "spreadsheetId": sheet,
                "range": "Sheet1!A1",
                "valueInputOption": "RAW",
            }
        )
        await out(
            f"gws sheets spreadsheets values update --params '{params}' "
            """--json '{"values":[["cli"]]}'"""
        )
        assert await out(first) == '["cli"]\n'
        assert '"formattedValue":"cli"' in await out(native)
        await account.run.call(
            "PUT",
            url + "/values/A1?valueInputOption=RAW",
            json={"values": [["other"]]},
        )
        assert await out(first) == '["cli"]\n'
        clock.advance(1.01)
        assert await out(first) == '["other"]\n'
        assert '"formattedValue":"other"' in await out(native)
        path = f"/gd/team/Budget.gsheet/{title}.jsonl"
        assert path in (await out("find /gd -type f")).splitlines()
        matches = await out("grep -rlw other /gd")
        assert "/gd/team/Budget.gsheet/Sheet1.jsonl" in matches.splitlines()
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_readable_view_collisions_and_mutations(google_account):
    account = google_account
    doc = await account.create("Report", DOC)
    await account.upload("Report.gdoc.txt", b"real")
    await account.create("Budget", "application/vnd.google-apps.spreadsheet")
    await account.run.call(
        "POST",
        f"/v1/documents/{doc}:batchUpdate",
        json={
            "requests": [
                {"insertText": {"location": {"index": 1}, "text": "view"}}
            ],
        },
    )
    vfs = GoogleDriveVFS(
        account.config(GoogleDriveConfig, readable_views=True)
    )
    ws = Workspace({"/gd": vfs}, mode=MountMode.WRITE)
    try:
        view = f"/gd/Report.gdoc__{doc}.txt"
        assert (
            await (await ws.shell("cat /gd/Report.gdoc.txt")).stdout_str()
            == "real"
        )
        assert await (await ws.shell(f"cat {view}")).stdout_str() == "view"
        for cmd in (
            f"rm {view}",
            f"echo x > {view}",
            f"mv {view} /gd/dst",
            f"mv /gd/Report.gdoc.txt {view}",
            f"cp {view} /gd/copy",
            "mkdir /gd/Budget.gsheet/bad",
            "rm -r /gd/Budget.gsheet",
            "touch /gd/Budget.gsheet/Sheet1.jsonl",
        ):
            assert (await ws.shell(cmd)).exit_code != 0, cmd
        assert await (await ws.shell(f"cat {view}")).stdout_str() == "view"
        assert (
            await (await ws.shell("ls /gd/Budget.gsheet")).stdout_str()
            == "Sheet1.jsonl\n"
        )
    finally:
        await ws.close()

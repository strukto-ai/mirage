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
from unittest.mock import AsyncMock, patch

import pytest

from mirage import RAMVFS, MountMode, Workspace
from mirage.commands.cli.builtin.gws import GWS, google_api_client
from mirage.commands.cli.builtin.gws.api import fill_path, run_gws_method
from mirage.commands.cli.builtin.gws.format import output_format, render
from mirage.commands.cli.builtin.gws.methods import GWS_METHODS
from mirage.commands.config import Context
from mirage.commands.errors import UsageError
from mirage.core.google.client import GoogleApiError
from mirage.core.google.config import GoogleConfig
from mirage.io.errors import MemoryExhausted
from mirage.io.memory import MemoryBudget, run_with_memory
from mirage.io.types import materialize
from mirage.policy import Action, Deny, Policy
from mirage.policy.types import CommandContext

METHODS = {(m.service, m.resource, m.method): m for m in GWS_METHODS}

GOOGLE = google_api_client(GoogleConfig(client_id="cid", refresh_token="rt"))


@pytest.mark.parametrize(
    ("data", "fmt", "expected"),
    [
        ({"files": []}, "csv", '{"files":[]}\n'),
        (
            {"appProperties": {"a: b": "v", "true": "s", "empty": {}}},
            "yaml",
            '\nappProperties:\n  a: b: "v"\n  empty:{}\n  true: "s"\n',
        ),
        ({"files": []}, "yaml", "\nfiles:[]\n"),
        ({"files": []}, "table", "files  \n\n"),
        ({"values": [["a", "b"], [1, 2]]}, "csv", "a,b\n1,2\n\n"),
        (
            {"values": [["a", "b"], [1, 2]]},
            "table",
            "    \n────\na, b\n1, 2\n\n",
        ),
        ({"items": ["one", "two"]}, "csv", "one\ntwo\n\n"),
    ],
)
def test_format_empty_and_nested_lists(data, fmt, expected):
    assert render(data, fmt).decode() == expected


@pytest.mark.asyncio
async def test_csv_uses_each_pages_own_fields_like_gws():
    pages = [
        {
            "files": [{"fileExtension": "txt", "id": "a"}],
            "nextPageToken": "next",
        },
        {"files": [{"id": "b"}]},
    ]
    with patch(
        "mirage.commands.cli.builtin.gws.api.google_get",
        new_callable=AsyncMock,
        side_effect=pages,
    ):
        out, io = await run_gws_method(
            METHODS[("drive", "files", "list")],
            GOOGLE,
            [],
            [],
            Context(
                flags={"page_all": True, "page_delay": "0", "format": "csv"}
            ),
        )
    assert io.exit_code == 0
    assert await materialize(out) == b"fileExtension,id\ntxt,a\n\nb\n\n"


def test_paged_formats_preserve_document_and_header_boundaries():
    assert render([{"id": "b"}], "table", paged=True, first=False) == b"b \n\n"
    assert (
        render({"files": []}, "yaml", paged=True, first=False)
        == b"---\n\nfiles:[]\n"
    )


def test_fill_path():
    path, query = fill_path(
        "/files/{fileId}/permissions",
        {
            "fileId": "f1",
            "pageSize": 5,
        },
    )
    assert path == "/files/f1/permissions"
    assert query == {"pageSize": 5}
    with pytest.raises(UsageError, match="path parameter fileId is missing"):
        fill_path("/files/{fileId}", {})


def test_fill_path_keeps_the_slashes_of_a_resource_name():
    path, query = fill_path(
        "/{+resourceName}/connections", {"resourceName": "people/me"}
    )
    assert path == "/people/me/connections"
    assert query == {}
    path, _ = fill_path("/{+resourceName}", {"resourceName": "people/c#1"})
    assert path == "/people/c%231"
    with pytest.raises(UsageError) as refused:
        fill_path("/{+resourceName}", {"resourceName": "people/../files"})
    assert str(refused.value) == (
        "Resource name must not contain path traversal ('..') "
        "segments: people/../files"
    )


@pytest.mark.asyncio
async def test_an_array_parameter_is_sent_once_per_value():
    method = METHODS[("people", "people", "getBatchGet")]
    params = {
        "resourceNames": ["people/c1", "people/c2"],
        "personFields": "names",
    }
    with patch(
        "mirage.commands.cli.builtin.gws.api.google_get",
        new_callable=AsyncMock,
        return_value={"responses": []},
    ) as get:
        await run_gws_method(
            method,
            GOOGLE,
            [],
            [],
            Context(flags={"params": json.dumps(params)}),
        )
    assert get.await_args.args[1].endswith(
        "/v1/people:batchGet"
        "?resourceNames=people%2Fc1&resourceNames=people%2Fc2"
    )
    assert get.await_args.kwargs["params"] == {"personFields": "names"}


@pytest.mark.asyncio
async def test_documents_get_hits_docs_api():
    method = METHODS[("docs", "documents", "get")]
    with patch(
        "mirage.commands.cli.builtin.gws.api.google_get",
        new_callable=AsyncMock,
        return_value={"documentId": "d1", "title": "T"},
    ) as get:
        out, io = await run_gws_method(
            method,
            GOOGLE,
            [],
            [],
            Context(flags={"params": '{"documentId": "d1"}'}),
        )
    assert io.exit_code == 0
    assert json.loads(await materialize(out)) == {
        "documentId": "d1",
        "title": "T",
    }
    assert get.await_args.args[1].endswith("/v1/documents/d1")


@pytest.mark.asyncio
async def test_files_list_follows_next_page_token_with_page_all():
    method = METHODS[("drive", "files", "list")]
    pages = [
        {"files": [{"id": "a"}], "nextPageToken": "t1"},
        {"files": [{"id": "b"}], "nextPageToken": "t2"},
        {"files": [{"id": "c"}]},
    ]
    with patch(
        "mirage.commands.cli.builtin.gws.api.google_get",
        new_callable=AsyncMock,
        side_effect=pages,
    ) as get:
        out, io = await run_gws_method(
            method,
            GOOGLE,
            [],
            [],
            Context(flags={"page_all": True, "page_delay": "0"}),
        )
    assert io.exit_code == 0
    assert get.await_count == 3
    tokens = [c.kwargs["params"].get("pageToken") for c in get.await_args_list]
    assert tokens == [None, "t1", "t2"]
    lines = (await materialize(out)).decode().splitlines()
    assert [json.loads(line)["files"][0]["id"] for line in lines] == [
        "a",
        "b",
        "c",
    ]


@pytest.mark.asyncio
async def test_single_page_output_is_pretty_json():
    method = METHODS[("drive", "files", "list")]
    with patch(
        "mirage.commands.cli.builtin.gws.api.google_get",
        new_callable=AsyncMock,
        return_value={"files": []},
    ):
        out, _io = await run_gws_method(method, GOOGLE, [], [], Context())
    assert await materialize(out) == b'{\n  "files": []\n}\n'


@pytest.mark.asyncio
async def test_page_limit_stops_early():
    method = METHODS[("drive", "files", "list")]
    pages = [
        {"files": [], "nextPageToken": "t1"},
        {"files": [], "nextPageToken": "t2"},
        {"files": []},
    ]
    with patch(
        "mirage.commands.cli.builtin.gws.api.google_get",
        new_callable=AsyncMock,
        side_effect=pages,
    ) as get:
        out, _io = await run_gws_method(
            method,
            GOOGLE,
            [],
            [],
            Context(
                flags={"page_all": True, "page_limit": "2", "page_delay": "0"}
            ),
        )
    assert get.await_count == 2
    assert len((await materialize(out)).decode().splitlines()) == 2


@pytest.mark.asyncio
@pytest.mark.parametrize("raw", ["x", "-1", "1.5", "١٢", "²"])
async def test_rejects_a_non_numeric_page_limit(raw):
    # Non-ASCII digits are rejected too, so the flag accepts exactly what
    # TypeScript's /^\d+$/ accepts.
    method = METHODS[("drive", "files", "list")]
    out, io = await run_gws_method(
        method, GOOGLE, [], [], Context(flags={"page_limit": raw})
    )
    assert io.exit_code == 3
    assert (
        json.loads(await materialize(out))["error"]["reason"]
        == "validationError"
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "raw", ["18446744073709551616", "100000000000000000000"]
)
async def test_page_delay_overflow_returns_validation_error(raw):
    out, io = await run_gws_method(
        METHODS[("drive", "files", "list")],
        GOOGLE,
        [],
        [],
        Context(flags={"page_delay": raw}),
    )
    assert io.exit_code == 3
    message = json.loads(await materialize(out))["error"]["message"]
    assert "--page-delay <MS>" in message
    assert "number too large" in message


@pytest.mark.asyncio
async def test_page_all_caps_at_ten_pages_by_default():
    pages = [{"files": [], "nextPageToken": str(i)} for i in range(1, 12)]
    with patch(
        "mirage.commands.cli.builtin.gws.api.google_get",
        new_callable=AsyncMock,
        side_effect=pages,
    ) as get:
        out, io = await run_gws_method(
            METHODS[("drive", "files", "list")],
            GOOGLE,
            [],
            [],
            Context(flags={"page_all": True, "page_delay": "0"}),
        )
    assert io.exit_code == 0
    assert get.await_count == 10
    assert len((await materialize(out)).splitlines()) == 10


@pytest.mark.asyncio
async def test_preview_does_not_create_a_file():
    with patch(
        "mirage.commands.cli.builtin.gws.api.google_request",
        new_callable=AsyncMock,
    ) as post:
        out, io = await run_gws_method(
            METHODS[("drive", "files", "create")],
            GOOGLE,
            [],
            [],
            Context(flags={"dry_run": True, "json": "{}"}),
        )
    assert io.exit_code == 0
    preview = json.loads(await materialize(out))
    assert preview["body"] == {}
    assert preview["method"] == "POST"
    assert preview["dry_run"] is True
    post.assert_not_called()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("fmt", "expected"),
    [
        (
            "csv",
            "id,name,owner,ts\n"
            '123,"Alpha, new","{""name"":""x""}",\n'
            "456,Beta,,true\n"
            "\n",
        ),
        (
            "yaml",
            "\n"
            "files:\n"
            "  - \n"
            '    id: "123"\n'
            '    name: "Alpha, new"\n'
            "    owner:\n"
            '      name: "x"\n'
            "  - \n"
            '    id: "456"\n'
            '    name: "Beta"\n'
            "    ts: true\n"
            'nextPageToken: "z"\n',
        ),
        (
            "table",
            "id   name        owner.name  ts  \n"
            "───  ──────────  ──────────  ────\n"
            "123  Alpha, new  x               \n"
            "456  Beta                    true\n"
            "\n",
        ),
    ],
)
async def test_list_formats_match_gws(fmt, expected):
    data = {
        "files": [
            {"name": "Alpha, new", "id": "123", "owner": {"name": "x"}},
            {"name": "Beta", "id": "456", "ts": True},
        ],
        "nextPageToken": "z",
    }
    with patch(
        "mirage.commands.cli.builtin.gws.api.google_get",
        new_callable=AsyncMock,
        return_value=data,
    ):
        out, io = await run_gws_method(
            METHODS[("drive", "files", "list")],
            GOOGLE,
            [],
            [],
            Context(flags={"format": fmt}),
        )
    assert io.exit_code == 0
    assert (await materialize(out)).decode() == expected


@pytest.mark.asyncio
@pytest.mark.parametrize(("name", "fmt"), [("YML", "yaml"), ("Csv", "csv")])
async def test_format_aliases_apply_to_previews(name, fmt):
    out, io = await run_gws_method(
        METHODS[("drive", "files", "list")],
        GOOGLE,
        [],
        [],
        Context(flags={"format": name, "dry_run": True}),
    )
    assert not await io.stderr_str()
    assert await materialize(out) == render(
        {
            "dry_run": True,
            "body": None,
            "method": "GET",
            "is_multipart_upload": False,
            "query_params": [],
            "url": "https://www.googleapis.com/drive/v3/files",
        },
        fmt,
    )


def test_format_warning_preserves_raw_bytes():
    fmt, io = output_format("\udcff")
    assert fmt == "json"
    assert io.stderr == (
        b"warning: unknown output format '\xff'; falling back to json "
        b"(valid options: json, table, yaml, csv)\n"
    )


@pytest.mark.asyncio
async def test_format_warning_precedes_validation_error():
    _, io = await run_gws_method(
        METHODS[("drive", "files", "list")],
        GOOGLE,
        [],
        [],
        Context(flags={"format": "BAD", "params": "notjson"}),
    )
    assert io.exit_code == 3
    assert await io.stderr_str() == (
        "warning: unknown output format 'bad'; falling back to json "
        "(valid options: json, table, yaml, csv)\n"
        "error[validation]: Invalid --params JSON: expected ident at line 1 column 2\n"
    )


@pytest.mark.asyncio
async def test_files_delete_outputs_nothing():
    method = METHODS[("drive", "files", "delete")]
    with patch(
        "mirage.commands.cli.builtin.gws.api.google_request",
        new_callable=AsyncMock,
    ) as delete:
        out, io = await run_gws_method(
            method,
            GOOGLE,
            [],
            [],
            Context(flags={"params": '{"fileId": "f1"}'}),
        )
    assert out is None
    assert io.exit_code == 0
    assert "/files/f1" in delete.await_args.args[2]


@pytest.mark.asyncio
async def test_files_create_requires_body():
    method = METHODS[("drive", "files", "create")]
    with pytest.raises(UsageError, match="--json is required"):
        await run_gws_method(method, GOOGLE, [], [], Context())


@pytest.mark.asyncio
async def test_malformed_json_flag_is_a_validation_error():
    method = METHODS[("drive", "files", "create")]
    out, io = await run_gws_method(
        method, GOOGLE, [], [], Context(flags={"json": "{not json"})
    )
    assert io.exit_code == 3
    assert json.loads(await materialize(out))["error"]["message"] == (
        "Invalid --json body: key must be a string at line 1 column 2"
    )


@pytest.mark.asyncio
async def test_permissions_create_posts_body():
    method = METHODS[("drive", "permissions", "create")]
    with patch(
        "mirage.commands.cli.builtin.gws.api.google_request",
        new_callable=AsyncMock,
        return_value={"id": "p1"},
    ) as post:
        out, _io = await run_gws_method(
            method,
            GOOGLE,
            [],
            [],
            Context(
                flags={
                    "params": '{"fileId": "f1"}',
                    "json": '{"role": "reader", "type": "anyone"}',
                }
            ),
        )
    assert json.loads(await materialize(out)) == {"id": "p1"}
    assert post.await_args.args[2].endswith("/files/f1/permissions")
    assert post.await_args.kwargs["json_body"] == {
        "role": "reader",
        "type": "anyone",
    }


@pytest.mark.asyncio
async def test_export_preview_encodes_id_and_sorts_query_without_a_workspace():
    flags = {
        "dry_run": True,
        "output": "test.pdf",
        "params": '{"fileId":"a-b","mimeType":"application/pdf","fields":"id"}',
    }
    out, io = await run_gws_method(
        METHODS[("drive", "files", "export")],
        GOOGLE,
        [],
        [],
        Context(flags=flags),
    )
    assert io.exit_code == 0
    preview = json.loads(await materialize(out))
    assert preview["url"].endswith("/files/a%2Db/export")
    assert preview["query_params"] == [
        ["fields", "id"],
        ["mimeType", "application/pdf"],
    ]
    flags["dry_run"] = False
    with pytest.raises(ValueError, match="gws download needs a workspace"):
        await run_gws_method(
            METHODS[("drive", "files", "export")],
            GOOGLE,
            [],
            [],
            Context(flags=flags),
        )


@pytest.mark.asyncio
async def test_an_export_requires_a_mime_type():
    out, io = await run_gws_method(
        METHODS[("drive", "files", "export")],
        GOOGLE,
        [],
        [],
        Context(flags={"params": '{"fileId":"f1"}'}),
    )
    assert io.exit_code == 3
    assert (
        json.loads(await materialize(out))["error"]["reason"]
        == "validationError"
    )


@pytest.mark.asyncio
async def test_files_list_stops_after_the_first_page_by_default():
    page = {"files": [], "nextPageToken": "second"}
    with patch(
        "mirage.commands.cli.builtin.gws.api.google_get",
        new_callable=AsyncMock,
        return_value=page,
    ) as get:
        out, io = await run_gws_method(
            METHODS[("drive", "files", "list")], GOOGLE, [], [], Context()
        )
    assert io.exit_code == 0
    assert json.loads(await materialize(out)) == page
    assert get.await_count == 1


@pytest.mark.asyncio
async def test_a_write_asking_for_media_is_still_sent():
    asked = {
        "params": '{"fileId": "f1", "alt": "media"}',
        "json": '{"name": "renamed.pdf"}',
    }
    with (
        patch(
            "mirage.commands.cli.builtin.gws.download.google_get_stream"
        ) as get_stream,
        patch(
            "mirage.commands.cli.builtin.gws.api.google_request",
            new_callable=AsyncMock,
            return_value={"id": "f1"},
        ) as sent,
    ):
        await run_gws_method(
            METHODS[("drive", "files", "update")],
            GOOGLE,
            [],
            [],
            Context(flags=asked),
        )
    get_stream.assert_not_called()
    assert sent.await_args.args[1] == "PATCH"
    assert sent.await_args.kwargs["json_body"] == {"name": "renamed.pdf"}


@pytest.mark.asyncio
@pytest.mark.parametrize("media", [True, False])
async def test_download_streams_to_the_workspace_and_closes(media):
    events = []

    async def exported(tm, url, *, on_response):
        events.append(url)
        on_response({"content-type": "application/pdf"})
        try:
            yield b"%PDF"
            yield b"-1.4"
        finally:
            events.append("closed")

    flags = (
        {"params": '{"fileId":"f1","alt":"media"}'}
        if media
        else {
            "params": '{"fileId":"f1","mimeType":"application/pdf"}',
            "output": "custom.pdf",
        }
    )
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        with patch(
            "mirage.commands.cli.builtin.gws.download.google_get_stream",
            exported,
        ):
            out, io = await run_gws_method(
                METHODS[("drive", "files", "get" if media else "export")],
                GOOGLE,
                [],
                [],
                Context(vfs=ws.vfs, flags=flags),
            )
        assert io.exit_code == 0
        assert events[0].endswith(
            "/files/f1?alt=media"
            if media
            else "/files/f1/export?mimeType=application%2Fpdf"
        )
        assert events[1:] == ["closed"]
        name = "download.pdf" if media else "/custom.pdf"
        assert json.loads(await materialize(out)) == {
            "bytes": 8,
            "mimeType": "application/pdf",
            "saved_file": name,
            "status": "success",
        }
        assert await ws.vfs.read("/" + name.lstrip("/")) == b"%PDF-1.4"
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("mime", "data", "expected"),
    [
        (None, b'{"z":1}', b'{\n  "z": 1\n}\n'),
        ("application/json", b'{"z":1}', b'{\n  "z": 1\n}\n'),
        ("application/json", b"oops", b"oops\n"),
        ("application/json", b"", b""),
    ],
)
async def test_media_json_and_empty_responses_stay_on_stdout(
    mime, data, expected
):
    async def exported(tm, url, *, on_response):
        on_response({"content-type": mime} if mime else {})
        if data:
            yield data

    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        with patch(
            "mirage.commands.cli.builtin.gws.download.google_get_stream",
            exported,
        ):
            out, io = await run_gws_method(
                METHODS[("drive", "files", "get")],
                GOOGLE,
                [],
                [],
                Context(
                    vfs=ws.vfs,
                    flags={
                        "params": '{"fileId":"f","alt":"media"}',
                        "output": "unused.json",
                    },
                ),
            )
        assert io.exit_code == 0
        assert await materialize(out) == expected
        assert (await ws.shell("test ! -e /unused.json")).exit_code == 0
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("target", "code", "reason"),
    [
        ("missing/out.pdf", 5, "internalError"),
        ("bad\nfile", 3, "validationError"),
        ("same.pdf", 1, "notFound"),
    ],
)
async def test_download_errors_are_structured(target, code, reason):
    async def exported(tm, url, *, on_response):
        if code == 1:
            raise GoogleApiError("File not found", 404, "notFound")
        on_response({"content-type": "application/pdf"})
        yield b"%PDF"

    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        await ws.shell("echo keep > /same.pdf")
        with patch(
            "mirage.commands.cli.builtin.gws.download.google_get_stream",
            exported,
        ):
            out, io = await run_gws_method(
                METHODS[("drive", "files", "export")],
                GOOGLE,
                [],
                [],
                Context(
                    vfs=ws.vfs,
                    flags={
                        "params": '{"fileId":"f","mimeType":"application/pdf"}',
                        "output": target,
                    },
                ),
            )
        assert io.exit_code == code
        assert json.loads(await materialize(out))["error"]["reason"] == reason
        assert await ws.vfs.read("/same.pdf") == b"keep\n"
    finally:
        await ws.close()


SCOPED = google_api_client(
    GoogleConfig(client_id="cid", refresh_token="rt", folder_id="F1")
)


class DenyWrites(Policy):
    async def pre_command(self, ctx: CommandContext) -> Action | None:
        return Deny("read only") if ctx.write else None


EXPORT = (
    "gws drive files export --params "
    """'{"fileId":"f","mimeType":"application/pdf"}'"""
)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "args,detail",
    [
        ("--bad", "No service specified. Usage: office <service>"),
        ("typo", "Unknown service 'typo'. Known services: drive, sheets"),
        ("gmail send", "a similar subcommand exists: '+send'"),
        ("gmail +read --bad", "Usage: office +read [OPTIONS] --id <ID>"),
        ("gmail +read --id m --format bad", "possible values: text, json"),
        (
            "sheets +append --spreadsheet s --dry-run --values x --values y",
            "the argument '--values <VALUES>' cannot be used multiple times",
        ),
        (
            "docs +write --document d --text text stray --dry-run",
            "unexpected argument 'stray' found",
        ),
        (
            "drive files list --params '[]'",
            "Invalid --params JSON: expected a map",
        ),
    ],
)
async def test_validation_reports_the_same_error_on_both_streams(args, detail):
    ws = Workspace({})
    ws.register_cli("office", GWS, config={"access_token": "fixture"})
    try:
        result = await ws.shell(f"office {args}")
        assert result.exit_code == 3
        error = json.loads(await result.stdout_str())["error"]
        assert error["code"] == 400
        assert error["reason"] == "validationError"
        assert detail in error["message"]
        assert (
            await result.stderr_str()
            == f"error[validation]: {error['message']}\n"
        )
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "args",
    [
        """delete --params '{"fileId":"a"}' stray""",
        """delete --params '{"fileId":"a"}' --params '{"fileId":"b"}'""",
        """create --json '{}' --json '{}'""",
    ],
)
async def test_invalid_write_arguments_stop_before_dispatch(args):
    ws = Workspace({})
    ws.register_cli("gws", GWS, config={"access_token": "fixture"})
    try:
        with patch(
            "mirage.commands.cli.builtin.gws.api.google_request"
        ) as request:
            result = await ws.shell(f"gws drive files {args}")
        request.assert_not_called()
        assert result.exit_code == 3
        error = json.loads(await result.stdout_str())["error"]
        assert error["reason"] == "validationError"
        assert "Usage: gws files " in error["message"]
        assert (
            await result.stderr_str()
            == f"error[validation]: {error['message']}\n"
        )
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_read_only_command_policy_blocks_implicit_and_explicit_downloads():
    ws = Workspace(
        {"/": RAMVFS()}, mode=MountMode.WRITE, policies=[DenyWrites()]
    )
    ws.register_cli("gws", GWS, config={"access_token": "test"})
    media = """gws drive files get --params='{"alt":"media","fileId":"f"}'"""
    try:
        with (
            patch(
                "mirage.commands.cli.builtin.gws.download.google_get_stream"
            ) as stream,
            patch(
                "mirage.commands.cli.builtin.gws.api.google_get",
                new_callable=AsyncMock,
                return_value={},
            ) as get,
        ):
            for line in (
                EXPORT,
                EXPORT + " -o saved",
                media,
                media + " --output saved",
            ):
                result = await ws.shell(line)
                assert result.exit_code == 126
                assert "Permission denied" in await result.stderr_str()
            stream.assert_not_called()
            get.assert_not_called()
            assert (await ws.shell(EXPORT + " --dry-run")).exit_code == 0
            meta = (
                """gws drive files get --params '{"fileId":"f"}' -o unused"""
            )
            assert (await ws.shell(meta)).exit_code == 0
            get.assert_awaited_once()
            assert (await ws.shell("gws drive files list")).exit_code == 0
            assert (
                await ws.shell("gws drive files list --params bad")
            ).exit_code != 0
            assert get.await_count == 2
            stream.assert_not_called()
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("output", "link", "replacement"),
    [
        (" -o link", "/work/link", "/other/keep.pdf"),
        (" -o link", "/work/link", "/work/keep.pdf"),
        (" -o link/../keep.pdf", "/work/link", "/other/sub"),
        ("", "/work/download.pdf", "/other/keep.pdf"),
    ],
)
async def test_export_refuses_a_redirected_download(output, link, replacement):
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    ws.register_cli("gws", GWS, config={"access_token": "test"})

    async def exported(tm, url, *, on_response):
        await ws.vfs.unlink(link)
        await ws.vfs.symlink(link, replacement)
        on_response({"content-type": "application/pdf"})
        yield b"new"

    try:
        setup = await ws.shell(
            "mkdir -p /work/inner/sub /other/sub && cd /work"
            " && echo original > inside.pdf && echo keep > keep.pdf"
            " && echo outside > /other/keep.pdf"
        )
        assert setup.exit_code == 0
        await ws.vfs.symlink(
            link, "/work/inner/sub" if ".." in output else "/work/inside.pdf"
        )
        with patch(
            "mirage.commands.cli.builtin.gws.download.google_get_stream",
            exported,
        ):
            result = await ws.shell(EXPORT + output)
        assert result.exit_code == 5
        assert "Permission denied" in await result.stdout_str()
        assert await ws.vfs.read("/work/inside.pdf") == b"original\n"
        assert await ws.vfs.read("/work/keep.pdf") == b"keep\n"
        assert await ws.vfs.read("/other/keep.pdf") == b"outside\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_export_preserves_path_checks_and_follows_links_before_dotdot():
    data = b"new"

    async def exported(tm, url, *, on_response):
        on_response({"content-type": "application/pdf"})
        yield data

    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    ws.register_cli("gws", GWS, config={"access_token": "test"})
    try:
        setup = await ws.shell(
            "mkdir -p /work/sub/dir /else/dir && cd /work"
            " && ln -s /work/sub/dir link && ln -s /else/dir out"
            " && echo keep > saved"
        )
        assert setup.exit_code == 0
        with patch(
            "mirage.commands.cli.builtin.gws.download.google_get_stream",
            exported,
        ):
            for path in ("missing/../saved", "saved/", "''"):
                assert (await ws.shell(f"{EXPORT} -o {path}")).exit_code == 5
            assert (await ws.shell(f"{EXPORT} -o out/../saved")).exit_code == 3
            assert await ws.vfs.read("/work/saved") == b"keep\n"
            assert (await ws.shell("test ! -e /else/saved")).exit_code == 0
            result = await ws.shell(f"{EXPORT} -o link/../saved")
            assert result.exit_code == 0
            assert (
                json.loads(await result.stdout_str())["saved_file"]
                == "/work/sub/saved"
            )
            assert await ws.vfs.read("/work/sub/saved") == data
            assert await ws.vfs.read("/work/saved") == b"keep\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_injected_parent_declares_shared_drive_support():
    """An injected parent may name a Shared Drive folder, which Drive
    rejects from a client that has not sent supportsAllDrives."""
    method = METHODS[("drive", "files", "create")]
    with patch(
        "mirage.commands.cli.builtin.gws.api.google_request",
        new_callable=AsyncMock,
        return_value={"id": "f9"},
    ) as post:
        await run_gws_method(
            method, SCOPED, [], [], Context(flags={"json": '{"name": "n"}'})
        )
    assert post.await_args.kwargs["json_body"] == {
        "name": "n",
        "parents": ["F1"],
    }
    assert post.await_args.kwargs["params"] == {"supportsAllDrives": "true"}


@pytest.mark.asyncio
async def test_explicit_parents_stay_a_passthrough():
    """A caller who typed their own parents owns the query too, so
    nothing is injected into either half of the request."""
    method = METHODS[("drive", "files", "create")]
    with patch(
        "mirage.commands.cli.builtin.gws.api.google_request",
        new_callable=AsyncMock,
        return_value={"id": "f9"},
    ) as post:
        await run_gws_method(
            method,
            SCOPED,
            [],
            [],
            Context(flags={"json": '{"name": "n", "parents": ["OTHER"]}'}),
        )
    assert post.await_args.kwargs["json_body"] == {
        "name": "n",
        "parents": ["OTHER"],
    }
    assert "supportsAllDrives" not in post.await_args.kwargs["params"]


@pytest.mark.asyncio
async def test_relocation_declares_shared_drive_support():
    """The editor create has already happened by the time the move runs,
    so a move that fails on a Shared Drive scope strands the new file."""
    method = METHODS[("sheets", "spreadsheets", "create")]
    with patch(
        "mirage.commands.cli.builtin.gws.api.google_request",
        new_callable=AsyncMock,
        return_value={"spreadsheetId": "s1"},
    ):
        with patch(
            "mirage.commands.cli.builtin.gws.api.google_patch",
            new_callable=AsyncMock,
            return_value={"id": "s1"},
        ) as patch_call:
            await run_gws_method(
                method,
                SCOPED,
                [],
                [],
                Context(flags={"json": '{"properties": {"title": "T"}}'}),
            )
    assert patch_call.await_args.kwargs["params"] == {
        "addParents": "F1",
        "removeParents": "root",
        "supportsAllDrives": "true",
    }


@pytest.mark.asyncio
async def test_unscoped_install_places_nothing():
    method = METHODS[("sheets", "spreadsheets", "create")]
    with patch(
        "mirage.commands.cli.builtin.gws.api.google_request",
        new_callable=AsyncMock,
        return_value={"spreadsheetId": "s1"},
    ):
        with patch(
            "mirage.commands.cli.builtin.gws.api.google_patch",
            new_callable=AsyncMock,
        ) as patch_call:
            await run_gws_method(
                method,
                GOOGLE,
                [],
                [],
                Context(flags={"json": '{"properties": {"title": "T"}}'}),
            )
    patch_call.assert_not_awaited()


@pytest.mark.asyncio
async def test_an_explicitly_empty_parents_array_is_still_the_callers():
    """`parents: []` states a placement as much as `parents: ["root"]`
    does; reading it as absent would relocate the caller's file."""
    method = METHODS[("drive", "files", "create")]
    with patch(
        "mirage.commands.cli.builtin.gws.api.google_request",
        new_callable=AsyncMock,
        return_value={"id": "f9"},
    ) as post:
        await run_gws_method(
            method,
            SCOPED,
            [],
            [],
            Context(flags={"json": '{"name": "n", "parents": []}'}),
        )
    assert post.await_args.kwargs["json_body"] == {"name": "n", "parents": []}
    assert "supportsAllDrives" not in post.await_args.kwargs["params"]


def test_fill_path_percent_encodes_a_reserved_character():
    # A Google holiday calendar id carries "#", which opens a URL fragment:
    # unencoded, the request reached /calendars/en.usa and 404'd.
    path, query = fill_path(
        "/calendars/{calendarId}/events",
        {"calendarId": "en.usa#holiday@group.v.calendar.google.com"},
    )
    assert path == (
        "/calendars/en.usa%23holiday%40group.v.calendar.google.com/events"
    )
    assert query == {}


def test_fill_path_leaves_an_ordinary_id_addressable():
    path, _ = fill_path("/files/{fileId}", {"fileId": "1AbC-_dEf"})
    assert path == "/files/1AbC-_dEf"


@pytest.mark.asyncio
async def test_non_object_body_is_a_validation_error():
    out, io = await run_gws_method(
        METHODS[("drive", "files", "create")],
        GOOGLE,
        [],
        [],
        Context(flags={"json": "[1]"}),
    )
    assert io.exit_code == 3
    assert json.loads(await materialize(out))["error"]["message"] == (
        "Request body failed schema validation:\n- $: Expected object"
    )


@pytest.mark.asyncio
async def test_missing_path_parameter_is_a_validation_error():
    out, io = await run_gws_method(
        METHODS[("docs", "documents", "get")],
        GOOGLE,
        [],
        [],
        Context(flags={"params": "{}"}),
    )
    assert io.exit_code == 3
    assert (
        "path parameter documentId is missing"
        in json.loads(await materialize(out))["error"]["message"]
    )


@pytest.mark.asyncio
async def test_paging_stops_on_an_empty_page_token():
    method = METHODS[("drive", "files", "list")]
    with patch(
        "mirage.commands.cli.builtin.gws.api.google_get",
        new_callable=AsyncMock,
        side_effect=[{"files": [{"id": "a"}], "nextPageToken": ""}],
    ) as get:
        _out, io = await run_gws_method(
            method,
            GOOGLE,
            [],
            [],
            Context(flags={"page_all": True, "page_delay": "0"}),
        )
    assert (get.await_count, io.exit_code) == (1, 0)


@pytest.mark.asyncio
async def test_paging_stops_on_a_token_it_has_already_followed():
    method = METHODS[("drive", "files", "list")]
    pages = [
        {"files": [{"id": "a"}], "nextPageToken": "t1"},
        {"files": [{"id": "b"}], "nextPageToken": "t1"},
        {"files": [{"id": "c"}]},
    ]
    with patch(
        "mirage.commands.cli.builtin.gws.api.google_get",
        new_callable=AsyncMock,
        side_effect=pages,
    ) as get:
        out, io = await run_gws_method(
            method,
            GOOGLE,
            [],
            [],
            Context(flags={"page_all": True, "page_delay": "0"}),
        )
    assert get.await_count == 2
    assert (io.exit_code, io.stderr) == (1, b"gws: next page repeats t1\n")
    lines = (await materialize(out)).decode().splitlines()
    assert [json.loads(line)["files"][0]["id"] for line in lines] == ["a", "b"]


@pytest.mark.asyncio
async def test_paging_holds_its_pages_to_the_workspace_budget():
    method = METHODS[("drive", "files", "list")]
    calls = iter(range(1, 100))

    async def page(*args, **kwargs):
        n = next(calls)
        return {"files": [{"id": "x" * 600}], "nextPageToken": f"t{n}"}

    with patch("mirage.commands.cli.builtin.gws.api.google_get", page):
        with pytest.raises(MemoryExhausted):
            await run_with_memory(
                MemoryBudget(2000, lambda: 0),
                run_gws_method(
                    method,
                    GOOGLE,
                    [],
                    [],
                    Context(flags={"page_all": True, "page_delay": "0"}),
                ),
            )
    assert next(calls) < 10


@pytest.mark.asyncio
async def test_paging_stops_on_the_page_token_it_was_given():
    method = METHODS[("drive", "files", "list")]
    with patch(
        "mirage.commands.cli.builtin.gws.api.google_get",
        new_callable=AsyncMock,
        return_value={"files": [], "nextPageToken": "t1"},
    ) as get:
        _, io = await run_gws_method(
            method,
            GOOGLE,
            [],
            [],
            Context(
                flags={
                    "page_all": True,
                    "page_delay": "0",
                    "params": '{"pageToken": "t1"}',
                }
            ),
        )
    assert get.await_count == 1
    assert (io.exit_code, io.stderr) == (1, b"gws: next page repeats t1\n")


@pytest.mark.asyncio
async def test_a_single_page_that_fits_the_room_exactly_is_kept():
    method = METHODS[("drive", "files", "list")]
    with patch(
        "mirage.commands.cli.builtin.gws.api.google_get",
        new_callable=AsyncMock,
        return_value={},
    ):
        out, io = await run_with_memory(
            MemoryBudget(3, lambda: 0),
            run_gws_method(method, GOOGLE, [], [], Context()),
        )
    assert (io.exit_code, await materialize(out)) == (0, b"{}\n")

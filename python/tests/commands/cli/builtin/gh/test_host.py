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
import base64
import json
from collections.abc import Callable
from unittest.mock import AsyncMock

import pytest

from mirage import Workspace
from mirage.commands.cli.builtin.gh import GH
from mirage.commands.cli.builtin.gh.host import (
    GhHost,
    check_host,
    read_cli_file,
    run_leaf,
    web_origin,
)
from mirage.commands.cli.builtin.gh.repo import token_header
from mirage.commands.cli.walk import find_node
from mirage.commands.config import Context
from mirage.commands.spec.types import CommandSpec
from mirage.core.api.client import ApiResponse
from mirage.core.github.client import GitHubClient
from mirage.core.github.config import GhConfig
from mirage.core.github.transport import GitHubApiError, GitHubConnectionError
from mirage.io.errors import MemoryExhausted
from mirage.io.memory import MemoryBudget, run_with_memory
from mirage.io.types import materialize
from mirage.policy import Deny, Policy
from mirage.types import JsonValue, MountMode
from mirage.vfs.ram import RAMVFS
from mirage.workspace.files import Files

HOST = "mirage.commands.cli.builtin.gh.host.github_raw_response"
UPLOAD = {
    "op": "upload_attachment",
    "name": "a & b.png",
    "content_type": "image/png",
    "repository_id": "42",
}
PULL = {
    "number": 5,
    "title": "t",
    "state": "open",
    "base": {"ref": "main"},
    "head": {"ref": "f"},
    "user": {"login": "a"},
    "body": "b",
}


class _Github:
    def __init__(self, reply: "JsonValue | Exception" = PULL) -> None:
        self.reply = reply
        self.calls: list[tuple] = []

    async def __call__(
        self, account, method, path, body=None, params=None, *, headers=None
    ) -> ApiResponse:
        self.calls.append((method, path, body, params, headers))
        if isinstance(self.reply, Exception):
            raise self.reply
        return ApiResponse(
            json.dumps(self.reply).encode(),
            200,
            {"content-type": "application/json"},
        )


def _workspace(**kwargs) -> Workspace:
    ws = Workspace(
        {"/data/": (RAMVFS(), MountMode.WRITE)},
        mode=MountMode.WRITE,
        **kwargs,
    )
    ws.register_cli("gh", GH, GhConfig(token="t", repo="o/r"))
    return ws


async def _line(ws: Workspace, line: str, sid: str | None = None):
    result = await (
        ws.shell(line) if sid is None else ws.shell(line, session_id=sid)
    )
    return (
        result.exit_code,
        await result.stdout_str(),
        await result.stderr_str(),
    )


@pytest.mark.asyncio
async def test_bare_json_lists_fields_before_arguments_or_network(monkeypatch):
    github = _Github()
    monkeypatch.setattr(HOST, github)
    ws = _workspace()
    checked = 0
    try:
        for leaf in GH.handlers:
            found = find_node(GH.spec, leaf.split())
            assert found is not None
            if not any(
                "--json" in arg.names and not arg.attached_only
                for arg in found[0].arguments
            ):
                continue
            code, out, err = await _line(ws, f"gh {leaf} --json")
            assert (code, out) == (1, ""), leaf
            heading, *fields = err.splitlines()
            assert heading == (
                "Specify one or more comma-separated fields for `--json`:"
            ), leaf
            assert fields and fields == sorted(fields), leaf
            checked += 1
    finally:
        await ws.close()
    assert checked == 29
    assert github.calls == []


@pytest.mark.asyncio
async def test_empty_and_repeated_json_fields_project_the_response(
    monkeypatch,
):
    node = {"title": "t", "number": 5}
    github = _Github({"data": {"repository": {"pullRequest": node}}})
    monkeypatch.setattr(HOST, github)
    ws = _workspace()
    try:
        assert await _line(ws, "gh pr view 5 --json=") == (0, "{}\n", "")
        assert await _line(ws, "gh pr view 5 --json title --json number") == (
            0,
            '{"number":5,"title":"t"}\n',
            "",
        )
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_subcommand_runs_through_the_host_call(monkeypatch):
    node = {"title": "t", "state": "OPEN", "number": 5, "isDraft": False}
    github = _Github({"data": {"repository": {"pullRequest": node}}})
    monkeypatch.setattr(HOST, github)
    ws = _workspace()
    code, out, _ = await _line(ws, "gh pr view 5")
    await ws.close()
    assert (code, out.splitlines()[0]) == (0, "title:\tt")
    assert github.calls[0][:2] == ("POST", "graphql")


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "denied, line",
    [("view", "gh pr view 5"), ("list", "gh pr ls"), ("ls", "gh pr list")],
)
async def test_a_denied_subcommand_never_reaches_github(
    monkeypatch, denied, line
):
    github = _Github()
    monkeypatch.setattr(HOST, github)
    tree = {"gh": {"pr": {denied: "deny"}}}
    ws = _workspace(profiles={"p": {"commands": tree}})
    ws.create_session("s", profile="p")
    code, _, _ = await _line(ws, line, "s")
    await ws.close()
    assert code == 126
    assert github.calls == []


class _NoSecrets(Policy):
    async def pre_vfs(self, ctx):
        return Deny("no") if "secret" in ctx.path.virtual else None


@pytest.mark.asyncio
async def test_a_body_file_is_read_under_the_sessions_file_policy(monkeypatch):
    github = _Github()
    monkeypatch.setattr(HOST, github)
    ws = _workspace(policies=[_NoSecrets()])
    await ws.shell("echo x > /data/secret.md")
    code, _, err = await _line(
        ws, "gh issue comment 1 --body-file /data/secret.md"
    )
    await ws.close()
    assert code == 1
    assert "/data/secret.md" in err
    assert github.calls == []


@pytest.mark.asyncio
async def test_a_failed_call_is_worded_after_the_subcommand(monkeypatch):
    failure = GitHubApiError(
        "Not Found",
        404,
        body='{"message": "Not Found"}',
        url="https://api.github.com/graphql",
        headers={"content-type": "application/json"},
    )
    monkeypatch.setattr(HOST, _Github(failure))
    ws = _workspace()
    code, _, err = await _line(ws, "gh pr view 5")
    await ws.close()
    assert (code, err) == (
        1,
        "HTTP 404: Not Found (https://api.github.com/graphql)\n",
    )


@pytest.mark.asyncio
async def test_a_connection_failure_is_worded_after_the_subcommand(
    monkeypatch,
):
    monkeypatch.setattr(HOST, _Github(GitHubConnectionError("no route")))
    ws = _workspace()
    code, _, err = await _line(ws, "gh pr view 5")
    await ws.close()
    assert (code, err) == (1, "no route\n")


@pytest.mark.asyncio
async def test_a_usage_error_keeps_its_own_words(monkeypatch):
    github = _Github()
    monkeypatch.setattr(HOST, github)
    ws = _workspace()
    code, _, err = await _line(ws, "gh repo delete o/r")
    await ws.close()
    assert code == 1
    assert err.startswith(
        "--yes required when not running interactively\n\n"
        "Usage:  gh repo delete [<repository>] [flags]\n"
    )
    assert github.calls == []


@pytest.mark.asyncio
async def test_output_before_a_jq_failure_stays_on_stdout(monkeypatch):
    monkeypatch.setattr(HOST, _Github({"a": 1}))
    ws = _workspace()
    code, out, err = await _line(ws, """gh api /x --jq '.a, error("no")'""")
    await ws.close()
    assert (code, out) == (1, "1\n")
    assert err == "error: no\n"


@pytest.mark.asyncio
async def test_a_warning_lands_on_stderr_and_succeeds(monkeypatch):
    issue = {"__typename": "Issue", "number": 1, "state": "OPEN", "title": "t"}
    repository = {"hasIssuesEnabled": True, "issue": issue}
    monkeypatch.setattr(HOST, _Github({"data": {"repository": repository}}))
    ws = _workspace()
    code, _, err = await _line(ws, "gh issue reopen 1")
    await ws.close()
    assert (code, err) == (0, "! Issue o/r#1 (t) is already open\n")


@pytest.mark.asyncio
async def test_publish_rewrites_a_relative_attachment_at_the_reviewed_commit(
    monkeypatch,
):
    sha = "a" * 40
    url = "https://github.com/user-attachments/assets/be9b3920"
    pull = {"number": 14, "base": {"repo": {"id": 42}}, "head": {"sha": sha}}
    headers = {"content-type": "application/json"}
    send = AsyncMock(
        side_effect=[
            ApiResponse(json.dumps(pull).encode(), 200, headers),
            ApiResponse({"url": url}, 201, headers),
            ApiResponse(b'{"number":7}', 201, headers),
        ]
    )
    monkeypatch.setattr("mirage.core.github.transport.api_request", send)
    ws = _workspace()
    try:
        outcome = await _line(
            ws,
            "cd /data && mkdir screenshots && "
            "printf '![After](./screenshots/new.png)' > report.md && "
            "printf image > screenshots/new.png && "
            "gh pr-artifact publish 14 --body-file report.md "
            "--attach ./screenshots/new.png --name walkthrough",
        )
    finally:
        await ws.close()
    assert outcome == (0, "created\t7\twalkthrough\treport.md\t\n", "")
    lookup, upload, publish = send.await_args_list
    endpoint = "https://api.github.com/repos/o/r/pulls/14"
    assert lookup.args == ("GET", endpoint)
    assert upload.args == (
        "POST",
        "https://uploads.github.com/user-attachments/assets",
    )
    assert upload.kwargs["params"]["name"] == "new.png"
    assert upload.kwargs["params"]["repository_id"] == "42"
    assert upload.kwargs["data"] == b"image"
    assert publish.args == ("PUT", f"{endpoint}/artifacts/walkthrough")
    assert publish.kwargs["json_body"] == {
        "type": "generic",
        "body": f"![After]({url})",
        "commit_oid": sha,
    }


@pytest.mark.asyncio
async def test_attachments_use_only_the_github_upload_origin(monkeypatch):
    url = "https://github.com/user-attachments/assets/be9b3920"
    send = AsyncMock(return_value=ApiResponse({"url": url}, 201, {}))
    monkeypatch.setattr("mirage.core.github.transport.api_request", send)
    async with GitHubClient(GhConfig(token="t")) as account:
        host = GhHost(account, Context())
        result = await host.serve(UPLOAD, b"\x89PNG\x00")
    assert result.reply == {}
    assert result.data == url.encode()
    assert send.await_args.args == (
        "POST",
        "https://uploads.github.com/user-attachments/assets",
    )
    options = send.await_args.kwargs
    assert options["params"] == {
        "name": "a & b.png",
        "content_type": "image/png",
        "repository_id": "42",
    }
    assert options["headers"]["Authorization"] == "Bearer t"
    assert options["headers"]["Content-Type"] == "application/octet-stream"
    assert options["allow_redirects"] is False
    assert options["data"] == b"\x89PNG\x00"

    config = GhConfig(token="private", base_url="https://ghe.example/api/v3")
    async with GitHubClient(config) as account:
        refused = await GhHost(account, Context()).serve(UPLOAD, b"content")
    assert "GitHub Enterprise Server" in refused.reply["error"]
    send.assert_awaited_once()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "response, reason",
    [
        (ApiResponse({}, 307, {}), "redirect not followed"),
        (
            ApiResponse({"url": "https://other.example/secret"}, 201, {}),
            "the server returned no valid asset URL",
        ),
        (GitHubApiError("secret", 422), "HTTP 422"),
        (
            GitHubApiError("secret", 404),
            "attaching files requires write access to the repository",
        ),
        (TimeoutError("secret"), "error connecting to uploads.github.com"),
    ],
)
async def test_an_upload_never_echoes_a_failed_response(
    monkeypatch, response, reason
):
    send = AsyncMock()
    if isinstance(response, Exception):
        send.side_effect = response
    else:
        send.return_value = response
    monkeypatch.setattr("mirage.core.github.transport.api_request", send)
    async with GitHubClient(GhConfig(token="secret")) as account:
        result = await GhHost(account, Context()).serve(UPLOAD, b"content")
    assert result.reply == {"error": reason}
    assert result.data == b""
    send.assert_awaited_once()


@pytest.mark.asyncio
async def test_the_host_answers_the_clock_and_a_sleep_and_refuses_the_rest():
    host = GhHost(None, Context())
    now = await host.serve({"op": "now"}, b"")
    assert isinstance(now.reply["now"], (int, float))
    assert (await host.serve({"op": "sleep", "seconds": 0}, b"")).reply == {}
    with pytest.raises(ValueError, match="^gh: unknown host request nope$"):
        await host.serve({"op": "nope"}, b"")


@pytest.mark.asyncio
async def test_a_file_option_refuses_a_value_that_is_no_path_or_no_workspace():
    with pytest.raises(ValueError, match="^--body-file expects a file$"):
        await read_cli_file(Context(), True, "--body-file")
    with pytest.raises(
        ValueError, match="^--body-file needs a workspace to read files from$"
    ):
        await read_cli_file(Context(), "/data/body.md", "--body-file")


@pytest.mark.asyncio
async def test_a_memory_request_is_held_to_the_workspace_budget():
    host = GhHost(None, None)
    budget = MemoryBudget(10, lambda: 0)
    await run_with_memory(
        budget, host.serve({"op": "memory", "size": 10}, b"")
    )
    with pytest.raises(MemoryExhausted):
        await run_with_memory(
            budget, host.serve({"op": "memory", "size": 11}, b"")
        )


class _Paging:
    def __init__(self, nexts: Callable[[int], str], pad: int = 0) -> None:
        self.nexts = nexts
        self.pad = pad
        self.calls = 0

    async def __call__(
        self, account, method, path, body=None, params=None, *, headers=None
    ) -> ApiResponse:
        self.calls += 1
        link = f'<https://api.github.com{self.nexts(self.calls)}>; rel="next"'
        return ApiResponse(
            json.dumps([{"n": self.calls, "pad": "x" * self.pad}]).encode(),
            200,
            {"content-type": "application/json", "link": link},
        )


@pytest.mark.asyncio
async def test_paginate_stops_on_a_next_page_it_has_already_read(monkeypatch):
    github = _Paging(lambda n: "/items?page=2")
    monkeypatch.setattr(HOST, github)
    ws = _workspace()
    code, out, err = await asyncio.wait_for(
        _line(ws, "gh api --paginate /items --jq '.[].n'"), 10
    )
    await ws.close()
    assert (code, out, err) == (
        1,
        "1\n2\n",
        "gh: next page repeats /items?page=2\n",
    )
    assert github.calls == 2


@pytest.mark.asyncio
async def test_paginate_holds_its_pages_to_the_workspace_budget(monkeypatch):
    github = _Paging(lambda n: f"/items?page={n + 1}", pad=200_000)
    monkeypatch.setattr(HOST, github)
    ws = _workspace(max_memory="2MB")
    code, _, err = await asyncio.wait_for(
        _line(ws, "gh api --paginate /items | wc -c"), 10
    )
    await ws.close()
    assert "memory exhausted" in err
    assert github.calls < 20


@pytest.mark.asyncio
async def test_graphql_paginate_stops_on_a_cursor_it_has_already_read(
    monkeypatch,
):
    info = {"hasNextPage": True, "endCursor": "c1"}
    github = _Github({"data": {"viewer": {"pageInfo": info}}})
    monkeypatch.setattr(HOST, github)
    ws = _workspace()
    code, _, err = await asyncio.wait_for(
        _line(
            ws,
            "gh api graphql --paginate -f query='query($endCursor: String)"
            " { viewer { pageInfo { hasNextPage endCursor } } }'",
        ),
        10,
    )
    await ws.close()
    assert (code, err) == (1, "gh: next page repeats c1\n")
    assert len(github.calls) == 2


@pytest.mark.asyncio
async def test_paginate_counts_empty_pages_toward_the_budget(monkeypatch):
    github = _Paging(lambda n: f"/items?page={n + 1}&pad={'x' * 200}")
    monkeypatch.setattr(HOST, github)
    ws = _workspace(max_memory="8KB")
    code, _, err = await asyncio.wait_for(
        _line(ws, "gh api --paginate /items | wc -c"), 30
    )
    await ws.close()
    assert "memory exhausted" in err
    assert github.calls < 200


@pytest.mark.asyncio
async def test_graphql_paginate_stops_on_the_cursor_it_was_given(monkeypatch):
    info = {"hasNextPage": True, "endCursor": "c1"}
    github = _Github({"data": {"viewer": {"pageInfo": info}}})
    monkeypatch.setattr(HOST, github)
    ws = _workspace()
    code, _, err = await asyncio.wait_for(
        _line(
            ws,
            "gh api graphql --paginate -f endCursor=c1 -f query='query("
            "$endCursor: String) { viewer { pageInfo { hasNextPage endCursor"
            " } } }'",
        ),
        10,
    )
    await ws.close()
    assert (code, err) == (1, "gh: next page repeats c1\n")
    assert len(github.calls) == 1


@pytest.mark.parametrize(
    "base,origin",
    [
        (None, "https://github.com"),
        ("https://api.github.com/", "https://github.com"),
        ("https://ghe.example/api/v3", "https://ghe.example"),
        ("https://ghe.example:443/api/v3", "https://ghe.example"),
        ("http://ghe.example:8080/api", "http://ghe.example:8080"),
        ("http://[::1]:8080/api", "http://[::1]:8080"),
    ],
)
def test_the_web_origin_follows_the_api_base(base, origin):
    account = GitHubClient(GhConfig(token="t", base_url=base))
    assert web_origin(account) == origin


@pytest.mark.parametrize(
    "base", ["ftp://ghe.example/api", "https:///api", "http://[bad/api"]
)
def test_a_base_that_is_no_http_url_is_invalid(base):
    account = GitHubClient(GhConfig(token="t", base_url=base))
    with pytest.raises(ValueError, match="Invalid URL"):
        web_origin(account)


def test_a_host_must_be_github_or_the_install_s_own():
    account = GitHubClient(
        GhConfig(token="t", base_url="https://ghe.example/api/v3")
    )
    for host in (None, "github.com", "GitHub.com", "api.github.com"):
        check_host(account, host)
    check_host(account, "GHE.example")
    with pytest.raises(ValueError) as caught:
        check_host(account, "other.example")
    assert str(caught.value) == (
        "error connecting to other.example\n"
        "check your internet connection or https://githubstatus.com"
    )


@pytest.mark.asyncio
async def test_a_file_option_reads_the_pipe_for_a_dash(monkeypatch):
    github = _Github()
    monkeypatch.setattr(HOST, github)
    ws = _workspace()
    code, _, _ = await _line(
        ws,
        "printf 'piped body' | gh api -X PATCH repos/o/r/issues/5 -F body=@-",
    )
    no_pipe = await _line(ws, "gh issue edit 5 --body-file -")
    missing = await _line(ws, "gh issue edit 5 --body-file /data/absent.md")
    await ws.close()
    assert code == 0
    assert github.calls[0][:3] == (
        "PATCH",
        "/repos/o/r/issues/5",
        {"body": "piped body"},
    )
    assert no_pipe == (1, "", "--body-file needs standard input\n")
    assert missing == (
        1,
        "",
        "open /data/absent.md: no such file or directory\n",
    )


@pytest.mark.asyncio
async def test_help_prints_the_root_and_names_an_unknown_topic():
    ws = _workspace()
    root = await _line(ws, "gh help | head -1")
    topic = await _line(ws, "gh help environment | head -1")
    group = await _line(ws, "gh help repo nosuch | head -1")
    unknown = await _line(ws, "gh help nosuch")
    await ws.close()
    assert root[1].startswith("GitHub CLI")
    assert topic[1] == (
        "This gh reads no environment variables: `GH_TOKEN`, "
        "`GITHUB_TOKEN`, `GH_HOST`, `GH_REPO`\n"
    )
    assert group[1].startswith("Manage repositories")
    assert unknown[2].startswith(
        "Unknown help topic [`nosuch`]\n"
        "Usage:  gh <command> <subcommand> [flags]\n\n"
        "Available commands:\n  api\n  auth\n"
    )


@pytest.mark.asyncio
async def test_git_gets_the_install_token_as_a_basic_password():
    account = GitHubClient(GhConfig(token="secret"))
    secret = base64.b64encode(b"x-access-token:secret").decode()
    assert await token_header(account) == {"Authorization": f"Basic {secret}"}


@pytest.mark.asyncio
async def test_a_clone_refuses_before_git_runs():
    ws = _workspace()
    bare = await _line(ws, "gh repo clone")
    other = await _line(ws, "gh repo clone other.example/o/r /data/c")
    gist = await _line(ws, "gh gist clone")
    await ws.close()
    assert bare[0] == 1
    assert bare[2].startswith(
        "cannot clone: repository argument required\n\n"
        "Usage:  gh repo clone <repository> [<directory>] [-- <gitflags>...]\n"
    )
    assert other == (
        1,
        "",
        "error connecting to other.example\n"
        "check your internet connection or https://githubstatus.com\n",
    )
    assert gist[0] == 1
    assert gist[2].startswith("cannot clone: gist argument required\n")


@pytest.mark.asyncio
async def test_a_missing_file_is_worded_as_gh_does_and_other_failures_pass():
    ws = _workspace()
    try:
        await ws.shell("mkdir -p /data/dir")
        ctx = Context(
            vfs=Files(ws.dispatch, ws._namespace.readers(lambda _s: None))
        )
        with pytest.raises(
            ValueError,
            match=r"^open /data/absent\.md: no such file or directory$",
        ):
            await read_cli_file(ctx, "/data/absent.md", "--body-file")
        with pytest.raises(IsADirectoryError):
            await read_cli_file(ctx, "/data/dir", "--body-file")
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_leaf_runs_without_argv_or_env_for_an_install_without_a_repo(
    monkeypatch,
):
    github = _Github({"a": 1})
    monkeypatch.setattr(HOST, github)
    out, _ = await run_leaf(
        "api",
        GitHubClient(GhConfig(token="t")),
        [],
        ["/x"],
        Context(flags={"jq": ".a"}, spec=CommandSpec(name="leaf")),
    )
    assert await materialize(out) == b"1\n"
    assert [call[:2] for call in github.calls] == [("GET", "/x")]


@pytest.mark.asyncio
async def test_a_transport_failure_that_is_not_github_answering_passes(
    monkeypatch,
):
    monkeypatch.setattr(HOST, _Github(RuntimeError("boom")))
    with pytest.raises(RuntimeError, match="boom"):
        await run_leaf(
            "api",
            GitHubClient(GhConfig(token="t", repo="o/r")),
            [],
            ["/x"],
            Context(spec=CommandSpec(name="leaf")),
        )


@pytest.mark.asyncio
async def test_a_jq_program_that_does_not_compile_is_refused_before_it_prints(
    monkeypatch,
):
    monkeypatch.setattr(HOST, _Github({"a": 1}))
    ws = _workspace()
    code, out, err = await _line(ws, "gh api /x --jq '.['")
    await ws.close()
    assert (code, out) == (1, "")
    assert err == (
        "jq: error: syntax error, unexpected end of file at <top-level>, "
        "line 1, column 2:\n    .[\n     ^\njq: 1 compile error\n"
    )


@pytest.mark.asyncio
async def test_a_search_runs_through_the_host_call(monkeypatch):
    github = _Github({"items": []})
    monkeypatch.setattr(HOST, github)
    ws = _workspace()
    await _line(ws, "gh search repos widget")
    await ws.close()
    method, path = github.calls[0][:2]
    assert (method, "search/repositories" in path) == ("GET", True)

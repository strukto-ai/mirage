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
from typing import Any

import httpx
import pytest
from click import unstyle
from typer.testing import CliRunner

from mirage.cli import tools as tools_cli
from mirage.cli.main import app


class _Client:
    """The daemon's tool route: answers each call with `answer`."""

    def __init__(self) -> None:
        self.answer: dict[str, Any] = {"text": "done", "is_error": False}
        self.status = 200
        self.calls: list[tuple[str, str, dict[str, Any]]] = []

    def __enter__(self):
        return self

    def __exit__(self, *_):
        return False

    def ensure_running(self, allow_spawn: bool = True) -> None:
        return None

    def request(self, method: str, path: str, **kwargs: Any):
        self.calls.append((method, path, kwargs))
        return httpx.Response(
            self.status, json=None if self.status == 204 else self.answer
        )


@pytest.fixture()
def client(monkeypatch, home):
    fake = _Client()
    monkeypatch.setattr(tools_cli, "make_client", lambda: fake)
    return fake


def _tools(*args: str, stdin: str | None = None):
    return CliRunner().invoke(
        app, ["workspace", "tools", *args, "-w", "w"], input=stdin
    )


def test_workspace_help_includes_tools():
    result = CliRunner().invoke(app, ["workspace", "--help"])
    assert result.exit_code == 0
    assert "Manage workspace tools" in result.output


def test_add_rebases_paths_and_interpolates_env(client, tmp_path, monkeypatch):
    path = tmp_path / "tools.yaml"
    path.write_text(
        "tools:\n"
        "  orders:\n"
        "    source: {functions: ./orders.py}\n"
        "    interfaces: {cli: shop, mcp: true, code_mode: false}\n"
        "  catalog:\n"
        "    source: {openapi: ./spec.yaml}\n"
        "    config: {base_url: '${MIRAGE_CATALOG_URL}'}\n"
    )
    monkeypatch.setenv("MIRAGE_CATALOG_URL", "https://example.com")
    client.status = 204
    result = CliRunner().invoke(
        app, ["workspace", "tools", "add", "-f", str(path), "-w", "a/b"]
    )
    assert (result.exit_code, result.output) == (0, "")
    (request,) = client.calls
    assert request[:2] == ("POST", "/v1/workspaces/a%2Fb/tools")
    assert request[2]["json"] == {
        "tools": {
            "orders": {
                "source": {"functions": str(tmp_path.resolve() / "orders.py")},
                "interfaces": {
                    "cli": "shop",
                    "mcp": True,
                    "code_mode": False,
                },
            },
            "catalog": {
                "source": {"openapi": str(tmp_path.resolve() / "spec.yaml")},
                "config": {"base_url": "https://example.com"},
            },
        }
    }


@pytest.mark.parametrize(
    "text, message",
    [
        ("mounts: {}", "tools mapping"),
        ("tools: []", "tools mapping"),
        ("tools: {}", "tools mapping"),
        ("tools: {git: {source: {cli: git}}}\nmounts: {}", "tools mapping"),
        (
            "tools: {api: {source: {mcp: '${MIRAGE_UNSET_URL}'}}}",
            "MIRAGE_UNSET_URL",
        ),
    ],
)
def test_add_refuses_invalid_files_before_posting(
    client, tmp_path, monkeypatch, text, message
):
    path = tmp_path / "tools.yaml"
    path.write_text(text)
    monkeypatch.delenv("MIRAGE_UNSET_URL", raising=False)
    result = _tools("add", "-f", str(path))
    assert result.exit_code == 2
    assert message in result.output
    assert not client.calls


def test_add_reports_the_current_workspaces_refusal(
    client, tmp_path, monkeypatch
):
    path = tmp_path / "tools.json"
    path.write_text('{"tools":{"git":{"source":{"cli":"git"}}}}')
    monkeypatch.setenv("MIRAGE_WORKSPACE", "demo")
    client.status = 400
    client.answer = {
        "error": {"code": "invalid_request", "message": "already installed"}
    }
    result = CliRunner().invoke(
        app, ["workspace", "tools", "add", "--file", str(path)]
    )
    assert result.exit_code == 2
    assert "already installed" in result.output
    assert client.calls[0][:2] == ("POST", "/v1/workspaces/demo/tools")


def test_remove_uses_the_source_name_and_never_a_parent_path(client):
    client.status = 204
    result = _tools("remove", "a#b")
    assert (result.exit_code, result.output) == (0, "")
    assert client.calls == [
        ("DELETE", "/v1/workspaces/w/tools/a%23b", {"params": None})
    ]
    for name in ("", ".", "..", "a/b"):
        assert _tools("remove", name).exit_code == 2
    assert _tools("add", "tools.yaml").exit_code == 2
    assert len(client.calls) == 1


def test_list_shows_the_sessions_sources(client):
    items = [
        {
            "name": "deepwiki",
            "kind": "mcp",
            "cli": "wiki",
            "mcp": True,
            "code_mode": False,
        }
    ]
    client.answer = {"items": items}
    result = _tools("list", "-s", "alice")
    assert result.exit_code == 0
    assert json.loads(result.output) == items
    assert client.calls == [
        ("GET", "/v1/workspaces/w/tools", {"params": {"session_id": "alice"}})
    ]
    assert tools_cli._format_sources(items).splitlines()[1].split() == [
        "deepwiki",
        "mcp",
        "wiki",
        "yes",
        "-",
    ]


def test_search_only_sends_requested_filters_and_prints_the_names(client):
    match = {
        "source": "deepwiki",
        "cli": "wiki read-wiki-structure",
        "mcp": "read_wiki_structure",
        "code_mode": {
            "monty": "read_wiki_structure",
            "quickjs": "mcp__deepwiki__read_wiki_structure",
        },
        "description": "List pages",
        "inputSchema": {"required": ["repoName"]},
        "readOnlyHint": True,
        "outputSchema": {"type": "array"},
    }
    client.answer = {"items": [match]}
    result = _tools(
        "search",
        "wiki",
        "--cli",
        "--mcp",
        "--code_mode",
        "--limit",
        "5",
        "-s",
        "alice",
    )
    assert result.exit_code == 0
    assert json.loads(result.output) == [match]
    assert client.calls == [
        (
            "POST",
            "/v1/workspaces/w/tools/search",
            {
                "params": {"session_id": "alice"},
                "json": {
                    "query": "wiki",
                    "cli": True,
                    "mcp": True,
                    "code_mode": True,
                    "limit": 5,
                },
            },
        )
    ]
    assert tools_cli._format_matches([match]).splitlines() == [
        "deepwiki  List pages",
        "  CLI  wiki read-wiki-structure",
        "  MCP  read_wiki_structure",
        "  Monty  read_wiki_structure",
        "  QuickJS  mcp__deepwiki__read_wiki_structure",
        "  Read-only hint  yes",
        '  Input  {"required":["repoName"]}',
        '  Output  {"type":"array"}',
    ]
    client.answer = {"items": []}
    assert json.loads(_tools("search", "absent").output) == []
    assert client.calls[-1][2] == {"params": None, "json": {"query": "absent"}}
    assert tools_cli._format_matches([]) == "No matching tools."


def test_call_takes_an_object_from_a_file_or_stdin_and_defaults_to_empty(
    client, tmp_path
):
    args = {"page": "東京", "params": [1, 2.5]}
    path = tmp_path / "args.json"
    path.write_text(json.dumps(args))
    client.answer = {
        "text": "ok",
        "is_error": False,
        "mcp": {"structuredContent": {"page": "東京"}},
    }
    for source in ("-", str(path), None):
        flags = [] if source is None else ["--input", source]
        result = _tools(
            "call", "wiki.read", *flags, "-s", "alice", stdin=json.dumps(args)
        )
        assert result.exit_code == 0
        assert json.loads(result.output) == client.answer
        assert client.calls[-1] == (
            "POST",
            "/v1/workspaces/w/tools/call",
            {
                "params": {"session_id": "alice"},
                "json": {
                    "name": "wiki.read",
                    "arguments": {} if source is None else args,
                },
            },
        )


def test_call_distinguishes_tool_failures_from_a_server_refusal(client):
    client.answer = {"text": "missing page", "is_error": True}
    result = _tools("call", "wiki.read")
    assert result.exit_code == 1
    assert json.loads(result.output) == client.answer
    client.status = 403
    client.answer = {"error": {"message": "denied"}}
    result = _tools("call", "wiki.read")
    assert result.exit_code == 2
    assert "error 403: denied" in result.output


def test_invalid_input_and_filters_fail_before_any_request(client):
    for text in ("[]", "null", "bad json", '{"x":NaN}', '{"x":1e999}'):
        result = _tools("call", "wiki.read", "--input", "-", stdin=text)
        assert result.exit_code == 2
        assert "--input" in unstyle(result.output)
    for limit in ("0", "101", "1.5", "bad"):
        assert _tools("search", "wiki", "--limit", limit).exit_code == 2
    assert _tools("search", " ").exit_code == 2
    assert _tools("search", "x" * 257).exit_code == 2
    assert client.calls == []


# Each verb posts its own tool's input, with only the options given.
@pytest.mark.parametrize(
    ("args", "tool", "body"),
    [
        (("shell", "echo hi"), "shell", {"command": "echo hi"}),
        (("read", "/a"), "read", {"path": "/a"}),
        (
            ("read", "/a", "--offset", "2", "--limit", "5"),
            "read",
            {"path": "/a", "offset": 2, "limit": 5},
        ),
        (
            ("write", "/a", "--content", "text"),
            "write",
            {"path": "/a", "content": "text"},
        ),
        (
            ("edit", "/a", "old", "new"),
            "edit",
            {
                "path": "/a",
                "old_string": "old",
                "new_string": "new",
                "replace_all": False,
            },
        ),
        (
            ("edit", "/a", "old", "new", "--replace-all"),
            "edit",
            {
                "path": "/a",
                "old_string": "old",
                "new_string": "new",
                "replace_all": True,
            },
        ),
        (("ls", "/d"), "ls", {"path": "/d"}),
        (("grep", "x", "/d"), "grep", {"pattern": "x", "path": "/d"}),
        (
            (
                "grep",
                "x",
                "/d",
                "-i",
                "-F",
                "--include",
                "*.py",
                "-C",
                "2",
                "-l",
                "-c",
                "-m",
                "3",
            ),
            "grep",
            {
                "pattern": "x",
                "path": "/d",
                "ignore_case": True,
                "fixed_strings": True,
                "include": "*.py",
                "context": 2,
                "files_with_matches": True,
                "count": True,
                "max_count": 3,
            },
        ),
        (("glob", "**/*.py"), "glob", {"pattern": "**/*.py", "path": "/"}),
        (("glob", "*.md", "/d"), "glob", {"pattern": "*.md", "path": "/d"}),
        (
            ("code_execute", "--code", "print(1)"),
            "code_execute",
            {"code": "print(1)", "yield_time_ms": 2**31 - 1},
        ),
        (
            (
                "code_execute",
                "--code",
                '// @exec: {"yield_time_ms":0}\ntext(1)',
            ),
            "code_execute",
            {
                "code": '// @exec: {"yield_time_ms":0}\ntext(1)',
                "yield_time_ms": 2**31 - 1,
            },
        ),
        (
            (
                "code_execute",
                "--code",
                '// @exec: {"max_output_tokens":1}\ntext(1)',
            ),
            "code_execute",
            {
                "code": '// @exec: {"max_output_tokens":1}\ntext(1)',
                "yield_time_ms": 2**31 - 1,
            },
        ),
        (
            ("code_execute", "--code", "// @exec: bad\ntext(1)"),
            "code_execute",
            {"code": "// @exec: bad\ntext(1)", "yield_time_ms": 2**31 - 1},
        ),
        (
            ("code_execute", "monty", "--code", "print(1)"),
            "code_execute",
            {
                "runtime": "monty",
                "code": "print(1)",
                "yield_time_ms": 2**31 - 1,
            },
        ),
        (
            (
                "code_execute",
                "--code",
                "pass",
                "--yield-time-ms",
                "0",
                "--max-output-tokens",
                "42",
            ),
            "code_execute",
            {"code": "pass", "yield_time_ms": 0, "max_output_tokens": 42},
        ),
        (("code_wait", "a"), "code_wait", {"cell_id": "a"}),
        (
            (
                "code_wait",
                "a",
                "--yield-time-ms",
                "1",
                "--max-tokens",
                "0",
                "--terminate",
            ),
            "code_wait",
            {
                "cell_id": "a",
                "yield_time_ms": 1,
                "max_tokens": 0,
                "terminate": True,
            },
        ),
    ],
)
def test_each_tool_posts_its_input_to_its_route(client, args, tool, body):
    result = _tools(*args)
    assert result.exit_code == 0, result.output
    assert json.loads(result.output) == client.answer
    assert client.calls == [
        (
            "POST",
            f"/v1/workspaces/w/tools/{tool}",
            {"json": body, "params": None},
        )
    ]


def test_write_reads_stdin_without_content_and_a_session_is_a_param(client):
    result = _tools("write", "/a", "-s", "s1", stdin="from stdin")
    assert result.exit_code == 0, result.output
    assert client.calls[0][2] == {
        "json": {"path": "/a", "content": "from stdin"},
        "params": {"session_id": "s1"},
    }


def test_code_execute_reads_its_program_from_stdin_without_code(client):
    result = _tools("code_execute", "quickjs", stdin="1 + 1")
    assert result.exit_code == 0, result.output
    assert client.calls[0][2] == {
        "json": {
            "runtime": "quickjs",
            "code": "1 + 1",
            "yield_time_ms": 2**31 - 1,
        },
        "params": None,
    }


def test_code_execute_leaves_the_runtime_to_the_session(client):
    result = _tools("code_execute", "-s", "agent", stdin="print(1)\n")
    assert result.exit_code == 0, result.output
    assert client.calls[0][2] == {
        "json": {"code": "print(1)\n", "yield_time_ms": 2**31 - 1},
        "params": {"session_id": "agent"},
    }


def test_code_execute_returns_the_program_status_or_an_explicit_yield(client):
    client.answer = {"text": "ValueError: bad input", "is_error": True}
    assert (
        _tools("code_execute", stdin="raise ValueError('bad input')").exit_code
        == 1
    )
    client.answer = {
        "text": "Script running with cell ID a\n",
        "cell_id": "a",
        "is_error": False,
    }
    result = _tools("code_execute", stdin="yield_control()")
    assert result.exit_code == 0, result.output
    assert json.loads(result.output) == client.answer
    assert len(client.calls) == 2


def test_a_failed_tool_exits_1(client):
    client.answer = {"text": "no such file", "is_error": True}
    result = _tools("read", "/gone")
    assert result.exit_code == 1
    assert json.loads(result.output)["text"] == "no such file"


def test_a_list_option_posts_the_list_from_stdin_or_a_file(client, tmp_path):
    files = [{"path": "/a", "content": "a"}, {"path": "/b", "content": "b"}]
    result = _tools("write", "--files", "-", stdin=json.dumps(files))
    assert result.exit_code == 0, result.output
    edits = [{"path": "/a", "old_string": "x", "new_string": "y"}]
    listed = tmp_path / "edits.json"
    listed.write_text(json.dumps(edits))
    result = _tools("edit", "--edits", str(listed))
    assert result.exit_code == 0, result.output
    assert [(call[1], call[2]["json"]) for call in client.calls] == [
        ("/v1/workspaces/w/tools/write", {"files": files}),
        ("/v1/workspaces/w/tools/edit", {"edits": edits}),
    ]


def test_a_list_option_refuses_the_one_change_form_or_a_text_no_list(client):
    assert _tools("write", "/a", "--files", "-", stdin="[]").exit_code == 2
    assert (
        _tools("edit", "--edits", "-", "--replace-all", stdin="[]").exit_code
        == 2
    )
    assert (
        _tools("edit", "--edits", "-", stdin='{"path": "/a"}').exit_code == 2
    )
    assert _tools("edit", "--edits", "-", stdin="not json").exit_code == 2
    missing = _tools("write", "--files", "/nonexistent/files.json")
    assert missing.exit_code == 2
    assert "cannot read /nonexistent/files.json" in missing.output
    assert _tools("edit", "/a").exit_code == 2
    assert _tools("write").exit_code == 2
    assert client.calls == []

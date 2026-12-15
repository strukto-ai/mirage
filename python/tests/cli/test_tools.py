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
from typer.testing import CliRunner

from mirage.cli import tools as tools_cli
from mirage.cli.main import app


class _Client:
    """The daemon's tool route: answers each call with `answer`."""

    def __init__(self) -> None:
        self.answer: dict[str, Any] = {"text": "done", "is_error": False}
        self.calls: list[tuple[str, str, dict[str, Any]]] = []

    def __enter__(self):
        return self

    def __exit__(self, *_):
        return False

    def ensure_running(self, allow_spawn: bool = True) -> None:
        return None

    def request(self, method: str, path: str, **kwargs: Any):
        self.calls.append((method, path, kwargs))
        return httpx.Response(200, json=self.answer)


@pytest.fixture()
def client(monkeypatch, home):
    fake = _Client()
    monkeypatch.setattr(tools_cli, "make_client", lambda: fake)
    return fake


def _tools(*args: str, stdin: str | None = None):
    return CliRunner().invoke(
        app, ["workspace", "tools", *args, "-w", "w"], input=stdin
    )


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
            {"code": "print(1)"},
        ),
        (
            ("code_execute", "monty", "--code", "print(1)"),
            "code_execute",
            {"runtime": "monty", "code": "print(1)"},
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
        "json": {"runtime": "quickjs", "code": "1 + 1"},
        "params": None,
    }


def test_code_execute_leaves_the_runtime_to_the_session(client):
    result = _tools("code_execute", "-s", "agent", stdin="print(1)\n")
    assert result.exit_code == 0, result.output
    assert client.calls[0][2] == {
        "json": {"code": "print(1)\n"},
        "params": {"session_id": "agent"},
    }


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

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
import re
import threading
import time
from collections.abc import Iterator
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from types import SimpleNamespace
from typing import Any

import pytest
from typer.testing import CliRunner

from mirage.cli import output as output_module
from mirage.cli import settings as settings_module
from mirage.cli.access import Access, Member, access_label
from mirage.cli.credentials import (
    Context,
    Login,
    login_path,
    write_context,
    write_current,
    write_login,
)
from mirage.cli.main import app
from mirage.types import JsonValue

OWNER = "usr_owner"
MEMBER = "usr_member"
ROUTE = re.compile(r"^/v1/workspaces/([^/]+)(/access(?:/([^/]+))?)?$")

runner = CliRunner()


class FakeHosted:
    """The hosted API's access routes for one team's terminals.

    ``routes`` False answers as a Mirage server does, which has none (a
    local daemon); ``refusal`` refuses every change with that reason,
    ``broken`` fails every change, ``listing`` answers the access list
    with that status and ``creator`` the terminal's lookup.
    """

    def __init__(self) -> None:
        self.url = ""
        self.seen: list[dict[str, Any]] = []
        self.routes = True
        self.refusal: str | None = None
        self.broken = False
        self.listing = 200
        self.creator: tuple[int, JsonValue] = (
            200,
            {"id": "company", "created_by": OWNER},
        )
        self.access: Access = {
            "profiles": ["member", "designer"],
            "default_profile": None,
            "can_manage": True,
            "items": [
                Member(
                    user_id=OWNER,
                    email="owner@example.com",
                    name="Owner",
                    role="owner",
                    full=False,
                    profile=None,
                    given=False,
                ),
                Member(
                    user_id=MEMBER,
                    email="Member@Example.com",
                    name=None,
                    role="member",
                    full=False,
                    profile="member",
                    given=True,
                ),
            ],
        }

    def answer(
        self, method: str, path: str, raw: bytes
    ) -> tuple[int, JsonValue]:
        if path == "/v1/health":
            return 200, {"status": "ok"}
        parts = ROUTE.match(path)
        not_found: JsonValue = {
            "error": {"code": "not_found", "message": "not found"}
        }
        if parts is None:
            return 404, not_found
        ref, access, user = parts.groups()
        if access is not None and not self.routes:
            return 404, not_found
        if ref != "company":
            missing = "workspace not found"
            if self.routes:
                return 404, {"detail": missing}
            return 404, {"error": {"code": "not_found", "message": missing}}
        if access is None:
            return self.creator
        if user is None:
            if self.listing != 200:
                return self.listing, {"detail": "no"}
            return 200, dict(self.access)
        if self.refusal is not None:
            return 403, {"detail": self.refusal}
        if self.broken:
            return 500, {"detail": "boom"}
        member = next(m for m in self.access["items"] if m["user_id"] == user)
        if method == "DELETE":
            member["full"], member["profile"], member["given"] = (
                False,
                None,
                False,
            )
            return 204, None
        profile = json.loads(raw).get("profile")
        member["full"], member["profile"], member["given"] = (
            profile is None,
            profile,
            True,
        )
        return 200, {
            "user_id": user,
            "full": profile is None,
            "profile": profile,
        }

    def changes(self) -> list[str]:
        return [
            f"{s['method']} {s['path']}"
            for s in self.seen
            if s["method"] in ("PUT", "DELETE")
        ]


@pytest.fixture
def fake(home, monkeypatch) -> Iterator[FakeHosted]:
    hosted = FakeHosted()

    class Handler(BaseHTTPRequestHandler):
        def handle_one(self) -> None:
            length = int(self.headers.get("Content-Length") or 0)
            raw = self.rfile.read(length) if length else b""
            hosted.seen.append(
                {
                    "method": self.command,
                    "path": self.path,
                    "team": self.headers.get("x-strukto-team"),
                    "auth": self.headers.get("Authorization"),
                    "body": json.loads(raw) if raw else None,
                }
            )
            status, body = hosted.answer(self.command, self.path, raw)
            self.send_response(status)
            if body is None:
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            data = json.dumps(body).encode()
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        do_GET = do_PUT = do_DELETE = handle_one

        def log_message(self, *args: object) -> None:
            return None

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    hosted.url = f"http://127.0.0.1:{server.server_address[1]}"
    monkeypatch.setenv("MIRAGE_DAEMON_URL", hosted.url)
    monkeypatch.setenv("MIRAGE_TOKEN", "key")
    try:
        yield hosted
    finally:
        server.shutdown()
        server.server_close()


@pytest.fixture
def tty(monkeypatch):
    """Stdout and stderr as a terminal, so the CLI prints for a person."""
    monkeypatch.setattr(
        output_module,
        "sys",
        SimpleNamespace(stdout=SimpleNamespace(isatty=lambda: True)),
    )
    monkeypatch.setattr(
        settings_module,
        "sys",
        SimpleNamespace(stderr=SimpleNamespace(isatty=lambda: True)),
    )


def member(
    user_id: str = "usr_x",
    full: bool = False,
    profile: str | None = None,
    given: bool = False,
) -> Member:
    return Member(
        user_id=user_id,
        email="x@example.com",
        name=None,
        role="member",
        full=full,
        profile=profile,
        given=given,
    )


def access(
    profiles: list[str] | None = None, default_profile: str | None = None
) -> Access:
    return Access(
        profiles=["member"] if profiles is None else profiles,
        default_profile=default_profile,
        can_manage=True,
        items=[],
    )


def test_access_label_names_what_each_member_runs_as():
    assert (
        access_label(member(full=True, given=True), access(), None) == "admin"
    )
    assert (
        access_label(member(profile="member", given=True), access(), None)
        == "member"
    )
    assert access_label(member(), access(), None) == "none"
    assert access_label(member(user_id=OWNER), access(), OWNER) == "admin"
    assert (
        access_label(member(), access(default_profile="member"), OWNER)
        == "member (default)"
    )
    assert (
        access_label(
            member(profile="gone", given=True), access(profiles=[]), None
        )
        == "admin"
    )


def test_list_shows_each_member_and_what_they_run_as(fake, tty):
    done = runner.invoke(app, ["access", "list", "company"])
    assert done.exit_code == 0, done.output
    assert done.stdout == (
        "MEMBER              NAME   ROLE    ACCESS\n"
        "owner@example.com   Owner  owner   admin\n"
        "Member@Example.com         member  member\n"
        "\n"
        "profiles: member, designer\n"
        "default: none\n"
    )


def test_list_prints_the_server_answer_as_json(fake):
    done = runner.invoke(app, ["access", "list", "company"])
    assert json.loads(done.stdout) == fake.access


def test_a_terminal_without_profiles_makes_all_admins(fake, tty):
    fake.access["profiles"] = []
    done = runner.invoke(app, ["access", "list", "company"])
    assert "Member@Example.com         member  admin\n" in done.stdout
    assert "profiles: -\n" in done.stdout


def test_set_gives_a_member_found_by_email_a_profile(fake, tty):
    done = runner.invoke(
        app,
        [
            "access",
            "set",
            "company",
            "member@example.com",
            "--profile",
            "designer",
        ],
    )
    assert done.exit_code == 0, done.output
    assert done.stdout == "member@example.com runs as designer in company.\n"
    assert done.stderr == "local · access set in company\n"
    assert fake.changes() == [f"PUT /v1/workspaces/company/access/{MEMBER}"]
    assert fake.seen[-1]["body"] == {"profile": "designer"}


def test_set_gives_admin_access_by_user_id(fake, tty):
    done = runner.invoke(app, ["access", "set", "company", MEMBER, "--admin"])
    assert done.stdout == f"{MEMBER} has admin access to company.\n"
    assert fake.seen[-1]["body"] == {"full": True}


def test_set_prints_the_server_answer_as_json(fake):
    done = runner.invoke(app, ["access", "set", "company", MEMBER, "--admin"])
    assert json.loads(done.stdout) == {
        "user_id": MEMBER,
        "full": True,
        "profile": None,
    }


def test_rm_takes_back_what_a_member_was_given(fake, tty):
    done = runner.invoke(app, ["access", "rm", "company", MEMBER])
    assert done.exit_code == 0, done.output
    assert done.stdout == f"{MEMBER} has no access to company now.\n"
    assert fake.changes() == [f"DELETE /v1/workspaces/company/access/{MEMBER}"]


def test_rm_prints_the_member_as_json(fake):
    done = runner.invoke(app, ["access", "rm", "company", MEMBER])
    assert json.loads(done.stdout) == {"user_id": MEMBER}


def test_rm_says_what_a_member_runs_as_once_their_own_is_gone(fake, tty):
    fake.access["default_profile"] = "member"
    fallback = runner.invoke(app, ["access", "rm", "company", MEMBER])
    assert (
        fallback.stdout
        == f"{MEMBER} runs as member (default) in company now.\n"
    )
    fake.access["default_profile"] = None
    creator = runner.invoke(
        app, ["access", "rm", "company", "owner@example.com"]
    )
    assert (
        creator.stdout
        == "owner@example.com has admin access to company now.\n"
    )


@pytest.mark.parametrize("extra", [[], ["--profile", "member", "--admin"]])
def test_set_wants_a_profile_or_admin_access(fake, extra):
    done = runner.invoke(app, ["access", "set", "company", MEMBER, *extra])
    assert done.exit_code == 2
    assert done.stderr == "give --profile NAME or --admin\n"
    assert fake.seen == []


@pytest.mark.parametrize(
    "verb",
    [
        ["set", "company", "nobody@example.com", "--admin"],
        ["rm", "company", "usr_nobody"],
    ],
)
def test_a_member_the_team_lacks_is_refused_before_any_change(fake, verb):
    done = runner.invoke(app, ["access", *verb])
    assert done.exit_code == 2
    assert "in company's team; run `mirage access list company`" in done.stderr
    assert fake.changes() == []


def test_a_profile_the_terminal_lacks_is_refused_before_any_change(fake):
    done = runner.invoke(
        app, ["access", "set", "company", MEMBER, "--profile", "nope"]
    )
    assert done.exit_code == 2
    assert done.stderr == (
        "company has no profile 'nope'; its profiles: member, designer\n"
    )
    fake.access["profiles"] = []
    none = runner.invoke(
        app, ["access", "set", "company", MEMBER, "--profile", "nope"]
    )
    assert none.stderr == "company has no profile 'nope'; its profiles: none\n"
    assert fake.changes() == []


@pytest.mark.parametrize(
    "verb", [["set", "company", MEMBER, "--admin"], ["rm", "company", MEMBER]]
)
def test_a_change_that_fails_prints_the_answer(fake, verb):
    fake.broken = True
    done = runner.invoke(app, ["access", *verb])
    assert done.exit_code == 2
    assert done.stderr == 'error 500: {"detail": "boom"}\n'


@pytest.mark.parametrize(
    "verb", [["set", "company", MEMBER, "--admin"], ["rm", "company", MEMBER]]
)
def test_a_refused_change_says_who_changes_access(fake, verb):
    fake.refusal = "an API key cannot change who reaches what in a terminal"
    done = runner.invoke(app, ["access", *verb])
    assert done.exit_code == 2
    assert done.stderr == (
        f"error 403: {json.dumps({'detail': fake.refusal})}\n"
        "only company's creator and the team's owners and admins change "
        "its access, logged in with `mirage login`; an API key cannot\n"
    )


def test_a_refused_or_failed_list_says_so(fake):
    fake.listing = 403
    refused = runner.invoke(app, ["access", "list", "company"])
    assert refused.exit_code == 2
    assert "only company's creator and the team's owners and admins" in (
        refused.stderr
    )
    fake.listing = 500
    failed = runner.invoke(app, ["access", "list", "company"])
    assert failed.exit_code == 2
    assert failed.stderr == 'error 500: {"detail": "no"}\n'


@pytest.mark.parametrize(
    "creator", [(500, {"detail": "busy"}), (200, {"id": "company"})]
)
def test_a_lookup_that_names_no_creator_still_lists(fake, tty, creator):
    fake.creator = creator
    done = runner.invoke(app, ["access", "list", "company"])
    assert done.exit_code == 0, done.output
    assert "owner@example.com   Owner  owner   none\n" in done.stdout


def test_a_server_without_per_member_access_says_so(fake):
    fake.routes = False
    done = runner.invoke(app, ["access", "list", "company"])
    assert done.exit_code == 2
    assert done.stderr == f"{fake.url} has no per-member access\n"


def test_a_terminal_the_team_lacks_is_named(fake):
    hosted = runner.invoke(app, ["access", "list", "nope"])
    assert hosted.exit_code == 2
    assert hosted.stderr == 'error 404: {"detail": "workspace not found"}\n'
    fake.routes = False
    daemon = runner.invoke(app, ["access", "rm", "nope", MEMBER])
    assert daemon.exit_code == 2
    assert daemon.stderr == "error 404: workspace not found\n"


def test_the_login_acts_in_the_context_team_and_a_token_in_none(
    fake, monkeypatch
):
    write_context("hosted", Context(url=fake.url, team="team_org"))
    write_current("hosted")
    write_login(
        Login(
            url=fake.url, access_token="from-login", logged_in_at=time.time()
        ),
        login_path("hosted"),
    )
    monkeypatch.setenv("MIRAGE_DAEMON_URL", "")
    monkeypatch.setenv("MIRAGE_TOKEN", "")
    assert runner.invoke(app, ["access", "list", "company"]).exit_code == 0
    asked = [s for s in fake.seen if s["path"].startswith("/v1/workspaces/")]
    assert [(s["team"], s["auth"]) for s in asked] == [
        ("team_org", "Bearer from-login"),
        ("team_org", "Bearer from-login"),
    ]
    fake.seen.clear()
    monkeypatch.setenv("MIRAGE_TOKEN", "key")
    assert runner.invoke(app, ["access", "list", "company"]).exit_code == 0
    assert all(s["team"] is None for s in fake.seen)
    assert "Bearer key" in [s["auth"] for s in fake.seen]

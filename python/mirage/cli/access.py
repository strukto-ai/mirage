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

from typing import NoReturn, TypedDict, cast
from urllib.parse import quote

import httpx
import typer

from mirage.cli.client import DaemonClient, make_client
from mirage.cli.output import (
    emit,
    error_message,
    fail,
    format_table,
    handle_response,
)
from mirage.cli.settings import header

app = typer.Typer(
    no_args_is_help=True,
    help="Which of a hosted terminal's profiles each member of its team "
    "runs as.",
)


class Member(TypedDict):
    """A member of a terminal's team, and what they run as in it."""

    user_id: str
    email: str
    name: str | None
    role: str
    full: bool
    profile: str | None
    given: bool


class Access(TypedDict):
    """Who in a terminal's team runs as which of its profiles."""

    profiles: list[str]
    default_profile: str | None
    can_manage: bool
    items: list[Member]


def access_label(member: Member, access: Access, creator: str | None) -> str:
    """What a member runs as: ``admin`` (no profile, no limits), a
    profile, or ``none``.

    One given none runs as the terminal's default, marked so, or has
    none, but for its creator, an admin then; in a terminal without
    profiles every member is an admin.

    Args:
        member (Member): the member.
        access (Access): the terminal's access.
        creator (str | None): the user ID of the terminal's creator.

    Returns:
        str: what they run as.
    """
    if not access["profiles"] or member["full"]:
        return "admin"
    if member["given"] and member["profile"] is not None:
        return member["profile"]
    if access["default_profile"] is not None:
        return f"{access['default_profile']} (default)"
    return "admin" if member["user_id"] == creator else "none"


def format_access(access: Access, creator: str | None) -> str:
    table = format_table(
        ["MEMBER", "NAME", "ROLE", "ACCESS"],
        [
            [
                m["email"],
                m["name"] or "",
                m["role"],
                access_label(m, access, creator),
            ]
            for m in access["items"]
        ],
    )
    profiles = ", ".join(access["profiles"]) or "-"
    default = access["default_profile"] or "none"
    return f"{table}\n\nprofiles: {profiles}\ndefault: {default}"


def refused(r: httpx.Response, terminal: str) -> NoReturn:
    """Exit with a refusal's reason, and who may change access.

    Args:
        r (httpx.Response): the refusal.
        terminal (str): the terminal.
    """
    fail(
        f"error 403: {error_message(r.text)}\n"
        f"only {terminal}'s creator and the team's owners and admins "
        "change its access, logged in with `mirage login`; an API key "
        "cannot",
        exit_code=2,
    )


def access_of(
    client: DaemonClient, terminal: str
) -> tuple[Access, str | None]:
    """The terminal's access and its creator.

    A server that holds the terminal but answers no access, as a local
    daemon does, has no per-member access.

    Args:
        client (DaemonClient): the client.
        terminal (str): the terminal.

    Returns:
        tuple[Access, str | None]: its access, and the user ID of its
            creator when the server names one.
    """
    route = f"/v1/workspaces/{quote(terminal, safe='')}"
    r = client.request("GET", f"{route}/access")
    found = client.request("GET", route)
    if r.status_code == 403:
        refused(r, terminal)
    if r.status_code == 404:
        if found.is_success:
            fail(
                f"{client.settings.url} has no per-member access", exit_code=2
            )
        handle_response(found)
    access = cast(Access, handle_response(r))
    created = found.json().get("created_by") if found.is_success else None
    return access, created if isinstance(created, str) else None


def member_of(access: Access, member: str, terminal: str) -> Member:
    """The member of the terminal's team that ``member`` names.

    Args:
        access (Access): the terminal's access.
        member (str): an email or a user ID.
        terminal (str): the terminal.

    Returns:
        Member: the member.
    """
    email = member.lower()
    for m in access["items"]:
        if m["user_id"] == member or m["email"].lower() == email:
            return m
    fail(
        f"no member {member!r} in {terminal}'s team; run "
        f"`mirage access list {terminal}`",
        exit_code=2,
    )


@app.command("list")
def list_cmd(
    terminal: str = typer.Argument(..., help="The terminal."),
) -> None:
    """List each member of the team and what they run as."""
    with make_client() as client:
        client.ensure_running(allow_spawn=False)
        access, creator = access_of(client, terminal)
    emit(access, human=lambda a: format_access(a, creator))


@app.command("set")
def set_cmd(
    terminal: str = typer.Argument(..., help="The terminal."),
    member: str = typer.Argument(..., help="The member's email or user ID."),
    profile: str | None = typer.Option(
        None, "--profile", help="Run as this profile."
    ),
    admin: bool = typer.Option(
        False, "--admin", help="Give admin access: no profile, no limits."
    ),
) -> None:
    """Give a member a profile, or admin access."""
    if (profile is not None) == admin:
        fail("give --profile NAME or --admin", exit_code=2)
    with make_client() as client:
        client.ensure_running(allow_spawn=False)
        access, _ = access_of(client, terminal)
        user = member_of(access, member, terminal)["user_id"]
        if profile is not None and profile not in access["profiles"]:
            known = ", ".join(access["profiles"]) or "none"
            fail(
                f"{terminal} has no profile {profile!r}; its profiles: {known}",
                exit_code=2,
            )
        body = {"profile": profile} if profile is not None else {"full": True}
        r = client.request(
            "PUT",
            f"/v1/workspaces/{quote(terminal, safe='')}/access/"
            f"{quote(user, safe='')}",
            json=body,
        )
    if r.status_code == 403:
        refused(r, terminal)
    given = handle_response(r)
    header(f"access set in {terminal}")
    named = given.get("profile") if isinstance(given, dict) else None
    emit(
        given,
        human=lambda d: (
            f"{member} runs as {named} in {terminal}."
            if isinstance(named, str)
            else f"{member} has admin access to {terminal}."
        ),
    )


@app.command("rm")
def rm_cmd(
    terminal: str = typer.Argument(..., help="The terminal."),
    member: str = typer.Argument(..., help="The member's email or user ID."),
) -> None:
    """Take back a member's own access; they run as the default again."""
    with make_client() as client:
        client.ensure_running(allow_spawn=False)
        access, creator = access_of(client, terminal)
        found = member_of(access, member, terminal)
        r = client.request(
            "DELETE",
            f"/v1/workspaces/{quote(terminal, safe='')}/access/"
            f"{quote(found['user_id'], safe='')}",
        )
    if r.status_code == 403:
        refused(r, terminal)
    handle_response(r)
    header(f"access removed in {terminal}")
    now = access_label(
        Member(**{**found, "full": False, "profile": None, "given": False}),
        access,
        creator,
    )
    if now == "none":
        said = f"{member} has no access to {terminal} now."
    elif now == "admin":
        said = f"{member} has admin access to {terminal} now."
    else:
        said = f"{member} runs as {now} in {terminal} now."
    emit({"user_id": found["user_id"]}, human=lambda d: said)

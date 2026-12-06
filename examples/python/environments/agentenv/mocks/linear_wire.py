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

import re
from collections.abc import Iterable
from datetime import UTC, datetime
from typing import Any

from mocks.service import wire_time

WORKSPACE_ROOT = "https://linear.app"
DEFAULT_WORKSPACE_SLUG = "workspace"
PRIORITY_NAMES = {
    0: "No priority",
    1: "Urgent",
    2: "High",
    3: "Medium",
    4: "Low",
}
URL_SLUG_JUNK = re.compile(r"[^a-z0-9]+")
BRANCH_SLUG_JUNK = re.compile(r"[^a-z0-9_]+")
ACTOR_JUNK = re.compile(r"[^a-z0-9]")
WORKSPACE_SLUG_JUNK = re.compile(r"[^a-z0-9-]")
URL_SLUG_MAX = 70
BRANCH_SLUG_MAX = 60
# A list row's description is cut to this many characters, then the mark.
DESCRIPTION_PREFIX_CHARS = 448
TRUNCATED = "… (truncated, use `get_issue` for full description)"
CLEARS_STARTED = ("triage", "backlog", "unstarted")
# The stamp each state type sets.
LIFECYCLE_STAMP = {
    "started": "started",
    "completed": "completed",
    "canceled": "canceled",
    "duplicate": "canceled",
}


def cut_at_word(slug: str, limit: int) -> str:
    """A slug no longer than ``limit``, cut at its last dash before it.

    Args:
        slug (str): the slug.
        limit (int): the most characters it keeps.
    """
    if len(slug) <= limit:
        return slug
    head = slug[:limit]
    return head[: head.rfind("-")] if "-" in head else head


def url_slug(text: str | None) -> str:
    """The slug a title ends an issue's link with.

    Args:
        text (str | None): the title.
    """
    slug = URL_SLUG_JUNK.sub("-", (text or "").lower()).strip("-")
    return cut_at_word(slug, URL_SLUG_MAX).strip("-")


def branch_slug(text: str | None) -> str:
    """The slug a title ends an issue's git branch name with.

    Args:
        text (str | None): the title.
    """
    slug = BRANCH_SLUG_JUNK.sub("-", (text or "").lower()).strip("-")
    return cut_at_word(slug, BRANCH_SLUG_MAX).strip("-")


def actor_handle(user: dict | None) -> str | None:
    """The branch name prefix of the person asking: their display name,
    or their email's local part when it is an email, kept to a-z and 0-9.

    Args:
        user (dict | None): the person, as the benchmark publishes them.
    """
    if user is None:
        return None
    display = user.get("display_name") or ""
    email = user.get("email") or ""
    source = display if display and "@" not in display else email.split("@")[0]
    return ACTOR_JUNK.sub("", source.lower()) or None


def workspace_slug(emails: Iterable[str]) -> str:
    """The workspace's slug the people's email domain implies: the most
    common domain, ties to the smaller, less its last label.

    Args:
        emails (Iterable[str]): the active people's emails.
    """
    tally: dict[str, int] = {}
    for email in emails:
        if email.count("@") != 1:
            continue
        domain = email.rsplit("@", 1)[1].strip().lower()
        labels = domain.split(".")
        if len(labels) < 2 or not all(labels):
            continue
        tally[domain] = tally.get(domain, 0) + 1
    if not tally:
        return DEFAULT_WORKSPACE_SLUG
    domain = min(tally, key=lambda d: (-tally[d], d))
    joined = "-".join(domain.split(".")[:-1])
    return (
        WORKSPACE_SLUG_JUNK.sub("-", joined).strip("-")
        or DEFAULT_WORKSPACE_SLUG
    )


def issue_url(workspace: str, identifier: str, title: str | None) -> str:
    """An issue's link.

    Args:
        workspace (str): the workspace's slug.
        identifier (str): the issue's identifier, such as OPS-12.
        title (str | None): its title.
    """
    url = f"{WORKSPACE_ROOT}/{workspace}/issue/{identifier}"
    slug = url_slug(title)
    return f"{url}/{slug}" if slug else url


def branch_name(
    actor: str | None, identifier: str, title: str | None
) -> str | None:
    """An issue's git branch name for the person asking, None without one.

    Args:
        actor (str | None): their handle, by ``actor_handle``.
        identifier (str): the issue's identifier.
        title (str | None): its title.
    """
    if actor is None:
        return None
    name = f"{actor}/{identifier.lower()}"
    slug = branch_slug(title)
    return f"{name}-{slug}" if slug else name


def capped(row: dict, limit: int | None, default: int | None = None) -> dict:
    """An issue row with its description bound: cut to ``limit`` and
    flagged, dropped at 0; with no limit, a list row's description longer
    than ``default`` is cut there and marked.

    Args:
        row (dict): the row; changed in place.
        limit (int | None): the caller's cap.
        default (int | None): a list row's cap when the caller gives none.
    """
    full = row.get("description") or ""
    if limit is None:
        if default is None or len(full) <= default:
            return row
        row["description"] = full[:default] + TRUNCATED
        row["descriptionTruncated"] = True
        row["descriptionLength"] = len(full)
        return row
    cap = max(0, int(limit))
    if len(full) > cap:
        row["description"] = full[:cap]
        row["descriptionTruncated"] = True
        row["descriptionLength"] = len(full)
    if cap == 0:
        row.pop("description", None)
    return row


def page(key: str, rows: list, cursor: str | None = None) -> dict:
    """A listing: its rows, whether a page follows and, when one does,
    the cursor that reads it.

    Args:
        key (str): what the rows are, such as ``issues``.
        rows (list): the rows.
        cursor (str | None): the next page's cursor.
    """
    body: dict[str, Any] = {key: rows, "hasNextPage": cursor is not None}
    if cursor is not None:
        body["cursor"] = cursor
    return body


def priority(value: int | None) -> dict:
    return {"value": value, "name": PRIORITY_NAMES.get(value)}


def comment_row(
    comment: dict, issue_id: str, names: dict[str, str], zone: str | None
) -> dict:
    """A comment as the server answers it.

    Args:
        comment (dict): the comment as Linear's API answers it.
        issue_id (str): its issue's ID, as the server answers it.
        names (dict[str, str]): each person's name by ID.
        zone (str | None): the env's zone.
    """
    author = (comment.get("user") or {}).get("id")
    return {
        "id": comment["id"],
        "body": comment["body"],
        "attachments": [],
        "createdAt": wire_time(comment.get("createdAt"), zone),
        "updatedAt": wire_time(comment.get("updatedAt"), zone),
        "parentId": (comment.get("parent") or {}).get("id"),
        "resolvedAt": None,
        "quotedText": None,
        "author": {"id": author, "name": names.get(author)},
        "onBehalfOf": None,
        "issueId": issue_id,
        "isEdited": comment.get("updatedAt") != comment.get("createdAt"),
    }


def user_row(user: dict) -> dict:
    """A person as the server answers them.

    Args:
        user (dict): the person as the benchmark publishes them.
    """
    return {
        "id": user["id"],
        "name": user.get("name"),
        "email": user.get("email"),
        "displayName": user.get("display_name"),
        "avatarUrl": user.get("avatar_url"),
        "isAdmin": bool(user.get("is_admin", False)),
        "isGuest": bool(user.get("is_guest", False)),
        "isActive": bool(user.get("is_active", True)),
        "createdAt": user.get("created_at"),
        "updatedAt": user.get("updated_at"),
    }


class Lifecycle:
    """An issue's states over time and the stamps its state types set, as
    the benchmark's server keeps them: entering a started, completed or
    canceled state stamps when it first did, leaving one clears its stamp,
    and each state the issue holds is a segment of its history.

    Args:
        state (str): the state it holds, by ID.
        stamps (dict[str, str | None]): ``started``, ``completed`` and
            ``canceled``, as the issue's data has them.
        history (list[dict]): its segments, ``{"state", "started_at",
            "ended_at"}``, empty for an issue whose data records none.
    """

    def __init__(
        self, state: str, stamps: dict[str, str | None], history: list[dict]
    ) -> None:
        self.state = state
        self.stamps = dict(stamps)
        self.history = list(history)

    @classmethod
    def created(cls, state: str, kind: str | None, at: str) -> "Lifecycle":
        """The lifecycle of an issue created in ``state`` at ``at``.

        Args:
            state (str): its state, by ID.
            kind (str | None): the state's type.
            at (str): when it was created.
        """
        made = cls(
            state, {"started": None, "completed": None, "canceled": None}, []
        )
        made.enter(kind, at, {}, clear=False)
        made.history.append(
            {"state": state, "started_at": at, "ended_at": None}
        )
        return made

    def first(
        self, kinds: tuple[str, ...], types: dict[str, str]
    ) -> str | None:
        for segment in self.history:
            if types.get(segment["state"]) in kinds and segment["started_at"]:
                return segment["started_at"]
        return None

    def enter(
        self,
        kind: str | None,
        at: str,
        types: dict[str, str],
        clear: bool = True,
    ) -> None:
        """Set the stamps for entering a state of type ``kind``.

        Args:
            kind (str | None): the state's type.
            at (str): when.
            types (dict[str, str]): each state's type, by its ID.
            clear (bool): whether leaving a type clears its stamp.
        """
        if kind == "started":
            self.stamps["started"] = (
                self.stamps["started"] or self.first(("started",), types) or at
            )
        elif clear and kind in CLEARS_STARTED:
            self.stamps["started"] = None
        if kind == "completed":
            self.stamps["completed"] = (
                self.stamps["completed"]
                or self.first(("completed",), types)
                or at
            )
        elif clear:
            self.stamps["completed"] = None
        if kind in ("canceled", "duplicate"):
            self.stamps["canceled"] = (
                self.stamps["canceled"]
                or self.first(("canceled", "duplicate"), types)
                or at
            )
        elif clear:
            self.stamps["canceled"] = None

    def follow(self, state: str, at: str, types: dict[str, str]) -> None:
        """Move to ``state`` at ``at`` when the issue now holds another:
        close the open segment, restamp, open the new one. An issue whose
        data records no history gets its current segment first, from the
        stamp its state's type set.

        Args:
            state (str): the state it holds now, by ID.
            at (str): when it moved.
            types (dict[str, str]): each state's type, by its ID.
        """
        if state == self.state:
            return
        if not self.history:
            field = LIFECYCLE_STAMP.get(types.get(self.state, ""))
            began = self.stamps.get(field) if field else None
            self.history.append(
                {"state": self.state, "started_at": began, "ended_at": None}
            )
        for segment in reversed(self.history):
            if not segment["ended_at"]:
                segment["ended_at"] = at
                break
        self.enter(types.get(state), at, types)
        self.history.append(
            {"state": state, "started_at": at, "ended_at": None}
        )
        self.state = state

    def minutes(self, created: str, now: str, types: dict[str, str]) -> int:
        """How long the issue has held its state, in whole minutes: from
        its open segment, else the stamp its state's type set, else its
        creation.

        Args:
            created (str): when it was created.
            now (str): the world's time.
            types (dict[str, str]): each state's type, by its ID.
        """
        anchor = next(
            (
                s["started_at"]
                for s in reversed(self.history)
                if not s["ended_at"]
            ),
            None,
        )
        if not anchor:
            field = LIFECYCLE_STAMP.get(types.get(self.state, ""))
            anchor = self.stamps.get(field) if field else None
        anchor = anchor or created
        seconds = (instant(now) - instant(anchor)).total_seconds()
        return max(0, int(seconds // 60))


def instant(value: str) -> datetime:
    moment = datetime.fromisoformat(value.replace("Z", "+00:00"))
    return moment if moment.tzinfo else moment.replace(tzinfo=UTC)


def team_row(team: dict) -> dict:
    """A team as the server answers it.

    Args:
        team (dict): the team as the benchmark publishes it.
    """
    return {
        "id": team["id"],
        "name": team.get("name"),
        "key": team.get("key"),
        "description": team.get("description"),
        "is_archived": bool(team.get("is_archived", False)),
        "created_at": team.get("created_at"),
        "updated_at": team.get("updated_at"),
    }

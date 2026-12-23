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
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any

from agentenv_protocol import environment_card, tool
from mocks import linear_wire as wire
from mocks.mock import Mock
from mocks.service import Service, wire_time

# More rows than any list of the company's holds.
EVERY = 10_000
SPAN = re.compile(r"-P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?)?")
# An issue's ID as the benchmark's server answers one it did not seed.
ISSUE_ID = re.compile(r"issue_([0-9a-f]{32})")
DASHES = "-‐‑‒–—―−"
IDENTIFIER = re.compile(rf"([A-Za-z][A-Za-z0-9]*)[{DASHES}](\d+)")
STATE_TYPES = {
    "backlog",
    "unstarted",
    "started",
    "completed",
    "canceled",
    "triage",
    "duplicate",
}
PATCH_FAILED = "Patch failed, nothing was saved."
NOT_FOUND = (
    "not found in the current content. "
    "Fetch the latest content and copy the text exactly."
)
MAKE_UNIQUE = "Add surrounding text to make it unique."
PATCH_AND_DESCRIPTION = (
    "patch cannot be combined with description, "
    "patch edits the current description"
)
QUERIES: dict[str, str] = {
    "Teams": (
        "query Teams($first: Int, $after: String) { "
        "teams(first: $first, after: $after) { "
        "nodes { id key name description timezone updatedAt "
        "states { nodes { id name type } } } "
        "pageInfo { hasNextPage endCursor } } }"
    ),
    "TeamIssues": (
        "query TeamIssues($teamId: String!, $first: Int, $after: String) "
        "{ team(id: $teamId) { issues(first: $first, after: $after) { "
        "nodes { id identifier title description priority dueDate url "
        "createdAt updatedAt parent { id identifier } "
        "team { id key name } state { id name } project { id name } "
        "cycle { id name number } assignee { id name email } "
        "creator { id name email } labels { nodes { id name } } } "
        "pageInfo { hasNextPage endCursor } } } }"
    ),
    "TeamMembers": (
        "query TeamMembers($teamId: String!, $first: Int, $after: String) "
        "{ team(id: $teamId) { members(first: $first, after: $after) { "
        "nodes { id name displayName email active admin url updatedAt } "
        "pageInfo { hasNextPage endCursor } } } }"
    ),
    "TeamLabels": (
        "query TeamLabels($teamId: String!, $first: Int, $after: String) "
        "{ team(id: $teamId) { labels(first: $first, after: $after) { "
        "nodes { id name color } "
        "pageInfo { hasNextPage endCursor } } } }"
    ),
    "TeamProjects": (
        "query TeamProjects($teamId: String!, $first: Int, "
        "$after: String) { team(id: $teamId) { "
        "projects(first: $first, after: $after) { "
        "nodes { id name description status { type } url updatedAt "
        "lead { id } } pageInfo { hasNextPage endCursor } } } }"
    ),
    "TeamDocuments": (
        "query TeamDocuments($teamId: ID!, $first: Int, $after: String) "
        "{ documents(filter: { team: { id: { eq: $teamId } } }, "
        "first: $first, after: $after) { nodes { id title content url "
        "createdAt updatedAt project { id name } "
        "creator { id name email } } "
        "pageInfo { hasNextPage endCursor } } }"
    ),
    "Issue": (
        "query Issue($issueId: String!) { issue(id: $issueId) { "
        "id identifier title description priority dueDate url "
        "createdAt updatedAt parent { id identifier } "
        "team { id key name } state { id name } project { id name } "
        "cycle { id name number } assignee { id name email } "
        "creator { id name email } labels { nodes { id name } } } }"
    ),
    "IssueSearch": (
        "query IssueSearch($term: String!, $first: Int) { "
        "searchIssues(term: $term, first: $first) { nodes { "
        "id identifier title state { id name } "
        "assignee { id displayName email } url } } }"
    ),
    "IssueHistory": (
        "query IssueHistory($issueId: String!, $first: Int, "
        "$after: String) { issue(id: $issueId) { id "
        "history(first: $first, after: $after) { nodes { id createdAt "
        "fromState { id name } toState { id name } "
        "actor { id name displayName email } } "
        "pageInfo { hasNextPage endCursor } } } }"
    ),
    "IssueComments": (
        "query IssueComments($issueId: String!, $first: Int, "
        "$after: String) { issue(id: $issueId) { "
        "comments(first: $first, after: $after) { nodes { id body url "
        "createdAt updatedAt user { id name displayName email } "
        "parent { id } } pageInfo { hasNextPage endCursor } } } }"
    ),
    "Comment": (
        "query Comment($id: String!) { comment(id: $id) { id body url "
        "createdAt updatedAt user { id name displayName email } "
        "parent { id } issue { id identifier } } }"
    ),
    "IssueCreate": (
        "mutation IssueCreate($input: IssueCreateInput!) { "
        "issueCreate(input: $input) { success "
        "issue { id identifier } } }"
    ),
    "IssueUpdate": (
        "mutation IssueUpdate($id: String!, $input: IssueUpdateInput!) { "
        "issueUpdate(id: $id, input: $input) { success "
        "issue { id identifier } } }"
    ),
    "CommentCreate": (
        "mutation CommentCreate($input: CommentCreateInput!) { "
        "commentCreate(input: $input) { success "
        "comment { id issue { id identifier } } } }"
    ),
    "CommentUpdate": (
        "mutation CommentUpdate($id: String!, "
        "$input: CommentUpdateInput!) { "
        "commentUpdate(id: $id, input: $input) { success "
        "comment { id issue { id identifier } } } }"
    ),
}


def is_named(row: dict, who: str) -> bool:
    """Whether ``who`` names a team, person, state or label.

    Args:
        row (dict): the row.
        who (str): its id, key, email or name, in any case.
    """
    names = (row.get(k) for k in ("id", "key", "email", "name", "displayName"))
    return who.lower() in (str(name).lower() for name in names)


def named(rows: list[dict], who: str) -> dict:
    """The row ``who`` names.

    Args:
        rows (list[dict]): teams, people, states or labels.
        who (str): its id, key, email or name, in any case.
    """
    for row in rows:
        if is_named(row, who):
            return row
    raise ValueError(f"Entity not found: {who}")


def words_held(document: dict, query: str) -> int:
    """How many of a search's words a document's title or text holds, each
    anywhere in a word, as Linear's own document search finds them.

    Args:
        document (dict): the document as Linear's API answers it.
        query (str): the search.
    """
    text = f"{document.get('title') or ''}\n{document.get('content') or ''}"
    return sum(word in text.lower() for word in set(query.lower().split()))


def occurrences(text: str, needle: str) -> list[int]:
    """Where a text holds a needle, overlapping places too.

    Args:
        text (str): the text.
        needle (str): what to find.
    """
    return [i for i in range(len(text)) if text.startswith(needle, i)]


def anchored(text: str, needle: str, field: str, step: str) -> int:
    """The one place a patch's anchor is in a text.

    Args:
        text (str): the text.
        needle (str): the anchor.
        field (str): the operation's field the anchor is.
        step (str): the operation, such as ``Operation 2 (replace)``.

    Raises:
        ValueError: the anchor is nowhere, or in more than one place.
    """
    spots = occurrences(text, needle)
    if not spots:
        raise ValueError(f"{PATCH_FAILED} {step}: `{field}` {NOT_FOUND}")
    if len(spots) > 1:
        raise ValueError(
            f"{PATCH_FAILED} {step}: `{field}` occurs {len(spots)} times. "
            f"{MAKE_UNIQUE}"
        )
    return spots[0]


def patched(text: str, ops: list[dict]) -> str:
    """A description after a patch, every operation applied in order, the
    whole refused at the first that cannot be.

    Args:
        text (str): the description.
        ops (list[dict]): ``{"op", ...}``: replace, insert_before,
            insert_after, prepend, append or replace_range.
    """
    for index, op in enumerate(ops, 1):
        name = op.get("op")
        step = f"Operation {index} ({name})"
        if name == "replace":
            old, new = op["old_string"], op["new_string"]
            if op.get("replace_all") and occurrences(text, old):
                text = text.replace(old, new)
                continue
            at = anchored(text, old, "old_string", step)
            text = text[:at] + new + text[at + len(old) :]
        elif name in ("insert_before", "insert_after"):
            at = anchored(text, op["anchor"], "anchor", step)
            at += len(op["anchor"]) if name == "insert_after" else 0
            text = text[:at] + op["text"] + text[at:]
        elif name == "prepend":
            text = op["text"] + text
        elif name == "append":
            text = text + op["text"]
        elif name == "replace_range":
            start = anchored(text, op["from"], "from", step)
            after = start + len(op["from"])
            end = after + anchored(text[after:], op["to"], "to", step)
            text = text[:start] + op["new_string"] + text[end:]
        else:
            raise ValueError(f"{PATCH_FAILED} {step}: unknown op")
    return text


@dataclass
class View:
    """What one answer is shaped by: each state's type and name, each
    person's name, who is asking, the env's zone and the world's time."""

    types: dict[str, str]
    states: dict[str, str]
    people: dict[str, str]
    actor: str | None
    zone: str | None
    now: str


def reached(issue: dict, life: wire.Lifecycle, view: View) -> dict:
    """The issue's state as its history reached it: the issue's own, read
    before the history, may be older.

    Args:
        issue (dict): the issue as Linear's API answers it.
        life (wire.Lifecycle): its lifecycle.
        view (View): the answer's view.
    """
    state = issue.get("state") or {}
    if life.state in view.states and life.state != state.get("id"):
        return {"id": life.state, "name": view.states[life.state]}
    return state


def in_state(state: dict, wanted: str, view: View) -> bool:
    """Whether a state is the one asked for, by its type, name or ID.

    Args:
        state (dict): the state, with its ID and name.
        wanted (str): the type, name or ID asked for, lowercased.
        view (View): the answer's view.
    """
    if wanted in STATE_TYPES:
        return view.types.get(state.get("id")) == wanted
    return wanted in (
        str(state.get("name")).lower(),
        str(state.get("id")).lower(),
    )


@environment_card(name="linear")
class Linear(Service):
    """The company's Linear. Its tools answer in the rows of the
    benchmark's Linear server, from Mirage's mock of Linear's API."""

    name = "linear"
    scheme = ""

    def __init__(self, mock: Mock) -> None:
        super().__init__(mock)
        self.published: dict[str, dict] = {}
        self.workspace = wire.DEFAULT_WORKSPACE_SLUG
        self.lifecycles: dict[str, wire.Lifecycle] = {}
        self.followed: dict[str, int] = {}

    @staticmethod
    def fixture(data: dict) -> dict:
        """Teams, each with what the company keeps under it, and the
        workspace: its labels, which every team lists as Linear's do, and
        its url key, which the benchmark's server takes from the people's
        email domain. The mock files a person under one team and finds them
        from any.

        Args:
            data (dict): the data as the benchmark publishes it.
        """
        issues, uuids = data.get("issues", []), {}
        for issue in issues:
            uuids[issue["id"]] = issue["uuid"]
        comments: dict[str, list[dict]] = {}
        for row in data.get("comments", []):
            comments.setdefault(row["issue_id"], []).append(
                {
                    "id": row["id"],
                    "body": row["body"],
                    "userId": row["author_id"],
                    "createdAt": row["created_at"],
                    "updatedAt": row["updated_at"],
                    "parentId": row.get("parent_id"),
                }
            )
        teams = []
        for team in data.get("teams", []):
            states = [
                {"id": s["id"], "name": s["name"], "type": s["type"]}
                for s in data["workflow_states"]
                if s["team_id"] == team["id"]
            ]
            by_name = {s["name"]: s["id"] for s in states}
            teams.append(
                {
                    "id": team["id"],
                    "key": team["key"],
                    "name": team["name"],
                    "description": team["description"],
                    "timezone": "America/Chicago",
                    "updatedAt": team["updated_at"],
                    "states": states,
                    "labels": [],
                    "members": [],
                    "cycles": [],
                    "documents": [],
                    "projects": [
                        {
                            "id": p["id"],
                            "name": p["name"],
                            "description": p["description"],
                            "statusType": p["state"],
                            "leadId": p["lead_id"],
                            "updatedAt": p["updated_at"],
                        }
                        for p in data["projects"]
                        if p["team_id"] == team["id"]
                    ],
                    "issues": [
                        {
                            "id": i["uuid"],
                            "identifier": i["id"],
                            "title": i["title"],
                            "description": i["description"],
                            "priority": i["priority"],
                            "url": i["url"],
                            "createdAt": i["created_at"],
                            "updatedAt": i["updated_at"],
                            "stateId": by_name.get(
                                i["state_id"], i["state_id"]
                            ),
                            "projectId": i["project_id"],
                            "assigneeId": i["assignee_id"],
                            "creatorId": i["creator_id"],
                            "dueDate": i["due_date"],
                            "parentId": uuids.get(i["parent_id"]),
                            "labelIds": i["label_ids"],
                            "comments": comments.get(i["id"], []),
                        }
                        for i in issues
                        if i["team_id"] == team["id"]
                    ],
                }
            )
        if teams:
            teams[0]["members"] = [
                {
                    "id": u["id"],
                    "name": u["name"],
                    "displayName": u["display_name"],
                    "email": u["email"],
                    "active": u["is_active"],
                    "admin": False,
                    "updatedAt": u["updated_at"],
                }
                for u in data["users"]
            ]
        fixture: dict = {
            "teams": teams,
            "labels": [
                {"id": label["id"], "name": label["name"]}
                for label in data.get("issue_labels", [])
            ],
        }
        if data.get("users"):
            active = [u["email"] for u in data["users"] if u["is_active"]]
            fixture["organization"] = {"urlKey": wire.workspace_slug(active)}
        return fixture

    async def load(self, data: dict) -> None:
        """Replace the company's Linear, keeping what the benchmark's
        server answers that Linear's API does not hold: an issue's ID as
        the data names it, its estimate, links and lifecycle stamps, and the
        teams', people's and labels' own rows.

        Args:
            data (dict): the data as the benchmark publishes it.
        """
        await super().load(data)
        users = data.get("users", [])
        states = {
            (s["team_id"], s["name"]): s["id"]
            for s in data.get("workflow_states", [])
        }
        issues = {}
        for issue in data.get("issues", []):
            state = states.get(
                (issue["team_id"], issue["state_id"]), issue["state_id"]
            )
            issues[issue["uuid"]] = {**issue, "state": state}
        self.published = {
            "issues": issues,
            "users": {u["id"]: u for u in users},
            "teams": {t["id"]: t for t in data.get("teams", [])},
            "labels": {
                label["id"]: label for label in data.get("issue_labels", [])
            },
            "loaded": {
                "at": await self.clock.now() or datetime.now(UTC).isoformat()
            },
        }
        active = [u["email"] for u in users if u["is_active"]]
        self.workspace = wire.workspace_slug(active)
        self.lifecycles = {}
        self.followed = {}

    async def ask(self, operation: str, **variables: Any) -> dict:
        """One operation of Linear's API.

        Args:
            operation (str): the operation, as Mirage's client names it.
            **variables (Any): its variables.
        """
        body = {"query": QUERIES[operation], "variables": variables}
        return (await self.call("POST", "/graphql", body))["data"]

    async def teams(self) -> list[dict]:
        return (await self.ask("Teams", first=EVERY))["teams"]["nodes"]

    async def under_teams(self, kind: str) -> list[dict]:
        """Every team's rows of one kind, each once: every team lists the
        workspace's labels.

        Args:
            kind (str): ``issues``, ``members``, ``labels`` or ``projects``.
        """
        rows: dict[str, dict] = {}
        for team in await self.teams():
            found = await self.ask(
                f"Team{kind.capitalize()}", teamId=team["id"], first=EVERY
            )
            for row in found["team"][kind]["nodes"]:
                rows.setdefault(row["id"], row)
        return list(rows.values())

    async def since(self, value: str) -> datetime:
        """The moment a date or a span back from now, such as ``-P2D``,
        names.

        Args:
            value (str): the date or the span.
        """
        span = SPAN.fullmatch(value)
        if span is None:
            at = datetime.fromisoformat(value.replace("Z", "+00:00"))
            return at if at.tzinfo else at.replace(tzinfo=UTC)
        days, hours, minutes = (int(part or 0) for part in span.groups())
        now = await self.clock.now() or datetime.now(UTC).isoformat()
        return datetime.fromisoformat(now) - timedelta(
            days=days, hours=hours, minutes=minutes
        )

    async def view(self) -> View:
        """What answers are shaped by right now."""
        teams = await self.teams()
        nodes = [s for t in teams for s in t["states"]["nodes"]]
        people = {
            u["id"]: u.get("name")
            for u in self.published.get("users", {}).values()
        }
        for member in await self.under_teams("members"):
            people.setdefault(member["id"], member.get("name"))
        caller = self.user().lower()
        asking = next(
            (
                u
                for u in self.published.get("users", {}).values()
                if u["email"].lower() == caller
            ),
            None,
        )
        return View(
            types={s["id"]: s.get("type") for s in nodes},
            states={s["id"]: s["name"] for s in nodes},
            people=people,
            actor=wire.actor_handle(asking),
            zone=self.clock.timezone,
            now=await self.clock.now() or datetime.now(UTC).isoformat(),
        )

    def wire_ids(self, issue_id: str) -> tuple[str, str | None]:
        """An issue's ID and uuid as the benchmark's server answers them:
        the data's ID and uuid for a seeded issue, ``issue_`` and 32 hex
        digits and no uuid for one made since.

        Args:
            issue_id (str): the issue's ID in Linear's API.
        """
        seeded = self.published.get("issues", {}).get(issue_id)
        if seeded is not None:
            return seeded["id"], seeded["uuid"]
        return "issue_" + issue_id.replace("-", ""), None

    async def moves(self, issue: dict) -> list[dict]:
        """Every move of the issue's state the mock recorded, in order,
        whoever made it: these tools, or Mirage's CLI writing past them.

        Args:
            issue (dict): the issue as Linear's API answers it.
        """
        found = await self.ask(
            "IssueHistory", issueId=issue["id"], first=EVERY
        )
        history = (found.get("issue") or {}).get("history") or {}
        # Linear lists the newest move first.
        return (history.get("nodes") or [])[::-1]

    async def lifecycle(self, issue: dict, view: View) -> wire.Lifecycle:
        """The issue's lifecycle, moved through each state it was moved to
        since it was last read, at the time it moved. The mock's history is
        the one record of moves: the issue's own state, read before it, may
        be older, so it starts a lifecycle and moves none. How many moves
        were applied is read after the history arrives, so two reads that
        overlap never apply the same move twice.

        Args:
            issue (dict): the issue as Linear's API answers it.
            view (View): the answer's view.
        """
        state = (issue.get("state") or {}).get("id") or ""
        moves = await self.moves(issue)
        applied = self.followed.get(issue["id"], 0)
        life = self.lifecycles.get(issue["id"])
        if life is None:
            seeded = self.published.get("issues", {}).get(issue["id"])
            if seeded is not None:
                stamps = {
                    "started": seeded.get("started_at"),
                    "completed": seeded.get("completed_at"),
                    "canceled": seeded.get("canceled_at"),
                }
                life = wire.Lifecycle(seeded["state"], stamps, [])
            else:
                began = (moves[0].get("fromState") or {}) if moves else {}
                start = began.get("id") or state
                life = wire.Lifecycle.created(
                    start, view.types.get(start), issue["createdAt"]
                )
            self.lifecycles[issue["id"]] = life
        for move in moves[applied:]:
            to = (move.get("toState") or {}).get("id")
            if to:
                life.follow(to, move["createdAt"], view.types)
        self.followed[issue["id"]] = max(applied, len(moves))
        return life

    async def row(
        self,
        issue: dict,
        view: View,
        detail: bool,
        life: wire.Lifecycle | None = None,
    ) -> dict:
        """An issue as the benchmark's server answers it. A seeded issue
        keeps the identifier and labels its data names it by, as that
        server echoes them, until its labels change.

        Args:
            issue (dict): the issue as Linear's API answers it.
            view (View): the answer's view.
            detail (bool): whether it carries its state history, as one
                issue read or written does and a list row does not.
            life (wire.Lifecycle | None): its lifecycle, when already
                read; read here otherwise.
        """
        issue_id, uuid = self.wire_ids(issue["id"])
        seeded = self.published.get("issues", {}).get(issue["id"]) or {}
        identifier, title = issue["identifier"], issue["title"]
        if life is None:
            life = await self.lifecycle(issue, view)
        state = reached(issue, life, view)
        held = issue["labels"]["nodes"]
        labels = [label["name"] for label in held]
        if seeded and {label["id"] for label in held} == set(
            seeded.get("label_ids") or []
        ):
            labels = list(seeded.get("labels") or [])
        row: dict[str, Any] = {
            "id": issue_id,
            "uuid": uuid,
            "identifier": seeded.get("identifier") if seeded else identifier,
            "number": int(identifier.rsplit("-", 1)[1]),
            "title": title,
            "description": issue["description"],
            "priority": wire.priority(issue["priority"]),
            "estimate": seeded.get("estimate"),
            "url": wire.issue_url(self.workspace, identifier, title),
        }
        branch = wire.branch_name(view.actor, identifier, title)
        if branch is not None:
            row["gitBranchName"] = branch
        row.update(
            {
                "createdAt": wire_time(issue["createdAt"], view.zone),
                "updatedAt": wire_time(issue["updatedAt"], view.zone),
                "archivedAt": wire_time(seeded.get("archived_at"), view.zone),
                "completedAt": wire_time(life.stamps["completed"], view.zone),
                "startedAt": wire_time(life.stamps["started"], view.zone),
                "canceledAt": wire_time(life.stamps["canceled"], view.zone),
                "dueDate": issue["dueDate"],
                "status": state.get("name"),
                "statusType": view.types.get(state.get("id")),
                "labels": labels,
                "links": seeded.get("links") or [],
            }
        )
        for key, ref in (("createdBy", "creator"), ("assignee", "assignee")):
            person = issue.get(ref)
            if person:
                row[key] = person.get("name") or view.people.get(person["id"])
                row[f"{key}Id"] = person["id"]
        if issue.get("project"):
            row["project"] = issue["project"]["name"]
            row["projectId"] = issue["project"]["id"]
        if issue.get("parent"):
            row["parentId"] = self.wire_ids(issue["parent"]["id"])[0]
        if issue.get("team"):
            row["team"] = issue["team"]["name"]
            row["teamId"] = issue["team"]["id"]
        if issue.get("cycle"):
            row["cycleId"] = issue["cycle"]["id"]
        row["timeInStatusMinutes"] = life.minutes(
            issue["createdAt"], view.now, view.types
        )
        row["isArchived"] = bool(seeded.get("is_archived", False))
        if detail:
            row["stateHistory"] = [
                {
                    "state": {
                        "id": s["state"],
                        "name": view.states.get(s["state"]),
                        "type": view.types.get(s["state"]),
                    },
                    "startedAt": wire_time(s["started_at"], view.zone),
                    "endedAt": wire_time(s["ended_at"], view.zone),
                }
                for s in life.history
            ]
        return row

    async def issue(self, handle: str) -> dict | None:
        """The issue a handle names: its ID as these tools answer it, its
        identifier in any case, or its uuid; None when none.

        Args:
            handle (str): the handle.
        """
        handle = handle.strip()
        hexed = ISSUE_ID.fullmatch(handle)
        if hexed:
            h = hexed.group(1)
            handle = f"{h[:8]}-{h[8:12]}-{h[12:16]}-{h[16:20]}-{h[20:]}"
        key = IDENTIFIER.fullmatch(handle)
        if key:
            handle = f"{key.group(1).upper()}-{key.group(2)}"
        for issue_id, seeded in self.published.get("issues", {}).items():
            if handle == seeded["id"]:
                handle = issue_id
        return (await self.ask("Issue", issueId=handle))["issue"]

    async def found(self, handle: str) -> dict:
        issue = await self.issue(handle)
        if issue is None:
            raise ValueError(f"Issue '{handle}' not found")
        return issue

    async def fields(self, team: dict, given: dict[str, Any]) -> dict:
        """An issue's fields as Linear takes them, people, states, labels
        and projects by id.

        Args:
            team (dict): the issue's team.
            given (dict[str, Any]): the fields as a caller names them, None
                for one left alone.
        """
        sent = {k: v for k, v in given.items() if v is not None}
        if "assignee" in sent:
            who = sent.pop("assignee")
            if who in ("null", ""):
                sent["assigneeId"] = None
            else:
                people = await self.under_teams("members")
                who = self.user() if who == "me" else who
                sent["assigneeId"] = named(people, who)["id"]
        if "state" in sent:
            states = team["states"]["nodes"]
            wanted = sent.pop("state")
            typed = [s for s in states if s.get("type") == str(wanted).lower()]
            sent["stateId"] = (typed[0] if typed else named(states, wanted))[
                "id"
            ]
        if "labels" in sent:
            labels = await self.under_teams("labels")
            sent["labelIds"] = [
                named(labels, label)["id"] for label in sent.pop("labels")
            ]
        if "project" in sent:
            projects = await self.under_teams("projects")
            sent["projectId"] = named(projects, sent.pop("project"))["id"]
        if "parentId" in sent:
            sent["parentId"] = (await self.found(sent["parentId"]))["id"]
        return sent

    @staticmethod
    def kept(row: dict, fields: list[str] | None) -> dict:
        """A row with only the keys ``fields`` names, its id always.

        Args:
            row (dict): the row.
            fields (list[str] | None): the keys; None or empty keeps all.
        """
        if not fields:
            return row
        wanted = set(fields) | {"id"}
        for key in list(wanted):
            if key in ("assignee", "createdBy", "project", "team"):
                wanted.add(f"{key}Id")
        return {k: v for k, v in row.items() if k in wanted}

    @tool()
    async def linear_list_teams(
        self,
        query: str | None = None,
        includeArchived: bool | None = False,
        orderBy: str = "updatedAt",
        limit: int = 50,
        cursor: str | None = None,
        createdAt: str | None = None,
        updatedAt: str | None = None,
    ) -> dict:
        """List the teams in the workspace; query matches a team's name."""
        rows = [
            wire.team_row(self.published.get("teams", {}).get(t["id"]) or t)
            for t in await self.teams()
        ]
        if query:
            rows = [
                r for r in rows if query.lower() in (r["name"] or "").lower()
            ]
        return self.paged("teams", rows, limit, cursor)

    @tool()
    async def linear_list_users(
        self,
        query: str | None = None,
        team: str | None = None,
        includeDisabled: bool | None = False,
        orderBy: str = "createdAt",
        limit: int = 50,
        cursor: str | None = None,
    ) -> dict:
        """List the people in the workspace; query matches a name or email."""
        users = list(self.published.get("users", {}).values())
        if not includeDisabled:
            users = [u for u in users if u.get("is_active", True)]
        if query:
            words = query.lower()
            users = [
                u
                for u in users
                if words in (u.get("name") or "").lower()
                or words in u["email"].lower()
            ]
        users.sort(
            key=lambda u: (u.get(orderBy.replace("At", "_at")) or "", u["id"]),
            reverse=True,
        )
        return self.paged(
            "users", [wire.user_row(u) for u in users], limit, cursor
        )

    @tool()
    async def linear_list_projects(
        self,
        query: str | None = None,
        team: str | None = None,
        limit: int = 50,
        cursor: str | None = None,
    ) -> dict:
        """List the projects; query matches a project's name."""
        projects = await self.under_teams("projects")
        if query:
            projects = [
                p for p in projects if query.lower() in p["name"].lower()
            ]
        return self.paged("projects", projects, limit, cursor)

    @tool()
    async def linear_list_issue_labels(
        self,
        team: str | None = None,
        name: str | None = None,
        includeArchived: bool | None = False,
        orderBy: str = "updatedAt",
        limit: int = 50,
        cursor: str | None = None,
    ) -> dict:
        """List the labels an issue can carry."""
        at = self.published.get("loaded", {}).get("at")
        stamp = wire_time(at, None)
        rows = []
        for label in sorted(
            await self.under_teams("labels"), key=lambda r: r["name"].lower()
        ):
            published = self.published.get("labels", {}).get(label["id"], {})
            if name and name.lower() not in label["name"].lower():
                continue
            rows.append(
                {
                    "id": label["id"],
                    "name": label["name"],
                    "color": published.get("color"),
                    "description": published.get("description"),
                    "team_id": published.get("team_id"),
                    "created_at": stamp,
                    "updated_at": stamp,
                    "retired_at": None,
                }
            )
        return self.paged("labels", rows, limit, cursor)

    @tool()
    async def linear_list_issue_statuses(
        self, team: str, limit: int = 50, cursor: str | None = None
    ) -> dict:
        """List a team's workflow states as {id, type, name, issueCount}
        rows in workflow order. A team is its name, key or ID."""
        found = named(await self.teams(), team)
        issues = await self.under_teams("issues")
        counts: dict[str, int] = {}
        for issue in issues:
            if (issue.get("team") or {}).get("id") == found["id"]:
                state = (issue.get("state") or {}).get("id")
                counts[state] = counts.get(state, 0) + 1
        rows = [
            {
                "id": s["id"],
                "type": s.get("type"),
                "name": s["name"],
                "issueCount": counts.get(s["id"], 0),
            }
            for s in found["states"]["nodes"]
        ]
        return self.paged("statuses", rows, limit, cursor)

    @staticmethod
    def paged(
        key: str, rows: list[dict], limit: int, cursor: str | None
    ) -> dict:
        """One page of a listing, after the row the cursor names.

        Args:
            key (str): what the rows are.
            rows (list[dict]): every row, in order.
            limit (int): the most on the page.
            cursor (str | None): the previous page's last row's id.
        """
        if cursor:
            ids = [r["id"] for r in rows]
            if cursor not in ids:
                raise ValueError(
                    f"Invalid cursor: {cursor!r} names no row of this listing"
                )
            rows = rows[ids.index(cursor) + 1 :]
        more = len(rows) > limit
        shown = rows[:limit]
        return wire.page(key, shown, shown[-1]["id"] if more else None)

    @tool()
    async def linear_list_issues(
        self,
        query: str | None = None,
        team: str | None = None,
        project: str | None = None,
        assignee: str | None = None,
        parentId: str | None = None,
        state: str | None = None,
        label: str | None = None,
        cycle: str | None = None,
        includeArchived: bool | None = False,
        orderBy: str = "updatedAt",
        limit: int = 50,
        cursor: str | None = None,
        createdAt: str | None = None,
        updatedAt: str | None = None,
        maxDescriptionChars: int | None = None,
        priority: int | None = None,
        fields: list[str] | None = None,
    ) -> dict:
        """List issues, newest first. query finds issues holding ANY of its
        words as a whole word, in any form (a word asked alone also by its
        start), and an issue's identifier that issue alone; assignee takes
        "me" and "null"; state a type, name or ID; createdAt and updatedAt a
        date or a span back such as -P2D. Long descriptions are cut;
        linear_get_issue has the whole."""
        issues = await self.under_teams("issues")
        if not includeArchived:
            seeded = self.published.get("issues", {})
            issues = [
                i
                for i in issues
                if not (seeded.get(i["id"]) or {}).get("is_archived")
            ]
        if query:
            found = await self.ask("IssueSearch", term=query, first=EVERY)
            hits = {node["id"] for node in found["searchIssues"]["nodes"]}
            issues = [i for i in issues if i["id"] in hits]
        if team:
            found = named(await self.teams(), team)
            issues = [
                i
                for i in issues
                if (i.get("team") or {}).get("id") == found["id"]
            ]
        if project:
            issues = [
                i
                for i in issues
                if i.get("project") and is_named(i["project"], project)
            ]
        if assignee == "null":
            issues = [i for i in issues if not i.get("assignee")]
        elif assignee:
            who = self.user() if assignee == "me" else assignee
            issues = [
                i
                for i in issues
                if i.get("assignee") and is_named(i["assignee"], who)
            ]
        if parentId:
            parent = await self.found(parentId)
            issues = [
                i
                for i in issues
                if (i.get("parent") or {}).get("id") == parent["id"]
            ]
        if label:
            issues = [
                i
                for i in issues
                if any(is_named(n, label) for n in i["labels"]["nodes"])
            ]
        if priority is not None:
            issues = [i for i in issues if i["priority"] == priority]
        for key, value in (("createdAt", createdAt), ("updatedAt", updatedAt)):
            if value:
                start = await self.since(value)
                issues = [i for i in issues if wire.instant(i[key]) >= start]
        view = await self.view()
        lives: dict[str, wire.Lifecycle] = {}
        if state:
            wanted = state.strip().lower()
            for i in issues:
                lives[i["id"]] = await self.lifecycle(i, view)
            issues = [
                i
                for i in issues
                if in_state(reached(i, lives[i["id"]], view), wanted, view)
            ]
        stamp = "createdAt" if orderBy == "createdAt" else "updatedAt"
        issues.sort(key=lambda i: wire.instant(i[stamp]), reverse=True)
        rows = [
            self.kept(
                wire.capped(
                    await self.row(
                        i,
                        view,
                        detail=bool(fields and "stateHistory" in fields),
                        life=lives.get(i["id"]),
                    ),
                    maxDescriptionChars,
                    wire.DESCRIPTION_PREFIX_CHARS,
                ),
                fields,
            )
            for i in issues
        ]
        return self.paged("issues", rows, limit, cursor)

    @tool()
    async def linear_get_issue(
        self,
        id: str,
        maxDescriptionChars: int | None = None,
        includeRelations: bool = False,
    ) -> dict:
        """Read an issue by its ID, identifier (such as OPS-12, in any case)
        or uuid; includeRelations adds its relations."""
        issue = await self.issue(id)
        if issue is None:
            return {
                "error": "issue_not_found",
                "message": f"Issue '{id}' not found",
            }
        row = await self.row(issue, await self.view(), detail=True)
        shaped: dict[str, Any] = {}
        for key, value in row.items():
            shaped[key] = value
            if key == "links":
                shaped["attachments"] = []
                shaped["documents"] = []
        shaped = wire.capped(shaped, maxDescriptionChars)
        if includeRelations:
            shaped["relations"] = {
                "blocks": [],
                "blockedBy": [],
                "relatedTo": [],
                "duplicateOf": None,
            }
        return shaped

    @tool()
    async def linear_get_attachments(self, issueId: str) -> list[dict] | dict:
        """List an issue's attachments: files and links."""
        if await self.issue(issueId) is None:
            message = f"Issue '{issueId}' not found"
            return {"error": "issue_not_found", "message": message}
        return []

    @tool()
    async def linear_list_documents(
        self,
        query: str | None = None,
        projectId: str | None = None,
        includeArchived: bool | None = False,
        limit: int = 50,
        cursor: str | None = None,
        fields: list[str] | None = None,
    ) -> dict:
        """List the workspace's documents, the latest updated first; query
        finds the ones whose title or text holds ANY of its words, the most
        held first. includeArchived changes nothing: no document here is
        archived."""
        view = await self.view()
        documents: dict[str, dict] = {}
        for team in await self.teams():
            found = await self.ask(
                "TeamDocuments", teamId=team["id"], first=EVERY
            )
            for document in found["documents"]["nodes"]:
                documents.setdefault(document["id"], document)
        undated = datetime.min.replace(tzinfo=UTC)
        listed = sorted(
            documents.values(),
            key=lambda d: (
                wire.instant(d["updatedAt"]) if d["updatedAt"] else undated
            ),
            reverse=True,
        )
        if query:
            held = {d["id"]: words_held(d, query) for d in listed}
            listed = sorted(
                (d for d in listed if held[d["id"]]),
                key=lambda d: -held[d["id"]],
            )
        rows = []
        for document in listed:
            project = document.get("project") or {}
            if projectId and projectId not in (
                project.get("id"),
                project.get("name"),
            ):
                continue
            row = {
                "id": document["id"],
                "title": document.get("title"),
                "url": document.get("url"),
                "createdAt": wire_time(document.get("createdAt"), view.zone),
                "updatedAt": wire_time(document.get("updatedAt"), view.zone),
                "project": project.get("name"),
            }
            rows.append(self.kept(row, fields))
        return self.paged("documents", rows, limit, cursor)

    async def comments(self, issue: dict) -> list[dict]:
        found = await self.ask(
            "IssueComments", issueId=issue["id"], first=EVERY
        )
        return found["issue"]["comments"]["nodes"]

    async def comment(self, issue: dict, comment_id: str) -> dict:
        """One of an issue's comments, read back after a write, which
        answers with its ID alone.

        Args:
            issue (dict): the issue as Linear's API answers it.
            comment_id (str): the comment's ID.
        """
        for comment in await self.comments(issue):
            if comment["id"] == comment_id:
                return comment
        raise ValueError(f"Comment '{comment_id}' not found")

    async def comment_row(self, comment: dict, issue: dict) -> dict:
        view = await self.view()
        issue_id = self.wire_ids(issue["id"])[0]
        return wire.comment_row(comment, issue_id, view.people, view.zone)

    @tool()
    async def linear_list_comments(
        self,
        issueId: str,
        orderBy: str = "updatedAt",
        limit: int = 50,
        cursor: str | None = None,
    ) -> dict:
        """List an issue's comments, the most recently updated first
        (orderBy=createdAt: the newest made first)."""
        issue = await self.found(issueId)
        stamp = "createdAt" if orderBy == "createdAt" else "updatedAt"
        found = sorted(
            await self.comments(issue),
            key=lambda c: wire.instant(c[stamp]),
            reverse=True,
        )
        rows = [await self.comment_row(c, issue) for c in found]
        return self.paged("comments", rows, limit, cursor)

    @tool()
    async def linear_create_comment(
        self,
        body: str,
        issueId: str | None = None,
        parentId: str | None = None,
    ) -> dict:
        """Comment on an issue, by its ID or identifier, such as OPS-12; a
        reply names the comment it answers as parentId and may leave issueId
        out: it joins that comment's thread, on its issue, and a reply to a
        reply joins the thread's first comment."""
        if parentId:
            parent = (await self.ask("Comment", id=parentId))["comment"]
            if parent is None:
                raise ValueError(f"Parent comment '{parentId}' not found")
            root = (parent.get("parent") or {}).get("id") or parent["id"]
            issue = await self.found(parent["issue"]["id"])
            sent = {"issueId": issue["id"], "parentId": root, "body": body}
        elif issueId is None:
            raise ValueError("issueId is required when parentId is absent")
        else:
            issue = await self.found(issueId)
            sent = {"issueId": issue["id"], "body": body}
        made = await self.ask("CommentCreate", input=sent)
        comment = await self.comment(
            issue, made["commentCreate"]["comment"]["id"]
        )
        return await self.comment_row(comment, issue)

    @tool()
    async def linear_update_comment(self, id: str, body: str) -> dict:
        """Change a comment's text."""
        made = await self.ask("CommentUpdate", id=id, input={"body": body})
        written = made["commentUpdate"]["comment"]
        issue = await self.found(written["issue"]["id"])
        return await self.comment_row(
            await self.comment(issue, written["id"]), issue
        )

    @tool()
    async def linear_create_issue(
        self,
        team: str,
        title: str,
        description: str | None = None,
        assignee: str | None = None,
        state: str | None = None,
        priority: int | None = None,
        labels: list[str] | None = None,
        dueDate: str | None = None,
        parentId: str | None = None,
        project: str | None = None,
    ) -> dict:
        """Create an issue. A team, assignee, state, label and project is
        its name or ID; priority is 0 none, 1 urgent, 2 high, 3 medium, 4
        low."""
        found = named(await self.teams(), team)
        given = {
            "title": title,
            "description": description,
            "assignee": assignee,
            "state": state,
            "priority": priority,
            "labels": labels,
            "dueDate": dueDate,
            "parentId": parentId,
            "project": project,
        }
        fields = await self.fields(found, given)
        made = await self.ask(
            "IssueCreate", input={"teamId": found["id"], **fields}
        )
        issue = await self.found(made["issueCreate"]["issue"]["id"])
        return await self.row(issue, await self.view(), detail=True)

    @tool()
    async def linear_update_issue(
        self,
        id: str,
        title: str | None = None,
        description: str | None = None,
        patch: list[dict] | None = None,
        assignee: str | None = None,
        state: str | None = None,
        priority: int | None = None,
        labels: list[str] | None = None,
        addLabels: list[str] | None = None,
        removeLabels: list[str] | None = None,
        dueDate: str | None = None,
        parentId: str | None = None,
        project: str | None = None,
    ) -> dict:
        """Change the given fields of an issue. patch edits its description
        in place: operations such as {"op": "replace", "old_string",
        "new_string"}, each anchor matching exactly once."""
        issue = await self.found(id)
        if patch is not None:
            if description is not None:
                raise ValueError(PATCH_AND_DESCRIPTION)
            description = patched(issue["description"] or "", patch)
        if addLabels or removeLabels:
            held = [label["name"] for label in issue["labels"]["nodes"]]
            dropped = {name.lower() for name in removeLabels or []}
            labels = [
                n
                for n in (labels or held) + (addLabels or [])
                if n.lower() not in dropped
            ]
            labels = list(dict.fromkeys(labels))
        given = {
            "title": title,
            "description": description,
            "assignee": assignee,
            "state": state,
            "priority": priority,
            "labels": labels,
            "dueDate": dueDate,
            "parentId": parentId,
            "project": project,
        }
        team = named(await self.teams(), issue["team"]["id"])
        fields = await self.fields(team, given)
        await self.ask("IssueUpdate", id=issue["id"], input=fields)
        return await self.row(
            await self.found(issue["id"]), await self.view(), detail=True
        )

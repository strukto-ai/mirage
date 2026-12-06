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
from datetime import UTC, datetime, timedelta
from typing import Any

from agentenv_protocol import environment_card, tool
from mocks.service import Service

# More rows than any list of the company's holds.
EVERY = 10_000
SPAN = re.compile(r"-P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?)?")
# The workspace's url key, as an issue link spells it.
URL_KEY = re.compile(r"https://linear\.app/([^/]+)/issue/")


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


@environment_card(name="linear")
class Linear(Service):
    """The company's Linear."""

    name = "linear"
    scheme = ""

    @staticmethod
    def fixture(data: dict) -> dict:
        """Teams, each with what the company keeps under it, and the
        workspace: its labels, which every team lists as Linear's do, and
        the url key its issue links spell. The mock files a person under
        one team and finds them from any.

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
        keys = {URL_KEY.match(i.get("url") or "") for i in issues}
        found = sorted({m.group(1) for m in keys if m is not None})
        if found:
            fixture["organization"] = {"urlKey": found[0]}
        return fixture

    async def ask(self, operation: str, **variables: Any) -> dict:
        """One operation of Linear's API. The mock answers it by its name
        with every field, so none are listed.

        Args:
            operation (str): the operation, as Mirage's client names it.
            **variables (Any): its variables.
        """
        body = {"query": f"query {operation}", "variables": variables}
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
            at = datetime.fromisoformat(value)
            return at if at.tzinfo else at.replace(tzinfo=UTC)
        days, hours, minutes = (int(part or 0) for part in span.groups())
        now = await self.clock.now() or datetime.now(UTC).isoformat()
        return datetime.fromisoformat(now) - timedelta(
            days=days, hours=hours, minutes=minutes
        )

    async def fields(self, team: dict, given: dict[str, Any]) -> dict:
        """An issue's fields as Linear takes them, people, states and
        labels by id.

        Args:
            team (dict): the issue's team.
            given (dict[str, Any]): the fields as a caller names them, None
                for one left alone.
        """
        sent = {k: v for k, v in given.items() if v is not None}
        if "assignee" in sent:
            who = sent.pop("assignee")
            people = await self.under_teams("members")
            who = self.user() if who == "me" else who
            sent["assigneeId"] = named(people, who)["id"]
        if "state" in sent:
            states = team["states"]["nodes"]
            sent["stateId"] = named(states, sent.pop("state"))["id"]
        if "labels" in sent:
            labels = await self.under_teams("labels")
            sent["labelIds"] = [
                named(labels, label)["id"] for label in sent.pop("labels")
            ]
        if "parentId" in sent:
            sent["parentId"] = (await self.issue(sent["parentId"]))["id"]
        return sent

    async def issue(self, issue_id: str) -> dict:
        found = (await self.ask("Issue", issueId=issue_id))["issue"]
        if found is None:
            raise ValueError(f"Entity not found: Issue {issue_id}")
        return found

    @tool()
    async def linear_list_teams(self) -> dict:
        """List the teams, each with its workflow states."""
        return {"teams": await self.teams()}

    @tool()
    async def linear_list_users(self) -> dict:
        """List everyone in the workspace."""
        return {"users": await self.under_teams("members")}

    @tool()
    async def linear_list_projects(self) -> dict:
        """List the projects."""
        return {"projects": await self.under_teams("projects")}

    @tool()
    async def linear_list_issue_labels(self) -> dict:
        """List the labels an issue can have."""
        return {"labels": await self.under_teams("labels")}

    @tool()
    async def linear_list_issue_statuses(self, team: str) -> dict:
        """List a team's workflow states. A team is its name, key or ID."""
        return {"statuses": named(await self.teams(), team)["states"]["nodes"]}

    @tool()
    async def linear_list_issues(
        self,
        query: str | None = None,
        team: str | None = None,
        state: str | None = None,
        assignee: str | None = None,
        createdAt: str | None = None,
        updatedAt: str | None = None,
        orderBy: str = "updatedAt",
        limit: int = 50,
    ) -> dict:
        """List issues, newest first. createdAt and updatedAt keep those
        from a date, or a span back from now such as -P2D; orderBy is
        createdAt or updatedAt."""
        issues = await self.under_teams("issues")
        if query:
            found = await self.ask("IssueSearch", term=query, first=EVERY)
            ids = {node["id"] for node in found["searchIssues"]["nodes"]}
            issues = [i for i in issues if i["id"] in ids]
        who = self.user() if assignee == "me" else assignee
        for key, wanted in (
            ("team", team),
            ("state", state),
            ("assignee", who),
        ):
            if wanted:
                issues = [i for i in issues if is_named(i[key] or {}, wanted)]
        for key, value in (("createdAt", createdAt), ("updatedAt", updatedAt)):
            if value:
                start = await self.since(value)
                issues = [
                    i
                    for i in issues
                    if datetime.fromisoformat(i[key]) >= start
                ]
        issues.sort(
            key=lambda i: datetime.fromisoformat(i[orderBy]), reverse=True
        )
        return {"issues": issues[:limit], "hasNextPage": len(issues) > limit}

    @tool()
    async def linear_get_issue(self, id: str) -> dict:
        """Read an issue by its ID, such as OPS-12."""
        return await self.issue(id)

    @tool()
    async def linear_list_comments(self, issueId: str) -> dict:
        """List an issue's comments, oldest first."""
        issue = await self.issue(issueId)
        found = await self.ask(
            "IssueComments", issueId=issue["id"], first=EVERY
        )
        return {"comments": found["issue"]["comments"]["nodes"]}

    @tool()
    async def linear_create_comment(self, issueId: str, body: str) -> dict:
        """Comment on an issue."""
        comment = {"issueId": issueId, "body": body}
        return await self.ask("CommentCreate", input=comment)

    @tool()
    async def linear_update_comment(self, id: str, body: str) -> dict:
        """Change a comment's text."""
        return await self.ask("CommentUpdate", id=id, input={"body": body})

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
    ) -> dict:
        """Create an issue. A team, assignee, state and label is its name
        or ID; priority is 1 urgent, 2 high, 3 medium, 4 low."""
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
        }
        fields = await self.fields(found, given)
        made = await self.ask(
            "IssueCreate", input={"teamId": found["id"], **fields}
        )
        return await self.issue(made["issueCreate"]["issue"]["id"])

    @tool()
    async def linear_update_issue(
        self,
        id: str,
        title: str | None = None,
        description: str | None = None,
        assignee: str | None = None,
        state: str | None = None,
        priority: int | None = None,
        labels: list[str] | None = None,
        dueDate: str | None = None,
        parentId: str | None = None,
    ) -> dict:
        """Change the given fields of an issue."""
        issue = await self.issue(id)
        given = {
            "title": title,
            "description": description,
            "assignee": assignee,
            "state": state,
            "priority": priority,
            "labels": labels,
            "dueDate": dueDate,
            "parentId": parentId,
        }
        team = named(await self.teams(), issue["team"]["id"])
        fields = await self.fields(team, given)
        await self.ask("IssueUpdate", id=issue["id"], input=fields)
        return await self.issue(issue["id"])

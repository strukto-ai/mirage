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

from agentenv_protocol import environment_card, tool
from mocks.mock import MOCKS
from mocks.service import Service

# The company keeps every activity as a note of some type.
ACTIVITIES = {
    "NOTE": "notes",
    "CALL": "calls",
    "EMAIL": "emails",
    "MEETING": "meetings",
    "TASK": "tasks",
}
# The properties an activity's subject and body become.
TEXTS = {
    "notes": (None, "hs_note_body"),
    "calls": ("hs_call_title", "hs_call_body"),
    "emails": ("hs_email_subject", "hs_email_text"),
    "meetings": ("hs_meeting_title", "hs_meeting_body"),
    "tasks": ("hs_task_subject", "hs_task_body"),
}
KINDS = ("contacts", "companies", "deals", "tickets", *ACTIVITIES.values())
# Properties HubSpot keeps itself, or that only this data has.
DROPPED = {
    "full_name",
    "contact_id",
    "company_id",
    "contact_ids",
    "company_ids",
    "createdate",
    "hs_object_id",
    "hs_lastmodifieddate",
    "is_internal",
    "hubspot_owner_id",
}
TICKET_DROPPED = {
    "status",
    "priority",
    "pipeline",
    "category",
    "source",
    "closedate",
}


def kind_of(name: str) -> str:
    """An object type as HubSpot's paths spell it.

    Args:
        name (str): ``DEAL``, ``deal`` or ``deals``.
    """
    plain = name.lower().removesuffix("_event")
    for kind in KINDS:
        if plain in (kind, kind.removesuffix("s")):
            return kind
    return "companies" if plain == "company" else plain


def moment(value: str) -> str:
    return value if "T" in value else f"{value}T00:00:00.000Z"


def properties(kind: str, given: dict, created: str) -> dict[str, str]:
    """A record's properties under HubSpot's own names.

    Args:
        kind (str): the object type.
        given (dict): the properties as the benchmark publishes them.
        created (str): when the record was created.
    """
    held = {k: v for k, v in given.items() if v not in (None, "", [])}
    if kind in TEXTS:
        title, body = TEXTS[kind]
        subject = held.get("subject", "")
        texts = {body: held.get("body") or subject}
        if title is not None and subject:
            texts[title] = subject
        return {**texts, "hs_timestamp": held.get("createdate", created)}
    dropped = DROPPED | (TICKET_DROPPED if kind == "tickets" else set())
    out = {
        k: str(v)
        for k, v in held.items()
        if k not in dropped and not k.startswith("crm_")
    }
    if "full_name" in held:
        first, _, last = held["full_name"].partition(" ")
        out |= {"firstname": first, "lastname": last}
    if kind == "deals":
        out["pipeline"] = "default"
    if kind == "tickets":
        closed = held.get("status") == "CLOSED"
        out |= {
            "hs_pipeline": "0",
            "hs_pipeline_stage": "4" if closed else "1",
            "hs_ticket_priority": held.get("priority", "MEDIUM"),
        }
    return out


@environment_card(name="hubspot")
class HubSpot(Service):
    """The company's HubSpot."""

    name = "hubspot"

    @staticmethod
    def fixture(data: dict) -> dict:
        """The CRM's records with the numeric IDs HubSpot gives them, on
        the properties and pipelines every HubSpot account starts with.

        Args:
            data (dict): the data as the benchmark publishes it.
        """
        standard = json.loads((MOCKS / "fixtures/hubspot/v1.json").read_text())
        settings = [s for s in standard["settings"] if s["kind"] != "owners"]
        ids: dict[str, str] = {}
        for number, owner in enumerate(data.get("owners", [])):
            ids[owner["id"]] = str(700 + number)
            row = {
                "id": ids[owner["id"]],
                "email": owner["email"],
                "type": "PERSON",
                "firstName": owner["first_name"],
                "lastName": owner["last_name"],
                "userId": 1700 + number,
                "createdAt": "2026-01-05T09:00:00.000Z",
                "updatedAt": "2026-01-05T09:00:00.000Z",
                "archived": not owner["is_active"],
            }
            settings.append({"kind": "owners", "id": row["id"], "data": row})
        records, kinds = [], {}
        for number, item in enumerate(data.get("objects", [])):
            given, kind = item["properties"], item["object_type"]
            if kind == "notes":
                kind = ACTIVITIES.get(given.get("type"), "notes")
            ids[item["id"]], kinds[item["id"]] = str(100001 + number), kind
            created = moment(item["created_at"])
            held = properties(kind, given, created)
            if given.get("hubspot_owner_id") in ids:
                held["hubspot_owner_id"] = ids[given["hubspot_owner_id"]]
            records.append(
                {
                    "kind": kind,
                    "id": ids[item["id"]],
                    "properties": held,
                    "createdAt": created,
                    "updatedAt": moment(item["updated_at"]),
                }
            )
        known = {(s["kind"], s["id"]) for s in settings}
        for record in records:
            for name in record["properties"]:
                kind = f"properties/{record['kind']}"
                if (kind, name) in known:
                    continue
                known.add((kind, name))
                text = {
                    "name": name,
                    "label": name,
                    "type": "string",
                    "fieldType": "text",
                    "groupName": "other",
                    "options": [],
                }
                settings.append({"kind": kind, "id": name, "data": text})
        links = {
            (kinds[a["from_id"]], ids[a["from_id"]])
            + (kinds[a["to_id"]], ids[a["to_id"]])
            for a in data.get("associations", [])
        }
        return {
            "settings": settings,
            "records": records,
            "links": [
                {"fromKind": a, "fromId": b, "toKind": c, "toId": d}
                for a, b, c, d in sorted(links)
            ],
        }

    @tool()
    async def search_crm_objects(
        self,
        objectType: str,
        query: str | None = None,
        filterGroups: list[dict] | None = None,
        properties: list[str] | None = None,
        sorts: list[dict] | None = None,
        limit: int = 10,
        offset: int = 0,
    ) -> dict:
        """Find CRM records by a text, or by filters as HubSpot's search
        takes them."""
        asked: dict[str, Any] = {
            "query": query,
            "filterGroups": filterGroups,
            "properties": properties,
            "sorts": sorts,
        }
        body = {k: v for k, v in asked.items() if v}
        page = {"limit": limit, "after": str(offset)}
        path = f"/crm/v3/objects/{kind_of(objectType)}/search"
        return await self.call("POST", path, {**body, **page})

    @tool()
    async def get_crm_objects(
        self,
        objectType: str,
        objectIds: list[str | int],
        properties: list[str] | None = None,
    ) -> dict:
        """Read CRM records by ID."""
        body: dict[str, Any] = {"inputs": [{"id": str(i)} for i in objectIds]}
        if properties:
            body["properties"] = properties
        path = f"/crm/v3/objects/{kind_of(objectType)}/batch/read"
        return await self.call("POST", path, body)

    @tool()
    async def manage_crm_objects(
        self,
        createRequest: dict | None = None,
        updateRequest: dict | None = None,
        confirmationStatus: str | None = None,
    ) -> dict:
        """Create or change CRM records, each {"objectType", "properties"}
        with its "objectId" to change it, under "objects"."""
        results: list[dict] = []
        for verb, request in (
            ("create", createRequest),
            ("update", updateRequest),
        ):
            for item in (request or {}).get("objects", []):
                row = {"properties": item["properties"]}
                if verb == "update":
                    row["id"] = str(item["objectId"])
                path = f"/crm/v3/objects/{kind_of(item['objectType'])}"
                answer = await self.call(
                    "POST", f"{path}/batch/{verb}", {"inputs": [row]}
                )
                results += answer["results"]
        return {"results": results}

    @tool()
    async def search_properties(
        self, objectType: str, keywords: list[str] | None = None
    ) -> dict:
        """List an object type's properties, or those whose name holds one
        of the keywords."""
        path = f"/crm/v3/properties/{kind_of(objectType)}"
        rows = (await self.call("GET", path))["results"]
        words = [word.lower() for word in keywords or [""]]
        return {
            "results": [
                row
                for row in rows
                if any(
                    w in f"{row['name']} {row['label']}".lower() for w in words
                )
            ]
        }

    @tool()
    async def search_owners(self, searchQuery: str = "") -> dict:
        """List the people who can own records, or those a text names."""
        page = {"limit": "500"}
        rows = (await self.call("GET", "/crm/v3/owners", params=page))[
            "results"
        ]
        words = searchQuery.lower()
        return {
            "results": [
                row
                for row in rows
                if words
                in f"{row['firstName']} {row['lastName']} {row['email']}".lower()
            ]
        }

    @tool()
    async def get_user_details(self) -> dict:
        """The account, and you as an owner of its records."""
        account = await self.call("GET", "/account-info/v3/details")
        owners = (await self.search_owners(self.user()))["results"]
        return {"account": account, "owner": next(iter(owners), None)}

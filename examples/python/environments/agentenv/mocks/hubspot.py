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

import functools
import json
from datetime import UTC, datetime
from typing import Any
from zoneinfo import ZoneInfo

from agentenv_protocol import environment_card, tool
from mocks import hubspot_pipelines as pipelines
from mocks.mock import MOCKS, Mock
from mocks.service import Service

# The account's time zone where the data names none.
ACCOUNT_ZONE = "America/Chicago"
# When the account's own settings were made.
SETTINGS_STAMP = "2026-01-05T09:00:00.000Z"
# Each object type's ID, as a record's link in the account spells it.
TYPE_IDS = {
    "contacts": "0-1",
    "companies": "0-2",
    "deals": "0-3",
    "tickets": "0-5",
    "notes": "0-46",
    "calls": "0-48",
    "emails": "0-49",
    "meetings": "0-47",
    "tasks": "0-27",
}
SEARCH_LINK_QUERY = (
    "utm_source=app_16228553_mcp&utm_medium=ai_agent&utm_campaign=search"
)
# An ID no record holds, for a filter that keeps none.
NO_RECORD = "0"
# The most owners HubSpot answers on one page.
OWNERS_PAGE = 100
# The object types a person reads and writes, and whether they write them.
OBJECT_ACCESS = {
    "CONTACT": "AVAILABLE",
    "COMPANY": "AVAILABLE",
    "DEAL": "AVAILABLE",
    "TICKET": "AVAILABLE",
    "NOTE": "AVAILABLE",
    "USER": "NOT_AVAILABLE",
    "TASK": "AVAILABLE",
    "CALL": "AVAILABLE",
    "EMAIL": "AVAILABLE",
    "MEETING_EVENT": "AVAILABLE",
}
FETCH_LINK_QUERY = (
    "utm_source=app_16228553_mcp&utm_medium=ai_agent&utm_campaign=fetch"
)
TICKET_CATEGORIES = {
    "application_review",
    "billing_dispute",
    "lease_prep",
    "locator_request",
    "move_in_coordination",
    "move_out_coordination",
    "owner_request",
    "renewal_paperwork",
    "resident_request",
    "tour_followup",
}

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


class Minter:
    """The numeric ids the benchmark's HubSpot server gives the records it
    loads: blake2b of the record's key folded into its kind's range, the
    key hashed again with ``#n`` while the id is taken, so an id an agent
    or a judge holds names the same record here."""

    def __init__(self) -> None:
        self.taken: dict[str, set[int]] = {}

    def mint(self, kind: str, key: str) -> int:
        """The id of one record.

        Args:
            kind (str): ``object``, ``owner`` or ``user``.
            key (str): the record's key, such as ``object:deal_f62``.
        """
        taken = self.taken.setdefault(kind, set())
        suffix, tried = 0, key
        while True:
            minted = pipelines.mint(kind, tried)
            if minted not in taken:
                taken.add(minted)
                return minted
            suffix += 1
            tried = f"{key}#{suffix}"


@functools.cache
def standard_settings() -> str:
    """The properties and pipelines every HubSpot account starts with, a
    row a line, read once: the mock's start reads them, before it serves
    any request."""
    return (MOCKS / "fixtures/hubspot/v1/settings.jsonl").read_text()


def minted_ids(data: dict) -> dict[str, str]:
    """The ID the benchmark's HubSpot server gives each owner, owner's
    user and record of the company's data, by the key it mints from:
    ``owner:<slug>``, ``user:<slug>`` and ``object:<slug>``.

    Args:
        data (dict): the data as the benchmark publishes it.
    """
    minter, out = Minter(), {}
    for owner in data.get("owners", []):
        for kind in ("owner", "user"):
            key = f"{kind}:{owner['id']}"
            out[key] = str(minter.mint(kind, key))
    for item in data.get("objects", []):
        key = f"object:{item['id']}"
        out[key] = str(minter.mint("object", key))
    return out


def moment(value: str, zone: ZoneInfo) -> str:
    """A time of the published data in UTC, as HubSpot writes one.

    Args:
        value (str): a day, which begins at midnight in ``zone``, or a time,
            in UTC unless it says otherwise.
        zone (ZoneInfo): the account's time zone.
    """
    at = datetime.fromisoformat(value)
    if at.tzinfo is None:
        at = at.replace(
            tzinfo=zone if len(value) == len("YYYY-MM-DD") else UTC
        )
    text = at.astimezone(UTC).isoformat(timespec="milliseconds")
    return text.replace("+00:00", "Z")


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
        key = held.get("dealstage")
        pipeline, stage = pipelines.placed("deals", held.get("pipeline"), key)
        out["pipeline"] = pipeline
        if stage is not None:
            out["dealstage"] = stage
        out |= pipelines.deal_flags(key)
    if kind == "tickets":
        status = str(held.get("status") or "").upper()
        key = pipelines.TICKET_STATUS.get(status)
        pipeline, stage = pipelines.placed(
            "tickets", held.get("pipeline"), key
        )
        out["hs_pipeline"] = pipeline
        if stage is not None or status:
            out["hs_pipeline_stage"] = stage or status
        if held.get("priority"):
            out["hs_ticket_priority"] = str(held["priority"]).upper()
        category = held.get("category")
        if category:
            known = str(category).lower() in TICKET_CATEGORIES
            out["hs_ticket_category"] = (
                str(category).upper() if known else str(category)
            )
        if held.get("source"):
            out["source_type"] = str(held["source"]).upper()
    return out


@environment_card(name="hubspot")
class HubSpot(Service):
    """The company's HubSpot."""

    name = "hubspot"

    def __init__(self, mock: Mock) -> None:
        super().__init__(mock)
        self.ids: dict[str, str] = {}
        self.portal: int | None = None

    async def load(self, data: dict) -> None:
        """Replace the company's HubSpot, keeping each owner's and
        record's ID by its slug: the benchmark's server takes the slug
        wherever it takes the ID.

        Args:
            data (dict): the data as the benchmark publishes it.
        """
        await super().load(data)
        self.ids = minted_ids(data)
        self.portal = data.get("portal_id")

    def owner(self, value: Any) -> Any:
        return self.ids.get(f"owner:{value}", value)

    def record(self, value: Any) -> Any:
        return self.ids.get(f"object:{value}", value)

    @staticmethod
    def fixture(data: dict) -> dict:
        """The CRM's records with the numeric IDs HubSpot gives them, on
        the properties and pipelines every HubSpot account starts with.
        Each association is linked both ways, as HubSpot's API links one.

        Args:
            data (dict): the data as the benchmark publishes it.
        """
        standard = [
            json.loads(line) for line in standard_settings().splitlines()
        ]
        mine = ("owners", "pipelines/deals", "pipelines/tickets")
        settings = [s for s in standard if s["kind"] not in mine]
        settings += pipelines.settings(SETTINGS_STAMP)
        zone = ZoneInfo(data.get("account_timezone") or ACCOUNT_ZONE)
        if data.get("portal_id"):
            account = {"portalId": data["portal_id"], "timeZone": zone.key}
            settings.append(
                {"kind": "account", "id": "account", "data": account}
            )
        minted = minted_ids(data)
        ids = {
            key.split(":", 1)[1]: value
            for key, value in minted.items()
            if key.startswith(("owner:", "object:"))
        }
        # The mock's pages of owners go by number.
        for owner in sorted(
            data.get("owners", []),
            key=lambda o: int(minted[f"owner:{o['id']}"]),
        ):
            slug = str(owner["id"])
            row = {
                "id": minted[f"owner:{slug}"],
                "email": owner["email"],
                "type": "PERSON",
                "firstName": owner["first_name"],
                "lastName": owner["last_name"],
                "userId": int(minted[f"user:{slug}"]),
                "createdAt": SETTINGS_STAMP,
                "updatedAt": SETTINGS_STAMP,
                "archived": not owner["is_active"],
            }
            settings.append({"kind": "owners", "id": row["id"], "data": row})
        times = {
            (p["object_type"], p["name"])
            for p in data.get("properties", [])
            if p["type"] == "datetime"
        }
        records, kinds = [], {}
        for item in data.get("objects", []):
            kind = item["object_type"]
            given = {
                name: moment(value, zone)
                if value and (kind, name) in times
                else value
                for name, value in item["properties"].items()
            }
            if kind == "notes":
                kind = ACTIVITIES.get(given.get("type"), "notes")
            kinds[item["id"]] = kind
            created = moment(item["created_at"], zone)
            held = properties(kind, given, created)
            if given.get("hubspot_owner_id") in ids:
                held["hubspot_owner_id"] = ids[given["hubspot_owner_id"]]
            records.append(
                {
                    "kind": kind,
                    "id": ids[item["id"]],
                    "properties": held,
                    "createdAt": created,
                    "updatedAt": moment(item["updated_at"], zone),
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
        ends = [
            (
                (kinds[a["from_id"]], ids[a["from_id"]]),
                (kinds[a["to_id"]], ids[a["to_id"]]),
            )
            for a in data.get("associations", [])
        ]
        links = {one + other for one, other in ends}
        links |= {other + one for one, other in ends}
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
        chatInsights: dict | None = None,
    ) -> dict:
        """Find CRM records by a text, or by filters as HubSpot's search
        takes them; a filter group's associatedWith keeps the records
        associated with the given ones."""
        kind = kind_of(objectType)
        groups = [
            await self.narrowed(kind, group) for group in filterGroups or []
        ]
        asked: dict[str, Any] = {
            "query": query,
            "filterGroups": groups,
            "properties": properties,
            "sorts": sorts,
        }
        body = {k: v for k, v in asked.items() if v}
        page = {"limit": limit, "after": str(offset)}
        path = f"/crm/v3/objects/{kind}/search"
        answer = await self.call("POST", path, {**body, **page})
        found = [
            {
                "id": int(r["id"]),
                "properties": r.get("properties", {}),
                "displayName": self.fetched(kind, r)["displayName"],
            }
            for r in answer.get("results", [])
        ]
        shown: dict[str, Any] = {
            "results": found,
            "total": answer.get("total", 0),
        }
        if found:
            link = f"https://app.hubspot.com/contacts/{self.portal}/record"
            type_id = TYPE_IDS.get(kind, kind)
            shown["urlTemplate"] = (
                f"{link}/{type_id}/{{id}}?{SEARCH_LINK_QUERY}"
            )
        shown["offset"] = offset + len(found)
        return shown

    async def narrowed(self, kind: str, group: dict) -> dict:
        """A filter group as HubSpot's search takes it: each associatedWith
        entry becomes the IDs of the records of ``kind`` associated with any
        of its records.

        Args:
            kind (str): the type searched, as HubSpot's paths spell it.
            group (dict): ``{"filters", "associatedWith"}``.
        """
        filters = [
            {**f, "operator": str(f["operator"]).upper()}
            if f.get("operator")
            else f
            for f in group.get("filters") or []
        ]
        for entry in group.get("associatedWith") or []:
            other = kind_of(entry["objectType"])
            linked: set[str] = set()
            for given in entry.get("objectIdValues") or []:
                held = f"/crm/v4/objects/{other}/{self.record(given)}"
                answer = await self.call("GET", f"{held}/associations/{kind}")
                linked |= {
                    str(r["toObjectId"]) for r in answer.get("results", [])
                }
            values = sorted(linked) or [NO_RECORD]
            filters.append(
                {
                    "propertyName": "hs_object_id",
                    "operator": "IN",
                    "values": values,
                }
            )
        return {"filters": filters}

    @tool()
    async def get_crm_objects(
        self,
        objectType: str,
        objectIds: list[str | int],
        properties: list[str] | None = None,
    ) -> dict:
        """Read CRM records by ID: {objects, notFound}."""
        kind = kind_of(objectType)
        asked = [str(self.record(i)) for i in objectIds]
        body: dict[str, Any] = {"inputs": [{"id": i} for i in asked]}
        if properties:
            body["properties"] = properties
        path = f"/crm/v3/objects/{kind}/batch/read"
        answer = await self.call("POST", path, body)
        found = {str(r["id"]): r for r in answer.get("results", [])}
        return {
            "objects": [
                self.fetched(kind, found[i]) for i in asked if i in found
            ],
            "notFound": [
                int(i) if i.isdigit() else i for i in asked if i not in found
            ],
        }

    def fetched(self, kind: str, record: dict) -> dict:
        """A record as the benchmark's server answers a fetch of it: its
        numeric ID, its link in the account, and the name it shows.

        Args:
            kind (str): its object type, as HubSpot's paths spell it.
            record (dict): the record as HubSpot's API answers it.
        """
        held = record.get("properties", {})
        names = {
            "contacts": " ".join(
                p for p in (held.get("firstname"), held.get("lastname")) if p
            ),
            "companies": held.get("name"),
            "deals": held.get("dealname"),
            "tickets": held.get("subject"),
        }
        type_id = TYPE_IDS.get(kind, kind)
        link = f"https://app.hubspot.com/contacts/{self.portal}/record/{type_id}/{record['id']}"
        return {
            "id": int(record["id"]),
            "properties": held,
            "createdAt": record.get("createdAt"),
            "updatedAt": record.get("updatedAt"),
            "archived": record.get("archived", False),
            "url": f"{link}?{FETCH_LINK_QUERY}",
            "displayName": names.get(kind) or None,
        }

    @tool()
    async def manage_crm_objects(
        self,
        createRequest: dict | None = None,
        updateRequest: dict | None = None,
        confirmationStatus: str | None = None,
    ) -> dict:
        """Create or change CRM records, each {"objectType", "properties"}
        with its "objectId" to change it, under "objects". A record to
        change that does not exist refuses the whole call."""
        for item in (updateRequest or {}).get("objects", []):
            path = f"/crm/v3/objects/{kind_of(item['objectType'])}/batch/read"
            asked = {"inputs": [{"id": str(self.record(item["objectId"]))}]}
            if not (await self.call("POST", path, asked)).get("results"):
                raise ValueError(
                    f"Object not found. objectId: {item['objectId']}"
                )
        results: list[dict] = []
        for verb, request in (
            ("create", createRequest),
            ("update", updateRequest),
        ):
            for item in (request or {}).get("objects", []):
                given = dict(item["properties"])
                if "hubspot_owner_id" in given:
                    given["hubspot_owner_id"] = self.owner(
                        given["hubspot_owner_id"]
                    )
                row = {"properties": given}
                if verb == "update":
                    row["id"] = str(self.record(item["objectId"]))
                path = f"/crm/v3/objects/{kind_of(item['objectType'])}"
                answer = await self.call(
                    "POST", f"{path}/batch/{verb}", {"inputs": [row]}
                )
                for error in answer.get("errors") or []:
                    raise ValueError(error.get("message") or str(error))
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
    async def search_owners(
        self,
        searchQuery: str = "",
        ownerIds: list[int | str] | None = None,
        limit: int = 100,
        offset: int = 0,
    ) -> dict:
        """List the people who can own records, those a text names, or
        those ownerIds names."""
        rows = await self.owners()
        words = searchQuery.lower()
        wanted = {str(self.owner(i)) for i in ownerIds or []}
        found = [
            row
            for row in rows
            if words
            in f"{row['firstName']} {row['lastName']} {row['email']}".lower()
            and (not wanted or str(row["id"]) in wanted)
        ]
        page = found[offset : offset + limit]
        return {
            "owners": [
                {
                    "ownerId": int(row["id"]),
                    "name": f"{row['firstName']} {row['lastName']}".strip(),
                    "isActive": not row.get("archived", False),
                }
                for row in page
            ],
            "hasMore": offset + len(page) < len(found),
            "offset": offset + len(page),
        }

    async def owners(self) -> list[dict]:
        found: list[dict] = []
        page = {"limit": OWNERS_PAGE}
        while True:
            answer = await self.call("GET", "/crm/v3/owners", params=page)
            found += answer["results"]
            following = (answer.get("paging") or {}).get("next")
            if not following:
                return found
            page = {**page, "after": following["after"]}

    @tool()
    async def get_user_details(self) -> dict:
        """The account, you as a user and an owner of its records, and the
        object types you can read and write."""
        caller = self.user().lower()
        me = next(
            (o for o in await self.owners() if o["email"].lower() == caller),
            None,
        )
        user_id = me.get("userId") if me else None
        about = {
            "ownerId": int(me["id"]) if me else None,
            "userId": user_id,
            "email": me["email"] if me else self.user(),
            "firstName": me["firstName"] if me else None,
            "lastName": me["lastName"] if me else None,
        }
        return {
            "accountId": self.portal,
            "userId": user_id,
            "userInformation": about,
            "toolInformation": {
                "crmObjectTypeAvailability": {
                    name: {"read": "AVAILABLE", "write": write}
                    for name, write in OBJECT_ACCESS.items()
                },
                "toolAvailability": [],
                "potentialTools": [],
            },
        }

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
from collections.abc import Iterator
from itertools import batched
from typing import Any

from agentenv_protocol import environment_card, tool
from mocks.service import Service

# The most records one write takes.
MAX_BATCH = 10
COMPARED = ("=", "!=", "<", "<=", ">", ">=")
DATES = {
    "<": "IS_BEFORE({}, {})",
    ">": "IS_AFTER({}, {})",
    "<=": "NOT(IS_AFTER({}, {}))",
    ">=": "NOT(IS_BEFORE({}, {}))",
}
DATE = re.compile(r"\d{4}-\d{2}-\d{2}")
USER = re.compile(r"usr[A-Za-z0-9]{14}")


def literal(value: Any) -> str:
    """A value as a formula spells it.

    Args:
        value (Any): text or a number.
    """
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return json.dumps(value)
    text = str(value).replace("\\", "\\\\").replace("'", "\\'")
    return f"'{text}'"


def formula(node: dict, names: dict[str, str]) -> str:
    """The formula of a filter.

    Args:
        node (dict): ``{"operator", "operands"}``, where an operand of
            ``and`` and ``or`` is a filter and another's are a field ID
            and a value.
        names (dict[str, str]): each select option's name by its ID.
    """
    operator, operands = node["operator"], node["operands"]
    if operator in ("and", "or"):
        parts = ", ".join(formula(part, names) for part in operands)
        return f"{operator.upper()}({parts})"
    field, value = "{" + operands[0] + "}", (*operands, "")[1]
    if isinstance(value, dict):
        value = value.get("exactDate", "")
    values = value if isinstance(value, list) else [value]
    spelled = [literal(names.get(str(v), v)) for v in values]
    if operator in DATES and DATE.match(str(value)):
        return DATES[operator].format(field, spelled[0])
    if operator in COMPARED:
        return f"{field} {operator} {spelled[0]}"
    if operator == "contains":
        return f"SEARCH(LOWER({spelled[0]}), LOWER({field} & ''))"
    if operator in ("isEmpty", "isNotEmpty"):
        return f"{field} {'=' if operator == 'isEmpty' else '!='} BLANK()"
    if operator in ("isAnyOf", "hasAnyOf", "isNoneOf"):
        any_of = f"OR({', '.join(f'{field} = {v}' for v in spelled)})"
        return f"NOT({any_of})" if operator == "isNoneOf" else any_of
    raise ValueError(f"Unknown filter operator: {operator}")


def cell(field: dict, value: Any) -> Any:
    """A stored value as Airtable holds it, None for an empty one.

    Args:
        field (dict): the field.
        value (Any): the value as the benchmark publishes it.
    """
    if value in (None, "", [], False):
        return None
    kind = field["type"]
    if kind in ("singleCollaborator", "multipleCollaborators"):
        rows = value if isinstance(value, list) else [value]
        people = [{"id": r["id"] if isinstance(r, dict) else r} for r in rows]
        return people[0] if kind == "singleCollaborator" else people
    if kind == "singleSelect":
        return value["name"] if isinstance(value, dict) else value
    if kind in ("currency", "number"):
        return float(value)
    if kind == "checkbox":
        return True
    if kind == "date":
        return str(value)[:10]
    return ", ".join(value) if isinstance(value, list) else str(value)


def stored(row: dict, field: dict) -> Any:
    """A record's value of a field, kept by the field's ID or its name.

    Args:
        row (dict): the record as the benchmark publishes it.
        field (dict): the field.
    """
    by_id = row.get("fields_by_id")
    return (
        by_id.get(field["id"]) if by_id else row["fields"].get(field["name"])
    )


def options(field: dict, values: list[Any]) -> dict:
    """A field's options, a select's with every name its records use.

    Args:
        field (dict): the field.
        values (list[Any]): its cells.
    """
    kind = field["type"]
    if kind == "singleSelect":
        choices = list(field["options"].get("choices", []))
        known = {choice["name"] for choice in choices}
        for name in dict.fromkeys(values):
            if name is not None and name not in known:
                choice_id = f"sel{len(choices):014d}"
                choices.append({"id": choice_id, "name": name})
        return {"choices": choices}
    fixed = {
        "currency": {"precision": 2, "symbol": "$"},
        "number": {"precision": 0},
        "date": {"dateFormat": {"name": "iso", "format": "YYYY-MM-DD"}},
        "checkbox": {"icon": "check", "color": "greenBright"},
    }
    return fixed.get(kind, {})


def tables(data: dict, base_id: str) -> Iterator[dict]:
    """A base's tables as the mock loads them. A link to other records is
    kept as the text the company's records hold.

    Args:
        data (dict): the data as the benchmark publishes it.
        base_id (str): the base.
    """
    for table in data["tables"]:
        if table["base_id"] != base_id:
            continue
        rows = [r for r in data["records"] if r["table_id"] == table["id"]]
        fields, cells = [], {}
        for field in sorted(table["fields"], key=lambda f: f["order_idx"]):
            held = {row["id"]: cell(field, stored(row, field)) for row in rows}
            cells[field["name"]] = held
            linked = field["type"] == "multipleRecordLinks"
            made = {
                "id": field["id"],
                "name": field["name"],
                "type": "multilineText" if linked else field["type"],
            }
            settings = options(field, list(held.values()))
            fields.append({**made, "options": settings} if settings else made)
        yield {
            "id": table["id"],
            "name": table["name"],
            "description": table["description"] or "",
            "primaryFieldId": table["primary_field_id"],
            "fields": fields,
            "records": [
                {
                    "id": row["id"],
                    "createdTime": row["created_time"],
                    "fields": {
                        name: held[row["id"]]
                        for name, held in cells.items()
                        if held[row["id"]] is not None
                    },
                }
                for row in rows
            ],
        }


@environment_card(name="airtable")
class Airtable(Service):
    """The company's Airtable."""

    name = "airtable"

    @staticmethod
    def fixture(data: dict) -> dict:
        """The bases, and a token for each person, which is their email.

        Args:
            data (dict): the data as the benchmark publishes it.
        """
        users = data.get("users", [])
        return {
            "meta": {"pageCap": 100},
            "users": users,
            "tokens": [
                {"token": u["email"], "userId": u["id"]} for u in users
            ],
            "bases": [
                {
                    "id": base["id"],
                    "name": base["name"],
                    "permissionLevel": "create",
                    "tables": list(tables(data, base["id"])),
                }
                for base in data.get("bases", [])
            ],
        }

    async def schema(self, base: str) -> list[dict]:
        answer = await self.call("GET", f"/v0/meta/bases/{base}/tables")
        return answer["tables"]

    async def records(self, base: str, table: str, **query: Any) -> dict:
        """A page of a table's records.

        Args:
            base (str): the base.
            table (str): the table.
            **query (Any): the parameters, None for one not asked for.
        """
        body = {k: v for k, v in query.items() if v not in (None, [], "")}
        page = await self.call("POST", f"/v0/{base}/{table}/listRecords", body)
        return {
            "records": page["records"],
            **({"nextCursor": page["offset"]} if "offset" in page else {}),
        }

    async def write(
        self, method: str, base: str, table: str, records: list, **more: Any
    ) -> dict:
        """Write records, ten a request, a person's ID as Airtable takes it.

        Args:
            method (str): ``POST`` or ``PATCH``.
            base (str): the base.
            table (str): the table.
            records (list): the records.
            **more (Any): the rest of the request's body.
        """
        rows = [
            {
                **record,
                "fields": {
                    name: {"id": value}
                    if isinstance(value, str) and USER.fullmatch(value)
                    else value
                    for name, value in record["fields"].items()
                },
            }
            for record in records
        ]
        written: list[dict] = []
        for part in batched(rows, MAX_BATCH):
            body = {"records": list(part), **more}
            answer = await self.call(method, f"/v0/{base}/{table}", body)
            written += answer["records"]
        return {"records": written}

    @tool()
    async def list_bases(self) -> dict:
        """List the bases."""
        return await self.call("GET", "/v0/meta/bases")

    @tool()
    async def search_bases(self, searchQuery: str) -> dict:
        """Find bases by name."""
        bases = (await self.list_bases())["bases"]
        words = searchQuery.lower()
        return {"bases": [b for b in bases if words in b["name"].lower()]}

    @tool()
    async def list_tables_for_base(self, baseId: str) -> dict:
        """List a base's tables with their fields."""
        return {"tables": await self.schema(baseId)}

    @tool()
    async def list_records_for_table(
        self,
        baseId: str,
        tableId: str,
        fieldIds: list[str] | None = None,
        recordIds: list[str] | None = None,
        filters: dict | None = None,
        sort: list[dict] | None = None,
        pageSize: int = 100,
        cursor: str | None = None,
    ) -> dict:
        """List a table's records. A filter is {"operator", "operands"},
        its operands a field ID and a value, or filters under and / or."""
        names = {
            choice["id"]: choice["name"]
            for table in await self.schema(baseId)
            for field in table["fields"]
            for choice in field.get("options", {}).get("choices", [])
        }
        asked = [formula(filters, names)] if filters else []
        if recordIds:
            ids = ", ".join(f"RECORD_ID() = {literal(r)}" for r in recordIds)
            asked.append(f"OR({ids})")
        return await self.records(
            baseId,
            tableId,
            fields=fieldIds,
            filterByFormula=f"AND({', '.join(asked)})" if asked else None,
            sort=[
                {"field": s["fieldId"], "direction": s.get("direction", "asc")}
                for s in sort or []
            ],
            pageSize=pageSize,
            offset=cursor,
        )

    @tool()
    async def search_records(
        self,
        baseId: str,
        table: str,
        query: str,
        fields: list[str] | str = "ALL_SEARCHABLE_FIELDS",
        limit: int = 100,
    ) -> dict:
        """Find records holding a text, in the given fields or in all."""
        if isinstance(fields, str):
            found = next(
                t
                for t in await self.schema(baseId)
                if table in (t["id"], t["name"])
            )
            fields = [field["id"] for field in found["fields"]]
        held = " & ' ' & ".join("{" + field + "}" for field in fields)
        return await self.records(
            baseId,
            table,
            filterByFormula=f"SEARCH(LOWER({literal(query)}), LOWER({held}))",
            maxRecords=limit,
        )

    @tool()
    async def create_records_for_table(
        self,
        baseId: str,
        tableId: str,
        records: list[dict],
        typecast: bool = False,
    ) -> dict:
        """Create records, each {"fields": {name or ID: value}}."""
        return await self.write(
            "POST", baseId, tableId, records, typecast=typecast
        )

    @tool()
    async def update_records_for_table(
        self,
        baseId: str,
        tableId: str,
        records: list[dict],
        typecast: bool = False,
        performUpsert: dict | None = None,
    ) -> dict:
        """Change records, each {"id", "fields"}. performUpsert finds them
        by the fields in fieldIdsToMergeOn instead, and creates the rest."""
        more: dict[str, Any] = {"typecast": typecast}
        if performUpsert is not None:
            merged = performUpsert["fieldIdsToMergeOn"]
            more["performUpsert"] = {"fieldsToMergeOn": merged}
        return await self.write("PATCH", baseId, tableId, records, **more)

    @tool()
    async def list_record_comments(
        self, baseId: str, tableId: str, recordId: str
    ) -> dict:
        """List a record's comments, newest first."""
        path = f"/v0/{baseId}/{tableId}/{recordId}/comments"
        return await self.call("GET", path)

    @tool()
    async def create_record_comment(
        self, baseId: str, tableId: str, recordId: str, text: str
    ) -> dict:
        """Comment on a record."""
        path = f"/v0/{baseId}/{tableId}/{recordId}/comments"
        return await self.call("POST", path, {"text": text})

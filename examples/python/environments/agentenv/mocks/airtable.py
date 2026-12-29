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

import base64
import json
import re
from collections.abc import Iterator
from datetime import UTC, date, datetime, timedelta
from itertools import batched
from typing import Any, Literal, NotRequired, TypedDict
from zoneinfo import ZoneInfo

from agentenv_protocol import environment_card, tool
from mocks.service import Service
from pydantic import with_config

# The most records one write takes.
MAX_BATCH = 10
COMPARED = ("=", "!=", "<", "<=", ">", ">=")
DATES = {
    "=": "IS_SAME({}, {}, 'day')",
    "!=": "NOT(IS_SAME({}, {}, 'day'))",
    "<": "IS_BEFORE({}, {})",
    ">": "IS_AFTER({}, {})",
    "<=": "NOT(IS_AFTER({}, {}))",
    ">=": "NOT(IS_BEFORE({}, {}))",
}
DATE = re.compile(r"\d{4}-\d{2}-\d{2}")
USER = re.compile(r"usr[A-Za-z0-9]{14}")
SELECTS = ("singleSelect", "multipleSelects")
# The fields whose cell holds several values, and the filters that ask
# which of them it holds.
MULTIPLE = ("multipleSelects", "multipleCollaborators", "multipleRecordLinks")
MEMBERSHIP = ("isAnyOf", "hasAnyOf", "hasAllOf", "isNoneOf")
# The filters an empty cell passes, as the benchmark's server decides.
BLANK_SATISFIES = ("!=", "doesNotContain", "isNoneOf")
# The fields Airtable holds a number in.
NUMERIC = ("currency", "number", "percent", "duration", "rating")
COLLABORATORS = ("singleCollaborator", "multipleCollaborators")
# What the benchmark's Airtable server searches, and how it reads a search.
SEARCHABLE = {
    "singleLineText",
    "multilineText",
    "email",
    "url",
    "phoneNumber",
    "richText",
    "barcode",
    "singleSelect",
    "multipleSelects",
    "number",
    "percent",
    "currency",
    "duration",
    "singleCollaborator",
    "multipleCollaborators",
    "multipleRecordLinks",
    "formula",
    "rollup",
    "lookup",
    "multipleLookupValues",
    "count",
    "autoNumber",
}
# The days each fixed isWithin window keeps, counted from today.
WITHIN = {
    "pastWeek": (-7, 0),
    "pastMonth": (-30, 0),
    "pastYear": (-365, 0),
    "nextWeek": (0, 6),
    "nextMonth": (0, 29),
    "nextYear": (0, 364),
}
WORD = re.compile(r"[^\W_]+")
# The common words Airtable's search skips, as the real one answered.
STOP_WORDS = frozenset(
    "a an and are as at be but by for if in into is it no not of on or such "
    "that the their then there these they this to was will with".split()
)
SEARCH_LIMIT = 100
PAGE = 100
# The records one listing answers, unless it asks for another number.
LIST_PAGE = 1000


def literal(value: Any) -> str:
    """A value as a formula spells it.

    Args:
        value (Any): text or a number.
    """
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return json.dumps(value)
    text = str(value).replace("\\", "\\\\").replace("'", "\\'")
    return f"'{text}'"


def held(value: Any) -> list[str]:
    """What a multi-valued cell holds: each option's name, each linked
    record's ID, each person's ID.

    Args:
        value (Any): the cell, as Airtable's API answers it.
    """
    rows = (
        [] if value is None else value if isinstance(value, list) else [value]
    )
    return [str(r["id"]) if isinstance(r, dict) else str(r) for r in rows]


def members(fields: list[dict], records: list[dict]) -> dict[str, dict]:
    """What each record holds in each multi-valued field, by the field's
    ID and by its name.

    Args:
        fields (list[dict]): the table's fields.
        records (list[dict]): every record, as Airtable's API answers it.
    """
    return by_field(
        fields,
        {
            field["id"]: {
                r["id"]: held(r["fields"].get(field["name"])) for r in records
            }
            for field in fields
            if field["type"] in MULTIPLE
        },
    )


def by_field(fields: list[dict], values: dict[str, dict]) -> dict[str, dict]:
    """Values kept by field ID, reachable by the field's name too, unless
    that name is some field's ID, which then names that field alone.

    Args:
        fields (list[dict]): the table's fields.
        values (dict[str, dict]): each field's value, by its ID.
    """
    ids = {field["id"] for field in fields}
    named = {
        field["name"]: values[field["id"]]
        for field in fields
        if field["id"] in values and field["name"] not in ids
    }
    return {**named, **values}


def membership(operator: str, cells: dict[str, list[str]], wanted: set) -> str:
    """The formula of a membership filter on a multi-valued field: the
    records it keeps, by ID, as the benchmark's server picks them from
    what each cell holds rather than from the cell's text.

    Args:
        operator (str): ``isAnyOf``, ``hasAnyOf``, ``hasAllOf`` or
            ``isNoneOf``.
        cells (dict[str, list[str]]): what each record holds, by its ID.
        wanted (set): the values the filter names.
    """
    if operator == "hasAllOf":
        kept = [r for r, got in cells.items() if wanted <= set(got)]
    else:
        hit = {r for r, got in cells.items() if wanted & set(got)}
        none = operator == "isNoneOf"
        kept = [r for r in cells if (r in hit) != none]
    if not kept:
        return "FALSE()"
    return f"OR({', '.join(f'RECORD_ID() = {literal(r)}' for r in kept)})"


def choice_names(fields: list[dict]) -> dict[str, dict[str, str]]:
    """Each field's option names by their IDs (none for a field that is no
    select), by the field, as ``by_field`` keys it: two fields may give
    their options the same IDs.

    Args:
        fields (list[dict]): the table's fields.
    """
    return by_field(
        fields,
        {
            field["id"]: {
                c["id"]: c["name"]
                for c in (field.get("options") or {}).get("choices", [])
            }
            for field in fields
        },
    )


def formula(
    node: dict,
    names: dict[str, dict[str, str]],
    today: date | None = None,
    cells: dict[str, dict] | None = None,
) -> str:
    """The formula of a filter.

    Args:
        node (dict): ``{"operator", "operands"}``, where an operand of
            ``and`` and ``or`` is a filter and another's are a field ID
            and a value; with no operator, ``and``, as the official
            Airtable MCP takes it.
        names (dict[str, dict[str, str]]): each select field's option
            names by their IDs, by ``choice_names``.
        today (date | None): the world's date in the env's zone, which an
            ``isWithin`` window counts from.
        cells (dict[str, dict] | None): what each record holds in each
            multi-valued field, by ``members``.
    """
    operator, operands = node.get("operator", "and"), node["operands"]
    if operator in ("and", "or"):
        parts = ", ".join(
            formula(part, names, today, cells) for part in operands
        )
        return f"{operator.upper()}({parts})"
    field, value = "{" + operands[0] + "}", (*operands, "")[1]
    if operator == "isWithin":
        start, end = window(value, today or datetime.now(UTC).date())
        after = f"NOT(IS_BEFORE({field}, '{start}'))"
        within = f"AND({after}, NOT(IS_AFTER({field}, '{end}')))"
        return unless_blank(field, operator, within)
    if isinstance(value, dict):
        value = value.get("exactDate", "")
    if isinstance(value, bool):
        return field if value else f"NOT({field})"
    if operator in ("isEmpty", "isNotEmpty"):
        held = filled(field)
        return held if operator == "isNotEmpty" else f"NOT({held})"
    values = value if isinstance(value, list) else [value]
    chosen = names.get(operands[0], {})
    if operator in MEMBERSHIP and operands[0] in (cells or {}):
        wanted = {str(chosen.get(str(v), v)) for v in values}
        return membership(operator, (cells or {})[operands[0]], wanted)
    spelled = [literal(chosen.get(str(v), v)) for v in values]
    test = compared(operator, field, str(value), spelled)
    return unless_blank(field, operator, test)


def compared(operator: str, field: str, value: str, spelled: list[str]) -> str:
    """The formula a cell that holds something answers a filter by.

    Args:
        operator (str): the filter's operator.
        field (str): the field, as a formula names it.
        value (str): the value asked for, as text.
        spelled (list[str]): each value asked for, as a formula spells it.
    """
    if operator in DATES and DATE.match(value):
        return DATES[operator].format(field, spelled[0])
    if operator in COMPARED:
        return f"{field} {operator} {spelled[0]}"
    if operator == "contains":
        return f"SEARCH(LOWER({spelled[0]}), LOWER({field} & ''))"
    if operator in ("isAnyOf", "hasAnyOf", "isNoneOf"):
        any_of = f"OR({', '.join(f'{field} = {v}' for v in spelled)})"
        return f"NOT({any_of})" if operator == "isNoneOf" else any_of
    raise ValueError(f"Unknown filter operator: {operator}")


def filled(field: str) -> str:
    """A formula true for a cell that holds something, a 0 included,
    which Airtable's own ``BLANK()`` equals.

    Args:
        field (str): the field, as a formula names it.
    """
    return f"LEN({field} & '')"


def unless_blank(field: str, operator: str, test: str) -> str:
    """A filter's formula, which an empty cell passes for the operators
    ``BLANK_SATISFIES`` names alone, as the benchmark's server decides,
    and never by Airtable's reading of a blank as 0, nor by a date test's
    error on it, which would fail every ``OR`` it is in.

    Args:
        field (str): the field, as a formula names it.
        operator (str): the filter's operator.
        test (str): the formula a cell that holds something answers.
    """
    blank = "TRUE()" if operator in BLANK_SATISFIES else "FALSE()"
    return f"IF({filled(field)}, {test}, {blank})"


def window(value: dict, today: date) -> tuple[date, date]:
    """The days an ``isWithin`` filter keeps, first and last, as the
    benchmark's Airtable server counts them from today.

    Args:
        value (dict): ``{"mode", "numberOfDays"}``.
        today (date): the world's date in the env's zone.
    """
    mode = value.get("mode")
    if mode == "pastNumberOfDays":
        days = int(value["numberOfDays"])
        return today - timedelta(days=days), today
    if mode == "nextNumberOfDays":
        days = int(value["numberOfDays"])
        return today, today + timedelta(days=max(days - 1, 0))
    if mode in WITHIN:
        back, ahead = WITHIN[mode]
        return today + timedelta(days=back), today + timedelta(days=ahead)
    raise ValueError(f"Invalid filter value: {json.dumps(value)}")


def cell(field: dict, value: Any) -> Any:
    """A stored value as Airtable holds it, None for an empty one.

    Args:
        field (dict): the field.
        value (Any): the value as the benchmark publishes it.
    """
    if value is None or value == "" or value == [] or value is False:
        return None
    kind = field["type"]
    if kind in ("singleCollaborator", "multipleCollaborators"):
        rows = value if isinstance(value, list) else [value]
        people = [{"id": r["id"] if isinstance(r, dict) else r} for r in rows]
        return people[0] if kind == "singleCollaborator" else people
    if kind == "singleSelect":
        return value["name"] if isinstance(value, dict) else value
    if kind == "multipleSelects":
        rows = value if isinstance(value, list) else [value]
        return [r["name"] if isinstance(r, dict) else r for r in rows]
    if kind in NUMERIC:
        return float(value)
    if kind == "checkbox":
        return True
    if kind == "date":
        return str(value)[:10]
    if kind == "multipleRecordLinks":
        return list(value)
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
    if kind in SELECTS:
        choices = list((field.get("options") or {}).get("choices", []))
        known = {choice["name"] for choice in choices}
        used = (
            name
            for value in values
            for name in (value if isinstance(value, list) else [value])
        )
        for name in dict.fromkeys(used):
            if name is not None and name not in known:
                choice_id = f"sel{len(choices):014d}"
                choices.append({"id": choice_id, "name": name})
        return {"choices": choices}
    if kind == "multipleRecordLinks":
        return dict(field["options"])
    fixed = {
        "currency": {"precision": 2, "symbol": "$"},
        "number": {"precision": 0},
        "date": {"dateFormat": {"name": "iso", "format": "YYYY-MM-DD"}},
        "checkbox": {"icon": "check", "color": "greenBright"},
    }
    return fixed.get(kind, {})


def utc(value: str) -> str:
    """A record's creation time as the benchmark's Airtable server writes
    it, in UTC to the second, so records of any zone compare as written.

    Args:
        value (str): the time, in ISO 8601.
    """
    moment = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=UTC)
    return moment.astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%S.000Z")


def choices_of(table: dict) -> dict[str, dict[str, dict]]:
    """Each select field's choices, by the field's name and the choice's.

    Args:
        table (dict): the table, as its schema lists it.
    """
    return {
        field["name"]: {
            choice["name"]: {
                k: choice[k] for k in ("id", "name", "color") if k in choice
            }
            for choice in field.get("options", {}).get("choices", [])
        }
        for field in table["fields"]
        if field["type"] in SELECTS
    }


def rendered(record: dict, choices: dict[str, dict[str, dict]]) -> dict:
    """A record as the benchmark's Airtable server answers it, a select's
    value its choice, ``{"id", "name", "color"}``, rather than its name.

    Args:
        record (dict): the record as Airtable's API answers it.
        choices (dict[str, dict[str, dict]]): the table's, by
            ``choices_of``.
    """
    fields = {}
    for name, value in record.get("fields", {}).items():
        named = choices.get(name)
        if named is None:
            fields[name] = value
        elif isinstance(value, list):
            fields[name] = [named.get(v, v) for v in value]
        else:
            fields[name] = named.get(value, value)
    made = record.get("createdTime")
    return {
        **record,
        **({"createdTime": utc(made)} if made else {}),
        "fields": fields,
    }


def search_words(query: str) -> list[str]:
    """A search's words, as Airtable's own search takes them: quotes and
    other marks dropped, the common words skipped.

    Args:
        query (str): the search.
    """
    return [w for w in WORD.findall(query.lower()) if w not in STOP_WORDS]


def flat(value: Any) -> str:
    """A cell's stored value as one text.

    Args:
        value (Any): the value.
    """
    if value is None:
        return ""
    if isinstance(value, list):
        return " ".join(flat(v) for v in value)
    if isinstance(value, dict):
        return " ".join(flat(v) for v in value.values())
    return str(value)


def index_text(field: dict, value: Any, linked: dict[str, str]) -> str:
    """The text the search index holds for a cell: a person by name and
    email, a linked record by its primary field, anything else as stored.

    Args:
        field (dict): the field.
        value (Any): the cell, as Airtable's API answers it.
        linked (dict[str, str]): each linked record's primary field, by its
            ID.
    """
    if field["type"] in COLLABORATORS:
        people = value if isinstance(value, list) else [value]
        return " ".join(
            f"{p.get('name') or ''} {p.get('email') or ''}" for p in people
        )
    if field["type"] == "multipleRecordLinks":
        return " ".join(linked.get(i, i) for i in value)
    return flat(value)


def edits(a: str, b: str) -> int:
    """How many edits turn a into b: a letter added, dropped or changed, or
    two neighbours swapped.

    Args:
        a (str): a word.
        b (str): another.
    """
    two_back: list[int] = []
    back = list(range(len(b) + 1))
    for i, x in enumerate(a, 1):
        row = [i]
        for j, y in enumerate(b, 1):
            cost = min(back[j] + 1, row[j - 1] + 1, back[j - 1] + (x != y))
            if i > 1 and j > 1 and x == b[j - 2] and a[i - 2] == y:
                cost = min(cost, two_back[j - 2] + 1)
            row.append(cost)
        two_back, back = back, row
    return back[-1]


def typo_of(word: str, held: str) -> bool:
    """Whether a searched word is a held one within the typos Airtable's
    search forgives: none in a word of one or two letters, one up to five
    letters, two in a longer word.

    Args:
        word (str): the searched word.
        held (str): a word of a cell.
    """
    most = 0 if len(word) < 3 else 1 if len(word) < 6 else 2
    return abs(len(word) - len(held)) <= most and edits(word, held) <= most


def ranked(
    records: list[dict], texts: dict[str, list[str]], words: list[str]
) -> list[dict]:
    """The records with a searched cell that holds every word, as Airtable's
    own search finds them: each a word of that one cell, typos forgiven, and
    the last also by its start. The most exact words first, then the oldest.

    Args:
        records (list[dict]): the table's records.
        texts (dict[str, list[str]]): each record's searched cells, lower
            cased, by its ID.
        words (list[str]): the search's words.
    """
    if not words:
        return []
    cells = {
        rid: [set(WORD.findall(cell)) for cell in held]
        for rid, held in texts.items()
    }
    known = {w for held in cells.values() for cell in held for w in cell}
    last = len(words) - 1
    finds = [
        {
            held
            for held in known
            if typo_of(word, held) or (at == last and held.startswith(word))
        }
        for at, word in enumerate(words)
    ]

    def score(rid: str) -> int | None:
        exact = [
            sum(word in cell for word in words)
            for cell in cells[rid]
            if all(found & cell for found in finds)
        ]
        return max(exact) if exact else None

    hits = [(score(r["id"]), r) for r in records]
    found = [(s, r) for s, r in hits if s is not None]
    found.sort(key=lambda h: (-h[0], utc(h[1]["createdTime"]), h[1]["id"]))
    return [r for _, r in found]


def encode_offset(offset: int) -> str:
    """A page cursor as the benchmark's Airtable server writes it.

    Args:
        offset (int): how many records the pages before held.
    """
    return base64.urlsafe_b64encode(str(offset).encode()).decode().rstrip("=")


def decode_offset(cursor: str | None) -> int:
    """How many records came before the page a cursor names.

    Args:
        cursor (str | None): the cursor, None for the first page.
    """
    if not cursor:
        return 0
    padded = cursor + "=" * (-len(cursor) % 4)
    return int(base64.urlsafe_b64decode(padded).decode())


def sort_key(value: Any, order: dict[str, int]) -> tuple:
    """Where a cell sorts: blank lowest, a select by its choice's place,
    a person by name, a number as one, anything else as its text.

    Args:
        value (Any): the cell, as Airtable's API answers it.
        order (dict[str, int]): each choice's place, for a select.
    """
    if value in (None, "", []):
        return (0,)
    if order and isinstance(value, str):
        return (1, order.get(value, len(order)))
    if isinstance(value, bool):
        return (1, int(value))
    if isinstance(value, (int, float)):
        return (1, value)
    if isinstance(value, dict):
        return (
            1,
            str(value.get("name") or value.get("email") or "").casefold(),
        )
    return (1, flat(value).casefold())


def tables(data: dict, base_id: str) -> Iterator[dict]:
    """A base's tables as the mock loads them.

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
            made = {
                "id": field["id"],
                "name": field["name"],
                "type": field["type"],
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


@with_config(extra="forbid")
class Sort(TypedDict):
    """One key a table's records sort by, a field by its ID or name."""

    fieldId: str
    direction: NotRequired[Literal["asc", "desc"]]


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

    async def today(self) -> date:
        """The world's date, in the env's zone."""
        now = await self.clock.now()
        moment = datetime.fromisoformat(now) if now else datetime.now(UTC)
        zone = ZoneInfo(self.clock.timezone) if self.clock.timezone else UTC
        return moment.astimezone(zone).date()

    async def table(self, base: str, table: str) -> dict:
        """A table's schema.

        Args:
            base (str): the base.
            table (str): the table's ID or name.
        """
        for found in await self.schema(base):
            if table in (found["id"], found["name"]):
                return found
        raise ValueError(f"Table {table!r} not found")

    async def every(
        self, base: str, table: str, matching: str | None = None
    ) -> list[dict]:
        """All of a table's records, as Airtable's API answers them.

        Args:
            base (str): the base.
            table (str): the table.
            matching (str | None): a formula they meet, None for all.
        """
        found: list[dict] = []
        body: dict[str, Any] = {"pageSize": PAGE}
        if matching:
            body["filterByFormula"] = matching
        while True:
            path = f"/v0/{base}/{table}/listRecords"
            page = await self.call("POST", path, body)
            found += page["records"]
            if "offset" not in page:
                return found
            body["offset"] = page["offset"]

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
        choices = choices_of(await self.table(base, table))
        return {"records": [rendered(r, choices) for r in written]}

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
    async def get_table_schema(self, baseId: str, tables: list[dict]) -> dict:
        """Read the fields of the tables named, each {"tableId", "fieldIds"},
        all of a table's fields when it names none."""
        out = []
        for spec in tables:
            found = await self.table(baseId, spec["tableId"])
            wanted = spec.get("fieldIds")
            fields = [
                f
                for f in found["fields"]
                if not wanted or f["id"] in wanted or f["name"] in wanted
            ]
            out.append(
                {"id": found["id"], "name": found["name"], "fields": fields}
            )
        return {"tables": out}

    @tool()
    async def list_records_for_table(
        self,
        baseId: str,
        tableId: str,
        fieldIds: list[str] | None = None,
        recordIds: list[str] | None = None,
        filters: dict | None = None,
        sort: list[Sort] | None = None,
        pageSize: int = LIST_PAGE,
        cursor: str | None = None,
    ) -> dict:
        """List a table's records, the oldest first unless sorted. A filter
        is {"operator", "operands"}, its operands a field ID and a value, or
        filters under and / or."""
        found = await self.table(baseId, tableId)
        names = choice_names(found["fields"])
        cells = (
            members(found["fields"], await self.every(baseId, found["id"]))
            if filters and any(f["type"] in MULTIPLE for f in found["fields"])
            else {}
        )
        asked = (
            [formula(filters, names, await self.today(), cells)]
            if filters
            else []
        )
        if recordIds:
            ids = ", ".join(f"RECORD_ID() = {literal(r)}" for r in recordIds)
            asked.append(f"OR({ids})")
        matching = f"AND({', '.join(asked)})" if asked else None
        rows = sorted(
            await self.every(baseId, found["id"], matching),
            key=lambda r: (utc(r["createdTime"]), r["id"]),
        )
        by_id = {f["id"]: f for f in found["fields"]}
        by_name = {f["name"]: f for f in found["fields"]}
        choices = choices_of(found)
        for spec in reversed(sort or []):
            field = by_id.get(spec["fieldId"]) or by_name[spec["fieldId"]]
            order = {
                n: i for i, n in enumerate(choices.get(field["name"], {}))
            }
            rows.sort(
                key=lambda r: sort_key(r["fields"].get(field["name"]), order),
                reverse=spec.get("direction") == "desc",
            )
        start = decode_offset(cursor)
        page = rows[start : start + pageSize]
        kept = None
        if fieldIds is not None:
            kept = {(by_id.get(i) or by_name[i])["name"] for i in fieldIds}
        shown = []
        for record in page:
            record = rendered(record, choices)
            if kept is not None:
                fields = {
                    k: v for k, v in record["fields"].items() if k in kept
                }
                record = {**record, "fields": fields}
            shown.append(record)
        body: dict[str, Any] = {"records": shown}
        if start + pageSize < len(rows):
            body["nextCursor"] = encode_offset(start + pageSize)
        return body

    @tool()
    async def search_records(
        self,
        baseId: str,
        table: str,
        query: str,
        fields: list[str] | str = "ALL_SEARCHABLE_FIELDS",
        limit: int = SEARCH_LIMIT,
        resultFieldIds: list[str] | None = None,
    ) -> dict:
        """Find records with one field that holds every word of the query,
        among the given fields or every searchable one, the best matches
        first. Words match in any order and case, typos are forgiven and
        the last word may be only a start; quotes are ignored and common
        words such as "the" skipped. Named fields are the ones a record
        shows, unless resultFieldIds names others."""
        words = search_words(query)
        if not words:
            return {"records": []}
        found = await self.table(baseId, table)
        by_id = {f["id"]: f for f in found["fields"]}
        by_name = {f["name"]: f for f in found["fields"]}
        lowered = {name.lower(): f for name, f in by_name.items()}

        def resolved(refs: list[str]) -> list[dict]:
            out: list[dict] = []
            for ref in refs:
                field = (
                    by_id.get(ref)
                    or by_name.get(ref)
                    or lowered.get(ref.lower())
                )
                if field is None:
                    raise ValueError(f"Unknown field name: {ref!r}")
                if field not in out:
                    out.append(field)
            return out

        if isinstance(fields, str):
            searched = [f for f in found["fields"] if f["type"] in SEARCHABLE]
            shown = None
        else:
            searched = resolved(fields)
            for field in searched:
                if field["type"] not in SEARCHABLE:
                    raise ValueError(
                        f'Field "{field["name"]}" is not searchable'
                    )
            shown = {f["name"] for f in searched}
        if resultFieldIds is not None:
            shown = {f["name"] for f in resolved(resultFieldIds)}
        linked: dict[str, str] = {}
        for field in searched:
            if field["type"] == "multipleRecordLinks":
                other = await self.table(
                    baseId, field["options"]["linkedTableId"]
                )
                primary = next(
                    f["name"]
                    for f in other["fields"]
                    if f["id"] == other["primaryFieldId"]
                )
                for record in await self.every(baseId, other["id"]):
                    linked[record["id"]] = flat(record["fields"].get(primary))
        records = await self.every(baseId, found["id"])
        texts = {
            r["id"]: [
                index_text(f, r["fields"][f["name"]], linked).lower()
                if f["name"] in r["fields"]
                else ""
                for f in searched
            ]
            for r in records
        }
        choices = choices_of(found)
        hits = []
        for record in ranked(records, texts, words)[:limit]:
            record = rendered(record, choices)
            if shown is not None:
                kept = {
                    k: v for k, v in record["fields"].items() if k in shown
                }
                record = {**record, "fields": kept}
            hits.append(record)
        return {"records": hits}

    @tool()
    async def create_records_for_table(
        self,
        baseId: str,
        tableId: str,
        records: list[dict],
        typecast: bool = False,
        fieldIds: list[str] | None = None,
    ) -> dict:
        """Create records, each {"fields": {name or ID: value}}; fieldIds
        keeps the answer to those fields."""
        made = await self.write(
            "POST", baseId, tableId, records, typecast=typecast
        )
        return await self.projected(baseId, tableId, made, fieldIds)

    @tool()
    async def update_records_for_table(
        self,
        baseId: str,
        tableId: str,
        records: list[dict],
        typecast: bool = False,
        performUpsert: dict | None = None,
        fieldIds: list[str] | None = None,
    ) -> dict:
        """Change records, each {"id", "fields"}. performUpsert finds them
        by the fields in fieldIdsToMergeOn instead, and creates the rest;
        fieldIds keeps the answer to those fields."""
        more: dict[str, Any] = {"typecast": typecast}
        if performUpsert is not None:
            merged = performUpsert["fieldIdsToMergeOn"]
            more["performUpsert"] = {"fieldsToMergeOn": merged}
        written = await self.write("PATCH", baseId, tableId, records, **more)
        return await self.projected(baseId, tableId, written, fieldIds)

    async def projected(
        self, base: str, table: str, answer: dict, field_ids: list[str] | None
    ) -> dict:
        """A write's answer with only the fields ``field_ids`` names.

        Args:
            base (str): the base.
            table (str): the table.
            answer (dict): ``{"records"}``.
            field_ids (list[str] | None): the fields, by ID or name; None
                keeps them all.
        """
        if field_ids is None:
            return answer
        found = await self.table(base, table)
        kept = {
            f["name"]
            for f in found["fields"]
            if f["id"] in field_ids or f["name"] in field_ids
        }
        return {
            "records": [
                {
                    **r,
                    "fields": {
                        k: v for k, v in r["fields"].items() if k in kept
                    },
                }
                for r in answer["records"]
            ]
        }

    @tool()
    async def list_record_comments(
        self,
        baseId: str,
        tableId: str,
        recordId: str,
        pageSize: int = 100,
        offset: str | None = None,
    ) -> dict:
        """List a record's comments, newest first."""
        path = f"/v0/{baseId}/{tableId}/{recordId}/comments"
        params = {
            "pageSize": pageSize,
            **({"offset": offset} if offset else {}),
        }
        answer = await self.call("GET", path, params=params)
        return {
            "comments": answer.get("comments", []),
            "offset": answer.get("offset"),
        }

    @tool()
    async def create_record_comment(
        self,
        baseId: str,
        tableId: str,
        recordId: str,
        text: str,
        parentCommentId: str | None = None,
    ) -> dict:
        """Comment on a record, or reply to one of its comments."""
        path = f"/v0/{baseId}/{tableId}/{recordId}/comments"
        body = {
            "text": text,
            **(
                {"parentCommentId": parentCommentId} if parentCommentId else {}
            ),
        }
        return await self.call("POST", path, body)

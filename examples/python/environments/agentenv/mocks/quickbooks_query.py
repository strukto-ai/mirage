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
import math
import re
from collections.abc import Callable
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import Any, NamedTuple

from mocks.errors import QuickBooksError
from mocks.quickbooks_books import LISTED, Row, named

MOST = 1000
COMPARE: dict[str, Callable[[Any, Any], bool]] = {
    "=": lambda held, asked: held == asked,
    "<": lambda held, asked: held < asked,
    ">": lambda held, asked: held > asked,
    "<=": lambda held, asked: held <= asked,
    ">=": lambda held, asked: held >= asked,
}
STAMPS = ("MetaData.CreateTime", "MetaData.LastUpdatedTime")
# The fields every kind has.
OWN = ("Id", "SyncToken", "Active")
# What makes criteria more than a plain map of fields.
OPTIONS = {
    "filters",
    "criteria",
    "asc",
    "desc",
    "limit",
    "offset",
    "count",
    "fetchAll",
}
FILTER = ("field", "value", "operator")


@dataclass(frozen=True)
class Fields:
    """How a kind's fields compare, by type, and those a search may filter
    and sort by, None for any."""

    number: tuple[str, ...] = ()
    flag: tuple[str, ...] = ("Active",)
    date: tuple[str, ...] = STAMPS
    text: tuple[str, ...] = ()
    filters: tuple[str, ...] | None = None
    sorts: tuple[str, ...] | None = None

    def type_of(self, name: str) -> str | None:
        """How a field compares, None for one the kind doesn't state.

        Args:
            name (str): the field.
        """
        for kind in ("number", "flag", "date", "text"):
            if name in getattr(self, kind):
                return kind
        return None


FIELDS = {
    "Customer": Fields(
        number=("Balance",),
        text=(
            "DisplayName",
            "GivenName",
            "FamilyName",
            "CompanyName",
            "PrimaryEmailAddr",
            "PrimaryPhone",
        ),
    ),
    "Vendor": Fields(
        number=("Balance", "BillRate"),
        flag=("Active", "Vendor1099"),
        text=(
            "GivenName",
            "MiddleName",
            "FamilyName",
            "CompanyName",
            "DisplayName",
            "PrintOnCheckName",
            "PrimaryPhone",
            "AlternatePhone",
            "Mobile",
            "Fax",
            "PrimaryEmailAddr",
            "WebAddr",
            "Title",
            "AcctNum",
        ),
    ),
    "Item": Fields(
        number=("UnitPrice", "QtyOnHand"),
        text=("Name", "Type", "Sku", "ParentRef", "PrefVendorRef"),
        filters=(*STAMPS, "Name", "Type", "Sku"),
        sorts=(
            *STAMPS,
            "Name",
            "ParentRef",
            "PrefVendorRef",
            "UnitPrice",
            "Type",
            "QtyOnHand",
        ),
    ),
    "Account": Fields(
        number=("CurrentBalance",),
        flag=("SubAccount", "Active"),
        text=(
            "Id",
            "Name",
            "ParentRef",
            "Description",
            "Classification",
            "AccountType",
        ),
        filters=(
            *STAMPS,
            "Name",
            "SubAccount",
            "ParentRef",
            "Description",
            "Classification",
            "AccountType",
            "CurrentBalance",
        ),
        sorts=(
            *STAMPS,
            "Name",
            "SubAccount",
            "ParentRef",
            "Description",
            "CurrentBalance",
        ),
    ),
    "Term": Fields(text=("Name", "Type"), number=("DueDays",)),
    "Invoice": Fields(
        number=("Balance", "TotalAmt"),
        date=(*STAMPS, "TxnDate", "DueDate"),
        text=("DocNumber", "CustomerRef", "ClassRef", "DepartmentRef"),
        filters=(
            *STAMPS,
            "DocNumber",
            "TxnDate",
            "DueDate",
            "CustomerRef",
            "ClassRef",
            "DepartmentRef",
            "Balance",
            "TotalAmt",
        ),
        sorts=(*STAMPS, "DocNumber", "TxnDate", "Balance", "TotalAmt"),
    ),
    "Bill": Fields(
        number=("Balance", "TotalAmt", "ExchangeRate"),
        date=(*STAMPS, "TxnDate", "DueDate"),
        text=(
            "VendorRef",
            "APAccountRef",
            "DocNumber",
            "PrivateNote",
            "DepartmentRef",
            "CurrencyRef",
        ),
    ),
    "Payment": Fields(
        number=("TotalAmt", "UnappliedAmt", "ExchangeRate"),
        flag=("ProcessPayment",),
        date=(*STAMPS, "TxnDate"),
        text=(
            "PaymentRefNum",
            "PrivateNote",
            "PaymentMethodRef",
            "ARAccountRef",
            "CurrencyRef",
        ),
    ),
    "BillPayment": Fields(
        number=("TotalAmt", "ExchangeRate"),
        date=(*STAMPS, "TxnDate"),
        text=(
            "DocNumber",
            "PayType",
            "PrivateNote",
            "APAccountRef",
            "DepartmentRef",
            "CurrencyRef",
        ),
    ),
}


class Filter(NamedTuple):
    """One condition of a search; no operator is ``=``, or ``IN`` for a
    list."""

    field: Any
    value: Any
    operator: Any = None


@dataclass
class Asked:
    """A search, whichever of the forms Intuit's tools take it came in."""

    filters: list[Filter] = field(default_factory=list)
    asc: Any = None
    desc: Any = None
    limit: Any = None
    offset: Any = None
    count: bool = False
    everything: bool = False


class Found(NamedTuple):
    """The records a search answers, how many matched, and the place of the
    first."""

    docs: list[Row]
    total: int
    start: int = 1


def truthy(value: Any) -> bool:
    """Whether JavaScript, which Intuit's server is written in, takes a value
    as true.

    Args:
        value (Any): the value.
    """
    return isinstance(value, (list, dict)) or bool(value)


def numeric(value: Any) -> bool:
    """Whether a value is a number.

    Args:
        value (Any): the value.
    """
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def kind_of(value: Any) -> str:
    """A value's type as Intuit's checks name it.

    Args:
        value (Any): the value.
    """
    if value is None:
        return "null"
    named_ = {bool: "boolean", str: "string", list: "array", dict: "object"}
    return named_.get(type(value), "number")


def refused(params: Row) -> str | None:
    """What Intuit's server says of criteria that are neither an object nor
    a list of them, None for any it takes.

    Args:
        params (Row): the tool's arguments.
    """
    criteria = params.get("criteria")
    kind = kind_of(criteria) if "criteria" in params else "undefined"
    if kind == "object":
        return None
    if kind == "array":
        inner = [
            mistyped("object", kind_of(one), [at])
            for at, one in enumerate(criteria)
            if not isinstance(one, dict)
        ]
        if not inner:
            return None
    else:
        inner = [mistyped("array", kind, [])]
    whole = [mistyped("object", kind, [])]
    issue = {
        "code": "invalid_union",
        "unionErrors": [
            {"issues": issues, "name": "ZodError"}
            for issues in (whole, inner, whole)
        ],
        "path": [],
        "message": "Invalid input",
    }
    return "Invalid criteria: " + json.dumps([issue], indent=2)


def mistyped(expected: str, received: str, path: list[int]) -> Row:
    """One complaint about a value of the wrong type.

    Args:
        expected (str): the type it takes.
        received (str): the type it got.
        path (list[int]): where.
    """
    said = f"Expected {expected}, received {received}"
    return {
        "code": "invalid_type",
        "expected": expected,
        "received": received,
        "path": path,
        "message": "Required" if received == "undefined" else said,
    }


def picked(one: Any) -> Row:
    """A filter's own fields.

    Args:
        one (Any): the filter as it was sent.
    """
    if one is None:
        raise QuickBooksError(
            "Error: Cannot read properties of null (reading 'field')"
        )
    if not isinstance(one, dict):
        return {}
    return {name: one[name] for name in FILTER if name in one}


def built(criteria: Any) -> Any:
    """Criteria of ``search_invoices``, ``search_items`` and
    ``search_accounts`` as Intuit's server hands them on: with an option or a
    list of filters among them, a list of filters alone.

    Args:
        criteria (Any): the criteria.
    """
    if not isinstance(criteria, dict):
        return criteria
    if not criteria.keys() & OPTIONS:
        return criteria
    filters = criteria.get("filters")
    if filters is None:
        filters = criteria.get("criteria")
    if filters is not None and not isinstance(filters, list):
        raise QuickBooksError("Error: filterList?.forEach is not a function")
    entries = [picked(one) for one in filters or []]
    for name in ("asc", "desc", "limit", "offset", "count", "fetchAll"):
        value = criteria.get(name)
        if name in ("limit", "offset"):
            if numeric(value):
                entries.append({"field": name, "value": value})
        elif truthy(value):
            whole = name in ("count", "fetchAll")
            entries.append({"field": name, "value": True if whole else value})
    return entries or {}


def folded(params: Row) -> Any:
    """Criteria of ``search_customers``, ``search_vendors`` and
    ``search_bills`` as Intuit's server hands them on: a list of filters with
    the options after it, or one map of both.

    Args:
        params (Row): the tool's arguments.
    """
    criteria = params.get("criteria") or []
    options = {
        name: value
        for name, value in params.items()
        if name != "criteria" and value is not None
    }
    if criteria and "field" in criteria[0]:
        after = [{"field": k, "value": v} for k, v in options.items()]
        return [*criteria, *after]
    pairs = {
        one.get("key", "undefined"): one["value"]
        for one in criteria
        if one.get("value") is not None
    }
    return {**options, **pairs}


def counts(one: Any) -> bool:
    """Whether a part of the criteria asks for a count alone.

    Args:
        one (Any): the part.
    """
    return isinstance(one, dict) and any(
        name.lower() == "count" and truthy(value)
        for name, value in one.items()
    )


def asked(criteria: Any) -> Asked:
    """The search that criteria come to in the client library of Intuit's
    server.

    Args:
        criteria (Any): the criteria, as ``built`` or ``folded`` leaves them.
    """
    out = Asked()
    if isinstance(criteria, dict):
        out.count = counts(criteria)
        out.everything = truthy(criteria.get("fetchAll"))
        # One filter alone is read as a map, which leaves nothing of it.
        if "field" in criteria and "value" in criteria:
            return out
        entries = [
            {
                name: value
                for name, value in criteria.items()
                if not counts({name: value})
            }
        ]
    else:
        entries = list(criteria or [])
        at = 0
        while at < len(entries):
            if counts(entries[at]):
                out.count = True
                # The library cuts as many entries as come before this one.
                del entries[at : at + at + 1]
            at += 1
        whole = [
            one
            for one in entries
            if isinstance(one, dict) and one.get("field") == "fetchAll"
        ]
        out.everything = bool(whole) and truthy(whole[0].get("value"))
    for entry in entries:
        for one in filters_of(entry):
            if truthy(one.field) and not isinstance(one.field, str):
                raise QuickBooksError(
                    "Error: field.toLowerCase is not a function"
                )
            option = (one.field or "").lower()
            if option in ("limit", "offset", "asc", "desc"):
                value = one.value if truthy(one.value) else None
                setattr(out, option, value)
            elif option != "fetchall":
                out.filters.append(one)
    return out


def filters_of(entry: Any) -> list[Filter]:
    """The filters one part of the criteria holds.

    Args:
        entry (Any): the part.
    """
    if not isinstance(entry, dict):
        return []
    if "field" not in entry or "value" not in entry:
        return [Filter(name, value) for name, value in entry.items()]
    operator = entry.get("operator") or "="
    return [Filter(entry["field"], entry["value"], operator)]


def bound(value: Any, most: int | None = None) -> int | None:
    """A limit or a position, None for none.

    Args:
        value (Any): what was sent.
        most (int | None): the most it may be.
    """
    if not value:
        return None
    text = isinstance(value, str) and re.fullmatch(r"\s*\d+\s*", value)
    if not text and not numeric(value):
        raise QuickBooksError
    number = float(value)
    if not number.is_integer() or number < 1 or (most and number > most):
        raise QuickBooksError
    return int(number)


def instant(value: Any) -> datetime | None:
    """The moment a value names, None for one that names none.

    Args:
        value (Any): the value.
    """
    if not isinstance(value, str):
        return None
    try:
        read = datetime.fromisoformat(value.strip())
    except ValueError:
        return None
    return read.astimezone(UTC) if read.tzinfo else read.replace(tzinfo=UTC)


def day(value: Any) -> str | None:
    """The day a value names, None for one that names none.

    Args:
        value (Any): the value.
    """
    if instant(value) is None:
        return None
    return datetime.fromisoformat(value.strip()).date().isoformat()


def held(doc: Row, name: str) -> Any:
    """A record's value of a field: of an address or a phone, its text.

    Args:
        doc (Row): the record.
        name (str): the field, with a dot before one inside another.
    """
    value: Any = {"Active": True, **doc}
    for part in name.split("."):
        value = value.get(part) if isinstance(value, dict) else None
    if isinstance(value, dict):
        for leaf in ("Address", "FreeFormNumber"):
            if leaf in value:
                return value[leaf]
    return value


def wanted(kind: str, params: Row) -> Asked:
    """The search a tool's arguments ask for.

    Args:
        kind (str): the kind of record it searches.
        params (Row): the arguments.
    """
    if kind in ("Customer", "Vendor", "Bill"):
        return asked(folded(params))
    if kind in ("Account", "Invoice", "Item"):
        criteria = params.get("criteria")
        if kind == "Account":
            criteria = coerced(criteria)
        return asked(built(criteria))
    out = Asked(limit=params.get("limit") or None)
    if kind == "Term":
        if name := params.get("name"):
            out.filters.append(Filter("Name", name))
        if params.get("active") is not None:
            out.filters.append(Filter("Active", params["active"]))
        return out
    if kind == "Payment":
        for name, field_, operator in (
            ("customer_ref", "CustomerRef", "="),
            ("txn_date_from", "TxnDate", ">="),
            ("txn_date_to", "TxnDate", "<="),
        ):
            if value := params.get(name):
                out.filters.append(Filter(field_, value, operator))
        return out
    entries = [picked(one) for one in params.get("criteria") or []]
    out.filters = [one for entry in entries for one in filters_of(entry)]
    if params.get("count"):
        out.filters.append(Filter("count", True))
    out.asc, out.desc = params.get("asc"), params.get("desc")
    out.offset = params.get("offset")
    out.everything = bool(params.get("fetchAll"))
    return out


def coerced(criteria: Any) -> Any:
    """Criteria of ``search_accounts`` with each value read as its field's
    type, as Intuit's server reads them.

    Args:
        criteria (Any): the criteria.
    """
    if isinstance(criteria, list):
        return [coerced(one) for one in criteria]
    if not isinstance(criteria, dict):
        return criteria
    if not isinstance(criteria.get("filters"), list):
        return {name: typed(name, one) for name, one in criteria.items()}
    filters = [
        {**one, **typed_filter(one)} if isinstance(one, dict) else one
        for one in criteria["filters"]
    ]
    return {**criteria, "filters": filters}


def typed_filter(one: Row) -> Row:
    """A filter's value as its field's type; of none, what JavaScript makes
    of a missing one.

    Args:
        one (Row): the filter.
    """
    name = one.get("field")
    if "value" in one:
        return {"value": typed(name, one["value"])}
    kind = FIELDS["Account"].type_of(name) if isinstance(name, str) else None
    if kind is None:
        return {}
    missing = {"number": None, "flag": False}
    return {"value": missing.get(kind, "undefined")}


def typed(name: Any, value: Any) -> Any:
    """A value as an account field's type.

    Args:
        name (Any): the field.
        value (Any): the value.
    """
    kind = FIELDS["Account"].type_of(name) if isinstance(name, str) else None
    if kind is None:
        return value
    if isinstance(value, list):
        return [typed(name, one) for one in value]
    if kind == "number":
        return js_number(value)
    if kind == "flag":
        return value in (True, "true", 1, "1")
    return js_text(value)


def js_text(value: Any) -> str:
    """A value as JavaScript's ``String`` writes it.

    Args:
        value (Any): the value.
    """
    if isinstance(value, str):
        return value
    if isinstance(value, dict):
        return "[object Object]"
    if isinstance(value, list):
        return ",".join("" if v is None else js_text(v) for v in value)
    # The rest is as in JSON, where a whole number has no point.
    whole = isinstance(value, float) and value.is_integer()
    return json.dumps(int(value) if whole else value)


def js_number(value: Any) -> float | None:
    """A value as JavaScript's ``Number`` reads it, None for no number.

    Args:
        value (Any): the value.
    """
    if value is None or value == "":
        return 0
    if isinstance(value, bool):
        return int(value)
    if numeric(value):
        return value
    if isinstance(value, dict):
        return None
    said = js_text(value).strip()
    if said == "":
        return 0
    read = None if "_" in said else number(said)
    return read if read is not None and math.isfinite(read) else None


class Search:
    """A search of one kind's records.

    Args:
        kind (str): the kind.
        docs (list[Row]): its records.
    """

    def __init__(self, kind: str, docs: list[Row]) -> None:
        self.kind = kind
        self.docs = docs
        self.fields = FIELDS[kind]

    def type_of(self, name: str) -> str:
        """How a field compares: as the kind states, else as the first record
        with one has it.

        Args:
            name (str): the field.

        Raises:
            QuickBooksError: the kind has no such field.
        """
        if name.endswith("Ref"):
            type_ = "ref"
        elif name in ("Id", "SyncToken"):
            type_ = "text"
        else:
            type_ = self.fields.type_of(name) or ""
        known = self.fields.type_of(name) or name in OWN
        head = name.split(".")[0]
        if not known and not any(head in doc for doc in self.docs):
            raise QuickBooksError
        if type_:
            return type_
        values = (held(doc, name) for doc in self.docs)
        first = next((one for one in values if one is not None), "")
        if isinstance(first, dict) and "value" in first:
            return "ref"
        if isinstance(first, bool):
            return "flag"
        if numeric(first):
            return "number"
        dated = isinstance(first, str) and re.match(
            r"\s*\d{4}-\d\d-\d\d", first
        )
        return "date" if dated and instant(first) else "text"

    def reader(self, name: str, type_: str) -> Callable[[Any], Any]:
        """How a value is read to compare it, None for one that can't be.

        Args:
            name (str): the field.
            type_ (str): how it compares.
        """
        if type_ == "date":
            return instant if name.endswith("Time") else day
        return {"number": number, "flag": flag, "ref": ref, "text": text}[
            type_
        ]

    def test(self, one: Filter) -> Callable[[Row], bool]:
        """Whether a record meets a condition.

        Args:
            one (Filter): the condition.

        Raises:
            QuickBooksError: QuickBooks takes no such condition.
        """
        name, listed = str(one.field), isinstance(one.value, list)
        operator = str(one.operator or ("IN" if listed else "=")).upper()
        if operator not in {*COMPARE, "IN", "LIKE"}:
            raise QuickBooksError
        if listed and operator != "IN":
            raise QuickBooksError
        type_ = self.type_of(name)
        self.allowed(name, self.fields.filters)
        same = operator in ("=", "IN")
        if not same and (type_ in ("ref", "flag") or name == "Id"):
            raise QuickBooksError
        if operator == "LIKE":
            if type_ != "text":
                raise QuickBooksError
            like = pattern(str("" if one.value is None else one.value))
            return lambda doc: (
                held(doc, name) is not None
                and like.fullmatch(str(held(doc, name))) is not None
            )
        read = self.reader(name, type_)
        wanted = one.value if listed else [one.value]
        if type_ == "text" and operator != "IN":
            wanted = ["" if one.value is None else one.value]
        # A reference is asked for by its id alone.
        asks = {"ref": str, "text": text}.get(type_, self.known(read))
        values = [asks(value) for value in wanted]
        if operator == "IN":
            return lambda doc: self.read(doc, name, read) in values
        compare = COMPARE[operator]
        return lambda doc: (
            (value := self.read(doc, name, read)) is not None
            and compare(value, values[0])
        )

    @staticmethod
    def known(read: Callable[[Any], Any]) -> Callable[[Any], Any]:
        """What reads a value a search asks for, refusing one of the wrong
        type.

        Args:
            read (Callable[[Any], Any]): what reads a record's.
        """

        def strict(value: Any) -> Any:
            out = None if value is None else read(value)
            if out is None:
                raise QuickBooksError
            return out

        return strict

    @staticmethod
    def read(doc: Row, name: str, read: Callable[[Any], Any]) -> Any:
        """A record's value of a field, to compare.

        Args:
            doc (Row): the record.
            name (str): the field.
            read (Callable[[Any], Any]): what reads it.
        """
        value = held(doc, name)
        return None if value is None else read(value)

    @staticmethod
    def allowed(name: str, names: tuple[str, ...] | None) -> None:
        """Refuse a field a search may not name there.

        Args:
            name (str): the field.
            names (tuple[str, ...] | None): those it may, None for any.
        """
        if names is not None and name not in (*names, *OWN):
            raise QuickBooksError

    def run(self, wanted: Asked) -> Found:
        """The records a search answers.

        Args:
            wanted (Asked): the search.
        """
        limit = bound(wanted.limit, MOST) or MOST
        start = bound(wanted.offset) or 1
        if wanted.asc and wanted.desc:
            raise QuickBooksError
        tests = [self.test(one) for one in wanted.filters]
        named_ = any(str(one.field) == "Active" for one in wanted.filters)
        if self.kind in LISTED and not named_:
            tests.append(lambda doc: doc.get("Active") is not False)
        docs = [doc for doc in self.docs if all(test(doc) for test in tests)]
        by = wanted.asc or wanted.desc
        if by:
            type_ = self.type_of(str(by))
            self.allowed(str(by), self.fields.sorts)
            docs.sort(
                key=lambda doc: self.place(doc, str(by), type_),
                reverse=bool(wanted.desc),
            )
        else:
            docs.sort(key=lambda doc: numbered(doc["Id"]))
        if wanted.count:
            return Found([], len(docs))
        if wanted.everything:
            return Found(docs, len(docs))
        first = start - 1
        return Found(docs[first : first + limit], len(docs), start)

    def place(self, doc: Row, name: str, type_: str) -> tuple:
        """Where a record goes in the order of a field, one without it last.

        Args:
            doc (Row): the record.
            name (str): the field.
            type_ (str): how it compares.
        """
        value = held(doc, name)
        read = None if value is None else self.reader(name, type_)(value)
        if read is None:
            return (True,)
        if type_ == "date":
            return False, day(value) if name.endswith("Date") else "", read
        if type_ == "text" and read.isdecimal():
            return False, int(read), ""
        return False, 0, read


def numbered(id_: str) -> tuple[float, str]:
    """Where an id goes among others: numbers first, then words.

    Args:
        id_ (str): the id.
    """
    count = int(id_) if id_.isdecimal() else math.inf
    return count, id_


def pattern(like: str) -> re.Pattern:
    """What a LIKE matches, whatever the case.

    Args:
        like (str): its text, with ``%`` for any and ``_`` for one letter.
    """
    first, *rest = re.escape(like).replace("_", ".").split("%")
    # Each part is taken where it first comes, so many of them stay quick.
    between = "".join(f"(?>.*?{part})" for part in rest[:-1])
    last = f".*{rest[-1]}" if rest else ""
    return re.compile(first + between + last, re.IGNORECASE | re.DOTALL)


def number(value: Any) -> float | None:
    """A value as a number, None for one that is none.

    Args:
        value (Any): the value.
    """
    if isinstance(value, (bool, list, dict)):
        return None
    try:
        return float(value)
    except ValueError:
        return None


def flag(value: Any) -> bool | None:
    """A value as true or false, None for one that is neither.

    Args:
        value (Any): the value.
    """
    if isinstance(value, bool):
        return value
    said = str(value).strip().lower()
    return said == "true" if said in ("true", "false") else None


def ref(value: Any) -> str:
    """The id a reference names, or an id itself.

    Args:
        value (Any): the reference or the id.
    """
    return named(value) if isinstance(value, dict) else str(value)


def text(value: Any) -> str:
    """A value as text to compare, whatever the case.

    Args:
        value (Any): the value.
    """
    return str(value).lower()

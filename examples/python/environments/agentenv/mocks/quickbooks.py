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

import asyncio
import functools
import json
from collections import defaultdict
from collections.abc import Iterator
from contextlib import AbstractContextManager
from typing import Any

from agentenv_protocol import ForwardedTool, environment_card
from jsonschema import Draft7Validator
from mcp.types import CallToolResult, TextContent
from mocks import quickbooks_wire as wire
from mocks.errors import QuickBooksError, Refused
from mocks.mock import Mock
from mocks.quickbooks_books import (
    CLASSES,
    PARTY,
    REALM,
    SETTLES,
    STATED,
    Books,
    Changes,
    Row,
    books,
    cents,
    fixture,
    lines,
    moment,
    named,
    paid,
    shown,
    translated,
)
from mocks.quickbooks_query import Found, Search, day, numeric, refused, wanted
from mocks.quickbooks_reports import Report
from mocks.quickbooks_tools import TOOLS, Tool
from mocks.quickbooks_wire import Edit
from mocks.service import Service

# What QuickBooks states of a record itself, whatever it is sent.
OWN = {
    "Balance",
    "BalanceWithJobs",
    "Classification",
    "CurrentBalance",
    "CurrentBalanceWithSubAccounts",
    "FullyQualifiedName",
    "HomeBalance",
    "HomeTotalAmt",
    "Id",
    "Level",
    "MetaData",
    "SyncToken",
    "UnappliedAmt",
    "domain",
    "sparse",
    "status",
}
NAMES = ("Title", "GivenName", "MiddleName", "FamilyName", "Suffix")
PEOPLE = ("Customer", "Vendor")
# What a change of a field adds to a record, but not to a vendor.
ADDS = {
    "DisplayName": "FullyQualifiedName",
    "Line": "LineNum",
    "ParentRef": "FullyQualifiedName",
}
# How a bill can be paid: the part that says from which account, and its type.
PAYS = {
    "Check": ("CheckPayment", "BankAccountRef", "Bank"),
    "CreditCard": ("CreditCardPayment", "CCAccountRef", "Credit Card"),
}

# The fields of a payment that are checked together.
PAYING = {"Line", "TotalAmt", "PayType", *(part for part, *_ in PAYS.values())}
# The fields of an account.
ACCOUNT = {
    "AccountAlias",
    "AccountSubType",
    "AccountType",
    "AcctNum",
    "Active",
    "Classification",
    "CurrencyRef",
    "CurrentBalance",
    "CurrentBalanceWithSubAccounts",
    "Description",
    "FullyQualifiedName",
    "MetaData",
    "Name",
    "ParentRef",
    "SubAccount",
    "TaxCodeRef",
    "TxnLocationType",
    "domain",
}
# What a field holds, of those QuickBooks would read from text or this env
# reads itself.
NUMBERS = {
    "Amount",
    "Balance",
    "BillRate",
    "CostRate",
    "Deposit",
    "ExchangeRate",
    "PurchaseCost",
    "Qty",
    "TotalAmt",
    "UnitPrice",
}
FLAGS = {
    "Active",
    "AllowIPNPayment",
    "AllowOnlineACHPayment",
    "AllowOnlineCreditCardPayment",
    "AllowOnlinePayment",
    "ApplyTaxAfterDiscount",
    "BillWithParent",
    "IncludeInAnnualTPAR",
    "Job",
    "ProcessBillPayment",
    "ProcessPayment",
    "SubItem",
    "Taxable",
    "TrackQtyOnHand",
    "Vendor1099",
}
TEXTS = {*NAMES, "CompanyName", "DisplayName", "Name", "PayType"}
LISTS = {"Line", "LinkedTxn"}


def mistyped(name: str, value: Any) -> bool:
    """Whether a field, or one inside it, holds another type than its own.

    Args:
        name (str): the field.
        value (Any): what it holds.
    """
    if value is None:
        return False
    if name in NUMBERS:
        return not numeric(value)
    if name in FLAGS:
        return not isinstance(value, bool)
    if name in TEXTS:
        return not isinstance(value, str)
    if name in LISTS and not (
        isinstance(value, list) and all(isinstance(v, dict) for v in value)
    ):
        return True
    if name in ("CheckPayment", "CreditCardPayment") or name.endswith(
        "LineDetail"
    ):
        if not isinstance(value, dict):
            return True
    if isinstance(value, dict):
        return any(mistyped(k, v) for k, v in value.items())
    return isinstance(value, list) and any(mistyped("", v) for v in value)


def names(value: Any) -> Iterator[str]:
    """Every field of a value and of what it holds.

    Args:
        value (Any): the value.
    """
    if isinstance(value, list):
        for one in value:
            yield from names(one)
    elif isinstance(value, dict):
        yield from value
        yield from names(list(value.values()))


@environment_card(name="quickbooks")
class QuickBooks(Service):
    """The company's books, on Mirage's QuickBooks mock.

    Args:
        mock (Mock): the running mock.
    """

    name = "quickbooks"

    def __init__(self, mock: Mock) -> None:
        super().__init__(mock)
        self.realm = REALM
        self.changes = Changes()
        self.last_number = 1000
        self.held: Books | None = None
        # One call at a time: a change reads the books to make it.
        self.turn = asyncio.Lock()

    @classmethod
    def running(cls) -> AbstractContextManager[Mock]:
        """The mock, which this env alone calls."""
        return Mock.spawn(cls.name, cls.fixture({}), host="127.0.0.1")

    @staticmethod
    def fixture(data: Row) -> Row:
        """The company's data as the mock loads it.

        Args:
            data (Row): the data as the benchmark publishes it.
        """
        return fixture(data)

    async def load(self, data: Row) -> None:
        """Replace the company's books.

        Args:
            data (Row): the data as the benchmark publishes it.
        """
        world = self.fixture(data)
        async with self.turn:
            await self.mock.load(world)
            self.held, self.last_number = None, 1000
            [company] = world["companies"]
            self.realm = company["realmId"]
            by_kind = defaultdict(list)
            for one in world["records"]:
                by_kind[one["kind"]].append(one["id"])
            self.changes = Changes()
            for kind, ids in by_kind.items():
                self.changes.seen(kind, ids)

    def forwarded_tools(self) -> list[ForwardedTool]:
        """The benchmark's tools, each with its own arguments."""
        return [
            ForwardedTool.listed(
                {
                    "name": tool.name,
                    "description": tool.said,
                    "inputSchema": tool.schema(),
                },
                functools.partial(self.call_tool, tool),
            )
            for tool in TOOLS
        ]

    async def call_tool(self, tool: Tool, **sent: Any) -> CallToolResult:
        """Answer one call of a tool. As Intuit's server does, it says what
        QuickBooks refused in an answer like any other.

        Args:
            tool (Tool): the tool.
            **sent (Any): the call's arguments.
        """
        sent = wire.pruned(sent, tool.schema())
        problems = Draft7Validator(tool.schema()).iter_errors(sent)
        if said := "\n".join(one.message for one in problems):
            return CallToolResult(
                content=[TextContent(type="text", text=said)], isError=True
            )
        params = sent["params"]
        ignored = wire.ignored(tool, params)
        params = {
            name: one
            for name, one in params.items()
            if name in tool.params["properties"]
        }
        try:
            async with self.turn:
                texts = await self.answer(tool, params)
        except QuickBooksError as exc:
            id_ = next(iter(params.values()), "")
            texts = [tool.failed.replace("{id}", str(id_)) + str(exc)]
        texts = [ignored, *texts] if ignored else texts
        return CallToolResult(
            content=[TextContent(type="text", text=one) for one in texts]
        )

    async def answer(self, tool: Tool, params: Row) -> list[str]:
        """What a tool answers.

        Args:
            tool (Tool): the tool.
            params (Row): its arguments.
        """
        kind = tool.kind
        if tool.does == "search":
            return await self.search(tool, params)
        if tool.does == "report":
            held = await self.books()
            report = Report(kind, held, await self.now(), params)
            return wire.answer(tool, "", report.answer())
        if tool.does == "get":
            id_ = str(next(iter(params.values()), ""))
            return wire.answer(tool, id_, await self.read(kind, id_))
        if tool.does == "delete":
            id_, token = wire.aimed(kind, params)
            return wire.answer(tool, id_, await self.delete(kind, id_, token))
        if tool.does == "create":
            id_ = await self.create(kind, wire.created(kind, params))
        else:
            edit = wire.edited(kind, params)
            id_ = edit.id
            await self.update(kind, edit)
        return wire.answer(tool, id_, await self.read(kind, id_))

    async def books(self) -> Books:
        """The company's books, read again after a change."""
        if self.held is None:
            rows = await self.mock.rows("records")
            rows = [{**one, "data": json.loads(one["data"])} for one in rows]
            self.held = books(rows, self.changes)
            numbers = (
                doc.get("DocNumber") or ""
                for doc in self.held.of("Invoice").values()
            )
            used = [int(one) for one in numbers if one.isdecimal()]
            self.last_number = max(self.last_number, *used, 0)
        return self.held

    async def read(self, kind: str, id_: str) -> Row:
        """One record as a tool answers it.

        Args:
            kind (str): its kind.
            id_ (str): its id.
        """
        held = await self.books()
        if kind in ("CompanyInfo", "Preferences"):
            if id_ not in ("", self.realm):
                raise QuickBooksError
            [company] = held.of("CompanyInfo").values()
            if kind == "Preferences":
                return wire.preferences(company)
            return shown(kind, company)
        return shown(kind, self.found(held, kind, id_))

    @staticmethod
    def found(held: Books, kind: str, id_: str) -> Row:
        """A record of the books.

        Args:
            held (Books): the books.
            kind (str): its kind.
            id_ (str): its id.

        Raises:
            QuickBooksError: there is none.
        """
        if (doc := held.of(kind).get(id_)) is None:
            raise QuickBooksError
        return doc

    async def search(self, tool: Tool, params: Row) -> list[str]:
        """What a search answers.

        Args:
            tool (Tool): the search.
            params (Row): its arguments.
        """
        if tool.kind in ("Account", "Invoice", "Item"):
            if said := refused(params):
                return [said]
        asked = wanted(tool.kind, params)
        held = await self.books()
        docs = list(held.of(tool.kind).values())
        out: Found = Search(tool.kind, docs).run(asked)
        now = moment(await self.now(), held.zone)
        return wire.found(tool, out, asked.count, now)

    async def post(self, kind: str, body: Row, **params: str) -> Row:
        """What the mock answers a change of a record with.

        Args:
            kind (str): its kind.
            body (Row): the change.
            **params (str): query parameters.

        Raises:
            QuickBooksError: it refused the change.
        """
        path = f"/v3/company/{self.realm}/{kind.lower()}"
        self.held = None
        try:
            answer = await self.call("POST", path, body, params)
        except Refused as exc:
            if exc.status != 400:
                raise
            raise QuickBooksError from exc
        if kind not in answer:
            raise QuickBooksError
        return answer[kind]

    async def create(self, kind: str, sent: Any) -> str:
        """Make a record; its id.

        Args:
            kind (str): its kind.
            sent (Any): the record, as QuickBooks takes it.
        """
        if not isinstance(sent, dict) or mistyped("", sent):
            raise QuickBooksError
        held = await self.books()
        # QuickBooks takes no opening balance.
        if kind in PEOPLE and cents(sent.get("Balance")):
            raise QuickBooksError
        doc = {name: one for name, one in sent.items() if name not in OWN}
        if kind in PEOPLE:
            parts = [doc[one] for one in NAMES if doc.get(one)]
            named_ = " ".join(parts) or doc.get("CompanyName")
            doc["DisplayName"] = doc.get("DisplayName") or named_
            doc.setdefault("PrintOnCheckName", doc["DisplayName"])
        if kind == "Invoice":
            doc.setdefault("DocNumber", str(self.last_number + 1))
            buyer = held.of("Customer").get(named(doc.get("CustomerRef")), {})
            if "PrimaryEmailAddr" in buyer:
                doc.setdefault("BillEmail", buyer["PrimaryEmailAddr"])
        doc = self.settled(kind, doc, {})
        self.check(held, kind, doc, {})
        answer = await self.post(kind, self.body(held, kind, doc))
        id_ = self.changes.enter(kind, answer["Id"])
        self.changes.given[kind, id_] = {*names(doc), *STATED[kind]}
        return id_

    async def update(self, kind: str, edit: Edit) -> None:
        """Change a record.

        Args:
            kind (str): its kind.
            edit (Edit): the change.
        """
        held = await self.books()
        before = self.found(held, kind, edit.id)
        if edit.token not in (None, before["SyncToken"]):
            raise QuickBooksError
        patch = {k: v for k, v in edit.patch.items() if k not in OWN}
        if mistyped("", patch) or (
            kind == "Account" and patch.keys() - ACCOUNT
        ):
            raise QuickBooksError
        if kind == "Bill" and "Line" in patch:
            patch["Line"] = self.merged(lines(before), patch["Line"])
        patch = self.settled(kind, patch, before)
        self.check(held, kind, patch, before)
        party = f"{PARTY[kind]}Ref" if kind in PARTY else ""
        whole = {party: before[party], **patch} if party else patch
        await self.revise(kind, before, self.body(held, kind, whole), patch)
        if kind == "Item":
            self.changes.keep(held, edit.id, patch)

    async def revise(
        self, kind: str, before: Row, body: Row, patch: Row
    ) -> None:
        """Send a change of a record.

        Args:
            kind (str): its kind.
            before (Row): the record.
            body (Row): the change, as the mock takes it.
            patch (Row): the fields it is to show from now on.
        """
        key, mark = (kind, before["Id"]), self.marked(kind, before)
        answer = await self.post(kind, {**body, **mark, "sparse": True})
        if answer["SyncToken"] == mark["SyncToken"]:
            self.changes.still[key] = self.changes.still.get(key, 0) + 1
        self.changes.wrote.add(key)
        if "Line" in patch:
            self.changes.leave(key, answer.get("Line") or [])
        given = self.changes.given.get(key) or {*names(before)} - {"LineNum"}
        adds = {} if kind == "Vendor" else ADDS
        more = {adds[name] for name in adds.keys() & patch.keys()}
        self.changes.given[key] = {*given, *names(patch), *more}

    def marked(self, kind: str, doc: Row) -> Row:
        """Which version of a record a change is to, in the mock's words.

        Args:
            kind (str): its kind.
            doc (Row): the record.
        """
        key = kind, doc["Id"]
        version = int(doc["SyncToken"]) - self.changes.still.get(key, 0)
        return {"Id": self.changes.inward(*key), "SyncToken": str(version)}

    async def delete(self, kind: str, id_: str, token: str | None) -> Row:
        """Delete a transaction, or make a record of a list inactive.

        Args:
            kind (str): its kind.
            id_ (str): its id.
            token (str | None): the version the caller read, None for any.
        """
        held = await self.books()
        if id_ not in held.of(kind) and kind in ("Customer", "Item"):
            raise QuickBooksError(
                f"Error: Unable to retrieve {kind.lower()} for inactive update"
            )
        before = self.found(held, kind, id_)
        if token not in (None, before["SyncToken"]):
            raise QuickBooksError
        if kind not in PARTY:
            off = {"Active": False}
            await self.revise(kind, before, off, off)
            return await self.read(kind, id_)
        await self.post(kind, self.marked(kind, before), operation="delete")
        return wire.deleted(kind, id_, await self.now(), held.zone)

    def body(self, held: Books, kind: str, doc: Row) -> Row:
        """A record as the mock takes it: by its own ids.

        Args:
            held (Books): the books.
            kind (str): its kind.
            doc (Row): the record, by the ids callers know.
        """

        def inward(to: str, id_: str) -> str:
            self.found(held, to, id_)
            return self.changes.inward(to, id_)

        return translated(doc, kind, inward)

    @staticmethod
    def settled(kind: str, doc: Row, before: Row) -> Row:
        """What was sent as the mock takes it: a new account with its detail
        type, a customer under another as a job, a payment with every amount,
        and an invoice or a bill it names twice on one line.

        Args:
            kind (str): the record's kind.
            doc (Row): what was sent.
            before (Row): the record, empty for a new one.
        """
        if kind == "Account" and not before:
            _, usual = CLASSES.get(doc["AccountType"], ("", ""))
            return {"AccountSubType": usual, **doc}
        if kind == "Customer":
            job = isinstance(doc.get("ParentRef"), dict)
            if not before:
                return {"Job": job, **doc}
            if "ParentRef" in doc and not job:
                raise QuickBooksError
            return {**doc, "Job": True} if job else doc
        if kind not in SETTLES or "Line" not in doc:
            return doc
        sent = doc["Line"] or []
        spare = cents({**before, **doc}.get("TotalAmt"))
        spare -= sum(cents(line.get("Amount")) for line in sent)
        unsaid = [line for line in sent if line.get("Amount") is None]
        joined: dict[str, Row] = {}
        for at, line in enumerate(sent):
            pays = [
                (o.get("TxnType"), str(o.get("TxnId"))) for o in paid(line)
            ]
            key = json.dumps(pays or at)
            amount = spare if unsaid == [line] else cents(line.get("Amount"))
            amount += cents(joined.get(key, {}).get("Amount"))
            joined[key] = {**line, "Amount": amount / 100}
        return {**doc, "Line": list(joined.values())}

    @staticmethod
    def merged(held: list[Row], sent: list[Row]) -> list[Row]:
        """A bill's lines once some of them change: one sent with the id of a
        line changes that line, any other is new.

        Args:
            held (list[Row]): its lines.
            sent (list[Row]): the lines that were sent.
        """
        by_id = {one["Id"]: one for one in sent if one.get("Id")}
        out = []
        for line in held:
            change = by_id.pop(line["Id"], {})
            block = change.get("DetailType", line["DetailType"])
            detail = {**line.get(block, {}), **change.get(block, {})}
            if "ItemAccountRef" not in change.get(block, {}):
                detail.pop("ItemAccountRef", None)
            kept = {k: v for k, v in line.items() if not k.endswith("Detail")}
            out.append({**kept, **change, block: detail})
        new = [one for one in sent if not one.get("Id") or one["Id"] in by_id]
        return out + new

    def check(self, held: Books, kind: str, doc: Row, before: Row) -> None:
        """Refuse a change that the benchmark's server refuses and QuickBooks
        doesn't.

        Args:
            held (Books): the books.
            kind (str): the record's kind.
            doc (Row): what changes.
            before (Row): the record, empty for a new one.

        Raises:
            QuickBooksError: it does.
        """
        after = {**before, **doc}
        for name in ("TxnDate", "DueDate"):
            if name in doc and day(doc[name]) != doc[name]:
                raise QuickBooksError
        if kind == "Item" and "IncomeAccountRef" in doc:
            into = held.of("Account").get(named(doc["IncomeAccountRef"]), {})
            if into.get("AccountType") in ("Bank", "Credit Card"):
                raise QuickBooksError
        if kind in PEOPLE and ("DisplayName" in doc or doc.get("Active")):
            name = str(after["DisplayName"] or "").strip().casefold()
            for other in PEOPLE:
                for id_, one in held.of(other).items():
                    if (other, id_) == (kind, before.get("Id")):
                        continue
                    same = one["DisplayName"].strip().casefold() == name
                    if same and one.get("Active") is not False:
                        raise QuickBooksError
        if kind == "Invoice" and "DocNumber" in doc:
            for id_, one in held.of(kind).items():
                if id_ != before.get("Id"):
                    if one.get("DocNumber") == doc["DocNumber"]:
                        raise QuickBooksError
        if kind in PARTY and before:
            party = f"{PARTY[kind]}Ref"
            settled = before.get("LinkedTxn") or (
                kind in SETTLES
                and "Line" not in doc
                and held.applied[kind, before["Id"]]
            )
            if settled and named(after[party]) != named(before[party]):
                raise QuickBooksError
        if kind in SETTLES.values():
            self.check_owed(doc, before)
        if kind in SETTLES and doc.keys() & PAYING:
            self.check_paid(held, kind, after)

    @staticmethod
    def check_owed(doc: Row, before: Row) -> None:
        """Refuse an invoice or a bill linked to a transaction it isn't, or of
        less than what was paid of it.

        Args:
            doc (Row): what changes.
            before (Row): the record, empty for a new one.
        """
        had = before.get("LinkedTxn") or []
        if any(one not in had for one in doc.pop("LinkedTxn", None) or []):
            raise QuickBooksError
        if before and "Line" in doc:
            # A note's amount counts for nothing, and the mock drops it.
            total = sum(
                cents(one.get("Amount"))
                for one in lines(doc)
                if one.get("DetailType") != "DescriptionOnly"
            )
            if total < cents(before["TotalAmt"]) - cents(before["Balance"]):
                raise QuickBooksError

    @staticmethod
    def check_paid(held: Books, kind: str, after: Row) -> None:
        """Refuse a payment of more than what is owed, or of another amount
        than it says.

        Args:
            held (Books): the books.
            kind (str): its kind.
            after (Row): the payment as it would be.
        """
        pays: dict[str, int] = defaultdict(int)
        for line in lines(after):
            for one in paid(line):
                pays[str(one.get("TxnId"))] += cents(line.get("Amount"))
        had = dict(held.applied.get((kind, after.get("Id", "")), ()))
        for id_, amount in pays.items():
            txn = QuickBooks.found(held, SETTLES[kind], id_)
            if amount > cents(txn["Balance"]) + had.get(id_, 0):
                raise QuickBooksError
        total = cents(after.get("TotalAmt"))
        spare = total - sum(pays.values())
        if spare < 0 or (pays and spare and kind == "BillPayment"):
            raise QuickBooksError
        if kind == "BillPayment":
            if not total or after.get("PayType") not in PAYS:
                raise QuickBooksError
            part, ref, type_ = PAYS[after["PayType"]]
            account = named((after.get(part) or {}).get(ref))
            if held.of("Account").get(account, {}).get("AccountType") != type_:
                raise QuickBooksError

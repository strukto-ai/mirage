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

import math
from collections.abc import Callable, Collection, Iterable
from datetime import datetime
from typing import Any, NamedTuple
from zoneinfo import ZoneInfo

Row = dict[str, Any]
Kinds = dict[str, dict[str, Row]]
Key = tuple[str, str]

REALM = "9341452834567890"
ZONE = "America/Los_Angeles"
CURRENCY = {"value": "USD", "name": "United States Dollar"}
LISTED = ("Customer", "Vendor", "Item", "Account", "Term")
# What each list in the company's published data holds.
COLLECTIONS = {
    "accounts": "Account",
    "bill_payments": "BillPayment",
    "bills": "Bill",
    "customers": "Customer",
    "invoices": "Invoice",
    "items": "Item",
    "payments": "Payment",
    "purchases": "Purchase",
    "terms": "Term",
    "vendors": "Vendor",
}
TERMS = (
    ("Due on Receipt", 0),
    ("Net 15", 15),
    ("Net 30", 30),
    ("Net 60", 60),
)
COMPANY = {
    "Id": "1",
    "CompanyName": "Company",
    "LegalName": "Company",
    "Country": "US",
    "DefaultTimeZone": ZONE,
    "FiscalYearStartMonth": "January",
    "SupportedLanguages": "en",
}
# What a reference field names; ParentRef names its own kind.
REFS = {
    "APAccountRef": "Account",
    "ARAccountRef": "Account",
    "AccountRef": "Account",
    "BankAccountRef": "Account",
    "CCAccountRef": "Account",
    "CustomerRef": "Customer",
    "DepositToAccountRef": "Account",
    "DiscountAccountRef": "Account",
    "ExpenseAccountRef": "Account",
    "IncomeAccountRef": "Account",
    "ItemAccountRef": "Account",
    "ItemRef": "Item",
    "PrefVendorRef": "Vendor",
    "SalesTermRef": "Term",
    "TermRef": "Term",
    "VendorRef": "Vendor",
}
# Whose name a transaction is under, what a payment pays, and the account an
# amount that is owed goes to.
PARTY = {
    "Invoice": "Customer",
    "Payment": "Customer",
    "Bill": "Vendor",
    "BillPayment": "Vendor",
}
SETTLES = {"Payment": "Invoice", "BillPayment": "Bill"}
OWED = {"Customer": "Accounts Receivable", "Vendor": "Accounts Payable"}
OWING = {"Customer": "ARAccountRef", "Vendor": "APAccountRef"}
SALE = "SalesItemLineDetail"
EXPENSE = "AccountBasedExpenseLineDetail"
BOUGHT = "ItemBasedExpenseLineDetail"
# What the mock puts on a line that is only a note.
NOTE = "DescriptionLineDetail"
SUBTOTAL = "SubTotalLineDetail"
# Each account type's classification, and the detail type of an account of it
# that states none.
CLASSES = {
    "Bank": ("Asset", "Checking"),
    "Accounts Receivable": ("Asset", "AccountsReceivable"),
    "Other Current Asset": ("Asset", "OtherCurrentAssets"),
    "Fixed Asset": ("Asset", "OtherFixedAssets"),
    "Other Asset": ("Asset", "OtherLongTermAssets"),
    "Accounts Payable": ("Liability", "AccountsPayable"),
    "Credit Card": ("Liability", "CreditCard"),
    "Other Current Liability": ("Liability", "OtherCurrentLiabilities"),
    "Long Term Liability": ("Liability", "OtherLongTermLiabilities"),
    "Equity": ("Equity", "OwnersEquity"),
    "Income": ("Revenue", "SalesOfProductIncome"),
    "Other Income": ("Revenue", "OtherMiscellaneousIncome"),
    "Cost of Goods Sold": ("Expense", "SuppliesMaterialsCogs"),
    "Expense": ("Expense", "OtherMiscellaneousServiceCost"),
    "Other Expense": ("Expense", "OtherMiscellaneousExpense"),
}
# What the benchmark's server states on a record it makes, besides what it was
# given; LineNum stands for its lines' numbers.
STATED = {
    "Customer": (
        "Active",
        "Balance",
        "BalanceWithJobs",
        "BillWithParent",
        "CurrencyRef",
        "DisplayName",
        "FullyQualifiedName",
        "Job",
        "PreferredDeliveryMethod",
        "PrintOnCheckName",
    ),
    "Vendor": (
        "Active",
        "Balance",
        "CurrencyRef",
        "DisplayName",
        "PrintOnCheckName",
        "Vendor1099",
    ),
    "Item": (
        "Active",
        "FullyQualifiedName",
        "SubItem",
        "Taxable",
        "TrackQtyOnHand",
        "UnitPrice",
    ),
    "Account": (
        "AccountSubType",
        "Active",
        "Classification",
        "CurrencyRef",
        "CurrentBalance",
        "CurrentBalanceWithSubAccounts",
        "FullyQualifiedName",
        "SubAccount",
    ),
    "Invoice": (
        "ARAccountRef",
        "ApplyTaxAfterDiscount",
        "BillAddr",
        "BillEmail",
        "DocNumber",
        "DueDate",
        "EmailStatus",
        "LineNum",
        "PrintStatus",
        "SalesTermRef",
        "TxnDate",
        "TxnTaxDetail",
    ),
    "Bill": ("APAccountRef", "DueDate", "LineNum", "SalesTermRef", "TxnDate"),
    "Payment": (
        "ARAccountRef",
        "DepositToAccountRef",
        "ProcessPayment",
        "TxnDate",
    ),
    "BillPayment": ("ProcessBillPayment", "TxnDate"),
}
# The balance of each kind that has one, and that with the records under it.
BALANCES = {
    "Account": ("CurrentBalance", "CurrentBalanceWithSubAccounts"),
    "Customer": ("Balance", "BalanceWithJobs"),
    "Vendor": ("Balance", ""),
}
# What the mock adds to each line that no one gave it a value for.
LINE_ADDED = ("BillableStatus", "TaxCodeRef")


def cents(value: Any) -> int:
    """An amount in whole cents, 0 for none.

    Args:
        value (Any): the amount, as the record states it.
    """
    held = round(float(value or 0) * 100, 6)
    return int(math.copysign(math.floor(abs(held) + 0.5), held))


def named(ref: Any) -> str:
    """The id a reference names, or no text.

    Args:
        ref (Any): the reference.
    """
    value = ref.get("value") if isinstance(ref, dict) else None
    return "" if value is None else str(value)


def moment(value: datetime, zone: str) -> str:
    """A moment as QuickBooks writes it: to the millisecond, in the
    company's zone.

    Args:
        value (datetime): the moment.
        zone (str): the company's IANA zone.
    """
    return value.astimezone(ZoneInfo(zone)).isoformat(timespec="milliseconds")


def stamp(value: str, zone: str) -> str:
    """When a record was made or changed: as published, or in the company's
    zone when the mock put it there, which it does in UTC.

    Args:
        value (str): the moment, as the mock keeps it.
        zone (str): the company's IANA zone.
    """
    return (
        moment(datetime.fromisoformat(value), zone) if made(value) else value
    )


def made(value: str) -> bool:
    """Whether the mock itself wrote a moment, and not the seed.

    Args:
        value (str): the moment, as the mock keeps it.
    """
    return value.endswith("Z")


def lines(doc: Row) -> list[Row]:
    """A transaction's own lines, without the subtotal's.

    Args:
        doc (Row): the transaction.
    """
    held = doc.get("Line") or []
    return [one for one in held if one.get("DetailType") != SUBTOTAL]


def detail(line: Row) -> Row:
    """What a line sells or buys.

    Args:
        line (Row): the line.
    """
    return line.get(line.get("DetailType") or "") or {}


def paid(line: Row) -> list[Row]:
    """The transactions a payment's line pays.

    Args:
        line (Row): the line.
    """
    return line.get("LinkedTxn") or []


class Changes:
    """What was written since the data was loaded, as the benchmark's server
    states it and the mock doesn't. The benchmark numbers each kind on its
    own, where the mock, as QuickBooks does, has one count for every
    transaction and one for customers and vendors."""

    def __init__(self) -> None:
        self.shown: dict[Key, str] = {}
        self.held: dict[Key, str] = {}
        self.last: dict[str, int] = {}
        # The fields that each record written since shows.
        self.given: dict[Key, set[str]] = {}
        # The changes that changed nothing, which the mock doesn't count.
        self.still: dict[Key, int] = {}
        # The records changed since the books were last read.
        self.wrote: set[Key] = set()
        # The balances then, and when each last moved or its record changed.
        self.balances: dict[Key, int] = {}
        self.stamps: dict[Key, str] = {}
        # The customers whose balance has moved.
        self.moved: set[str] = set()
        # The account that a line of a transaction stays in, with its item,
        # since the item took another.
        self.kept: dict[Key, dict[str, tuple[str, Row]]] = {}

    def seen(self, kind: str, ids: Iterable[str]) -> None:
        """Count from the highest number the loaded records have.

        Args:
            kind (str): their kind.
            ids (Iterable[str]): their ids.
        """
        self.last[kind] = max(
            (int(i) for i in ids if i.isdecimal()), default=0
        )

    def enter(self, kind: str, held: str) -> str:
        """Number a record just made.

        Args:
            kind (str): its kind.
            held (str): its id in the mock.
        """
        self.last[kind] = self.last.get(kind, 0) + 1
        shown = str(self.last[kind])
        self.shown[kind, held] = shown
        self.held[kind, shown] = held
        return shown

    def keep(self, held: "Books", item: str, patch: Row) -> None:
        """Leave what was sold or bought in the accounts it went to, as an
        item takes others.

        Args:
            held (Books): the books before.
            item (str): the item's id.
            patch (Row): what changes of it.
        """
        was = held.of("Item")[item]
        fields = {SALE: "IncomeAccountRef", BOUGHT: "ExpenseAccountRef"}
        moved = {
            block: was[name]
            for block, name in fields.items()
            if was.get(name)
            and named(patch.get(name, was[name])) != named(was[name])
        }
        for txn in held.txns if moved else ():
            for line in lines(txn.doc):
                into = moved.get(line.get("DetailType", ""))
                if into and named(detail(line).get("ItemRef")) == item:
                    kept = self.kept.setdefault((txn.kind, txn.doc["Id"]), {})
                    if kept.get(line["Id"], ("",))[0] != item:
                        kept[line["Id"]] = item, into

    def leave(self, key: Key, now: list[Row]) -> None:
        """Forget the lines a transaction no longer has, or has of another
        item.

        Args:
            key (Key): the transaction.
            now (list[Row]): its lines, as the mock has them.
        """
        has = {
            (line.get("Id"), named(detail(line).get("ItemRef")))
            for line in now
        }
        self.kept[key] = {
            id_: (item, into)
            for id_, (item, into) in self.kept.get(key, {}).items()
            if (id_, self.inward("Item", item)) in has
        }

    def stays(self, key: Key, line: Row) -> Row:
        """A line in the account it stays in, where there is one.

        Args:
            key (Key): the transaction.
            line (Row): the line.
        """
        item, into = self.kept.get(key, {}).get(line.get("Id"), ("", {}))
        said = detail(line)
        if not into or named(said.get("ItemRef")) != item:
            return line
        block = line["DetailType"]
        return {**line, block: {**said, "ItemAccountRef": into}}

    def outward(self, kind: str, held: str) -> str:
        """The id callers know a record by.

        Args:
            kind (str): its kind.
            held (str): its id in the mock.
        """
        return self.shown.get((kind, held), held)

    def inward(self, kind: str, shown: str) -> str:
        """A record's id in the mock.

        Args:
            kind (str): its kind.
            shown (str): the id callers know it by.
        """
        return self.held.get((kind, shown), shown)


class Leg(NamedTuple):
    """What a transaction adds to one account, as its balance counts."""

    account: str
    amount: int
    said: str
    line: Row | None = None


class Txn(NamedTuple):
    """A transaction and what it posts: its own account, then its lines'."""

    kind: str
    doc: Row
    day: str
    legs: list[Leg]


class Books:
    """The company's records as the benchmark's server shows them, with the
    balances their transactions come to.

    Args:
        kinds (Kinds): each kind's records, by id.
        zone (str): the company's IANA zone.
    """

    def __init__(self, kinds: Kinds, zone: str = ZONE) -> None:
        self.kinds = kinds
        self.zone = zone
        self.applied: dict[Key, list[tuple[str, int]]] = {}
        self.owed: dict[Key, int] = {}
        self.posted: dict[str, int] = {}
        self.txns: list[Txn] = []
        self.rolled: dict[Key, int] = {}
        self.usual: dict[str, str] = {}
        for payment, target in SETTLES.items():
            self.settle(payment, target)
        for kind in (*PARTY, "Purchase"):
            for doc in self.of(kind).values():
                self.post(kind, doc)

    def of(self, kind: str) -> dict[str, Row]:
        """A kind's records, by id.

        Args:
            kind (str): the kind.
        """
        return self.kinds.get(kind, {})

    def settle(self, payment: str, target: str) -> None:
        """Work out what is left open of what payments pay.

        Args:
            payment (str): the kind that pays.
            target (str): the kind it pays.
        """
        open_: dict[str, int] = {}
        links: dict[str, list[Row]] = {}
        for id_, doc in self.of(payment).items():
            pays = [
                (one["TxnId"], cents(line.get("Amount")))
                for line in lines(doc)
                for one in paid(line)
            ]
            self.applied[payment, id_] = pays
            for txn, amount in pays:
                open_[txn] = open_.get(txn, 0) + amount
                links.setdefault(txn, []).append(
                    {"TxnId": id_, "TxnType": payment}
                )
            if payment == "Payment":
                left = cents(doc["TotalAmt"]) - sum(a for _, a in pays)
                doc["UnappliedAmt"] = left / 100
        for id_, doc in self.of(target).items():
            total = sum(cents(line.get("Amount")) for line in lines(doc))
            doc["TotalAmt"] = total / 100
            doc["Balance"] = (total - open_.get(id_, 0)) / 100
            doc["LinkedTxn"] = links.get(id_, [])

    def post(self, kind: str, doc: Row) -> None:
        """Put a transaction in the ledger.

        Args:
            kind (str): its kind.
            doc (Row): the transaction.
        """
        legs = self.legs(kind, doc)
        self.txns.append(Txn(kind, doc, doc["TxnDate"][:10], legs))
        for leg in legs:
            self.posted[leg.account] = (
                self.posted.get(leg.account, 0) + leg.amount
            )
        if kind in PARTY:
            party = PARTY[kind]
            key = party, named(doc.get(f"{party}Ref"))
            self.owed[key] = self.owed.get(key, 0) + self.owes(kind, doc)

    def owes(self, kind: str, doc: Row) -> int:
        """What a transaction adds to what its customer or vendor owes or is
        owed.

        Args:
            kind (str): its kind.
            doc (Row): the transaction.
        """
        if kind not in SETTLES:
            return cents(doc["Balance"])
        pays = self.applied[kind, doc["Id"]]
        return sum(amount for _, amount in pays) - cents(doc["TotalAmt"])

    def account(self, type_: str) -> str:
        """The account of a type that a transaction naming none goes to.

        Args:
            type_ (str): the type, or the detail type.
        """
        if type_ not in self.usual:
            found = (
                (doc.get("Active") is False, id_)
                for id_, doc in self.of("Account").items()
                if type_ in (doc.get("AccountType"), doc.get("AccountSubType"))
            )
            _, self.usual[type_] = min(found, default=(False, ""))
        return self.usual[type_]

    def legs(self, kind: str, doc: Row) -> list[Leg]:
        """What a transaction posts.

        Args:
            kind (str): its kind.
            doc (Row): the transaction.
        """
        total = cents(doc["TotalAmt"])
        memo = doc.get("PrivateNote") or ""
        if kind == "Purchase":
            card = doc.get("PaymentType") == "CreditCard"
            own = named(doc["AccountRef"]), total if card else -total
        else:
            other = named(doc.get(OWING[PARTY[kind]]))
            other = other or self.account(OWED[PARTY[kind]])
            own = other, total
        if kind == "Payment":
            into = named(doc.get("DepositToAccountRef")) or self.account(
                "UndepositedFunds"
            )
            return [Leg(into, total, memo), Leg(other, -total, memo)]
        if kind == "BillPayment":
            card = named(
                (doc.get("CreditCardPayment") or {}).get("CCAccountRef")
            )
            bank = named((doc.get("CheckPayment") or {}).get("BankAccountRef"))
            first = Leg(card, total, memo) if card else Leg(bank, -total, memo)
            return [first, Leg(other, -total, memo)]
        return [
            Leg(*own, memo),
            *(
                Leg(
                    self.charged(line),
                    cents(line.get("Amount")),
                    line.get("Description") or "",
                    line,
                )
                for line in lines(doc)
            ),
        ]

    def charged(self, line: Row) -> str:
        """The account a line goes to: its own, or its item's.

        Args:
            line (Row): the line.
        """
        said = detail(line)
        own = named(said.get("AccountRef")) or named(
            said.get("ItemAccountRef")
        )
        if own:
            return own
        item = self.of("Item").get(named(said.get("ItemRef"))) or {}
        sold = line.get("DetailType") == SALE
        return named(item.get(f"{'Income' if sold else 'Expense'}AccountRef"))

    def balance(self, add: bool = True) -> None:
        """State each account's, customer's and vendor's balance: what it
        opened with and what its transactions come to.

        Args:
            add (bool): False to take the transactions' part out of a balance
                already stated, which leaves the opening one.
        """
        sign = 1 if add else -1
        for id_, doc in self.of("Account").items():
            now = cents(doc.get("CurrentBalance"))
            now += sign * self.posted.get(id_, 0)
            doc["CurrentBalance"] = now / 100
        for party in OWED:
            for id_, doc in self.of(party).items():
                now = cents(doc.get("Balance"))
                now += sign * self.owed.get((party, id_), 0)
                doc["Balance"] = now / 100
        if add:
            for kind, (own, rolled) in BALANCES.items():
                self.roll(kind, own, rolled)

    def roll(self, kind: str, own: str, rolled: str) -> None:
        """Add up each record's balance with those under it, and state it
        where the record shows one.

        Args:
            kind (str): the kind.
            own (str): the field of its own balance.
            rolled (str): the field of both.
        """
        docs = self.of(kind)
        sums = dict.fromkeys(docs, 0)
        for doc in docs.values():
            at, above = doc["Id"], set()
            while at in docs and at not in above:
                sums[at] += cents(doc[own])
                above.add(at)
                at = named(docs[at].get("ParentRef"))
        for id_, doc in docs.items():
            self.rolled[kind, id_] = sums[id_]
            if rolled in doc:
                doc[rolled] = sums[id_] / 100


def fixture(data: Row) -> dict[str, list[Row]]:
    """The company's data as the mock loads it. A balance the data states is
    kept less what the data's own transactions come to.

    Args:
        data (Row): the data as the benchmark publishes it.

    Raises:
        ValueError: it has records of a kind the mock doesn't take, or two
            of one id.
    """
    kinds: Kinds = {kind: {} for kind in COLLECTIONS.values()}
    for name, records in data.items():
        if not isinstance(records, list) or not records:
            continue
        if name not in COLLECTIONS:
            raise ValueError(f"the QuickBooks mock takes no {name}")
        kinds[COLLECTIONS[name]] = {
            str(one["Id"]): {**one, "Id": str(one["Id"])} for one in records
        }
        if len(kinds[COLLECTIONS[name]]) != len(records):
            raise ValueError(f"{name} repeats an Id")
    company = {**COMPANY, **(data.get("company_info") or {})}
    zone = company["DefaultTimeZone"]
    now = data.get("current_date")
    loaded = moment(
        datetime.fromisoformat(now) if now else datetime.now().astimezone(),
        zone,
    )
    if not kinds["Term"]:
        kinds["Term"] = {
            str(at): {
                "Id": str(at),
                "Name": name,
                "Type": "STANDARD",
                "DueDays": days,
                "Active": True,
            }
            for at, (name, days) in enumerate(TERMS, 1)
        }
    Books(kinds, zone).balance(add=False)
    kinds["CompanyInfo"] = {company["Id"]: company}
    rows = [
        row(kind, doc, loaded)
        for kind, docs in kinds.items()
        for doc in docs.values()
    ]
    realm = str(data.get("current_realm_id") or REALM)
    return {
        "companies": [{"realmId": realm, "timeZone": zone}],
        "records": rows,
    }


def classed(doc: Row) -> str:
    """The classification an account's type gives it.

    Args:
        doc (Row): the account.
    """
    of, _ = CLASSES.get(doc.get("AccountType", ""), ("", ""))
    return of


def row(kind: str, doc: Row, loaded: str) -> Row:
    """A record as the mock keeps one.

    Args:
        kind (str): its kind.
        doc (Row): the record.
        loaded (str): when it is loaded, for one that doesn't say when it was
            made.
    """
    meta = doc.get("MetaData") or {}
    at = meta.get("CreateTime") or loaded
    return {
        "kind": kind,
        "id": doc["Id"],
        "syncToken": int(doc.get("SyncToken") or 0),
        "createdAt": at.replace("Z", "+00:00"),
        "updatedAt": (meta.get("LastUpdatedTime") or at).replace(
            "Z", "+00:00"
        ),
        "data": {
            k: v
            for k, v in doc.items()
            if k not in ("Id", "SyncToken", "domain", "sparse", "status")
        },
    }


def books(rows: list[Row], changes: Changes) -> Books:
    """The company's books, from what the mock holds.

    Args:
        rows (list[Row]): the mock's records.
        changes (Changes): what was written since the data was loaded.
    """
    kinds: Kinds = {}
    [company] = [one["data"] for one in rows if one["kind"] == "CompanyInfo"]
    zone = company["DefaultTimeZone"]
    for one in rows:
        kind = one["kind"]
        shown = changes.outward(kind, one["id"])
        doc = document(one, shown, changes, zone)
        kinds.setdefault(kind, {})[shown] = doc
    changes.wrote.clear()
    held = Books(kinds, zone)
    held.balance()
    stamps = [one["updatedAt"] for one in rows if made(one["updatedAt"])]
    for key, now in held.rolled.items():
        if now != changes.balances.get(key, now):
            kind, id_ = key
            changes.stamps[key] = max(stamps)
            moved = stamp(changes.stamps[key], zone)
            held.of(kind)[id_]["MetaData"]["LastUpdatedTime"] = moved
            if kind == "Customer":
                changes.moved.add(id_)
    changes.balances = held.rolled
    for id_ in changes.moved & held.of("Customer").keys():
        doc = held.of("Customer")[id_]
        doc["BalanceWithJobs"] = held.rolled["Customer", id_] / 100
    for (kind, id_), given in changes.given.items():
        if doc := held.of(kind).get(id_):
            fill(held, kind, doc, given, changes.kept.get((kind, id_), {}))
    return held


def document(one: Row, shown: str, changes: Changes, zone: str) -> Row:
    """A record as the mock holds it, under the ids callers know.

    Args:
        one (Row): the mock's row.
        shown (str): the id callers know it by.
        changes (Changes): what was written since the data was loaded.
        zone (str): the company's IANA zone.
    """
    kind, data = one["kind"], one["data"]
    key, changed = (kind, shown), one["updatedAt"]
    given = changes.given.get(key)
    # A record the mock hasn't written since names nothing made since.
    if made(changed):
        data = translated(data, kind, changes.outward)
    if given is not None:
        stated = dict.fromkeys(given & set(BALANCES.get(kind, ())), 0)
        data = stated | {k: v for k, v in data.items() if k in given}
    if key in changes.kept:
        data = {
            **data,
            "Line": [changes.stays(key, one) for one in data["Line"]],
        }
    # The mock marks a customer or a vendor for any change under its name.
    if kind in BALANCES:
        if key in changes.wrote:
            changes.stamps[key] = changed
        changed = changes.stamps.setdefault(key, changed)
    return {
        **data,
        "Id": shown,
        "SyncToken": str(one["syncToken"] + changes.still.get(key, 0)),
        "MetaData": {
            "CreateTime": stamp(one["createdAt"], zone),
            "LastUpdatedTime": stamp(changed, zone),
        },
    }


def translated(value: Any, kind: str, id_of: Callable[[str, str], str]) -> Any:
    """Part of a record with each id it names in the mock's words or the
    callers'.

    Args:
        value (Any): the part.
        kind (str): the record's kind.
        id_of (Callable[[str, str], str]): ``Changes.outward`` or
            ``Changes.inward``.
    """
    if isinstance(value, list):
        return [translated(one, kind, id_of) for one in value]
    if not isinstance(value, dict):
        return value
    out: Row = {}
    for field, one in value.items():
        to = kind if field == "ParentRef" else REFS.get(field)
        if to and isinstance(one, dict) and one.get("value") is not None:
            out[field] = {**one, "value": id_of(to, str(one["value"]))}
        elif field == "TxnId":
            out[field] = id_of(str(value.get("TxnType")), str(one))
        else:
            out[field] = translated(one, kind, id_of)
    return out


def fill(
    held: Books, kind: str, doc: Row, given: set[str], kept: Collection[str]
) -> None:
    """Put back what the mock works out as it answers and doesn't keep: a
    name beside each id, and what the benchmark's server states on a record
    it wrote.

    Args:
        held (Books): the books.
        kind (str): the record's kind.
        doc (Row): the record.
        given (set[str]): the fields it is to show.
        kept (Collection[str]): the lines that stay in an account.
    """
    party = PARTY.get(kind, "")
    under = named(doc.get("ParentRef")) != ""
    worked = {
        "Classification": classed(doc),
        "CurrencyRef": {"value": "USD"} if party else CURRENCY,
        "FullyQualifiedName": path(held, kind, doc),
        "SubAccount": under,
        "SubItem": under,
        "ProcessBillPayment": False,
        "TxnTaxDetail": {"TotalTax": 0},
        OWING.get(party, ""): {"value": held.account(OWED.get(party, ""))},
    }
    always = {"Classification", "FullyQualifiedName", "SubAccount"}
    for field in given & worked.keys():
        if field in always or field not in doc:
            doc[field] = worked[field]
    if kind == "BillPayment" and "PrintStatus" not in given:
        doc.get("CheckPayment", {}).pop("PrintStatus", None)
    label(held, kind, doc)
    if kind in ("Invoice", "Bill"):
        doc["Line"] = numbered(kind, doc, given, kept)


def path(held: Books, kind: str, doc: Row) -> str:
    """A record's name after those it is under.

    Args:
        held (Books): the books.
        kind (str): its kind.
        doc (Row): the record.
    """
    names: list[str] = []
    at, above = doc, set()
    while at and at["Id"] not in above:
        above.add(at["Id"])
        names.insert(0, at.get("DisplayName") or at.get("Name") or "")
        at = held.of(kind).get(named(at.get("ParentRef")))
    return ":".join(names)


def label(held: Books, kind: str, value: Any) -> None:
    """Put the name beside each id a part of a record names.

    Args:
        held (Books): the books.
        kind (str): the record's kind.
        value (Any): the part.
    """
    if isinstance(value, list):
        for one in value:
            label(held, kind, one)
    if not isinstance(value, dict):
        return
    for field, one in value.items():
        to = kind if field == "ParentRef" else REFS.get(field)
        found = held.of(to).get(named(one)) if to else None
        if found and "name" not in one:
            name = found.get("DisplayName") or found.get("Name")
            value[field] = {**one, "name": name}
        elif to is None:
            label(held, kind, one)


def numbered(
    kind: str, doc: Row, given: set[str], kept: Collection[str]
) -> list[Row]:
    """A transaction's lines without what the mock put on them; with their
    numbers, and an invoice's with their subtotal, once they are written.

    Args:
        kind (str): its kind.
        doc (Row): the transaction.
        given (set[str]): the fields it is to show.
        kept (Collection[str]): the lines that stay in an account.
    """
    out, written = [], "LineNum" in given
    for at, line in enumerate(lines(doc), 1):
        block = line["DetailType"]
        said = {
            k: v
            for k, v in detail(line).items()
            if (
                line["Id"] in kept
                if k == "ItemAccountRef"
                else k not in LINE_ADDED or k in given
            )
        }
        one = {
            k: v
            for k, v in line.items()
            if k not in ("LineNum", NOTE) and v != []
        }
        number = {"LineNum": at} if written else {}
        own = {block: said} if block in line else {}
        out.append({**one, **number, **own})
    if written and kind == "Invoice":
        total = doc["TotalAmt"]
        out.append({"Amount": total, "DetailType": SUBTOTAL, SUBTOTAL: {}})
    return out


def ordered(value: Any) -> Any:
    """A value with its fields in the order the benchmark's database keeps
    them: the shortest first, then by letter.

    Args:
        value (Any): the value.
    """
    if isinstance(value, list):
        return [ordered(one) for one in value]
    if not isinstance(value, dict):
        return value
    fields = sorted(value, key=lambda name: (len(name.encode()), name))
    return {name: ordered(value[name]) for name in fields}


def shown(kind: str, doc: Row) -> Row:
    """A record as a tool answers it.

    Args:
        kind (str): its kind.
        doc (Row): the record.
    """
    last = {"Id": doc["Id"], "SyncToken": doc["SyncToken"]}
    # The terms no one published say when they were made after the rest.
    if kind == "Term":
        last["MetaData"] = doc["MetaData"]
    if kind in LISTED and "Active" not in doc:
        last["Active"] = True
    own = {k: v for k, v in doc.items() if k not in last}
    if secret := own.get("PrimaryTaxIdentifier"):
        own["PrimaryTaxIdentifier"] = masked(str(secret))
    return {**ordered(own), **last, "domain": "QBO", "sparse": False}


def masked(secret: str) -> str:
    """A tax number with all but its last four characters hidden.

    Args:
        secret (str): the number.
    """
    hidden = len(secret) - 4 if len(secret) > 4 else len(secret)
    return secret[hidden:].rjust(len(secret), "X")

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

import calendar
from collections import defaultdict
from collections.abc import Callable, Iterable, Iterator
from datetime import date, datetime, timedelta
from functools import cached_property
from typing import Any, NamedTuple

from mocks.errors import QuickBooksError
from mocks.quickbooks_books import (
    PARTY,
    SETTLES,
    Books,
    Leg,
    Row,
    Txn,
    cents,
    classed,
    detail,
    moment,
    named,
)
from mocks.quickbooks_query import day

ONE_DAY = timedelta(days=1)
MOST_PERIODS = 400
OWING_TYPES = ("Accounts Receivable", "Accounts Payable")
# What cash that pays nothing is reported as.
UNAPPLIED = {
    "Payment": "Unapplied Cash Payment Income",
    "BillPayment": "Unapplied Cash Bill Payment Expense",
}
LABELS = {"BillPayment": "Bill Payment"}
PAID_BY = {"Check": "Check", "CreditCard": "Credit Card Expense"}
LEDGER = {
    "Date": "Date",
    "Transaction Type": "String",
    "Num": "String",
    "Name": "String",
    "Memo/Description": "String",
    "Split": "String",
    "Amount": "Money",
    "Balance": "Money",
}


class Period(NamedTuple):
    """One column of a report."""

    title: str
    start: str
    end: str


def month_end(at: date) -> date:
    """The last day of a day's month.

    Args:
        at (date): the day.
    """
    return at.replace(day=calendar.monthrange(at.year, at.month)[1])


def week_end(at: date) -> date:
    """The Sunday of a day's week.

    Args:
        at (date): the day.
    """
    return at + timedelta(days=6 - at.weekday())


def same_day(at: date) -> date:
    """The day itself.

    Args:
        at (date): the day.
    """
    return at


# The last day of the column that starts on one, by what columns are for.
LAST_DAYS = {"Days": same_day, "Week": week_end, "Month": month_end}


def spanning(ends: Callable[[date], date], first: date, last: date) -> str:
    """The title of a column.

    Args:
        ends (Callable[[date], date]): what finds a column's last day.
        first (date): its first day.
        last (date): its last.
    """
    if ends is month_end:
        return f"{first:%b %Y}"
    until = ""
    if ends is week_end:
        away = first.month != last.month
        until = f" - {last:%b} {last.day}" if away else f"-{last.day}"
    return f"{first:%b} {first.day}{until}, {last.year}"


def money(amount: int, blank: bool = False) -> str:
    """An amount as a report writes it.

    Args:
        amount (int): the amount, in cents.
        blank (bool): whether nothing shows as no text.
    """
    return f"{amount / 100:.2f}" if amount or not blank else ""


def cells(
    name: str, amounts: Iterable[int], id_: str = "", blank: bool = False
) -> list[Row]:
    """A row's cells: a name, then amounts.

    Args:
        name (str): the name.
        amounts (Iterable[int]): the amounts, in cents.
        id_ (str): the id of what it names, or no text.
        blank (bool): whether nothing shows as no text.
    """
    named_ = {"value": name, "id": id_} if id_ else {"value": name}
    return [named_, *({"value": money(one, blank)} for one in amounts)]


def entry(
    name: str, amounts: Iterable[int], id_: str = "", blank: bool = False
) -> Row:
    """A row of a report's own; its arguments are those of ``cells``.

    Args:
        name (str): the name.
        amounts (Iterable[int]): the amounts, in cents.
        id_ (str): the id of what it names, or no text.
        blank (bool): whether nothing shows as no text.
    """
    return {"type": "Data", "ColData": cells(name, amounts, id_, blank)}


def block(
    group: str,
    total: str,
    amounts: list[int],
    title: str = "",
    rows: list[Row] | None = None,
) -> Row:
    """A part of a report that ends in totals.

    Args:
        group (str): the report's own word for it.
        total (str): what the totals are called.
        amounts (list[int]): the totals, in cents.
        title (str): what stands over its rows.
        rows (list[Row] | None): its rows, None for totals alone.
    """
    out: Row = {}
    if rows is not None:
        over = cells(title, [0 for _ in amounts], blank=True)
        out = {"Header": {"ColData": over}, "Rows": {"Row": rows}}
    ends = {"ColData": cells(total, amounts)}
    return {**out, "Summary": ends, "type": "Section", "group": group}


def column(title: str, type_: str = "Money") -> Row:
    """A column.

    Args:
        title (str): its title.
        type_ (str): what it holds.
    """
    return {"ColTitle": title, "ColType": type_}


def holds(rows: list[Row]) -> bool:
    """Whether a report has a row of its own, past its headings and totals.

    Args:
        rows (list[Row]): its rows.
    """
    waiting = [*rows]
    while waiting:
        one = waiting.pop()
        if one["type"] == "Data":
            return True
        waiting += one.get("Rows", {}).get("Row", [])
    return False


def matches(ref: Any, wanted: str | None) -> bool:
    """Whether a reference is to what a report is limited to, by id or name.

    Args:
        ref (Any): the reference.
        wanted (str | None): the id or the name, None for no limit.
    """
    if not wanted:
        return True
    return isinstance(ref, dict) and wanted in (named(ref), ref.get("name"))


def portion(leg: int, amount: int, total: int) -> float:
    """What an amount paid on a transaction pays of a part of it, in dollars:
    the benchmark's half cents fall as these round.

    Args:
        leg (int): the part, in cents.
        amount (int): what was paid.
        total (int): the transaction's total.
    """
    return leg / 100 * (amount / 100) / (total / 100)


def shares(legs: dict[str, int], amount: int, total: int) -> dict[str, int]:
    """Each account's part of an amount paid on a transaction. A cent too many
    or too few is put right where rounding was furthest off.

    Args:
        legs (dict[str, int]): what the transaction posts to each.
        amount (int): what was paid.
        total (int): the transaction's total.
    """
    owed = {id_: portion(leg, amount, total) for id_, leg in legs.items()}
    given = {id_: cents(round(one, 2)) for id_, one in owed.items()}
    over = sum(given.values()) - cents(round(sum(owed.values()), 2))
    cent = 1 if over > 0 else -1

    def off(id_: str) -> float:
        return (given[id_] / 100 - owed[id_]) * cent

    for _ in range(abs(over)):
        given[max(given, key=off)] -= cent
    return given


class Report:
    """One of QuickBooks' reports.

    Args:
        name (str): which.
        books (Books): the company's books.
        now (datetime): the company's time.
        params (Row): what the tool was asked.
    """

    def __init__(
        self, name: str, books: Books, now: datetime, params: Row
    ) -> None:
        self.name = name
        self.books = books
        # An option with nothing in it is no option.
        self.asked = {name: one for name, one in params.items() if one}
        self.stated = moment(now, books.zone)
        self.today = date.fromisoformat(self.stated[:10])
        self.cash = self.asked.get("accounting_method") == "Cash"
        self.start, self.end = self.window()

    def answer(self) -> Row:
        """The report as QuickBooks answers it."""
        parts: dict[str, Callable[[], tuple[list[Row], list[Row]]]] = {
            "AgedPayables": self.aged,
            "AgedReceivables": self.aged,
            "BalanceSheet": self.sheet,
            "CustomerBalance": self.balances,
            "GeneralLedger": self.ledger,
            "ProfitAndLoss": self.profit,
            "VendorBalance": self.balances,
            "VendorExpenses": self.spent,
        }
        columns, rows = parts[self.name]()
        header = {
            "Time": self.stated,
            "ReportName": self.name,
            "ReportBasis": self.asked.get("accounting_method", "Accrual"),
            "StartPeriod": str(self.start),
            "EndPeriod": str(self.end),
        }
        if by := self.asked.get("summarize_column_by"):
            header["SummarizeColumnsBy"] = by
        options = {"NoReportData": "false" if holds(rows) else "true"}
        if self.name.startswith("Aged"):
            aging = self.asked.get("aging_method")
            options = {
                "report_date": str(self.end),
                **({"aging_method": aging} if aging else {}),
                **options,
            }
        return {
            "Header": {
                **header,
                "Currency": "USD",
                "Option": [
                    {"Name": name, "Value": one}
                    for name, one in options.items()
                ],
            },
            "Columns": {"Column": columns},
            "Rows": {"Row": rows},
        }

    def dated(self, name: str) -> date | None:
        """A day the report was asked for, None for none.

        Args:
            name (str): the option.

        Raises:
            QuickBooksError: it names no day.
        """
        if name not in self.asked:
            return None
        if (said := day(self.asked[name])) is None:
            raise QuickBooksError
        return date.fromisoformat(said)

    def year(self, at: date) -> date:
        """The first day of the fiscal year a day is in.

        Args:
            at (date): the day.
        """
        [company] = self.books.of("CompanyInfo").values()
        first = company.get("FiscalYearStartMonth") or "January"
        month = list(calendar.month_name).index(first)
        return date(at.year - (at.month < month), month, 1)

    def window(self) -> tuple[date, date]:
        """The first and the last day of the report: from the start of the
        fiscal year to today unless it was asked for others."""
        start, end = self.dated("start_date"), self.dated("end_date")
        end = end or self.dated("report_date")
        if self.name == "BalanceSheet" and end:
            start = start or date(end.year, 1, 1)
        if start and end:
            if start > end:
                raise QuickBooksError
            return start, end
        if start:
            return start, max(start, self.today)
        year = self.year(self.today)
        if end:
            return (year if year <= end else self.year(end)), end
        return year, self.today

    def periods(self) -> list[Period]:
        """The report's columns before its total."""
        ends = LAST_DAYS.get(self.asked.get("summarize_column_by", ""))
        out, at = [], self.start
        while ends and at <= self.end:
            if len(out) == MOST_PERIODS:
                raise QuickBooksError
            last = min(ends(at), self.end)
            out.append(Period(spanning(ends, at, last), str(at), str(last)))
            at = last + ONE_DAY
        return out

    def columns(self, first: str, periods: list[Period]) -> list[Row]:
        """The columns of a report with one for each period.

        Args:
            first (str): what its rows name.
            periods (list[Period]): the periods.
        """
        between = [
            {
                **column(one.title),
                "MetaData": [
                    {"Name": "StartDate", "Value": one.start},
                    {"Name": "EndDate", "Value": one.end},
                ],
            }
            for one in periods
        ]
        return [column("", first), *between, column("Total")]

    def within(self, start: date, end: date) -> Iterator[Txn]:
        """The transactions of some days.

        Args:
            start (date): the first.
            end (date): the last.
        """
        first, last = str(start), str(end)
        return (one for one in self.books.txns if first <= one.day <= last)

    def posts(self, txn: Txn) -> list[Leg]:
        """What a transaction's lines post to income and expense, of those
        the report is limited to.

        Args:
            txn (Txn): the transaction.
        """
        item, class_ = self.asked.get("item"), self.asked.get("class")
        out = []
        for leg in txn.legs[1:]:
            said = detail(leg.line or {})
            of = said.get("ClassRef") or txn.doc.get("ClassRef")
            if item and named(said.get("ItemRef")) != item:
                continue
            if self.earns(leg.account) and matches(of, class_):
                out.append(leg)
        return out

    def class_of(self, account: str) -> str:
        """An account's classification.

        Args:
            account (str): its id.
        """
        doc = self.books.of("Account").get(account) or {}
        return doc.get("Classification") or classed(doc)

    def earns(self, account: str) -> bool:
        """Whether an account is one of income or expense.

        Args:
            account (str): its id.
        """
        return self.class_of(account) in ("Revenue", "Expense")

    def earned(
        self, start: date, end: date, cash: bool
    ) -> Iterator[tuple[str, str, int]]:
        """Each day's income and expense, by account.

        Args:
            start (date): the first day.
            end (date): the last day.
            cash (bool): whether it counts once paid.
        """
        customer, vendor = self.asked.get("customer"), self.asked.get("vendor")
        office = self.asked.get("department")
        named_ = {"Customer": customer, "Vendor": vendor}
        vendors = [
            one
            for id_, doc in self.books.of("Vendor").items()
            for one in (id_, doc.get("DisplayName"))
        ]
        for txn in self.within(start, end):
            kind, doc = txn.kind, txn.doc
            party = PARTY.get(kind, "Vendor")
            # A report limited to one side leaves the other out.
            if customer if party == "Vendor" else vendor:
                continue
            to = doc.get("EntityRef" if kind == "Purchase" else f"{party}Ref")
            if not matches(to, named_[party]):
                continue
            if kind == "Purchase" and vendor in vendors:
                if to.get("type") not in (None, "Vendor"):
                    continue
            if cash and kind in SETTLES:
                yield from self.settled(txn)
            elif kind == "Purchase" or cash == (kind in SETTLES):
                if matches(doc.get("DepartmentRef"), office):
                    for leg in self.posts(txn):
                        yield txn.day, leg.account, leg.amount

    def settled(self, txn: Txn) -> Iterator[tuple[str, str, int]]:
        """The income or expense a payment brings on the day it is made: of
        each transaction it pays, the part it pays.

        Args:
            txn (Txn): the payment.
        """
        office = self.asked.get("department")
        limited = self.asked.keys() & {"item", "class"}
        left = cents(txn.doc["TotalAmt"])
        for id_, amount in self.books.applied[txn.kind, txn.doc["Id"]]:
            paid = self.paid.get((SETTLES[txn.kind], id_))
            total = cents(paid.doc["TotalAmt"]) if paid else 0
            if paid is None or total <= 0:
                continue
            left -= amount
            if not matches(paid.doc.get("DepartmentRef"), office):
                continue
            whole: dict[str, int] = defaultdict(int)
            for leg in paid.legs[1:]:
                if self.earns(leg.account):
                    whole[leg.account] += leg.amount
            part = shares(whole, amount, total)
            kept: dict[str, int] = defaultdict(int)
            for leg in self.posts(paid):
                kept[leg.account] += leg.amount
            for account, leg_ in kept.items():
                same = leg_ == whole[account]
                own = cents(round(portion(leg_, amount, total), 2))
                share = part[account] if same else own
                yield txn.day, account, share
        if left > 0 and not limited:
            if matches(txn.doc.get("DepartmentRef"), office):
                yield txn.day, UNAPPLIED[txn.kind], left

    @cached_property
    def paid(self) -> dict[tuple[str, str], Txn]:
        """Every transaction a payment can pay, by kind and id."""
        return {
            (one.kind, one.doc["Id"]): one
            for one in self.books.txns
            if one.kind in SETTLES.values()
        }

    def income(self, start: date, end: date, cash: bool) -> int:
        """What the company made over some days.

        Args:
            start (date): the first.
            end (date): the last.
            cash (bool): whether it counts once paid.
        """
        total = 0
        for _, account, amount in self.earned(start, end, cash):
            total += -amount if self.costs(account) else amount
        return total

    def costs(self, account: str) -> bool:
        """Whether an account is one of expense.

        Args:
            account (str): its id, or what unapplied cash is reported as.
        """
        if account == UNAPPLIED["BillPayment"]:
            return True
        return self.class_of(account) == "Expense"

    def label(self, kind: str, id_: str) -> str:
        """What a report calls a record.

        Args:
            kind (str): its kind.
            id_ (str): its id.
        """
        doc = self.books.of(kind).get(id_) or {}
        return doc.get("DisplayName") or doc.get("Name") or id_

    def profit(self) -> tuple[list[Row], list[Row]]:
        """The profit and loss report's columns and rows."""
        periods = self.periods()
        width = len(periods) + 1
        rows: dict[str, list[int]] = defaultdict(lambda: [0] * width)
        for at, account, amount in self.earned(
            self.start, self.end, self.cash
        ):
            self.tally(rows[account], periods, at, amount)
        parts, totals = [], []
        for name, costs in (("Income", False), ("Expenses", True)):
            own = sorted(
                (self.label("Account", id_).lower(), id_, each)
                for id_, each in rows.items()
                if any(each) and self.costs(id_) == costs
            )
            sums = [sum(one[2][at] for one in own) for at in range(width)]
            totals.append(sums)
            lines = [
                entry(
                    self.label("Account", id_),
                    each,
                    "" if id_ in UNAPPLIED.values() else id_,
                    width > 1,
                )
                for _, id_, each in own
            ]
            parts.append(block(name, f"Total {name}", sums, name, lines))
        net = [made - spent for made, spent in zip(*totals, strict=True)]
        parts.append(block("NetIncome", "Net Income", net))
        return self.columns("Account", periods), parts

    @staticmethod
    def tally(
        cells: list[int], periods: list[Period], at: str, amount: int
    ) -> None:
        """Count an amount in its period's column and in the total.

        Args:
            cells (list[int]): the row's columns.
            periods (list[Period]): the periods.
            at (str): the amount's day.
            amount (int): the amount, in cents.
        """
        for place, one in enumerate(periods):
            if one.start <= at <= one.end:
                cells[place] += amount
        cells[-1] += amount

    def sheet(self) -> tuple[list[Row], list[Row]]:
        """The balance sheet's columns and rows: each account at the end of
        the last day, which is its balance less what was posted since."""
        year, now = self.year(self.end), self.year(self.today)
        after: dict[str, int] = defaultdict(int)
        during: dict[str, int] = defaultdict(int)
        for txn in self.books.txns:
            for leg in txn.legs:
                if txn.day > str(self.end):
                    after[leg.account] += leg.amount
                if txn.day >= str(year):
                    during[leg.account] += leg.amount
        held: dict[str, dict[str, int]] = {
            "Asset": {},
            "Liability": {},
            "Equity": {},
        }
        # Retained earnings hold the years closed by today, not by that day.
        if year < now:
            kept = -self.income(year, now - ONE_DAY, False)
        else:
            kept = self.income(now, year - ONE_DAY, False)
        accounts = self.books.of("Account")
        for id_, doc in accounts.items():
            group = self.class_of(id_)
            balance = cents(doc["CurrentBalance"])
            if group not in held:
                continue
            if self.cash and doc["AccountType"] in OWING_TYPES:
                # What was owed as the year began is not in cash earnings.
                owed = balance - during[id_]
                kept += -owed if group == "Asset" else owed
            elif balance := balance - after[id_]:
                held[group][id_] = balance
        retained = sorted(
            id_
            for id_, doc in accounts.items()
            if doc.get("AccountSubType") == "RetainedEarnings"
        )
        if kept and retained:
            equity = held["Equity"]
            equity[retained[0]] = equity.get(retained[0], 0) + kept
            if not equity[retained[0]]:
                del equity[retained[0]]
        net = self.income(year, self.end, self.cash)
        rows = {
            group: [
                entry(self.label("Account", id_), [one], id_)
                for id_, one in own.items()
            ]
            for group, own in held.items()
        }
        rows["Equity"].append(
            {**entry("Net Income", [net]), "group": "NetIncome"}
        )
        assets, debts, equity_ = (sum(own.values()) for own in held.values())
        equity_ += net
        return [column("", "Account"), column("Total")], [
            block(
                "TotalAssets",
                "TOTAL ASSETS",
                [assets],
                "ASSETS",
                rows["Asset"],
            ),
            block(
                "TotalLiabilities",
                "TOTAL LIABILITIES",
                [debts],
                "LIABILITIES",
                rows["Liability"],
            ),
            block(
                "TotalEquity",
                "TOTAL EQUITY",
                [equity_],
                "EQUITY",
                rows["Equity"],
            ),
            block(
                "TotalLiabilitiesAndEquity",
                "TOTAL LIABILITIES AND EQUITY",
                [debts + equity_],
            ),
        ]

    @property
    def party(self) -> str:
        """Whose balances a report is of."""
        sold = self.name in ("AgedReceivables", "CustomerBalance")
        return "Customer" if sold else "Vendor"

    def openings(self) -> Iterator[Row]:
        """What each customer owed when they were added, as the invoice
        QuickBooks makes of it."""
        for id_, doc in self.books.of("Customer").items():
            owed = self.books.owed.get(("Customer", id_), 0)
            opened = (
                doc.get("OpenBalanceDate") or doc["MetaData"]["CreateTime"]
            )
            if left := cents(doc["Balance"]) - owed:
                yield {
                    "Id": ("Customer", id_),
                    "CustomerRef": {"value": id_, "name": doc["DisplayName"]},
                    "TxnDate": opened[:10],
                    "Balance": left / 100,
                }

    def open(self) -> tuple[list[Row], dict[Any, int], dict[str, int]]:
        """What is owed on the last day: the transactions that make it, what
        is open of each, and what each customer or vendor paid that went to
        none."""
        party, last = self.party, str(self.end)
        payment = "Payment" if party == "Customer" else "BillPayment"
        pays = self.books.of(payment)
        owed = list(self.books.of(SETTLES[payment]).values())
        if party == "Customer":
            owed += self.openings()
        owed = [doc for doc in owed if doc["TxnDate"][:10] <= last]
        left = {doc["Id"]: cents(doc["Balance"]) for doc in owed}
        credit: dict[str, int] = defaultdict(int)
        for id_, doc in pays.items():
            links = [
                one
                for one in self.books.applied[payment, id_]
                if one[0] in left
            ]
            if doc["TxnDate"][:10] > last:
                for txn, amount in links:
                    left[txn] += amount
            else:
                applied = sum(amount for _, amount in links)
                to = named(doc[f"{party}Ref"])
                credit[to] += cents(doc["TotalAmt"]) - applied
        return owed, left, credit

    def balances(self) -> tuple[list[Row], list[Row]]:
        """The columns and rows of what each customer or vendor owes or is
        owed."""
        party = self.party
        wanted = self.asked.get(party.lower())
        owed, left, credit = self.open()
        sums: dict[str, int] = defaultdict(int)
        for doc in owed:
            sums[named(doc[f"{party}Ref"])] += left[doc["Id"]]
        for id_, amount in credit.items():
            sums[id_] -= amount
        rows = [
            (self.label(party, id_), id_, sums[id_])
            for id_ in self.books.of(party)
            if sums[id_]
            and (not wanted or wanted in (id_, self.label(party, id_)))
        ]
        rows.sort(key=lambda one: one[0].lower())
        out = [entry(name, [one], id_) for name, id_, one in rows]
        if out:
            total = sum(one for *_, one in rows)
            out.append(block("GrandTotal", "TOTAL", [total]))
        return [column("", party), column("Total")], out

    def aged(self) -> tuple[list[Row], list[Row]]:
        """The columns and rows of what is owed by how late it is."""
        party = self.party
        wanted = self.asked.get(party.lower())
        span = max(1, int(self.asked.get("days_per_aging_period", 30)))
        count = max(1, int(self.asked.get("num_periods", 4)))
        if count > MOST_PERIODS:
            raise QuickBooksError
        now = self.asked.get("aging_method") == "Current"
        to = self.today if now else self.end
        owed, left, credit = self.open()
        rows: dict[str, list[int]] = defaultdict(lambda: [0] * (count + 2))
        for doc in owed:
            ref, amount = doc[f"{party}Ref"], left[doc["Id"]]
            if isinstance(doc["Id"], tuple):
                # A payment on what a customer owed at first links to nothing.
                amount -= min(max(amount, 0), max(credit[ref["value"]], 0))
            if amount <= 0 or not matches(ref, wanted):
                continue
            due = day(doc.get("DueDate") or doc["TxnDate"])
            late = (to - date.fromisoformat(due)).days if due else 0
            at = min((late - 1) // span + 1, count) if late > 0 else 0
            rows[ref["value"]][at] += amount
            rows[ref["value"]][-1] += amount
        out = [
            entry(self.label(party, id_), rows[id_], id_, True)
            for id_ in sorted(rows)
        ]
        if out:
            totals = [sum(ones) for ones in zip(*rows.values(), strict=True)]
            out.append(block("GrandTotal", "TOTAL", totals))
        titles = [
            "Current",
            *(
                f"{at * span + 1} - {(at + 1) * span}"
                for at in range(count - 1)
            ),
            f"{(count - 1) * span + 1} and over",
            "Total",
        ]
        return [column("", party), *(column(one) for one in titles)], out

    def spent(self) -> tuple[list[Row], list[Row]]:
        """The columns and rows of what the company spent with each vendor."""
        periods, vendor = self.periods(), self.asked.get("vendor")
        width = len(periods) + 1
        rows: dict[str, list[int]] = defaultdict(lambda: [0] * width)
        for txn in self.within(self.start, self.end):
            if txn.kind == "Purchase":
                ref = txn.doc.get("EntityRef") or {}
                # Only what went to a vendor counts.
                if ref.get("type") not in (None, "Vendor"):
                    continue
                if named(ref) not in self.books.of("Vendor"):
                    continue
            elif txn.kind == ("BillPayment" if self.cash else "Bill"):
                ref = txn.doc["VendorRef"]
            else:
                continue
            if matches(ref, vendor):
                amount = cents(txn.doc["TotalAmt"])
                self.tally(rows[named(ref)], periods, txn.day, amount)
        out = [
            entry(self.label("Vendor", id_), rows[id_], id_, width > 1)
            for id_ in sorted(
                rows, key=lambda id_: self.label("Vendor", id_).lower()
            )
        ]
        if out:
            totals = [sum(ones) for ones in zip(*rows.values(), strict=True)]
            out.append(block("GrandTotal", "TOTAL", totals))
        return self.columns("Vendor", periods), out

    def ledger(self) -> tuple[list[Row], list[Row]]:
        """The general ledger's columns and rows: each account's postings,
        with its balance after each. The benchmark's are the same on either
        basis."""
        wanted = self.asked.get("account") or self.asked.get("source_account")
        accounts = self.books.of("Account")
        year, start = str(self.year(self.start)), str(self.start)
        since: dict[str, int] = defaultdict(int)
        before: dict[str, int] = defaultdict(int)
        shown = [
            id_
            for id_ in accounts
            if not wanted or wanted in (id_, self.label("Account", id_))
        ]
        # An account asked for has its part even with nothing posted to it.
        rows: dict[str, list[tuple]] = {
            id_: [] for id_ in (shown[:1] if wanted else [])
        }
        for txn in self.books.txns:
            to = since if txn.day >= start else before
            for leg in txn.legs if txn.day >= year else ():
                to[leg.account] += leg.amount
            posts = {leg.account for leg in txn.legs}.intersection(shown)
            if posts and start <= txn.day <= str(self.end):
                for at, (leg, said) in enumerate(self.posting(txn)):
                    if leg.account in posts:
                        place = txn.day, txn.doc["Id"], at
                        rows.setdefault(leg.account, []).append(
                            (place, said, leg.amount)
                        )
        out = []
        for id_ in sorted(
            rows, key=lambda id_: self.label("Account", id_).lower()
        ):
            name = self.label("Account", id_)
            balance = before[id_]
            if not self.earns(id_):
                held = (accounts.get(id_) or {}).get("CurrentBalance")
                balance = cents(held) - since[id_]
            first = ["", "Beginning Balance", "", "", "", "", ""]
            first.append(money(balance))
            opening = [{"value": one} for one in first]
            lines, total = [{"type": "Data", "ColData": opening}], 0
            for _, said, amount in sorted(rows[id_], key=lambda one: one[0]):
                balance += amount
                total += amount
                sums = cells("", [amount, balance])[1:]
                lines.append({"type": "Data", "ColData": [*said, *sums]})
            if self.asked.get("sort_by", "").lower().endswith("desc"):
                lines[1:] = reversed(lines[1:])
            blanks = [{"value": ""} for _ in range(7)]
            ends = [{"value": f"Total for {name}"}, *blanks[:5]]
            out.append(
                {
                    "Header": {
                        "ColData": [{"value": name, "id": id_}, *blanks]
                    },
                    "Rows": {"Row": lines},
                    "Summary": {
                        "ColData": [*ends, *cells("", [total, balance])[1:]]
                    },
                    "type": "Section",
                }
            )
        return [column(name, type_) for name, type_ in LEDGER.items()], out

    def posting(self, txn: Txn) -> Iterator[tuple[Leg, list[Row]]]:
        """What the general ledger says of each of a transaction's postings,
        before its amount.

        Args:
            txn (Txn): the transaction.
        """
        doc, own = txn.doc, txn.legs[0].account
        party = f"{PARTY[txn.kind]}Ref" if txn.kind in PARTY else "EntityRef"
        ref = doc.get(party) or {}
        said = LABELS.get(txn.kind, txn.kind)
        if txn.kind == "Purchase":
            said = PAID_BY.get(doc.get("PaymentType", ""), "Expense")
        others = {leg.account for leg in txn.legs[1:]} - {"", own}
        against = "-Split-" if others else ""
        if len(others) == 1:
            against = self.label("Account", *others)
        for at, leg in enumerate(txn.legs):
            split = self.label("Account", own) if at else against
            yield (
                leg,
                [
                    {"value": txn.day},
                    {"value": said, "id": doc["Id"]},
                    {
                        "value": doc.get("DocNumber")
                        or doc.get("PaymentRefNum")
                        or ""
                    },
                    {"value": ref.get("name") or ref.get("value") or ""},
                    {"value": leg.said},
                    {"value": split},
                ],
            )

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
import json
from datetime import datetime
from typing import Any

import httpx
import pytest
from mcp.types import CallToolResult
from mocks import quickbooks_wire as wire
from mocks.errors import Refused
from mocks.mock import Mock
from mocks.quickbooks import QuickBooks
from mocks.quickbooks_books import cents, fixture
from mocks.quickbooks_query import pattern
from mocks.quickbooks_reports import shares
from mocks.quickbooks_tools import TOOLS

REFUSED = "Error: Request failed with status code 400"
NOW = "2026-07-01T17:00:00-05:00"
WROTE = "2026-07-01T23:00:00.000Z"
MADE = {
    "CreateTime": "2026-05-01T08:00:00-05:00",
    "LastUpdatedTime": "2026-05-01T08:00:00-05:00",
}
RENT = {
    "Id": "1",
    "Amount": 900.0,
    "DetailType": "SalesItemLineDetail",
    "SalesItemLineDetail": {
        "ItemRef": {"value": "28", "name": "Rent"},
        "Qty": 1,
        "UnitPrice": 900.0,
    },
}
FIX = {
    "Id": "1",
    "Amount": 250.0,
    "DetailType": "AccountBasedExpenseLineDetail",
    "AccountBasedExpenseLineDetail": {
        "AccountRef": {"value": "61", "name": "Repairs"}
    },
}
NINE = [{"TxnId": "9", "TxnType": "Bill"}]
# The numbers the mock gives new records: one count for each of these.
TRANSACTIONS = ("Invoice", "Payment", "Bill", "BillPayment")
PEOPLE = ("Customer", "Vendor")
LISTS = ("Account", "Item")
# Whose a change has to say it is: of a bill any, of the others one of lines.
WHOSE = {
    "Bill": "VendorRef",
    "Payment": "CustomerRef",
    "BillPayment": "VendorRef",
}


def account(id_: str, name: str, kind: str, balance: float) -> dict:
    """An account.

    Args:
        id_ (str): its id.
        name (str): its name.
        kind (str): its type.
        balance (float): what it holds.
    """
    return {
        "Id": id_,
        "Name": name,
        "AccountType": kind,
        "CurrentBalance": balance,
        "MetaData": MADE,
    }


def published() -> dict:
    """A company as the benchmark publishes one."""
    return {
        "current_date": NOW,
        "current_realm_id": "77",
        "company_info": {
            "Id": "1",
            "CompanyName": "Star",
            "DefaultTimeZone": "America/Chicago",
            "MetaData": MADE,
        },
        "accounts": [
            account("1000", "Checking", "Bank", 5000.0),
            account("1100", "Receivable", "Accounts Receivable", 500.0),
            account("1200", "Undeposited Funds", "Other Current Asset", 0),
            account("2000", "Payable", "Accounts Payable", 250.0),
            account("4000", "Rental Income", "Income", 900.0),
            account("4100", "Late Fees", "Income", 0),
            account("61", "Repairs", "Expense", 250.0),
        ],
        "customers": [
            {"Id": "C1", "DisplayName": "Ana Ruiz", "Balance": 500.0},
            {"Id": "C2", "DisplayName": "Ben Ortiz", "Balance": 0},
        ],
        "vendors": [
            {"Id": "V1", "DisplayName": "Pool Co", "Balance": 250.0},
        ],
        "items": [
            {
                "Id": "28",
                "Name": "Rent",
                "Type": "Service",
                "IncomeAccountRef": {
                    "value": "4000",
                    "name": "Rental Income",
                },
            }
        ],
        "invoices": [
            {
                "Id": "INV-1",
                "DocNumber": "1041",
                "TxnDate": "2026-05-01",
                "DueDate": "2026-05-31",
                "CustomerRef": {"value": "C1", "name": "Ana Ruiz"},
                "Line": [RENT],
                "TotalAmt": 900.0,
                "Balance": 500.0,
                "MetaData": MADE,
            }
        ],
        "payments": [
            {
                "Id": "PMT-1",
                "TxnDate": "2026-05-04",
                "CustomerRef": {"value": "C1", "name": "Ana Ruiz"},
                "DepositToAccountRef": {"value": "1000"},
                "TotalAmt": 400.0,
                "Line": [
                    {
                        "Amount": 400.0,
                        "LinkedTxn": [
                            {"TxnId": "INV-1", "TxnType": "Invoice"}
                        ],
                    }
                ],
                "MetaData": MADE,
            }
        ],
        "bills": [
            {
                "Id": "9",
                "TxnDate": "2026-05-02",
                "DueDate": "2026-05-12",
                "VendorRef": {"value": "V1", "name": "Pool Co"},
                "Line": [FIX],
                "TotalAmt": 250.0,
                "Balance": 250.0,
                "MetaData": MADE,
            }
        ],
    }


class Books:
    """The mock: it keeps rows, and writes one as QuickBooks would, with
    its own id and fields of its own. It keeps the changes it was sent."""

    def __init__(self) -> None:
        self.rows: list[dict] = []
        self.sent: list[tuple[str, dict]] = []
        self.down = False

    async def __call__(self, request: httpx.Request) -> httpx.Response:
        await asyncio.sleep(0)
        path = request.url.path
        body = json.loads(request.content) if request.content else {}
        if path == "/reset":
            self.rows = body["world"]["tables"]["records"]
            return httpx.Response(200, json={})
        if path == "/_world/rows/records":
            rows = [{**r, "data": json.dumps(r["data"])} for r in self.rows]
            return httpx.Response(200, json={"rows": rows})
        if self.down:
            return httpx.Response(503, text="down")
        assert request.headers["authorization"] == "Bearer simworld-default"
        assert path.startswith("/v3/company/77/")
        named = path.rpartition("/")[2]
        kind = {k.lower(): k for k in (*TRANSACTIONS, *PEOPLE, *LISTS)}[named]
        self.sent.append((kind, body))
        if "Id" not in body:
            return self.answer(self.made(kind, body))
        [row] = [
            r for r in self.rows if (r["kind"], r["id"]) == (kind, body["Id"])
        ]
        if body["SyncToken"] != str(row["syncToken"]):
            return httpx.Response(400, json={"Fault": {}})
        gone = request.url.params.get("operation") == "delete"
        lined = kind == "Bill" or "Line" in body
        if not gone and lined and WHOSE.get(kind, "Id") not in body:
            return httpx.Response(400, json={"Fault": {}})
        if gone:
            self.rows.remove(row)
            self.mark(row, WROTE)
            return self.answer(row)
        given = {
            k: v
            for k, v in body.items()
            if k not in ("Id", "SyncToken", "sparse")
        }
        for line in given.get("Line", ()) if kind == "Invoice" else ():
            detail = line.get("SalesItemLineDetail", {})
            detail["ItemAccountRef"] = {"value": "4100"}
        if any(row["data"].get(k) != v for k, v in given.items()):
            row["data"] |= given
            row["syncToken"] += 1
            row["updatedAt"] = WROTE
            self.mark(row, WROTE)
        return self.answer(row)

    def mark(self, row: dict, now: str) -> None:
        """Mark the customer or vendor of a transaction changed, as the mock
        does for any change under one's name.

        Args:
            row (dict): the transaction.
            now (str): when it changed.
        """
        for kind in PEOPLE:
            named = row["data"].get(f"{kind}Ref", {}).get("value")
            for one in self.rows:
                if (one["kind"], one["id"]) == (kind, named):
                    one["updatedAt"] = now

    def made(self, kind: str, body: dict) -> dict:
        """A new record.

        Args:
            kind (str): its kind.
            body (dict): what it says.
        """
        alike = TRANSACTIONS if kind in TRANSACTIONS else (kind,)
        used = [
            int(r["id"])
            for r in self.rows
            if r["kind"] in alike and r["id"].isdigit()
        ]
        data = {"TxnDate": NOW[:10], "Extra": True, **body}
        for line in data.get("Line", ()):
            detail = line.get(line.get("DetailType", ""), {})
            detail.setdefault("TaxCodeRef", {"value": "NON"})
        row = {
            "kind": kind,
            "id": str(max(used, default=0) + 1),
            "syncToken": 0,
            "createdAt": WROTE,
            "updatedAt": WROTE,
            "data": data,
        }
        self.rows.append(row)
        self.mark(row, WROTE)
        return row

    @staticmethod
    def answer(row: dict) -> httpx.Response:
        """A record as QuickBooks answers it.

        Args:
            row (dict): its row.
        """
        kept = {"Id": row["id"], "SyncToken": str(row["syncToken"])}
        return httpx.Response(200, json={row["kind"]: {**row["data"], **kept}})


async def company(data: dict | None = None) -> tuple[QuickBooks, Books]:
    """The env with a company loaded, and the mock it is on.

    Args:
        data (dict | None): the company, None for ``published``'s.
    """
    api = Books()
    mock = Mock("http://books", spawned=True)
    mock.http = httpx.AsyncClient(
        base_url="http://books", transport=httpx.MockTransport(api)
    )

    async def now() -> datetime:
        return datetime.fromisoformat(NOW)

    env = QuickBooks(mock)
    env.user = lambda: "pat@x.com"
    env.now = now
    await env.load(published() if data is None else data)
    return env, api


async def called(
    env: QuickBooks, tool: str, /, **params: Any
) -> CallToolResult:
    """What a tool answers a caller.

    Args:
        env (QuickBooks): the env.
        tool (str): the tool.
        **params (Any): its arguments.
    """
    [served] = [t for t in env.forwarded_tools() if t.tool.name == tool]
    return await served.call(params=params)


async def texts(env: QuickBooks, tool: str, /, **params: Any) -> list[str]:
    """The texts a tool answers.

    Args:
        env (QuickBooks): the env.
        tool (str): the tool.
        **params (Any): its arguments.
    """
    answer = await called(env, tool, **params)
    assert not answer.isError
    return [part.text for part in answer.content]


async def record(env: QuickBooks, tool: str, /, **params: Any) -> dict:
    """The one record a tool answers after its first words.

    Args:
        env (QuickBooks): the env.
        tool (str): the tool.
        **params (Any): its arguments.
    """
    _, text = await texts(env, tool, **params)
    return json.loads(text)


def sale(amount: float, customer: str = "C1", **more: Any) -> dict:
    """``create_invoice``'s arguments for one item.

    Args:
        amount (float): its price.
        customer (str): who buys it.
        **more (Any): the other arguments.
    """
    line = {"item_ref": "28", "qty": 1, "unit_price": amount}
    return {"customer_ref": customer, "line_items": [line], **more}


def paying(amount: float, *settles: tuple[str, float], **more: Any) -> dict:
    """``create_payment``'s arguments.

    Args:
        amount (float): the payment's.
        *settles (tuple[str, float]): the invoices it pays, and how much.
        **more (Any): the other arguments.
    """
    line = [
        {
            "amount": part,
            "linked_txn": [{"txn_id": id_, "txn_type": "Invoice"}],
        }
        for id_, part in settles
    ]
    return {"customer_ref": "C1", "total_amt": amount, "line": line, **more}


async def test_the_app_lists_each_tool_with_its_own_arguments():
    env, _ = await company()
    app = env.create_app()

    listed = {tool.name: tool for tool in await app.list_tools()}

    assert len(TOOLS) == 51
    assert {tool.name for tool in TOOLS} <= set(listed)
    asked = listed["create_payment"].inputSchema
    assert asked["required"] == ["params"]
    assert "customer_ref" in json.dumps(asked)
    answer = await app.call_tool("get_customer", {"params": {"id": "C2"}})
    assert "Ben Ortiz" in str(answer)


async def test_a_record_reads_as_the_benchmark_stores_it():
    env, _ = await company()

    paid = await record(env, "get_payment", id="PMT-1")
    assert list(paid.items()) == [
        ("Line", published()["payments"][0]["Line"]),
        ("TxnDate", "2026-05-04"),
        ("MetaData", MADE),
        ("TotalAmt", 400),
        ("CustomerRef", {"name": "Ana Ruiz", "value": "C1"}),
        ("UnappliedAmt", 0),
        ("DepositToAccountRef", {"value": "1000"}),
        ("Id", "PMT-1"),
        ("SyncToken", "0"),
        ("domain", "QBO"),
        ("sparse", False),
    ]
    invoice = await record(env, "read_invoice", invoice_id="INV-1")
    assert invoice["Balance"] == 500
    assert invoice["LinkedTxn"] == [{"TxnId": "PMT-1", "TxnType": "Payment"}]
    assert invoice["Line"] == [RENT]


async def test_a_balance_is_kept_less_what_its_transactions_come_to():
    rows = fixture(published())["records"]
    held = {(r["kind"], r["id"]): r["data"] for r in rows}

    assert held["Account", "1000"]["CurrentBalance"] == 4600
    assert held["Account", "1100"]["CurrentBalance"] == 0
    assert held["Account", "4000"]["CurrentBalance"] == 0
    assert held["Customer", "C1"]["Balance"] == 0
    assert held["Vendor", "V1"]["Balance"] == 0
    env, _ = await company()
    account = await record(env, "get_account", id="1000")
    assert account["CurrentBalance"] == 5000


async def test_a_company_with_records_the_mock_does_not_take_is_refused():
    with pytest.raises(ValueError, match="takes no credit_memos"):
        fixture(published() | {"credit_memos": [{"Id": "1"}]})
    assert fixture(published() | {"credit_memos": []})["records"]


async def test_a_company_that_repeats_an_id_is_refused():
    twice = published()
    twice["vendors"] *= 2
    with pytest.raises(ValueError, match="vendors repeats an Id"):
        fixture(twice)


async def test_a_mock_that_fails_is_not_taken_for_a_refusal():
    env, api = await company()
    api.down = True

    with pytest.raises(Refused):
        await called(env, "create_invoice", **sale(5))


async def test_a_miss_is_an_answer_and_not_an_error():
    env, _ = await company()

    assert await texts(env, "get_customer", id="C9") == [
        f"Error getting customer: {REFUSED}"
    ]
    assert await texts(env, "delete_customer", idOrEntity="C9") == [
        "Error deleting customer: Error: Unable to retrieve customer for "
        "inactive update"
    ]
    assert await texts(env, "get_company_info", company_id="78") == [
        f"Error: {REFUSED}"
    ]


async def test_arguments_of_the_wrong_type_are_refused():
    env, api = await company()

    answer = await called(env, "create_invoice", customer_ref="C1")
    assert answer.isError and "line_items" in answer.content[0].text
    assert (await called(env, "search_payments", limit="many")).isError
    assert api.sent == []


async def test_an_argument_no_tool_has_is_ignored_and_named():
    env, _ = await company()

    first, second, *_ = await texts(
        env, "search_payments", customer_ref="C1", page=2, sort="x"
    )

    assert first == (
        "WARNING: search_payments does not support these parameters: page, "
        "sort. They were IGNORED - the value did not reach QuickBooks. "
        "Supported parameters: customer_ref, limit, txn_date_from, "
        "txn_date_to."
    )
    assert second == "Found 1 payment(s):"


async def test_each_search_answers_in_its_own_shape():
    env, _ = await company()

    said, *customers = await texts(env, "search_customers")
    assert said == "Found 2 customers:"
    assert [json.loads(one)["Id"] for one in customers] == ["C1", "C2"]
    assert await texts(env, "search_customers", count=True) == ["Count: 2"]
    said, payments = await texts(env, "search_payments")
    assert [one["Id"] for one in json.loads(payments)] == ["PMT-1"]
    said, *accounts = await texts(
        env,
        "search_accounts",
        criteria=[
            {"field": "AccountType", "value": "Income"},
            {"field": "Name", "value": "Late%", "operator": "LIKE"},
        ],
    )
    assert said == "Found 1 accounts:"
    assert "4100" in accounts[0]


@pytest.mark.parametrize(
    "asked,found",
    [
        ({"field": "Balance", "value": 0, "operator": ">"}, ["INV-1"]),
        ({"field": "Balance", "value": 500, "operator": ">"}, []),
        ({"field": "CustomerRef", "value": "C1"}, ["INV-1"]),
        ({"field": "CustomerRef", "value": "C2"}, []),
        (
            {"field": "TxnDate", "value": "2026-05-01", "operator": "<="},
            ["INV-1"],
        ),
        ({"field": "TxnDate", "value": "2026-05-01", "operator": "<"}, []),
    ],
)
async def test_a_search_compares_a_field_as_its_type(asked, found):
    env, _ = await company()

    _, *docs = await texts(env, "search_invoices", criteria=[asked])

    assert [json.loads(doc)["Id"] for doc in docs] == found


async def test_a_search_by_a_field_quickbooks_has_not_is_refused():
    env, _ = await company()

    [said] = await texts(
        env, "search_payments", customer_ref="C1", txn_date_from="soon"
    )
    assert said == f"Error searching payments: {REFUSED}"
    [said] = await texts(
        env, "search_invoices", criteria=[{"field": "Colour", "value": "x"}]
    )
    assert said.startswith("Error searching invoices:")


def cells(row: dict) -> list[str]:
    """What a report's row says.

    Args:
        row (dict): the row.
    """
    return [cell["value"] for cell in row["ColData"]]


async def test_the_reports_come_from_the_transactions():
    env, _ = await company()

    aged = await record(env, "get_aged_receivables")
    late = ["Ana Ruiz", "", "", "500.00", "", "", "500.00"]
    assert cells(aged["Rows"]["Row"][0]) == late
    owed = await record(env, "get_vendor_balance")
    assert cells(owed["Rows"]["Row"][0]) == ["Pool Co", "250.00"]
    profit = await record(env, "get_profit_and_loss", start_date="2026-05-01")
    income, spent, net = profit["Rows"]["Row"]
    assert cells(income["Rows"]["Row"][0]) == ["Rental Income", "900.00"]
    assert cells(spent["Rows"]["Row"][0]) == ["Repairs", "250.00"]
    assert cells(net["Summary"])[-1] == "650.00"
    ledger = await record(env, "get_general_ledger", account="1000")
    assert "4600.00" in json.dumps(ledger) and "5000.00" in json.dumps(ledger)
    [said] = await texts(env, "get_balance_sheet", end_date="soon")
    assert said.endswith(REFUSED)


async def test_each_kind_of_record_made_is_numbered_on_its_own():
    env, api = await company()

    first = await record(env, "create_invoice", **sale(100))
    paid = await record(env, "create_payment", **paying(60, ("1", 60)))
    second = await record(env, "create_invoice", **sale(30))

    assert [first["Id"], paid["Id"], second["Id"]] == ["1", "1", "2"]
    assert [first["DocNumber"], second["DocNumber"]] == ["1042", "1043"]
    # The mock numbered the invoice 10, after the bill, and so names it.
    kind, body = api.sent[1]
    assert body["Line"][0]["LinkedTxn"] == [
        {"TxnId": "10", "TxnType": "Invoice"}
    ]
    settled = await record(env, "read_invoice", invoice_id="1")
    assert settled["Balance"] == 40
    assert settled["LinkedTxn"] == [{"TxnId": "1", "TxnType": "Payment"}]
    customer = await record(env, "get_customer", id="C1")
    assert customer["Balance"] == customer["BalanceWithJobs"] == 570
    assert customer["MetaData"]["LastUpdatedTime"] == (
        "2026-07-01T18:00:00.000-05:00"
    )
    assert "BalanceWithJobs" not in await record(env, "get_customer", id="C2")


async def test_an_invoice_made_shows_what_the_benchmark_states_of_one():
    env, _ = await company()

    made = await record(
        env,
        "create_invoice",
        **sale(100, customer_memo="July", txn_date="2026-06-30"),
    )

    assert "Extra" not in made
    assert made["CustomerMemo"] == {"value": "July"}
    assert made["CustomerRef"] == {"value": "C1", "name": "Ana Ruiz"}
    assert made["ARAccountRef"] == {"value": "1100", "name": "Receivable"}
    assert made["TotalAmt"] == made["Balance"] == 100
    assert made["Line"] == [
        {
            "Id": "1",
            "LineNum": 1,
            "Amount": 100,
            "DetailType": "SalesItemLineDetail",
            "SalesItemLineDetail": {
                "ItemRef": {"value": "28", "name": "Rent"},
                "Qty": 1,
                "UnitPrice": 100,
            },
        },
        {
            "Amount": 100,
            "DetailType": "SubTotalLineDetail",
            "SubTotalLineDetail": {},
        },
    ]


@pytest.mark.parametrize(
    "tool,params",
    [
        ("create_invoice", sale(5, doc_number="1041")),
        ("create_invoice", sale(5, "C9")),
        ("create_invoice", sale(5, txn_date="2026-13-01")),
        (
            "create_invoice",
            sale(5, linked_txn=[{"txn_id": "1", "txn_type": "Estimate"}]),
        ),
        ("create_payment", paying(600, ("INV-1", 600))),
        ("create_payment", paying(10, ("INV-1", 20))),
        ("create_payment", paying(10, ("INV-9", 10))),
        ("create_customer", {"customer": {"DisplayName": "pool co"}}),
        (
            "create_customer",
            {"customer": {"DisplayName": "New", "Balance": 5}},
        ),
        ("create_customer", {"customer": "Ana"}),
        (
            "create_item",
            {"name": "X", "type": "Service", "income_account_ref": "1000"},
        ),
        ("update_invoice", {"invoice_id": "INV-1", "patch": {"SyncToken": 4}}),
        (
            "update_invoice",
            {
                "invoice_id": "INV-1",
                "patch": {"CustomerRef": {"value": "C2"}},
            },
        ),
        (
            "update_invoice",
            {
                "invoice_id": "INV-1",
                "patch": {"Line": [{**RENT, "Amount": 300.0}]},
            },
        ),
        (
            "update_payment",
            {"id": "PMT-1", "sync_token": "0", "total_amt": 50},
        ),
        (
            "create_bill_payment",
            {
                "billPayment": {
                    "VendorRef": {"value": "V1"},
                    "TotalAmt": 50,
                    "PayType": "Check",
                    "CheckPayment": {"BankAccountRef": {"value": "1000"}},
                    "Line": [
                        {
                            "Amount": 40,
                            "LinkedTxn": [{"TxnId": "9", "TxnType": "Bill"}],
                        }
                    ],
                }
            },
        ),
    ],
)
async def test_what_the_benchmark_refuses_never_reaches_the_mock(tool, params):
    env, api = await company()

    [said] = await texts(env, tool, **params)

    assert said.startswith("Error") and said.endswith(REFUSED)
    assert api.sent == []


async def test_an_invoice_paid_on_two_lines_is_paid_once_for_both():
    env, api = await company()

    await record(
        env, "create_payment", **paying(70, ("INV-1", 30), ("INV-1", 40))
    )

    [(_, body)] = api.sent
    assert [line["Amount"] for line in body["Line"]] == [70]


async def test_a_change_counts_even_when_it_changes_nothing():
    env, _ = await company()

    for token in ("0", "1"):
        changed = await record(
            env,
            "update_payment",
            id="PMT-1",
            sync_token=token,
            private_note="late",
        )
    assert changed["SyncToken"] == "2"
    assert changed["PrivateNote"] == "late"
    last = await record(
        env,
        "update_payment",
        id="PMT-1",
        sync_token="2",
        private_note="paid",
    )
    assert last["SyncToken"] == "3"


async def test_a_note_on_an_invoice_does_not_mark_its_customer_changed():
    env, _ = await company()
    before = await record(env, "get_customer", id="C1")

    await record(
        env, "update_invoice", invoice_id="INV-1", patch={"PrivateNote": "x"}
    )

    assert await record(env, "get_customer", id="C1") == before


async def test_a_bills_line_changes_by_its_id_and_others_are_added():
    env, _ = await company()

    [text] = await texts(
        env,
        "update-bill",
        bill={
            "Id": "9",
            "Line": [
                {"Id": "1", "Amount": 300},
                {"Amount": 5, "AccountRef": {"value": "61"}}
                | {"DetailType": "AccountBasedExpenseLineDetail"},
            ],
        },
    )

    changed = json.loads(text)
    first, second = changed["Line"]
    assert first["Amount"] == 300
    assert first["AccountBasedExpenseLineDetail"] == {
        "AccountRef": {"value": "61", "name": "Repairs"}
    }
    assert second["AccountBasedExpenseLineDetail"]["AccountRef"] == {
        "value": "61",
        "name": "Repairs",
    }
    assert changed["TotalAmt"] == changed["Balance"] == 305
    refused = await called(env, "update-bill", bill={"PrivateNote": "x"})
    assert refused.isError and "'Id'" in refused.content[0].text


async def test_a_deleted_transaction_is_gone_and_its_number_is_not_reused():
    env, _ = await company()
    await record(env, "create_invoice", **sale(100))

    gone = await record(env, "delete_invoice", idOrEntity="1")

    assert gone == {
        "Invoice": {"status": "Deleted", "domain": "QBO", "Id": "1"},
        "time": "2026-07-01T17:00:00.000-05:00",
    }
    [said] = await texts(env, "read_invoice", invoice_id="1")
    assert said.endswith(REFUSED)
    again = await record(env, "create_invoice", **sale(100))
    assert (again["Id"], again["DocNumber"]) == ("2", "1043")


async def test_a_customer_deleted_is_made_inactive():
    env, _ = await company()

    gone = await record(env, "delete_customer", idOrEntity="C2")

    assert (gone["Active"], gone["SyncToken"]) == (False, "1")
    assert (await record(env, "get_customer", id="C2"))["Active"] is False


async def test_two_calls_at_once_are_made_one_after_the_other():
    env, _ = await company()

    made = await asyncio.gather(
        *(record(env, "create_invoice", **sale(n)) for n in (10, 20, 30))
    )

    assert sorted((one["Id"], one["DocNumber"]) for one in made) == [
        ("1", "1042"),
        ("2", "1043"),
        ("3", "1044"),
    ]


async def test_loading_a_company_again_forgets_what_was_written():
    env, _ = await company()
    await record(env, "create_invoice", **sale(100))

    await env.load(published())

    assert await texts(env, "read_invoice", invoice_id="1") == [
        f"Error reading invoice 1: {REFUSED}"
    ]
    assert (await record(env, "create_invoice", **sale(5)))["Id"] == "1"


@pytest.mark.parametrize(
    "value,said",
    [
        ({}, "{}"),
        ({"Id": "5", "X-y": None}, "{ Id: '5', 'X-y': null }"),
        ({"a": [1, "b", True]}, "{ a: [ 1, 'b', true ] }"),
        ("text", "'text'"),
    ],
)
def test_a_change_of_no_version_is_shown_as_node_prints_it(value, said):
    with pytest.raises(ValueError) as refused:
        wire.versioned("customer", value)
    assert str(refused.value) == (
        "Error: customer must contain Id and SyncToken fields: " + said
    )


async def test_a_change_names_the_record_by_the_mocks_own_id():
    env, api = await company()
    await record(env, "create_invoice", **sale(100))

    changed = await record(
        env, "update_invoice", invoice_id="1", patch={"PrivateNote": "late"}
    )

    assert api.sent[-1][1]["Id"] == "10"
    assert (changed["Id"], changed["PrivateNote"]) == ("1", "late")


async def test_a_bills_note_changes_without_naming_its_vendor():
    env, _ = await company()

    [text] = await texts(
        env, "update-bill", bill={"Id": "9", "PrivateNote": "ok"}
    )

    assert json.loads(text)["PrivateNote"] == "ok"


def settling(bank: str) -> dict:
    """``create_bill_payment``'s arguments, for all of bill 9.

    Args:
        bank (str): the account it is paid from.
    """
    linked = [{"TxnId": "9", "TxnType": "Bill"}]
    return {
        "billPayment": {
            "VendorRef": {"value": "V1"},
            "TotalAmt": 250,
            "PayType": "Check",
            "CheckPayment": {"BankAccountRef": {"value": bank}},
            "Line": [{"Amount": 250, "LinkedTxn": linked}],
        }
    }


async def test_a_bill_payment_settles_its_bill_from_a_bank_account():
    env, _ = await company()

    [refused] = await texts(env, "create_bill_payment", **settling("4000"))
    await record(env, "create_bill_payment", **settling("1000"))

    assert refused.endswith(REFUSED)
    [text] = await texts(env, "get-bill", id="9")
    assert json.loads(text)["Balance"] == 0
    bank = await record(env, "get_account", id="1000")
    assert bank["CurrentBalance"] == 4750


async def test_what_a_payment_does_not_settle_is_the_customers_credit():
    env, _ = await company()

    paid = await record(env, "create_payment", **paying(100, ("INV-1", 60)))

    assert paid["UnappliedAmt"] == 40
    customer = await record(env, "get_customer", id="C1")
    assert customer["Balance"] == 400


async def test_a_customers_balance_with_jobs_counts_those_under_it():
    data = published()
    [ana, ben] = data["customers"]
    ana["BalanceWithJobs"] = 570.0
    ben |= {"ParentRef": {"value": "C1"}, "Balance": 70.0}
    env, _ = await company(data)

    await record(env, "create_invoice", **sale(30, "C2"))

    over = await record(env, "get_customer", id="C1")
    assert (over["Balance"], over["BalanceWithJobs"]) == (500, 600)


@pytest.mark.parametrize(
    "asked,found",
    [
        ({"desc": "TotalAmt"}, ["INV-1", "2", "1"]),
        ({"asc": "TotalAmt"}, ["1", "2", "INV-1"]),
        ({"asc": "TotalAmt", "limit": 1}, ["1"]),
        ({"asc": "TotalAmt", "limit": 1, "offset": 2}, ["2"]),
        (
            {
                "filters": [
                    {
                        "field": "DocNumber",
                        "value": ["1041", "1043"],
                        "operator": "IN",
                    }
                ],
                "asc": "TotalAmt",
            },
            ["2", "INV-1"],
        ),
        (
            {
                "filters": [
                    {"field": "TotalAmt", "value": 200, "operator": ">="}
                ],
                "asc": "TotalAmt",
            },
            ["2", "INV-1"],
        ),
    ],
)
async def test_a_search_is_ordered_and_cut_as_asked(asked, found):
    env, _ = await company()
    for amount in (100, 200):
        await record(env, "create_invoice", **sale(amount))

    _, *docs = await texts(env, "search_invoices", criteria=asked)

    assert [json.loads(doc)["Id"] for doc in docs] == found


async def test_an_inactive_customer_is_found_only_when_asked_for():
    env, _ = await company()
    await record(env, "delete_customer", idOrEntity="C2")

    assert (await texts(env, "search_customers"))[0] == "Found 1 customers:"
    asked = [{"field": "Active", "value": False}]
    said, one = await texts(env, "search_customers", criteria=asked)
    assert json.loads(one)["Id"] == "C2"


async def test_the_lists_entries_are_changed_and_made_inactive():
    env, _ = await company()

    made = await record(
        env,
        "create_item",
        name="Fee",
        type="Service",
        income_account_ref="4100",
        unit_price=35,
    )
    off = await record(env, "delete_item", idOrEntity="28")
    account = await record(
        env, "update_account", account_id="4100", patch={"Active": "false"}
    )
    vendor = await texts(
        env, "delete-vendor", vendor={"Id": "V1", "SyncToken": "0"}
    )

    assert (made["UnitPrice"], made["Name"]) == (35, "Fee")
    assert (off["Active"], account["Active"]) == (False, False)
    assert '"Active":false' in vendor[-1]


async def test_a_report_counts_only_what_had_happened_or_been_paid():
    env, _ = await company()

    sheet = await record(env, "get_balance_sheet", end_date="2026-05-03")
    assets = json.dumps(sheet["Rows"]["Row"][0])
    assert '"4600.00"' in assets and '"5000.00"' not in assets
    profit = await record(
        env,
        "get_profit_and_loss",
        start_date="2026-05-01",
        accounting_method="Cash",
    )
    assert cells(profit["Rows"]["Row"][-1]["Summary"])[-1] == "400.00"
    for name, who, total in (
        ("get_aged_payables", "Pool Co", "250.00"),
        ("get_customer_balance", "Ana Ruiz", "500.00"),
    ):
        report = await record(env, name)
        first = cells(report["Rows"]["Row"][0])
        assert (first[0], first[-1]) == (who, total)
    spent = await record(env, "get_vendor_expenses", start_date="2026-05-01")
    assert "250.00" in json.dumps(spent)


async def test_a_sale_stays_in_the_account_its_item_had():
    env, _ = await company()
    await record(env, "create_invoice", **sale(100))
    moved = {"IncomeAccountRef": {"value": "4100"}}

    await record(env, "update_item", item_id="28", patch=moved)
    await record(env, "create_invoice", **sale(30))

    rent = await record(env, "get_account", id="4000")
    fees = await record(env, "get_account", id="4100")
    assert (rent["CurrentBalance"], fees["CurrentBalance"]) == (1000, 30)
    stays = {"value": "4000", "name": "Rental Income"}
    for id_, into in (("INV-1", stays), ("1", stays), ("2", None)):
        sold = await record(env, "read_invoice", invoice_id=id_)
        said = sold["Line"][0]["SalesItemLineDetail"]
        assert said.get("ItemAccountRef") == into


@pytest.mark.parametrize(
    "amount,held",
    [(1.005, 101), (1.125, 113), (-1.005, -101), (33.33, 3333), (None, 0)],
)
def test_half_a_cent_is_a_whole_one_as_in_the_mock(amount, held):
    assert cents(amount) == held


async def test_an_invoice_can_have_a_line_that_is_only_a_note():
    env, _ = await company()
    note = {"DetailType": "DescriptionOnly", "Description": "Thanks"}

    changed = await record(
        env, "update_invoice", invoice_id="INV-1", patch={"Line": [RENT, note]}
    )

    assert changed["Line"][1] == {**note, "LineNum": 2}
    assert changed["TotalAmt"] == 900
    ledger = await record(env, "get_general_ledger", account="1100")
    assert "Thanks" not in json.dumps(ledger)


@pytest.mark.parametrize(
    "tool,sent",
    [
        ("update_invoice", {"invoice_id": "INV-1", "patch": {"Line": "x"}}),
        ("update_invoice", {"invoice_id": "INV-1", "patch": {"Line": [5]}}),
        (
            "update_invoice",
            {"invoice_id": "INV-1", "patch": {"LinkedTxn": -1}},
        ),
        (
            "create_customer",
            {"customer": {"DisplayName": "Z", "Balance": "x"}},
        ),
        (
            "create_customer",
            {"customer": {"DisplayName": "Z", "GivenName": 5}},
        ),
        ("update_item", {"item_id": "28", "patch": {"UnitPrice": "12"}}),
        ("update_item", {"item_id": "28", "patch": {"Active": "false"}}),
        ("update_account", {"account_id": "1000", "patch": {"Foo": 1}}),
    ],
)
async def test_a_field_of_another_type_or_name_is_refused(tool, sent):
    env, api = await company()

    [said] = await texts(env, tool, **sent)

    assert said.endswith(REFUSED)
    assert api.sent == []


@pytest.mark.parametrize(
    "wrong",
    [
        {"CheckPayment": "x"},
        {"PayType": []},
        {
            "TotalAmt": None,
            "Line": [{"Amount": 0, "LinkedTxn": NINE}],
        },
        {
            "TotalAmt": 0,
            "Line": [{"Amount": 0, "LinkedTxn": NINE}],
        },
        {"TotalAmt": "250"},
        {"Line": [{"Amount": 250, "LinkedTxn": {"TxnId": "9"}}]},
    ],
)
async def test_a_bill_payment_of_another_shape_is_refused(wrong):
    env, api = await company()
    sent = {**settling("1000")["billPayment"], **wrong}

    [said] = await texts(env, "create_bill_payment", billPayment=sent)

    assert said.endswith(REFUSED)
    assert api.sent == []


async def test_a_bill_payment_with_no_amount_pays_what_it_totals():
    env, _ = await company()
    sent = settling("1000")
    del sent["billPayment"]["Line"][0]["Amount"]

    await record(env, "create_bill_payment", **sent)

    [text] = await texts(env, "get-bill", id="9")
    assert json.loads(text)["Balance"] == 0


async def test_an_account_keeps_its_detail_type():
    env, api = await company()

    await record(
        env,
        "update_account",
        account_id="1000",
        patch={"Name": "Main", "AccountType": "Bank"},
    )

    assert "AccountSubType" not in api.sent[-1][1]


async def test_a_customer_under_another_is_a_job():
    env, api = await company()
    under = {"Id": "C2", "SyncToken": "0", "ParentRef": {"value": "C1"}}

    await texts(env, "update_customer", customer=under)

    assert api.sent[-1][1]["Job"] is True

    nowhere = {**under, "SyncToken": "1", "ParentRef": None}
    [said] = await texts(env, "update_customer", customer=nowhere)
    assert said.endswith(REFUSED)


async def test_a_new_name_shows_in_a_customers_full_name_only():
    env, _ = await company()

    for tool, name, id_, full in (
        ("update_customer", "customer", "C1", "New C1"),
        ("update-vendor", "vendor", "V1", None),
    ):
        sent = {"Id": id_, "SyncToken": "0", "DisplayName": f"New {id_}"}
        *_, said = await texts(env, tool, **{name: sent})
        assert json.loads(said).get("FullyQualifiedName") == full


async def test_a_bill_payment_stays_with_its_type_of_account():
    data = published()
    data["accounts"].append(account("7", "Card", "Credit Card", 0))
    env, api = await company(data)
    paid = await record(env, "create_bill_payment", **settling("1000"))
    [(_, sent)] = api.sent
    moved = {"CheckPayment": {"BankAccountRef": {"value": "7"}}}

    mark = {"Id": paid["Id"], "SyncToken": "0"}
    [said] = await texts(
        env, "update_bill_payment", billPayment={**mark, **moved}
    )

    assert said.endswith(REFUSED)
    assert api.sent == [("BillPayment", sent)]


async def test_a_bills_line_of_another_item_goes_to_that_items_account():
    data = published()
    data["accounts"].append(account("62", "Supplies", "Expense", 0))
    data["accounts"].append(account("63", "Labor", "Expense", 0))
    for id_, into in (("A", "61"), ("B", "63")):
        spent = {"value": into}
        data["items"].append(
            {"Id": id_, "Name": id_, "ExpenseAccountRef": spent}
        )
    block = "ItemBasedExpenseLineDetail"
    data["bills"][0]["Line"] = [
        {
            "Id": "1",
            "Amount": 250,
            "DetailType": block,
            block: {"ItemRef": {"value": "A"}},
        }
    ]
    env, _ = await company(data)
    moved = {"ExpenseAccountRef": {"value": "62"}}
    await record(env, "update_item", item_id="A", patch=moved)

    line = {"Id": "1", block: {"ItemRef": {"value": "B"}}}
    bill = {"Id": "9", "SyncToken": "0", "Line": [line]}
    await texts(env, "update-bill", bill=bill)

    held = [
        (await record(env, "get_account", id=one))["CurrentBalance"]
        for one in ("61", "62", "63")
    ]
    assert held == [0, 0, 250]


async def test_a_note_adds_nothing_to_what_an_invoice_is_of():
    env, api = await company()
    fee = {**RENT, "Amount": 100}
    note = {"DetailType": "DescriptionOnly", "Amount": 300}

    [said] = await texts(
        env, "update_invoice", invoice_id="INV-1", patch={"Line": [fee, note]}
    )

    assert said.endswith(REFUSED)
    assert api.sent == []


async def test_a_new_line_is_not_in_the_account_of_one_that_is_gone():
    env, _ = await company()
    moved = {"IncomeAccountRef": {"value": "4100"}}
    await record(env, "update_item", item_id="28", patch=moved)

    for id_ in ("5", RENT["Id"]):
        lines = [{**RENT, "Id": id_}]
        sent = await record(
            env, "update_invoice", invoice_id="INV-1", patch={"Line": lines}
        )

    assert "ItemAccountRef" not in sent["Line"][0]["SalesItemLineDetail"]


async def test_a_report_of_one_department_passes_over_one_with_no_id():
    env, _ = await company()
    patch = {"DepartmentRef": {"name": "North"}}
    await record(env, "update_invoice", invoice_id="INV-1", patch=patch)

    report = await record(env, "get_profit_and_loss", department="North")

    assert report["Header"]["ReportName"] == "ProfitAndLoss"


async def test_an_invoices_number_need_not_be_one():
    env, _ = await company()

    await record(env, "create_invoice", **sale(5), doc_number="²")

    made = await record(env, "create_invoice", **sale(6))
    assert made["DocNumber"] == "1042"


async def test_a_line_sent_back_leaves_the_others_as_they_were():
    env, _ = await company()
    moved = {"IncomeAccountRef": {"value": "4100"}}
    await record(env, "update_item", item_id="28", patch=moved)
    [held, *_] = (await record(env, "read_invoice", invoice_id="INV-1"))[
        "Line"
    ]

    lines = [held, {**RENT, "Id": "2"}]
    sent = await record(
        env, "update_invoice", invoice_id="INV-1", patch={"Line": lines}
    )

    said = [one["SalesItemLineDetail"] for one in sent["Line"][:2]]
    assert ["ItemAccountRef" in one for one in said] == [True, False]


@pytest.mark.parametrize(
    "legs,amount,total,parts",
    [
        ({"a": 10000, "b": 10000}, 5, 20000, {"a": 2, "b": 3}),
        ({"a": 10000, "b": 10000}, 1, 20000, {"a": 0, "b": 1}),
        ({"a": 5000, "b": 5000}, 4000, 10000, {"a": 2000, "b": 2000}),
        (
            {"a": 10000, "b": 10000, "c": 10000},
            50,
            30000,
            {"a": 16, "b": 17, "c": 17},
        ),
    ],
)
def test_an_accounts_part_of_a_payment_is_whole_cents(
    legs, amount, total, parts
):
    assert shares(legs, amount, total) == parts


async def test_two_lines_that_pay_one_bill_count_as_one():
    env, _ = await company()
    asked = settling("1000")
    asked["billPayment"]["Line"] = [
        {"Amount": 100, "LinkedTxn": [{"TxnId": "9", "TxnType": "Bill"}]},
        {"Amount": 150, "LinkedTxn": [{"TxnType": "Bill", "TxnId": 9}]},
    ]

    made = await record(env, "create_bill_payment", **asked)

    assert [line["Amount"] for line in made["Line"]] == [250]


async def test_an_aging_report_has_a_limit_of_periods():
    env, _ = await company()

    [refused] = await texts(env, "get_aged_payables", num_periods=401)

    assert refused.endswith(REFUSED)


@pytest.mark.parametrize(
    "like,text,matches",
    [
        ("%ana%", "Diana Ruiz", True),
        ("a_a%", "Ana\nRuiz", True),
        ("a%a", "a", False),
        ("%a%b%", "ba", False),
        ("%ab", "abab", True),
        ("a.a", "ana", False),
        ("%a" * 40 + "b", "a" * 80, False),
    ],
)
def test_a_like_matches_its_parts_in_order(like, text, matches):
    assert (pattern(like).fullmatch(text) is not None) == matches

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
from datetime import datetime
from typing import Any, NamedTuple

from jsonschema import Draft7Validator
from mocks.errors import QuickBooksError
from mocks.quickbooks_books import EXPENSE, SALE, Row, moment, shown
from mocks.quickbooks_query import Found, js_number, js_text
from mocks.quickbooks_tools import Schema, Tool

ID = ("Id", "SyncToken")
# The argument each tool that changes a record by id takes it in.
BY_ID = {"Account": "account_id", "Item": "item_id", "Invoice": "invoice_id"}
# How an account's fields are read, whatever type they were sent as.
ACCOUNT_TEXT = (
    "Name",
    "AccountType",
    "AccountSubType",
    "Description",
    "Classification",
)


class Edit(NamedTuple):
    """A change to a record: its id, what changes, the version the caller
    read, and whether lines with an id change the lines that have it."""

    id: str
    patch: Row
    token: str | None


def pruned(value: Any, schema: Schema) -> Any:
    """Arguments without the fields that Intuit's server drops: the unknown
    ones of an object inside another.

    Args:
        value (Any): the arguments.
        schema (Schema): what they may be.
    """
    if isinstance(value, list) and "items" in schema:
        return [pruned(one, schema["items"]) for one in value]
    for option in schema.get("anyOf", ()):
        if Draft7Validator(option).is_valid(cut := pruned(value, option)):
            return cut
    if not isinstance(value, dict) or "properties" not in schema:
        return value
    known = schema["properties"]
    return {
        name: pruned(one, known.get(name, {}))
        for name, one in value.items()
        if name in known or schema.get("additionalProperties")
    }


def ignored(tool: Tool, params: Row) -> str | None:
    """What Intuit's server says before its answer of arguments it doesn't
    know, None when it knows them all.

    Args:
        tool (Tool): the tool.
        params (Row): its arguments.
    """
    known = tool.params["properties"]
    if not (extra := [name for name in params if name not in known]):
        return None
    these, were = "this parameter", "It was"
    if len(extra) > 1:
        these, were = "these parameters", "They were"
    return (
        f"WARNING: {tool.name} does not support {these}: {', '.join(extra)}. "
        f"{were} IGNORED - the value did not reach QuickBooks. Supported "
        f"parameters: {', '.join(sorted(known))}."
    )


def ref(value: Any) -> Row:
    """A reference to a record.

    Args:
        value (Any): its id.
    """
    return {"value": value}


def links(entries: list[Row]) -> list[Row]:
    """The transactions a tool was asked to link, as QuickBooks takes them.

    Args:
        entries (list[Row]): the links.
    """
    return [
        {"TxnId": one["txn_id"], "TxnType": one["txn_type"]} for one in entries
    ]


def created(kind: str, params: Row) -> Any:
    """The record a tool was asked to make, as QuickBooks takes it.

    Args:
        kind (str): its kind.
        params (Row): the tool's arguments.
    """
    makes = {
        "Account": account,
        "Bill": lambda asked: billed(asked["bill"]),
        "BillPayment": lambda asked: asked.get("billPayment"),
        "Customer": lambda asked: asked.get("customer"),
        "Invoice": invoice,
        "Item": item,
        "Payment": payment,
        "Vendor": lambda asked: asked["vendor"],
    }
    return makes[kind](params)


def account(asked: Row) -> Row:
    """``create_account``'s account.

    Args:
        asked (Row): the arguments.
    """
    out = {"Name": asked["name"], "AccountType": asked["type"]}
    if "sub_type" in asked:
        out["AccountSubType"] = asked["sub_type"]
    if "description" in asked:
        out["Description"] = asked["description"]
    if "parent_id" in asked:
        out |= {"SubAccount": True, "ParentRef": ref(asked["parent_id"])}
    return out


def item(asked: Row) -> Row:
    """``create_item``'s item.

    Args:
        asked (Row): the arguments.
    """
    out = {
        "Name": asked["name"],
        "Type": asked["type"],
        "IncomeAccountRef": ref(asked["income_account_ref"]),
    }
    if expense := asked.get("expense_account_ref"):
        out["ExpenseAccountRef"] = ref(expense)
    if "unit_price" in asked:
        out["UnitPrice"] = asked["unit_price"]
    if "description" in asked:
        out["Description"] = asked["description"]
    return out


def invoice(asked: Row) -> Row:
    """``create_invoice``'s invoice.

    Args:
        asked (Row): the arguments.
    """
    lines = []
    for at, one in enumerate(asked["line_items"], 1):
        sold = {
            "ItemRef": ref(one["item_ref"]),
            "Qty": one["qty"],
            "UnitPrice": one["unit_price"],
        }
        if "tax_code_ref" in one:
            sold["TaxCodeRef"] = ref(one["tax_code_ref"])
        if "service_date" in one:
            sold["ServiceDate"] = one["service_date"]
        line = {"Id": str(at), "Amount": one["qty"] * one["unit_price"]}
        if said := one.get("description"):
            line["Description"] = said
        lines.append({**line, "DetailType": SALE, SALE: sold})
    out = {"CustomerRef": ref(asked["customer_ref"]), "Line": lines}
    if "doc_number" in asked:
        out["DocNumber"] = asked["doc_number"]
    if "txn_date" in asked:
        out["TxnDate"] = asked["txn_date"]
    if "linked_txn" in asked:
        out["LinkedTxn"] = links(asked["linked_txn"])
    if memo := asked.get("customer_memo"):
        out["CustomerMemo"] = ref(memo)
    if term := asked.get("sales_term_ref"):
        out["SalesTermRef"] = ref(term)
    if address := asked.get("bill_email"):
        out["BillEmail"] = {"Address": address}
    if tax := asked.get("global_tax_calculation"):
        out["GlobalTaxCalculation"] = tax
    return out


def payment(asked: Row) -> Row:
    """``create_payment``'s payment.

    Args:
        asked (Row): the arguments.
    """
    out = {
        "CustomerRef": ref(asked["customer_ref"]),
        "TotalAmt": asked["total_amt"],
    }
    for name, field in (
        ("payment_method_ref", "PaymentMethodRef"),
        ("deposit_to_account_ref", "DepositToAccountRef"),
        ("currency_ref", "CurrencyRef"),
    ):
        if value := asked.get(name):
            out[field] = ref(value)
    for name, field in (
        ("txn_date", "TxnDate"),
        ("private_note", "PrivateNote"),
        ("payment_ref_num", "PaymentRefNum"),
    ):
        if value := asked.get(name):
            out[field] = value
    if "exchange_rate" in asked:
        out["ExchangeRate"] = asked["exchange_rate"]
    if "line" in asked:
        out["Line"] = [
            {"Amount": one["amount"], "LinkedTxn": links(one["linked_txn"])}
            for one in asked["line"]
        ]
    return out


def billed(bill: Row) -> Row:
    """A bill whose lines each name their account where QuickBooks reads it.

    Args:
        bill (Row): the bill as a tool was sent it.
    """
    lines = []
    for one in bill.get("Line", ()):
        if "AccountRef" in one and not any(f.endswith("Detail") for f in one):
            one = {**one, EXPENSE: {"AccountRef": one["AccountRef"]}}
            del one["AccountRef"]
        lines.append(one)
    return {**bill, "Line": lines} if "Line" in bill else bill


def edited(kind: str, params: Row) -> Edit:
    """The change a tool was asked to make.

    Args:
        kind (str): the record's kind.
        params (Row): the tool's arguments.

    Raises:
        QuickBooksError: it doesn't say which record, or of which version.
    """
    if kind in BY_ID:
        patch = params["patch"]
        if kind == "Account":
            patch = account_patch(patch)
        token = patch.get("SyncToken")
        return Edit(
            params[BY_ID[kind]],
            changes(patch),
            None if token is None else js_text(token),
        )
    if kind == "Bill":
        bill = billed(params["bill"])
        if not bill.get("Id"):
            raise QuickBooksError("update-bill requires bill.Id")
        return Edit(bill["Id"], changes(bill), bill.get("SyncToken"))
    if kind == "Payment":
        patch = {"Id": params["id"]}
        if customer := params.get("customer_ref"):
            patch["CustomerRef"] = ref(customer)
        if "total_amt" in params:
            patch["TotalAmt"] = params["total_amt"]
        if method := params.get("payment_method_ref"):
            patch["PaymentMethodRef"] = ref(method)
        if note := params.get("private_note"):
            patch["PrivateNote"] = note
        return versioned(
            "payment", {**patch, "SyncToken": params["sync_token"]}
        )
    name = {"BillPayment": "billPayment"}.get(kind, kind.lower())
    if (entity := params.get(name)) is None:
        what = "null" if name in params else "undefined"
        raise QuickBooksError(
            f"Error: Cannot read properties of {what} (reading 'Id')"
        )
    return versioned(name, entity)


def versioned(name: str, entity: Any) -> Edit:
    """A change that has to say which version of a record it is to.

    Args:
        name (str): what Intuit's server calls the record.
        entity (Any): the record as it was sent.

    Raises:
        QuickBooksError: it doesn't.
    """
    fields = entity if isinstance(entity, dict) else {}
    id_, token = (js_text(fields.get(one, "")).strip() for one in ID)
    if not id_ or not token:
        raise QuickBooksError(
            f"Error: {name} must contain Id and SyncToken fields: "
            f"{inspected(entity)}"
        )
    fields = {k: v for k, v in fields.items() if k != "void"}
    return Edit(id_, changes(fields), token)


def changes(patch: Row) -> Row:
    """What changes, of what was sent.

    Args:
        patch (Row): what was sent.
    """
    return {
        name: one for name, one in patch.items() if name not in (*ID, "sparse")
    }


def account_patch(patch: Row) -> Row:
    """What changes of an account, each field read as its type.

    Args:
        patch (Row): what was sent.
    """
    out = {}
    for name, value in patch.items():
        if name == "ParentRef":
            if value is None:
                continue
            under = isinstance(value, dict) and "value" in value
            value = ref(js_text(value["value"] if under else value))
        elif name in ACCOUNT_TEXT:
            value = js_text(value)
        elif name in ("Active", "SubAccount"):
            value = value is True or value == "true"
        elif name == "CurrentBalance":
            value = js_number(value)
        out[name] = value
    return out


def aimed(kind: str, params: Row) -> tuple[str, str | None]:
    """The record a tool was asked to delete, and the version of it the
    caller read, None when they didn't say.

    Args:
        kind (str): the record's kind.
        params (Row): the tool's arguments.
    """
    target = params.get(kind.lower(), params.get("idOrEntity"))
    if not isinstance(target, dict):
        return "" if target is None else str(target), None
    id_, token = (target.get(one) for one in ID)
    return str(id_ or ""), None if token is None else str(token)


def inspected(value: Any) -> str:
    """A value as Node prints one.

    Args:
        value (Any): the value.
    """
    if isinstance(value, str):
        return quoted(value)
    if isinstance(value, dict):
        ends, inner = (
            "{}",
            [
                f"{key if key.isidentifier() else quoted(key)}: {inspected(one)}"
                for key, one in value.items()
            ],
        )
    elif isinstance(value, list):
        ends, inner = "[]", [inspected(one) for one in value]
    else:
        return js_text(value)
    return f"{ends[0]} {', '.join(inner)} {ends[1]}" if inner else ends


def quoted(value: str) -> str:
    """Text in the quotes Node prints it in.

    Args:
        value (str): the text.
    """
    return "'" + value.replace("'", "\\'") + "'"


def whole(value: Any) -> Any:
    """A value with each number that is whole written without a point.

    Args:
        value (Any): the value.
    """
    if isinstance(value, dict):
        return {name: whole(one) for name, one in value.items()}
    if isinstance(value, list):
        return [whole(one) for one in value]
    if isinstance(value, float) and value.is_integer() and abs(value) < 1e15:
        return int(value)
    return value


def printed(value: Any, indent: int | None) -> str:
    """A value as the JSON Intuit's server writes.

    Args:
        value (Any): the value.
        indent (int | None): how far each level is indented, None for all on
            one line.
    """
    marks = None if indent else (",", ":")
    return json.dumps(
        whole(value), indent=indent, separators=marks, ensure_ascii=False
    )


def answer(tool: Tool, id_: str, value: Row) -> list[str]:
    """What a tool answers about one record or with one report.

    Args:
        tool (Tool): the tool.
        id_ (str): the id it was asked for.
        value (Row): the record or the report.
    """
    said = [] if tool.label is None else [tool.label.replace("{id}", id_)]
    return [*said, printed(value, tool.indent)]


def found(tool: Tool, held: Found, counts: bool, now: str) -> list[str]:
    """What a search answers.

    Args:
        tool (Tool): the search.
        held (Found): what it found.
        counts (bool): whether it was asked for a count alone.
        now (str): the company's time, as QuickBooks writes it.
    """
    if counts and tool.counted:
        return [f"Count: {held.total}"]
    docs = [shown(tool.kind, doc) for doc in held.docs]
    said = [(tool.label or "").replace("{n}", str(len(docs)))]
    if tool.listed == "each":
        return [*said, *(printed(doc, tool.indent) for doc in docs)]
    if tool.listed == "list":
        return [*said, printed(docs, tool.indent)]
    response: Row = {"totalCount": held.total} if counts else {}
    if docs:
        response = {
            tool.kind: docs,
            "startPosition": held.start,
            "maxResults": len(docs),
        }
    whole_ = {"QueryResponse": response, "time": now}
    return [*said, printed(whole_, tool.indent)]


def preferences(doc: Row) -> Row:
    """The company's preferences: accrual books in one currency, with no
    sales tax, classes or departments.

    Args:
        doc (Row): the company's record.
    """
    month = doc.get("FiscalYearStartMonth") or "January"
    return {
        "AccountingInfoPrefs": {
            "FirstMonthOfFiscalYear": month,
            "UseAccountNumbers": True,
            "TaxYearMonth": month,
            "ClassTrackingPerTxn": False,
            "ClassTrackingPerTxnLine": False,
            "TrackDepartments": False,
            "CustomerTerminology": "Customers",
        },
        "ProductAndServicesPrefs": {
            "ForSales": True,
            "ForPurchase": True,
            "QuantityWithPriceAndRate": True,
            "QuantityOnHand": False,
        },
        "SalesFormsPrefs": {
            "CustomTxnNumbers": False,
            "AllowDeposit": True,
            "AllowDiscount": True,
            "DefaultDiscountAccount": "",
            "AllowEstimates": True,
            "ETransactionEnabledStatus": "NotApplicable",
            "ETransactionAttachPDF": False,
            "ETransactionPaymentEnabled": False,
            "IPNSupportEnabled": False,
            "AllowServiceDate": True,
            "AllowShipping": False,
            "UsingPriceLevels": False,
            "DefaultCustomerMessage": (
                "Thank you for your business and have a great day!"
            ),
            "CustomField": [],
        },
        "EmailMessagesPrefs": {
            "InvoiceMessage": {
                "Subject": f"Invoice from {doc.get('CompanyName') or ''}",
                "Message": (
                    "Your invoice is attached.  Please remit payment at your "
                    "earliest convenience."
                ),
            },
        },
        "VendorAndPurchasesPrefs": {
            "TrackingByCustomer": True,
            "BillableExpenseTracking": True,
            "POCustomField": [],
        },
        "TimeTrackingPrefs": {
            "UseServices": True,
            "BillCustomers": True,
            "ShowBillRateToAll": False,
            "WorkWeekStartDate": "Monday",
            "MarkTimeEntiresBillable": True,
        },
        "TaxPrefs": {"UsingSalesTax": False},
        "CurrencyPrefs": {
            "HomeCurrency": {"value": doc.get("Currency") or "USD"},
            "MultiCurrencyEnabled": False,
        },
        "ReportPrefs": {
            "ReportBasis": "Accrual",
            "CalcAgingReportFromTxnDate": False,
        },
        "OtherPrefs": {"NameValue": []},
        "domain": "QBO",
        "sparse": False,
        "Id": "1",
        "SyncToken": "0",
        "MetaData": doc["MetaData"],
    }


def deleted(kind: str, id_: str, now: datetime, zone: str) -> Row:
    """What QuickBooks answers once a transaction is deleted.

    Args:
        kind (str): its kind.
        id_ (str): its id.
        now (datetime): when.
        zone (str): the company's IANA zone.
    """
    gone = {"status": "Deleted", "domain": "QBO", "Id": id_}
    return {kind: gone, "time": moment(now, zone)}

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

from typing import Any, NamedTuple

Schema = dict[str, Any]

TEXT: Schema = {"type": "string"}
SAID: Schema = {"type": "string", "minLength": 1}
NUMBER: Schema = {"type": "number"}
FLAG: Schema = {"type": "boolean"}
ANY: Schema = {}
OPERATORS = ["=", "<", ">", "<=", ">=", "LIKE", "IN"]
PERIODS = ["Total", "Month", "Week", "Days"]


def about(schema: Schema, said: str) -> Schema:
    """A field with a description.

    Args:
        schema (Schema): the field.
        said (str): the description.
    """
    return {**schema, "description": said}


def one_of(*values: str) -> Schema:
    """A field that takes one of a few words.

    Args:
        *values (str): the words.
    """
    return {"type": "string", "enum": list(values)}


def many(items: Schema) -> Schema:
    """A list.

    Args:
        items (Schema): what each entry is.
    """
    return {"type": "array", "items": items}


def fields(required: str = "", extra: bool = False, **of: Schema) -> Schema:
    """An object.

    Args:
        required (str): the fields it must have, with spaces between.
        extra (bool): whether it takes fields it does not name.
        **of (Schema): its fields.
    """
    needs = {"required": required.split()} if required else {}
    return {
        "type": "object",
        "properties": of,
        **needs,
        "additionalProperties": extra,
    }


REF = fields("value", value=TEXT, name=TEXT)
LINKED = fields("txn_id txn_type", txn_id=SAID, txn_type=SAID)
PERSON = {
    "DisplayName": TEXT,
    "GivenName": TEXT,
    "FamilyName": TEXT,
    "CompanyName": TEXT,
    "PrimaryEmailAddr": fields(Address=TEXT),
    "PrimaryPhone": fields(FreeFormNumber=TEXT),
    "BillAddr": fields(
        Line1=TEXT,
        City=TEXT,
        Country=TEXT,
        CountrySubDivisionCode=TEXT,
        PostalCode=TEXT,
    ),
}
BILL_LINE = fields(
    "Amount DetailType",
    extra=True,
    Amount=NUMBER,
    DetailType=TEXT,
    Description=TEXT,
    AccountRef=REF,
    AccountBasedExpenseLineDetail=fields(
        "AccountRef",
        AccountRef=REF,
        BillableStatus=TEXT,
        CustomerRef=REF,
        ClassRef=REF,
        TaxCodeRef=REF,
    ),
    ItemBasedExpenseLineDetail=fields(
        "ItemRef",
        ItemRef=REF,
        Qty=NUMBER,
        UnitPrice=NUMBER,
        BillableStatus=TEXT,
        CustomerRef=REF,
    ),
)
CHANGED_LINE = fields(
    extra=True,
    Id=TEXT,
    Amount=NUMBER,
    DetailType=TEXT,
    Description=TEXT,
    AccountBasedExpenseLineDetail=fields(
        extra=True,
        AccountRef=REF,
        ClassRef=REF,
        TaxCodeRef=REF,
        BillableStatus=TEXT,
        CustomerRef=REF,
    ),
    ItemBasedExpenseLineDetail=fields(
        "ItemRef", extra=True, ItemRef=REF, ClassRef=REF, TaxCodeRef=REF
    ),
)
INVOICE_LINE = fields(
    "item_ref qty unit_price",
    description=TEXT,
    item_ref=SAID,
    qty={"type": "number", "exclusiveMinimum": 0},
    unit_price={"type": "number", "minimum": 0},
    tax_code_ref=about(SAID, "The line's tax code: TAX or NON in the US"),
    service_date=about(SAID, "The day the work was done, as YYYY-MM-DD"),
)
FROM_TO = {
    "start_date": about(TEXT, "The first day, as YYYY-MM-DD"),
    "end_date": about(TEXT, "The last day, as YYYY-MM-DD"),
}
AS_OF = about(TEXT, "The day the report is of, as YYYY-MM-DD")
BASIS = about(one_of("Cash", "Accrual"), "The accounting method")
COLUMNS = about(one_of(*PERIODS), "What each column sums")
AGING = {
    "aging_method": about(
        one_of("Current", "Report_Date"),
        "Whether to age to today or to the report's day",
    ),
    "days_per_aging_period": about(NUMBER, "Days in a period (default 30)"),
    "num_periods": about(NUMBER, "How many periods (default 4)"),
}


def searched(noun: str, *names: str) -> Schema:
    """The arguments of a search by a list of criteria.

    Args:
        noun (str): what QuickBooks calls the entity.
        *names (str): the fields it filters on.
    """
    value = {"anyOf": [TEXT, FLAG]}
    field = about(one_of(*names), f"A property of the {noun}")
    key = about(TEXT, f"The name of any property of the {noun}")
    entry = {
        "anyOf": [
            fields(
                "field value",
                field=field,
                value=value,
                operator=about(one_of(*OPERATORS), "= when left out"),
            ),
            fields("key value", key=key, value=value),
        ]
    }
    return {
        "criteria": about(
            many(entry),
            "What to match: {field, value, operator?}, or {key, value} for "
            "a plain match",
        ),
        "limit": NUMBER,
        "offset": NUMBER,
        "asc": TEXT,
        "desc": TEXT,
        "fetchAll": FLAG,
        "count": FLAG,
    }


class Tool(NamedTuple):
    """One of the benchmark's QuickBooks tools.

    Args:
        name (str): its name.
        does (str): get, create, update, delete, search or report.
        kind (str): the entity, or the report, it is about.
        said (str): its description.
        label (str | None): the text before its answer; ``{n}`` is how many
            a search found, ``{id}`` the ID asked for.
        failed (str): what it puts before an error.
        params (Schema): its arguments.
        indent (int | None): how its JSON is indented.
        listed (str): how a search shows what it found: ``each`` in a text
            of its own, ``list`` in one, or ``response`` as the API answers.
        counted (bool): whether a search that counts says the count alone.
    """

    name: str
    does: str
    kind: str
    said: str
    label: str | None
    failed: str
    params: Schema
    indent: int | None = None
    listed: str = "each"
    counted: bool = False

    def schema(self) -> Schema:
        """The arguments as the tool lists them, all in one ``params``."""
        return {
            "type": "object",
            "properties": {
                "params": about(
                    self.params, f"The arguments of {self.name}, in one object"
                )
            },
            "required": ["params"],
            "additionalProperties": False,
            "$schema": "http://json-schema.org/draft-07/schema#",
        }


def taking(required: str = "", **of: Schema) -> Schema:
    """A tool's ``params``.

    Args:
        required (str): the ones it needs, with spaces between.
        **of (Schema): each argument.
    """
    return fields(required, extra=True, **of)


TOOLS = (
    Tool(
        "create_customer",
        "create",
        "Customer",
        "Create a QuickBooks customer from a Customer object, which needs a "
        "DisplayName. PrimaryTaxIdentifier is their tax registration number, "
        "which answers show masked.",
        "Customer created:",
        "Error creating customer: ",
        taking(customer=ANY),
    ),
    Tool(
        "get_customer",
        "get",
        "Customer",
        "Get a QuickBooks customer by ID.",
        "Customer:",
        "Error getting customer: ",
        taking("id", id=TEXT),
    ),
    Tool(
        "update_customer",
        "update",
        "Customer",
        "Update a QuickBooks customer. The Customer object needs its Id and "
        "SyncToken; add sparse: true to send only what changes.",
        "Customer updated:",
        "Error updating customer: ",
        taking(customer=ANY),
    ),
    Tool(
        "delete_customer",
        "delete",
        "Customer",
        "Make a QuickBooks customer inactive.",
        "Customer deleted:",
        "Error deleting customer: ",
        taking(idOrEntity=ANY),
    ),
    Tool(
        "search_customers",
        "search",
        "Customer",
        "Search QuickBooks customers.",
        "Found {n} customers:",
        "Error searching customers: ",
        taking(
            **searched(
                "Customer",
                "Id",
                "DisplayName",
                "GivenName",
                "FamilyName",
                "CompanyName",
                "PrimaryEmailAddr",
                "PrimaryPhone",
                "Balance",
                "Active",
                "MetaData.CreateTime",
                "MetaData.LastUpdatedTime",
            )
        ),
        counted=True,
    ),
    Tool(
        "create-vendor",
        "create",
        "Vendor",
        "Create a QuickBooks vendor.",
        None,
        "Error creating vendor: ",
        taking("vendor", vendor=fields("DisplayName", **PERSON)),
    ),
    Tool(
        "get-vendor",
        "get",
        "Vendor",
        "Get a QuickBooks vendor by ID.",
        None,
        "Error getting vendor: ",
        taking("id", id=TEXT),
    ),
    Tool(
        "update-vendor",
        "update",
        "Vendor",
        "Update a QuickBooks vendor.",
        None,
        "Error updating vendor: ",
        taking(
            "vendor",
            vendor=fields(
                "Id SyncToken DisplayName", Id=TEXT, SyncToken=TEXT, **PERSON
            ),
        ),
    ),
    Tool(
        "delete-vendor",
        "delete",
        "Vendor",
        "Make a QuickBooks vendor inactive.",
        None,
        "Error deleting vendor: ",
        taking(
            "vendor", vendor=fields("Id SyncToken", Id=TEXT, SyncToken=TEXT)
        ),
    ),
    Tool(
        "search_vendors",
        "search",
        "Vendor",
        "Search QuickBooks vendors.",
        "Found {n} vendors:",
        "Error searching vendors: ",
        taking(
            **searched(
                "Vendor",
                "Id",
                "SyncToken",
                "MetaData.CreateTime",
                "MetaData.LastUpdatedTime",
                "GivenName",
                "MiddleName",
                "FamilyName",
                "CompanyName",
                "DisplayName",
                "PrintOnCheckName",
                "Active",
                "PrimaryPhone",
                "AlternatePhone",
                "Mobile",
                "Fax",
                "PrimaryEmailAddr",
                "WebAddr",
                "Title",
                "Balance",
                "BillRate",
                "AcctNum",
                "Vendor1099",
            )
        ),
        counted=True,
    ),
    Tool(
        "create_item",
        "create",
        "Item",
        "Create a QuickBooks item.",
        "Item created successfully:",
        "Error creating item: ",
        taking(
            "name type income_account_ref",
            type=SAID,
            description=TEXT,
            name=SAID,
            income_account_ref=SAID,
            expense_account_ref=TEXT,
            unit_price=NUMBER,
        ),
        indent=2,
    ),
    Tool(
        "read_item",
        "get",
        "Item",
        "Read a QuickBooks item by ID.",
        "Item details for ID {id}:",
        "Error reading item {id}: ",
        taking("item_id", item_id=SAID),
        indent=2,
    ),
    Tool(
        "update_item",
        "update",
        "Item",
        "Update a QuickBooks item by ID; the patch is what changes.",
        "Item updated successfully:",
        "Error updating item: ",
        taking(
            "item_id patch",
            item_id=SAID,
            patch={"type": "object", "additionalProperties": ANY},
        ),
        indent=2,
    ),
    Tool(
        "delete_item",
        "delete",
        "Item",
        "Make a QuickBooks item inactive.",
        "Item deleted (made inactive):",
        "Error deleting item: ",
        taking(idOrEntity=ANY),
    ),
    Tool(
        "search_items",
        "search",
        "Item",
        "Search QuickBooks items by criteria, as node-quickbooks takes them.",
        "Found {n} items",
        "Error searching items: ",
        taking(criteria=ANY),
    ),
    Tool(
        "create_account",
        "create",
        "Account",
        "Add an account to the QuickBooks chart of accounts. parent_id makes "
        "it a sub-account, which has its parent's type.",
        "Account created successfully:",
        "Error creating account: ",
        taking(
            "name type",
            type=SAID,
            description=TEXT,
            name=SAID,
            sub_type=TEXT,
            parent_id=SAID,
        ),
        indent=2,
    ),
    Tool(
        "get_account",
        "get",
        "Account",
        "Get a QuickBooks account by ID.",
        "Account found:",
        "Error getting account: ",
        taking("id", id=about(SAID, "The account's ID")),
        indent=2,
    ),
    Tool(
        "update_account",
        "update",
        "Account",
        "Update an account of the QuickBooks chart of accounts.",
        "Account updated successfully:",
        "Error updating account: ",
        taking(
            "account_id patch",
            account_id=SAID,
            patch={"type": "object", "additionalProperties": ANY},
        ),
        indent=2,
    ),
    Tool(
        "search_accounts",
        "search",
        "Account",
        "Search the QuickBooks chart of accounts by criteria.",
        "Found {n} accounts:",
        "Error searching accounts: ",
        taking(criteria=ANY),
    ),
    Tool(
        "get_term",
        "get",
        "Term",
        "Get a QuickBooks payment term by ID.",
        None,
        "Error: ",
        taking("id", id=about(SAID, "The term's ID")),
        indent=2,
    ),
    Tool(
        "search_terms",
        "search",
        "Term",
        "Search QuickBooks payment terms.",
        "Found {n} terms:",
        "Error: ",
        taking(
            name=about(TEXT, "The term's name"),
            active=about(FLAG, "Whether it is active"),
            limit=about(NUMBER, "The most to return"),
        ),
        indent=2,
        listed="list",
    ),
    Tool(
        "create_invoice",
        "create",
        "Invoice",
        "Create a QuickBooks invoice.",
        "Invoice created successfully:",
        "Error creating invoice: ",
        taking(
            "customer_ref line_items",
            customer_ref=SAID,
            line_items={**many(INVOICE_LINE), "minItems": 1},
            doc_number=TEXT,
            txn_date=TEXT,
            linked_txn=many(LINKED),
            global_tax_calculation=about(
                one_of("TaxExcluded", "TaxInclusive", "NotApplicable"),
                "Outside the US: whether prices include tax",
            ),
            customer_memo=about(
                SAID, "The message to the customer on the invoice"
            ),
            sales_term_ref=about(
                SAID, "The payment term's ID; the customer's when left out"
            ),
            bill_email=about(
                SAID, "The address to bill; the customer's when left out"
            ),
        ),
        indent=2,
    ),
    Tool(
        "read_invoice",
        "get",
        "Invoice",
        "Read a QuickBooks invoice by ID.",
        "Invoice details for ID {id}:",
        "Error reading invoice {id}: ",
        taking("invoice_id", invoice_id=SAID),
        indent=2,
    ),
    Tool(
        "update_invoice",
        "update",
        "Invoice",
        "Update a QuickBooks invoice by ID; the patch is what changes.",
        "Invoice updated successfully:",
        "Error updating invoice: ",
        taking(
            "invoice_id patch",
            invoice_id=SAID,
            patch={"type": "object", "additionalProperties": ANY},
        ),
        indent=2,
    ),
    Tool(
        "delete_invoice",
        "delete",
        "Invoice",
        "Delete a QuickBooks invoice.",
        "Invoice deleted (voided):",
        "Error deleting invoice: ",
        taking(idOrEntity=ANY),
    ),
    Tool(
        "search_invoices",
        "search",
        "Invoice",
        "Search QuickBooks invoices by criteria, as node-quickbooks takes "
        "them.",
        "Found {n} invoices",
        "Error searching invoices: ",
        taking(criteria=ANY),
    ),
    Tool(
        "create-bill",
        "create",
        "Bill",
        "Create a QuickBooks bill.",
        None,
        "Error creating bill: ",
        taking(
            "bill",
            bill=fields(
                "Line VendorRef",
                extra=True,
                Line=many(BILL_LINE),
                VendorRef=REF,
                TxnDate=TEXT,
                DueDate=TEXT,
                DocNumber=TEXT,
                PrivateNote=TEXT,
                APAccountRef=REF,
                Balance=NUMBER,
                TotalAmt=NUMBER,
            ),
        ),
    ),
    Tool(
        "get-bill",
        "get",
        "Bill",
        "Get a QuickBooks bill by ID.",
        None,
        "Error getting bill: ",
        taking("id", id=TEXT),
    ),
    Tool(
        "update-bill",
        "update",
        "Bill",
        "Update a QuickBooks bill: its Id and only what changes. A line with "
        "the Id of one of the bill's changes that line, one without is "
        "added, and the rest stay. SyncToken may be left out.",
        None,
        "Error updating bill: ",
        taking(
            "bill",
            bill=fields(
                "Id",
                extra=True,
                Id=TEXT,
                SyncToken=TEXT,
                DocNumber=TEXT,
                Line=many(CHANGED_LINE),
                VendorRef=REF,
                DueDate=TEXT,
                TxnDate=TEXT,
                PrivateNote=TEXT,
                Balance=NUMBER,
                TotalAmt=NUMBER,
            ),
        ),
    ),
    Tool(
        "delete-bill",
        "delete",
        "Bill",
        "Delete a QuickBooks bill.",
        None,
        "Error deleting bill: ",
        taking("bill", bill=fields("Id SyncToken", Id=TEXT, SyncToken=TEXT)),
    ),
    Tool(
        "search_bills",
        "search",
        "Bill",
        "Search QuickBooks bills.",
        "Found {n} bills:",
        "Error searching bills: ",
        taking(
            **searched(
                "Bill",
                "Id",
                "SyncToken",
                "MetaData.CreateTime",
                "MetaData.LastUpdatedTime",
                "TxnDate",
                "DueDate",
                "Balance",
                "TotalAmt",
                "VendorRef",
                "APAccountRef",
                "DocNumber",
                "PrivateNote",
                "ExchangeRate",
                "DepartmentRef",
                "CurrencyRef",
            )
        ),
        counted=True,
    ),
    Tool(
        "create_payment",
        "create",
        "Payment",
        "Record a payment from a customer in QuickBooks.",
        "Payment created successfully:",
        "Error creating payment: ",
        taking(
            "customer_ref total_amt",
            customer_ref=about(SAID, "The customer's ID"),
            total_amt=about(
                {"type": "number", "exclusiveMinimum": 0}, "What they paid"
            ),
            payment_method_ref=about(TEXT, "The payment method's ID"),
            deposit_to_account_ref=about(TEXT, "The account it goes into"),
            txn_date=about(TEXT, "The day, as YYYY-MM-DD"),
            private_note=about(TEXT, "A note the customer doesn't see"),
            payment_ref_num=about(
                TEXT, "The payment's own number, such as a transfer's"
            ),
            currency_ref=about(
                TEXT, "The currency, in a company with more than one"
            ),
            exchange_rate=about(
                {"type": "number", "exclusiveMinimum": 0},
                "Home currency for one of currency_ref",
            ),
            line=about(
                many(
                    fields(
                        "amount linked_txn",
                        amount=about(NUMBER, "What goes to the transaction"),
                        linked_txn=about(
                            many(
                                fields(
                                    "txn_id txn_type",
                                    txn_id=about(TEXT, "The transaction's ID"),
                                    txn_type=about(
                                        TEXT, "Its type, such as Invoice"
                                    ),
                                )
                            ),
                            "The transaction it pays",
                        ),
                    )
                ),
                "The invoices it pays",
            ),
        ),
        indent=2,
    ),
    Tool(
        "get_payment",
        "get",
        "Payment",
        "Get a QuickBooks payment by ID.",
        "Payment found:",
        "Error getting payment: ",
        taking("id", id=about(SAID, "The payment's ID")),
        indent=2,
    ),
    Tool(
        "update_payment",
        "update",
        "Payment",
        "Update a QuickBooks payment.",
        "Payment updated successfully:",
        "Error updating payment: ",
        taking(
            "id sync_token",
            id=about(SAID, "The payment's ID"),
            sync_token=about(SAID, "The version the change is made from"),
            customer_ref=about(TEXT, "The customer's ID"),
            total_amt=about(NUMBER, "What they paid"),
            payment_method_ref=about(TEXT, "The payment method's ID"),
            private_note=about(TEXT, "A note the customer doesn't see"),
        ),
        indent=2,
    ),
    Tool(
        "delete_payment",
        "delete",
        "Payment",
        "Delete a QuickBooks payment.",
        "Payment deleted:",
        "Error deleting payment: ",
        taking(idOrEntity=ANY),
    ),
    Tool(
        "search_payments",
        "search",
        "Payment",
        "Search QuickBooks payments.",
        "Found {n} payment(s):",
        "Error searching payments: ",
        taking(
            customer_ref=about(TEXT, "The customer's ID"),
            txn_date_from=about(TEXT, "The first day, as YYYY-MM-DD"),
            txn_date_to=about(TEXT, "The last day, as YYYY-MM-DD"),
            limit=about(NUMBER, "The most to return"),
        ),
        indent=2,
        listed="list",
    ),
    Tool(
        "create_bill_payment",
        "create",
        "BillPayment",
        "Record a payment of bills in QuickBooks.",
        "Bill payment created:",
        "Error creating bill payment: ",
        taking(billPayment=ANY),
    ),
    Tool(
        "get_bill_payment",
        "get",
        "BillPayment",
        "Get a QuickBooks bill payment by ID.",
        "Bill payment retrieved:",
        "Error getting bill payment: ",
        taking("id", id=TEXT),
    ),
    Tool(
        "update_bill_payment",
        "update",
        "BillPayment",
        "Update a QuickBooks bill payment.",
        "Bill payment updated:",
        "Error updating bill payment: ",
        taking(billPayment=ANY),
    ),
    Tool(
        "delete_bill_payment",
        "delete",
        "BillPayment",
        "Delete a QuickBooks bill payment.",
        "Bill payment deleted:",
        "Error deleting bill payment: ",
        taking(idOrEntity=ANY),
    ),
    Tool(
        "search_bill_payments",
        "search",
        "BillPayment",
        "Search QuickBooks bill payments.",
        "Bill payments found:",
        "Error searching bill payments: ",
        taking(
            criteria=many(ANY),
            asc=TEXT,
            desc=TEXT,
            limit=NUMBER,
            offset=NUMBER,
            count=FLAG,
            fetchAll=FLAG,
        ),
        listed="response",
    ),
    Tool(
        "get_company_info",
        "get",
        "CompanyInfo",
        "Get the company QuickBooks is connected to.",
        None,
        "Error: ",
        taking(company_id=about(TEXT, "Its ID; the connected one's if none")),
        indent=2,
    ),
    Tool(
        "get_preferences",
        "get",
        "Preferences",
        "Get the company's QuickBooks preferences: its accounting method, "
        "what it tracks, and its forms.",
        None,
        "Error: ",
        taking(),
        indent=2,
    ),
    Tool(
        "get_aged_receivables",
        "report",
        "AgedReceivables",
        "Report what customers owe in QuickBooks, by how late it is.",
        "Aged Receivables Report:",
        "Error: ",
        taking(
            report_date=AS_OF,
            customer=about(TEXT, "The one customer to report"),
            **AGING,
        ),
        indent=2,
    ),
    Tool(
        "get_aged_payables",
        "report",
        "AgedPayables",
        "Report what vendors are owed in QuickBooks, by how late it is.",
        "Aged Payables Report:",
        "Error: ",
        taking(
            report_date=AS_OF,
            vendor=about(TEXT, "The one vendor to report"),
            **AGING,
        ),
        indent=2,
    ),
    Tool(
        "get_customer_balance",
        "report",
        "CustomerBalance",
        "Report what each customer owes in QuickBooks.",
        "Customer Balance Report:",
        "Error: ",
        taking(
            report_date=AS_OF,
            customer=about(TEXT, "The one customer to report"),
            summarize_column_by=COLUMNS,
        ),
        indent=2,
    ),
    Tool(
        "get_vendor_balance",
        "report",
        "VendorBalance",
        "Report what each vendor is owed in QuickBooks.",
        "Vendor Balance Report:",
        "Error: ",
        taking(
            report_date=AS_OF,
            vendor=about(TEXT, "The one vendor to report"),
            summarize_column_by=COLUMNS,
        ),
        indent=2,
    ),
    Tool(
        "get_profit_and_loss",
        "report",
        "ProfitAndLoss",
        "Report the company's income and expenses in QuickBooks.",
        "Profit and Loss Report:",
        "Error: ",
        taking(
            **FROM_TO,
            accounting_method=BASIS,
            summarize_column_by=about(
                one_of(*PERIODS, "Classes"), "What each column sums"
            ),
            customer=about(TEXT, "The one customer to report"),
            vendor=about(TEXT, "The one vendor to report"),
            item=about(TEXT, "The one item to report"),
            department=about(TEXT, "The one department to report"),
            **{"class": about(TEXT, "The one class to report")},
        ),
        indent=2,
    ),
    Tool(
        "get_balance_sheet",
        "report",
        "BalanceSheet",
        "Report the company's assets, liabilities and equity in QuickBooks.",
        "Balance Sheet Report:",
        "Error: ",
        taking(
            **FROM_TO, accounting_method=BASIS, summarize_column_by=COLUMNS
        ),
        indent=2,
    ),
    Tool(
        "get_general_ledger",
        "report",
        "GeneralLedger",
        "Report every posting to each QuickBooks account.",
        "General Ledger Report:",
        "Error: ",
        taking(
            **FROM_TO,
            accounting_method=BASIS,
            account=about(TEXT, "The one account to report"),
            source_account=about(TEXT, "The same, by its other name"),
            sort_by=about(TEXT, "The field to sort by"),
        ),
        indent=2,
    ),
    Tool(
        "get_vendor_expenses",
        "report",
        "VendorExpenses",
        "Report what the company spent with each QuickBooks vendor.",
        "Vendor Expenses Report:",
        "Error: ",
        taking(
            **FROM_TO,
            vendor=about(TEXT, "The one vendor to report"),
            summarize_column_by=COLUMNS,
            accounting_method=BASIS,
        ),
        indent=2,
    ),
)

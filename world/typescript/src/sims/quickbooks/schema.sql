-- Schema for the QuickBooks Online sim (world/typescript/src/sims/quickbooks/, fixtures/quickbooks/v1/).
-- One tenant is one company. A world states companies.jsonl and records.jsonl;
-- the sim builds the other two tables from them, and every balance and report
-- is a sum over those two.

-- timeZone is the zone dates and times are written in. lastInvoice is the last
-- number of digits an invoice was given, even if that invoice is gone; the
-- newest invoice's unless stated.
CREATE TABLE "QuickBooksCompany" (
  "tenant" TEXT NOT NULL,
  "realmId" TEXT NOT NULL,
  "timeZone" TEXT NOT NULL DEFAULT 'America/Los_Angeles',
  "lastInvoice" TEXT NOT NULL DEFAULT '',
  PRIMARY KEY ("tenant")
);

-- kind is the API's name of the entity: Account, Bill, BillPayment,
-- CompanyInfo, Customer, Invoice, Item, JournalEntry, Payment, Preferences,
-- Purchase, Term or Vendor. data is its fields as the API takes them, without
-- what QuickBooks works out itself (balances, totals, linked transactions).
CREATE TABLE "QuickBooksRecord" (
  "tenant" TEXT NOT NULL,
  "kind" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "syncToken" INTEGER NOT NULL DEFAULT 0,
  "createdAt" TEXT NOT NULL,
  "updatedAt" TEXT NOT NULL,
  "data" TEXT NOT NULL,
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "kind", "id")
);

-- Built by the sim. One debit (cents above zero) or credit (below) of a
-- transaction, which add up to zero; line 0 is the transaction's own account.
CREATE TABLE "QuickBooksPosting" (
  "tenant" TEXT NOT NULL,
  "txnKind" TEXT NOT NULL,
  "txnId" TEXT NOT NULL,
  "line" INTEGER NOT NULL,
  "date" TEXT NOT NULL,
  "accountId" TEXT NOT NULL,
  "cents" INTEGER NOT NULL,
  "nameKind" TEXT NOT NULL DEFAULT '',
  "nameId" TEXT NOT NULL DEFAULT '',
  "memo" TEXT NOT NULL DEFAULT '',
  PRIMARY KEY ("tenant", "txnKind", "txnId", "line")
);

-- Built by the sim. How much of an invoice or bill one payment settles.
CREATE TABLE "QuickBooksApplied" (
  "tenant" TEXT NOT NULL,
  "payKind" TEXT NOT NULL,
  "payId" TEXT NOT NULL,
  "txnKind" TEXT NOT NULL,
  "txnId" TEXT NOT NULL,
  "cents" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "payKind", "payId", "txnKind", "txnId")
);

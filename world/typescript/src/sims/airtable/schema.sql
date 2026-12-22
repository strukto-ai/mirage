-- Schema for the Airtable sim (world/typescript/src/sims/airtable/). The vendor returns
-- bases, tables, fields, views and records in a caller-visible order that the
-- fixture fixes and writes append to, so every listable table carries an
-- explicit `seq` and is read back ORDER BY seq: a read with no order does
-- not read back insertion order.
--
-- A record's cells are ONE JSON object per record (`fields`), keyed by field
-- NAME in the fixture and rewritten to field ID by afterSeed, which is also
-- where every fixture cell is validated against its field's type. Storing by
-- id is what the vendor does; it keeps a cell attached to its field whatever
-- the field is called, and it is the key both returnFieldsByFieldId and the
-- computed fields (lookups, counts, formulas) read.
--
-- Field options, view sorts and a token's base grant are JSON too, written by
-- the generic seeder straight from the fixture. A view's `filter` is a formula
-- in the same subset filterByFormula accepts; it and `sort` are the sim's own
-- columns, because the real API never shows a view's filter or order, only
-- applies them.
--
-- Every table carries `tenant` in its key (tenantKind 'pk-column'), although
-- callers isolate by RUN (`/_run/<id>`, one SQLite file each), not by tenant:
-- the column is what buys a scoped /reset and the engine's seeded-template copy
-- for a fresh run.

-- One row per tenant: the knobs a fixture sets for the whole world. pageCap is
-- the server-side ceiling on records (and comments) per page, below the API's
-- own 100, so a small fixture still spans several pages.
CREATE TABLE "AirtableMeta" (
  "tenant" TEXT NOT NULL PRIMARY KEY,
  "pageCap" INTEGER NOT NULL DEFAULT 100
);

CREATE TABLE "AirtableUser" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "email" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "id")
);

-- `bases` is a JSON list of the base ids the token may reach, or null for
-- every base. A base outside it answers exactly like one that does not exist.
CREATE TABLE "AirtableToken" (
  "tenant" TEXT NOT NULL,
  "token" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "bases" TEXT,
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "token")
);

CREATE TABLE "AirtableBase" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "permissionLevel" TEXT NOT NULL DEFAULT 'create',
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "id")
);

-- autoNumberNext is the table's high-water mark: an autoNumber is never
-- reused, even after the record holding the highest one is deleted.
CREATE TABLE "AirtableTable" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "baseId" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "description" TEXT,
  "primaryFieldId" TEXT NOT NULL,
  "autoNumberNext" INTEGER NOT NULL DEFAULT 1,
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "id"),
  CONSTRAINT "tables" FOREIGN KEY ("tenant", "baseId") REFERENCES "AirtableBase" ("tenant", "id")
);
CREATE INDEX "AirtableTable_tenant_baseId_idx" ON "AirtableTable" ("tenant", "baseId");

CREATE TABLE "AirtableField" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "tableId" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "type" TEXT NOT NULL,
  "description" TEXT,
  "options" TEXT,
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "id"),
  CONSTRAINT "fields" FOREIGN KEY ("tenant", "tableId") REFERENCES "AirtableTable" ("tenant", "id")
);
CREATE INDEX "AirtableField_tenant_tableId_idx" ON "AirtableField" ("tenant", "tableId");

CREATE TABLE "AirtableView" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "tableId" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "type" TEXT NOT NULL DEFAULT 'grid',
  "filter" TEXT,
  "sort" TEXT,
  "visibleFieldIds" TEXT,
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "id"),
  CONSTRAINT "views" FOREIGN KEY ("tenant", "tableId") REFERENCES "AirtableTable" ("tenant", "id")
);
CREATE INDEX "AirtableView_tenant_tableId_idx" ON "AirtableView" ("tenant", "tableId");

-- createdTime, modifiedTime and autoNumber are the record's own facts, which
-- the createdTime, lastModifiedTime and autoNumber FIELDS render; a fixture
-- that omits the last two gets createdTime and seq + 1 from afterSeed.
CREATE TABLE "AirtableRecord" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "tableId" TEXT NOT NULL,
  "createdTime" TEXT NOT NULL,
  "modifiedTime" TEXT,
  "autoNumber" INTEGER,
  "fields" TEXT NOT NULL DEFAULT '{}',
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "id"),
  CONSTRAINT "records" FOREIGN KEY ("tenant", "tableId") REFERENCES "AirtableTable" ("tenant", "id")
);
CREATE INDEX "AirtableRecord_tenant_tableId_idx" ON "AirtableRecord" ("tenant", "tableId");

CREATE TABLE "AirtableComment" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "recordId" TEXT NOT NULL,
  "authorId" TEXT NOT NULL,
  "text" TEXT NOT NULL,
  "parentCommentId" TEXT,
  "createdTime" TEXT NOT NULL,
  "lastUpdatedTime" TEXT,
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "id"),
  CONSTRAINT "comments" FOREIGN KEY ("tenant", "recordId") REFERENCES "AirtableRecord" ("tenant", "id")
);
CREATE INDEX "AirtableComment_tenant_recordId_idx" ON "AirtableComment" ("tenant", "recordId");

-- A listing that ran past one page, which its `offset` goes on with: the ids it
-- held in order, after the first request's view, filter, sort and maxRecords,
-- and the field ids that request asked for (null for every field).
CREATE TABLE "AirtableIterator" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "tableId" TEXT NOT NULL,
  "recordIds" TEXT NOT NULL,
  "fieldIds" TEXT,
  PRIMARY KEY ("tenant", "id")
);

-- A base's webhooks. The sim never sends a notification: a caller reads what
-- each webhook saw from its payloads, as it would after Airtable's ping.
-- `spec` is the specification as created, kept and echoed, never applied.
CREATE TABLE "AirtableWebhook" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "baseId" TEXT NOT NULL,
  "spec" TEXT NOT NULL,
  "url" TEXT,
  "expirationTime" TEXT NOT NULL,
  -- The number of the webhook's last payload, 0 before its first. A payload
  -- that expires leaves it, as on Airtable, so a cursor never names two
  -- payloads and a reader that fell behind is told it skipped some.
  "lastCursor" INTEGER NOT NULL DEFAULT 0,
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "id")
);
CREATE INDEX "AirtableWebhook_tenant_baseId_idx" ON "AirtableWebhook" ("tenant", "baseId");

-- What one webhook saw, one row per payload. `cursor` counts from 1 per
-- webhook, and `transaction` is the base's own count of writes, which every
-- webhook on the base shares.
CREATE TABLE "AirtableWebhookPayload" (
  "tenant" TEXT NOT NULL,
  "webhookId" TEXT NOT NULL,
  "cursor" INTEGER NOT NULL,
  "transaction" INTEGER NOT NULL,
  "body" TEXT NOT NULL,
  PRIMARY KEY ("tenant", "webhookId", "cursor")
);

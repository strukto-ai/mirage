-- ========= Copyright 2026 @ Strukto.AI All Rights Reserved. =========
-- Licensed under the Apache License, Version 2.0 (the "License");
-- you may not use this file except in compliance with the License.
-- You may obtain a copy of the License at
--
--     http://www.apache.org/licenses/LICENSE-2.0
--
-- Unless required by applicable law or agreed to in writing, software
-- distributed under the License is distributed on an "AS IS" BASIS,
-- WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
-- See the License for the specific language governing permissions and
-- limitations under the License.
-- ========= Copyright 2026 @ Strukto.AI All Rights Reserved. =========

-- gws's store. Five rules the sim's behaviour forces on this schema, each of
-- which a naive translation gets wrong:
--
--  1. Meta is a singleton per (run file, tenant), so it is keyed by tenant
--     alone.
--  2. DriveParent must NOT cascade. deleteTree decides in memory what a
--     delete removes, and the flush removes or replaces the affected edges; a
--     cascade from Drive would be a second opinion the world never asked for.
--  3. A parent id need not be a row: `root` is My Drive's alias and never a
--     DriveFile. No foreign key is enforced, which is what keeps that a
--     stored edge rather than a refused insert. Every other parent names a folder,
--     because drive/parents.ts refuses the rest before anything is stored.
--  4. An item has exactly one parent, as live Drive enforces: a second one is
--     refused and an added one replaces the old. DriveParent keeps its
--     surrogate pk all the same, since `seq` alone orders the edges.
--  5. A second messages.trash on one message appends TRASH again, so
--     MessageLabel carries a surrogate pk and NO unique index on
--     (messageId, labelId) either.
--
-- Ordering: a read with no order does not read back insertion order, so every
-- listable table carries `seq` and every caller-visible read must ORDER BY it.
--
-- Every table carries `tenant`, and that is a hard requirement rather than a
-- convention: clearTenants refuses a scoped /reset on a schema with even one
-- untenanted table, because rows every tenant shares would survive one
-- tenant's reset and its next seed would read the previous run's state.

-- gws's clock, persisted rather than held in memory like the engine's. It has to
-- be: a fresh run is served by COPYING an already-seeded template file, and
-- the seed advances the clock once per timestamped row. An in-memory clock
-- would restart at the epoch in the copy while the copied rows already carry
-- later stamps, so the next created file would claim a time before a file that
-- already exists. Same argument as Counter below, one field over.
--
-- `ticks` is the count, not the time: nowMs() is epochMs + ticks * TICK_MS,
-- which keeps the arithmetic identical to the engine's Clock and makes the stored
-- value the thing that actually has to survive.
--
-- See rule 1 above for why the key is the tenant and not a literal 1.
CREATE TABLE "Meta" (
  "tenant" TEXT NOT NULL PRIMARY KEY,
  "epochMs" BIGINT NOT NULL,
  "ticks" INTEGER NOT NULL DEFAULT 0
);

-- One counter per (tenant, kind): gws mints per-kind, so a new Doc does not
-- advance the next file id. A row rather than the engine's in-memory Minter for
-- the reason Meta gives: a run served from a seeded template copy starts with
-- the template's rows and would otherwise mint `f0001` a second time.
CREATE TABLE "Counter" (
  "tenant" TEXT NOT NULL,
  "kind" TEXT NOT NULL,
  "n" INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY ("tenant", "kind")
);

CREATE TABLE "Drive" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "seq" INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY ("tenant", "id")
);

CREATE TABLE "DriveFile" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "mimeType" TEXT NOT NULL,
  "trashed" BOOLEAN NOT NULL DEFAULT false,
  "starred" BOOLEAN NOT NULL DEFAULT false,
  "createdTime" TEXT NOT NULL,
  "modifiedTime" TEXT NOT NULL,
  -- Drive's change count and the name the content arrived under (empty for
  -- the item's own name), which files.get reports as version and
  -- originalFilename.
  "version" INTEGER NOT NULL DEFAULT 1,
  "originalFilename" TEXT NOT NULL DEFAULT '',
  "description" TEXT NOT NULL DEFAULT '',
  -- Who changed it last; null for the world's own account.
  "modifiedBy" TEXT,
  "content" BLOB NOT NULL DEFAULT X'',
  "driveId" TEXT,
  "seq" INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY ("tenant", "id"),
  CONSTRAINT "files" FOREIGN KEY ("tenant", "driveId") REFERENCES "Drive" ("tenant", "id")
);
CREATE INDEX "DriveFile_tenant_driveId_idx" ON "DriveFile" ("tenant", "driveId");
CREATE INDEX "DriveFile_tenant_mimeType_idx" ON "DriveFile" ("tenant", "mimeType");

-- A folder has many files and a file has one parent, and neither side owns
-- the other. See rules 2, 3 and 4: no cascade, no foreign key, one parent.
-- Each Drive file a request made, changed or removed, in order, so
-- changes.list can name what changed after a page token. A row per change
-- rather than a column on DriveFile, since a removed file has no row left.
CREATE TABLE "DriveChange" (
  "tenant" TEXT NOT NULL,
  "seq" INTEGER NOT NULL,
  "fileId" TEXT NOT NULL,
  -- When the change happened, which changes.list reports as its time.
  "time" TEXT NOT NULL DEFAULT '',
  -- Who could read a removed file as it went, its permissions and its
  -- folders' as JSON; "" for a change shown to whoever sees the file.
  "audience" TEXT NOT NULL DEFAULT '',
  PRIMARY KEY ("tenant", "seq")
);

-- Each person with a mailbox of their own, by address: mail sent to it lands
-- there, and a key naming the person opens it. The world's own account (its
-- primary calendar's) has one with no row. A person's mailbox has Gmail's
-- system labels built in, so only its user labels are rows.
CREATE TABLE "GmailUser" (
  "tenant" TEXT NOT NULL,
  "email" TEXT NOT NULL,
  PRIMARY KEY ("tenant", "email")
);

-- The sim's own record of each change a request made to the mailbox, not a
-- Gmail resource: Gmail keeps its change feed to itself and shows it only
-- through users.history.list and the historyId it hands out. Kept in order,
-- so history.list can name what changed after a history id: a message added
-- or deleted, or labels added to or removed from one (`labelIds`
-- comma-joined). The history id is this table's seq, a counter where Gmail's
-- is opaque. A row per change, as for DriveChange, since a deleted message
-- has no row left.
CREATE TABLE "GmailChange" (
  "tenant" TEXT NOT NULL,
  "seq" INTEGER NOT NULL,
  "kind" TEXT NOT NULL,
  "messageId" TEXT NOT NULL,
  "threadId" TEXT NOT NULL,
  "labelIds" TEXT NOT NULL DEFAULT '',
  -- The GmailUser whose mailbox changed; null for the world's own account.
  "mailbox" TEXT,
  PRIMARY KEY ("tenant", "seq")
);

-- The sim's own record of each event a request made, changed or deleted, not
-- a Calendar resource: Calendar shows its change feed only through
-- events.list asked with a syncToken, which names each event changed since
-- (a deleted one `cancelled`) and hands out the next token. Kept in order for
-- that listing. The token is this table's seq, a counter where Calendar's is
-- opaque, and it never expires: a test that wants Calendar's 410
-- fullSyncRequired arms it.
CREATE TABLE "CalendarChange" (
  "tenant" TEXT NOT NULL,
  "seq" INTEGER NOT NULL,
  "calendarId" TEXT NOT NULL,
  "eventId" TEXT NOT NULL,
  PRIMARY KEY ("tenant", "seq")
);

CREATE TABLE "DriveParent" (
  "pk" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  "tenant" TEXT NOT NULL,
  "childId" TEXT NOT NULL,
  "parentId" TEXT NOT NULL,
  "seq" INTEGER NOT NULL DEFAULT 0,
  CONSTRAINT "parents" FOREIGN KEY ("tenant", "childId") REFERENCES "DriveFile" ("tenant", "id"),
  CONSTRAINT "children" FOREIGN KEY ("tenant", "parentId") REFERENCES "DriveFile" ("tenant", "id")
);
CREATE INDEX "DriveParent_tenant_childId_idx" ON "DriveParent" ("tenant", "childId");
CREATE INDEX "DriveParent_tenant_parentId_idx" ON "DriveParent" ("tenant", "parentId");

CREATE TABLE "Revision" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "fileId" TEXT NOT NULL,
  "modifiedTime" TEXT NOT NULL,
  "md5Checksum" TEXT NOT NULL,
  "mimeType" TEXT NOT NULL DEFAULT '',
  "originalFilename" TEXT NOT NULL DEFAULT '',
  "content" BLOB NOT NULL,
  "seq" INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY ("tenant", "id"),
  CONSTRAINT "revisions" FOREIGN KEY ("tenant", "fileId") REFERENCES "DriveFile" ("tenant", "id")
);
CREATE INDEX "Revision_tenant_fileId_idx" ON "Revision" ("tenant", "fileId");

CREATE TABLE "Permission" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "fileId" TEXT NOT NULL,
  "role" TEXT NOT NULL,
  "type" TEXT NOT NULL,
  "emailAddress" TEXT,
  "domain" TEXT,
  "seq" INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY ("tenant", "id"),
  CONSTRAINT "permissions" FOREIGN KEY ("tenant", "fileId") REFERENCES "DriveFile" ("tenant", "id")
);
CREATE INDEX "Permission_tenant_fileId_idx" ON "Permission" ("tenant", "fileId");

-- A resumable upload is several requests: one opens the session with the
-- file's metadata, PUTs to the session carry the bytes in order, and only the
-- last one makes or changes the file, so the bytes sent so far live here
-- between them. `fileId` is the file an update session changes, null for one
-- that makes a file; `metadata` is the opening request's body as JSON, and
-- `mimeType` the media type it declared (X-Upload-Content-Type). `viewer` is
-- who opened it in a world several people share, null otherwise, and the only
-- one its PUTs answer: Google's session URI cannot be guessed, and the sim's
-- counted ids can. `total` is the file's length once the opening request
-- (X-Upload-Content-Length) or a range has named it, null until then. No
-- foreign key: a file removed mid-session leaves a session whose last PUT is
-- a 404.
CREATE TABLE "DriveUpload" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "fileId" TEXT,
  "viewer" TEXT,
  "total" INTEGER,
  "metadata" TEXT NOT NULL DEFAULT '{}',
  "mimeType" TEXT NOT NULL DEFAULT '',
  "content" BLOB NOT NULL DEFAULT X'',
  "seq" INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY ("tenant", "id")
);

-- A Doc's flat text is authoritative; the Document body JSON is rebuilt from
-- it on read, so there is no paragraph table.
CREATE TABLE "Doc" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "title" TEXT NOT NULL,
  -- How many batches and uploads it has had: its revisionId is rev-<revision>, which
  -- a batch's writeControl.requiredRevisionId must name.
  "revision" INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY ("tenant", "id"),
  CONSTRAINT "doc" FOREIGN KEY ("tenant", "id") REFERENCES "DriveFile" ("tenant", "id")
);

-- A document's text lives on its tabs, never on the document: the Docs API
-- stopped reporting a single body the moment tabs shipped, and a `Doc.text`
-- beside these rows would be a second place to look for the same string.
--
-- Stored FLAT with a parent pointer, which is how the API itself reports
-- nesting (TabProperties.parentTabId), and reassembled into the childTabs
-- tree on load.
CREATE TABLE "DocTab" (
  "tenant" TEXT NOT NULL,
  "documentId" TEXT NOT NULL,
  "tabId" TEXT NOT NULL,
  "title" TEXT NOT NULL,
  "text" TEXT NOT NULL DEFAULT '',
  -- JSON [{length, style}], from the start of the text; what it does not reach is plain.
  "styles" TEXT NOT NULL DEFAULT '[]',
  "parentTabId" TEXT,
  "seq" INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY ("tenant", "documentId", "tabId"),
  CONSTRAINT "tabs" FOREIGN KEY ("tenant", "documentId") REFERENCES "Doc" ("tenant", "id")
);
CREATE INDEX "DocTab_tenant_documentId_idx" ON "DocTab" ("tenant", "documentId");

CREATE TABLE "Spreadsheet" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "title" TEXT NOT NULL,
  "nextSheetId" INTEGER NOT NULL DEFAULT 1,
  "properties" TEXT NOT NULL DEFAULT '{}',
  PRIMARY KEY ("tenant", "id"),
  CONSTRAINT "spreadsheet" FOREIGN KEY ("tenant", "id") REFERENCES "DriveFile" ("tenant", "id")
);

-- `rows`/`cols` are the DECLARED grid, which is independent of what has been
-- written: a new tab reports 1000 rows holding nothing. `seq` is the tab
-- order inside the spreadsheet, which duplicateSheet's insertSheetIndex
-- rewrites. The JSON columns hold what the Sheets API reports on a Sheet in
-- its own wire shape: the DimensionProperties set per row and column, keyed
-- by index, and the banded ranges, basic filter and conditional format rules,
-- each GridRange stored without the sheetId the tab already is. `properties`
-- here and on Spreadsheet is what is left of its properties message, holding
-- only what is not at its default.
--
-- Keyed by its own (spreadsheet, sheetId) rather than by a surrogate pk so
-- that SheetCell can name its tab in columns the writer already holds. A
-- surrogate would have to be read back from each insert before its cells could
-- reference it, which is the one thing that would stop the whole flush being
-- batched.
CREATE TABLE "SheetTab" (
  "tenant" TEXT NOT NULL,
  "spreadsheetId" TEXT NOT NULL,
  "sheetId" INTEGER NOT NULL,
  "title" TEXT NOT NULL,
  "rows" INTEGER NOT NULL DEFAULT 1000,
  "cols" INTEGER NOT NULL DEFAULT 26,
  "rowMeta" TEXT NOT NULL DEFAULT '{}',
  "columnMeta" TEXT NOT NULL DEFAULT '{}',
  "bandedRanges" TEXT NOT NULL DEFAULT '[]',
  "basicFilter" TEXT,
  "conditionalFormats" TEXT NOT NULL DEFAULT '[]',
  "properties" TEXT NOT NULL DEFAULT '{}',
  "seq" INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY ("tenant", "spreadsheetId", "sheetId"),
  CONSTRAINT "tabs" FOREIGN KEY ("tenant", "spreadsheetId") REFERENCES "Spreadsheet" ("tenant", "id")
);
CREATE INDEX "SheetTab_tenant_spreadsheetId_idx" ON "SheetTab" ("tenant", "spreadsheetId");

-- The sparse cell map, one row per cell holding a value or anything else a
-- caller wrote to it: `text` is the value (null when it has none) and `props`
-- the rest of its CellData, its format among them. The coordinate IS the map
-- key, so it is the id; a second write to one cell overwrites.
CREATE TABLE "SheetCell" (
  "tenant" TEXT NOT NULL,
  "spreadsheetId" TEXT NOT NULL,
  "sheetId" INTEGER NOT NULL,
  "row" INTEGER NOT NULL,
  "col" INTEGER NOT NULL,
  "text" TEXT,
  "props" TEXT NOT NULL DEFAULT '{}',
  PRIMARY KEY ("tenant", "spreadsheetId", "sheetId", "row", "col"),
  CONSTRAINT "cells" FOREIGN KEY ("tenant", "spreadsheetId", "sheetId") REFERENCES "SheetTab" ("tenant", "spreadsheetId", "sheetId")
);
CREATE INDEX "SheetCell_tenant_spreadsheetId_sheetId_idx" ON "SheetCell" ("tenant", "spreadsheetId", "sheetId");

CREATE TABLE "Presentation" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "title" TEXT NOT NULL,
  PRIMARY KEY ("tenant", "id"),
  CONSTRAINT "presentation" FOREIGN KEY ("tenant", "id") REFERENCES "DriveFile" ("tenant", "id")
);

-- Object ids are unique across a WHOLE presentation, which is why
-- duplicateObject re-keys every copied element and why both tables here are
-- keyed by (presentation, objectId) rather than by a surrogate pk.
CREATE TABLE "Slide" (
  "tenant" TEXT NOT NULL,
  "presentationId" TEXT NOT NULL,
  "objectId" TEXT NOT NULL,
  "seq" INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY ("tenant", "presentationId", "objectId"),
  CONSTRAINT "slides" FOREIGN KEY ("tenant", "presentationId") REFERENCES "Presentation" ("tenant", "id")
);
CREATE INDEX "Slide_tenant_presentationId_idx" ON "Slide" ("tenant", "presentationId");

CREATE TABLE "SlideElement" (
  "tenant" TEXT NOT NULL,
  "presentationId" TEXT NOT NULL,
  "objectId" TEXT NOT NULL,
  "slideObjectId" TEXT NOT NULL,
  "text" TEXT NOT NULL DEFAULT '',
  "seq" INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY ("tenant", "presentationId", "objectId"),
  CONSTRAINT "elements" FOREIGN KEY ("tenant", "presentationId", "slideObjectId") REFERENCES "Slide" ("tenant", "presentationId", "objectId")
);
CREATE INDEX "SlideElement_tenant_presentationId_slideObjectId_idx" ON "SlideElement" ("tenant", "presentationId", "slideObjectId");

CREATE TABLE "Label" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "type" TEXT NOT NULL,
  -- The GmailUser it is a label of; null for the world's own account.
  "mailbox" TEXT,
  "seq" INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY ("tenant", "id")
);

-- One mailbox's copy of a mail: each recipient's is a row of its own, with
-- its own id. A draft is in its message's mailbox.
CREATE TABLE "Message" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "threadId" TEXT NOT NULL,
  "internalDate" BIGINT NOT NULL,
  "bodyText" TEXT NOT NULL DEFAULT '',
  -- The GmailUser whose mailbox holds it; null for the world's own account.
  "mailbox" TEXT,
  "seq" INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY ("tenant", "id")
);
CREATE INDEX "Message_tenant_threadId_idx" ON "Message" ("tenant", "threadId");

-- Order matters (From, To, Cc, Subject, Date, ...) and a header may repeat,
-- so this is a list with a seq, not a map.
CREATE TABLE "MessageHeader" (
  "pk" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  "tenant" TEXT NOT NULL,
  "messageId" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "value" TEXT NOT NULL,
  "seq" INTEGER NOT NULL DEFAULT 0,
  CONSTRAINT "headers" FOREIGN KEY ("tenant", "messageId") REFERENCES "Message" ("tenant", "id")
);
CREATE INDEX "MessageHeader_tenant_messageId_idx" ON "MessageHeader" ("tenant", "messageId");

-- See rule 5: a second messages.trash appends TRASH again today, so no
-- unique index on (messageId, labelId).
CREATE TABLE "MessageLabel" (
  "pk" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  "tenant" TEXT NOT NULL,
  "messageId" TEXT NOT NULL,
  "labelId" TEXT NOT NULL,
  "seq" INTEGER NOT NULL DEFAULT 0,
  CONSTRAINT "labels" FOREIGN KEY ("tenant", "messageId") REFERENCES "Message" ("tenant", "id"),
  CONSTRAINT "messages" FOREIGN KEY ("tenant", "labelId") REFERENCES "Label" ("tenant", "id")
);
CREATE INDEX "MessageLabel_tenant_messageId_idx" ON "MessageLabel" ("tenant", "messageId");
CREATE INDEX "MessageLabel_tenant_labelId_idx" ON "MessageLabel" ("tenant", "labelId");

CREATE TABLE "Attachment" (
  "tenant" TEXT NOT NULL,
  "attachmentId" TEXT NOT NULL,
  "messageId" TEXT NOT NULL,
  "filename" TEXT NOT NULL,
  "mimeType" TEXT NOT NULL,
  "data" BLOB NOT NULL,
  "seq" INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY ("tenant", "messageId", "attachmentId"),
  CONSTRAINT "attachments" FOREIGN KEY ("tenant", "messageId") REFERENCES "Message" ("tenant", "id")
);

-- A draft holds one DRAFT-labelled message; drafts.update swaps in a new one,
-- as Gmail does, and drafts.send drops the draft.
CREATE TABLE "Draft" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "messageId" TEXT NOT NULL,
  "seq" INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY ("tenant", "id"),
  CONSTRAINT "drafts" FOREIGN KEY ("tenant", "messageId") REFERENCES "Message" ("tenant", "id")
);
CREATE INDEX "Draft_tenant_messageId_idx" ON "Draft" ("tenant", "messageId");

-- A calendar named by a gmailUsers address is that person's own, and one with
-- an `owner` is that person's; any other is the world's own account's. A
-- gmailUsers person with no calendar here has an empty one.
CREATE TABLE "Calendar" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "summary" TEXT NOT NULL,
  "description" TEXT,
  "location" TEXT,
  "timeZone" TEXT NOT NULL,
  -- The address of the person who made it: null for the world's own account,
  -- and for a calendar that is a person's own, whose id is their address.
  "owner" TEXT,
  -- What the world's own account may do on it, unless it is somebody's: there
  -- the rules say.
  "accessRole" TEXT NOT NULL DEFAULT 'owner',
  -- The world's own account's own calendar, which names it: one at most.
  "primary" BOOLEAN NOT NULL DEFAULT false,
  -- Whether that account's list hides it.
  "hidden" BOOLEAN NOT NULL DEFAULT false,
  "seq" INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY ("tenant", "id")
);

-- Who else may do what on a calendar. `scope` is user, group, domain or
-- default, which is everybody and has no `value`; no address is in a group
-- here. A user rule also puts the calendar in that person's list.
CREATE TABLE "CalendarRule" (
  "tenant" TEXT NOT NULL,
  "calendarId" TEXT NOT NULL,
  "scope" TEXT NOT NULL,
  "value" TEXT NOT NULL DEFAULT '',
  "role" TEXT NOT NULL,
  "seq" INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY ("tenant", "calendarId", "scope", "value"),
  CONSTRAINT "rules" FOREIGN KEY ("tenant", "calendarId") REFERENCES "Calendar" ("tenant", "id")
);

-- What a person did to a calendar in their list: put it in, took it out, or
-- set its color and the like (`settings`, JSON).
CREATE TABLE "CalendarListing" (
  "tenant" TEXT NOT NULL,
  "calendarId" TEXT NOT NULL,
  "person" TEXT NOT NULL,
  "listed" BOOLEAN NOT NULL DEFAULT true,
  "settings" TEXT NOT NULL DEFAULT '{}',
  "seq" INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY ("tenant", "calendarId", "person"),
  CONSTRAINT "listings" FOREIGN KEY ("tenant", "calendarId") REFERENCES "Calendar" ("tenant", "id")
);

-- start/end are stored as the three EventTime fields rather than as an
-- instant: an all-day event carries a floating `date` with no zone, and a
-- timed one may name its own zone, so collapsing them to a timestamp loses
-- exactly what the day-bucketing tests exercise. `attendees` is the
-- guests as they came, in JSON. A guest's copy is a row on their calendar whose
-- `details` name the `organizer`, with the id or the `iCalUID` of the event it is of.
CREATE TABLE "Event" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "calendarId" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'confirmed',
  "summary" TEXT,
  "description" TEXT,
  "location" TEXT,
  "startDate" TEXT,
  "startDateTime" TEXT,
  "startTimeZone" TEXT,
  "endDate" TEXT,
  "endDateTime" TEXT,
  "endTimeZone" TEXT,
  "attendees" TEXT,
  -- The other fields a caller set (visibility, reminders, ...), as JSON.
  "details" TEXT NOT NULL DEFAULT '{}',
  "created" TEXT NOT NULL,
  "updated" TEXT NOT NULL,
  "seq" INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY ("tenant", "calendarId", "id"),
  CONSTRAINT "events" FOREIGN KEY ("tenant", "calendarId") REFERENCES "Calendar" ("tenant", "id")
);
CREATE INDEX "Event_tenant_calendarId_idx" ON "Event" ("tenant", "calendarId");

CREATE TABLE "Form" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "title" TEXT NOT NULL,
  "documentTitle" TEXT NOT NULL,
  "description" TEXT,
  "revision" INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY ("tenant", "id"),
  CONSTRAINT "form" FOREIGN KEY ("tenant", "id") REFERENCES "DriveFile" ("tenant", "id")
);

-- `body` is the whole item JSON minus itemId, echoed back verbatim: the
-- Forms API's question model is deep and the sim never reads into it.
--
-- The key carries formId because an itemId is only unique INSIDE a form:
-- newFormItem spreads the raw item over the minted id, so a fixture item
-- carrying its own itemId keeps it, and fixtures/forms/v1.json does exactly
-- that (`serial`, `email`). Two forms seeded from that fixture into one tenant
-- collide on a key of (tenant, itemId).
CREATE TABLE "FormItem" (
  "tenant" TEXT NOT NULL,
  "itemId" TEXT NOT NULL,
  "formId" TEXT NOT NULL,
  "body" TEXT NOT NULL DEFAULT '{}',
  "seq" INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY ("tenant", "formId", "itemId"),
  CONSTRAINT "items" FOREIGN KEY ("tenant", "formId") REFERENCES "Form" ("tenant", "id")
);
CREATE INDEX "FormItem_tenant_formId_idx" ON "FormItem" ("tenant", "formId");

CREATE TABLE "FormResponse" (
  "pk" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  "tenant" TEXT NOT NULL,
  "formId" TEXT NOT NULL,
  "responseId" TEXT NOT NULL,
  "body" TEXT NOT NULL DEFAULT '{}',
  "seq" INTEGER NOT NULL DEFAULT 0,
  CONSTRAINT "responses" FOREIGN KEY ("tenant", "formId") REFERENCES "Form" ("tenant", "id")
);
CREATE INDEX "FormResponse_tenant_formId_idx" ON "FormResponse" ("tenant", "formId");
CREATE UNIQUE INDEX "FormResponse_tenant_formId_responseId_key" ON "FormResponse" ("tenant", "formId", "responseId");

-- `id` is the resource name (`people/c0001`), and `fields` every person field
-- as a caller writes it, read back whole: the sim searches a few of them and
-- answers the rest as they are.
CREATE TABLE "Person" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  -- CONTACT, OTHER_CONTACT, PROFILE (the owner themself, as people/me) or
  -- DOMAIN_PROFILE, the company's directory, which everybody reads.
  "source" TEXT NOT NULL,
  -- The address of the person whose it is; null for the world's own account.
  "owner" TEXT,
  "fields" TEXT NOT NULL DEFAULT '{}',
  "updated" TEXT NOT NULL,
  "seq" INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY ("tenant", "id")
);

CREATE TABLE "ContactGroup" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  -- The address of the person whose it is; null for the world's own account.
  "owner" TEXT,
  "updated" TEXT NOT NULL,
  "seq" INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY ("tenant", "id")
);

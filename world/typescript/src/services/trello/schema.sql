-- Schema for the Trello fake (world/typescript/src/services/trello/). The vendor API returns
-- collections in a caller-visible order that the fixture fixes and writes
-- append to, so every listable table carries an explicit `seq` and is read
-- back ORDER BY seq: a read with no order does not read back insertion order.
--
-- The vendor takes write parameters in the QUERY STRING, not a body.
--
-- A card's members and labels are ordered id lists rather than link tables.
-- The fixture states them as `idMembers` / `labelIds` arrays of ids and the
-- generic seeder writes an array into a scalar column as JSON, so the order
-- the fixture fixes survives without a table whose seq would have to restate
-- it. Both endpoints answer with exactly that list.
--
-- A column the old hand-written seeder defaulted to '' when the fixture
-- omitted it carries DEFAULT '' here, so a sparse fixture renders the empty
-- string instead of failing the whole reset. The set is exactly the old
-- seeder's: workspace displayName and name, board name, list name, card name,
-- comment text. Label name and board-member username/fullName are NOT in it:
-- a fixture has to state them.

-- TrelloMember is the one table no fixture key names. Board membership is
-- stated per board (and the same person appears on two of them), so the
-- global member table an id lookup reads is derived from those rows in
-- afterSeed rather than restated a third time.

CREATE TABLE "TrelloWorkspace" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "displayName" TEXT NOT NULL DEFAULT '',
  "name" TEXT NOT NULL DEFAULT '',
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "id")
);

CREATE TABLE "TrelloBoard" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "workspaceId" TEXT NOT NULL,
  "name" TEXT NOT NULL DEFAULT '',
  "closed" BOOLEAN NOT NULL DEFAULT false,
  "url" TEXT,
  "dateLastActivity" TEXT,
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "id"),
  CONSTRAINT "boards" FOREIGN KEY ("tenant", "workspaceId") REFERENCES "TrelloWorkspace" ("tenant", "id")
);
CREATE INDEX "TrelloBoard_tenant_workspaceId_idx" ON "TrelloBoard" ("tenant", "workspaceId");

-- A link row, so a surrogate pk and not a key of (tenant, id): the same person
-- is a member of two boards and that key would reject the second row.
CREATE TABLE "TrelloBoardMember" (
  "pk" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "boardId" TEXT NOT NULL,
  "username" TEXT NOT NULL,
  "fullName" TEXT NOT NULL,
  "seq" INTEGER NOT NULL,
  CONSTRAINT "members" FOREIGN KEY ("tenant", "boardId") REFERENCES "TrelloBoard" ("tenant", "id")
);
CREATE INDEX "TrelloBoardMember_tenant_boardId_idx" ON "TrelloBoardMember" ("tenant", "boardId");

CREATE TABLE "TrelloMember" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "username" TEXT NOT NULL,
  "fullName" TEXT NOT NULL,
  PRIMARY KEY ("tenant", "id")
);

CREATE TABLE "TrelloLabel" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "boardId" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "color" TEXT,
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "id"),
  CONSTRAINT "labels" FOREIGN KEY ("tenant", "boardId") REFERENCES "TrelloBoard" ("tenant", "id")
);
CREATE INDEX "TrelloLabel_tenant_boardId_idx" ON "TrelloLabel" ("tenant", "boardId");

CREATE TABLE "TrelloList" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "boardId" TEXT NOT NULL,
  "name" TEXT NOT NULL DEFAULT '',
  "closed" BOOLEAN NOT NULL DEFAULT false,
  "pos" INTEGER,
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "id"),
  CONSTRAINT "lists" FOREIGN KEY ("tenant", "boardId") REFERENCES "TrelloBoard" ("tenant", "id")
);
CREATE INDEX "TrelloList_tenant_boardId_idx" ON "TrelloList" ("tenant", "boardId");

CREATE TABLE "TrelloCard" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "listId" TEXT NOT NULL,
  "name" TEXT NOT NULL DEFAULT '',
  "desc" TEXT NOT NULL DEFAULT '',
  "idMembers" TEXT NOT NULL DEFAULT '[]',
  "labelIds" TEXT NOT NULL DEFAULT '[]',
  "due" TEXT,
  "dueComplete" BOOLEAN NOT NULL DEFAULT false,
  "closed" BOOLEAN NOT NULL DEFAULT false,
  "dateLastActivity" TEXT,
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "id"),
  CONSTRAINT "cards" FOREIGN KEY ("tenant", "listId") REFERENCES "TrelloList" ("tenant", "id")
);
CREATE INDEX "TrelloCard_tenant_listId_idx" ON "TrelloCard" ("tenant", "listId");

CREATE TABLE "TrelloComment" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "cardId" TEXT NOT NULL,
  "memberId" TEXT,
  "text" TEXT NOT NULL DEFAULT '',
  "date" TEXT,
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "id"),
  CONSTRAINT "comments" FOREIGN KEY ("tenant", "cardId") REFERENCES "TrelloCard" ("tenant", "id")
);
CREATE INDEX "TrelloComment_tenant_cardId_idx" ON "TrelloComment" ("tenant", "cardId");

-- Schema for the engine selftest sim (world/typescript/src/engine/selftest/). It exists to
-- exercise the engine's generic seeder and tenant mechanism, not to imitate any
-- vendor: a root table, a child of many rows and a child of one, each of
-- which a row of the root may hold under the name its link carries. Every
-- table carries the tenant column in its key and a seq column, which is what
-- the seeder fills in.

CREATE TABLE "Board" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "id")
);

CREATE TABLE "Card" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "boardId" TEXT NOT NULL,
  "title" TEXT NOT NULL,
  "seq" INTEGER NOT NULL,
  "createdAt" TEXT,
  PRIMARY KEY ("tenant", "id"),
  CONSTRAINT "cards" FOREIGN KEY ("tenant", "boardId") REFERENCES "Board" ("tenant", "id")
);
CREATE INDEX "Card_tenant_boardId_idx" ON "Card" ("tenant", "boardId");

CREATE TABLE "Owner" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "boardId" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "id"),
  CONSTRAINT "owner" FOREIGN KEY ("tenant", "boardId") REFERENCES "Board" ("tenant", "id")
);
CREATE UNIQUE INDEX "Owner_tenant_boardId_key" ON "Owner" ("tenant", "boardId");

-- Keyed by a number of its own rather than by (tenant, id), with a column
-- wider than a JavaScript number carries: the rows calls reach both.
CREATE TABLE "Tally" (
  "pk" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  "tenant" TEXT NOT NULL,
  "cardId" TEXT NOT NULL,
  "votes" BIGINT NOT NULL
);

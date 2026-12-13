-- Schema for the mem0 fake (world/typescript/src/services/mem0/, fixtures/mem0/v1/). The
-- memories and their search scores were module constants in the python fake
-- this replaces; holding them as rows makes them a fixture edit rather than a
-- code edit, and gives the fake the tenant column every other kit fake has.

CREATE TABLE "Mem0Memory" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "memory" TEXT NOT NULL,
  "metadataJson" TEXT NOT NULL,
  "createdAt" TEXT NOT NULL,
  "updatedAt" TEXT NOT NULL,
  -- The similarity the fake reports for this row. A real vector store computes
  -- one; pinning it is what lets a golden assert ordering and --threshold.
  "score" REAL NOT NULL,
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "id")
);
CREATE INDEX "Mem0Memory_tenant_userId_idx" ON "Mem0Memory" ("tenant", "userId");

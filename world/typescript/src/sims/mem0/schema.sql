-- Schema for the mem0 sim (world/typescript/src/sims/mem0/, fixtures/mem0/v1/). The
-- memories and their search scores are rows, so changing one is a fixture edit
-- rather than a code edit.

CREATE TABLE "Mem0Memory" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "userId" TEXT,
  "agentId" TEXT,
  "runId" TEXT,
  "memory" TEXT NOT NULL,
  "metadataJson" TEXT NOT NULL,
  "createdAt" TEXT NOT NULL,
  "updatedAt" TEXT NOT NULL,
  -- The similarity the sim reports for this row. A real vector store computes
  -- one; pinning it is what lets a golden assert ordering and --threshold.
  "score" REAL NOT NULL,
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "id")
);
CREATE INDEX "Mem0Memory_tenant_userId_idx" ON "Mem0Memory" ("tenant", "userId");
CREATE INDEX "Mem0Memory_tenant_agentId_idx" ON "Mem0Memory" ("tenant", "agentId");
CREATE INDEX "Mem0Memory_tenant_runId_idx" ON "Mem0Memory" ("tenant", "runId");

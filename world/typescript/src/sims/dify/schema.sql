-- Schema for the dify sim (world/typescript/src/sims/dify/, fixtures/dify/v1/). The
-- documents, their segments and the retrieval answers are rows, so editing a
-- knowledge base is a fixture edit rather than a code edit.
--
-- Retrieval is the part worth explaining. A rule carries the substrings that
-- fire it and the hits it answers with, and the first rule a query fires wins.
-- Both carry seq because both orders are caller-visible.

CREATE TABLE "DifyDocument" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "datasetId" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  -- The virtual path this document maps to. Null means the document has no
  -- slug metadata and falls back to its name, which CHANGELOG.md exercises.
  "slug" TEXT,
  -- The metadata field the slug is stored under: a dataset names its own.
  "metadataName" TEXT NOT NULL DEFAULT 'slug',
  -- The uploaded source size the vendor reports, which is NOT the rendered
  -- segment text's length. Kept apart for the reason FileStat.size documents.
  -- Null for a document whose source carries no upload detail.
  "size" INTEGER,
  "createdAt" INTEGER NOT NULL,
  -- Dify lists every document of a dataset, the disabled, the archived and
  -- the still indexing too, each saying which it is.
  "enabled" BOOLEAN NOT NULL DEFAULT true,
  "archived" BOOLEAN NOT NULL DEFAULT false,
  "indexingStatus" TEXT NOT NULL DEFAULT 'completed',
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "id")
);
CREATE INDEX "DifyDocument_tenant_datasetId_idx" ON "DifyDocument" ("tenant", "datasetId");

-- A chunk of a document, in line order: reading a file rejoins the segments
-- with newlines, so seq is what makes the rendered file deterministic.
CREATE TABLE "DifySegment" (
  "pk" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  "tenant" TEXT NOT NULL,
  "documentId" TEXT NOT NULL,
  "content" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'completed',
  "enabled" BOOLEAN NOT NULL DEFAULT true,
  "seq" INTEGER NOT NULL,
  CONSTRAINT "segments" FOREIGN KEY ("tenant", "documentId") REFERENCES "DifyDocument" ("tenant", "id")
);
CREATE INDEX "DifySegment_tenant_documentId_idx" ON "DifySegment" ("tenant", "documentId");

CREATE TABLE "DifyRetrievalRule" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "datasetId" TEXT NOT NULL,
  -- Space-separated lowercase substrings. The rule fires when the lowercased
  -- query contains any of them, and the lowest seq that fires wins.
  "keywords" TEXT NOT NULL,
  -- Optional retrieval search_method pin (null matches any valid method).
  "searchMethod" TEXT,
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "id")
);
CREATE INDEX "DifyRetrievalRule_tenant_datasetId_idx" ON "DifyRetrievalRule" ("tenant", "datasetId");

CREATE TABLE "DifyRetrievalHit" (
  "pk" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  "tenant" TEXT NOT NULL,
  "ruleId" TEXT NOT NULL,
  "documentId" TEXT NOT NULL,
  "content" TEXT NOT NULL,
  "score" REAL NOT NULL,
  "seq" INTEGER NOT NULL,
  CONSTRAINT "hits" FOREIGN KEY ("tenant", "ruleId") REFERENCES "DifyRetrievalRule" ("tenant", "id")
);
CREATE INDEX "DifyRetrievalHit_tenant_ruleId_idx" ON "DifyRetrievalHit" ("tenant", "ruleId");

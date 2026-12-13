-- Schema for the databricks fake (world/typescript/src/services/databricks/). The volume was a
-- pair of python dicts -- path -> (bytes, mtime) for files, a set of paths for
-- directories -- and both collapse onto one node table, because a databricks
-- volume addresses a file and a directory through the same path space and the
-- fake has to answer "which is this?" on every request.

CREATE TABLE "DatabricksNode" (
  "tenant" TEXT NOT NULL,
  -- Normalized: one leading slash, no trailing one, "/" for the volume root.
  "path" TEXT NOT NULL,
  "isDirectory" BOOLEAN NOT NULL,
  -- Null on a directory. A zero-byte file is an empty buffer, not null, so the
  -- two stay distinguishable without reading isDirectory twice.
  "data" BLOB,
  -- Milliseconds since the epoch, which is what a listing renders and what
  -- Last-Modified is formatted from.
  "lastModified" REAL NOT NULL,
  -- Insertion order, so a listing reads back in the order the python dict
  -- iterated rather than in whatever order SQLite returns rows.
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "path")
);
CREATE INDEX "DatabricksNode_tenant_seq_idx" ON "DatabricksNode" ("tenant", "seq");

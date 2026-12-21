-- Schema for the Microsoft Graph sim (world/typescript/src/sims/onedrive/), which serves
-- BOTH the onedrive and the sharepoint targets: OneDrive for Business is
-- SharePoint underneath, and the difference on the wire is only which URL
-- shape addresses the drive (/me/drive and /sites/{id}/drive for the default
-- one, /drives/{id} for a named one). One sim, one schema, five targets.
--
-- Graph addresses an item by PATH inside a drive, like Dropbox and unlike Box,
-- so `drive` + `path` is the key and there is no parent column.
--
-- A FOLDER IS ITS OWN ROW (GraphDir), not something derived from the file
-- paths under it. An empty folder is a real thing a caller can create and then
-- list, and a derived folder set cannot represent one.
--
-- `tenant` is one Graph tenant, read off the ordinary `Authorization: Bearer`
-- header the Graph client already sends on every call, so each run takes its
-- own and one shared server replaces the per-run SERVER PROCESS the TypeScript
-- runner used to spawn (a python one, from a TypeScript runner).

-- A drive is DECLARED, not created by using it: which drives a site has is
-- deployment state, and an unknown one answering 404 is what the client is
-- written against. Real Graph has no endpoint that creates one, so the
-- declaration arrives on `PUT /drives/{key}`, the sim's one non-vendor route.
-- That replaces the SIMWORLD_GRAPH_DRIVES env the old per-run server read at
-- launch, which a shared server cannot have: a drive belongs to one account
-- here, not to the process. The default drive is not in this table at all --
-- `/me/drive` has to resolve before anything has been declared, so `hasDrive`
-- answers for it directly.
-- Seeded SharePoint sites for a tenant. When this table is empty for a tenant,
-- `/sites` falls back to the single default `Main` site (`site-main`) so empty
-- fixtures (`integ/fixtures/onedrive/v1`) and `PUT /drives/:key` keep working.
-- When one or more sites are seeded, `/sites` and `/sites/:site/drives` serve
-- only those sites and their drives; any drive declared via `PUT /drives/:key`
-- takes `siteId = 'site-main'`, so if `site-main` is not among the seeded
-- sites, that drive remains reachable through `/drives/:key` but appears under
-- no seeded site.
CREATE TABLE "GraphSite" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "displayName" TEXT NOT NULL,
  "webUrl" TEXT NOT NULL DEFAULT '',
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "id")
);

CREATE TABLE "GraphDrive" (
  "tenant" TEXT NOT NULL,
  "key" TEXT NOT NULL,
  "siteId" TEXT NOT NULL DEFAULT 'site-main',
  "name" TEXT NOT NULL DEFAULT '',
  "driveType" TEXT NOT NULL DEFAULT 'documentLibrary',
  "isDefault" BOOLEAN NOT NULL DEFAULT false,
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "key")
);

CREATE TABLE "GraphFile" (
  "tenant" TEXT NOT NULL,
  "drive" TEXT NOT NULL,
  -- Normalised: no leading or trailing slash. The drive root is the empty
  -- string, which is why it is a GraphDir row rather than a special case.
  "path" TEXT NOT NULL,
  "content" BLOB NOT NULL,
  -- Denormalised byte length, so a folder's aggregate size is one SUM in
  -- SQLite instead of loading every blob in the drive to add up their lengths.
  -- It cannot drift: `content` is only ever set by writeFile, which sets this
  -- beside it, and the move/copy paths carry the whole row across.
  "size" INTEGER NOT NULL,
  -- The vendor's cTag moves only with CONTENT and its eTag moves with any
  -- metadata change too, and a client uses the difference to tell a rename
  -- from a rewrite. Two columns, because collapsing them loses that.
  "ctag" TEXT NOT NULL,
  "etag" TEXT NOT NULL,
  "modified" TEXT NOT NULL,
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "drive", "path")
);

-- A folder's createdDateTime and lastModifiedDateTime are its own, set when it
-- is made and moved by a rename or move of it, never by what lands inside it:
-- a delta reader tells a new folder from a changed one by the two agreeing.
CREATE TABLE "GraphDir" (
  "tenant" TEXT NOT NULL,
  "drive" TEXT NOT NULL,
  "path" TEXT NOT NULL,
  "created" TEXT NOT NULL,
  "modified" TEXT NOT NULL,
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "drive", "path")
);

-- Every write keeps the prior content as a version, which is what the vendor's
-- /versions endpoint lists and what a restore reads. Version ids follow the
-- vendor's own numbering ("1.0", "2.0", ...) and the timestamps are DISTINCT
-- (the vendor never ties them): a shared constant would make "which is
-- current" order-dependent and mask a stale-version bug.
CREATE TABLE "GraphVersion" (
  "tenant" TEXT NOT NULL,
  "drive" TEXT NOT NULL,
  "path" TEXT NOT NULL,
  "versionId" TEXT NOT NULL,
  "modified" TEXT NOT NULL,
  "content" BLOB NOT NULL,
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "drive", "path", "versionId")
);

-- A resumable upload session. It holds the bytes received so far, so it is
-- state that has to survive between the chunk requests that build it.
CREATE TABLE "GraphUpload" (
  "tenant" TEXT NOT NULL,
  "token" TEXT NOT NULL,
  "drive" TEXT NOT NULL,
  "path" TEXT NOT NULL,
  "buffer" BLOB NOT NULL,
  -- The vendor resolves a conflict on the FINAL chunk, not when the session
  -- opens, so the behavior is carried on the session.
  "behavior" TEXT NOT NULL,
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "token")
);

-- A long-running-operation monitor. `copy` answers 202 with a Location and the
-- caller polls it, so the outcome has to be readable after the request that
-- decided it has ended.
CREATE TABLE "GraphMonitor" (
  "tenant" TEXT NOT NULL,
  "token" TEXT NOT NULL,
  "payload" TEXT NOT NULL,
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "token")
);

-- Each item a write, removal or move touched, in order, so /delta can name what
-- changed after a token. `path` is where the change left it, which is all a
-- removed item still has to be named by.
CREATE TABLE "GraphChange" (
  "tenant" TEXT NOT NULL,
  "drive" TEXT NOT NULL,
  "itemId" TEXT NOT NULL,
  "path" TEXT NOT NULL,
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "drive", "seq")
);

-- High-water marks per sequence-bearing table so deleted seeded rows never
-- have their IDs or sequence numbers reused by later writes.
CREATE TABLE "GraphSeq" (
  "tenant" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "high" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "name")
);

-- Covering indexes for tenant-scoped MAX(seq) high-water-mark allocation,
-- per-drive file ID lookups, and per-file version reads ordered by seq.
CREATE INDEX "GraphDrive_tenant_seq" ON "GraphDrive" ("tenant", "seq");
CREATE INDEX "GraphFile_tenant_seq" ON "GraphFile" ("tenant", "seq");
CREATE INDEX "GraphFile_tenant_drive_seq" ON "GraphFile" ("tenant", "drive", "seq");
CREATE INDEX "GraphDir_tenant_seq" ON "GraphDir" ("tenant", "seq");
CREATE INDEX "GraphVersion_tenant_seq" ON "GraphVersion" ("tenant", "seq");
CREATE INDEX "GraphVersion_tenant_drive_path_seq" ON "GraphVersion" ("tenant", "drive", "path", "seq");
CREATE INDEX "GraphChange_tenant_seq" ON "GraphChange" ("tenant", "seq");
CREATE INDEX "GraphMonitor_tenant_seq" ON "GraphMonitor" ("tenant", "seq");
CREATE INDEX "GraphUpload_tenant_seq" ON "GraphUpload" ("tenant", "seq");

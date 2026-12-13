-- Schema for the notion fake (world/typescript/src/services/notion/, fixtures/notion/v1/).
-- One SQLite file per run, one `tenant` column per row, exactly as every other
-- kit schema: a tenant here is a Notion WORKSPACE, reached with its own token.
--
-- The tables are flat columns with no foreign key on purpose. A Notion
-- page's parent may be a page, a database, a data source or the workspace
-- itself, so `parentId` is not a foreign key into any one table and modelling
-- it as one would need four nullable relations to say what one string says.

-- What the workspace calls itself. It used to be the bearer token echoed back
-- (`workspace_name: ws`), which meant the token could not become per-run
-- without changing what `ntn whoami` prints, and that string is pinned in
-- integ/cli/ntn.json AND asserted against the real ntn binary by
-- integ/ntn_conformance.ts. Holding it as seeded data decouples the two: the
-- name stays `integ-test` for every run while the token identifies the tenant.
-- This is the fixture's old `defaults` block plus the workspace identity, held
-- as data per tenant. The timestamps are read at CREATE time as well as at seed
-- time, deliberately: a page created by the battery carries the fixture's
-- timestamp rather than the clock's, which is what keeps the goldens stable.
CREATE TABLE "NotionMeta" (
  "tenant" TEXT NOT NULL PRIMARY KEY,
  "workspaceName" TEXT NOT NULL,
  "workspaceId" TEXT NOT NULL,
  "botId" TEXT NOT NULL,
  "botName" TEXT NOT NULL,
  "maxUploadSize" INTEGER NOT NULL,
  "urlBase" TEXT NOT NULL,
  "createdTime" TEXT NOT NULL,
  "lastEditedTime" TEXT NOT NULL,
  "createdBy" TEXT NOT NULL,
  "lastEditedBy" TEXT NOT NULL
);

CREATE TABLE "NotionPage" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "parentType" TEXT NOT NULL,
  "parentId" TEXT,
  "titleText" TEXT NOT NULL,
  "propertiesJson" TEXT NOT NULL,
  "iconJson" TEXT,
  "coverJson" TEXT,
  "inTrash" BOOLEAN NOT NULL DEFAULT false,
  "createdTime" TEXT NOT NULL,
  "lastEditedTime" TEXT NOT NULL,
  "createdBy" TEXT NOT NULL,
  "lastEditedBy" TEXT NOT NULL,
  "url" TEXT NOT NULL,
  "position" INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY ("tenant", "id")
);
CREATE INDEX "NotionPage_tenant_parentId_idx" ON "NotionPage" ("tenant", "parentId");
CREATE INDEX "NotionPage_tenant_inTrash_lastEditedTime_position_id_idx" ON "NotionPage" ("tenant", "inTrash", "lastEditedTime", "position", "id");

CREATE TABLE "NotionDatabase" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "parentType" TEXT NOT NULL,
  "parentId" TEXT,
  "titleText" TEXT NOT NULL,
  "titleJson" TEXT NOT NULL,
  "descriptionJson" TEXT,
  "propertiesJson" TEXT NOT NULL,
  "isInline" BOOLEAN NOT NULL DEFAULT false,
  "inTrash" BOOLEAN NOT NULL DEFAULT false,
  "createdTime" TEXT NOT NULL,
  "lastEditedTime" TEXT NOT NULL,
  "createdBy" TEXT NOT NULL,
  "lastEditedBy" TEXT NOT NULL,
  "url" TEXT NOT NULL,
  "position" INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY ("tenant", "id")
);
CREATE INDEX "NotionDatabase_tenant_parentId_idx" ON "NotionDatabase" ("tenant", "parentId");
CREATE INDEX "NotionDatabase_tenant_inTrash_lastEditedTime_position_id_idx" ON "NotionDatabase" ("tenant", "inTrash", "lastEditedTime", "position", "id");

CREATE TABLE "NotionBlock" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "parentId" TEXT NOT NULL,
  "position" INTEGER NOT NULL,
  "type" TEXT NOT NULL,
  "payloadJson" TEXT NOT NULL,
  "hasChildren" BOOLEAN NOT NULL DEFAULT false,
  "inTrash" BOOLEAN NOT NULL DEFAULT false,
  "createdTime" TEXT NOT NULL,
  "lastEditedTime" TEXT NOT NULL,
  "createdBy" TEXT NOT NULL,
  "lastEditedBy" TEXT NOT NULL,
  PRIMARY KEY ("tenant", "id")
);
CREATE INDEX "NotionBlock_tenant_parentId_position_idx" ON "NotionBlock" ("tenant", "parentId", "position");

-- The workspace's members and bots, which `GET /v1/users` lists. The
-- integration's own bot is not a row: it is the NotionMeta identity, the same
-- one `/v1/users/me` answers with, so the two cannot disagree. `detailJson` is
-- the object under the user's `type` key (`person` or `bot`), kept whole
-- because its fields grow with the API version (`email_verified` is newer than
-- `email`) and nothing reads it but the renderer.
CREATE TABLE "NotionUser" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "avatarUrl" TEXT,
  "type" TEXT NOT NULL,
  "detailJson" TEXT NOT NULL,
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "id")
);

CREATE TABLE "NotionFileUpload" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "seq" INTEGER NOT NULL,
  "mode" TEXT NOT NULL,
  "status" TEXT NOT NULL,
  "filename" TEXT NOT NULL,
  "contentType" TEXT,
  "contentLength" INTEGER,
  "numberOfParts" INTEGER,
  "partsJson" TEXT NOT NULL DEFAULT '[]',
  "createdTime" TEXT NOT NULL,
  "expiryTime" TEXT NOT NULL,
  PRIMARY KEY ("tenant", "id")
);
CREATE INDEX "NotionFileUpload_tenant_seq_idx" ON "NotionFileUpload" ("tenant", "seq");

CREATE TABLE "NotionComment" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "parentType" TEXT NOT NULL,
  "parentId" TEXT NOT NULL,
  "discussionId" TEXT NOT NULL,
  "richTextJson" TEXT NOT NULL,
  "createdTime" TEXT NOT NULL,
  "lastEditedTime" TEXT NOT NULL,
  "createdBy" TEXT NOT NULL,
  "position" INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY ("tenant", "id")
);
CREATE INDEX "NotionComment_tenant_parentId_idx" ON "NotionComment" ("tenant", "parentId");

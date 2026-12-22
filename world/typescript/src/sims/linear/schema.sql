-- Schema for the linear sim (world/typescript/src/sims/linear/). It replaces the 38
-- in-memory containers of the old linear_server.py: eight of those were
-- per-team index lists that a foreign key plus an ordered read gives for
-- free, and twelve more were the by-id dictionaries that a primary key is.
--
-- Three shapes here are load-bearing and were verified against the live sim
-- before they were written down.
--
-- 1. Every cross-entity REFERENCE an issue, comment, project or document
--    carries (stateId, projectId, cycleId, assigneeId, creatorId, userId,
--    leadId) is a bare TEXT column with no foreign key. The live sim stores
--    whatever id a mutation hands it, checks nothing, and renders null when
--    the lookup misses, so a dangling reference is legal behaviour and not a
--    bug to be closed.
-- 2. The reference targets are GLOBAL by id, not per team. states, labels,
--    users, projects and cycles all lived in one dict keyed by id, so an
--    issue on one team may point at another team's state and render it. The
--    teamId column on those tables says who LISTS the row, never who may
--    reference it, and no read narrows a reference lookup to one team.
-- 3. IssueLabel is a link table with a surrogate pk, because the live
--    labelIds list is a list: the same label id twice renders the label
--    twice. A key of (issueId, labelId) would refuse that second row.
--
-- Issue.description, Comment.body and Document.content are nullable with a ""
-- default, which is not the same thing as a non-null column. The live seeder
-- reads them as .get(key, ""), so a MISSING fixture key becomes "" while an
-- explicit null stays null, and issueUpdate/commentUpdate can set an existing
-- one back to null. A default applies only when the insert leaves the
-- column out, which is exactly that rule.

CREATE TABLE "Team" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "key" TEXT NOT NULL,
  "name" TEXT,
  "description" TEXT,
  "timezone" TEXT,
  "updatedAt" TEXT,
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "id")
);
CREATE INDEX "Team_tenant_key_idx" ON "Team" ("tenant", "key");

CREATE TABLE "WorkflowState" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "teamId" TEXT NOT NULL,
  "name" TEXT,
  "type" TEXT,
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "id"),
  CONSTRAINT "states" FOREIGN KEY ("tenant", "teamId") REFERENCES "Team" ("tenant", "id")
);
CREATE INDEX "WorkflowState_tenant_teamId_idx" ON "WorkflowState" ("tenant", "teamId");

-- A label with no team is the workspace's: every team lists it and any
-- issue may carry it, as Linear's team.labels answers a team's own labels
-- and then the workspace's. The fixture gives those at its top level.
CREATE TABLE "Label" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "teamId" TEXT,
  "name" TEXT,
  "color" TEXT,
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "id"),
  CONSTRAINT "labels" FOREIGN KEY ("tenant", "teamId") REFERENCES "Team" ("tenant", "id")
);
CREATE INDEX "Label_tenant_teamId_idx" ON "Label" ("tenant", "teamId");

-- The workspace itself, one row a tenant: its url key spells every link
-- the sim mints. A fixture with no organization gets config's URL_KEY.
CREATE TABLE "Organization" (
  "tenant" TEXT NOT NULL PRIMARY KEY,
  "urlKey" TEXT NOT NULL,
  "name" TEXT
);

CREATE TABLE "User" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "teamId" TEXT NOT NULL,
  "name" TEXT,
  "displayName" TEXT,
  "email" TEXT,
  "active" BOOLEAN,
  "admin" BOOLEAN,
  "url" TEXT,
  "updatedAt" TEXT,
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "id"),
  CONSTRAINT "members" FOREIGN KEY ("tenant", "teamId") REFERENCES "Team" ("tenant", "id")
);
CREATE INDEX "User_tenant_teamId_idx" ON "User" ("tenant", "teamId");
CREATE INDEX "User_tenant_email_idx" ON "User" ("tenant", "email");

CREATE TABLE "Project" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "teamId" TEXT NOT NULL,
  "name" TEXT,
  "description" TEXT,
  "statusType" TEXT,
  "url" TEXT,
  "updatedAt" TEXT,
  "leadId" TEXT,
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "id"),
  CONSTRAINT "projects" FOREIGN KEY ("tenant", "teamId") REFERENCES "Team" ("tenant", "id")
);
CREATE INDEX "Project_tenant_teamId_idx" ON "Project" ("tenant", "teamId");

CREATE TABLE "Cycle" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "teamId" TEXT NOT NULL,
  "name" TEXT,
  "number" INTEGER,
  "startsAt" TEXT,
  "endsAt" TEXT,
  "updatedAt" TEXT,
  "url" TEXT,
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "id"),
  CONSTRAINT "cycles" FOREIGN KEY ("tenant", "teamId") REFERENCES "Team" ("tenant", "id")
);
CREATE INDEX "Cycle_tenant_teamId_idx" ON "Cycle" ("tenant", "teamId");

CREATE TABLE "Document" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "teamId" TEXT NOT NULL,
  "title" TEXT,
  "content" TEXT DEFAULT '',
  "url" TEXT,
  "createdAt" TEXT,
  "updatedAt" TEXT,
  "projectId" TEXT,
  "creatorId" TEXT,
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "id"),
  CONSTRAINT "documents" FOREIGN KEY ("tenant", "teamId") REFERENCES "Team" ("tenant", "id")
);
CREATE INDEX "Document_tenant_teamId_idx" ON "Document" ("tenant", "teamId");

CREATE TABLE "Issue" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "teamId" TEXT NOT NULL,
  "identifier" TEXT,
  -- Derived from the identifier's trailing digits by afterSeed, because the
  -- fixture states no number and the live seeder derived it the same way.
  -- issueCreate numbers a new issue COALESCE(MAX(number), 0) + 1 over the
  -- team, which is why a team with no issues at all still starts at 1.
  "number" INTEGER NOT NULL DEFAULT 0,
  "title" TEXT,
  "description" TEXT DEFAULT '',
  "priority" INTEGER,
  "estimate" REAL,
  "url" TEXT,
  "createdAt" TEXT,
  "updatedAt" TEXT,
  -- When the issue entered a started, completed or canceled state. A move
  -- sets and clears them; a row states them as they are.
  "startedAt" TEXT,
  "completedAt" TEXT,
  "canceledAt" TEXT,
  "stateId" TEXT,
  "projectId" TEXT,
  "cycleId" TEXT,
  "assigneeId" TEXT,
  "creatorId" TEXT,
  "dueDate" TEXT,
  "parentId" TEXT,
  -- Seed inbox only. The fixture states labels as a list of ids on the issue,
  -- which is a scalar as far as the generic seeder is concerned; afterSeed
  -- expands it into IssueLabel rows and nulls it, so the link table stays the
  -- one source of truth and no read consults this column.
  "labelIds" TEXT,
  -- The verbatim inbox. The live sim was a dict, so a mutation that handed it
  -- `title: 5` or `priority: 1.5` stored that value and rendered it back
  -- unchanged; a typed column cannot hold either (String? reads 5 as null and
  -- Int? truncates 1.5 to 1). Any supplied value whose type the column cannot
  -- carry is JSON-encoded into this map under its field name, the column is
  -- set to null, and every read prefers the map. An all-conforming issue
  -- leaves it null, which is every issue the client can produce.
  "raw" TEXT,
  -- The GLOBAL insertion ordinal, not the per-team one the seeder stamps.
  -- afterSeed renumbers it across teams in fixture order and issueCreate takes
  -- MAX + 1 over the tenant, because the live sim kept one insertion-ordered
  -- issues_by_id dict: a new issue is last GLOBALLY, not last within its team,
  -- and IssueSearch pages in that order. A per-team seq puts a new PLAT issue
  -- ahead of the WEB ones and `first: 3` then returns a different SET of rows.
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "id"),
  CONSTRAINT "issues" FOREIGN KEY ("tenant", "teamId") REFERENCES "Team" ("tenant", "id")
);
CREATE INDEX "Issue_tenant_teamId_seq_idx" ON "Issue" ("tenant", "teamId", "seq");
CREATE INDEX "Issue_tenant_seq_idx" ON "Issue" ("tenant", "seq");

CREATE TABLE "Comment" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "issueId" TEXT NOT NULL,
  "body" TEXT DEFAULT '',
  -- Same verbatim inbox as Issue.raw, for the one field commentCreate and
  -- commentUpdate store without looking at it.
  "raw" TEXT,
  "url" TEXT,
  "createdAt" TEXT,
  "updatedAt" TEXT,
  "userId" TEXT,
  -- The comment this one answers, as Linear's commentCreate takes parentId.
  "parentId" TEXT,
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "id"),
  CONSTRAINT "comments" FOREIGN KEY ("tenant", "issueId") REFERENCES "Issue" ("tenant", "id")
);
CREATE INDEX "Comment_tenant_issueId_idx" ON "Comment" ("tenant", "issueId");

-- One move of an issue's state, as Linear's issue.history lists it, stated by
-- the world as issueHistories rows or made by a write: every
-- write that changes the state adds one, an update or a duplicate relation
-- made or deleted, whoever made it. The id is the issue's and its place in
-- that issue's history, so recording a move mints nothing and the ids the
-- shared counter gives later issues and comments stay as they were.
CREATE TABLE "IssueHistory" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "issueId" TEXT NOT NULL,
  "fromStateId" TEXT,
  "toStateId" TEXT,
  "actorId" TEXT,
  "createdAt" TEXT,
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "id")
);
CREATE INDEX "IssueHistory_tenant_issueId_idx" ON "IssueHistory" ("tenant", "issueId");

CREATE TABLE "IssueLabel" (
  "pk" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  "tenant" TEXT NOT NULL,
  "issueId" TEXT NOT NULL,
  "labelId" TEXT NOT NULL,
  "seq" INTEGER NOT NULL
);
CREATE INDEX "IssueLabel_tenant_issueId_idx" ON "IssueLabel" ("tenant", "issueId");

CREATE TABLE "IssueRelation" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "issueId" TEXT NOT NULL,
  "relatedIssueId" TEXT NOT NULL,
  "type" TEXT NOT NULL,
  "previousStateId" TEXT,
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "id")
);
CREATE INDEX "IssueRelation_tenant_issueId_idx" ON "IssueRelation" ("tenant", "issueId");
CREATE INDEX "IssueRelation_tenant_relatedIssueId_idx" ON "IssueRelation" ("tenant", "relatedIssueId");

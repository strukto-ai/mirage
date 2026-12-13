-- Schema for the tavily fake (world/typescript/src/services/tavily/, fixtures/tavily/v1/).
-- The Tavily API answers a question rather than storing anything, so every
-- table here is a canned answer the fixture states and no route writes.
--
-- A search picks its answer the way the dify fake's retrieval does: a rule
-- carries the lowercase substrings that fire it, the lowest seq that fires
-- wins, and a query no rule matches answers an empty result list. A rule may
-- instead carry an HTTP status and message, which is how the battery reaches
-- the API's refusals (a usage limit, a server fault) on a valid key.

CREATE TABLE "TavilySearchRule" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  -- Space-separated lowercase substrings; any one fires the rule.
  "keywords" TEXT NOT NULL,
  -- Sent as `answer` when the request asks for one.
  "answer" TEXT,
  -- Set on a refusal rule: the status and the `detail.error` it answers.
  "status" INTEGER,
  "error" TEXT,
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "id")
);

CREATE TABLE "TavilySearchHit" (
  "pk" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  "tenant" TEXT NOT NULL,
  "ruleId" TEXT NOT NULL,
  "title" TEXT NOT NULL,
  "url" TEXT NOT NULL,
  "content" TEXT NOT NULL,
  -- Sent as `raw_content` only when the request asks for page content.
  "rawContent" TEXT,
  "score" REAL NOT NULL,
  "seq" INTEGER NOT NULL,
  CONSTRAINT "hits" FOREIGN KEY ("tenant", "ruleId") REFERENCES "TavilySearchRule" ("tenant", "id")
);
CREATE INDEX "TavilySearchHit_tenant_ruleId_idx" ON "TavilySearchHit" ("tenant", "ruleId");

CREATE TABLE "TavilySearchImage" (
  "pk" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  "tenant" TEXT NOT NULL,
  "ruleId" TEXT NOT NULL,
  "url" TEXT NOT NULL,
  "description" TEXT,
  "seq" INTEGER NOT NULL,
  CONSTRAINT "images" FOREIGN KEY ("tenant", "ruleId") REFERENCES "TavilySearchRule" ("tenant", "id")
);
CREATE INDEX "TavilySearchImage_tenant_ruleId_idx" ON "TavilySearchImage" ("tenant", "ruleId");

-- A page extract reads by its exact url, and crawl and map read by `site`,
-- the host the start url names, in seq order.
CREATE TABLE "TavilyPage" (
  "tenant" TEXT NOT NULL,
  "url" TEXT NOT NULL,
  "site" TEXT NOT NULL,
  "rawContent" TEXT NOT NULL,
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "url")
);

-- A research task: POST /research answers it pending and GET
-- /research/<id> answers the stored state, so a waiting client finishes on
-- its first poll. A stream replays `steps` (one tool event per line, as
-- `<tool>|<detail>`) and then `content`.
CREATE TABLE "TavilyResearch" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "keywords" TEXT NOT NULL,
  "status" TEXT NOT NULL,
  "content" TEXT,
  "error" TEXT,
  "steps" TEXT,
  "createdAt" TEXT NOT NULL,
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "id")
);

CREATE TABLE "TavilyResearchSource" (
  "pk" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  "tenant" TEXT NOT NULL,
  "researchId" TEXT NOT NULL,
  "title" TEXT NOT NULL,
  "url" TEXT NOT NULL,
  "seq" INTEGER NOT NULL,
  CONSTRAINT "sources" FOREIGN KEY ("tenant", "researchId") REFERENCES "TavilyResearch" ("tenant", "id")
);
CREATE INDEX "TavilyResearchSource_tenant_researchId_idx" ON "TavilyResearchSource" ("tenant", "researchId");

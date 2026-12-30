-- Schema for the HubSpot sim (world/typescript/src/sims/hubspot/, fixtures/hubspot/v1/).
-- A record's properties, and every owner, property and pipeline, are kept as
-- the JSON the API answers.

CREATE TABLE "HubSpotRecord" (
  "tenant" TEXT NOT NULL,
  "kind" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "properties" TEXT NOT NULL,
  "createdAt" TEXT NOT NULL,
  "updatedAt" TEXT NOT NULL,
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "kind", "id")
);

CREATE TABLE "HubSpotLink" (
  "tenant" TEXT NOT NULL,
  "fromKind" TEXT NOT NULL,
  "fromId" TEXT NOT NULL,
  "toKind" TEXT NOT NULL,
  "toId" TEXT NOT NULL,
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "fromKind", "fromId", "toKind", "toId")
);

-- What describes the account: kind is owners, properties/<type>,
-- pipelines/<type> or account. An account row's data goes over HubSpot's own
-- example account, and its portalId, else 123456, is in every link.
CREATE TABLE "HubSpotSetting" (
  "tenant" TEXT NOT NULL,
  "kind" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "data" TEXT NOT NULL,
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "kind", "id")
);

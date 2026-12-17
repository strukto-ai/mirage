CREATE TABLE "ConfluenceSpace" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "key" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "description" TEXT NOT NULL DEFAULT '',
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "id"),
  UNIQUE ("tenant", "key")
);

CREATE TABLE "ConfluencePage" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "spaceId" TEXT NOT NULL,
  "title" TEXT NOT NULL,
  "body" TEXT NOT NULL DEFAULT '',
  "representation" TEXT NOT NULL DEFAULT 'storage',
  "parentId" TEXT,
  "status" TEXT NOT NULL DEFAULT 'current',
  "version" INTEGER NOT NULL DEFAULT 1,
  "versionMessage" TEXT NOT NULL DEFAULT '',
  "authorId" TEXT NOT NULL DEFAULT 'me',
  "createdAt" TEXT NOT NULL DEFAULT '',
  "updatedAt" TEXT NOT NULL DEFAULT '',
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "id")
);

CREATE TABLE "ConfluenceComment" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "pageId" TEXT NOT NULL,
  "body" TEXT NOT NULL,
  "authorId" TEXT NOT NULL DEFAULT 'me',
  "createdAt" TEXT NOT NULL DEFAULT '',
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "id")
);

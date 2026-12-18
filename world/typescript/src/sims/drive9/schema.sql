CREATE TABLE "Drive9Token" (
  "tenant" TEXT NOT NULL,
  "token" TEXT NOT NULL,
  "fsId" TEXT NOT NULL,
  PRIMARY KEY ("tenant", "token")
);

CREATE TABLE "Drive9Node" (
  "tenant" TEXT NOT NULL,
  "fsId" TEXT NOT NULL,
  "path" TEXT NOT NULL,
  "parentPath" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "isDir" BOOLEAN NOT NULL,
  "content" BLOB,
  "size" INTEGER NOT NULL DEFAULT 0,
  "storageType" TEXT NOT NULL DEFAULT 'db9',
  "storageRef" TEXT,
  "revision" INTEGER NOT NULL DEFAULT 0,
  "mtime" INTEGER NOT NULL DEFAULT 0,
  "mode" INTEGER NOT NULL DEFAULT 0,
  "hasMode" BOOLEAN NOT NULL DEFAULT 0,
  "resourceId" TEXT NOT NULL DEFAULT '',
  "contentType" TEXT,
  "description" TEXT,
  "extentIno" INTEGER,
  PRIMARY KEY ("tenant", "fsId", "path")
);

CREATE INDEX "Drive9Node_parent" ON "Drive9Node" ("tenant", "fsId", "parentPath");
CREATE INDEX "Drive9Node_resource" ON "Drive9Node" ("tenant", "fsId", "resourceId");
CREATE INDEX "Drive9Node_storageRef" ON "Drive9Node" ("tenant", "storageRef");

CREATE TABLE "Drive9Upload" (
  "tenant" TEXT NOT NULL,
  "uploadId" TEXT NOT NULL,
  "fsId" TEXT NOT NULL,
  "version" TEXT NOT NULL,
  "targetPath" TEXT NOT NULL,
  "storageRef" TEXT NOT NULL,
  "totalSize" INTEGER NOT NULL,
  "partSize" INTEGER NOT NULL,
  "totalParts" INTEGER NOT NULL,
  "expectedRevision" INTEGER,
  "description" TEXT,
  "status" TEXT NOT NULL,
  "createdAt" INTEGER NOT NULL,
  "expiresAt" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "uploadId")
);

CREATE TABLE "Drive9UploadPart" (
  "tenant" TEXT NOT NULL,
  "uploadId" TEXT NOT NULL,
  "partNumber" INTEGER NOT NULL,
  "content" BLOB NOT NULL,
  "size" INTEGER NOT NULL,
  "etag" TEXT NOT NULL,
  PRIMARY KEY ("tenant", "uploadId", "partNumber")
);

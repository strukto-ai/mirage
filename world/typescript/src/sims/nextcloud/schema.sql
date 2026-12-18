CREATE TABLE "NextcloudUser" (
  "tenant" TEXT NOT NULL,
  "username" TEXT NOT NULL,
  "password" TEXT NOT NULL,
  "quotaBytes" INTEGER CHECK ("quotaBytes" >= 0),
  PRIMARY KEY ("tenant", "username")
);

CREATE TABLE "NextcloudNode" (
  "tenant" TEXT NOT NULL,
  "username" TEXT NOT NULL,
  "path" TEXT NOT NULL,
  "isDir" BOOLEAN NOT NULL,
  "content" BLOB,
  "contentType" TEXT,
  "mtime" INTEGER NOT NULL,
  "etag" TEXT NOT NULL,
  "checksums" TEXT,
  PRIMARY KEY ("tenant", "username", "path")
);

CREATE TABLE "NextcloudUpload" (
  "tenant" TEXT NOT NULL,
  "username" TEXT NOT NULL,
  "uploadId" TEXT NOT NULL,
  "destination" TEXT,
  "createdAt" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "username", "uploadId")
);

CREATE TABLE "NextcloudUploadChunk" (
  "tenant" TEXT NOT NULL,
  "username" TEXT NOT NULL,
  "uploadId" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "content" BLOB NOT NULL,
  PRIMARY KEY ("tenant", "username", "uploadId", "name")
);

-- ========= Copyright 2026 @ Strukto.AI All Rights Reserved. =========
-- Licensed under the Apache License, Version 2.0 (the "License");
-- you may not use this file except in compliance with the License.
-- You may obtain a copy of the License at
--
--     http://www.apache.org/licenses/LICENSE-2.0
--
-- Unless required by applicable law or agreed to in writing, software
-- distributed under the License is distributed on an "AS IS" BASIS,
-- WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
-- See the License for the specific language governing permissions and
-- limitations under the License.
-- ========= Copyright 2026 @ Strukto.AI All Rights Reserved. =========

CREATE TABLE "S3Bucket" (
  "tenant" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "region" TEXT NOT NULL,
  "createdAt" TEXT NOT NULL,
  PRIMARY KEY ("tenant", "name")
);

CREATE TABLE "S3Object" (
  "tenant" TEXT NOT NULL,
  "bucket" TEXT NOT NULL,
  "key" TEXT NOT NULL,
  "content" BLOB NOT NULL,
  "contentType" TEXT NOT NULL DEFAULT 'application/octet-stream',
  "etag" TEXT NOT NULL,
  "lastModified" TEXT NOT NULL,
  "metadata" TEXT NOT NULL DEFAULT '{}',
  PRIMARY KEY ("tenant", "bucket", "key")
);

CREATE TABLE "S3Upload" (
  "tenant" TEXT NOT NULL,
  "bucket" TEXT NOT NULL,
  "uploadId" TEXT NOT NULL,
  "key" TEXT NOT NULL,
  "contentType" TEXT NOT NULL DEFAULT 'application/octet-stream',
  "metadata" TEXT NOT NULL DEFAULT '{}',
  "initiated" TEXT NOT NULL,
  PRIMARY KEY ("tenant", "bucket", "uploadId")
);
CREATE INDEX "S3Upload_tenant_bucket_key_idx" ON "S3Upload" ("tenant", "bucket", "key", "uploadId");

CREATE TABLE "S3UploadPart" (
  "tenant" TEXT NOT NULL,
  "bucket" TEXT NOT NULL,
  "uploadId" TEXT NOT NULL,
  "partNumber" INTEGER NOT NULL,
  "content" BLOB NOT NULL,
  "etag" TEXT NOT NULL,
  "lastModified" TEXT NOT NULL,
  PRIMARY KEY ("tenant", "bucket", "uploadId", "partNumber")
);

CREATE TABLE "S3Policy" (
  "tenant" TEXT NOT NULL,
  "accessKeyId" TEXT NOT NULL,
  "statementId" TEXT NOT NULL,
  "effect" TEXT NOT NULL,
  "action" TEXT NOT NULL,
  "resource" TEXT NOT NULL,
  PRIMARY KEY ("tenant", "accessKeyId", "statementId")
);

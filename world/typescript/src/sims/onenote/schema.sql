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

CREATE TABLE "OneNoteNotebook" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "displayName" TEXT NOT NULL,
  "isDefault" BOOLEAN NOT NULL DEFAULT false,
  "createdDateTime" TEXT NOT NULL,
  "lastModifiedDateTime" TEXT NOT NULL,
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "id")
);

-- A section group sits in its notebook, or in another section group when
-- parentId names one.
CREATE TABLE "OneNoteSectionGroup" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "notebookId" TEXT NOT NULL,
  "parentId" TEXT NOT NULL DEFAULT '',
  "displayName" TEXT NOT NULL,
  "createdDateTime" TEXT NOT NULL,
  "lastModifiedDateTime" TEXT NOT NULL,
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "id")
);

-- A section sits in its notebook, or in the section group parentId names.
CREATE TABLE "OneNoteSection" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "notebookId" TEXT NOT NULL,
  "parentId" TEXT NOT NULL DEFAULT '',
  "displayName" TEXT NOT NULL,
  "isDefault" BOOLEAN NOT NULL DEFAULT false,
  "createdDateTime" TEXT NOT NULL,
  "lastModifiedDateTime" TEXT NOT NULL,
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "id")
);

-- body is the HTML inside the page's outline, what OneNote renders between
-- the page's <body> tags.
CREATE TABLE "OneNotePage" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "sectionId" TEXT NOT NULL,
  "title" TEXT NOT NULL,
  "level" INTEGER NOT NULL DEFAULT 0,
  "createdDateTime" TEXT NOT NULL,
  "lastModifiedDateTime" TEXT NOT NULL,
  "body" TEXT NOT NULL DEFAULT '',
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "id")
);

CREATE TABLE "JiraProject" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "key" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "description" TEXT NOT NULL DEFAULT '',
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "id"),
  UNIQUE ("tenant", "key")
);

CREATE TABLE "JiraIssue" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "key" TEXT NOT NULL,
  "projectId" TEXT NOT NULL,
  "summary" TEXT NOT NULL,
  "description" TEXT NOT NULL DEFAULT '',
  "issuetype" TEXT NOT NULL DEFAULT 'Task',
  "status" TEXT NOT NULL DEFAULT 'To Do',
  "priority" TEXT NOT NULL DEFAULT 'Medium',
  "assignee" TEXT,
  "reporter" TEXT NOT NULL DEFAULT 'me',
  "labels" TEXT NOT NULL DEFAULT '[]',
  "created" TEXT NOT NULL DEFAULT '',
  "updated" TEXT NOT NULL DEFAULT '',
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "id"),
  UNIQUE ("tenant", "key")
);

CREATE TABLE "JiraComment" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "issueId" TEXT NOT NULL,
  "body" TEXT NOT NULL,
  "author" TEXT NOT NULL DEFAULT 'me',
  "created" TEXT NOT NULL DEFAULT '',
  "updated" TEXT NOT NULL DEFAULT '',
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "id")
);

CREATE TABLE "JiraUser" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "displayName" TEXT NOT NULL,
  "emailAddress" TEXT NOT NULL DEFAULT '',
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "id")
);

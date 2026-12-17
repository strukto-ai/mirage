CREATE TABLE "TeamsTeam" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "displayName" TEXT NOT NULL,
  "description" TEXT NOT NULL DEFAULT '',
  "visibility" TEXT NOT NULL DEFAULT 'private',
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "id")
);

CREATE TABLE "TeamsChannel" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "teamId" TEXT NOT NULL,
  "displayName" TEXT NOT NULL,
  "description" TEXT NOT NULL DEFAULT '',
  "membershipType" TEXT NOT NULL DEFAULT 'standard',
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "id")
);

CREATE TABLE "TeamsChat" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "topic" TEXT,
  "chatType" TEXT NOT NULL DEFAULT 'group',
  "members" TEXT NOT NULL DEFAULT '[]',
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "id")
);

CREATE TABLE "TeamsMessage" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "channelId" TEXT,
  "teamId" TEXT,
  "chatId" TEXT,
  "replyToId" TEXT,
  "fromId" TEXT NOT NULL DEFAULT 'me',
  "fromName" TEXT NOT NULL DEFAULT 'Me',
  "content" TEXT NOT NULL,
  "contentType" TEXT NOT NULL DEFAULT 'text',
  "createdDateTime" TEXT NOT NULL DEFAULT '',
  "lastModifiedDateTime" TEXT NOT NULL DEFAULT '',
  "deletedDateTime" TEXT,
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "id")
);

CREATE TABLE "TeamsUser" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "displayName" TEXT NOT NULL,
  "mail" TEXT,
  "userPrincipalName" TEXT,
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "id")
);

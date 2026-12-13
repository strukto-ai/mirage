-- Schema for the Microsoft Graph mail fake (world/typescript/src/services/outlook/), which
-- serves the outlook target: a mailbox's folders, their messages and the
-- messages' attachments, as Graph's /me/mailFolders and /me/messages answer
-- them.
--
-- A folder names its parent by id, "" at the top level, since Outlook folders
-- nest. A message keeps the Graph fields it was seeded with as one JSON
-- object (`payload`); the fake derives the rest (bodyPreview, hasAttachments)
-- as Graph does. An attachment keeps its content base64, the way Graph's own
-- `contentBytes` spells it.
--
-- `tenant` is one mailbox, read off the ordinary `Authorization: Bearer`
-- header the Graph client already sends on every call.

CREATE TABLE "OutlookFolder" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "parentId" TEXT NOT NULL DEFAULT '',
  "displayName" TEXT NOT NULL,
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "id")
);

CREATE TABLE "OutlookMessage" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "folderId" TEXT NOT NULL,
  "receivedDateTime" TEXT NOT NULL,
  "payload" TEXT NOT NULL,
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "id")
);

CREATE TABLE "OutlookAttachment" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "messageId" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "contentType" TEXT NOT NULL DEFAULT 'application/octet-stream',
  "isInline" BOOLEAN NOT NULL DEFAULT false,
  "contentBytes" TEXT NOT NULL,
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "messageId", "id")
);

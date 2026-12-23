-- Schema for the Slack Web API sim (world/typescript/src/sims/slack/).
--
-- `tenant` is what this sim never had. Its tables were keyed by id alone, so
-- one server held ONE global workspace and every run wrote into it: two hosts
-- pointed at one server clobbered each other, and each host's /reset dropped
-- the other's data mid-run. The column is part of every key so two runs can
-- seed the same fixture ids side by side.
--
-- The tenant is read off the ordinary Authorization header, but not from the
-- token verbatim: one workspace is reached with `xoxb-<id>` for most methods
-- and `xoxp-<id>` for search.*, so `tenantTokenPattern` strips the actor type
-- and both spellings land on the same workspace.

-- `membersJson` is the member ids; conversations.list reports only their
-- count (`num_members`), which is derived from it rather than stored beside it.
-- `isMember` is Slack's own `is_member` for the bot: Slack reads and posts there
-- only for a member and answers `not_in_channel` otherwise, so a fixture channel
-- the bot never joined spells it false. A user a token names is in a
-- conversation whose `membersJson` holds them, or whose `dmUserId` they are.
-- A DM is the bot's with `dmUserId`. One between two people holds both in
-- `membersJson`, names one of them as `dmUserId` and spells `isMember` false.
CREATE TABLE "Channel" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "kind" TEXT NOT NULL,
  "created" INTEGER NOT NULL,
  "isArchived" BOOLEAN NOT NULL DEFAULT false,
  "isPrivate" BOOLEAN NOT NULL DEFAULT false,
  "dmUserId" TEXT,
  "topic" TEXT NOT NULL DEFAULT '',
  "purpose" TEXT NOT NULL DEFAULT '',
  "membersJson" TEXT NOT NULL DEFAULT '[]',
  "isMember" BOOLEAN NOT NULL DEFAULT true,
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "id")
);

CREATE TABLE "User" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "realName" TEXT NOT NULL,
  "email" TEXT NOT NULL,
  "isBot" BOOLEAN NOT NULL DEFAULT false,
  "deleted" BOOLEAN NOT NULL DEFAULT false,
  -- What Slack shows in place of the handle, `name`; empty when unset.
  "displayName" TEXT,
  -- An IANA zone, `Europe/London`; its label and offset are of the world's now.
  "tz" TEXT,
  "isAdmin" BOOLEAN NOT NULL DEFAULT false,
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "id")
);

-- `ts` is Slack's own message key inside a channel, so (tenant, channel, ts) is
-- the natural identity; the autoincrement pk the shared schema used cannot be
-- scoped by tenant at all.
CREATE TABLE "Message" (
  "tenant" TEXT NOT NULL,
  "channelId" TEXT NOT NULL,
  "ts" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "text" TEXT NOT NULL,
  "type" TEXT NOT NULL DEFAULT 'message',
  "subtype" TEXT,
  "threadTs" TEXT,
  "reactionsJson" TEXT,
  -- Set on a message chat.scheduleMessage made, unseen until `postAt`.
  "scheduledId" TEXT,
  "postAt" INTEGER,
  "created" INTEGER,
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "channelId", "ts")
);

CREATE TABLE "SlackFile" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "channelId" TEXT NOT NULL,
  "messageTs" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "title" TEXT NOT NULL,
  "mimetype" TEXT NOT NULL,
  "filetype" TEXT NOT NULL,
  -- Both DERIVED, so the fixture does not state them: `timestamp` is the
  -- message ts floored, and `size` is the byte length of `content` or of the
  -- file `contentPath` names. Baking them into the fixture would let a changed
  -- content file leave a stale size behind; afterRows recomputes on every seed.
  "size" INTEGER NOT NULL DEFAULT 0,
  "timestamp" INTEGER NOT NULL DEFAULT 0,
  "content" TEXT NOT NULL DEFAULT '',
  -- A file of the world, by its path inside it, holding the bytes.
  "contentPath" TEXT,
  -- The bytes of a file shared through files.completeUploadExternal, or of the
  -- file `contentPath` names, read once as the world loads; `content` (text)
  -- cannot hold either.
  "blob" BLOB,
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "id")
);

-- A later post of a file. Slack lets a file be shared into more messages, in
-- its channel or another, after the one it was uploaded with, which SlackFile
-- keeps (its `timestamp` stays that upload); each share shows the file on its
-- message and in the file's `shares`.
CREATE TABLE "SlackShare" (
  "tenant" TEXT NOT NULL,
  "fileId" TEXT NOT NULL,
  "channelId" TEXT NOT NULL,
  "messageTs" TEXT NOT NULL,
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "fileId", "channelId", "messageTs")
);

-- A file between files.getUploadURLExternal and files.completeUploadExternal:
-- its name and declared length, then the bytes POSTed to its upload URL. It
-- becomes a SlackFile, in a channel, only once completed.
CREATE TABLE "Upload" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "length" INTEGER NOT NULL,
  "body" BLOB,
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "id")
);

CREATE TABLE "Pin" (
  "tenant" TEXT NOT NULL,
  "channelId" TEXT NOT NULL,
  "ts" TEXT NOT NULL,
  "createdBy" TEXT NOT NULL DEFAULT 'UBOT',
  "created" INTEGER NOT NULL DEFAULT 0,
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "channelId", "ts")
);

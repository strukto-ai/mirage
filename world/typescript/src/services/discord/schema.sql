-- Schema for the discord fake (world/typescript/src/services/discord/). Two things about the
-- fixture shape drive it. First, fixtures/discord/v1/ nests `messages`
-- under the GUILD, keyed by channel id, and nests `members` as a list whose
-- rows the fake hands back verbatim; neither shape is a relation the generic
-- seeder can walk, so both arrive as staging JSON columns on DiscordGuild and
-- afterSeed materializes them. Second, a message needs TWO ordering keys:
-- `seq` is insertion order, which is what the positional window (the last N
-- messages) reads, and `idNum` is the snowflake as a number, which is what the
-- after/before cursors compare and what the newest-first response sorts on.
-- They are not the same order: a posted message's snowflake is derived from a
-- base BELOW every fixture id, so it lands last by seq and first-from-the-end
-- by idNum.
--
-- Attachments live in two disjoint places, exactly as the python fake did: the
-- per-message wire list (DiscordMessage.attachmentsJson, urls still carrying
-- the {base} placeholder) and the CDN blob store (DiscordBlob), which the
-- /attachments route reads without any Authorization header.

CREATE TABLE "DiscordBot" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "seq" INTEGER NOT NULL,
  "username" TEXT NOT NULL,
  PRIMARY KEY ("tenant", "id")
);

CREATE TABLE "DiscordGuild" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "seq" INTEGER NOT NULL,
  "idNum" BIGINT NOT NULL DEFAULT 0,
  "name" TEXT NOT NULL,
  "members" TEXT,
  "messages" TEXT,
  PRIMARY KEY ("tenant", "id")
);

CREATE TABLE "DiscordChannel" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "guildId" TEXT NOT NULL,
  "seq" INTEGER NOT NULL,
  "name" TEXT NOT NULL,
  "type" INTEGER NOT NULL,
  "topic" TEXT,
  "position" INTEGER NOT NULL,
  "lastMessageId" TEXT,
  -- The channel a thread hangs off, null for a guild channel. A thread is a
  -- channel of its own (type 11 or 12), and one started from a message
  -- shares that message's id.
  "parentId" TEXT,
  -- A channel whose permission overwrites deny the bot VIEW_CHANNEL. Discord
  -- still lists it among the guild's channels, and answers 403 Missing Access
  -- to reading or posting there.
  "botHidden" BOOLEAN NOT NULL DEFAULT false,
  PRIMARY KEY ("tenant", "id"),
  CONSTRAINT "channels" FOREIGN KEY ("tenant", "guildId") REFERENCES "DiscordGuild" ("tenant", "id")
);
CREATE INDEX "DiscordChannel_tenant_guildId_idx" ON "DiscordChannel" ("tenant", "guildId");

CREATE TABLE "DiscordMember" (
  "pk" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  "tenant" TEXT NOT NULL,
  "guildId" TEXT NOT NULL,
  "seq" INTEGER NOT NULL,
  "userId" TEXT NOT NULL,
  "userIdNum" BIGINT NOT NULL,
  "username" TEXT NOT NULL,
  "nick" TEXT,
  "payloadJson" TEXT NOT NULL
);
CREATE INDEX "DiscordMember_tenant_guildId_idx" ON "DiscordMember" ("tenant", "guildId");
CREATE INDEX "DiscordMember_tenant_userId_idx" ON "DiscordMember" ("tenant", "userId");

CREATE TABLE "DiscordMessage" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "seq" INTEGER NOT NULL,
  "idNum" BIGINT NOT NULL,
  "channelId" TEXT NOT NULL,
  "guildId" TEXT NOT NULL,
  "content" TEXT NOT NULL,
  "timestamp" TEXT NOT NULL,
  "editedTimestamp" TEXT,
  "authorJson" TEXT NOT NULL,
  "attachmentsJson" TEXT NOT NULL,
  "pollJson" TEXT,
  "pinnedAt" TEXT,
  PRIMARY KEY ("tenant", "id")
);
CREATE INDEX "DiscordMessage_tenant_channelId_idx" ON "DiscordMessage" ("tenant", "channelId");

CREATE TABLE "DiscordBlob" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "seq" INTEGER NOT NULL,
  "body" BLOB NOT NULL,
  PRIMARY KEY ("tenant", "id")
);

CREATE TABLE "DiscordReaction" (
  "pk" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  "tenant" TEXT NOT NULL,
  "seq" INTEGER NOT NULL,
  "channelId" TEXT NOT NULL,
  "messageId" TEXT NOT NULL,
  "emoji" TEXT NOT NULL
);
CREATE INDEX "DiscordReaction_tenant_messageId_idx" ON "DiscordReaction" ("tenant", "messageId");

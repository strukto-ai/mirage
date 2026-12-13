-- Schema for the Box fake (world/typescript/src/services/box/). Box addresses every item by an
-- opaque numeric id and states its parent as a reference, so unlike Dropbox
-- this is a real parent/child tree and a path is something the caller walks,
-- never something stored. That is why the two fakes do NOT share a table: a
-- rename here moves one row, and on Dropbox it rewrites a whole subtree's keys.
--
-- One table for all three item kinds (`folder`, `file`, `web_link`), because
-- the vendor returns them from the same endpoints and tells them apart by a
-- `type` string. A web_link is the reason `content` is nullable on a non-folder:
-- it is an item with a url and no bytes at all, which is exactly what the
-- battery mounts it to prove (listings hide it, a direct stat ENOENTs).
--
-- `tenant` is one Box ACCOUNT. The vendor's own developer-token flow hands the
-- client a pre-fetched access token that it sends verbatim, so `tenantFromBearer`
-- reads the account off `Authorization` with no mirage-only header. Each run
-- takes its own account, which replaces the old fake's trick of naming a folder
-- `integ-<runid>-<mount>` inside ONE shared account to fake isolation.

CREATE TABLE "BoxItem" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  -- folder | file | web_link
  "type" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  -- Null only for the account root, which the vendor calls folder id "0" and
  -- names "All Files". Every fixture states that row rather than the fake
  -- synthesizing it, so the one item that exists before any write is data.
  "parentId" TEXT,
  "modified" TEXT NOT NULL,
  "content" BLOB,
  "sha1" TEXT,
  -- The vendor's `etag`, which it advances on every content write. Rendered as
  -- a string; stored as the number so a write is an increment, not a parse.
  "version" INTEGER NOT NULL DEFAULT 1,
  -- web_link only.
  "url" TEXT,
  -- Real Box transcodes many formats server-side and advertises the result as
  -- a `representation`. The fake advertises extracted_text only when a fixture
  -- attached one, so a mount that asks for representations on a file without
  -- one sees the empty list the vendor returns rather than a fabricated hit.
  "extractedText" TEXT,
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "id")
);

-- The user event stream behind GET /2.0/events. `seq` is the stream_position:
-- a read returns the rows after it, and `now` answers with the newest seq. The
-- source is rendered when the event is recorded, path_collection included,
-- because the vendor's event carries the item as it was when it happened: a
-- moved item at its new place, a trashed one in the Trash. Neither says where
-- the item was, which is exactly what a client has to remember for itself.
CREATE TABLE "BoxEvent" (
  "tenant" TEXT NOT NULL,
  "seq" INTEGER NOT NULL,
  "eventType" TEXT NOT NULL,
  "source" TEXT NOT NULL,
  "createdAt" TEXT NOT NULL,
  PRIMARY KEY ("tenant", "seq")
);

-- Schema for the Dropbox sim (world/typescript/src/sims/dropbox/). The vendor addresses
-- every item by its full path rather than by an id, so the path IS the key and
-- there is no parent column: a listing is a prefix query and a subtree delete
-- is a prefix delete. `id:<path>` is what the vendor's own `id` field looks
-- like on this sim, which is why nothing else needs to be stored for it.
--
-- A folder is a row with isFolder, not the absence of one. Real Dropbox has
-- explicit folder objects (create_folder_v2 answers with metadata for one), so
-- an empty folder has to survive a listing, which a derived-from-file-paths
-- folder set cannot do.
--
-- Content is a BLOB. The alternative -- a path on the host holding the bytes --
-- would put a second source of truth outside the run's SQLite file, and the
-- point of one file per run is that copying it copies the whole account.
--
-- `tenant` is one Dropbox ACCOUNT. The sim echoes the caller's refresh token
-- back from /oauth2/token as the access token, so `tenantFromBearer` reads the
-- account off the ordinary `Authorization: Bearer` header every RPC already
-- carries. That is faithful to OAuth (a refresh token identifies an account)
-- and it is what lets one shared server serve the several isolated accounts a
-- target mounts, which previously took several server PROCESSES.

CREATE TABLE "DropboxItem" (
  "tenant" TEXT NOT NULL,
  -- Always leading-slash, never trailing, exactly as the caller typed it.
  -- `path_lower` is derived on render rather than stored: SQLite's LIKE is
  -- case-insensitive for ASCII but its `=` is not, and storing both invites
  -- the two to disagree after a move.
  "path" TEXT NOT NULL,
  "isFolder" BOOLEAN NOT NULL,
  "content" BLOB,
  -- Rendered verbatim as `server_modified`. A file's stamp is the clock's at
  -- write time; a folder has none, because the vendor's folder metadata has no
  -- timestamp field at all.
  "modified" TEXT,
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "path")
);

-- list_folder and search_v2 both hand out an opaque cursor and both are
-- resumed on a later request, so the page they hold has to outlive the
-- request that made it. It lives in the run's own file rather than in process
-- memory so that a cursor is exactly as durable as the account it pages over.
--
-- `payload` is the remaining page as JSON. The vendor's cursor is opaque, so
-- the shape behind it is the sim's business; storing the snapshot is what
-- makes a listing stable against a concurrent write, which is what the vendor
-- documents (a cursor reads the tree as of when it was issued).
CREATE TABLE "DropboxCursor" (
  "tenant" TEXT NOT NULL,
  "token" TEXT NOT NULL,
  -- `list` or `search`. One table rather than two because the two differ only
  -- in what the payload holds, and a single `token` namespace is what the
  -- vendor presents.
  "kind" TEXT NOT NULL,
  "payload" TEXT NOT NULL,
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "token")
);

-- An upload session is several requests (start, append_v2 per chunk, finish)
-- and the file does not exist until finish commits it, so the bytes sent so
-- far live here between them, as durable as the account they will land in.
-- `closed` is set by a start or an append that passed `close`: a later append
-- is refused, while finish still commits.
CREATE TABLE "DropboxUploadSession" (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "content" BLOB NOT NULL DEFAULT X'',
  "closed" BOOLEAN NOT NULL DEFAULT 0,
  "seq" INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY ("tenant", "id")
);

-- list_folder/continue after a completed listing returns rows written since
-- the cursor's seq, including deletes. A tombstone keeps the path after the
-- item row is gone so a later continue can emit `.tag=deleted`.
CREATE TABLE "DropboxTombstone" (
  "tenant" TEXT NOT NULL,
  "path" TEXT NOT NULL,
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "path")
);

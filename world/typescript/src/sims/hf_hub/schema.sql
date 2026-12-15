-- Schema for the Hugging Face Hub sim (world/typescript/src/sims/hf_hub/). This is the
-- git-repository Hub (models, datasets, spaces), NOT the Buckets object store
-- that integ/server/hf_server.py already sims; the two share a vendor and
-- nothing else, so they do not share a table.
--
-- The Hub is git, and the tests exercise revisions: `--revision` pins a branch
-- or a tag, `repo tag create` makes one, and a commit has to move `main`
-- without moving a tag. So content is keyed by COMMIT, and a ref is a name
-- pointing at one. Keying blobs by branch name instead would make a tag a copy
-- rather than a pointer, and pinning a sha impossible.
--
-- `repo` is the flat key "{kind}s/{namespace}/{name}" on every child row,
-- with no foreign key declared: every lookup here already knows the repo it
-- is inside.
--
-- `tenant` is one Hub ACCOUNT, read off the bearer token, so two hosts sharing
-- this server never see each other's repositories.

CREATE TABLE "HfRepo" (
  "tenant" TEXT NOT NULL,
  -- models | datasets | spaces, the plural the api path spells.
  "kind" TEXT NOT NULL,
  "namespace" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "private" BOOLEAN NOT NULL DEFAULT false,
  -- Spaces only; the Hub requires it for one and rejects it for the others.
  "sdk" TEXT,
  "createdAt" TEXT NOT NULL,
  -- A folder of the world, by its path inside it, expanded into HfBlob rows
  -- by the sim's afterRows. The repo content has to arrive server-side because
  -- the mount is read-only: it used to be written THROUGH the mount by the
  -- harness, which a read-only mount refuses, and which was only ever
  -- possible because the mount had a write surface it should not have had.
  -- Named rather than inlined so the shared corpus stays one copy.
  "sourceDir" TEXT NOT NULL DEFAULT '',
  -- Counters the Hub keeps server-side. They are stored rather than derived
  -- because nothing in the repository implies them, and `hf models ls --sort
  -- downloads` orders on them.
  "downloads" INTEGER NOT NULL DEFAULT 0,
  "likes" INTEGER NOT NULL DEFAULT 0,
  -- A distinct Hub ranking value, not a synonym for likes: probed on
  -- /api/models?limit=1, Qwen3.8-Flash-Next reported likes 4033 and
  -- trendingScore 3938. Aliasing the two made `sort=trending_score` an
  -- advertised key no fixture could tell apart from `sort=likes`.
  "trendingScore" INTEGER NOT NULL DEFAULT 0,
  -- "", "auto" or "manual", the three values the Hub reports. Not a boolean:
  -- clients branch on which of the two gating flavours is in force.
  "gated" TEXT NOT NULL DEFAULT '',
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "kind", "namespace", "name")
);

CREATE TABLE "HfCommit" (
  "tenant" TEXT NOT NULL,
  "repo" TEXT NOT NULL,
  "sha" TEXT NOT NULL,
  "message" TEXT NOT NULL,
  "description" TEXT NOT NULL DEFAULT '',
  "createdAt" TEXT NOT NULL,
  -- Empty for the root commit. Kept so /commits can render a history and a
  -- fixture can state one without the sim inventing an order.
  "parent" TEXT NOT NULL DEFAULT '',
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "repo", "sha")
);

CREATE TABLE "HfRef" (
  "tenant" TEXT NOT NULL,
  "repo" TEXT NOT NULL,
  -- branch | tag. The Hub's /refs answers them under separate keys and
  -- `filter=tags` reads only the second, so the kind is data, not a prefix
  -- convention on the name.
  "refType" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "sha" TEXT NOT NULL,
  -- Tag annotation, "" for a branch and for a bare tag.
  "message" TEXT NOT NULL DEFAULT '',
  PRIMARY KEY ("tenant", "repo", "refType", "name")
);

CREATE TABLE "HfBlob" (
  "tenant" TEXT NOT NULL,
  "repo" TEXT NOT NULL,
  -- The commit this row belongs to. A commit copies its parent's rows
  -- forward with the change applied, which is what makes a tag a pointer:
  -- two refs on one sha read the same rows rather than two copies.
  "sha" TEXT NOT NULL,
  "path" TEXT NOT NULL,
  "content" BLOB NOT NULL,
  -- The git blob sha, which is what a non-LFS file's ETag carries and what
  -- the cache names its blob. Stored rather than derived so a fixture can
  -- pin one.
  "oid" TEXT NOT NULL,
  -- The LFS sha256, "" for an ordinary git blob. A file with one is served
  -- with `lfs` on its tree row, and its ETag is this rather than `oid`,
  -- which is the difference the download cache keys on.
  "lfsOid" TEXT NOT NULL DEFAULT '',
  -- Set only on an LFS row. 135 in the wild, and the trap this sim exists
  -- to keep honest: `size` is the CONTENT length, and reporting the pointer
  -- length there makes wc -c lie and truncates a copy.
  "pointerSize" INTEGER NOT NULL DEFAULT 0,
  -- The Xet content hash, "" for a file not stored on Xet. An LFS file in a
  -- Xet repo has one: its tree row carries `xetHash`, and resolve redirects
  -- to the Xet bridge, whose answer's ETag is this hash rather than either
  -- oid. The sim takes no Xet upload, so a row gets one only by being set.
  "xetHash" TEXT NOT NULL DEFAULT '',
  -- The commit that last touched this path, which `expand=true` renders and
  -- which is a Hub file's only source of an mtime.
  "lastCommit" TEXT NOT NULL,
  "lastModified" TEXT NOT NULL,
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "repo", "sha", "path")
);

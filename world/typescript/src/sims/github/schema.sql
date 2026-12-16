-- Schema for the github sim (world/typescript/src/sims/github/). It is the largest of the
-- services and the only one whose fixture is a DIRECTORY rather than a JSON
-- document: a repository's contents are 120 files of sample source, which read
-- and diff as source and would be unreviewable inlined into JSON. So
-- fixtures/github/v1/ is a MANIFEST naming directories under
-- integ/fixtures/, and afterSeed walks them into rows.
--
-- A manifest row carries what the python sim's `--repo owner/name=<dir>` flag
-- carried, but it is NOT that flag: the command line takes only --port and
-- --fixture, and the engine refuses anything else rather than seeding the default
-- and announcing a healthy server. A caller that used --repo, --metadata,
-- --commits or --no-create-repos names a fixture instead, and fixtures/github/
-- already holds three (v1, cli, empty).
--
-- Files are per BRANCH; the submodules a fixture seeds and the blobs are per
-- REPOSITORY. A gitlink is a path in a tree with no blob behind its sha, so a
-- staged tree keeps its own, and a branch reads its head commit's. A blob is
-- content-addressed, so two branches holding the same bytes name one blob.

CREATE TABLE "GithubRepo" (
  "tenant" TEXT NOT NULL,
  -- "owner/name". The vendor's own key, and what every route resolves by.
  "fullName" TEXT NOT NULL,
  "owner" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "defaultBranch" TEXT NOT NULL,
  -- What the repo and search endpoints report on top of the fresh-repository
  -- defaults: description, stargazers_count, language, topics. Free-form
  -- because a fixture states only the fields its task reads, and the renderer
  -- fills the rest.
  "metaJson" TEXT NOT NULL DEFAULT '{}',
  -- The check and status names branch protection requires of a pull request
  -- into the repository, a JSON array.
  "requiredChecksJson" TEXT NOT NULL DEFAULT '[]',
  -- Answer /contents listings with GitHub's truncation marker, which is a
  -- property of the repository as the fixture declares it, not of a request.
  "truncated" BOOLEAN NOT NULL DEFAULT false,
  -- Folder of the world whose files are this repository's contents, by its
  -- path inside it, or "" for a metadata-only repository. A fixture cannot
  -- state 120 files of sample source as JSON and stay reviewable, so it names
  -- the folder and afterRows walks it into GithubFile rows. This is also the
  -- column the python sim's `--repo owner/name=<dir>` flag set.
  "sourceDir" TEXT NOT NULL DEFAULT '',
  -- The branch that directory loads into, for a fixture whose repository has a
  -- second branch: the python sim spelled this `:into=<branch>`.
  "sourceBranch" TEXT NOT NULL DEFAULT '',
  -- The Pages site as JSON, "" for none. On the row so a rename carries it and
  -- a fork, a new row, starts without one, as on GitHub.
  "pagesJson" TEXT NOT NULL DEFAULT '',
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "fullName")
);

-- Branch existence, stored rather than derived from the files on a branch. A
-- branch with no files is a real branch: creating a ref on a repository that
-- has no content, or deleting the last file from one, leaves the branch behind
-- and every ref route still has to answer for it. Deriving the set from
-- GithubFile made those branches vanish.
CREATE TABLE "GithubBranch" (
  "pk" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  "tenant" TEXT NOT NULL,
  "repo" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  -- Where the ref points, as a commit sha, empty for a branch that carries
  -- only its synthesized root. A ref IS this pointer: which commits a branch
  -- has is the chain reachable from here, never a column on the commits.
  "headSha" TEXT NOT NULL DEFAULT '',
  "seq" INTEGER NOT NULL,
  CONSTRAINT "branches" FOREIGN KEY ("tenant", "repo") REFERENCES "GithubRepo" ("tenant", "fullName")
);
CREATE INDEX "GithubBranch_tenant_repo_idx" ON "GithubBranch" ("tenant", "repo");
CREATE UNIQUE INDEX "GithubBranch_tenant_repo_name_key" ON "GithubBranch" ("tenant", "repo", "name");

CREATE TABLE "GithubFile" (
  "pk" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  "tenant" TEXT NOT NULL,
  "repo" TEXT NOT NULL,
  "branch" TEXT NOT NULL,
  "path" TEXT NOT NULL,
  "data" BLOB NOT NULL,
  "seq" INTEGER NOT NULL,
  CONSTRAINT "files" FOREIGN KEY ("tenant", "repo") REFERENCES "GithubRepo" ("tenant", "fullName")
);
CREATE INDEX "GithubFile_tenant_repo_branch_idx" ON "GithubFile" ("tenant", "repo", "branch");

-- A gitlink: tree entry of type "commit", mode 160000, no size, and no blob
-- behind its sha. Repository-wide rather than per branch, which is how the
-- fixture's SUBMODULES manifest states it.
CREATE TABLE "GithubSubmodule" (
  "pk" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  "tenant" TEXT NOT NULL,
  "repo" TEXT NOT NULL,
  "path" TEXT NOT NULL,
  CONSTRAINT "submodules" FOREIGN KEY ("tenant", "repo") REFERENCES "GithubRepo" ("tenant", "fullName")
);
CREATE INDEX "GithubSubmodule_tenant_repo_idx" ON "GithubSubmodule" ("tenant", "repo");

-- A commit is immutable and belongs to no branch: it is reached by walking
-- parents back from a ref's head, which is why one commit can sit on many
-- branches at once and why abandoning one costs nothing but the pointer.
CREATE TABLE "GithubCommit" (
  "pk" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  "tenant" TEXT NOT NULL,
  "repo" TEXT NOT NULL,
  -- Derived from the content rather than stored by the fixture, so a mirror of
  -- a fixture answers the same sha twice. Content-addressed in the git sense:
  -- the tree, the people, the message and the PARENT decide it, never a
  -- position, so a sha can never be reproduced by a later commit taking a
  -- freed slot.
  "sha" TEXT NOT NULL,
  -- The first parent, empty at the start of a chain (the synthesized root).
  "parentSha" TEXT NOT NULL DEFAULT '',
  -- The parents after the first, in order, as a JSON list.
  "otherParentsJson" TEXT NOT NULL DEFAULT '[]',
  "message" TEXT NOT NULL,
  "authorLogin" TEXT NOT NULL,
  "date" TEXT NOT NULL,
  -- The staged tree this commit points at, for the git plumbing write path.
  -- Empty on a seeded commit, which has no staged tree behind it.
  "treeSha" TEXT NOT NULL DEFAULT '',
  -- The git author and committer as `POST /git/commits` supplied them, each a
  -- JSON {name, email, date}, empty when the caller named none. They are stored
  -- rather than derived because a git person is not the `authorLogin` above: an
  -- email is whatever the commit says, not a handle turned into a noreply
  -- address, and a date is the caller's to pin.
  "authorJson" TEXT NOT NULL DEFAULT '',
  "committerJson" TEXT NOT NULL DEFAULT '',
  "seq" INTEGER NOT NULL,
  CONSTRAINT "commits" FOREIGN KEY ("tenant", "repo") REFERENCES "GithubRepo" ("tenant", "fullName")
);
CREATE INDEX "GithubCommit_tenant_repo_idx" ON "GithubCommit" ("tenant", "repo");
CREATE INDEX "GithubCommit_tenant_repo_sha_idx" ON "GithubCommit" ("tenant", "repo", "sha");

CREATE TABLE "GithubIssue" (
  "pk" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  "tenant" TEXT NOT NULL,
  "repo" TEXT NOT NULL,
  "number" INTEGER NOT NULL,
  "title" TEXT NOT NULL,
  "body" TEXT NOT NULL DEFAULT '',
  "state" TEXT NOT NULL DEFAULT 'open',
  "user" TEXT NOT NULL,
  -- JSON arrays, because the vendor takes and reports them as lists of names
  -- and a link table would restate an order the caller already fixed.
  "labelsJson" TEXT NOT NULL DEFAULT '[]',
  "assigneesJson" TEXT NOT NULL DEFAULT '[]',
  -- Both empty until the issue first closes.
  "stateReason" TEXT NOT NULL DEFAULT '',
  "closedAt" TEXT NOT NULL DEFAULT '',
  "createdAt" TEXT NOT NULL,
  "updatedAt" TEXT NOT NULL,
  "seq" INTEGER NOT NULL,
  CONSTRAINT "issues" FOREIGN KEY ("tenant", "repo") REFERENCES "GithubRepo" ("tenant", "fullName")
);
CREATE INDEX "GithubIssue_tenant_repo_idx" ON "GithubIssue" ("tenant", "repo");

CREATE TABLE "GithubComment" (
  "metaJson" TEXT NOT NULL DEFAULT '{}',
  "pk" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  "tenant" TEXT NOT NULL,
  "repo" TEXT NOT NULL,
  "issueNumber" INTEGER NOT NULL,
  "id" INTEGER NOT NULL,
  "body" TEXT NOT NULL,
  "user" TEXT NOT NULL,
  "createdAt" TEXT NOT NULL,
  "seq" INTEGER NOT NULL,
  CONSTRAINT "comments" FOREIGN KEY ("tenant", "repo") REFERENCES "GithubRepo" ("tenant", "fullName")
);
CREATE INDEX "GithubComment_tenant_repo_issueNumber_idx" ON "GithubComment" ("tenant", "repo", "issueNumber");

CREATE TABLE "GithubPull" (
  "pk" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  "tenant" TEXT NOT NULL,
  "repo" TEXT NOT NULL,
  "number" INTEGER NOT NULL,
  "title" TEXT NOT NULL,
  "body" TEXT NOT NULL DEFAULT '',
  "state" TEXT NOT NULL DEFAULT 'open',
  "user" TEXT NOT NULL,
  "head" TEXT NOT NULL,
  "base" TEXT NOT NULL,
  "draft" BOOLEAN NOT NULL DEFAULT false,
  "merged" BOOLEAN NOT NULL DEFAULT false,
  -- The sha `gh pr checks` resolves its check runs and statuses against.
  "headSha" TEXT NOT NULL DEFAULT '',
  -- The seq of the repository the head branch lives in, which a rename keeps;
  -- -1 when it is this one or the head's own `owner:` names it.
  "headRepoSeq" INTEGER NOT NULL DEFAULT -1,
  -- Requested reviewers' logins, in request order.
  "reviewersJson" TEXT NOT NULL DEFAULT '[]',
  "createdAt" TEXT NOT NULL,
  "updatedAt" TEXT NOT NULL,
  "seq" INTEGER NOT NULL,
  CONSTRAINT "pulls" FOREIGN KEY ("tenant", "repo") REFERENCES "GithubRepo" ("tenant", "fullName")
);
CREATE INDEX "GithubPull_tenant_repo_idx" ON "GithubPull" ("tenant", "repo");

-- Per-pull numbering survives deletion. A deleted artifact keeps its number
-- with an empty history. A live history is newest first.
CREATE TABLE "GithubPullArtifact" (
  "pk" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  "tenant" TEXT NOT NULL,
  "repo" TEXT NOT NULL,
  "pullNumber" INTEGER NOT NULL,
  "id" INTEGER NOT NULL,
  "number" INTEGER NOT NULL,
  "name" TEXT NOT NULL,
  "type" TEXT NOT NULL DEFAULT 'generic',
  "creator" TEXT NOT NULL,
  "versionsJson" TEXT NOT NULL,
  CONSTRAINT "pullArtifacts" FOREIGN KEY ("tenant", "repo") REFERENCES "GithubRepo" ("tenant", "fullName")
);
CREATE UNIQUE INDEX "GithubPullArtifact_tenant_repo_pull_number_key" ON "GithubPullArtifact" ("tenant", "repo", "pullNumber", "number");
CREATE UNIQUE INDEX "GithubPullArtifact_tenant_id_key" ON "GithubPullArtifact" ("tenant", "id");

-- A submitted pull request review. `state` is the vendor's past-tense
-- spelling (APPROVED, CHANGES_REQUESTED, COMMENTED), which the event the
-- caller posted (APPROVE, REQUEST_CHANGES, COMMENT) decides.
CREATE TABLE "GithubReview" (
  "pk" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  "tenant" TEXT NOT NULL,
  "repo" TEXT NOT NULL,
  "pullNumber" INTEGER NOT NULL,
  "id" INTEGER NOT NULL,
  "user" TEXT NOT NULL,
  "body" TEXT NOT NULL DEFAULT '',
  "state" TEXT NOT NULL,
  "commitId" TEXT NOT NULL,
  "submittedAt" TEXT NOT NULL,
  "seq" INTEGER NOT NULL,
  CONSTRAINT "reviews" FOREIGN KEY ("tenant", "repo") REFERENCES "GithubRepo" ("tenant", "fullName")
);
CREATE INDEX "GithubReview_tenant_repo_pullNumber_idx" ON "GithubReview" ("tenant", "repo", "pullNumber");

-- A comment on one line of a pull request's diff, or on one file of it. A
-- review's comments carry that review's id; a reply carries the comment it
-- answers and inherits its place.
CREATE TABLE "GithubReviewComment" (
  "pk" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  "tenant" TEXT NOT NULL,
  "repo" TEXT NOT NULL,
  "pullNumber" INTEGER NOT NULL,
  "id" INTEGER NOT NULL,
  "reviewId" INTEGER NOT NULL DEFAULT 0,
  "inReplyTo" INTEGER NOT NULL DEFAULT 0,
  "user" TEXT NOT NULL,
  "body" TEXT NOT NULL,
  "path" TEXT NOT NULL,
  "line" INTEGER NOT NULL DEFAULT 0,
  "side" TEXT NOT NULL DEFAULT 'RIGHT',
  "startLine" INTEGER NOT NULL DEFAULT 0,
  "startSide" TEXT NOT NULL DEFAULT '',
  "subjectType" TEXT NOT NULL DEFAULT 'line',
  "commitId" TEXT NOT NULL,
  "diffHunk" TEXT NOT NULL DEFAULT '',
  "createdAt" TEXT NOT NULL,
  "seq" INTEGER NOT NULL,
  CONSTRAINT "reviewComments" FOREIGN KEY ("tenant", "repo") REFERENCES "GithubRepo" ("tenant", "fullName")
);
CREATE INDEX "GithubReviewComment_tenant_repo_pullNumber_idx" ON "GithubReviewComment" ("tenant", "repo", "pullNumber");

CREATE TABLE "GithubRelease" (
  "pk" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  "tenant" TEXT NOT NULL,
  "repo" TEXT NOT NULL,
  "id" INTEGER NOT NULL,
  "tagName" TEXT NOT NULL,
  "name" TEXT NOT NULL DEFAULT '',
  -- The commitish a release points at. Stored rather than derived, because a
  -- caller may name one and the default branch is only the fallback.
  "targetCommitish" TEXT NOT NULL,
  "body" TEXT NOT NULL DEFAULT '',
  "draft" BOOLEAN NOT NULL DEFAULT false,
  "prerelease" BOOLEAN NOT NULL DEFAULT false,
  "createdAt" TEXT NOT NULL,
  "seq" INTEGER NOT NULL,
  CONSTRAINT "releases" FOREIGN KEY ("tenant", "repo") REFERENCES "GithubRepo" ("tenant", "fullName")
);
CREATE INDEX "GithubRelease_tenant_repo_idx" ON "GithubRelease" ("tenant", "repo");

-- A registered workflow file's id and state; its name is read from the file.
CREATE TABLE "GithubWorkflow" (
  "pk" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  "tenant" TEXT NOT NULL,
  "repo" TEXT NOT NULL,
  "id" INTEGER NOT NULL,
  "path" TEXT NOT NULL,
  "state" TEXT NOT NULL DEFAULT 'active',
  "seq" INTEGER NOT NULL,
  CONSTRAINT "workflows" FOREIGN KEY ("tenant", "repo") REFERENCES "GithubRepo" ("tenant", "fullName")
);
CREATE INDEX "GithubWorkflow_tenant_repo_idx" ON "GithubWorkflow" ("tenant", "repo");

CREATE TABLE "GithubRun" (
  "pk" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  "tenant" TEXT NOT NULL,
  "repo" TEXT NOT NULL,
  "id" INTEGER NOT NULL,
  "name" TEXT NOT NULL,
  "displayTitle" TEXT NOT NULL DEFAULT '',
  "workflowId" INTEGER NOT NULL,
  "runNumber" INTEGER NOT NULL,
  "runAttempt" INTEGER NOT NULL DEFAULT 1,
  "event" TEXT NOT NULL DEFAULT 'push',
  "headBranch" TEXT NOT NULL,
  "headSha" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'completed',
  -- Both are null while a run is queued, which is what a dispatched run is
  -- until something completes it, so neither can be a plain String.
  "conclusion" TEXT,
  "createdAt" TEXT NOT NULL,
  "updatedAt" TEXT NOT NULL,
  "runStartedAt" TEXT,
  -- Jobs in the vendor's field names; each step's `log` is its archive text,
  -- and a job's `annotations` are its check run's.
  "jobsJson" TEXT NOT NULL DEFAULT '[]',
  -- Artifacts in the vendor's field names.
  "artifactsJson" TEXT NOT NULL DEFAULT '[]',
  "seq" INTEGER NOT NULL,
  CONSTRAINT "runs" FOREIGN KEY ("tenant", "repo") REFERENCES "GithubRepo" ("tenant", "fullName")
);
CREATE INDEX "GithubRun_tenant_repo_idx" ON "GithubRun" ("tenant", "repo");

CREATE TABLE "GithubCheck" (
  "pk" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  "tenant" TEXT NOT NULL,
  "repo" TEXT NOT NULL,
  "id" INTEGER NOT NULL,
  "name" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'completed',
  "conclusion" TEXT NOT NULL DEFAULT 'success',
  "startedAt" TEXT NOT NULL,
  "completedAt" TEXT NOT NULL,
  "detailsUrl" TEXT NOT NULL DEFAULT '',
  "summary" TEXT NOT NULL DEFAULT '',
  "appName" TEXT NOT NULL DEFAULT 'GitHub Actions',
  "sha" TEXT NOT NULL DEFAULT '',
  "seq" INTEGER NOT NULL,
  CONSTRAINT "checks" FOREIGN KEY ("tenant", "repo") REFERENCES "GithubRepo" ("tenant", "fullName")
);
CREATE INDEX "GithubCheck_tenant_repo_idx" ON "GithubCheck" ("tenant", "repo");

-- A Commit Status context, which a non-Actions CI provider publishes instead of
-- a Check Run. `gh pr checks` merges both, so the sim has to serve both.
CREATE TABLE "GithubStatus" (
  "pk" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  "tenant" TEXT NOT NULL,
  "repo" TEXT NOT NULL,
  "context" TEXT NOT NULL,
  "state" TEXT NOT NULL,
  "targetUrl" TEXT NOT NULL DEFAULT '',
  "description" TEXT NOT NULL DEFAULT '',
  "createdAt" TEXT NOT NULL,
  "updatedAt" TEXT NOT NULL,
  "sha" TEXT NOT NULL DEFAULT '',
  "seq" INTEGER NOT NULL,
  CONSTRAINT "statuses" FOREIGN KEY ("tenant", "repo") REFERENCES "GithubRepo" ("tenant", "fullName")
);
CREATE INDEX "GithubStatus_tenant_repo_idx" ON "GithubStatus" ("tenant", "repo");

-- A tree built by POST /git/trees and not yet pointed at by a branch. The write
-- path is build-a-tree, commit-it, move-the-ref, and only that last step may
-- change what a read returns, so a staged tree is its own table. Its sha is
-- its content's alone, so one tree is one row per fork network and two
-- unrelated repositories holding the same tree each have their own.
CREATE TABLE "GithubStagedTree" (
  "pk" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  "tenant" TEXT NOT NULL,
  "repo" TEXT NOT NULL,
  "sha" TEXT NOT NULL,
  "seq" INTEGER NOT NULL,
  CONSTRAINT "stagedTrees" FOREIGN KEY ("tenant", "repo") REFERENCES "GithubRepo" ("tenant", "fullName")
);
CREATE INDEX "GithubStagedTree_tenant_sha_idx" ON "GithubStagedTree" ("tenant", "sha");
CREATE UNIQUE INDEX "GithubStagedTree_tenant_repo_sha_key" ON "GithubStagedTree" ("tenant", "repo", "sha");

-- A blob entry holds bytes; a gitlink holds its target commit sha and no bytes.
CREATE TABLE "GithubStagedEntry" (
  "pk" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  "tenant" TEXT NOT NULL,
  "repo" TEXT NOT NULL,
  "treeSha" TEXT NOT NULL,
  "path" TEXT NOT NULL,
  "data" BLOB NOT NULL,
  "sha" TEXT NOT NULL DEFAULT '',
  "mode" TEXT NOT NULL DEFAULT '100644',
  "seq" INTEGER NOT NULL,
  CONSTRAINT "entries" FOREIGN KEY ("tenant", "repo", "treeSha") REFERENCES "GithubStagedTree" ("tenant", "repo", "sha")
);
CREATE INDEX "GithubStagedEntry_tenant_repo_treeSha_idx" ON "GithubStagedEntry" ("tenant", "repo", "treeSha");
CREATE INDEX "GithubStagedEntry_tenant_sha_idx" ON "GithubStagedEntry" ("tenant", "sha");

-- One directory of a staged tree under its own tree id, so an id an older
-- listing reported finds its snapshot in one lookup instead of by hashing
-- every snapshot the repository kept.
CREATE TABLE "GithubStagedDir" (
  "pk" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  "tenant" TEXT NOT NULL,
  "repo" TEXT NOT NULL,
  "treeSha" TEXT NOT NULL,
  "path" TEXT NOT NULL,
  "sha" TEXT NOT NULL,
  CONSTRAINT "dirs" FOREIGN KEY ("tenant", "repo", "treeSha") REFERENCES "GithubStagedTree" ("tenant", "repo", "sha")
);
CREATE INDEX "GithubStagedDir_tenant_repo_treeSha_idx" ON "GithubStagedDir" ("tenant", "repo", "treeSha");
CREATE INDEX "GithubStagedDir_tenant_sha_idx" ON "GithubStagedDir" ("tenant", "sha");

-- A blob `POST git/blobs` wrote. No tree holds it until a tree entry names
-- it, so it is kept apart from every tree, and a blob some tree already holds
-- is never written here.
CREATE TABLE "GithubBlob" (
  "pk" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  "tenant" TEXT NOT NULL,
  "repo" TEXT NOT NULL,
  "sha" TEXT NOT NULL,
  "data" BLOB NOT NULL,
  "seq" INTEGER NOT NULL,
  CONSTRAINT "blobs" FOREIGN KEY ("tenant", "repo") REFERENCES "GithubRepo" ("tenant", "fullName")
);
CREATE INDEX "GithubBlob_tenant_repo_idx" ON "GithubBlob" ("tenant", "repo");
CREATE INDEX "GithubBlob_tenant_sha_idx" ON "GithubBlob" ("tenant", "sha");

-- Server-wide state that belongs to no repository. One row per tenant, so the
-- `cli` fixture can refuse repository creation the way a fine-grained token
-- without Administration:write does while the default fixture allows it.
CREATE TABLE "GithubSetting" (
  "tenant" TEXT NOT NULL PRIMARY KEY,
  -- POST /user/repos answers 403 when false; fork and rename stay available.
  "createRepos" BOOLEAN NOT NULL DEFAULT true
);

-- An annotated tag object, which exists by its sha before any ref names it,
-- as it does in git.
CREATE TABLE "GithubTag" (
  "pk" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  "tenant" TEXT NOT NULL,
  "repo" TEXT NOT NULL,
  "sha" TEXT NOT NULL,
  "tag" TEXT NOT NULL,
  "message" TEXT NOT NULL,
  "objectSha" TEXT NOT NULL,
  "objectType" TEXT NOT NULL,
  "taggerJson" TEXT NOT NULL DEFAULT '',
  "seq" INTEGER NOT NULL,
  CONSTRAINT "tags" FOREIGN KEY ("tenant", "repo") REFERENCES "GithubRepo" ("tenant", "fullName")
);
CREATE INDEX "GithubTag_tenant_repo_idx" ON "GithubTag" ("tenant", "repo");

-- A ref under refs/tags/, pointing at a commit or at an annotated tag object.
CREATE TABLE "GithubTagRef" (
  "pk" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  "tenant" TEXT NOT NULL,
  "repo" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "sha" TEXT NOT NULL,
  "seq" INTEGER NOT NULL,
  CONSTRAINT "tagRefs" FOREIGN KEY ("tenant", "repo") REFERENCES "GithubRepo" ("tenant", "fullName")
);
CREATE INDEX "GithubTagRef_tenant_repo_idx" ON "GithubTagRef" ("tenant", "repo");
CREATE UNIQUE INDEX "GithubTagRef_tenant_repo_name_key" ON "GithubTagRef" ("tenant", "repo", "name");

-- An account a fixture states: the profile `/users/{login}` answers and user
-- search reads. An empty text field answers null.
CREATE TABLE "GithubAccount" (
  "pk" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  "tenant" TEXT NOT NULL,
  "login" TEXT NOT NULL,
  "type" TEXT NOT NULL DEFAULT 'User',
  "name" TEXT NOT NULL DEFAULT '',
  "email" TEXT NOT NULL DEFAULT '',
  "bio" TEXT NOT NULL DEFAULT '',
  "company" TEXT NOT NULL DEFAULT '',
  "blog" TEXT NOT NULL DEFAULT '',
  "location" TEXT NOT NULL DEFAULT '',
  "twitterUsername" TEXT NOT NULL DEFAULT '',
  "hireable" BOOLEAN NOT NULL DEFAULT false,
  "followers" INTEGER NOT NULL DEFAULT 0,
  "following" INTEGER NOT NULL DEFAULT 0,
  "publicGists" INTEGER NOT NULL DEFAULT 0,
  "createdAt" TEXT NOT NULL DEFAULT '2026-01-01T00:00:00Z',
  "updatedAt" TEXT NOT NULL DEFAULT '',
  "seq" INTEGER NOT NULL
);
CREATE UNIQUE INDEX "GithubAccount_tenant_login_key" ON "GithubAccount" ("tenant", "login");

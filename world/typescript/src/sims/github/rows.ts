// ========= Copyright 2026 @ Strukto.AI All Rights Reserved. =========
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.
// ========= Copyright 2026 @ Strukto.AI All Rights Reserved. =========

// A row of each table, as the engine's `select` reads it (schema.sql).

export interface GithubRepo {
  tenant: string
  fullName: string
  owner: string
  name: string
  defaultBranch: string
  metaJson: string
  requiredChecksJson: string
  truncated: boolean
  sourceDir: string
  sourceBranch: string
  pagesJson: string
  seq: number
}

export interface GithubBranch {
  pk: number
  tenant: string
  repo: string
  name: string
  headSha: string
  seq: number
}

export interface GithubFile {
  pk: number
  tenant: string
  repo: string
  branch: string
  path: string
  data: Uint8Array
  seq: number
}

export interface GithubSubmodule {
  pk: number
  tenant: string
  repo: string
  path: string
}

export interface GithubCommit {
  pk: number
  tenant: string
  repo: string
  sha: string
  parentSha: string
  otherParentsJson: string
  message: string
  authorLogin: string
  date: string
  treeSha: string
  authorJson: string
  committerJson: string
  seq: number
}

export interface GithubIssue {
  pk: number
  tenant: string
  repo: string
  number: number
  title: string
  body: string
  state: string
  user: string
  labelsJson: string
  assigneesJson: string
  stateReason: string
  closedAt: string
  createdAt: string
  updatedAt: string
  seq: number
}

export interface GithubComment {
  metaJson: string
  pk: number
  tenant: string
  repo: string
  issueNumber: number
  id: number
  body: string
  user: string
  createdAt: string
  seq: number
}

export interface GithubPull {
  pk: number
  tenant: string
  repo: string
  number: number
  title: string
  body: string
  state: string
  user: string
  head: string
  base: string
  draft: boolean
  merged: boolean
  headSha: string
  headRepoSeq: number
  reviewersJson: string
  createdAt: string
  updatedAt: string
  seq: number
}

export interface GithubPullArtifact {
  pk: number
  tenant: string
  repo: string
  pullNumber: number
  id: number
  number: number
  name: string
  type: string
  creator: string
  versionsJson: string
}

export interface GithubReview {
  pk: number
  tenant: string
  repo: string
  pullNumber: number
  id: number
  user: string
  body: string
  state: string
  commitId: string
  submittedAt: string
  seq: number
}

export interface GithubReviewComment {
  pk: number
  tenant: string
  repo: string
  pullNumber: number
  id: number
  reviewId: number
  inReplyTo: number
  user: string
  body: string
  path: string
  line: number
  side: string
  startLine: number
  startSide: string
  subjectType: string
  commitId: string
  diffHunk: string
  createdAt: string
  seq: number
}

export interface GithubRelease {
  pk: number
  tenant: string
  repo: string
  id: number
  tagName: string
  name: string
  targetCommitish: string
  body: string
  draft: boolean
  prerelease: boolean
  createdAt: string
  seq: number
}

export interface GithubWorkflow {
  pk: number
  tenant: string
  repo: string
  id: number
  path: string
  state: string
  seq: number
}

export interface GithubRun {
  pk: number
  tenant: string
  repo: string
  id: number
  name: string
  displayTitle: string
  workflowId: number
  runNumber: number
  runAttempt: number
  event: string
  headBranch: string
  headSha: string
  status: string
  conclusion: string | null
  createdAt: string
  updatedAt: string
  runStartedAt: string | null
  jobsJson: string
  artifactsJson: string
  seq: number
}

export interface GithubCheck {
  pk: number
  tenant: string
  repo: string
  id: number
  name: string
  status: string
  conclusion: string
  startedAt: string
  completedAt: string
  detailsUrl: string
  summary: string
  appName: string
  sha: string
  seq: number
}

export interface GithubStatus {
  pk: number
  tenant: string
  repo: string
  context: string
  state: string
  targetUrl: string
  description: string
  createdAt: string
  updatedAt: string
  sha: string
  seq: number
}

export interface GithubStagedTree {
  pk: number
  tenant: string
  repo: string
  sha: string
  seq: number
}

export interface GithubStagedEntry {
  pk: number
  tenant: string
  repo: string
  treeSha: string
  path: string
  data: Uint8Array
  sha: string
  mode: string
  seq: number
}

export interface GithubStagedDir {
  pk: number
  tenant: string
  repo: string
  treeSha: string
  path: string
  sha: string
}

export interface GithubBlob {
  pk: number
  tenant: string
  repo: string
  sha: string
  data: Uint8Array
  seq: number
}

export interface GithubSetting {
  tenant: string
  createRepos: boolean
}

export interface GithubTag {
  pk: number
  tenant: string
  repo: string
  sha: string
  tag: string
  message: string
  objectSha: string
  objectType: string
  taggerJson: string
  seq: number
}

export interface GithubTagRef {
  pk: number
  tenant: string
  repo: string
  name: string
  sha: string
  seq: number
}

export interface GithubAccount {
  pk: number
  tenant: string
  login: string
  type: string
  name: string
  email: string
  bio: string
  company: string
  blog: string
  location: string
  twitterUsername: string
  hireable: boolean
  followers: number
  following: number
  publicGists: number
  createdAt: string
  updatedAt: string
  seq: number
}

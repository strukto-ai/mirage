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

import { validateResolvedAuth, vfsInput } from '../../auth/input.ts'
import type { Auth } from '../../auth/types.ts'
import { GitHubRepository, GitHubClient } from '../../core/github/client.ts'
import { GitHubConfig } from '../../core/github/config.ts'
import { COMMIT_SHA, WALK_LIMIT } from '../../core/github/constants.ts'
import {
  batchRead as githubBatchRead,
  readStream as githubStream,
} from '../../core/github/fs/read.ts'
import {
  readdir as githubReaddir,
  readTree as githubReadTree,
} from '../../core/github/fs/readdir.ts'
import { filesContaining as githubFilesContaining } from '../../core/github/search.ts'
import { stat as githubStat } from '../../core/github/fs/stat.ts'
import { type ByteSource } from '../../io/types.ts'
import type { DirListing, FileStat, PathSpec } from '../../types.ts'
import { ListingVersion, VFSName } from '../../types.ts'
import { VFS } from '../base.ts'
import { parseConfigWithSchema, type RedactedSchema } from '../secrets.ts'
import type { Handed } from '../types.ts'

export interface GitHubVFSState {
  type: string
  config: RedactedSchema<typeof GitHubConfig>
  defaultBranch: string | null
  truncated: boolean
}

/**
 * The commit a ref pins every listing at, when it names one outright. Only a
 * full 40- or 64-hex string can be a commit; GitHub answers shas lowercase,
 * so the pin is lowercased to compare with what it stores. Listings are
 * stored at the head their tree answered, so a ref is served unchecked only
 * when its listing was fetched at that sha. github.com refuses a branch or
 * tag named with 40 or 64 hex characters (HTTP 422), so such a ref always
 * names a commit, which cannot move; a GitHub Enterprise host behind
 * `baseUrl` is assumed to refuse them too.
 */
function pinOf(ref: string | null | undefined): string | null {
  if (ref === undefined || ref === null) return null
  const lowered = ref.toLowerCase()
  return COMMIT_SHA.test(lowered) ? lowered : null
}

export class GitHubVFS extends VFS {
  override readonly name: string = VFSName.GITHUB
  override readonly cachesReads: boolean = true
  // The git tree API reports the exact blob size for every file; the
  // blob read returns those same bytes, and submodule gitlinks (which
  // have no size and no blob) are excluded from the tree.
  override readonly sizesAlwaysKnown: boolean = true
  // stat and a read both stamp the content-addressed blob sha.
  override readonly supportsSnapshot: boolean = true
  override readonly readRevalidatable: boolean = true
  // One version covers every listing: the head commit the ref resolves to,
  // which the tree response names as its top-level sha and the root stat
  // answers with one shallow request.
  override readonly listingVersion: ListingVersion = ListingVersion.MOUNT
  override readonly listingsPin: string | null
  override readonly indexTtl: number = 86_400
  override readonly wholeWordSearch: boolean = true
  override readonly searchNeedsWalkLimit: boolean = true
  readonly config: GitHubConfig
  override readonly client: GitHubRepository
  override walkLimit: number = WALK_LIMIT

  /** Construct offline with resolved credentials. Use buildVfs to resolve secret pointers. */
  constructor(input: GitHubConfig & { auth?: Auth | null }) {
    super()
    const fields = vfsInput('github', input)
    if (input.auth != null) validateResolvedAuth('github', fields)
    const config = parseConfigWithSchema(GitHubConfig, fields)
    this.config = config
    this.listingsPin = pinOf(config.ref)
    // An unset field arrives as null from a Python snapshot and as undefined
    // from TypeScript's. The account and client take neither.
    const account = new GitHubClient({
      ...(config.token === undefined || config.token === null ? {} : { token: config.token }),
      ...(config.app === undefined || config.app === null ? {} : { app: config.app }),
      ...(config.timeout === undefined ? {} : { timeout: config.timeout }),
      ...(config.baseUrl === undefined || config.baseUrl === null
        ? {}
        : { baseUrl: config.baseUrl }),
    })
    this.client = new GitHubRepository({
      account,
      owner: config.owner,
      repo: config.repo,
      ...(config.ref === undefined || config.ref === null ? {} : { ref: config.ref }),
    })
  }

  override readonly handed = {
    readdir: ['entry'],
    read: ['entry'],
    batchRead: ['entry'],
    stat: ['entry', 'index'],
  } as const

  override readdir(path: PathSpec, handed?: Handed): Promise<DirListing> {
    return githubReaddir(this.client, path, handed?.entry)
  }

  // eslint-disable-next-line @typescript-eslint/require-await
  override async read(path: PathSpec, handed?: Handed): Promise<ByteSource> {
    return githubStream(this.client, path, handed?.entry)
  }

  override batchRead(
    paths: PathSpec[],
    limit: number,
    handed?: readonly Handed[],
  ): Promise<Map<string, Uint8Array>> {
    return githubBatchRead(this.client, paths, limit, handed)
  }

  override stat(path: PathSpec, handed?: Handed): Promise<FileStat> {
    return githubStat(this.client, path, handed?.entry, handed?.index)
  }

  override readTree(path: PathSpec): Promise<Map<string, FileStat> | null> {
    return githubReadTree(this.client, path)
  }

  override filesContaining(
    path: PathSpec,
    text: string,
    opts: { wholeWord: boolean; ignoreCase: boolean },
  ): Promise<PathSpec[] | null> {
    if (!opts.wholeWord || this.walkLimit < 0) return Promise.resolve(null)
    return githubFilesContaining(this.client, text, [path])
  }

  override getState(): Promise<GitHubVFSState> {
    return Promise.resolve({
      ...this.configState(GitHubConfig, this.config),
      defaultBranch: this.client.defaultBranch,
      truncated: this.client.truncated,
    })
  }
}

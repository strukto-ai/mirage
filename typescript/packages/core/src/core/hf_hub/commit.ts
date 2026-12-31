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

import { encodeBase64 } from '../../stdlib/base64.ts'
import { Digest } from '../../stdlib/hashlib.ts'
import { asObject } from '../../utils/records.ts'
import type { HfHubClient } from './client.ts'
import { apiUrl, hubPost, hubPostNdjson, revSegment } from './transport.ts'
import { COMMIT_CHUNK, DEFAULT_COMMIT_MESSAGE, PREUPLOAD_SAMPLE_BYTES } from './constants.ts'
import { HfHubError } from './errors.ts'
import { compareCodePoints } from '../../stdlib/str.ts'

// The upload modes the Hub's preupload endpoint answers with. "regular" is a
// git blob and rides inline in the commit; the other two are out-of-band
// uploads that must happen BEFORE the commit references them.
const REGULAR = 'regular'

/** One file a commit adds or replaces. */
export interface Addition {
  path: string
  data: Uint8Array
}

interface UploadInfo {
  mode: string
  oid: string | undefined
  ignore: boolean
}

/** Hash bytes the way the preupload endpoint identifies their content. */
export function contentOid(data: Uint8Array, mode: string): string {
  const hash = new Digest(mode === REGULAR ? 'sha1' : 'sha256')
  try {
    if (mode === REGULAR) hash.update(new TextEncoder().encode(`blob ${String(data.byteLength)}\0`))
    hash.update(data)
    return hash.digest()
  } finally {
    hash.close()
  }
}

/**
 * A write the Hub will only accept through the LFS/Xet upload path.
 *
 * Thrown rather than papered over, because the alternative is a commit that
 * references content the Hub never received: the file would appear in the
 * tree and every read of it would fail. Which files land here is the
 * repository's own `.gitattributes` plus a size threshold, so it is the
 * repo's decision, not a fixed byte count this code could apply.
 */
export class LfsRequiredError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'LfsRequiredError'
  }
}

/** The commit endpoint for one revision. */
export function commitUrl(client: HfHubClient): string {
  return apiUrl(
    client.endpoint,
    client.repoType,
    client.repoId,
    `/commit/${revSegment(client.revision)}`,
  )
}

/**
 * Ask the Hub how each file must be uploaded and what it replaces.
 *
 * The Hub decides regular-vs-LFS-vs-Xet from the repository's
 * `.gitattributes` and the file's size, so it is asked rather than guessed. It
 * only needs the first bytes to sniff the type, which is why a sample rather
 * than the content is sent.
 */
export async function preupload(
  client: HfHubClient,
  additions: Addition[],
  params?: Record<string, string>,
): Promise<Map<string, UploadInfo>> {
  const info = new Map<string, UploadInfo>()
  if (additions.length === 0) return info
  const url = apiUrl(
    client.endpoint,
    client.repoType,
    client.repoId,
    `/preupload/${revSegment(client.revision)}`,
  )
  const ignoreFile = additions.find((add) => add.path === '.gitignore')
  const gitIgnore =
    ignoreFile === undefined
      ? undefined
      : new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(ignoreFile.data)
  for (let start = 0; start < additions.length; start += COMMIT_CHUNK) {
    const chunk = additions.slice(start, start + COMMIT_CHUNK)
    const body = {
      ...(gitIgnore === undefined ? {} : { gitIgnore }),
      files: chunk.map((add) => ({
        path: add.path,
        sample: encodeBase64(add.data.slice(0, PREUPLOAD_SAMPLE_BYTES)),
        size: add.data.length,
      })),
    }
    const data = await hubPost(client.account, url, body, params)
    const rows = asObject(data).files
    if (!Array.isArray(rows))
      throw new HfHubError('preupload answered no file list', 0, 'InvalidResponse')
    const requested = new Set(chunk.map((add) => add.path))
    for (const row of rows) {
      const { path, uploadMode: mode, shouldIgnore: ignore, oid } = asObject(row)
      if (
        typeof path !== 'string' ||
        !requested.has(path) ||
        info.has(path) ||
        (mode !== REGULAR && mode !== 'lfs' && mode !== 'xet') ||
        typeof ignore !== 'boolean' ||
        (oid != null && typeof oid !== 'string')
      ) {
        throw new HfHubError('invalid preupload file', 0, 'InvalidResponse')
      }
      info.set(path, { mode, oid: oid ?? undefined, ignore })
    }
  }
  return info
}

/**
 * Serialize one commit as newline-delimited JSON.
 *
 * The header line comes first and carries the message; every operation is one
 * line after it. This is the Hub's own shape, not a convention chosen here.
 */
export function payload(
  additions: Addition[],
  deletions: string[],
  message: string,
  description = '',
): Uint8Array<ArrayBuffer> {
  const header = { summary: message, description }
  const lines: Record<string, unknown>[] = [{ key: 'header', value: header }]
  for (const add of additions) {
    lines.push({
      key: 'file',
      value: { content: encodeBase64(add.data), path: add.path, encoding: 'base64' },
    })
  }
  for (const path of deletions) lines.push({ key: 'deletedFile', value: { path } })
  return new TextEncoder().encode(lines.map((line) => `${JSON.stringify(line)}\n`).join(''))
}

/**
 * Apply one commit to the repository.
 *
 * Every addition is checked against the preupload endpoint first, and a file
 * the Hub wants uploaded out of band is refused here rather than referenced by
 * a commit whose content never arrived.
 */
export async function commit(
  client: HfHubClient,
  options: {
    additions?: Addition[]
    deletions?: string[]
    message?: string
    description?: string
    createPr?: boolean
  } = {},
): Promise<Record<string, unknown> | undefined> {
  const params = options.createPr === true ? { create_pr: '1' } : undefined
  const info = await preupload(client, options.additions ?? [], params)
  const adds: Addition[] = []
  const heavy: string[] = []
  for (const add of options.additions ?? []) {
    const remote = info.get(add.path)
    if (remote === undefined)
      throw new HfHubError('incomplete preupload response', 0, 'InvalidResponse')
    const mode = add.data.length === 0 ? REGULAR : remote.mode
    if (remote.ignore || remote.oid === contentOid(add.data, mode)) continue
    adds.push(add)
    if (mode !== REGULAR) heavy.push(add.path)
  }
  heavy.sort(compareCodePoints)
  if (heavy.length > 0) {
    throw new LfsRequiredError(
      `${client.repoId}: the Hub requires LFS or Xet for ${heavy.join(', ')}. ` +
        'Use the official Hugging Face CLI outside Mirage.',
    )
  }
  if (adds.length === 0 && (options.deletions?.length ?? 0) === 0) return undefined
  const body = payload(
    adds,
    options.deletions ?? [],
    options.message ?? DEFAULT_COMMIT_MESSAGE,
    options.description ?? '',
  )
  const data = await hubPostNdjson(client.account, commitUrl(client), body, params)
  return asObject(data)
}

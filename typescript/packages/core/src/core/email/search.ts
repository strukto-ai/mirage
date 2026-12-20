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

import { ROOT } from '../hierarchy/scope.ts'
import type { PathSpec } from '../../types.ts'
import { mountedPath } from '../../utils/key_prefix.ts'
import { recordQueries } from '../../utils/record_search.ts'
import type { EmailAccessor } from '../../accessor/email.ts'
import type { fetchMessage } from './client.ts'
import { fetchHeaders, listMessageUids, quoteString } from './client.ts'
import { listFolders } from './folders.ts'
import { dateBucket, msgFilename } from './fs/readdir.ts'
import { detectScope, NATIVE_KINDS } from './scope.ts'
import { getLogger } from '../../utils/log.ts'

const logger = getLogger('mirage.core.email.search')

// What a mounted .email.json holds besides the headers and body IMAP
// searches: its key names, JSON literals, the system flags and the name an
// unnamed attachment is given.
const RECORD_KEYS: ReadonlySet<string> = new Set([
  'from',
  'name',
  'email',
  'reply_to',
  'to',
  'cc',
  'subject',
  'date',
  'body_text',
  'body_html',
  'snippet',
  'message_id',
  'in_reply_to',
  'references',
  'has_attachments',
  'attachments',
  'filename',
  'content_type',
  'size',
  'uid',
  'flags',
  'true',
  'false',
  'null',
  'seen',
  'answered',
  'flagged',
  'deleted',
  'draft',
  'recent',
  'unnamed',
])

interface SearchMessagesOptions {
  text?: string | null
  subject?: string | null
  fromAddr?: string | null
  toAddr?: string | null
  since?: string | null
  before?: string | null
  unseen?: boolean
}

/**
 * Spells the search as one IMAP SEARCH key sequence.
 *
 * Every text-valued key carries its value as a quoted string, so a quote
 * or backslash inside it stays part of the value instead of ending it
 * early and turning the rest into search keys. Dates are bare atoms, as
 * the grammar has them.
 */
export function buildSearchCriteria(opts: SearchMessagesOptions): string {
  const parts: string[] = []
  if (opts.unseen === true) parts.push('UNSEEN')
  if (opts.text !== undefined && opts.text !== null && opts.text !== '') {
    parts.push(`TEXT ${quoteString(opts.text)}`)
  }
  if (opts.subject !== undefined && opts.subject !== null && opts.subject !== '') {
    parts.push(`SUBJECT ${quoteString(opts.subject)}`)
  }
  if (opts.fromAddr !== undefined && opts.fromAddr !== null && opts.fromAddr !== '') {
    parts.push(`FROM ${quoteString(opts.fromAddr)}`)
  }
  if (opts.toAddr !== undefined && opts.toAddr !== null && opts.toAddr !== '') {
    parts.push(`TO ${quoteString(opts.toAddr)}`)
  }
  if (opts.since !== undefined && opts.since !== null && opts.since !== '') {
    parts.push(`SINCE ${opts.since}`)
  }
  if (opts.before !== undefined && opts.before !== null && opts.before !== '') {
    parts.push(`BEFORE ${opts.before}`)
  }
  return parts.length > 0 ? parts.join(' ') : 'ALL'
}

async function searchMessages(
  accessor: EmailAccessor,
  folder: string,
  opts: SearchMessagesOptions = {},
  maxResults: number | null = null,
): Promise<string[]> {
  const criteria = buildSearchCriteria(opts)
  return listMessageUids(accessor, folder, criteria, maxResults)
}

export function buildVfsPath(
  prefix: string,
  folder: string,
  msg: Awaited<ReturnType<typeof fetchMessage>>,
): string {
  const dateStr = dateBucket(msg)
  // The same builder readdir names the file with, not a second spelling of
  // it: the subject's budget depends on the uid and the suffix, so a hit
  // composed here from a bare `sanitize` pointed at a path that does not
  // exist as soon as a long subject was trimmed differently.
  const filename = msgFilename(msg.subject !== '' ? msg.subject : 'No Subject', msg.uid)
  return [prefix, folder, dateStr, filename].filter((p) => p !== '').join('/')
}

/**
 * The message files under `under` IMAP SEARCH TEXT names.
 *
 * IMAP matches a substring of the headers or body in any case, so each hit
 * is a message that may hold `text`; its file is named from its Subject and
 * Date, fetched alone. The root is asked folder by folder, and a day for its
 * whole folder. null when a scope is not the root, a folder or a day, when
 * `text` could match the JSON outside the
 * headers and body (`recordQueries`), when more than `maxMessages` match (the
 * newest would leave out older ones a cached listing still holds), or when
 * the server fails. Mirrors Python's `files_containing`.
 */
export async function filesContaining(
  accessor: EmailAccessor,
  text: string,
  under: readonly PathSpec[],
  wholeWord: boolean,
): Promise<PathSpec[] | null> {
  const queries = recordQueries(text, RECORD_KEYS, wholeWord)
  if (queries === null) return null
  const found: PathSpec[] = []
  const scopes: PathSpec[] = []
  for (const scope of under) {
    if (detectScope(scope).kind !== ROOT) {
      scopes.push(scope)
      continue
    }
    let folders: string[]
    try {
      folders = await listFolders(accessor)
    } catch (err) {
      logger.debug?.(`imap search failed (${String(err)}); reading every file`)
      return null
    }
    for (const name of folders) scopes.push(mountedPath(scope, `/${name}`))
  }
  for (const scope of scopes) {
    const match = detectScope(scope)
    const folder = match.slots.folder
    if (!NATIVE_KINDS.has(match.kind) || folder === undefined) return null
    const segment = scope.mountPath.replace(/^\/+/, '').split('/')[0] ?? ''
    const cap = accessor.config.maxMessages
    let named: Awaited<ReturnType<typeof fetchMessage>>[]
    try {
      const uids = new Set<string>()
      for (const query of queries) {
        const hits = await searchMessages(accessor, folder, { text: query }, cap + 1)
        if (hits.length > cap) return null
        for (const uid of hits) uids.add(uid)
      }
      const ordered = [...uids].sort((a, b) => Number(a) - Number(b))
      named = await fetchHeaders(accessor, folder, ordered, true)
    } catch (err) {
      logger.debug?.(`imap search failed (${String(err)}); reading every file`)
      return null
    }
    for (const msg of named) found.push(mountedPath(scope, `/${buildVfsPath('', segment, msg)}`))
  }
  return found
}

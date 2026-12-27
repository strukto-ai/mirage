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
import { UsageError } from '../../../errors.ts'
import type { FlagView } from '../../../spec/index.ts'
import { IOResult } from '../../../../io/types.ts'
import { yieldBytes } from '../../../../io/stream.ts'
import type { ByteSource } from '../../../../io/types.ts'
import type { HfAccountClient } from '../../../../core/hf_hub/client.ts'
import { API_SEGMENTS, EMPTY_COMMIT_WARNING } from '../../../../core/hf_hub/constants.ts'
import { HfHubError } from '../../../../core/hf_hub/transport.ts'
import { encodeText } from '../../../../shell/bytes.ts'

const DEFAULT_REPO_TYPE = 'model'

/**
 * hf 1.16.4 rejects even identical repeats before Click handles help.
 * Direct handler calls still need the same check on the parsed flags.
 */
export function outputFormat(fl: FlagView): string {
  const [first, second] = fl.texts('format', 'json', 'quiet')
  if (first && second) {
    throw new UsageError(`Error: '--${first[0]}' and '--${second[0]}' are mutually exclusive.`)
  }
  if (!first) return 'auto'
  return first[0] === 'format' ? first[1] : first[0]
}

/** Match json.dumps spacing and ASCII escaping for a flat CLI result. */
export function jsonRow(fields: Record<string, string>): string {
  const parts = Object.entries(fields).map(([k, v]) => `${JSON.stringify(k)}: ${JSON.stringify(v)}`)
  return `{${parts.join(', ')}}`.replace(
    /[\x7f-\uffff]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`,
  )
}

export function resultText(mode: string, label: string, fields: Record<string, string>): string {
  if (mode === 'quiet') return `${Object.values(fields)[0] ?? ''}\n`
  if (mode === 'json') return `${jsonRow(fields)}\n`
  const entries = Object.entries(fields)
  if (mode === 'agent') return entries.map(([k, v]) => `${k}=${v}`).join(' ') + '\n'
  return `✓ ${label}\n` + entries.map(([k, v]) => `  ${k}: ${v}\n`).join('')
}

/** The repo kind a line names, defaulting the way upstream does. */
export function repoTypeOf(fl: FlagView): string {
  const value = fl.asStr('repo_type') ?? DEFAULT_REPO_TYPE
  if (!(value in API_SEGMENTS)) throw new UsageError(`invalid repo type: ${value}`)
  return value
}

/**
 * Refuse a line that left a required operand empty.
 *
 * Installed CLI invocations validate required arguments before calling
 * the handler. This guard also protects direct handler calls from reaching
 * the Hub with an incomplete request.
 */
export function requireOperands(texts: readonly string[], names: readonly string[]): void {
  const missing = names.slice(texts.length)
  if (missing.length > 0) {
    throw new UsageError(`the following arguments are required: ${missing.join(', ')}`)
  }
}

export function textOut(text: string, stderr = ''): [ByteSource, IOResult] {
  return [
    yieldBytes(encodeText(text)),
    new IOResult(stderr === '' ? {} : { stderr: encodeText(stderr) }),
  ]
}

export function pullRequestResult(
  reply: Record<string, unknown> | undefined,
  warnings = '',
): [ByteSource, IOResult] {
  if (reply === undefined) return textOut('', warnings + EMPTY_COMMIT_WARNING)
  const url = reply.pullRequestUrl
  if (typeof url !== 'string' || url.trim() === '') {
    throw new HfHubError('Hub response did not confirm a pull request', 0, 'InvalidResponse')
  }
  return textOut(`${url}\n`, warnings)
}

/**
 * Refuse a verb that cannot work anonymously, before it is tried.
 *
 * The Hub answers 401 "Invalid username or password." for an unauthenticated
 * write, which reads as a wrong credential rather than as a missing one.
 */
export function requireToken(account: HfAccountClient, what: string): void {
  if (account.token === undefined || account.token === '') {
    throw new UsageError(`${what} requires a token; set \`token\` on the \`hf\` install`)
  }
}

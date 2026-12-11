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

import * as z from 'zod'
import { fnmatchcase } from '../../utils/fnmatch.ts'
import { isPlainObject } from '../../utils/records.ts'
import { MOUNT_SYNC_MODES, type MountSyncConfig } from './types.ts'

/** Why `pattern` is outside the glob grammar the guest matches, or undefined when it is inside. */
export function globError(pattern: string): string | undefined {
  if (pattern === '') return 'must not be empty'
  if (pattern.startsWith('!')) return 'must not start with !'
  if (pattern.includes('\0')) return 'must not contain NUL'
  if (pattern.startsWith('/') || pattern.endsWith('/')) return "must not start or end with '/'"
  for (const part of pattern.split('/')) {
    if (part === '' || part === '.' || part === '..') {
      return "must not have an empty, '.' or '..' component"
    }
    if (part !== '**' && part.includes('**')) return "may use '**' only as a whole component"
  }
  return undefined
}

/** What a synced mount excludes when its config names no `exclude`. */
export const DEFAULT_EXCLUDE: readonly string[] = Object.freeze([
  'node_modules',
  '__pycache__',
  '.venv',
])

// A pattern matches the one-component path `.git` when its parts other than
// `**` are at most one component that matches `.git`.
function matchesRootGit(patterns: readonly string[]): boolean {
  return patterns.some((pattern) => {
    const parts = pattern.split('/').filter((part) => part !== '**')
    return parts.length === 0 || (parts.length === 1 && fnmatchcase('.git', parts[0] ?? ''))
  })
}

/** Whether these rules would make the replica's own `.git` scratch. */
export function excludesGit(exclude: readonly string[], include: readonly string[]): boolean {
  return matchesRootGit(exclude) && !matchesRootGit(include)
}

const globs = z.array(
  z.string().superRefine((glob, context) => {
    const message = globError(glob)
    if (message !== undefined) context.addIssue({ code: 'custom', message })
  }),
)
const SCHEMA = z.strictObject({
  mode: z.enum(MOUNT_SYNC_MODES),
  exclude: globs.optional(),
  include: globs.default([]),
}) satisfies z.ZodType<
  Omit<MountSyncConfig, 'exclude'> & { readonly exclude?: readonly string[] | undefined }
>

export function checkMountSync(value: unknown, where = 'sync'): MountSyncConfig {
  if (value === false) throw new Error(`${where}: false is invalid; use sync: never`)
  const block = typeof value === 'string' ? { mode: value } : value
  if (!isPlainObject(block)) {
    throw new Error(`${where} must be lifecycle, command, never, or a mapping`)
  }
  const parsed = SCHEMA.safeParse(block)
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map(({ path, message }) => (path.length === 0 ? message : `${path.join('.')}: ${message}`))
      .join(', ')
    throw new Error(`${where}: ${detail}`)
  }
  const { mode, include } = parsed.data
  const exclude = parsed.data.exclude ?? (mode === 'never' ? [] : [...DEFAULT_EXCLUDE])
  if (mode === 'never' && (exclude.length > 0 || include.length > 0)) {
    throw new Error(`${where}: never does not accept non-empty exclude or include`)
  }
  if (excludesGit(exclude, include)) {
    throw new Error(`${where}: exclude must not exclude .git unless include keeps it`)
  }
  return Object.freeze({
    mode,
    exclude: Object.freeze(exclude),
    include: Object.freeze(include),
  })
}

export function dumpMountSync(sync: MountSyncConfig): MountSyncConfig {
  return { mode: sync.mode, exclude: [...sync.exclude], include: [...sync.include] }
}

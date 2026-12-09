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
import { isPlainObject } from '../../utils/records.ts'
import { MOUNT_SYNC_MODES, type MountSyncConfig } from './types.ts'

const globs = z.array(
  z
    .string()
    .min(1, 'must not be empty')
    .refine((glob) => !glob.startsWith('!'), 'must not start with !'),
)
const SCHEMA = z.strictObject({
  mode: z.enum(MOUNT_SYNC_MODES),
  exclude: globs.default([]),
  include: globs.default([]),
}) satisfies z.ZodType<MountSyncConfig>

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
  const { mode, exclude, include } = parsed.data
  if (mode === 'never' && (exclude.length > 0 || include.length > 0)) {
    throw new Error(`${where}: never does not accept non-empty exclude or include`)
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

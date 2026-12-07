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
import { MOUNT_SYNC_MODES } from './constants.ts'
import type { MountSyncConfig } from './types.ts'

const SCHEMA = z.strictObject({
  mode: z.enum(MOUNT_SYNC_MODES),
  ignore: z.array(z.string()).default([]),
  include: z
    .array(z.string().refine((glob) => !glob.startsWith('!'), 'must not start with !'))
    .default([]),
}) satisfies z.ZodType<MountSyncConfig>

export function checkMountSync(value: unknown, where = 'sync'): MountSyncConfig {
  if (value === false) throw new Error(`${where}: false is invalid; use sync: never`)
  const block = typeof value === 'string' ? { mode: value } : value
  if (!isPlainObject(block)) {
    throw new Error(`${where} must be lifecycle, command, never, or a mapping`)
  }
  if (
    block.mode === 'never' &&
    (Object.hasOwn(block, 'ignore') || Object.hasOwn(block, 'include'))
  ) {
    throw new Error(`${where}: never does not accept ignore or include`)
  }
  const parsed = SCHEMA.safeParse(block)
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map(({ path, message }) => (path.length === 0 ? message : `${path.join('.')}: ${message}`))
      .join(', ')
    throw new Error(`${where}: ${detail}`)
  }
  return Object.freeze({
    mode: parsed.data.mode,
    ignore: Object.freeze(parsed.data.ignore),
    include: Object.freeze(parsed.data.include),
  })
}

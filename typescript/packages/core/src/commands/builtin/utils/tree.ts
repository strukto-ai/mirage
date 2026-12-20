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

import { classify } from '../../../errors/classify.ts'
import { isFsError } from '../../../errors/fs.ts'
import type { FsCondition } from '../../../errors/types.ts'
import type { DispatchFn } from '../../../runtime/types.ts'
import { PathSpec } from '../../../types.ts'
import { UsageError } from '../../errors.ts'
import { getLogger } from '../../../utils/log.ts'

const logger = getLogger('mirage.commands.builtin.utils.tree')

// The conditions under which a guard's path reaches no directory to walk.
const REPORTED_BY_WALK: ReadonlySet<FsCondition> = new Set([
  'ENOENT',
  'ENOTDIR',
  'ELOOP',
  'EACCES',
  'EPERM',
])

/**
 * Let the mount that owns `path` refuse a command about to read every file
 * under it. The mount is asked at the resolved path: the command already
 * judged the spelling it was typed in, and reports a path that reaches no
 * directory (missing, not one, a link loop) itself. The mount refuses by
 * rejecting, which becomes the command's own error, `command: message` and
 * its trouble status, `exitCode` (1, or 2 for a command whose 1 says its
 * operands differ), on one mount or across several; any other filesystem
 * error stays one. Mirrors Python's `before_full_walk`.
 */
export async function beforeFullWalk(
  dispatch: DispatchFn | undefined,
  path: PathSpec,
  command: string,
  exitCode = 1,
): Promise<void> {
  if (dispatch === undefined) return
  try {
    await dispatch('before_full_walk', PathSpec.fromStrPath(path.virtual))
  } catch (err) {
    const condition = classify(err)
    if (condition !== null && REPORTED_BY_WALK.has(condition)) {
      logger.debug?.(`walk guard at ${path.virtual}: ${String(err)}`)
      return
    }
    if (err instanceof UsageError || isFsError(err) || !(err instanceof Error)) throw err
    throw new UsageError(`${command}: ${err.message}`, exitCode)
  }
}

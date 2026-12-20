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

import { record, startOp } from '../../../observe/context.ts'
import { chunks } from '../../../io/cooperative.ts'
import { materialize, type ByteSource } from '../../../io/types.ts'
import { VFSName } from '../../../types.ts'
import type { PathSpec } from '../../../types.ts'
import type { RedisAccessor } from '../../../accessor/redis.ts'
import { fsError } from '../../../errors/fs.ts'
import { checkDestParents, checkWriteTarget } from './dest.ts'
import { nowIso } from '../../../utils/dates.ts'
import { getLogger } from '../../../utils/log.ts'
import { norm } from '../../../utils/path.ts'
import { concat } from '../../../utils/bytes.ts'
import { STAGE_BYTES } from '../../../vfs/redis/constants.ts'

const logger = getLogger('mirage.core.redis.fs.write')

/**
 * Replace a file's bytes with a stream that shows nothing until it has ended
 * whole, without holding it: its blocks of `STAGE_BYTES` go to a stage key,
 * which one script then renames over the file's, as a temporary file is
 * renamed over it. A stage a failure leaves goes at once; one a crash leaves
 * expires. The bytes the file holds. Mirrors Python's `_land_staged`.
 */
async function landStaged(
  accessor: RedisAccessor,
  path: PathSpec,
  p: string,
  data: ByteSource,
): Promise<number> {
  const store = accessor.store
  const stage = await store.openStage(p)
  let size = 0
  let pending: Uint8Array[] = []
  let held = 0
  const flush = async (): Promise<void> => {
    if (held === 0) return
    const block = concat(pending)
    pending = []
    held = 0
    if (!(await store.appendStage(stage, block))) throw fsError(path, 'EIO')
    size += block.byteLength
  }
  try {
    for await (const chunk of chunks(data)) {
      if (chunk.byteLength === 0) continue
      pending.push(chunk)
      held += chunk.byteLength
      if (held >= STAGE_BYTES) await flush()
    }
    await flush()
    if (!(await store.commitStage(stage, p, nowIso(), size))) throw fsError(path, 'EIO')
  } catch (err) {
    try {
      await store.dropStage(stage)
    } catch (dropped) {
      logger.debug?.('could not drop the stage of a failed write', dropped)
    }
    throw err
  }
  return size
}

/**
 * Replace a file's bytes, or add them to its end. Bytes land at once. A
 * replacing stream under `atomic` goes to a stage key, renamed over the
 * file's once it ends (`landStaged`). Any other stream lands as it
 * arrives, so a reader watches the file grow: a replacement at its own
 * position (`SETRANGE`), as an open file's offset keeps it. An append goes at
 * the file's end (`APPEND`, which also creates a missing one), so another
 * appender's bytes stay, and one that brings nothing leaves an existing file
 * as it was (`true >> f`). Mirrors Python's `write`.
 */
export async function write(
  accessor: RedisAccessor,
  path: PathSpec,
  data: ByteSource,
  append = false,
  atomic = false,
): Promise<void> {
  const timer = startOp()
  const p = norm(path.mountPath)
  const store = accessor.store
  await checkDestParents(store, path, p)
  await checkWriteTarget(store, path, p)
  const op = append ? 'append' : 'write'
  if (atomic && !append && !(data instanceof Uint8Array)) {
    record(op, path.virtual, VFSName.REDIS, await landStaged(accessor, path, p, data), timer)
    return
  }
  if (data instanceof Uint8Array || atomic) {
    const whole = await materialize(data)
    if (!append) await store.setFile(p, whole)
    else if (whole.byteLength > 0 || !(await store.hasFile(p))) await store.appendFile(p, whole)
    else return
    await store.setModified(p, nowIso())
    record(op, path.virtual, VFSName.REDIS, whole.byteLength, timer)
    return
  }
  if (!append) {
    await store.setFile(p, new Uint8Array())
    await store.setModified(p, nowIso())
  } else if (!(await store.hasFile(p))) {
    await store.appendFile(p, new Uint8Array())
    await store.setModified(p, nowIso())
  }
  let size = 0
  // TODO(MIRAGE-33): 1 MiB SETRANGEs, one timestamp each; native pwrite.
  for await (const chunk of chunks(data)) {
    if (chunk.byteLength === 0) continue
    if (append) await store.appendFile(p, chunk)
    else await store.setFileRange(p, size, chunk)
    await store.setModified(p, nowIso())
    size += chunk.byteLength
  }
  record(op, path.virtual, VFSName.REDIS, size, timer)
}

/**
 * Replace several whole files in one transaction. Every file is checked first
 * (its parents, what is in its place), so a refusal sends nothing; then every
 * file's bytes and modification time go together (`setFiles`), which a reader
 * sees whole or not at all. `files` names no path twice. Mirrors Python's
 * `batch_write`.
 */
export async function batchWrite(
  accessor: RedisAccessor,
  files: readonly (readonly [PathSpec, Uint8Array])[],
): Promise<void> {
  const timer = startOp()
  const store = accessor.store
  const keyed = files.map(([spec, data]) => [spec, data, norm(spec.mountPath)] as const)
  for (const [spec, , p] of keyed) {
    await checkDestParents(store, spec, p)
    await checkWriteTarget(store, spec, p)
  }
  await store.setFiles(
    keyed.map(([, data, p]) => [p, data] as const),
    nowIso(),
  )
  for (const [spec, data] of files) {
    record('write', spec.virtual, VFSName.REDIS, data.byteLength, timer)
  }
}

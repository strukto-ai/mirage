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

import { activeDevice, activePipe, refuseTty } from '../dev/device.ts'
import { chunks } from '../../io/cooperative.ts'
import { materialize, type ByteSource } from '../../io/types.ts'
import { concat } from '../../utils/bytes.ts'
import { STREAM_PUBLISH_SECONDS } from './constants.ts'
import { type OpTimer, record, startOp } from '../../observe/context.ts'
import type { RAMAccessor } from '../../accessor/ram.ts'
import type { RAMStore } from '../../vfs/ram/store.ts'
import { VFSName, type PathSpec } from '../../types.ts'
import { nowIso, stampIso } from '../../utils/dates.ts'
import { norm } from '../../utils/path.ts'

import {
  checkCapacity,
  checkDestParents,
  checkRoom,
  checkWriteTarget,
  touchParent,
} from './dest.ts'

/**
 * Replace a file's bytes, or add them to its end. Bytes land at once, as does
 * a stream under `atomic`, staged until it ends. Any other stream lands as it
 * arrives, so a reader watches the file grow: what has arrived lands within
 * `STREAM_PUBLISH_SECONDS`, a writer gone quiet included, and at the end, a
 * replacement at its own position, as an open file's offset keeps it, an
 * append at the file's end then, so another appender's bytes stay. Appending
 * nothing opens the file (`true >> f`): it creates a missing one and leaves an
 * existing one as it was, modification time included. A device that discards
 * writes (`/dev/null`) has its bytes counted as they arrive and kept nowhere.
 * Mirrors Python's `write`.
 */
export async function write(
  accessor: RAMAccessor,
  path: PathSpec,
  data: ByteSource,
  append = false,
  signal?: AbortSignal,
  atomic = false,
): Promise<void> {
  const timer = startOp()
  const p = norm(path.mountPath)
  const op = append ? 'append' : 'write'
  let size = 0
  const pipe = activePipe(accessor, p)
  if (pipe !== null) {
    if (data instanceof Uint8Array) {
      await pipe.write(data, path, signal)
      size = data.byteLength
    } else {
      for await (const chunk of chunks(data)) {
        await pipe.write(chunk, path, signal)
        size += chunk.byteLength
      }
    }
    record(op, path.virtual, VFSName.RAM, size, timer)
    return
  }
  checkDestParents(accessor, path, p)
  checkWriteTarget(accessor, path, p)
  const { files, modified } = accessor.store
  const device = activeDevice(accessor, p)
  refuseTty(device, path.virtual)
  if (device !== null) {
    if (data instanceof Uint8Array) size = data.byteLength
    else for await (const chunk of chunks(data)) size += chunk.byteLength
    if (size > 0 || !append) modified.set(p, nowIso())
    record(op, path.virtual, VFSName.RAM, size, timer)
    return
  }
  const made = !files.has(p)
  if (data instanceof Uint8Array || atomic) {
    const whole = data instanceof Uint8Array ? data : await materialize(data)
    const current = append ? files.get(p) : undefined
    if (current !== undefined && whole.byteLength === 0) return
    checkCapacity(accessor, path, p, (current?.byteLength ?? 0) + whole.byteLength)
    if (current === undefined) files.set(p, whole)
    else files.splice(p, current.byteLength, whole)
    const now = stampIso(accessor.stamped())
    modified.set(p, now)
    if (made) touchParent(accessor.store, p, now)
    record(op, path.virtual, VFSName.RAM, whole.byteLength, timer)
    return
  }
  if (!append || !files.has(p)) {
    files.set(p, append ? (files.get(p) ?? new Uint8Array()) : new Uint8Array())
    const now = stampIso(accessor.stamped())
    modified.set(p, now)
    if (made) touchParent(accessor.store, p, now)
  }
  let pending: Uint8Array[] = []
  let position = 0
  let last = performance.now()
  let later: ReturnType<typeof setTimeout> | null = null
  const usage = accessor.store.usage
  let held = 0
  let queued = 0
  const publish = (): void => {
    if (later !== null) clearTimeout(later)
    later = null
    last = performance.now()
    if (pending.length === 0) return
    try {
      const arrived = concat(pending)
      const current = files.get(p)?.byteLength ?? 0
      const start = append ? current : position
      checkRoom(path, Math.max(current, start + arrived.byteLength) - current)
      files.splice(p, start, arrived)
      if (!append) position = start + arrived.byteLength
      modified.set(p, stampIso(accessor.stamped()))
    } finally {
      pending = []
      queued = 0
      usage?.land(held, 0)
      held = 0
    }
  }
  const failed: { error?: Error } = {}
  // A timer callback cannot throw to the write; the write throws it.
  const publishLater = (): void => {
    try {
      publish()
    } catch (err) {
      failed.error = err as Error
    }
  }
  try {
    for await (const chunk of chunks(data)) {
      if (failed.error !== undefined) throw failed.error
      checkRoom(path, queued + chunk.byteLength)
      if (usage !== null) {
        // The whole chunk: bytes another writer put in its way count.
        usage.hold(path, chunk.byteLength)
        held += chunk.byteLength
      }
      pending.push(chunk)
      queued += chunk.byteLength
      size += chunk.byteLength
      const wait = STREAM_PUBLISH_SECONDS * 1000 - (performance.now() - last)
      if (wait <= 0) publish()
      else later ??= setTimeout(publishLater, wait)
    }
  } finally {
    publish()
  }
  if (failed.error !== undefined) throw failed.error
  record(op, path.virtual, VFSName.RAM, size, timer)
}

/**
 * Replace several whole files in one step. Every file is checked first (its
 * parents, what is in its place, a terminal refused), then the files land
 * with no await between, their growth checked together against the store's
 * capacity and the workspace's `max_memory`, so a refusal leaves every file
 * as it was and a reader sees all of them or none. A pipe or device among
 * them is written after, as `write` writes it: its bytes go to a reader or
 * nowhere, never into the store, and a reader that fails then leaves the
 * files landed. `files` names no path twice. Mirrors Python's `batch_write`.
 */
export async function batchWrite(
  accessor: RAMAccessor,
  files: readonly (readonly [PathSpec, Uint8Array])[],
): Promise<void> {
  const timer = startOp()
  const landing: (readonly [PathSpec, Uint8Array, string])[] = []
  const others: (readonly [PathSpec, Uint8Array])[] = []
  for (const [spec, data] of files) {
    const p = norm(spec.mountPath)
    if (activePipe(accessor, p) !== null) {
      others.push([spec, data])
      continue
    }
    checkDestParents(accessor, spec, p)
    checkWriteTarget(accessor, spec, p)
    const device = activeDevice(accessor, p)
    refuseTty(device, spec.virtual)
    if (device === null) landing.push([spec, data, p])
    else others.push([spec, data])
  }
  if (landing.length > 0) land(accessor, landing, timer)
  for (const [spec, data] of others) await write(accessor, spec, data)
}

function admit(store: RAMStore, spec: PathSpec, growth: number): void {
  checkRoom(spec, growth)
  store.usage?.admit(spec, growth)
}

/**
 * Land checked files in one step, their growth admitted together. A batch
 * that would pass the room is refused naming the file whose write would pass
 * it, were the files written one by one in order. Mirrors Python's `_land`.
 */
function land(
  accessor: RAMAccessor,
  files: readonly (readonly [PathSpec, Uint8Array, string])[],
  timer: OpTimer,
): void {
  const store = accessor.store
  const { files: stored, modified } = store
  const made = new Set(files.filter(([, , p]) => !stored.has(p)).map(([, , p]) => p))
  const steps: (readonly [PathSpec, number])[] = []
  let growth = 0
  for (const [spec, data, p] of files) {
    growth += data.byteLength - (stored.get(p)?.byteLength ?? 0)
    steps.push([spec, growth])
  }
  const whole = steps.at(-1)
  if (whole !== undefined) {
    try {
      admit(store, ...whole)
    } catch (err) {
      for (const [spec, upto] of steps) admit(store, spec, upto)
      throw err
    }
  }
  for (const [, data, p] of files) stored.set(p, data)
  const now = stampIso(accessor.stamped())
  for (const [spec, data, p] of files) {
    modified.set(p, now)
    if (made.has(p)) touchParent(store, p, now)
    record('write', spec.virtual, VFSName.RAM, data.byteLength, timer)
  }
}

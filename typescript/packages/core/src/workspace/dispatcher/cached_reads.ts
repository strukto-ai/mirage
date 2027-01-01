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

import type { FileCacheMixin } from '../../cache/file/mixin.ts'
import type { CacheManager } from '../../cache/manager.ts'
import { ensureStream } from '../../io/stream.ts'
import type { ByteSource } from '../../io/types.ts'
import { finishRecord, startOp } from '../../observe/context.ts'
import type { Boundary } from '../../policy/boundary.ts'
import type { FileStat, PathSpec, VfsCall } from '../../types.ts'
import { sliceWindow } from '../../utils/ranges.ts'
import { declared } from '../../vfs/call.ts'
import type { MountEntry } from '../mount/mount.ts'
import type { Namespace } from '../mount/namespace/namespace.ts'
import { keepsVersions } from '../mount/write_policy.ts'
import type { Reconciler } from '../reconcile.ts'
import type { Admission } from './admission.ts'
import { boundaryFor } from './boundary.ts'
import { type Call, readWindow, rendersRead } from './call.ts'
import { CALLS, DISPATCH_READ_OPS } from './constants.ts'
import { observeReads, observeStream } from './observed_reads.ts'
import type { PathWalk } from './path_walk.ts'
import { memoryAnswered } from './stream.ts'
import { RETRACT_FINGERPRINT_OPS } from '../../observe/constants.ts'
import { currentCaller } from '../../context/session_context.ts'

/**
 * Whether the running line's newest word on `virtual` is that a change it
 * made took the path's version (a copy, a move, a removal). Bytes cached
 * before that change are not served: a later step of the same op can still
 * be running, and the path is evicted only once the op ends. A read or write
 * since stamps a newer record. Mirrors Python's `_retracted`.
 */
function retracted(virtual: string): boolean {
  const recording = currentCaller().recording
  if (recording === null) return false
  const rec = recording.index.newestVersion(virtual)
  return rec !== null && RETRACT_FINGERPRINT_OPS.has(rec.op)
}

/**
 * What the file cache answers in place of a backend, and the bytes a
 * read leaves there.
 * Mirrors Python's `CachedReads`.
 */
export class CachedReads {
  constructor(
    private readonly namespace: Namespace,
    private readonly cache: FileCacheMixin,
    private readonly reconciler: Reconciler,
    private readonly walker: PathWalk,
    private readonly admission: Admission,
  ) {}

  /**
   * Whether the file cache holds a copy of the call's path, asked of the store
   * without fetching the bytes or checking the copy against the backend: a
   * read of a held file is checked as it is served. Mirrors Python's
   * CachedReads.holds.
   */
  async holds(call: Call, mount: MountEntry | null): Promise<boolean> {
    const manager = mount?.cacheManager ?? null
    return manager !== null && (await manager.isCached(call.path))
  }

  /**
   * Judge bytes or a row its caller already holds, as a cache hit. A runtime
   * descriptor and a kernel mount's handle keep what they fetched; each later
   * read or stat of it meets the hides, the rules and the file policies in
   * force now, through the boundary a fetch and the file cache answer
   * through, and nothing is fetched. The bytes were recorded when they were
   * fetched, so this is not. Mirrors Python's CachedReads.judge_held.
   */
  async judgeHeld(
    call: Call,
    held: Uint8Array | FileStat,
    current?: (path: PathSpec) => boolean,
    prepare?: (held: Uint8Array | FileStat) => Promise<Uint8Array | FileStat | null>,
  ): Promise<unknown> {
    this.walker.follow(call)
    if (current !== undefined && !current(call.path)) return null
    const owner = this.namespace.tryMountFor(call.path.virtual)
    const mark =
      (owner === null ? undefined : declared(owner.vfs.constructor, call.name)) ??
      CALLS.get(call.name)
    if (mark === undefined) throw new Error(`missing ${call.name} call definition`)
    const boundary = boundaryFor(this.namespace, owner, call.view)
    await this.admission.admit(call, boundary, mark)
    const answer = prepare === undefined ? held : await prepare(held)
    if (answer === null || (current !== undefined && !current(call.path))) return null
    memoryAnswered(call.report, answer instanceof Uint8Array ? answer.byteLength : 0)
    return boundary.complete(mark, call.path, call.write, answer, call.issuer)
  }

  /**
   * Answer a read from the file cache, or null to read the backend.
   *
   * The file cache holds what commands read, keyed on the path alone: the
   * stored bytes, which are the rendering for a VFS with no `read` of its
   * own. A read through a filetype renderer (whoever registered it) asks
   * for a different value under the same key, so it is neither served
   * from that cache nor kept in it, and neither is a direct read
   * (`direct: true`), which asks for what the backend holds now: a
   * follow's poll for bytes the cached copy cannot have yet. The cache
   * holds the whole object, so a ranged read is answered by slicing it,
   * never by handing back the whole file: the window is what the caller
   * asked for instead of the file, and git reads pack indexes this way.
   * sliceWindow is the same helper the ranged read op falls back to, so
   * warm and cold agree. A window pinned to a version is answered only by a
   * copy of that version. What the command read ahead answers before the
   * cached copy, which a host may have dropped or another command replaced
   * since.
   * Mirrors Python's CachedReads.serve.
   */
  async serve(
    call: Call,
    mount: MountEntry,
    boundary: Boundary,
    mark: VfsCall,
  ): Promise<ByteSource | null> {
    if (call.direct || !mount.cachesReads || !DISPATCH_READ_OPS.has(call.name)) return null
    const held = await this.held(call, mount)
    if (
      held === null ||
      rendersRead(call, mount) ||
      mount.retiring ||
      this.namespace.tryMountFor(call.path.virtual) !== mount
    ) {
      return null
    }
    const [offset, size] = readWindow(call.kwargs)
    const [cached, token] = held
    const window = sliceWindow(cached, offset, size)
    // Nothing crossed the network, and neither a gate nor a hard cap leaves
    // the caller able to tell: without the stamp a refused warm read is
    // recorded against the backend and counted as traffic that never
    // happened.
    memoryAnswered(call.report, window.byteLength)
    const result = (await boundary.complete(
      mark,
      call.path,
      call.write,
      window,
      call.issuer,
    )) as Uint8Array
    if (keepsVersions(mount.write)) {
      call.readRecords = [
        finishRecord('read', call.path.virtual, 'ram', window.byteLength, startOp(), {
          fingerprint: token,
        }),
      ]
      if (call.stream) {
        const observed = observeStream(call, mount, ensureStream(result))
        await observed.next()
        return observed
      }
      observeReads(call, mount, result.byteLength > 0)
    }
    return result
  }

  // The bytes that may answer a read, with their token: what the command read
  // ahead, else the cached copy; null to read the backend.
  private async held(call: Call, mount: MountEntry): Promise<[Uint8Array, string | null] | null> {
    const path = call.path.virtual
    const ahead = mount.cacheManager?.takeAhead(call.path) ?? null
    const pinned = call.kwargs?.version
    const unpinned = typeof pinned !== 'string'
    if (
      ahead !== null &&
      (unpinned || ahead[1] === pinned) &&
      !retracted(path) &&
      (await this.reconciler.mayServeAhead(mount, path, ahead[1]))
    )
      return ahead
    const cached = await this.cache.getVersioned(path)
    if (
      cached === null ||
      (!unpinned && cached[1] !== pinned) ||
      retracted(path) ||
      !(await this.reconciler.mayServeCached(mount, path))
    )
      return null
    return cached
  }

  /**
   * The cache manager a cold read fills, or null to keep nothing.
   *
   * A cold read keeps the whole file it fetched for the next reader,
   * through the mount's own manager, the one a command's read fills: a
   * write racing the fetch retires its generation, so the bytes it read
   * are not kept. Without native ranges, eager reads share one whole
   * fetch. A bounded stream leaves the window on the mount so it can
   * close a source as soon as those bytes arrive. A raw read uses the
   * store's range support even when the file has a renderer. A renderer
   * can register while the mount opens, so the fill checks again before
   * keeping any bytes.
   * Mirrors Python's CachedReads.filler.
   */
  filler(call: Call, mount: MountEntry): CacheManager | null {
    const [offset, size] = readWindow(call.kwargs)
    const whole = offset === 0 && size === null
    return mount.cachesReads &&
      !call.direct &&
      DISPATCH_READ_OPS.has(call.name) &&
      size !== 0 &&
      (size === null || !call.stream) &&
      (whole || !mount.vfs.readsRanges) &&
      !rendersRead(call, mount)
      ? mount.cacheManager
      : null
  }
}

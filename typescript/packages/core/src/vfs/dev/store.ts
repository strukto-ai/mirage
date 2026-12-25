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

import { DEV_RDEV } from '../../core/dev/constants.ts'
import { refuseTty } from '../../core/dev/device.ts'
import { PipeFiles } from '../../core/dev/mixin.ts'
import { DescriptorPipe, type DevicePipe } from '../../core/dev/pipe.ts'
import type { DevFileState } from './types.ts'
import { currentCaller, liveSessions, namedOpen } from '../../context/session_context.ts'
import { enoent, eacces, einval, fsError } from '../../errors/fs.ts'
import { Made } from '../../utils/dates.ts'
import { rstripSlash, stripSlash } from '../../utils/slash.ts'
import { compareCodePoints } from '../../utils/sort.ts'
import type { StreamAt } from '../../view/types.ts'
import type { StorageUsage } from '../capacity.ts'
import { RAMFiles, type RAMAttrs } from '../ram/store.ts'

const DEV_NAMES: ReadonlySet<string> = new Set(Object.keys(DEV_RDEV))

// Real backing store plus a synthetic overlay of the devices `DEV_RDEV`
// names. The synthetic device names read as empty, zeros or random bytes
// and swallow writes, but for `tty`, which refuses both with ENXIO, until
// they are deleted (GNU: `rm /dev/null` succeeds and the path is gone). A deleted
// name is tombstoned; the next write stores real bytes, which is GNU's
// rm-then-redirect recreation as a regular file.
//
// A descriptor row holds a pipe and no bytes: reading or writing it as bytes
// is EINVAL, so an op that forgets its pipe branch fails instead of using
// bytes no reader sees, and removing it is EPERM (GNU: `rm /dev/fd/63`),
// since only the scope that opened it releases it. Membership and listing
// still see it, and iteration counts it as empty, a FIFO storing nothing.
export class DevFiles extends PipeFiles {
  constructor(
    private readonly boundOwner?: string,
    readonly state: DevFileState = {
      files: new RAMFiles(),
      dirs: new Set(['/']),
      tombstones: new Set(),
      inputs: new Map(),
      nextAllocation: 0,
      stamp: 0n,
    },
    private readonly streamAt?: StreamAt,
  ) {
    super()
  }

  forSession(owner: string, streamAt?: StreamAt): DevFiles {
    return new DevFiles(owner, this.state, streamAt)
  }

  pipeOf(key: string): DevicePipe | null {
    const row = this.state.inputs.get(key)
    if (row?.owner === this.owner()) return row.pipe
    if (DEV_NAMES.has(stripSlash(key))) return null
    const write = this.streamAt === undefined ? this.ownStream(key) : this.streamAt(`/dev${key}`)
    return typeof write === 'function' ? new DescriptorPipe(write) : null
  }

  // The caller the browser fallback answers may be another session's.
  private ownStream(key: string): ReturnType<typeof namedOpen> {
    const caller = currentCaller()
    return caller.session?.sessionId === this.owner() ? namedOpen(`/dev${key}`, caller) : null
  }

  private owner(): string | null {
    if (this.boundOwner !== undefined) return this.boundOwner
    const sessions = liveSessions()
    const owner = sessions[0]?.sessionId
    // The browser fallback cannot distinguish overlapping sessions: fail closed.
    return owner !== undefined && sessions.every((session) => session.sessionId === owner)
      ? owner
      : null
  }

  holdsPipe(key: string): boolean {
    const under = rstripSlash(key) + '/'
    return (
      this.pipeOf(key) !== null || [...this.visibleInputs().keys()].some((k) => k.startsWith(under))
    )
  }

  visibleInputs(): Map<string, DevicePipe> {
    const owner = this.owner()
    return new Map(
      [...this.state.inputs]
        .filter(([, row]) => owner !== null && row.owner === owner)
        .map(([key, row]) => [key, row.pipe]),
    )
  }

  allocateInput(pipe: DevicePipe): readonly [string, number] {
    const owner = this.owner()
    if (owner === null) throw eacces('/dev/fd')
    let fd = 63
    while (this.state.inputs.has(`/fd/${String(fd)}`)) fd -= 1
    const key = `/fd/${String(fd)}`
    const allocation = this.state.nextAllocation++
    this.state.inputs.set(key, { owner, allocation, pipe })
    return [`/dev${key}`, allocation]
  }

  releaseInput(path: string, allocation: number): boolean {
    const row = this.state.inputs.get(path.slice(4))
    if (row?.allocation !== allocation) return false
    return this.state.inputs.delete(path.slice(4))
  }

  private syntheticActive(name: string): boolean {
    return (
      DEV_NAMES.has(name) && !this.state.tombstones.has(name) && !this.state.files.has('/' + name)
    )
  }

  private syntheticBytes(_name: string): Uint8Array {
    // Content is served by the device reader. Store iteration stays finite
    // and size-neutral so generic metadata operations never allocate zeros.
    return new Uint8Array(0)
  }

  deviceOf(key: string): string | null {
    const name = stripSlash(key)
    return this.syntheticActive(name) ? name : null
  }

  override has(key: string): boolean {
    if (this.pipeOf(key) !== null) return true
    if (key.startsWith('/fd/')) return false
    return this.state.files.has(key) || this.syntheticActive(stripSlash(key))
  }

  override get(key: string): Uint8Array | undefined {
    if (key.startsWith('/fd/')) {
      if (this.pipeOf(key) !== null) throw einval(`/dev${key}`)
      return undefined
    }
    if (this.state.files.has(key)) return this.state.files.get(key)
    const name = stripSlash(key)
    if (this.syntheticActive(name)) {
      refuseTty(name, `/dev/${name}`)
      return this.syntheticBytes(name)
    }
    return undefined
  }

  override set(key: string, value: Uint8Array): this {
    if (key === '/fd' || key.startsWith('/fd/')) {
      if (this.pipeOf(key) === null) throw enoent(`/dev${key}`)
      throw einval(`/dev${key}`)
    }
    const name = stripSlash(key)
    if (this.syntheticActive(name)) {
      refuseTty(name, `/dev/${name}`)
      return this
    }
    this.state.files.set(key, value)
    this.state.tombstones.delete(name)
    return this
  }

  /**
   * Write `data` at `offset` of `key` in place, as pwrite(2) leaves a file,
   * the RAM table's way (`RAMFiles.splice`): a run of appends grows one
   * buffer rather than copying the file each time, and a reader's view never
   * changes. An active device swallows the write and a descriptor refuses
   * it, as a whole write does. Mirrors Python's `DevFiles.splice`.
   */
  splice(key: string, offset: number, data: Uint8Array): void {
    if (key === '/fd' || key.startsWith('/fd/')) {
      this.set(key, data)
      return
    }
    const name = stripSlash(key)
    if (this.syntheticActive(name)) {
      refuseTty(name, `/dev/${name}`)
      return
    }
    this.state.files.splice(key, offset, data)
    this.state.tombstones.delete(name)
  }

  override delete(key: string): boolean {
    if (key.startsWith('/fd/')) {
      if (this.pipeOf(key) === null) return false
      throw fsError(`/dev${key}`, 'EPERM')
    }
    const name = stripSlash(key)
    if (this.state.files.has(key)) {
      this.state.files.delete(key)
      if (DEV_NAMES.has(name)) this.state.tombstones.add(name)
      return true
    }
    if (this.syntheticActive(name)) {
      this.state.tombstones.add(name)
      return true
    }
    return false
  }

  override clear(): void {
    /* no-op: synthetic devices cannot be cleared */
  }

  override get size(): number {
    let synthetic = 0
    for (const name of [...DEV_NAMES].sort(compareCodePoints)) {
      if (this.syntheticActive(name)) synthetic += 1
    }
    return synthetic + this.state.files.size + this.visibleInputs().size
  }

  override *keys(): MapIterator<string> {
    for (const [k] of this.entries()) yield k
  }

  override *values(): MapIterator<Uint8Array> {
    for (const [, v] of this.entries()) yield v
  }

  override *entries(): MapIterator<[string, Uint8Array]> {
    for (const name of [...DEV_NAMES].sort(compareCodePoints)) {
      if (this.syntheticActive(name)) yield ['/' + name, this.syntheticBytes(name)]
    }
    yield* this.state.files.entries()
    for (const key of this.visibleInputs().keys()) yield [key, new Uint8Array()]
  }

  override [Symbol.iterator](): MapIterator<[string, Uint8Array]> {
    return this.entries()
  }

  override forEach(
    callback: (value: Uint8Array, key: string, map: Map<string, Uint8Array>) => void,
    thisArg?: unknown,
  ): void {
    for (const [k, v] of this.entries()) {
      callback.call(thisArg, v, k, this)
    }
  }
}

class DevDirs extends Set<string> {
  constructor(private readonly files: DevFiles) {
    super()
  }
  override get size(): number {
    return this.files.state.dirs.size + (this.has('/fd') ? 1 : 0)
  }
  override has(key: string): boolean {
    return key === '/fd' ? this.files.visibleInputs().size > 0 : this.files.state.dirs.has(key)
  }
  override *[Symbol.iterator](): SetIterator<string> {
    yield* this.files.state.dirs
    if (this.has('/fd')) yield '/fd'
  }
  override add(key: string): this {
    if (key === '/fd' || key.startsWith('/fd/')) throw eacces(`/dev${key}`)
    this.files.state.dirs.add(key)
    return this
  }
  override delete(key: string): boolean {
    if (key === '/fd' || key.startsWith('/fd/')) throw eacces(`/dev${key}`)
    return this.files.state.dirs.delete(key)
  }
}

export class DevStore {
  readonly dirs: Set<string>
  /** Never counted: a capacity refuses `/dev`. Read as RAMStore's. */
  readonly usage: StorageUsage | null = null
  constructor(
    readonly files = new DevFiles(),
    readonly modified = new Map<string, string>(),
    readonly attrs = new Map<string, RAMAttrs>(),
    readonly made = new Made(),
  ) {
    this.dirs = new DevDirs(files)
  }

  /** The last write's stamp, shared by every session's view. Read as
   * RAMStore's. */
  get stamp(): bigint {
    return this.files.state.stamp
  }

  set stamp(ns: bigint) {
    this.files.state.stamp = ns
  }

  forSession(owner: string, streamAt?: StreamAt): DevStore {
    return new DevStore(
      this.files.forSession(owner, streamAt),
      this.modified,
      this.attrs,
      this.made,
    )
  }
}

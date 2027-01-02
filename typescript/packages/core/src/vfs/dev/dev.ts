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

import { type ByteSource } from '../../io/types.ts'
import type { Evicted } from '../../cache/index/config.ts'
import { RAMIndexCacheStore } from '../../cache/index/ram.ts'
import { RAMState } from '../../core/ram/client.ts'
import type { Handed } from '../types.ts'
import { FileStat, FileType, type PathSpec } from '../../types.ts'

import { methodName } from '../call.ts'
import { RAMVFS } from '../ram/ram.ts'
import type { RAMStore } from '../ram/store.ts'
import type { DevicePipe } from '../../core/dev/pipe.ts'
import { activePipe } from '../../core/dev/device.ts'
import { keyStat } from '../../core/dev/fs/stat.ts'
import { childKeys } from '../../core/ram/fs/readdir.ts'
import { gnuBasename, norm } from '../../utils/path.ts'
import type { StreamAt } from '../../view/types.ts'
import { type DevFiles, DevStore } from './store.ts'

/**
 * The index every DevVFS runs under: it never keeps an entry,
 * because a path-only index would publish one session's descriptors to
 * another. Mirrors the `NULL_INDEX` Python's registry uses for DevVFS.
 */
export class DevIndex extends RAMIndexCacheStore {
  constructor() {
    // A positive TTL lets the unseeded index answer before DevVFS.readdir runs.
    super({ ttl: 0 })
  }

  override seed(): void {
    return undefined
  }
  override put(): Promise<void> {
    return Promise.resolve()
  }
  override setDir(): Promise<Evicted[]> {
    return Promise.resolve([])
  }
  override refillDir(): Promise<Evicted[]> {
    return Promise.resolve([])
  }
  override setPartialDir(): Promise<void> {
    return Promise.resolve()
  }
  override addEntry(): Promise<void> {
    return Promise.resolve()
  }
}

export class DevVFS extends RAMVFS {
  override readonly namedPipes: boolean = true
  override readonly store: RAMStore
  override readonly client: RAMState

  constructor(private readonly devices = new DevStore()) {
    super()
    this.store = devices as unknown as RAMStore
    this.client = new RAMState(this.store)
  }

  /**
   * As a RAM mount answers, but for `batchWrite`: a pipe or a device takes a
   * write's bytes as they come, so every write here lands on its own.
   * Mirrors Python's `supports`.
   */
  override supports(name: string): boolean {
    return methodName(name) !== 'batchWrite' && super.supports(name)
  }

  /** The bytes the files written under `/dev` hold, which count against `max_memory` as a RAM mount's do. Mirrors Python's `held`. */
  override get held(): number {
    return (this.store.files as DevFiles).state.files.held
  }

  forSession(owner: string, streamAt?: StreamAt): DevVFS {
    return new DevVFS(this.devices.forSession(owner, streamAt))
  }

  allocateInput(pipe: DevicePipe): readonly [string, number] {
    return (this.store.files as DevFiles).allocateInput(pipe)
  }

  releaseInput(path: string, allocation: number): void {
    const files = this.store.files as DevFiles
    if (files.releaseInput(path, allocation)) {
      this.store.modified.delete(path.slice(4))
      this.store.attrs.delete(path.slice(4))
    }
  }

  /**
   * The RAM listing, each child as `stat` answers it, so a device or a live
   * descriptor lists as one. Mirrors Python's `readdir`.
   */
  override async readdir(path: PathSpec): Promise<FileStat[]> {
    return (await childKeys(this.client, path)).map(
      (key) =>
        keyStat(this.client, key) ??
        new FileStat({ name: gnuBasename(key), type: FileType.DIRECTORY }),
    )
  }

  /** Null: a walk of /dev is one readdir. Mirrors Python's `read_tree`. */
  override readTree(_path: PathSpec, _handed?: Handed): Promise<Map<string, FileStat> | null> {
    return Promise.resolve(null)
  }

  /**
   * A whole read of a pipe answers its stream. The stream is finite: a
   * command that consumes a whole input reads the refusing read, and only
   * the two bounded streaming commands opt into the endless source
   * (`commands/builtin/dev`).
   */
  override read(
    path: PathSpec,
    handed?: Handed,
    offset = 0,
    size: number | null = null,
    signal?: AbortSignal,
  ): Promise<ByteSource> | AsyncIterable<Uint8Array> {
    // Not async, so a pipe is bound as the read opens and a descriptor reads
    // on after the pipe's path is released.
    if (offset === 0 && size === null) {
      const pipe = activePipe(this.client, norm(path.mountPath))
      if (pipe !== null) return pipe.stream(path, signal)
    }
    return super.read(path, handed, offset, size, signal)
  }
}

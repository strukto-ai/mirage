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

import type { util } from 'zod'
import { OpenStream } from '../stream.ts'
import { loadModule, type OnDemandSource } from './module.ts'
import { StreamModule } from './stream_module.ts'
import { abortable, hasAborted, makeAbortError } from '../../stdlib/asyncio.ts'

/**
 * A streams module only one command runs, loaded the first time it does. An
 * abort ends only that caller's wait: the load goes on for whoever else needs
 * it, and no handle exists until the synchronous open after the last check.
 */
export class OnDemandModule {
  private module: StreamModule | undefined

  /** `recycle` is `StreamModule`'s. */
  constructor(
    private readonly load: () => Promise<{ default: OnDemandSource }>,
    private readonly recycle?: number,
  ) {}

  async open(
    kind: string,
    config: Readonly<Record<string, util.JSONType>>,
    signal?: AbortSignal,
  ): Promise<OpenStream> {
    if (this.module === undefined) {
      const compiled = await loadModule(this.load, signal)
      this.module ??= new StreamModule(compiled, this.recycle)
    }
    if (hasAborted(signal)) throw makeAbortError(signal)
    await abortable(this.module.ready(), signal)
    if (hasAborted(signal)) throw makeAbortError(signal)
    return new OpenStream(kind, config, false, this.module)
  }
}

/** Bytes a module of no code carries, for one command to read the first time it runs: its `memory` holds them, and its `len` says how many. */
export class OnDemandData {
  private data: Uint8Array | undefined

  constructor(private readonly load: () => Promise<{ default: OnDemandSource }>) {}

  async bytes(signal?: AbortSignal): Promise<Uint8Array> {
    if (hasAborted(signal)) throw makeAbortError(signal)
    if (this.data !== undefined) return this.data
    const module = await loadModule(this.load, signal)
    if (hasAborted(signal)) throw makeAbortError(signal)
    this.data ??= dataOf(module)
    return this.data
  }
}

function dataOf(module: WebAssembly.Module): Uint8Array {
  const { exports } = new WebAssembly.Instance(module)
  const memory = exports.memory as WebAssembly.Memory
  const len = exports.len as WebAssembly.Global<'i32'>
  return new Uint8Array(memory.buffer, 0, len.value)
}

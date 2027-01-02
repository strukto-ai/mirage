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

import { chunks } from '../io/cooperative.ts'
import { ByteSpool } from '../io/spool.ts'
import type { ByteSource } from '../io/types.ts'
import type { DiffOptions, InputFactory, PairOutcome, PairResult } from './diff_types.ts'
import { mergeOutput, openStream } from './stream.ts'
import { abortable } from '../stdlib/asyncio.ts'

export const KEPT_BYTES = 16 * 1024 * 1024

/** A comparison's output: chunks in memory up to KEPT_BYTES, what follows them in a spool. */
class Kept {
  private readonly chunks: Uint8Array[] = []
  private size = 0
  private spool: ByteSpool | null = null

  async add(chunk: Uint8Array): Promise<void> {
    if (this.size < KEPT_BYTES) {
      this.chunks.push(chunk)
      this.size += chunk.byteLength
      return
    }
    this.spool ??= new ByteSpool()
    await this.spool.append(chunk)
  }

  async parts(): Promise<readonly ByteSource[]> {
    if (this.spool === null) return this.chunks
    return [...this.chunks, await this.spool.output()]
  }

  async close(): Promise<void> {
    await this.spool?.close()
  }
}

/**
 * Compare two inputs, a slice of work at a time, so the host goes on with its
 * other work and an aborted comparison stops where it is. `old` and `next`
 * open an input when it is first read: a whole diff reads one after the
 * other, -q both in step until it knows. Mirrors Python's `compare_pair`.
 */
export async function comparePair(
  options: DiffOptions,
  old: InputFactory,
  next: InputFactory,
  signal?: AbortSignal,
): Promise<PairResult> {
  signal?.throwIfAborted()
  const stream = await openStream('diff', { ...options })
  const sources: (AsyncIterableIterator<Uint8Array> | undefined)[] = [undefined, undefined]
  const read = async (index: number): Promise<Uint8Array | null> => {
    let source = sources[index]
    if (source === undefined) {
      const opening = Promise.resolve().then(index === 0 ? old : next)
      source = chunks(await abortable(opening, signal), signal)
      sources[index] = source
    }
    const pulled = await source.next()
    return pulled.done === true ? null : pulled.value
  }
  const kept = new Kept()
  let compared = false
  try {
    try {
      for await (const chunk of mergeOutput(stream, read, signal)) await kept.add(chunk)
    } finally {
      try {
        await sources[0]?.return?.()
      } finally {
        await sources[1]?.return?.()
      }
    }
    const { outcome, binary } = JSON.parse(new TextDecoder().decode(stream.metadata())) as {
      outcome: PairOutcome
      binary?: boolean
    }
    const stderr = stream.takeStderr()
    const result: PairResult = {
      outcome,
      status: stream.status() as PairResult['status'],
      output: await kept.parts(),
      stderr: stderr.byteLength > 0 ? [stderr] : [],
      binary: binary === true,
    }
    compared = true
    return result
  } finally {
    try {
      if (!compared) await kept.close()
    } finally {
      stream.close()
    }
  }
}

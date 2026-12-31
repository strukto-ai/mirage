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

import { closeQuietly } from '../../io/stream.ts'
import type { MountEntry } from '../mount/mount.ts'
import { type Call, readWindow } from './call.ts'

/** Publish only this admitted read's records for its captured caller. */
export function observeReads(call: Call, mount: MountEntry, delivered: boolean): void {
  const [offset, size] = readWindow(call.kwargs)
  for (const rec of call.readRecords)
    if (
      rec.op === 'read' &&
      rec.path === call.path.virtual &&
      ((offset === 0 && size === null && rec.complete) || (delivered && rec.fingerprint !== null))
    )
      mount.cacheManager?.observe(rec, call.caller)
}

/** Publish delivered chunks and normal empty completion, retaining stream cleanup. */
export async function* observeStream(
  call: Call,
  mount: MountEntry,
  source: AsyncIterable<Uint8Array>,
): AsyncGenerator<Uint8Array> {
  let delivered = false
  try {
    yield new Uint8Array()
    for await (const chunk of source) {
      delivered ||= chunk.byteLength > 0
      observeReads(call, mount, delivered)
      yield chunk
    }
    observeReads(call, mount, delivered)
  } finally {
    await closeQuietly(source)
  }
}

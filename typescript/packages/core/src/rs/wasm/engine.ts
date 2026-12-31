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

import { type Item, ItemWriter, decodeItem } from './codec.ts'
import { type ShellExports, bytesAt, instance } from './shell_module.ts'

const decoder = new TextDecoder()
const scratch = new WeakMap<ShellExports, ItemWriter>()

/**
 * The shells closed since the last request, dropped ahead of the next one
 * rather than in calls of their own.
 */
export const closing: number[] = []

/** Run one engine request: its target, operation and arguments; its reply. */
export function engine(
  target: 'shell' | 'task' | 'namespace' | 'ram_index',
  op: string,
  args: readonly Item[],
): Item {
  return batch([[target, op, ...args]])
}

/** Run engine requests in order in one call; the last one's reply. */
export function batch(requests: readonly (readonly Item[])[], releaseScratch = false): Item {
  const all = [...closing.splice(0).map((handle) => ['shell', 'drop', handle]), ...requests]
  const [first, ...rest] = all
  return send(first !== undefined && rest.length === 0 ? first : all, releaseScratch)
}

function send(request: Item, releaseScratch: boolean): Item {
  const wasm = instance()
  let writer = scratch.get(wasm)
  if (writer === undefined) {
    writer = new ItemWriter()
    scratch.set(wasm, writer)
  }
  let used = 0
  let length = 0
  let status: number | undefined
  try {
    const requestBytes = writer.encode(request)
    used = requestBytes.byteLength
    const ptr = wasm.mirage_rs_args(used)
    bytesAt(wasm, ptr, used).set(requestBytes)
    status = wasm.mirage_rs_engine(used)
    length = wasm.mirage_rs_engine_output_len()
    const out = bytesAt(wasm, wasm.mirage_rs_engine_output(), length)
    if (status !== 0) throw new Error(decoder.decode(out))
    return decodeItem(out, new DataView(out.buffer, out.byteOffset, out.byteLength), { pos: 0 })
  } finally {
    if (releaseScratch) {
      if (status !== undefined && (used > 64 * 1024 || length > 64 * 1024)) {
        wasm.mirage_rs_engine_release()
      }
      if (writer.capacity > 64 * 1024) scratch.delete(wasm)
    }
  }
}

/** Run one of the shell printer's requests: its reply is the program text it wrote. */
export function printed(op: string, args: readonly Item[]): Uint8Array {
  const result = batch([['shell', op, ...args]], true)
  if (!(result instanceof Uint8Array)) throw new Error('expected bytes from the shell printer')
  return result
}

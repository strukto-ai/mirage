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

import type { MachineAccessor } from '../../../accessor/machine.ts'
import { enotsup } from '../../../errors/fs.ts'
import { chunks } from '../../../io/cooperative.ts'
import { closeQuietly } from '../../../io/stream.ts'
import type { ByteSource } from '../../../io/types.ts'
import { record, startOp } from '../../../observe/context.ts'
import { VFSName, type PathSpec } from '../../../types.ts'
import { singleQuote } from '../../../utils/quote.ts'
import { inFolder, runChecked, machinePath, numberWord } from '../utils.ts'

/**
 * The line that writes what it is fed to a file: in place, at its end, or
 * onto a sibling name renamed over it once the input ends, so nothing shows
 * a half-written file and nothing is left behind. Given the input's size it
 * reads that many bytes and no more, so it ends without the machine seeing
 * its input end.
 *
 * @param target the file's path on the machine.
 * @param append add to the end instead of replacing.
 * @param atomic show nothing until the input has ended whole.
 * @param count the input's size in bytes; null reads it to its end.
 */
export function writeCommand(
  target: string,
  append: boolean,
  atomic: boolean,
  count: number | null = null,
): string {
  const q = singleQuote(target)
  const reader = count === null ? 'cat' : `head -c ${numberWord(count)}`
  if (append) return `${reader} >> ${q}`
  if (!atomic) return `${reader} > ${q}`
  const staged = singleQuote(`${target}.mirage-${crypto.randomUUID().replaceAll('-', '')}`)
  return `${reader} > ${staged} && mv -f -- ${staged} ${q} || { rm -f -- ${staged}; exit 1; }`
}

/**
 * Write a file on a machine, the bytes streamed to a reader there. A
 * machine whose exec takes no input (Daytona) refuses the write.
 *
 * Bytes, and a stream that ends with its first chunk, have a size known
 * before any of them is sent, so the machine reads that many with `head -c`
 * and the write ends there. A `docker exec` or `kubectl exec` now and then
 * never passes on the end of an input closed as soon as it was sent, which
 * left `cat` waiting on it for good. A longer stream is read to its end by
 * `cat`, its first chunk sent once the second is in hand. A stream the
 * machine took nothing of is closed where the read ahead left it.
 *
 * @param accessor the mount's machines.
 * @param machine the machine's name.
 * @param path the file.
 * @param data the bytes, consumed once.
 * @param append add them to the end instead.
 * @param atomic show nothing until the stream has ended whole.
 * @param makeParent make the file's folder there first, when only another
 *   machine holds it.
 */
export async function write(
  accessor: MachineAccessor,
  machine: string,
  path: PathSpec,
  data: ByteSource,
  append = false,
  atomic = false,
  makeParent = false,
): Promise<void> {
  if (!accessor.handle(machine).takesInput) {
    await closeQuietly(data)
    throw enotsup('machine', append ? 'append' : 'write', path)
  }
  const timer = startOp()
  let size = 0
  const parts = chunks(data)
  const ahead: Uint8Array[] = []
  async function* counted(): AsyncIterable<Uint8Array> {
    for (const part of ahead) {
      size += part.byteLength
      yield part
    }
    for await (const part of parts) {
      size += part.byteLength
      yield part
    }
  }
  try {
    let count = data instanceof Uint8Array ? data.byteLength : null
    if (count === null) {
      const first = await parts.next()
      const second = first.done === true ? first : await parts.next()
      if (first.done !== true) ahead.push(first.value)
      if (second.done === true) count = ahead[0]?.byteLength ?? 0
      else ahead.push(second.value)
    }
    const target = machinePath(accessor, path)
    const command = inFolder(writeCommand(target, append, atomic, count), target, makeParent)
    await runChecked(accessor, machine, command, path, counted())
  } finally {
    await closeQuietly(data)
    if (size === 0) await closeQuietly(parts)
  }
  record(append ? 'append' : 'write', path.virtual, VFSName.MACHINE, size, timer)
}

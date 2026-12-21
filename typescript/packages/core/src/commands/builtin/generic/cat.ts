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

import { stdinStream, stdinStat } from '../utils/stream.ts'
import { ensureStream } from '../../../io/stream.ts'
import { IOResult, materialize, type ByteSource } from '../../../io/types.ts'
import {
  FileType,
  Limit,
  type FileStat,
  type PathSpec,
  type StatFn,
  type ReadStreamFn,
} from '../../../types.ts'
import type { CommandFnResult, Context } from '../../config.ts'
import { ownOutput } from '../utils/links.ts'
import { inOrder, reportedStream, splitInOrder } from '../utils/operands.ts'
import { resolveSource, streamOutput } from '../utils/stream.ts'
import { openStream } from '../../../rs/stream.ts'
import { FlagView } from '../../spec/flag_view.ts'
import { type FlagValue } from '../../spec/types.ts'
import { specOf } from '../../spec/builtins.ts'
import { CHAR_DEVICE_MAX_BYTES } from '../utils/constants.ts'
import { truncateStream } from '../utils/limit.ts'
import { encodeText } from '../../../shell/bytes.ts'
import { concat } from '../../../utils/bytes.ts'

interface CatFlags {
  readonly numberLines: boolean
  readonly numberNonblank: boolean
  readonly showEnds: boolean
  readonly showTabs: boolean
  readonly showNonprinting: boolean
  readonly squeezeBlank: boolean
}

export function parseFlags(bag: Record<string, FlagValue>): CatFlags {
  const fl = new FlagView(bag, specOf('cat'))
  const showAll = fl.asBool('show_all')
  return {
    numberLines: fl.asBool('number'),
    numberNonblank: fl.asBool('number_nonblank'),
    showEnds: fl.asBool('show_ends') || fl.asBool('e') || showAll,
    showTabs: fl.asBool('show_tabs') || fl.asBool('t') || showAll,
    showNonprinting: fl.asBool('show_nonprinting') || fl.asBool('e') || fl.asBool('t') || showAll,
    squeezeBlank: fl.asBool('squeeze_blank'),
  }
}

/** Whether cat rewrites bytes for display. */
export function wantsDisplay(parsed: CatFlags): boolean {
  return Object.values(parsed).some(Boolean)
}

async function displayLines(
  source: AsyncIterable<Uint8Array>,
  display: CatFlags,
  signal?: AbortSignal,
): Promise<AsyncIterable<Uint8Array>> {
  return streamOutput(
    await openStream('cat', {
      number_lines: display.numberLines,
      number_nonblank: display.numberNonblank,
      show_ends: display.showEnds,
      show_tabs: display.showTabs,
      show_nonprinting: display.showNonprinting,
      squeeze_blank: display.squeezeBlank,
    }),
    source,
    signal,
  )
}

/**
 * The operand cat's own stdout writes: GNU copies none of it once it holds
 * bytes, as reading a file while it grows would never end.
 */
async function* unlessOutput(
  source: AsyncIterable<Uint8Array>,
  io: IOResult,
  path: PathSpec,
): AsyncGenerator<Uint8Array> {
  for await (const chunk of source) {
    if (chunk.byteLength > 0) {
      io.stderr = concat([
        await materialize(io.stderr),
        encodeText(`cat: ${path.rawPath}: input file is output file\n`),
      ])
      io.exitCode = 1
      return
    }
    yield chunk
  }
}

export async function catGeneric(
  paths: PathSpec[],
  texts: string[],
  ctx: Context,
  stat: StatFn,
  stream: ReadStreamFn,
  display = parseFlags(ctx.flags),
): Promise<CommandFnResult> {
  stat = stdinStat(stat)
  stream = stdinStream(stream, ctx.stdin)
  const rewrite = wantsDisplay(display)
  if (paths.length > 0) {
    const devices = new Set<string>()
    const rememberStat = async (p: PathSpec): Promise<FileStat> => {
      const row = await stat(p)
      if (row.type === FileType.CHAR_DEVICE) devices.add(p.virtual)
      return row
    }
    const order = await splitInOrder(paths, rememberStat, 'cat')
    const readable = order.filter((p): p is PathSpec => typeof p !== 'string')
    const failed = readable.length < order.length
    if (readable.length === 0) {
      const lines = order.filter((p): p is string => typeof p === 'string')
      return [null, new IOResult({ exitCode: 1, stderr: encodeText(lines.join('')) })]
    }
    const io = new IOResult({ exitCode: failed ? 1 : 0 })
    const writes = ownOutput(ctx)
    const output = (p: PathSpec): AsyncIterable<Uint8Array> => {
      let source: ByteSource = stream(p)
      if (devices.has(p.virtual)) {
        source = truncateStream(source, io, new Limit({ maxBytes: CHAR_DEVICE_MAX_BYTES }))
      }
      const out = writes(p) ? unlessOutput(ensureStream(source), io, p) : ensureStream(source)
      return reportedStream(out, io, p, 'cat')
    }
    const [only] = order
    const merged =
      order.length === 1 && only !== undefined && typeof only !== 'string'
        ? output(only)
        : inOrder(
            order.map((p) => (typeof p === 'string' ? encodeText(p) : p)),
            io,
            output,
          )
    const out: ByteSource = rewrite ? await displayLines(merged, display, ctx.signal) : merged
    return [out, io]
  }
  const source = resolveSource(ctx.stdin)
  const out: ByteSource = rewrite ? await displayLines(source, display, ctx.signal) : source
  return [out, new IOResult()]
}

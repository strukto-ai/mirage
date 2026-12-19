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

import { stdinStat, stdinStream } from '../utils/stream.ts'
import { IOResult, type ByteSource } from '../../../io/types.ts'
import { OutputStream } from '../../../io/stream.ts'
import type { FileStat, FilterStream, JsonValue, PathSpec } from '../../../types.ts'
import type { CommandFnResult, Context } from '../../config.ts'
import { closeStream, openStream, openStreamSync } from '../../../rs/stream.ts'
import { StreamRefusal } from '../../../rs/errors.ts'
import { refused } from '../../../rs/scan.ts'
import { byteView, utf8Locale } from '../../../shell/bytes.ts'
import { resolveSource, streamOutput } from '../utils/stream.ts'
import { inOrder, operandsIo, reportedStream, splitInOrder } from '../utils/operands.ts'
import type { FlagView } from '../../spec/flag_view.ts'

const ENC = new TextEncoder()

export const OPTIONS: readonly string[] = [
  'bytes',
  'characters',
  'fields',
  'F',
  'delimiter',
  'no_partial',
  'complement',
  'only_delimited',
  'args_O',
  'output_delimiter',
  'w',
  'whitespace_delimited',
  'zero_terminated',
]

/**
 * cut's engine config, refused by the engine before any operand is resolved:
 * every option as typed, in typed order, a switch as the empty text. A
 * `--whitespace-delimited` without `=` goes as null, since
 * `--whitespace-delimited=` reads as a prefix of `trimmed`. The locale says
 * whether a character is UTF-8 or a byte; with none set it is UTF-8. Mirrors
 * Python's `cut_config`.
 */
export function cutConfig(
  fl: FlagView,
  env: Readonly<Record<string, string>> | undefined,
): Record<string, JsonValue> | IOResult {
  const options: JsonValue[] = fl
    .occurrences(...OPTIONS)
    .filter(([, value]) => value !== false)
    .map(([name, value]) => [
      name,
      value !== true ? byteView(String(value)) : name === 'whitespace_delimited' ? null : '',
    ])
  const config = { options, utf8: utf8Locale(env, true) }
  try {
    openStreamSync('cut', config).close()
  } catch (error) {
    if (!(error instanceof StreamRefusal)) throw error
    return refused(error)
  }
  return config
}

/**
 * The stream a cut line runs as when it names no file and reads its standard
 * input; null for one that names a file, or that cut refuses. Mirrors
 * Python's `filter_stream`.
 */
export function filterStream(
  fl: FlagView,
  operands: readonly (string | PathSpec)[],
  env: Readonly<Record<string, string>>,
  _cwd: string,
): FilterStream | null {
  if (operands.length > 0) return null
  const config = cutConfig(fl, env)
  if (config instanceof IOResult) return null
  return { kind: 'cut', config, requests: false }
}

/** Run cut over resolved operands with `cutConfig`'s config, read before the
 * operands were. Mirrors Python's `cut_generic`. */
export async function cutGeneric(
  config: Record<string, JsonValue>,
  paths: PathSpec[],
  ctx: Context,
  stream: (path: PathSpec) => AsyncIterable<Uint8Array>,
  stat: (path: PathSpec) => Promise<FileStat>,
): Promise<CommandFnResult> {
  stream = stdinStream(stream, ctx.stdin)
  const engine = await openStream('cut', config)
  if (paths.length > 0) {
    let order: (PathSpec | string)[]
    try {
      order = await splitInOrder(paths, stdinStat(stat), 'cut')
    } catch (error) {
      engine.close()
      throw error
    }
    if (order.every((p) => typeof p === 'string')) {
      engine.close()
      return [null, operandsIo(order.join(''))]
    }
    const io = new IOResult({ exitCode: order.some((p) => typeof p === 'string') ? 1 : 0 })
    let fresh = true
    async function* output(operand: PathSpec, reuse: boolean): AsyncIterable<Uint8Array> {
      const current = reuse ? engine : await openStream('cut', config)
      try {
        yield* reportedStream(
          streamOutput(current, stream(operand), ctx.signal),
          io,
          operand,
          'cut',
        )
      } finally {
        await closeStream(current)
      }
    }
    const parts = order.map((p) => (typeof p === 'string' ? ENC.encode(p) : p))
    const opened = (p: PathSpec): AsyncIterable<Uint8Array> => {
      const reuse = fresh
      fresh = false
      return output(p, reuse)
    }
    async function* outputs(): AsyncIterable<Uint8Array> {
      try {
        yield* inOrder(parts, io, opened)
      } finally {
        await closeStream(engine)
      }
    }
    const out: ByteSource = new OutputStream(outputs()[Symbol.asyncIterator](), () =>
      closeStream(engine),
    )
    return [out, io]
  }
  let source: AsyncIterable<Uint8Array>
  try {
    source = resolveSource(ctx.stdin)
  } catch (error) {
    engine.close()
    const message = error instanceof Error ? error.message : String(error)
    return [null, new IOResult({ exitCode: 1, stderr: ENC.encode(`${message}\n`) })]
  }
  return [streamOutput(engine, source, ctx.signal), new IOResult()]
}

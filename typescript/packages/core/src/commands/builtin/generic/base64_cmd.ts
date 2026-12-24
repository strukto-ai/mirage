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

import { specOf } from '../../spec/builtins.ts'
import { FlagView } from '../../spec/flag_view.ts'
import { IOResult, type CommandOutput } from '../../../io/types.ts'
import type { FileStat, PathSpec } from '../../../types.ts'
import type { Context } from '../../config.ts'
import { resolveSource, stdinStat, stdinStream } from '../utils/stream.ts'
import { splitReadable } from '../utils/operands.ts'
import { extraOperandError } from '../../spec/usage.ts'
import { CommandName, type FlagValue } from '../../spec/types.ts'
import { StreamRefusal } from '../../../rs/errors.ts'
import { refused, scan } from '../../../rs/scan.ts'
import { runStream } from '../../../rs/stream.ts'
import { encodeText } from '../../../shell/bytes.ts'

// GNU base64's and base32's line length when -w names none.
const WRAP_WIDTH = 76

export interface Base64Flags {
  readonly program: CommandName
  readonly decode: boolean
  readonly wrap: number | null
  readonly ignoreGarbage: boolean
}

/**
 * base64's or base32's options, -w read by mirage-rs before any operand is
 * resolved: the flags, or the program's refusal of a -w. -D, the macOS
 * spelling of --decode, is base64's alone. Mirrors Python's `parse_flags`.
 */
export function parseFlags(
  program: CommandName,
  bag: Record<string, FlagValue>,
): Base64Flags | IOResult {
  const fl = new FlagView(bag, specOf(program))
  let wrap
  try {
    wrap = scan(program, fl.texts('wrap')).wrap
  } catch (err) {
    if (!(err instanceof StreamRefusal)) throw err
    return refused(err)
  }
  return {
    program,
    decode: fl.asBool('decode') || (program === CommandName.BASE64 && fl.asBool('D')),
    wrap: typeof wrap === 'number' ? wrap : null,
    ignoreGarbage: fl.asBool('ignore_garbage'),
  }
}

async function* encodeStream(
  program: CommandName,
  source: AsyncIterable<Uint8Array>,
  wrap: number | null,
  signal?: AbortSignal,
): AsyncIterable<Uint8Array> {
  yield* runStream(program, { mode: 'encode', wrap: wrap ?? WRAP_WIDTH }, source, signal)
}

async function* decodeStream(
  program: CommandName,
  source: AsyncIterable<Uint8Array>,
  ignoreGarbage: boolean,
  io: IOResult,
  signal?: AbortSignal,
): AsyncIterable<Uint8Array> {
  // A refusal carries what decoded before the invalid input: record the
  // failure first, then pass that prefix on, as GNU 9.7 writes it.
  try {
    yield* runStream(program, { mode: 'decode', ignore_garbage: ignoreGarbage }, source, signal)
  } catch (err) {
    if (!(err instanceof StreamRefusal)) throw err
    io.exitCode = 1
    io.stderr = encodeText(`${err.message}\n`)
    if (err.output.byteLength > 0) yield err.output
  }
}

// base64 or base32 (`parsed.program`) over its one operand. The operand is
// stat'ed before the lazy encode starts, so a missing or unreadable one is
// reported in the program's own words (`base64: nope: No such file or
// directory`) instead of surfacing mid-drain. Mirrors Python's
// base64_generic.
export async function base64Generic(
  parsed: Base64Flags,
  paths: PathSpec[],
  ctx: Context,
  stream: (p: PathSpec) => AsyncIterable<Uint8Array>,
  stat: (p: PathSpec) => Promise<FileStat>,
): Promise<CommandOutput> {
  stream = stdinStream(stream, ctx.stdin)
  if (paths.length > 1) throw extraOperandError(parsed.program, paths[1]?.rawPath ?? '')
  if (paths.length === 1) {
    const [, err] = await splitReadable(paths, stdinStat(stat), parsed.program)
    if (err !== '') return [null, new IOResult({ exitCode: 1, stderr: encodeText(err) })]
  }
  let source: AsyncIterable<Uint8Array>
  if (paths.length > 0) {
    const first = paths[0]
    if (first === undefined) return [null, new IOResult()]
    source = stream(first)
  } else {
    source = resolveSource(ctx.stdin)
  }
  const io = new IOResult()
  const out = parsed.decode
    ? decodeStream(parsed.program, source, parsed.ignoreGarbage, io, ctx.signal)
    : encodeStream(parsed.program, source, parsed.wrap, ctx.signal)
  return [out, io]
}

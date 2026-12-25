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

import { IOResult, type CommandOutput, type ByteSource } from '../../../io/types.ts'
import type { FileStat, PathSpec } from '../../../types.ts'
import type { Context } from '../../config.ts'
import { stdinStat, stdinStream } from '../utils/stream.ts'
import {
  errorsFirst,
  operandsIo,
  perOperand,
  say,
  splitInOrder,
  splitReadable,
} from '../utils/operands.ts'
import { runStream } from '../../../rs/stream.ts'
import { StreamRefusal } from '../../../rs/errors.ts'
import { formatFsError } from '../../../errors/render.ts'
import { utf8Locale } from '../../../shell/bytes.ts'
import { specOf } from '../../spec/builtins.ts'
import { FlagView } from '../../spec/flag_view.ts'

export class RevResult extends IOResult {
  fatalInput = false
}

async function* checkedRead(
  path: PathSpec,
  stat: (p: PathSpec) => Promise<FileStat>,
  read: (p: PathSpec) => AsyncIterable<Uint8Array>,
  io: RevResult,
): AsyncIterable<Uint8Array> {
  const [operand] = await splitInOrder([path], stat, 'rev')
  if (typeof operand === 'string') {
    io.exitCode = 1
    await say(io, operand)
    return
  }
  yield* read(path)
}

async function* revOutput(
  output: AsyncIterable<Uint8Array>,
  io: RevResult,
): AsyncIterable<Uint8Array> {
  try {
    yield* output
  } catch (error) {
    if (!(error instanceof StreamRefusal)) throw error
    io.fatalInput = true
    io.exitCode = error.status
    await say(io, formatFsError('rev', error))
    if (error.output.byteLength > 0) yield error.output
  }
}

export async function revGeneric(
  paths: PathSpec[],
  ctx: Context,
  stat: (p: PathSpec) => Promise<FileStat>,
  stream: (p: PathSpec) => AsyncIterable<Uint8Array>,
): Promise<CommandOutput> {
  // util-linux rev opens `-` as a file; only /dev/stdin is stdin.
  const inputStat = stdinStat(stat, false)
  const asciiOnly = !utf8Locale(ctx.env, true)
  const [readable, err] = asciiOnly
    ? ([paths, ''] as const)
    : await splitReadable(paths, inputStat, 'rev')
  if (err !== '' && readable.length === 0) return [null, operandsIo(err)]
  const io = new RevResult()
  const inputRead = stdinStream(stream, ctx.stdin, false, false)
  const read = asciiOnly
    ? (path: PathSpec) => checkedRead(path, inputStat, inputRead, io)
    : inputRead
  const zero = new FlagView(ctx.flags, specOf('rev')).asBool('zero')
  const config = { zero, ascii_only: asciiOnly }
  const each = (source: ByteSource) => runStream('rev', config, source, ctx.signal)
  const output = perOperand(readable, read, ctx.stdin, io, 'rev', each)
  return errorsFirst([revOutput(output, io), io], err)
}

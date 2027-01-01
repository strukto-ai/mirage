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

import { ByteSpool } from '../../../io/spool.ts'
import { resolveSource, stdinStat, stdinStream, streamOutput } from '../utils/stream.ts'
import { namesOutput, splitReadable } from '../utils/operands.ts'
import { IOResult, type ByteSource } from '../../../io/types.ts'
import { closeQuietly } from '../../../io/stream.ts'
import { LineFacts, type FileStat, type JsonValue, type PathSpec } from '../../../types.ts'
import type { CommandFnResult, Context } from '../../types.ts'
import type { FlagValue } from '../../spec/types.ts'
import { OPERAND, REFUSED } from '../../spec/constants.ts'
import { FlagView, typedValues } from '../../spec/flag_view.ts'
import { specOf } from '../../spec/builtins.ts'
import { StreamRefusal } from '../../../rs/errors.ts'
import { loopRefused, refused, scan } from '../../../rs/scan.ts'
import { openStream } from '../../../rs/stream.ts'
import { encodeText, utf8Locale } from '../../../shell/bytes.ts'
import { IO_BUFFER_SIZE } from '../../../io/constants.ts'

// The words uniq's option loop checks as it takes them: the counts, the method
// words and the operands, which uniq's getopt hands over in turn.
const TYPED = [OPERAND, 'skip_fields', 'skip_chars', 'check_chars', 'all_repeated', 'group']

// What a method option typed with no word stands for.
const BARE: ReadonlyMap<string, [string, string]> = new Map([
  ['D', ['all_repeated', 'none']],
  ['all_repeated', ['all_repeated', 'none']],
  ['group', ['group', 'separate']],
])

/**
 * What uniq refuses among the words typed before a refused option: its stderr
 * and exit status, or null when nothing before the word is refused.
 * `refusals` are the parser's, each as how many tape entries it read before it
 * and the line getopt printed for it; uniq's loop stops at the first.
 *
 * GNU uniq checks each count, method word and operand as its getopt loop takes
 * it, and the loop stops at the first word getopt refuses, so `uniq
 * --group=bogus --nope` refuses the method word and `uniq a b c --nope` the
 * extra operand. Mirrors loop_refusal in uniq.py.
 */
export function loopRefusal(
  ctx: Context,
  refusals: readonly (readonly [number, string])[],
): [Uint8Array, number] | null {
  const fl = new FlagView(ctx.flags, specOf('uniq'))
  const typed = typedValues(fl.occurrencesBefore(refusals[0]?.[0] ?? 0, ...TYPED))
  return loopRefused('uniq', [...typed, [REFUSED, '']])
}

/**
 * uniq's options, its counts, method words and operands refused by the engine
 * in the order typed, before any operand is read: the flags, or uniq's
 * refusal. The flags carry each operand's glob spread over its matches.
 * Mirrors Python's `uniq_flags`.
 */
export function uniqFlags(
  bag: Record<string, FlagValue>,
  operands: readonly string[] = [],
): Record<string, JsonValue> | IOResult {
  const fl = new FlagView(bag, specOf('uniq'))
  const typed = typedValues(
    fl
      .occurrences('D', ...TYPED)
      .map((option) => (option[1] === true ? BARE.get(option[0]) : undefined) ?? option),
  )
  if (typed.every(([name]) => name !== OPERAND)) {
    typed.push(...operands.map((word): [string, string] => [OPERAND, word]))
  }
  for (const name of ['count', 'repeated', 'unique', 'ignore_case', 'zero_terminated']) {
    if (fl.asBool(name)) typed.push([name, ''])
  }
  try {
    return scan('uniq', typed)
  } catch (err) {
    if (!(err instanceof StreamRefusal)) throw err
    return refused(err)
  }
}

export async function uniqGeneric(
  parsed: Record<string, JsonValue>,
  paths: PathSpec[],
  ctx: Context,
  stream: (p: PathSpec) => AsyncIterable<Uint8Array>,
  write?: (p: PathSpec, data: ByteSource) => Promise<void>,
  stat?: (p: PathSpec) => Promise<FileStat>,
): Promise<CommandFnResult> {
  stream = stdinStream(stream, ctx.stdin)
  if (paths.length > 0 && stat !== undefined) {
    // The input is stat'ed before the lazy stream starts, so a missing or
    // unreadable one is reported in uniq's own words rather than
    // surfacing mid-drain.
    const [, err] = await splitReadable(paths.slice(0, 1), stdinStat(stat), 'uniq')
    if (err !== '') return [null, new IOResult({ exitCode: 1, stderr: encodeText(err) })]
  }
  let source: AsyncIterable<Uint8Array>
  if (paths.length > 0) {
    const input = paths[0]
    if (input === undefined) return [null, new IOResult()]
    source = stream(input)
  } else {
    try {
      source = resolveSource(ctx.stdin)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      return [null, new IOResult({ exitCode: 1, stderr: encodeText(`${message}\n`) })]
    }
  }
  const engine = await openStream('uniq', { ...parsed, utf8: utf8Locale(ctx.env) })
  const output = streamOutput(engine, source, ctx.signal)
  const outputPath = paths[1]
  if (outputPath !== undefined && outputPath.rawPath !== '-') {
    if (write === undefined) {
      await closeQuietly(output)
      return [
        null,
        new IOResult({ exitCode: 1, stderr: encodeText('uniq: output is not writable\n') }),
      ]
    }
    // Consume before writing: Mirage preserves a shared INPUT/OUTPUT;
    // GNU truncates it when opening the output.
    const stored = new ByteSpool()
    try {
      await stored.fill(output)
      await write(outputPath, stored.stream(0, undefined, IO_BUFFER_SIZE))
    } finally {
      await stored.close()
    }
    return [new Uint8Array(), new IOResult()]
  }
  return [output, new IOResult()]
}

/** A uniq line writes its second operand. Mirrors Python's `facts`. */
export function facts(fl: FlagView, operands: readonly (string | PathSpec)[]): LineFacts {
  return new LineFacts({ writes: namesOutput(operands) })
}

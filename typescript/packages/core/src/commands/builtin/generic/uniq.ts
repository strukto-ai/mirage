import { ByteSpool, IO_BUFFER_SIZE } from '../../../io/spool.ts'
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

import { stdinStat, stdinStream, streamOutput } from '../utils/stream.ts'
import { splitReadable } from '../utils/operands.ts'
import { IOResult, type ByteSource } from '../../../io/types.ts'
import { closeQuietly } from '../../../io/stream.ts'
import { LineFacts, type FileStat, type PathSpec } from '../../../types.ts'
import type { CommandFnResult, Context } from '../../config.ts'
import { wordRefusalError } from '../../spec/usage.ts'
import { matchWord } from '../../spec/word_choice.ts'
import type { FlagValue, ParsedFlagValue } from '../../spec/types.ts'
import { OPERAND, REFUSED } from '../../spec/constants.ts'
import { FlagView, typedText } from '../../spec/flag_view.ts'
import { specOf } from '../../spec/builtins.ts'
import { resolveSource } from '../utils/stream.ts'
import { StreamRefusal } from '../../../rs/errors.ts'
import { refused } from '../../../rs/scan.ts'
import { openStream, openStreamSync } from '../../../rs/stream.ts'
import { byteView, encodeText, fromByteView } from '../../../shell/bytes.ts'
import type { JsonValue } from '../../../types.ts'

export interface UniqFlags {
  count: boolean
  duplicatesOnly: boolean
  uniqueOnly: boolean
  typed: [string, string][]
  ignoreCase: boolean
  allRepeated: 'none' | 'prepend' | 'separate' | null
  group: 'separate' | 'prepend' | 'append' | 'both' | null
  zeroTerminated: boolean
}

// The --all-repeated and --group words, in the order GNU lists each back. No
// aliases in either, so one candidate per line.
const ALL_REPEATED_ARGS = ['none', 'prepend', 'separate'] as const
const GROUP_ARGS = ['prepend', 'append', 'separate', 'both'] as const
// The words uniq's option loop checks as it takes them: the counts, the method
// words and the operands, which uniq's getopt hands over in turn.
const TYPED = [OPERAND, 'skip_fields', 'skip_chars', 'check_chars', 'all_repeated', 'group']

// The words uniq's option loop checks, in the order typed, a count as its
// digits: a method option with no word (`-D`, a bare `--group`) has none to
// check. Mirrors Python's `_typed_words`.
function typedWords(occurrences: readonly [string, ParsedFlagValue][]): [string, string][] {
  return occurrences
    .filter(([, value]) => typeof value !== 'boolean')
    .map(([name, value]): [string, string] => [name, typedText(value)])
}

// Every word uniq's option loop checks, in the order typed; a call whose flags
// carry no tape reads the operands after every option. Mirrors Python's
// `_words`.
function words(fl: FlagView, operands: readonly string[]): [string, string][] {
  const typed = typedWords(fl.occurrences(...TYPED))
  if (typed.every(([name]) => name !== OPERAND)) {
    typed.push(...operands.map((word): [string, string] => [OPERAND, word]))
  }
  return typed
}

// What the uniq engine refuses of the typed words, read in order. Mirrors
// Python's `_engine_refusal`.
function engineRefusal(typed: [string, string][]): StreamRefusal | null {
  try {
    openStreamSync(
      'uniq',
      engineConfig({
        count: false,
        duplicatesOnly: false,
        uniqueOnly: false,
        typed,
        ignoreCase: false,
        allRepeated: null,
        group: null,
        zeroTerminated: false,
      }),
    ).close()
  } catch (err) {
    if (!(err instanceof StreamRefusal)) throw err
    return err
  }
  return null
}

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
  const typed = typedWords(fl.occurrencesBefore(refusals[0]?.[0] ?? 0, ...TYPED))
  const refusal = engineRefusal([...typed, [REFUSED, '']])
  return refusal === null ? null : [fromByteView(`${refusal.message}\n`), refusal.status]
}

function methodWord(
  value: ParsedFlagValue | undefined,
  defaultValue: string,
  allowed: readonly string[],
  option: string,
): string | null {
  if (value === undefined || value === false) return null
  const normalized = value === true ? defaultValue : value
  const word = String(normalized)
  // A non-string bag value (a number, a list) is not a candidate word at
  // all, so it never reaches the matcher and reads as invalid.
  const match = typeof normalized === 'string' ? matchWord(word, allowed) : null
  if (match?.matched !== true) {
    const kind = match === null ? 'invalid' : match.kind
    throw wordRefusalError('uniq', `--${option}`, word, allowed, undefined, kind)
  }
  return match.word
}

function parseFlags(bag: Record<string, FlagValue>, operands: readonly string[]): UniqFlags {
  const fl = new FlagView(bag, specOf('uniq'))
  const typed = words(fl, operands)
  const count = fl.asBool('count')
  const duplicatesOnly = fl.asBool('repeated')
  const uniqueOnly = fl.asBool('unique')
  const allRepeated = methodWord(
    fl.asBool('D') ? true : (fl.raw('all_repeated') as ParsedFlagValue | undefined),
    'none',
    ALL_REPEATED_ARGS,
    'all-repeated',
  ) as UniqFlags['allRepeated']
  const group = methodWord(
    fl.raw('group') as ParsedFlagValue | undefined,
    'separate',
    GROUP_ARGS,
    'group',
  ) as UniqFlags['group']
  return {
    count,
    duplicatesOnly,
    uniqueOnly,
    typed,
    ignoreCase: fl.asBool('ignore_case'),
    allRepeated,
    group,
    zeroTerminated: fl.asBool('zero_terminated'),
  }
}

/** The options GNU uniq refuses together once it has read them all. Mirrors
 * Python's `_conflict`. */
function conflict(parsed: UniqFlags): string | null {
  if (
    parsed.group !== null &&
    (parsed.count || parsed.duplicatesOnly || parsed.uniqueOnly || parsed.allRepeated !== null)
  ) {
    return 'uniq: --group is mutually exclusive with -c/-d/-D/-u'
  }
  if (parsed.count && parsed.allRepeated !== null) {
    return 'uniq: printing all duplicated lines and repeat counts is meaningless'
  }
  return null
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
): UniqFlags | IOResult {
  const typedRefusal = engineRefusal(words(new FlagView(bag, specOf('uniq')), operands))
  if (typedRefusal !== null) return refused(typedRefusal)
  let parsed: UniqFlags
  try {
    parsed = parseFlags(bag, operands)
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return new IOResult({ exitCode: 1, stderr: encodeText(`${message}\n`) })
  }
  const refusal = conflict(parsed)
  if (refusal !== null) return new IOResult({ exitCode: 1, stderr: encodeText(`${refusal}\n`) })
  return parsed
}

/** The uniq engine's config, the counts and operands as typed. Mirrors Python's
 * `engine_config`. */
export function engineConfig(parsed: UniqFlags): Record<string, JsonValue> {
  return {
    count: parsed.count,
    repeated: parsed.duplicatesOnly,
    unique: parsed.uniqueOnly,
    typed: parsed.typed.map(([name, text]) => [name, byteView(text)]),
    ignore_case: parsed.ignoreCase,
    all_repeated: parsed.allRepeated,
    group: parsed.group,
    zero_terminated: parsed.zeroTerminated,
  }
}

export async function uniqGeneric(
  parsed: UniqFlags,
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
  const output = streamOutput(await openStream('uniq', engineConfig(parsed)), source, ctx.signal)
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

function namesOutput(operands: readonly (string | PathSpec)[]): boolean {
  return operands.length > 1 || operands.some((w) => typeof w !== 'string' && w.pattern !== null)
}

/**
 * A uniq line writes its second operand, which a pattern the backend
 * expands may name too; a quoted name is no pattern. Mirrors Python's
 * `facts`.
 */
export function facts(fl: FlagView, operands: readonly (string | PathSpec)[]): LineFacts {
  return new LineFacts({ writes: namesOutput(operands) })
}

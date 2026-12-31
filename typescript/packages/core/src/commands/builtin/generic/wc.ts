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

import { fsStrerror, isEbadf, isEisdir, isFsError, isUnopened } from '../../../errors/fs.ts'
import { fsErrorLine } from '../../../errors/render.ts'
import { SharedInput } from '../../../io/async_line_iterator.ts'
import {
  IOResult,
  type CommandOutput,
  SizedInput,
  type ByteSource,
  type PathRecord,
} from '../../../io/types.ts'
import { openStreamSync, reduceStream } from '../../../rs/stream.ts'
import { byteView, decodeText, encodeText, utf8Locale } from '../../../shell/bytes.ts'
import { markPipeReaderDraining } from '../../../shell/console/pipe.ts'
import { DESCRIPTOR_ROOTS } from '../../../shell/constants.ts'
import { FileType, PathSpec, type ReadStreamFn } from '../../../types.ts'
import { concat } from '../../../stdlib/bytes.ts'
import { shellQuote, shellQuoteAlways } from '../../../utils/quote.ts'
import type { Context } from '../../types.ts'
import { specOf } from '../../spec/builtins.ts'
import { UsageError } from '../../errors.ts'
import { FlagView } from '../../spec/flag_view.ts'
import { type FlagValue } from '../../spec/types.ts'
import { usageHint, wordRefusalError } from '../../spec/usage.ts'
import { matchWord } from '../../spec/word_choice.ts'
import { listedNames } from '../utils/files0.ts'
import { mountsOf } from '../utils/links.ts'
import type { MountView } from '../../../view/types.ts'
import { chunks } from '../../../io/cooperative.ts'
import { atOffsets, eachOperand } from '../utils/operands.ts'
import { formatRecords } from '../utils/output.ts'
import { isStdin, regularInput, resolveSource, stdinStream } from '../utils/stream.ts'
import { ZERO_LENGTH_NAME } from '../../../errors/constants.ts'

const decoder = new TextDecoder()

export interface WcRow {
  values: number[]
  label: string | null
}

// How wc names the standard input it reads for want of an operand. Mirrors
// Python's _STDIN_NAME.
const STDIN_NAME = 'standard input'

interface WcCounts {
  lines: number
  words: number
  bytes: number
  chars: number
  maxLineLength: number
}

// The --total words in GNU's order, which is both the accepted set and what
// `--total=x` lists back. No aliases, so one per line.
const TOTAL_ARGS = ['auto', 'always', 'only', 'never'] as const

export interface WcFlags {
  lines: boolean
  words: boolean
  bytes: boolean
  chars: boolean
  maxLineLength: boolean
  total: 'auto' | 'always' | 'only' | 'never'
  files0From: PathSpec | null
}

// One `--total` word, or a prefix of one, as the word it names; throws wc's
// refusal of the word. `--total=` is not the default: GNU reads the empty word
// as a prefix of every candidate and answers `ambiguous argument ''` (exit 1).
// Mirrors Python's `_total_word`.
function totalWord(word: string): WcFlags['total'] {
  const match = matchWord(word, TOTAL_ARGS)
  if (!match.matched) {
    throw wordRefusalError('wc', '--total', word, TOTAL_ARGS, undefined, match.kind)
  }
  return match.word as WcFlags['total']
}

/**
 * What wc refuses among the options typed before a refused word: its stderr
 * and exit status, or null when nothing before the word is refused.
 * `refusals` are the parser's, each as how many tape entries it read before it
 * and the line getopt printed for it; wc's loop stops at the first.
 *
 * GNU wc checks each `--total` word as its getopt loop takes it, and the loop
 * stops at the first word getopt refuses, so `wc --total=bogus --nope`
 * refuses the word. Mirrors loop_refusal in wc.py.
 */
export function loopRefusal(
  ctx: Context,
  refusals: readonly (readonly [number, string])[],
): [Uint8Array, number] | null {
  const fl = new FlagView(ctx.flags, specOf('wc'))
  try {
    for (const [, word] of fl.textsBefore(refusals[0]?.[0] ?? 0, 'total')) totalWord(word)
  } catch (err) {
    if (!(err instanceof UsageError)) throw err
    return [encodeText(`${err.message}\n`), err.exitCode]
  }
  return null
}

export function parseFlags(bag: Record<string, FlagValue>): WcFlags | string {
  const fl = new FlagView(bag, specOf('wc'))
  // Each word is checked where it was typed, the first bad one refused as
  // GNU's option loop refuses it, and the last one counts.
  let total: WcFlags['total'] = 'auto'
  try {
    for (const [, word] of fl.texts('total')) total = totalWord(word)
  } catch (err) {
    if (!(err instanceof UsageError)) throw err
    return `${err.message}\n`
  }
  return {
    lines: fl.asBool('lines'),
    words: fl.asBool('words'),
    bytes: fl.asBool('bytes'),
    chars: fl.asBool('chars'),
    maxLineLength: fl.asBool('max_line_length'),
    total,
    files0From: fl.asPath('files0_from') ?? null,
  }
}

// GNU wc's counts, streamed through mirage-rs. Only -l and -c count without
// decoding; any other count decodes UTF-8, and a byte that decodes to no
// character is part of a word but no character and no column. In a locale
// that is not UTF-8 every byte is a character; with none set it is UTF-8.
// With POSIXLY_CORRECT set only spaces end words, not the non-breaking
// spaces.
// Mirrors Python's wc.
async function wc(source: ByteSource, ctx: Context, flags: WcFlags): Promise<WcCounts> {
  const config = {
    lines: flags.lines,
    words: flags.words,
    bytes: flags.bytes,
    chars: flags.chars,
    max_line_length: flags.maxLineLength,
  }
  if (!Object.values(config).some(Boolean)) {
    Object.assign(config, { lines: true, words: true, bytes: true })
  }
  const counted = {
    ...config,
    utf8: utf8Locale(ctx.env, true),
    posix: Object.hasOwn(ctx.env ?? {}, 'POSIXLY_CORRECT'),
  }
  const report = decoder.decode(await reduceStream('wc', counted, source, ctx.signal))
  const [lines = 0, words = 0, bytes = 0, chars = 0, maxLineLength = 0] = report
    .split(' ')
    .map((value) => Number(value))
  return { lines, words, bytes, chars, maxLineLength }
}

function selectedValues(counts: WcCounts, flags: WcFlags): number[] {
  const selected = flags.lines || flags.words || flags.bytes || flags.chars || flags.maxLineLength
  if (!selected) return [counts.lines, counts.words, counts.bytes]
  const values: number[] = []
  if (flags.lines) values.push(counts.lines)
  if (flags.words) values.push(counts.words)
  if (flags.chars) values.push(counts.chars)
  if (flags.bytes) values.push(counts.bytes)
  if (flags.maxLineLength) values.push(counts.maxLineLength)
  return values
}

/** The bytes left in the regular file a redirect opened as standard input,
 * as GNU's wc -c takes them off fstat and lseek, its offset moved to the
 * file's end; null for other input, which is read and counted. `mounts`
 * says what the command's mounts pin. Mirrors Python's counted_by_seek. */
async function countedBySeek(
  stdin: ByteSource | null | undefined,
  mounts?: MountView,
): Promise<number | null> {
  const found = await regularInput(stdin, mounts)
  if (found === null) return null
  const [reader, offset, size] = found
  await reader.seekTo(size)
  return size - offset
}

/** The size of the regular file standard input was redirected from, null for
 * a pipe, a device or anything else. Mirrors Python's stdin_size. */
export async function stdinSize(stdin: ByteSource | null): Promise<number | null> {
  const fstat = stdin instanceof SizedInput || stdin instanceof SharedInput ? stdin.fstat : null
  const found = fstat === null ? null : await fstat()
  return found?.type === FileType.FILE ? found.size : null
}

/**
 * GNU wc's column width, which it takes from the operands.
 *
 * One operand, or stdin, shown with one count prints unpadded. Otherwise the
 * width is the digits of the regular files' total size, and at least 7 once
 * any operand is a stream or a directory, whose size GNU cannot know
 * (coreutils 9.7). Standard input redirected from a regular file counts by
 * that file's size, as GNU reads it off `fstat`; one never open (`<&-`)
 * fails that fstat and sizes nothing. `sizes` holds, per operand whose
 * fstat answered, a regular file's size or null for a stream or a
 * directory; `operands` counts the operands given, 1 for stdin. Mirrors
 * Python's number_width.
 */
export function numberWidth(
  sizes: readonly (number | null)[],
  operands: number,
  counts: number,
): number {
  if (operands <= 1 && counts === 1) return 1
  let total = 0
  for (const size of sizes) total += size ?? 0
  const width = String(total).length
  return sizes.includes(null) ? Math.max(width, 7) : width
}

export function formatWcLines(rows: WcRow[], width: number | null = null): string[] {
  const engine = openStreamSync('wc', {
    report: rows.map((row) => ({
      values: row.values,
      label: row.label === null ? null : byteView(row.label),
    })),
    width,
  })
  try {
    const output = [engine.finish()]
    while (engine.busy()) output.push(engine.drain())
    return decodeText(concat(output)).split('\n').slice(0, -1)
  } finally {
    engine.close()
  }
}

// Append the `total` row --total asks for and render the report. `only`
// prints the grand total alone and unlabeled; `auto` prints one when more
// than one operand was counted. Returns null when there is nothing to print.
export function formatCountRows(
  rows: WcRow[],
  totalValues: number[],
  operandCount: number,
  total: WcFlags['total'],
  width: number | null = null,
): ByteSource | null {
  const lines = countLines(rows, totalValues, operandCount, total, width)
  return lines.length === 0 ? null : formatRecords(lines)
}

/**
 * The lines formatCountRows prints, one per row and the total, without
 * terminators. Mirrors Python's count_lines.
 */
export function countLines(
  rows: WcRow[],
  totalValues: number[],
  operandCount: number,
  total: WcFlags['total'],
  width: number | null = null,
): string[] {
  if (total === 'only') return [totalValues.join(' ')]
  const out = [...rows]
  if (total === 'always' || (total === 'auto' && operandCount > 1)) {
    out.push({ values: totalValues, label: 'total' })
  }
  if (out.length === 0) return []
  return formatWcLines(out, width)
}

/** The line refusing one `--files0-from` entry, empty for none. */
function listedRefusal(listedFrom: string, p: PathSpec, run: number): string {
  if (p.rawPath === '')
    return `wc: ${shellQuote(listedFrom)}:${String(run + 1)}: ${ZERO_LENGTH_NAME}\n`
  if (listedFrom === '-' && p.rawPath === '-') {
    return "wc: when reading file names from stdin, no file name of '-' allowed\n"
  }
  return ''
}

/**
 * The paths a `--files0-from` list names, or wc's refusal of the list itself.
 * Mirrors Python's `_listed`.
 */
async function listed(
  source: PathSpec,
  stream: ReadStreamFn,
  cwd: PathSpec,
): Promise<PathSpec[] | IOResult> {
  const label = source.rawPath
  let names: string[]
  try {
    names = await listedNames(source, stream)
  } catch (e) {
    if (!isFsError(e)) throw e
    const line =
      isEisdir(e) || isEbadf(e)
        ? `wc: ${shellQuote(label)}: read error: ${fsStrerror(e) ?? ''}\n`
        : `wc: cannot open ${shellQuoteAlways(label)} for reading: ${fsStrerror(e) ?? ''}\n`
    return new IOResult({ exitCode: 1, stderr: encodeText(line) })
  }
  return names.map((name) => PathSpec.fromStrPath(name, undefined, cwd))
}

/** How many columns a row shows under these flags. */
export function shownCounts(flags: WcFlags): number {
  return selectedValues({ lines: 0, words: 0, bytes: 0, chars: 0, maxLineLength: 0 }, flags).length
}

async function formatMulti(
  paths: readonly PathSpec[],
  parsed: WcFlags,
  ctx: Context,
  stream: ReadStreamFn<[path: PathSpec, signal?: AbortSignal]>,
  listedFrom: string | null,
  lineCount?: (p: PathSpec) => Promise<number | null>,
  sizeOf?: (p: PathSpec) => Promise<number | null>,
  statSize?: (p: PathSpec) => Promise<number | null>,
): Promise<CommandOutput> {
  const rows: WcRow[] = []
  const records: PathRecord[] = []
  const sizes: (number | null)[] = []
  const total: WcCounts = { lines: 0, words: 0, bytes: 0, chars: 0, maxLineLength: 0 }
  const notes: [number, string][] = []
  const counted =
    parsed.lines &&
    !(parsed.words || parsed.bytes || parsed.chars || parsed.maxLineLength) &&
    lineCount !== undefined
      ? lineCount
      : null
  const bytesOnly =
    parsed.bytes && !(parsed.lines || parsed.words || parsed.chars || parsed.maxLineLength)
  const sized = bytesOnly && sizeOf !== undefined ? sizeOf : null
  let unsized = false
  const stdinSized = paths.some((p) => isStdin(p)) ? await stdinSize(ctx.stdin) : null
  // Sizes taken from stats are asked together, as many as the mount takes at
  // once, so operands no batch read answered (missing ones) cost one round; a
  // file whose stat gives no size is read and counted in it. A list can name
  // files of several mounts, and asks for as many as the one that takes the
  // fewest.
  const atOnce = mountsOf(ctx)?.concurrentReads
  const together =
    sized === null || atOnce == null
      ? 1
      : (listedFrom === null ? paths.slice(0, 1) : paths).reduce(
          (least, p) => Math.min(least, atOnce(p.virtual)),
          Infinity,
        )
  // Read descriptors and repeated names in order. A second read of a
  // stream takes only what the first left.
  const seen = new Set<string>()
  const presized =
    sized !== null && paths.length > 1 && together > 1
      ? await eachOperand(
          paths,
          async (p, stop): Promise<{ size: number | null } | { error: unknown } | null> => {
            if (
              isStdin(p) ||
              p.rawPath === '' ||
              DESCRIPTOR_ROOTS.some((root) => p.virtual.startsWith(root)) ||
              seen.has(p.virtual)
            )
              return null
            seen.add(p.virtual)
            try {
              // Once another operand has failed, a read not yet sent is never
              // sent, its own stat out or not, and one under way stops at its
              // next pull.
              const size =
                (await sized(p)) ??
                (await wc(chunks(stream(p, stop), stop, false), ctx, parsed)).bytes
              return { size }
            } catch (error) {
              if (!isFsError(error)) throw error
              return { error }
            }
          },
          together,
        )
      : null
  const sizeAt = async (run: number, p: PathSpec): Promise<number | null> => {
    const early = presized?.[run]
    if (early == null) return sized === null ? null : sized(p)
    if ('error' in early) throw early.error
    return early.size
  }
  for (const [run, p] of paths.entries()) {
    if (listedFrom !== null) {
      const refusal = listedRefusal(listedFrom, p, run)
      if (refusal !== '') {
        notes.push([rows.length, refusal])
        continue
      }
    }
    let counts: WcCounts
    let known: number | null = null
    let fromMount = false
    try {
      const found = counted === null || isStdin(p) ? null : await counted(p)
      const size = isStdin(p)
        ? bytesOnly
          ? await countedBySeek(ctx.stdin, mountsOf(ctx))
          : null
        : await sizeAt(run, p)
      if (found !== null) {
        counts = { lines: found, words: 0, bytes: 0, chars: 0, maxLineLength: 0 }
        fromMount = true
        if (statSize !== undefined && paths.length > 1) known = await statSize(p)
        unsized ||= known === null
      } else if (size !== null) {
        counts = { lines: 0, words: 0, bytes: size, chars: 0, maxLineLength: 0 }
      } else {
        counts = await wc(stream(p), ctx, parsed)
      }
    } catch (e) {
      if (!isFsError(e)) throw e
      // GNU opens a directory and fails only to read it, so it prints a row
      // of zeros, then the error, and pads as for a stream; a standard input
      // never open fails its fstat too, so it sizes nothing.
      if (isEisdir(e) || isEbadf(e)) {
        const zero = { lines: 0, words: 0, bytes: 0, chars: 0, maxLineLength: 0 }
        rows.push({ values: selectedValues(zero, parsed), label: p.rawPath })
        records.push({ path: p, run, values: selectedValues(zero, parsed) })
        if (!isUnopened(e)) sizes.push(null)
      }
      notes.push([rows.length, fsErrorLine('wc', p, e)])
      continue
    }
    rows.push({ values: selectedValues(counts, parsed), label: p.rawPath })
    records.push({ path: p, run, values: selectedValues(counts, parsed) })
    sizes.push(isStdin(p) ? stdinSized : fromMount ? known : counts.bytes)
    total.lines += counts.lines
    total.words += counts.words
    total.bytes += counts.bytes
    total.chars += counts.chars
    total.maxLineLength = Math.max(total.maxLineLength, counts.maxLineLength)
  }
  const width = unsized
    ? null
    : listedFrom === '-'
      ? 1
      : numberWidth(sizes, paths.length, shownCounts(parsed))
  const io = new IOResult({ exitCode: notes.length > 0 ? 1 : 0, records })
  const printed = countLines(rows, selectedValues(total, parsed), paths.length, parsed.total, width)
  const starts = [0]
  for (const line of printed) starts.push((starts.at(-1) ?? 0) + formatRecords([line]).byteLength)
  const placed = notes.map(
    ([row, line]) =>
      [
        parsed.total === 'only' ? 0 : (starts[Math.min(row, printed.length)] ?? 0),
        encodeText(line),
      ] as const,
  )
  if (printed.length === 0 && placed.length === 0) return [null, io]
  return [atOffsets(formatRecords(printed), placed, io), io]
}

/**
 * Run wc over resolved operands, GNU semantics. Lines counted alone are asked
 * of `lineCount` first, so a mount that can count a file's lines on its own
 * (a `COUNT(*)` on a table) does not send it; null, or no `lineCount`, reads
 * the file. A row counted that way brings no byte size, so beside other
 * operands its size is asked of `statSize` for the column width, and where a
 * row has none the columns are as wide as the printed numbers. Bytes counted
 * alone are asked of `sizeOf` first, as GNU takes a regular file's size from
 * its stat, and several operands ask `readMany` for their stats together
 * (`firstLines: 0`). Mirrors Python's `wc_generic` and `format_multi`.
 */
export async function wcGeneric(
  paths: PathSpec[],
  ctx: Context,
  stream: ReadStreamFn<[path: PathSpec, signal?: AbortSignal]>,
  lineCount?: (p: PathSpec) => Promise<number | null>,
  sizeOf?: (p: PathSpec) => Promise<number | null>,
  statSize?: (p: PathSpec) => Promise<number | null>,
  readMany?: (paths: readonly PathSpec[], options?: { firstLines?: number }) => Promise<void>,
): Promise<CommandOutput> {
  const parsed = parseFlags(ctx.flags)
  if (typeof parsed === 'string') {
    return [null, new IOResult({ exitCode: 1, stderr: encodeText(parsed) })]
  }
  stream = stdinStream(stream, ctx.stdin)
  let listedFrom: string | null = null
  if (parsed.files0From !== null) {
    const extra = paths[0]
    if (extra !== undefined) {
      const line =
        `wc: extra operand ${shellQuoteAlways(extra.rawPath)}\n` +
        'file operands cannot be combined with --files0-from\n' +
        `${usageHint('wc')}\n`
      return [null, new IOResult({ exitCode: 1, stderr: encodeText(line) })]
    }
    const found = await listed(parsed.files0From, stream, ctx.cwd)
    if (found instanceof IOResult) return [null, found]
    listedFrom = parsed.files0From.rawPath
    paths = found
    // A listed name may sit on another mount than the one that counts lines,
    // so a list reads every file it names.
    lineCount = undefined
  }
  const named = paths.filter((p) => p.rawPath !== '')
  const shortcut =
    shownCounts(parsed) === 1 &&
    ((parsed.lines && lineCount !== undefined) || (parsed.bytes && sizeOf !== undefined))
  if (named.length > 0 && !shortcut) await readMany?.(named)
  else if (parsed.bytes && named.length > 1) await readMany?.(named, { firstLines: 0 })
  if (paths.length > 0 || listedFrom !== null) {
    return formatMulti(paths, parsed, ctx, stream, listedFrom, lineCount, sizeOf, statSize)
  }
  let counts: WcCounts
  let io = new IOResult()
  let sizes = [await stdinSize(ctx.stdin)]
  const left =
    parsed.bytes && !(parsed.lines || parsed.words || parsed.chars || parsed.maxLineLength)
      ? await countedBySeek(ctx.stdin, mountsOf(ctx))
      : null
  const release =
    left === null && ctx.signal?.aborted !== true ? markPipeReaderDraining(ctx.stdin) : undefined
  try {
    counts =
      left !== null
        ? { lines: 0, words: 0, bytes: left, chars: 0, maxLineLength: 0 }
        : await wc(resolveSource(ctx.stdin), ctx, parsed)
  } catch (e) {
    if (!isEisdir(e) && !isEbadf(e)) throw e
    if (isUnopened(e)) sizes = []
    // GNU opens standard input and fails only to read it: a row of zeros,
    // and the error naming it as standard input.
    counts = { lines: 0, words: 0, bytes: 0, chars: 0, maxLineLength: 0 }
    io = new IOResult({ exitCode: 1, stderr: encodeText(fsErrorLine('wc', STDIN_NAME, e)) })
  } finally {
    release?.()
  }
  const values = selectedValues(counts, parsed)
  if (parsed.total === 'only') {
    return [encodeText(`${values.join(' ')}\n`), io]
  }
  const rows: WcRow[] = [{ values, label: null }]
  if (parsed.total === 'always') rows.push({ values, label: 'total' })
  const width = numberWidth(sizes, 1, values.length)
  return [formatRecords(formatWcLines(rows, width)), io]
}

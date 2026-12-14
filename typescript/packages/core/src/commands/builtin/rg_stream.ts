import * as z from 'zod'

import { closeQuietly, discardStreams } from '../../io/stream.ts'
import { YieldBudget } from '../../io/yield_budget.ts'
import { StreamRefusal } from '../../rs/errors.ts'
import type { OpenStream } from '../../rs/stream.ts'
import { openStream, openStreamSync } from '../../rs/stream.ts'
import { encodeText } from '../../shell/bytes.ts'
import type { JsonValue } from '../../types.ts'
import { UsageError } from '../errors.ts'
import { isLiteralPattern } from './grep_pushdown.ts'
import { foldsCase, type RgFlags, type Tally, type Totals } from './rg_search.ts'

const COMPILED = z.object({
  terms: z
    .object({ texts: z.array(z.string()), whole_word: z.boolean(), ignore_case: z.boolean() })
    .nullable(),
  pcre: z.boolean(),
})
export type SearchHints = NonNullable<z.infer<typeof COMPILED>['terms']>
export type Compiled = z.infer<typeof COMPILED>
const TALLY = z.object({
  selected: z.boolean(),
  binary: z.boolean(),
  skipped: z.boolean(),
  matches: z.number().nonnegative(),
  matched_lines: z.number().nonnegative(),
  searched: z.number().nonnegative(),
  nul: z.number().nonnegative().nullable(),
  error: z.string().nullable(),
})
const BLOCK_BYTES = 64 * 1024
const OUTPUT_BYTES = 64 * 1024
const DEC = new TextDecoder()
const ENC = new TextEncoder()

export class RgProgram {
  constructor(readonly stream: OpenStream) {}
}

export function latin1(text: string): string {
  const data = encodeText(text)
  const pieces: string[] = []
  for (let at = 0; at < data.length; at += 8192)
    pieces.push(String.fromCharCode(...data.subarray(at, at + 8192)))
  return pieces.join('')
}

export function streamConfig(
  pattern: string,
  neverMatch: boolean,
  f: RgFlags,
  regexSizeLimit: number | null = null,
  dfaSizeLimit: number | null = null,
): Record<string, JsonValue> {
  // PCRE2 folds as -S reads the pattern here, which the default engine works
  // out itself; --engine auto hands it the same answer.
  const pcre = f.engine !== 'default'
  return {
    pattern,
    never_match: neverMatch,
    engine: f.engine,
    ban_nul: !(f.text || f.nullData),
    regex_size_limit: regexSizeLimit,
    dfa_size_limit: dfaSizeLimit,
    ignore_case: pcre ? foldsCase(pattern, f.fixedString, f) : f.ignoreCase,
    smart_case: f.smartCase && !pcre,
    whole_word: f.wholeWord,
    line_regexp: f.lineRegexp,
    fixed_string: f.fixedString,
    unicode: f.unicode,
    multiline: f.multiline === true,
    multiline_dotall: f.multilineDotall === true,
    crlf: f.crlf === true,
    null_data: f.nullData,
    invert: f.invert,
    line_numbers: f.lineNumbers,
    column: f.column,
    vimgrep: f.vimgrep,
    byte_offsets: f.byteOffsets,
    only_matching: f.onlyMatching,
    trim: f.trim,
    max_columns_preview: f.maxColumnsPreview,
    null: f.null,
    quiet: f.quiet,
    count_only: f.countOnly,
    count_matches: f.countMatches,
    include_zero: f.includeZero,
    files_only: f.filesOnly,
    files_without_match: f.filesWithoutMatch,
    heading: f.heading,
    passthru: f.passthru,
    stop_on_nonmatch: f.stopOnNonmatch,
    stats: f.stats === true,
    json: f.json === true,
    max_columns: f.maxColumns,
    max_count: f.maxCount,
    context_after: f.contextAfter,
    context_before: f.contextBefore,
    replace: f.replace === null ? null : latin1(f.replace),
    context_separator: f.contextSeparator === null ? null : latin1(f.contextSeparator),
    field_match_separator: latin1(f.fieldMatchSeparator),
    field_context_separator: latin1(f.fieldContextSeparator),
  }
}

export async function openRg(
  pattern: string,
  neverMatch: boolean,
  f: RgFlags,
  regexSizeLimit: number | null = null,
  dfaSizeLimit: number | null = null,
): Promise<RgProgram> {
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(encodeText(pattern))
  } catch (error) {
    if (error instanceof TypeError) throw new UsageError('rg: pattern given is not valid UTF-8')
    throw error
  }
  try {
    return new RgProgram(
      await openStream('rg', streamConfig(pattern, neverMatch, f, regexSizeLimit, dfaSizeLimit)),
    )
  } catch (error) {
    if (error instanceof StreamRefusal) throw new UsageError(`rg: ${error.message}`)
    throw error
  }
}

export function settle(stream: OpenStream, tally: Tally): void {
  const progress = TALLY.parse(JSON.parse(DEC.decode(stream.metadata())))
  tally.selected = progress.selected
  tally.binary = progress.binary
  tally.skipped = progress.skipped
  tally.matches = progress.matches
  tally.matchedLines = progress.matched_lines
  tally.searched = progress.searched
  tally.nul = progress.nul
  if (progress.error !== null) tally.error = progress.error
}

/**
 * A search's output, held until `OUTPUT_BYTES` of it gather or the chunk it
 * came from is searched, and handed on as the feeds and drains gave it back,
 * the tally settled once for what is handed on together, which a reader of a
 * piece may look at. Python joins what is held into one write, as each write
 * there costs a turn of several generators; here a write is cheap, and a
 * joined copy leaves the output twice over for the collector.
 */
export class HeldOutput {
  private parts: Uint8Array[] = []
  private size = 0

  constructor(
    private readonly stream: OpenStream,
    private readonly tally: Tally,
  ) {}

  /** Hold `output`, and hand on what is held once it reaches `OUTPUT_BYTES`. */
  add(output: Uint8Array): readonly Uint8Array[] {
    if (output.byteLength > 0) {
      this.parts.push(output)
      this.size += output.byteLength
    }
    return this.size >= OUTPUT_BYTES ? this.take() : []
  }

  /** What is held, none when nothing is. */
  take(): readonly Uint8Array[] {
    if (this.parts.length === 0) return []
    settle(this.stream, this.tally)
    const parts = this.parts
    this.parts = []
    this.size = 0
    return parts
  }
}

async function* drained(
  stream: OpenStream,
  output: Uint8Array,
  budget: YieldBudget,
): AsyncGenerator<Uint8Array> {
  for (;;) {
    if (output.byteLength > 0) yield output
    if (!stream.busy()) return
    await budget.run()
    output = stream.drain()
  }
}

export function formatMessage(message: Record<string, JsonValue>): Uint8Array {
  const stream = openStreamSync('rg_format', {})
  try {
    return stream.feed(ENC.encode(JSON.stringify(message)))
  } finally {
    stream.close()
  }
}

export async function* streamHaystack(
  source: AsyncIterable<Uint8Array>,
  program: RgProgram,
  f: RgFlags,
  name: string,
  label: string | null,
  tally: Tally,
  signal: AbortSignal | undefined,
  named: boolean,
  pipe: boolean,
  size: number | null = null,
): AsyncGenerator<Uint8Array> {
  const stream = program.stream
  const binaryMode =
    f.text || f.nullData
      ? 'text'
      : f.json === true && (named || f.binary)
        ? 'note'
        : named || f.binary
          ? 'convert'
          : 'quit'
  stream.begin({
    name: latin1(name),
    label: label === null ? null : latin1(label),
    binary_mode: binaryMode,
    encoding: f.encoding ?? 'auto',
    pipe,
    ...(f.multiline === true ? { size } : {}),
  })
  const budget = new YieldBudget(signal)
  const held = new HeldOutput(stream, tally)
  try {
    if (!stream.done()) {
      for await (const chunk of source) {
        await budget.run()
        for (let offset = 0; offset < chunk.byteLength; offset += BLOCK_BYTES) {
          if (stream.done()) break
          await budget.run()
          const fed = stream.feed(chunk.subarray(offset, offset + BLOCK_BYTES))
          for await (const output of drained(stream, fed, budget)) yield* held.add(output)
        }
        yield* held.take()
        if (stream.done()) break
      }
    }
    for await (const output of drained(stream, stream.finish(), budget)) yield* held.add(output)
    yield* held.take()
  } catch (error) {
    await discardStreams(source)
    throw error
  } finally {
    settle(stream, tally)
    await closeQuietly(source)
  }
}

export function formatOutput(program: RgProgram, message: Record<string, JsonValue>): Uint8Array {
  return program.stream.feedInput(2, ENC.encode(JSON.stringify(message)))
}

export function totalsConfig(totals: Totals): Record<string, JsonValue> {
  return {
    matches: totals.matches,
    matched_lines: totals.matchedLines,
    with_match: totals.withMatch,
    searched: totals.searched,
    printed: totals.printed,
    bytes_searched: totals.bytesSearched,
    elapsed: totals.elapsed,
  }
}

export async function formatTotals(
  totals: Totals,
  kind: 'summary' | 'stats',
  total: number,
): Promise<Uint8Array> {
  const stream = await openStream('rg_format', {})
  try {
    return stream.feed(ENC.encode(JSON.stringify({ kind, totals: totalsConfig(totals), total })))
  } finally {
    stream.close()
  }
}

export function compiledTerms(program: RgProgram): Compiled {
  return COMPILED.parse(JSON.parse(DEC.decode(program.stream.metadata())))
}

/**
 * Keep literal alternatives intact before case expansion shortens them.
 * Only the grouped hook promises complete Unicode case folding. For a
 * regex with any nonliteral branch, use the engine's conservative hints.
 */
export function groupedLiterals(pattern: string, f: RgFlags): SearchHints | null {
  const joined = f.fixedString ? pattern : pattern.replaceAll('|', '\n')
  const texts = [...new Set(joined.split('\n'))]
  const wholeWord = f.wholeWord || f.lineRegexp
  if (
    texts.some(
      (text) =>
        !text ||
        (!wholeWord && encodeText(text).length < 3) ||
        !isLiteralPattern(text, f.fixedString),
    )
  )
    return null
  return { texts, whole_word: wholeWord, ignore_case: foldsCase(pattern, f.fixedString, f) }
}

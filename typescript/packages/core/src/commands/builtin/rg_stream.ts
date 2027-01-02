import * as z from 'zod'

import { PipeClosed } from '../../io/errors.ts'
import { closeQuietly, discardStreams } from '../../io/stream.ts'
import { YieldBudget } from '../../io/yield_budget.ts'
import { StreamRefusal } from '../../rs/errors.ts'
import type { OpenStream } from '../../rs/stream.ts'
import { drained, openStream, openStreamSync } from '../../rs/stream.ts'
import { byteView, encodeText } from '../../shell/bytes.ts'
import type { JsonValue } from '../../types.ts'
import { UsageError } from '../errors.ts'
import { foldsCase, type Totals } from './rg_search.ts'
import type { RgFlags, Tally } from './types.ts'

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
/**
 * How ripgrep gets an input's bytes: from a file it maps or reads, or from
 * standard input, which is a file a redirect opened or a pipe.
 */
export type Origin = 'mapped' | 'file' | 'stdin' | 'pipe'

const BLOCK_BYTES = 64 * 1024
const OUTPUT_BYTES = 64 * 1024
const DEC = new TextDecoder()
const ENC = new TextEncoder()

export class RgProgram {
  constructor(readonly stream: OpenStream) {}
}

export function streamConfig(patterns: string[], f: RgFlags): Record<string, JsonValue> {
  // PCRE2 folds as -S reads the patterns here, which the default engine works
  // out itself; --engine auto hands it the same answer.
  const pcre = f.engine !== 'default'
  return {
    patterns: [...new Set(patterns)],
    engine: f.engine,
    ban_nul: !(f.text || f.nullData),
    regex_size_limit: f.regexSizeLimit ?? null,
    dfa_size_limit: f.dfaSizeLimit ?? null,
    ignore_case: pcre ? foldsCase(patterns, f.fixedString, f) : f.ignoreCase,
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
    // Under -q --json prints no records, and its summary counts a file as
    // --stats does.
    stats: f.stats === true || (f.json === true && f.quiet),
    json: f.json === true && !f.quiet,
    max_columns: f.maxColumns,
    max_count: f.maxCount,
    context_after: f.contextAfter,
    context_before: f.contextBefore,
    replace: f.replace === null ? null : byteView(f.replace),
    context_separator: f.contextSeparator === null ? null : byteView(f.contextSeparator),
    field_match_separator: byteView(f.fieldMatchSeparator),
    field_context_separator: byteView(f.fieldContextSeparator),
  }
}

export async function openRg(patterns: string[], f: RgFlags): Promise<RgProgram> {
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(encodeText(patterns.join('\n')))
  } catch (error) {
    if (error instanceof TypeError) throw new UsageError('rg: pattern given is not valid UTF-8')
    throw error
  }
  try {
    return new RgProgram(await openStream('rg', streamConfig(patterns, f)))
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

  /** Hand on the held pieces once they reach the output threshold. */
  add(output: Uint8Array): readonly Uint8Array[] | null {
    if (output.byteLength > 0) {
      this.parts.push(output)
      this.size += output.byteLength
    }
    return this.size >= OUTPUT_BYTES ? this.take() : null
  }

  /** What is held, none when nothing is. */
  take(): readonly Uint8Array[] | null {
    if (this.parts.length === 0) return null
    settle(this.stream, this.tally)
    const parts = this.parts
    this.parts = []
    this.size = 0
    return parts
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
  origin: Origin,
  size: number | null = null,
): AsyncGenerator<Uint8Array> {
  const stream = program.stream
  const binaryMode = f.text || f.nullData ? 'text' : named || f.binary ? 'convert' : 'quit'
  const shown = byteView(name)
  stream.begin({
    name: shown,
    label: label === name ? shown : label === null ? null : byteView(label),
    binary_mode: binaryMode,
    encoding: f.encoding ?? 'auto',
    origin,
    ...(f.multiline === true ? { size } : {}),
  })
  const budget = new YieldBudget(signal)
  const held = new HeldOutput(stream, tally)
  let finalPieces: readonly Uint8Array[] | null = null
  try {
    if (!stream.done()) {
      for await (const chunk of source) {
        const pending = budget.run()
        if (pending !== undefined) await pending
        if (chunk.byteLength === 0) continue
        for (let offset = 0; offset < chunk.byteLength; offset += BLOCK_BYTES) {
          if (offset > 0) {
            if (stream.done()) break
            const next = budget.run()
            if (next !== undefined) await next
          }
          const block =
            chunk.byteLength <= BLOCK_BYTES ? chunk : chunk.subarray(offset, offset + BLOCK_BYTES)
          const output = stream.feed(block)
          const ready = output.byteLength > 0 ? held.add(output) : null
          if (ready !== null) yield* ready
          if (stream.busy()) {
            for await (const part of drained(stream, budget)) {
              const pieces = held.add(part)
              if (pieces !== null) yield* pieces
            }
          }
        }
        const rest = held.take()
        if (rest !== null) yield* rest
        if (stream.done()) break
      }
    }
    for await (const output of drained(stream, budget, stream.finish())) {
      const ready = held.add(output)
      if (ready !== null) yield* ready
    }
    finalPieces = held.take()
    if (finalPieces !== null) yield* finalPieces
  } catch (error) {
    if (!(error instanceof PipeClosed)) await discardStreams(source)
    throw error
  } finally {
    // A final piece already settled the tally before it reached the reader.
    if (finalPieces === null) settle(stream, tally)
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

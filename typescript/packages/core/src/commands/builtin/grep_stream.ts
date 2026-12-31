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

import { byteView, encodeText, textView } from '../../shell/bytes.ts'
import type { SharedInput } from '../../io/async_line_iterator.ts'
import { closeQuietly } from '../../io/stream.ts'
import type { IOResult } from '../../io/types.ts'
import { YieldBudget } from '../../io/yield_budget.ts'
import { StreamRefusal } from '../../rs/errors.ts'
import { drained, openStream, type OpenStream } from '../../rs/stream.ts'
import type { JsonValue } from '../../types.ts'
import { concat } from '../../stdlib/bytes.ts'
import { UsageError } from '../errors.ts'
import { groupLine } from './grep_binary.ts'
import type { SearchLookup } from './grep_pushdown.ts'
import { RegexSyntax, type GrepFlags } from './types.ts'
import { PROBE_BLOCK_BYTES } from './constants.ts'

/**
 * The mirage-rs grep stream's configuration for a command line; a null
 * pattern is a -f list of no patterns, which matches nothing, and `origins`,
 * from patternOrigins, is for a refusal. Mirrors Python's stream_config.
 */
export function streamConfig(
  f: GrepFlags,
  pattern: string | null,
  utf8: boolean,
  lookup: SearchLookup = 'none',
  origins: readonly string[] = [],
): Record<string, JsonValue> {
  const patterns: Uint8Array[] = []
  if (pattern !== null) {
    const data = encodeText(pattern)
    let start = 0
    for (let at = data.indexOf(10); at !== -1; at = data.indexOf(10, start)) {
      patterns.push(data.subarray(start, at))
      start = at + 1
    }
    patterns.push(data.subarray(start))
  }
  const syntax = f.fixedString
    ? 'fixed'
    : f.syntax === RegexSyntax.PERL
      ? 'perl'
      : f.syntax === RegexSyntax.EXTENDED
        ? 'extended'
        : 'basic'
  const separator = groupLine(f)
  return {
    lookup,
    patterns: patterns.map((part) => byteView(part)),
    origins: origins.map((origin) => byteView(origin)),
    syntax,
    ignore_case: f.ignoreCase,
    word: f.wholeWord,
    line: f.lineRegexp,
    utf8,
    invert: f.invert,
    line_numbers: f.lineNumbers,
    byte_offsets: f.byteOffsets,
    count: f.countOnly,
    files_with_matches: f.filesOnly,
    files_without_match: f.filesWithoutMatch,
    quiet: f.quiet,
    only_matching: f.onlyMatching,
    max_count: f.maxCount,
    after: f.afterContext ?? 0,
    before: f.beforeContext ?? 0,
    binary: f.binaryMode,
    null_data: f.nullData === true,
    null: f.null === true,
    initial_tab: f.initialTab === true,
    separator: separator === '' ? null : byteView(separator),
  }
}

/**
 * Compile the pattern list once for the whole command line: the stream,
 * and GNU's warnings about the patterns as stderr. A pattern GNU grep
 * refuses is a UsageError in its wording (exit 2). The caller closes the
 * stream. Mirrors Python's open_grep.
 */
export async function openGrep(
  config: Record<string, JsonValue>,
): Promise<[OpenStream, Uint8Array]> {
  let stream: OpenStream
  try {
    stream = await openStream('grep', config)
  } catch (error) {
    if (error instanceof StreamRefusal) throw new UsageError(`grep: ${textView(error.message)}`)
    throw error
  }
  return [stream, stream.takeStderr()]
}

/** Record the input's status as soon as it changes, and keep any notice. Mirrors Python's settle. */
function settle(stream: OpenStream, io: IOResult, notices: Uint8Array[]): void {
  io.exitCode = stream.status()
  const notice = stream.takeStderr()
  if (notice.byteLength > 0) notices.push(notice)
}

/**
 * What grep was fed past where -m leaves standard input, once it has reached
 * -m: GNU leaves standard input read from a file just past -m's last selected
 * line, so the next command reads on from there. Mirrors Python's
 * `_past_position`.
 */
function pastPosition(
  stream: OpenStream,
  kept: Uint8Array[] | null,
  block: Uint8Array,
  fed: number,
): Uint8Array[] | null {
  if (kept !== null) {
    kept.push(block.slice())
    return kept
  }
  const { positioned } = JSON.parse(new TextDecoder().decode(stream.metadata())) as {
    positioned: number | null
  }
  if (positioned === null) return null
  return [block.slice(Math.min(positioned - fed, block.byteLength))]
}

/**
 * Whether the inputs so far had a line selected, printed or left out, and
 * whether the separator goes before the first group of lines when another
 * search had one. Mirrors Python's `groups_of`.
 */
export function groupsOf(stream: OpenStream): [grouped: boolean, opened: boolean] {
  const said = JSON.parse(new TextDecoder().decode(stream.metadata())) as {
    selected?: boolean
    opened?: boolean
  }
  return [said.selected === true, said.opened === true]
}

/**
 * Run one input through the grep stream, yielding grep's output for it.
 * Each chunk the backend serves is cut into probe-sized blocks, every one a
 * block of the binary-file probe. A back-reference search that needs more
 * than one call's steps leaves the stream busy, and the rest runs a bounded
 * step per `drain`, so an abort lands between steps. The notice follows the
 * lines the input printed, and lands even where a read fails or the reader
 * stops early. Mirrors Python's stream_input.
 */
export async function* streamInput(
  source: AsyncIterable<Uint8Array>,
  stream: OpenStream,
  path: string,
  showFilename: boolean,
  io: IOResult,
  size: number | null = null,
  signal?: AbortSignal,
  consumeAll = false,
  listLabel: string | null = null,
  shared: SharedInput | null = null,
): AsyncIterable<Uint8Array> {
  const budget = new YieldBudget(signal)
  stream.begin({
    label: byteView(path),
    show_filename: showFilename,
    list_label: listLabel === null ? null : byteView(listLabel),
    size,
  })
  io.exitCode = 1
  let kept: Uint8Array[] | null = null
  let fed = 0
  const notices: Uint8Array[] = []
  try {
    try {
      // -m0 reads nothing.
      if (!stream.done() || consumeAll) {
        for await (const chunk of source) {
          const pending = budget.run()
          if (pending !== undefined) await pending
          for (let offset = 0; offset < chunk.byteLength; offset += PROBE_BLOCK_BYTES) {
            if ((offset > 0 || consumeAll) && stream.done()) {
              kept?.push(chunk.slice(offset))
              break
            }
            if (offset > 0) {
              const next = budget.run()
              if (next !== undefined) await next
            }
            const block =
              chunk.byteLength <= PROBE_BLOCK_BYTES
                ? chunk
                : chunk.subarray(offset, offset + PROBE_BLOCK_BYTES)
            const output = stream.feed(block)
            settle(stream, io, notices)
            if (output.byteLength > 0) yield output
            if (stream.busy()) {
              for await (const part of drained(stream, budget, undefined, true)) {
                settle(stream, io, notices)
                if (part.byteLength > 0) yield part
              }
            }
            if (shared !== null) kept = pastPosition(stream, kept, block, fed)
            fed += block.byteLength
          }
          if (stream.done() && !consumeAll) break
        }
      }
    } finally {
      if (shared !== null && kept !== null) shared.lines.unread(concat(kept))
      await closeQuietly(source)
    }
    for await (const part of drained(stream, budget, stream.finish(), true)) {
      settle(stream, io, notices)
      if (part.byteLength > 0) yield part
    }
  } finally {
    io.addStderr(concat(notices))
  }
}

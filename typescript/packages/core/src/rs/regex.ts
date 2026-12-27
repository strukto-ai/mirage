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

import * as z from 'zod'
import type { util } from 'zod'
import { YieldBudget } from '../io/yield_budget.ts'
import { byteView, fromByteView } from '../shell/bytes.ts'
import { concat } from '../utils/bytes.ts'
import { RegexError, SearchLimit, StreamRefusal } from './errors.ts'
import { MovableStream } from './stream.ts'

export type Span = [number, number]
export type Groups = (Span | null)[]
export type PosixDialect = 'sed' | 'posix' | 'emacs'
export type LineSyntax = 'basic' | 'extended' | 'fixed' | 'perl'

const UNSET = 0xffffffff
const SPECIAL = /[\\.[\]()*+?{}|^$]/g
const decoder = new TextDecoder()
const posixMeta = z.object({
  groups: z.number().int().nonnegative(),
  needles: z.array(z.string()).nullable(),
})
const lineMeta = z.object({
  warnings: z.array(z.string()),
  needles: z.array(z.string()).nullable(),
})

/** `text` as a POSIX extended expression that matches only itself. Mirrors Python's posix_escape. */
export function posixEscape(text: string): string {
  return text.replace(SPECIAL, '\\$&')
}

function latin1(bytes: Uint8Array): string {
  let out = ''
  for (let at = 0; at < bytes.length; at += 4096)
    out += String.fromCharCode(...bytes.subarray(at, at + 4096))
  return out
}

function byteLength(code: number): number {
  if (code < 0x80) return 1
  if (code < 0x800) return 2
  // A byte that is no part of a character rides as its surrogate escape.
  if (code >= 0xdc80 && code <= 0xdcff) return 1
  return 3
}

/**
 * A byte view as the bytes mirage-rs searches, and the way back from a byte
 * offset to an index of the view. Mirrors Python's `_Subject`.
 */
class Subject {
  readonly data: Uint8Array
  private readonly starts: Int32Array | null

  constructor(text: string, utf8: boolean) {
    this.data = fromByteView(text, utf8)
    if (this.data.length === text.length) {
      this.starts = null
      return
    }
    const starts = new Int32Array(text.length + 1)
    let offset = 0
    for (let i = 0; i < text.length; i++) {
      starts[i] = offset
      const code = text.charCodeAt(i)
      const next = text.charCodeAt(i + 1)
      if (code >= 0xd800 && code <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
        starts[i + 1] = offset
        offset += 4
        i++
        continue
      }
      offset += byteLength(code)
    }
    starts[text.length] = offset
    this.starts = starts
  }

  offset(index: number): number {
    return this.starts === null ? index : (this.starts[index] ?? index)
  }

  index(offset: number): number {
    const starts = this.starts
    if (starts === null) return offset
    let low = 0
    let high = starts.length - 1
    while (low < high) {
      const mid = (low + high) >> 1
      if ((starts[mid] ?? 0) < offset) low = mid + 1
      else high = mid
    }
    return low
  }
}

function words(data: Uint8Array): number[] {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
  const out: number[] = []
  for (let at = 0; at + 4 <= data.byteLength; at += 4) out.push(view.getUint32(at, true))
  return out
}

function spans(line: string, size: number, data: Uint8Array): Span[] {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
  const out: Span[] = []
  // Ordered, non-overlapping extents only need one byte and UTF-16 cursor.
  let pos = 0
  let offset = 0
  const index = (target: number): number => {
    if (size === line.length) return target
    while (offset < target) {
      const code = line.codePointAt(pos)
      if (code === undefined) break
      offset += code > 0xffff ? 4 : byteLength(code)
      pos += code > 0xffff ? 2 : 1
    }
    return pos
  }
  for (let at = 0; at + 8 <= data.byteLength; at += 8) {
    out.push([index(view.getUint32(at, true)), index(view.getUint32(at + 4, true))])
  }
  return out
}

function open(config: Readonly<Record<string, util.JSONType>>): MovableStream {
  try {
    return new MovableStream('regex', config)
  } catch (err) {
    if (err instanceof StreamRefusal) throw new RegexError(err.message)
    throw err
  }
}

/**
 * The regex streams one compiled expression searches with. A search out of
 * steps stays in its stream, busy, until the caller's drains finish it, so
 * each search takes a stream of its own: an idle one, or a new one while every
 * stream is in another task's search. A stream an aborted search left busy
 * still holds its subject, so it closes rather than going back. Mirrors
 * Python's `_StreamPool`.
 */
class StreamPool {
  readonly metadata: unknown
  private readonly idle: MovableStream[]

  constructor(private readonly config: Readonly<Record<string, util.JSONType>>) {
    const first = open(config)
    this.idle = [first]
    this.metadata = JSON.parse(decoder.decode(first.live.metadata()))
  }

  /**
   * The answer to `request` about `data`, yielding to the loop between the
   * drains of a long search. A refusal throws StreamRefusal with what the
   * search found.
   */
  async ask(
    request: Readonly<Record<string, util.JSONType>>,
    data: Uint8Array,
    signal?: AbortSignal,
  ): Promise<Uint8Array> {
    const movable = this.idle.pop() ?? open(this.config)
    let stream = movable.live
    try {
      const budget = new YieldBudget(signal)
      for (;;) {
        stream = movable.live
        stream.begin(request)
        const parts = [stream.feed(data), stream.finish()]
        for (;;) {
          if (!stream.busy()) return concat(parts)
          await budget.run()
          // A stream closes with its instance when another stream on it
          // traps; the search starts over on the next one.
          if (!stream.live) break
          parts.push(stream.drain())
        }
      }
    } finally {
      if (stream.live && stream.busy()) movable.close()
      else this.idle.push(movable)
    }
  }
}

/**
 * One POSIX expression, searched against whole subjects. A match is the
 * leftmost one and the longest there; its groups lie where the first way of
 * matching that text puts them, trying a repetition's longer counts and an
 * alternation's earlier branches first. Offsets count elements of the byte
 * view the subject arrives as. `dialect` `sed` reads the expression as GNU
 * sed does, `posix` as regcomp does for expr, nl, bash and git, `emacs` in
 * the syntax find's `-regex` defaults to; `multiline` is sed's `M`. A long
 * search yields to the loop between its bounded calls. A refused expression
 * throws RegexError in regerror's wording. Mirrors Python's PosixRegex.
 */
export class PosixRegex {
  readonly groups: number
  /** Texts one of which every match holds, when any are known. */
  readonly needles: string[] | null
  private readonly streams: StreamPool

  constructor(
    pattern: string,
    extended = false,
    dialect: PosixDialect = 'posix',
    ignoreCase = false,
    readonly utf8 = false,
    multiline = false,
  ) {
    const config = {
      mode: 'posix',
      pattern: latin1(fromByteView(pattern, utf8)),
      extended,
      dialect,
      ignore_case: ignoreCase,
      utf8,
      multiline,
    }
    this.streams = new StreamPool(config)
    const meta = posixMeta.parse(this.streams.metadata)
    this.groups = meta.groups
    this.needles = meta.needles
  }

  private spans(subject: Subject, found: readonly number[]): Groups {
    const out: Groups = []
    for (let at = 0; at + 1 < found.length; at += 2) {
      const start = found[at] ?? UNSET
      const end = found[at + 1] ?? UNSET
      out.push(start === UNSET ? null : [subject.index(start), subject.index(end)])
    }
    return out
  }

  /** The leftmost-longest match at or after `at`, and its groups. */
  async search(text: string, at = 0, signal?: AbortSignal): Promise<Groups | null> {
    const subject = new Subject(text, this.utf8)
    const request = { op: 'search', at: subject.offset(at) }
    const found = words(await this.streams.ask(request, subject.data, signal))
    return found.length === 0 ? null : this.spans(subject, found)
  }

  /**
   * How many times git's pickaxe counts the expression in `text`: each match
   * stays in its line, each search resumes where the last one ended (a
   * character further after an empty one), and `^` never holds where it
   * resumes.
   */
  async contains(text: string, signal?: AbortSignal): Promise<number> {
    const data = fromByteView(text, this.utf8)
    return words(await this.streams.ask({ op: 'contains' }, data, signal))[0] ?? 0
  }

  /**
   * Whether the expression matches anywhere in `text`, as sed's addresses
   * ask: with no groups to place, a `$` reads a newline the match goes on to
   * consume even in a pattern with groups.
   */
  async matches(text: string, signal?: AbortSignal): Promise<boolean> {
    const data = fromByteView(text, this.utf8)
    return words(await this.streams.ask({ op: 'test' }, data, signal))[0] === 1
  }
}

const CACHE_SIZE = 256
const cache = new Map<string, PosixRegex>()

/** A compiled PosixRegex, shared by every caller asking the same. Mirrors Python's posix_regex. */
export function posixRegex(
  pattern: string,
  extended = false,
  dialect: PosixDialect = 'posix',
  ignoreCase = false,
  utf8 = false,
  multiline = false,
): PosixRegex {
  const key = JSON.stringify([pattern, extended, dialect, ignoreCase, utf8, multiline])
  const hit = cache.get(key)
  if (hit !== undefined) {
    cache.delete(key)
    cache.set(key, hit)
    return hit
  }
  const regex = new PosixRegex(pattern, extended, dialect, ignoreCase, utf8, multiline)
  cache.set(key, regex)
  if (cache.size > CACHE_SIZE) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
  return regex
}

/**
 * grep's pattern list, matched against one line at a time: a line matches
 * when any pattern does, and `extents` reads matches as -o prints them, the
 * leftmost and longest across the list. `line` (-x) outranks `word` (-w). A
 * refused pattern throws RegexError in grep's wording. `git` is Git's
 * POSIX syntax, any number of -P patterns, and its rules: for -o an empty match
 * ends the line and each search sees only what is left of it, and for -w a
 * pattern's own match is a word or passed over. Mirrors Python's LineRegex.
 */
export class LineRegex {
  readonly warnings: readonly string[]
  readonly needles: string[] | null
  private readonly streams: StreamPool

  constructor(
    patterns: readonly string[],
    syntax: LineSyntax,
    readonly ignoreCase = false,
    readonly utf8 = false,
    word = false,
    line = false,
    git = false,
    origins: readonly string[] = [],
  ) {
    const config = {
      mode: 'lines',
      patterns: patterns.map((part) => latin1(fromByteView(part, utf8))),
      syntax,
      ignore_case: ignoreCase,
      utf8,
      word,
      line,
      git,
      origins: origins.map((origin) => byteView(origin)),
    }
    this.streams = new StreamPool(config)
    const meta = lineMeta.parse(this.streams.metadata)
    this.warnings = meta.warnings
    this.needles = meta.needles
  }

  /**
   * Whether the line, without its terminator, matches. Throws SearchLimit when
   * a -P search gives up at PCRE2's match limit.
   */
  async matches(line: string, signal?: AbortSignal): Promise<boolean> {
    try {
      const found = await this.streams.ask({ op: 'test' }, fromByteView(line, this.utf8), signal)
      return found[0] === 1
    } catch (err) {
      if (err instanceof StreamRefusal) throw new SearchLimit(err.message, [])
      throw err
    }
  }

  /**
   * The leftmost match in the line, found without the rest of it. Throws
   * SearchLimit when a -P search gives up at PCRE2's match limit.
   */
  async first(line: string, signal?: AbortSignal): Promise<Span | null> {
    const subject = fromByteView(line, this.utf8)
    try {
      const found = await this.streams.ask({ op: 'search' }, subject, signal)
      return spans(line, subject.length, found)[0] ?? null
    } catch (err) {
      if (err instanceof StreamRefusal) throw new SearchLimit(err.message, [])
      throw err
    }
  }

  /**
   * Each match grep -o prints from the line. Throws SearchLimit, carrying the
   * matches found before it, when a -P search gives up at PCRE2's match limit.
   */
  async extents(line: string, signal?: AbortSignal): Promise<Span[]> {
    const subject = fromByteView(line, this.utf8)
    try {
      return spans(line, subject.length, await this.streams.ask({ op: 'extents' }, subject, signal))
    } catch (err) {
      if (err instanceof StreamRefusal)
        throw new SearchLimit(err.message, spans(line, subject.length, err.output))
      throw err
    }
  }
}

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
import type { OpenStream } from './stream.ts'
import { MovableStream, openStreamSync } from './stream.ts'

const units = z.array(z.number().int().min(0).max(0x10ffff))
const finalizer = new FinalizationRegistry<OpenStream>((stream) => {
  stream.close()
})
const decoder = new TextDecoder()
const CHUNK = 4096
const CACHE_SIZE = 256
// The longest name one Wasm call compares while the event loop waits.
const LONG = 1 << 16
const scratch = new Uint8Array(4 * CHUNK)

interface Operation {
  kind: 'matches' | 'shape' | 'parts'
}
type Reply = boolean | number[] | number[][]
type Dialect = 'shell' | 'python'

// The code points as little-endian u32 units. A `transient` result may be the
// shared scratch, good until the next transient call: for a caller that hands
// it to Wasm before it awaits.
function encoded(text: string, transient = false): Uint8Array {
  const bytes = transient && text.length <= CHUNK ? scratch : new Uint8Array(4 * text.length)
  const view = new DataView(bytes.buffer)
  let size = 0
  for (let at = 0; at < text.length; size += 4) {
    const unit = text.codePointAt(at) ?? 0
    view.setUint32(size, unit, true)
    at += unit > 0xffff ? 2 : 1
  }
  return bytes.subarray(0, size)
}

// The text encoded a piece of about CHUNK characters at a time, never splitting
// a surrogate pair, for a caller that yields between pieces.
function* pieces(text: string): Generator<Uint8Array> {
  for (let at = 0; at < text.length;) {
    let end = Math.min(at + CHUNK, text.length)
    if ((text.codePointAt(end - 1) ?? 0) > 0xffff) end += 1
    yield encoded(text.slice(at, end))
    at = end
  }
}

function config(
  pattern: string,
  extglob: boolean,
  period: boolean,
  dialect: Dialect,
  nocase = false,
): Readonly<Record<string, util.JSONType>> {
  return {
    pattern: Array.from(pattern, (ch) => ch.codePointAt(0) ?? 0),
    extglob,
    period,
    dialect,
    nocase,
    operation: { kind: 'matches' },
  }
}

function reply(stream: OpenStream): Reply {
  let out = decoder.decode(stream.finish())
  while (stream.busy()) out += decoder.decode(stream.drain())
  return JSON.parse(out) as Reply
}

function text(result: readonly number[]): string {
  return result.map((unit) => String.fromCodePoint(unit)).join('')
}

/** One compiled pattern over character values, including lone surrogates. */
export class Glob {
  private readonly stream: OpenStream
  private subject: string | undefined
  private readonly budget: YieldBudget

  constructor(
    pattern: string,
    extglob = false,
    period = false,
    dialect: Dialect = 'shell',
    signal?: AbortSignal,
    nocase = false,
  ) {
    this.budget = new YieldBudget(signal)
    this.stream = openStreamSync('glob', config(pattern, extglob, period, dialect, nocase))
    finalizer.register(this, this.stream, this)
  }

  close(): void {
    finalizer.unregister(this)
    this.stream.close()
    this.subject = undefined
  }

  private prepare(name: string, operation: Operation): boolean {
    const reuse = this.subject === name
    this.stream.begin({ ...operation, reuse_subject: reuse })
    this.subject = name
    return reuse
  }

  private run(name: string, operation: Operation): Reply {
    if (!this.prepare(name, operation)) this.stream.feed(encoded(name, true))
    return reply(this.stream)
  }

  private async runAsync(name: string, operation: Operation): Promise<Reply> {
    const budget = this.budget
    if (!this.prepare(name, operation)) {
      for (const part of pieces(name)) {
        const pending = budget.run()
        if (pending !== undefined) await pending
        this.stream.feed(part)
      }
    }
    let out = decoder.decode(this.stream.finish())
    while (this.stream.busy()) {
      const pending = budget.run()
      if (pending !== undefined) await pending
      out += decoder.decode(this.stream.drain())
    }
    return JSON.parse(out) as Reply
  }

  async matchesAsync(name: string): Promise<boolean> {
    return z.boolean().parse(await this.runAsync(name, { kind: 'matches' }))
  }

  shape(): string {
    return text(units.parse(this.run('', { kind: 'shape' })))
  }

  parts(): string[] {
    return z
      .array(units)
      .parse(this.run('', { kind: 'parts' }))
      .map(text)
  }
}

/**
 * One compiled pattern asked whether whole names match, one Wasm call per name,
 * or none where the grammar reads the pattern as plain text and the name is
 * compared with it here. Mirrors Python's GlobMatcher.
 */
export class GlobMatcher {
  private readonly stream: MovableStream
  private readonly literal: string | null
  private readonly long: (signal?: AbortSignal) => Glob

  constructor(
    pattern: string,
    extglob = false,
    period = false,
    dialect: Dialect = 'shell',
    nocase = false,
  ) {
    this.long = (signal) => new Glob(pattern, extglob, period, dialect, signal, nocase)
    this.stream = new MovableStream('glob', config(pattern, extglob, period, dialect, nocase))
    const stream = this.stream.live
    stream.begin({ kind: 'literal' })
    const literal = units.nullable().parse(reply(stream))
    this.literal = literal === null ? null : text(literal)
  }

  matches(name: string): boolean {
    if (this.literal !== null) return name === this.literal
    return this.stream.live.test(encoded(name, true))
  }

  /** `matches`, yielding while a long name is compared. */
  async matchesAsync(name: string, signal?: AbortSignal): Promise<boolean> {
    if (this.literal !== null || name.length <= LONG) return this.matches(name)
    // A stream of its own: a line aborted midway leaves it part read.
    const glob = this.long(signal)
    try {
      return await glob.matchesAsync(name)
    } finally {
      glob.close()
    }
  }
}

/**
 * Several patterns asked, one Wasm call per name, whether any matches the name
 * whole or the part after any slash in it. Mirrors Python's AnyTailMatcher.
 */
export class AnyTailMatcher {
  private readonly stream: MovableStream

  constructor(patterns: readonly string[]) {
    this.stream = new MovableStream('glob_tails', {
      patterns: patterns.map((pattern) => Array.from(pattern, (ch) => ch.codePointAt(0) ?? 0)),
    })
  }

  matches(name: string): boolean {
    return this.stream.live.test(encoded(name, true))
  }
}

const tailMatchers = new WeakMap<readonly string[], AnyTailMatcher>()

/**
 * A compiled AnyTailMatcher, shared by every caller holding the same list.
 * Mirrors Python's any_tail_matcher.
 */
export function anyTailMatcher(patterns: readonly string[]): AnyTailMatcher {
  let matcher = tailMatchers.get(patterns)
  if (matcher === undefined) {
    matcher = new AnyTailMatcher(patterns)
    tailMatchers.set(patterns, matcher)
  }
  return matcher
}

const matchers = new Map<string, (GlobMatcher | undefined)[]>()

/**
 * A compiled GlobMatcher, shared by every caller asking the same; the pattern
 * compiled first leaves first. A hit is one lookup, since a filter asks once
 * per name. Mirrors Python's glob_matcher.
 */
export function globMatcher(
  pattern: string,
  extglob = false,
  period = false,
  dialect: Dialect = 'shell',
  nocase = false,
): GlobMatcher {
  let kinds = matchers.get(pattern)
  if (kinds === undefined) {
    const oldest = matchers.keys().next().value
    if (matchers.size >= CACHE_SIZE && oldest !== undefined) matchers.delete(oldest)
    kinds = []
    matchers.set(pattern, kinds)
  }
  const kind =
    (nocase ? 8 : 0) + (dialect === 'python' ? 4 : 0) + (extglob ? 2 : 0) + (period ? 1 : 0)
  return (kinds[kind] ??= new GlobMatcher(pattern, extglob, period, dialect, nocase))
}

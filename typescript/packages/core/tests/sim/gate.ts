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

import { createHash } from 'node:crypto'
import { PathSpec } from '../../src/types.ts'
import type { BaseVFS } from '../../src/vfs/base.ts'
import { declaredCalls, methodName } from '../../src/vfs/call.ts'

const MAX_DELAY_MS = 10_000

/** The store's requests that carry no `@vfsCall` mark. */
const UNMARKED = ['exists', 'readMany', 'batchRead', 'batchWrite', 'capacity']

/** What product code compares from outside the store, so it stays the store's own. */
const COMPARED: ReadonlySet<string | symbol> = new Set(['constructor', 'loadState'])

type Method = (...args: unknown[]) => unknown

function isStream(value: unknown): value is AsyncIterable<unknown> {
  return value !== null && typeof value === 'object' && Symbol.asyncIterator in value
}

/** One request the store answered, in virtual milliseconds since the run began. */
export interface Answer {
  op: string
  path: string
  asked: number
  answered: number
}

/**
 * A draw in [0, 1) that depends only on the seed and the key, so a request
 * added elsewhere moves no other draw. Mirrors Python's `uniform` in rand.py.
 */
function uniform(seed: number, ...key: (string | number)[]): number {
  const digest = createHash('sha256').update(JSON.stringify([seed, ...key]))
  return digest.digest().readUInt32BE() / 2 ** 32
}

/**
 * How long a request waits, from 1 ms up, with every order of magnitude as
 * likely as the next: one answer then often outlasts all the others together,
 * which delays of one size almost never let happen.
 */
function delayMs(seed: number, op: string, path: string, nth: number): number {
  return Math.round(MAX_DELAY_MS ** uniform(seed, op, path, nth))
}

function firstPath(args: unknown[]): string {
  const first: unknown = args.flat(3)[0]
  return first instanceof PathSpec ? first.virtual : ''
}

/** Where requests leave the program for a store: each answers after a delay the seed draws. */
export class Gate {
  readonly answers: Answer[] = []
  /** Requests still in flight at the end of a shell line, over the lines so far. */
  readonly leftByLines: string[] = []
  private readonly pending = new Set<{ op: string; path: string }>()
  private readonly timesAsked = new Map<string, number>()

  constructor(private readonly seed: number) {}

  /** The requests not answered yet, as `op path`, in the order they were asked. */
  inFlight(): string[] {
    return [...this.pending].map(({ op, path }) => `${op} ${path}`)
  }

  /**
   * `store` with its requests delayed. Each method runs on the store itself,
   * which compares its own methods to tell what it supports, so a call the
   * store makes to itself is not delayed.
   */
  around<V extends BaseVFS>(store: V): V {
    const marked = declaredCalls(store.constructor as typeof BaseVFS).keys()
    const requests = new Set<string | symbol>([...[...marked].map(methodName), ...UNMARKED])
    const wrappers = new Map<string | symbol, Method>()
    return new Proxy(store, {
      get: (target, name) => {
        const value: unknown = Reflect.get(target, name, target)
        if (typeof value !== 'function' || COMPARED.has(name)) return value
        const known = wrappers.get(name)
        if (known !== undefined) return known
        const own: Method = (value as Method).bind(target)
        const wrapper: Method = requests.has(name)
          ? (...args) => this.call(String(name), firstPath(args), () => own(...args))
          : own
        wrappers.set(name, wrapper)
        return wrapper
      },
    })
  }

  /** Notes what a shell line left in flight, which a later line gives time to end unseen. */
  lineReturned(): void {
    this.leftByLines.push(...this.inFlight())
  }

  private async call(op: string, path: string, act: () => unknown): Promise<unknown> {
    const answer = await this.request(op, path, act)
    return isStream(answer) ? this.pulls(`${op} pull`, path, answer) : answer
  }

  /**
   * `stream` with each pull a request of its own, since that is when a store
   * does the work. Closing it and all else it offers go straight to the store.
   */
  private pulls<S extends object>(op: string, path: string, stream: S): S {
    return new Proxy(stream, {
      get: (target, name) => {
        const value: unknown = Reflect.get(target, name, target)
        if (typeof value !== 'function' || COMPARED.has(name)) return value
        const own = (value as Method).bind(target)
        if (name === 'next')
          return (...args: unknown[]) => this.request(op, path, () => own(...args))
        if (name === Symbol.asyncIterator) return () => this.pulls(op, path, own() as object)
        return own
      },
    })
  }

  private async request<T>(op: string, path: string, act: () => T): Promise<Awaited<T>> {
    const nth = this.timesAsked.get(`${op} ${path}`) ?? 0
    this.timesAsked.set(`${op} ${path}`, nth + 1)
    const delay = delayMs(this.seed, op, path, nth)
    const asked = performance.now()
    const request = { op, path }
    this.pending.add(request)
    await new Promise((resolve) => setTimeout(resolve, delay))
    try {
      return await act()
    } finally {
      this.pending.delete(request)
      this.answers.push({ op, path, asked, answered: performance.now() })
    }
  }
}

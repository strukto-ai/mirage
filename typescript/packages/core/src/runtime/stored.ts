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

import type { JsonValue } from '../types.ts'

const ENC = new TextEncoder()

/**
 * What one session's programs keep for a later program, as Codex's code mode
 * keeps them: `store(key, value)` puts a copy of a JSON value under a string
 * key and `load(key)` gives a copy back. The keys and values together hold at
 * most `room` bytes of JSON, the workspace's `max_env`, each written as
 * `JSON.stringify` writes it; null for no cap. Mirrors Python's
 * `StoredValues`.
 */
export class StoredValues {
  private readonly values = new Map<string, string>()
  private held = 0

  constructor(
    private readonly room: number | null = null,
    private readonly backing?: {
      entries(): Iterable<[string, string]>
      write(key: string, json: string): void
    },
  ) {}

  private loaded = false

  private hydrate(): void {
    if (this.loaded || !this.backing) return
    for (const [key, json] of this.backing.entries()) {
      this.values.set(key, json)
      this.held += entryBytes(key, json)
    }
    this.loaded = true
  }

  /**
   * Keep a copy of `value` under `key`. Throws a TypeError for a key that is
   * not a string or a value JSON cannot carry, and a RangeError when the
   * values would pass their room.
   */
  store(key: unknown, value: unknown): void {
    if (typeof key !== 'string') throw new TypeError('store key must be a string')
    let text: string | undefined
    try {
      text = JSON.stringify(value)
    } catch {
      text = undefined
    }
    if (text === undefined || !sameJson(value)) {
      throw new TypeError(
        `Unable to store ${JSON.stringify(key)}. Only plain serializable objects can be stored.`,
      )
    }
    this.hydrate()
    const held = this.held - this.bytes(key) + entryBytes(key, text)
    if (this.room !== null && held > this.room) {
      throw new RangeError(`store: the stored values would pass ${String(this.room)} bytes`)
    }
    this.backing?.write(key, text)
    this.values.set(key, text)
    this.held = held
  }

  /** A copy of what is stored under `key`; null when nothing is. Throws for a key that is not a string. */
  load(key: unknown): JsonValue {
    if (typeof key !== 'string') throw new TypeError('load key must be a string')
    this.hydrate()
    const text = this.values.get(key)
    return text === undefined ? null : (JSON.parse(text) as JsonValue)
  }

  /** Whether a value is stored under `key`. */
  has(key: string): boolean {
    this.hydrate()
    return this.values.has(key)
  }

  private bytes(key: string): number {
    const text = this.values.get(key)
    return text === undefined ? 0 : entryBytes(key, text)
  }
}

/** What one entry holds: its key's JSON and its value's, a lone surrogate escaped in either. */
function entryBytes(key: string, text: string): number {
  return ENC.encode(JSON.stringify(key)).length + ENC.encode(text).length
}

// Whether JSON carries the value as it is: no NaN or infinity, which
// JSON.stringify writes as null, and no undefined.
function sameJson(value: unknown): boolean {
  if (typeof value === 'number') return Number.isFinite(value)
  if (value === undefined || typeof value === 'function' || typeof value === 'symbol') return false
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      if (!Object.hasOwn(value, i) || !sameJson(value[i])) return false
    }
    return true
  }
  if (value !== null && typeof value === 'object') {
    return Object.values(value as Record<string, unknown>).every(
      (one) => one === undefined || sameJson(one),
    )
  }
  return true
}

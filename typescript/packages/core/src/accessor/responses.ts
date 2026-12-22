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

import { LISTING_TRUST_WINDOW } from '../cache/index/constants.ts'
import { soleCommandStarted } from '../cache/index/scope.ts'
import { liveCallers, type ListingRead } from '../context/session_context.ts'
import { type PathSpec, ReadPolicy, type ReadSpec } from '../types.ts'

/**
 * Answers a client keeps of its own service, under its mount's read policy.
 *
 * A store's search results and a database's names never pass the
 * dispatcher's cache stage, so the stage can neither bound nor drop them.
 * They are kept here instead, where the mount reaches them: `govern` keeps an
 * answer no longer than the mount's read policy lets it serve one unchecked,
 * which is not at all under `fresh` (an answer carries no token to check) and
 * within the bound under `bounded`; and the mount clears them with its own
 * caches after a write that went past the dispatcher (`Accessor.forget`).
 * Mirrors Python's `ResponseCache`.
 */
export class ResponseCache<K, V> {
  protected readonly answers = new Map<K, { expires: number | null; value: V }>()
  protected generation = 0

  /**
   * @param ttl seconds an answer is kept, before any mount governs it; null
   *   keeps it until cleared, 0 keeps nothing.
   */
  constructor(protected ttl: number | null = null) {}

  /**
   * Keep answers no longer than a mount's read policy allows. A client
   * governed by several mounts (other workspaces, CLI installs) keeps the
   * strictest.
   */
  govern(read: ReadSpec): void {
    const bound = read.policy === ReadPolicy.FRESH ? 0 : read.ttl
    if (this.ttl === null || bound < this.ttl) {
      this.ttl = bound
      // Kept under the looser bound, an answer would outlive this one.
      this.clear()
    }
  }

  /**
   * The kept answer for `key`, else `fetch`'s, kept. An answer is kept for
   * the bound from when it arrives, as the file cache keeps a read from when
   * it lands, so a fetch slower than the bound is not expired as it arrives.
   */
  async get(key: K, fetch: () => Promise<V>): Promise<V> {
    if (this.ttl !== null && this.ttl <= 0) return fetch()
    const kept = this.kept(key)
    if (kept !== undefined) return kept.value
    const generation = this.generation
    const value = await fetch()
    // A clear while the service answered may be for the very write this
    // answer predates, so it is handed back but not kept.
    if (generation === this.generation) this.keep(key, value)
    return value
  }

  protected kept(key: K): { value: V } | undefined {
    const kept = this.answers.get(key)
    if (kept !== undefined && (kept.expires === null || Date.now() < kept.expires)) return kept
    return undefined
  }

  protected keep(key: K, value: V): void {
    this.answers.set(key, {
      expires: this.ttl === null ? null : Date.now() + this.ttl * 1000,
      value,
    })
  }

  /** Drop every kept answer, and any answer still on its way. */
  clear(): void {
    this.generation += 1
    this.answers.clear()
  }
}

const MAX_FILES = 64
const MAX_BYTES = 64 * 1024

/** Small files already rendered to size a listing, for one command. Register
 * with the accessor to honor fresh mounts and cache invalidation. */
export class ListingBodies extends ResponseCache<string, Uint8Array> {
  private started: number | null = null
  private size = 0

  constructor() {
    super(LISTING_TRUST_WINDOW)
  }

  override clear(): void {
    super.clear()
    this.size = 0
  }

  /** Capture the generation before fetching a listing. */
  collector(): (key: string, body: Uint8Array) => void {
    const started = soleCommandStarted()
    if (started === null || this.ttl === 0) return () => undefined
    if (this.started !== started) {
      this.clear()
      this.started = started
    }
    const generation = this.generation
    return (key, body) => {
      if (generation !== this.generation) return
      this.size -= this.answers.get(key)?.value.byteLength ?? 0
      this.answers.delete(key)
      if (this.answers.size < MAX_FILES && this.size + body.byteLength <= MAX_BYTES) {
        this.keep(key, new Uint8Array(body))
        this.size += body.byteLength
      }
    }
  }

  /** Check membership without attributing bytes to a read. */
  has(key: string): boolean {
    const started = soleCommandStarted()
    return started !== null && this.started === started && this.kept(key) !== undefined
  }

  /** Attribute the hit to its file on hosts where unrelated callers can
   * overlap. A direct read of this path or two possible owners require a live fetch. */
  find(key: string, path?: PathSpec): Uint8Array | undefined {
    const started = soleCommandStarted()
    if (started === null || this.started !== started) return undefined
    const kept = this.kept(key)
    if (kept === undefined) return undefined
    let owner: ListingRead | null = null
    let tracked = false
    for (const { listingRead } of liveCallers()) {
      if (listingRead === null) continue
      if (listingRead.direct) {
        if (
          path === undefined ||
          listingRead.path === undefined ||
          listingRead.path === path.virtual
        ) {
          return undefined
        }
        continue
      }
      tracked = true
      if (path !== undefined && listingRead.path !== path.virtual) continue
      if (owner !== null && owner !== listingRead) return undefined
      owner = listingRead
    }
    if (tracked && owner === null) return undefined
    if (owner !== null) owner.reused = true
    return kept.value.slice()
  }
}

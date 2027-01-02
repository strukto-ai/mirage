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

import { createAsyncContext } from '../stdlib/contextvars.ts'
import { MemoryExhausted } from './errors.ts'
import { ITEM_BYTES, KEY_BYTES, LIST_BYTES, MAX_BODY_BYTES, OBJECT_BYTES } from './constants.ts'

/** A spool's bytes past its memory limit, in scratch storage. */
export interface SpoolStore {
  write(offset: number, data: Uint8Array): Promise<void>
  read(offset: number, size: number): Promise<Uint8Array>
  close(): Promise<void>
  body?(kind: 'fetch' | 'sdk'): Promise<Uint8Array | Blob | AsyncIterable<Uint8Array>>
}

export type SpoolFactory = () => Promise<SpoolStore>

/**
 * A workspace's `max_memory` and the bytes its stores hold.
 *
 * What the workspace stores is counted exactly, by the stores themselves,
 * and `held` sums it when asked, so nothing is charged or released here and
 * the count cannot drift. An object a command builds while it runs must fit
 * in what is left (`room`). Mirrors Python's `MemoryBudget`.
 */
export class MemoryBudget {
  /**
   * This workspace's own scratch storage, for a host that can't share one
   * between workspaces. On Cloudflare many Durable Objects run in one isolate,
   * and each can use only its own storage.
   */
  scratch: SpoolFactory | null = null

  constructor(
    readonly limit: number,
    readonly held: () => number,
  ) {}

  /** The bytes left under the limit, never below 0. */
  room(): number {
    return Math.max(this.limit - this.held(), 0)
  }
}

// The budget of the workspace a line or an op runs in, null for no cap.
const budget = createAsyncContext<{ memory: MemoryBudget | null; body: number }>()

/**
 * `fn` run under a workspace's memory budget, which what it stores and every
 * object it builds are checked against. Mirrors Python's `run_with_memory`.
 */
export function runWithMemory<T>(
  memory: MemoryBudget | null,
  fn: () => Promise<T>,
  body: number = MAX_BODY_BYTES,
): Promise<T> {
  return Promise.resolve(budget.run({ memory, body }, fn))
}

/** The running workspace's per-reply ceiling, or 64 MiB outside a workspace. */
export function bodyLimit(): number {
  const live = budget.liveStores()
  return live.length === 0 ? MAX_BODY_BYTES : Math.min(...live.map((store) => store.body))
}

/**
 * The running workspace's budget, null for no cap. A browser cannot tell one
 * task's binding from another's, so there it is the live budget with the least
 * left. Mirrors Python's `memory_budget`.
 */
export function memoryBudget(): MemoryBudget | null {
  let least: MemoryBudget | null = null
  for (const live of budget.liveStores()) {
    if (live.memory !== null && (least === null || live.memory.room() < least.room()))
      least = live.memory
  }
  return least
}

/** The bytes left in the running workspace's budget, null for no cap. Mirrors Python's `memory_room`. */
export function memoryRoom(): number | null {
  return memoryBudget()?.room() ?? null
}

/**
 * Refuse an object that grew to `size` bytes past what the running
 * workspace's budget has left. Mirrors Python's `check_memory`.
 */
export function checkMemory(size: number): void {
  const room = memoryRoom()
  if (room !== null && size > room) throw new MemoryExhausted()
}

/** JSON values made one after another, counted against the running workspace's budget. Mirrors Python's `JsonMemory`. */
export class JsonMemory {
  private size = 0

  /** Whether the next of them fit beside those before. */
  fits(...values: readonly unknown[]): boolean {
    const room = memoryRoom()
    if (room === null) return true
    const rest = [...values]
    while (rest.length > 0) {
      const value = rest.pop()
      if (typeof value === 'string') this.size += value.length
      if (typeof value !== 'object' || value === null) continue
      const items: unknown[] = Object.values(value)
      this.size += Array.isArray(value)
        ? LIST_BYTES + ITEM_BYTES * items.length
        : OBJECT_BYTES + KEY_BYTES * items.length
      for (const item of items) rest.push(item)
    }
    return this.size <= room
  }
}

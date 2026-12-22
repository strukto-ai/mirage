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

import type { MintSharing } from './types.ts'

// The 20 bytes an id is drawn from: the kind and the count rather than chance,
// so a run mints the same ids every time and a golden can hold them, while the
// ids show no count of their own and read like the service's.
export function idBytes(kind: string, n: number): Buffer {
  return createHash('sha1')
    .update(`${kind}:${String(n)}`)
    .digest()
}

// A version 4 UUID's shape, for a service whose ids are UUIDs (Linear).
function uuidOf(kind: string, n: number): string {
  const hex = idBytes(kind, n).toString('hex')
  const variant = ((parseInt(hex.charAt(16), 16) & 0x3) | 0x8).toString(16)
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `4${hex.slice(13, 16)}`,
    `${variant}${hex.slice(17, 20)}`,
    hex.slice(20, 32),
  ].join('-')
}

// Every sim reinvented this: 22 nextId(, 22 _seq, 5 postSeq, 4 _counter.
// Sharing decides whether one counter serves all kinds (linear's single
// _counter, where a create of one kind still advances the next) or each kind
// counts alone (gws's per-kind counters). A format spells {kind} and {n}, or
// is {uuid} for an id shaped as a UUID.
export class Minter {
  private counters = new Map<string, number>()
  private readonly sharing: MintSharing
  private readonly format: string

  constructor(sharing: MintSharing = 'global', format = '{kind}_new_{n}') {
    this.sharing = sharing
    this.format = format
  }

  next(kind: string, after = 0): number {
    const key = this.sharing === 'global' ? '' : kind
    const n = Math.max(this.counters.get(key) ?? 0, after) + 1
    this.counters.set(key, n)
    return n
  }

  mint(kind: string): string {
    const n = this.next(kind)
    if (this.format === '{uuid}') return uuidOf(kind, n)
    return this.format.replace('{kind}', kind).replace('{n}', String(n))
  }

  reset(): void {
    this.counters.clear()
  }

  // Each counter by its key ('' for a global one), as a run's snapshot keeps
  // them, so a loaded run mints the id the snapshotted one would have next.
  snapshot(): Record<string, number> {
    return Object.fromEntries(this.counters)
  }

  load(counters: Record<string, number>): void {
    this.counters = new Map(Object.entries(counters))
  }
}

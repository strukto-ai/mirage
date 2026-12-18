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

export const TICK_MS = 1000
export const CLOCK_PATH = '/_world/clock'

// The instants RFC 3339's four-digit years spell, which a running clock may
// start from: running on from the last of them for longer than any run lasts
// still reads inside the range a Date renders (to the year 275760), where a
// start near that edge would make every reading after it throw.
const EARLIEST_START_MS = Date.parse('0000-01-01T00:00:00.000Z')
const LATEST_START_MS = Date.parse('9999-12-31T23:59:59.999Z')

export function startable(ms: number): boolean {
  return ms >= EARLIEST_START_MS && ms <= LATEST_START_MS
}

// The farthest a Date reaches either side of the epoch.
export const DATE_MS = 8.64e15
// How far a running clock must still be able to run before it leaves that
// range: a century, which every clock started in the four-digit years keeps
// for some 260,000 years of running.
const RUN_ROOM_MS = 100 * 366 * 86_400_000

// Whether a running clock reading `ms` (one a snapshot saved, which has run on
// past its start) may run on from there.
export function runnable(ms: number): boolean {
  return Math.abs(ms) <= DATE_MS - RUN_ROOM_MS
}

export interface ClockState {
  baseMs: number
  ticks: number
  // Whether it runs on at real speed from `baseMs`, rather than ticking.
  running?: boolean
  // Whether /reset pinned `baseMs` to an explicit epoch.
  pinned?: boolean
}

// Frozen at construction (i.e. per /reset) so `find -mtime` windows relative to
// "now" behave like a live backend, while the +1s tick per touch keeps ordering
// deterministic. /reset may pin an explicit epoch instead: mounts that render
// timestamps into filenames need fully baked-in listings.
export class Clock {
  private baseMs: number
  private ticks = 0
  private startedMs: number | null = null
  private pinnedEpoch: boolean

  constructor(epoch?: string) {
    this.baseMs = epoch === undefined ? Date.now() : Date.parse(epoch)
    this.pinnedEpoch = epoch !== undefined
  }

  setEpoch(epoch?: string): void {
    this.baseMs = epoch === undefined ? Date.now() : Date.parse(epoch)
    this.ticks = 0
    this.startedMs = null
    this.pinnedEpoch = epoch !== undefined
  }

  // Runs on from `nowMs` at real speed, as a simulated world's own clock does,
  // rather than a second a touch. A reset stops it.
  run(nowMs: number): void {
    this.baseMs = nowMs
    this.ticks = 0
    this.startedMs = Date.now()
    this.pinnedEpoch = false
  }

  get running(): boolean {
    return this.startedMs !== null
  }

  // Whether the world chose this clock's start, by /reset's epoch, rather than
  // taking the time the reset ran at.
  get pinned(): boolean {
    return this.pinnedEpoch
  }

  private readMs(): number {
    if (this.startedMs !== null) return this.baseMs + Date.now() - this.startedMs
    return this.baseMs + this.ticks * TICK_MS
  }

  // What a run's snapshot keeps of the clock, and what loading it puts back:
  // the next tick after a load is the one the snapshot would have handed out,
  // and a running clock runs on from the time it was saved at.
  snapshot(): ClockState {
    if (this.running) return { baseMs: this.readMs(), ticks: 0, running: true }
    return { baseMs: this.baseMs, ticks: this.ticks, ...(this.pinned ? { pinned: true } : {}) }
  }

  load(state: ClockState): void {
    this.baseMs = state.baseMs
    this.ticks = state.ticks
    this.startedMs = state.running === true ? Date.now() : null
    this.pinnedEpoch = state.pinned === true
  }

  nowMs(): number {
    this.ticks += 1
    return this.readMs()
  }

  nowIso(millis = true): string {
    return iso(this.nowMs(), millis)
  }

  // The stamp the latest tick handed out, without ticking: for a record that
  // has to sort after the writes before it, where another tick would move
  // every later timestamp a fixture or golden already pins.
  lastIso(millis = true): string {
    return iso(this.readMs(), millis)
  }
}

function iso(ms: number, millis: boolean): string {
  const d = new Date(ms)
  return millis ? d.toISOString() : d.toISOString().replace(/\.\d{3}Z$/, 'Z')
}

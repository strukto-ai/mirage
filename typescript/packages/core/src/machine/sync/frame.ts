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

import type { OutputFn } from '../../runtime/types.ts'
import { concat, findBytes, startsWith } from '../../stdlib/bytes.ts'
import { CONTROL_VERSION, FRAME_DIGITS, RUN_SYNC_MARK, SYNC_FRAME_LIMIT } from './constants.ts'
import { GuestProtocolError } from './errors.ts'
import { failureOf, nullableCountOf, objectOf, sealedOf } from './guest_helper.ts'
import type { SyncFrame } from './types.ts'

/**
 * What one run's sync frame starts with: `RUN_SYNC_MARK` and the run's own
 * word, so no program's output can forge it. Mirrors Python's
 * `run_sync_mark`.
 *
 * @param nonce the run's own word.
 */
export function runSyncMark(nonce: string): Uint8Array {
  return new Uint8Array([...RUN_SYNC_MARK, ...new TextEncoder().encode(`${nonce} `)])
}

/** Whether `digits`, the rest of a mark's line so far, may still be a frame's length. */
function mayBeFrameLength(digits: Uint8Array): boolean {
  return digits.byteLength <= FRAME_DIGITS && digits.every((byte) => byte >= 0x30 && byte <= 0x39)
}

/** The payload length a mark's whole line names; null when it names none this run's supervisor writes. */
function frameLength(digits: Uint8Array): number | null {
  if (digits.byteLength === 0 || !mayBeFrameLength(digits)) return null
  const length = Number(new TextDecoder().decode(digits))
  return length <= SYNC_FRAME_LIMIT ? length : null
}

/**
 * One run's stderr with its sync frame taken out: the mark, the payload's
 * length on the rest of that line, then that many bytes. The payload is
 * kept in `payload` and never passed on, so the frame never reaches the
 * program's stderr. Only an ending that may still become the mark, or a
 * frame not yet whole, is held; everything else passes as it arrives, and
 * all of it once the frame is out. A frame cut short is dropped. Mirrors
 * Python's `SyncFrameFilter`.
 */
export class SyncFrameFilter {
  /** The frame's payload once all of it arrived; null until then. */
  payload: Uint8Array | null = null
  private held = new Uint8Array()
  private body: Uint8Array[] | null = null
  private need = 0
  private passing = false

  /**
   * @param sink receives the stream without the frame.
   * @param mark what the run's frame starts with (`runSyncMark`).
   */
  constructor(
    private readonly sink: OutputFn,
    private readonly mark: Uint8Array,
  ) {}

  /** Pass on what can no longer be, or hold, the frame. */
  readonly write = async (data: Uint8Array): Promise<void> => {
    let out = data
    if (!this.passing) {
      const held = concat([this.held, data])
      this.held = new Uint8Array()
      out = this.body === null ? this.take(held) : this.read(held)
    }
    if (out.byteLength > 0) await this.sink(out)
  }

  /** Pass on what is still held once the stream has ended; drop a frame cut short. */
  async finish(): Promise<void> {
    const held = this.held
    this.held = new Uint8Array()
    this.body = null
    this.passing = true
    if (held.byteLength > 0) await this.sink(held)
  }

  /** What `bytes` passes on while no frame has started. */
  private take(bytes: Uint8Array): Uint8Array {
    const at = findBytes(bytes, this.mark)
    if (at < 0) return this.holdMarkStart(bytes)
    const tail = bytes.subarray(at + this.mark.byteLength)
    const end = tail.indexOf(0x0a)
    if (end < 0 && mayBeFrameLength(tail)) {
      this.held = bytes.slice(at)
      return bytes.subarray(0, at)
    }
    const length = frameLength(end < 0 ? tail : tail.subarray(0, end))
    if (length === null) {
      // Not a frame this run's supervisor wrote: let it all through.
      this.passing = true
      return bytes
    }
    this.body = []
    this.need = length
    return concat([bytes.subarray(0, at), this.read(tail.subarray(end + 1))])
  }

  /** Hold the end of `bytes` that may still become the mark, and pass on the rest. */
  private holdMarkStart(bytes: Uint8Array): Uint8Array {
    let keep = Math.min(bytes.byteLength, this.mark.byteLength - 1)
    while (keep > 0 && !startsWith(this.mark, bytes.subarray(bytes.byteLength - keep))) keep -= 1
    this.held = bytes.slice(bytes.byteLength - keep)
    return bytes.subarray(0, bytes.byteLength - keep)
  }

  /** What `bytes` passes on while the frame's payload is still arriving. */
  private read(bytes: Uint8Array): Uint8Array {
    const taken = bytes.subarray(0, this.need)
    this.body?.push(taken.slice())
    this.need -= taken.byteLength
    if (this.need > 0) return new Uint8Array()
    this.payload = concat(this.body ?? [])
    this.body = null
    this.passing = true
    return bytes.subarray(taken.byteLength)
  }
}

/**
 * The run's report in a sync frame's payload: one JSON line, then the
 * archive and carry-back bytes it counts as inline, in that order.
 * Throws `GuestProtocolError` for a payload the guest could not have
 * written. Mirrors Python's `parse_sync_frame`.
 *
 * @param payload the frame's payload (`SyncFrameFilter.payload`).
 */
export function parseSyncFrame(payload: Uint8Array): SyncFrame {
  const end = payload.indexOf(0x0a)
  if (end < 0) throw new GuestProtocolError('sync frame has no report line')
  let parsed: unknown
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(payload.subarray(0, end)))
  } catch (cause) {
    throw new GuestProtocolError('sync frame report is not JSON', { cause })
  }
  const line = objectOf(parsed, 'sync frame report')
  if (line.v !== CONTROL_VERSION) throw new GuestProtocolError('sync frame has the wrong version')
  if (typeof line.run !== 'string' || typeof line.started !== 'boolean') {
    throw new GuestProtocolError('sync frame names no run')
  }
  const inline = objectOf(line.inline ?? {}, "sync frame's inline counts")
  let at = end + 1
  const taken = (key: string): Uint8Array | null => {
    const count = nullableCountOf(inline, key)
    if (count === null) return null
    const bytes = payload.slice(at, at + count)
    if (bytes.byteLength !== count) throw new GuestProtocolError('sync frame is cut short')
    at += count
    return bytes
  }
  const archive = taken('archive')
  const carry = taken('carry')
  if (at !== payload.byteLength) throw new GuestProtocolError('sync frame has bytes left over')
  return {
    run: line.run,
    started: line.started,
    exit: nullableCountOf(line, 'exit'),
    sealed: line.sealed === undefined ? null : sealedOf(line.sealed),
    failed: line.failed === undefined ? null : failureOf(line.failed),
    error: line.error === undefined ? null : failureOf(line.error),
    claim: line.claim === undefined ? null : objectOf(line.claim, "sync frame's claim"),
    archive,
    carry,
  }
}

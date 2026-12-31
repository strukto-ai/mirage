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

import { describe, expect, it } from 'vitest'
import { concat } from '../../stdlib/bytes.ts'
import { SYNC_FRAME_LIMIT } from './constants.ts'
import { GuestProtocolError } from './errors.ts'
import { parseSyncFrame, runSyncMark, SyncFrameFilter } from './frame.ts'

const ENC = new TextEncoder()
const DEC = new TextDecoder()
const NONCE = 'n1'
const ARCHIVE = { id: 'x1', parts: 1, size: 3, sha256: 'a'.repeat(64) }
const SEALED = {
  archive: ARCHIVE,
  entries: 1,
  noop: false,
  image: false,
  exit: 0,
  proof: 'empty',
  blockers: [],
  carry: null,
  scratch: [],
  excluded: [],
}

function payloadOf(report: object, ...tail: Uint8Array[]): Uint8Array {
  return concat([ENC.encode(`${JSON.stringify(report)}\n`), ...tail])
}

function framed(payload: Uint8Array, nonce = NONCE): Uint8Array {
  return concat([runSyncMark(nonce), ENC.encode(`${String(payload.byteLength)}\n`), payload])
}

/** Feed `chunks` through a filter; what passed and the payload it kept. */
async function filtered(chunks: readonly Uint8Array[]): Promise<[string, Uint8Array | null]> {
  const passed: Uint8Array[] = []
  const filter = new SyncFrameFilter((data) => {
    passed.push(data)
    return Promise.resolve()
  }, runSyncMark(NONCE))
  for (const chunk of chunks) await filter.write(chunk)
  await filter.finish()
  return [DEC.decode(concat(passed)), filter.payload]
}

describe('SyncFrameFilter', () => {
  const payload = payloadOf({ v: 1, run: 'r1', started: true, exit: 0, inline: {} })
  const stream = concat([
    ENC.encode('before\n'),
    framed(payload),
    ENC.encode('\x1emirage-exit n1 0\n'),
  ])

  it('takes the frame out wherever the stream is cut', async () => {
    for (let cut = 0; cut <= stream.byteLength; cut++) {
      const [passed, kept] = await filtered([stream.subarray(0, cut), stream.subarray(cut)])
      expect(passed).toBe('before\n\x1emirage-exit n1 0\n')
      expect(kept).toEqual(payload)
    }
  })

  it('takes it out a byte at a time', async () => {
    const bytes = [...stream].map((byte) => new Uint8Array([byte]))
    expect(await filtered(bytes)).toEqual(['before\n\x1emirage-exit n1 0\n', payload])
  })

  it('keeps a payload that holds marks of its own whole', async () => {
    const inner = payloadOf(
      { v: 1, run: 'r1', started: true, inline: { archive: 17 } },
      ENC.encode('\x1emirage-exit n1 '),
    )
    const [passed, kept] = await filtered([framed(inner), ENC.encode('after')])
    expect([passed, kept]).toEqual(['after', inner])
  })

  it("passes another run's frame and a length it cannot read", async () => {
    const other = framed(payload, 'n2')
    expect(await filtered([other])).toEqual([DEC.decode(other), null])
    const unread = ENC.encode('\x1emirage-sync n1 12x\nrest')
    expect(await filtered([unread])).toEqual([DEC.decode(unread), null])
    const huge = ENC.encode(`\x1emirage-sync n1 ${String(SYNC_FRAME_LIMIT + 1)}\n`)
    expect(await filtered([huge])).toEqual([DEC.decode(huge), null])
  })

  it('drops a frame cut short and keeps none', async () => {
    const whole = framed(payload)
    expect(await filtered([whole.subarray(0, whole.byteLength - 1)])).toEqual(['', null])
  })
})

describe('parseSyncFrame', () => {
  it('reads the report and the inline bytes in order', () => {
    const frame = parseSyncFrame(
      payloadOf(
        {
          v: 1,
          run: 'r1',
          started: true,
          exit: 3,
          sealed: SEALED,
          inline: { archive: 3, carry: 2 },
        },
        ENC.encode('abc'),
        ENC.encode('de'),
      ),
    )
    expect(frame.run).toBe('r1')
    expect(frame.exit).toBe(3)
    expect(frame.sealed?.archive).toEqual(ARCHIVE)
    expect(DEC.decode(frame.archive ?? new Uint8Array())).toBe('abc')
    expect(DEC.decode(frame.carry ?? new Uint8Array())).toBe('de')
  })

  it('reads a refusal before the program and a claim', () => {
    const refused = parseSyncFrame(
      payloadOf({ v: 1, run: 'r1', started: false, error: { code: 'fence', message: 'm' } }),
    )
    expect([refused.started, refused.error?.code, refused.sealed]).toEqual([false, 'fence', null])
    const claimed = parseSyncFrame(
      payloadOf({ v: 1, run: 'r1', started: false, claim: { state: 'armed' } }),
    )
    expect(claimed.claim).toEqual({ state: 'armed' })
  })

  it('refuses a payload the guest could not have written', () => {
    const cases = [
      ENC.encode('no line'),
      payloadOf({ v: 2, run: 'r1', started: true }),
      payloadOf({ v: 1, started: true }),
      payloadOf({ v: 1, run: 'r1', started: true, inline: { archive: 4 } }, ENC.encode('abc')),
      payloadOf({ v: 1, run: 'r1', started: true }, ENC.encode('left over')),
      payloadOf({ v: 1, run: 'r1', started: true, exit: -1 }),
      payloadOf({ v: 1, run: 'r1', started: true, inline: { archive: '4' } }),
      payloadOf({ v: 1, run: 'r1', started: true, sealed: { ...SEALED, proof: 'maybe' } }),
    ]
    for (const bytes of cases) expect(() => parseSyncFrame(bytes)).toThrow(GuestProtocolError)
  })

  it('reads a null exit and a null inline count as absent', () => {
    const frame = parseSyncFrame(
      payloadOf({ v: 1, run: 'r1', started: false, exit: null, inline: { archive: null } }),
    )
    expect([frame.exit, frame.archive]).toEqual([null, null])
  })
})

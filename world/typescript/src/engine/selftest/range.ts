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

import assert from 'node:assert/strict'
import { parseRange, rangeReply } from '../range.ts'
import { media as gwsMedia } from '../../sims/gws/wire/reply.ts'

export function runRangeTests(): void {
  assert.deepEqual(parseRange('bytes=2-4', 10), { start: 2, end: 5 })
  assert.deepEqual(parseRange('bytes=4-99', 10), { start: 4, end: 10 })
  assert.deepEqual(parseRange('bytes=-3', 10), { start: 7, end: 10 })
  // RFC 9110 §14.1.1: a last-pos below the first-pos is an invalid spec, which
  // §14.2 lets a server ignore and serve whole, even when first-pos is past EOF.
  assert.equal(parseRange('bytes=5-2', 10), null)
  assert.equal(parseRange('bytes=20-2', 10), null)
  assert.equal(parseRange('bytes=10-', 10), 'unsatisfiable')
  assert.equal(parseRange('bytes=10-12', 10), 'unsatisfiable')
  assert.equal(parseRange('bytes=0-0', 0), 'unsatisfiable')
  assert.equal(parseRange('bytes=-0', 10), 'unsatisfiable')
  // RFC 7233 §2.1 / cloud storage parity: a suffix range on an empty representation
  // returns 416 (RFC 9110 §14.4 cannot represent an empty 206 byte-range).
  assert.equal(parseRange('bytes=-5', 0), 'unsatisfiable')
  const emptySuffix = rangeReply({ range: 'bytes=-5' }, new Uint8Array(0))
  assert.equal(emptySuffix.status, 416)
  assert.equal(emptySuffix.headers?.['Content-Range'], 'bytes */0')
  assert.equal((emptySuffix.body as Buffer).length, 0)

  // GWS Drive media downloads reuse rangeReply for RFC 9110 suffix/empty ranges.
  const digits = Buffer.from('0123456789')
  const gwsSuffix = gwsMedia(digits, 'bytes=-5')
  assert.equal(gwsSuffix.status, 206)
  assert.equal((gwsSuffix.body as Buffer).toString('utf8'), '56789')
  assert.equal(gwsSuffix.headers?.['Content-Range'], 'bytes 5-9/10')

  const gwsEmpty = gwsMedia(Buffer.alloc(0), 'bytes=-5')
  assert.equal(gwsEmpty.status, 416)
  assert.equal(gwsEmpty.headers?.['Content-Range'], 'bytes */0')

  const gwsReversed = gwsMedia(digits, 'bytes=5-2')
  assert.equal(gwsReversed.status, 200)
  assert.equal((gwsReversed.body as Buffer).toString('utf8'), '0123456789')
  assert.equal(gwsReversed.body, digits, 'Buffer full download avoids copying')
  assert.equal(
    (gwsSuffix.body as Buffer).buffer,
    digits.buffer,
    'Buffer range download returns zero-copy subarray',
  )
  assert.equal(
    (gwsSuffix.body as Buffer).byteOffset,
    digits.byteOffset + 5,
    'Buffer range subarray points directly into source slice rather than pool copy',
  )

  // Plain Uint8Array inputs still return an independent Buffer copy.
  const plain = new Uint8Array([1, 2, 3, 4])
  const plainFull = rangeReply({}, plain)
  const plainSlice = rangeReply({ range: 'bytes=1-2' }, plain)
  assert.notEqual((plainFull.body as Buffer).buffer, plain.buffer)
  assert.notEqual((plainSlice.body as Buffer).buffer, plain.buffer)

  process.stdout.write('range selftest: checks passed\n')
}

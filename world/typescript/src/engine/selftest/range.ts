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
import { parseRange } from '../range.ts'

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
  process.stdout.write('range selftest: checks passed\n')
}

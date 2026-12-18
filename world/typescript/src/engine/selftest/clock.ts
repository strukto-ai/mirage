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
import { CLOCK_PATH } from '../clock.ts'
import { start } from '../serve.ts'
import type { JsonValue } from '../types.ts'
import { FIXTURES, selftestSim } from './sim.ts'

export async function runClockTests(): Promise<void> {
  const started = await start(selftestSim, { fixtureRoot: FIXTURES })
  const { runtime, endpoint } = started
  const set = (body: JsonValue, method = 'POST'): Promise<Response> =>
    fetch(`${endpoint}/_run/a${CLOCK_PATH}`, {
      method,
      headers: { 'x-simworld-tenant': 's1' },
      body: JSON.stringify(body),
    })
  try {
    await runtime.reset({ run: 'a', tenants: ['s1', 's2'], epoch: '2026-01-01T00:00:00Z' })
    const clock = (tenant = 's1') => runtime.state('a').of(tenant).clock
    assert.equal(clock().nowIso(), '2026-01-01T00:00:01.000Z')
    assert.ok(clock().pinned && !clock().running, 'an explicit epoch pins the clock')
    const pinned = clock().snapshot()
    assert.equal(pinned.pinned, true)
    clock('s2').load(pinned)
    assert.ok(clock('s2').pinned, 'a pinned clock loads pinned')
    clock('s2').setEpoch()

    const now = '2026-07-05T15:00:00.000Z'
    assert.equal((await set({ now })).status, 200)
    assert.ok(clock().running && !clock('s2').running)
    assert.ok(!clock().pinned && !clock('s2').pinned, 'running or reset unpins it')
    const since = clock().nowMs() - Date.parse(now)
    assert.ok(since >= 0 && since < 60_000, `the clock runs on from the time set: ${String(since)}`)

    const saved = clock().snapshot()
    clock().load(saved)
    assert.ok(clock().running, 'a running clock loads running')
    const later = clock().nowMs() - saved.baseMs
    assert.ok(later >= 0 && later < 60_000, `it runs on from the time saved: ${String(later)}`)

    assert.equal((await set({ now: 'soon' })).status, 400)
    // A start at the edge of the Date range would make every reading a
    // moment later throw.
    const edge = await set({ now: '+275760-09-13T00:00:00.000Z' })
    assert.equal(edge.status, 400, 'a start past the four-digit years')
    assert.ok(clock().running && clock().nowMs() - Date.parse(now) < 60_000, 'the clock stays')
    assert.equal((await set({ now: '9999-12-31T23:59:59.999Z' })).status, 200)
    assert.equal((await set({ now })).status, 200)
    assert.equal((await set(null)).status, 400, 'a body that is not an object')
    assert.equal((await set({ now }, 'PUT')).status, 405)
    await runtime.reset({ run: 'a', tenants: ['s1'] })
    assert.equal(clock().running, false)
    assert.equal(clock().pinned, false)
  } finally {
    await started.close()
  }
}

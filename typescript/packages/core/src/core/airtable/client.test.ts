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
import { ManualClock } from '../../utils/clock.ts'
import { AirtableClient } from './client.ts'

describe('AirtableClient', () => {
  it('paces every base call on a bound clock', async () => {
    const client = new AirtableClient({ token: 't' })
    const clock = new ManualClock()
    client.bindClock(clock, 'ws')
    await client.limiter.acquire('appA')
    await client.limiter.acquire('appA')
    expect(clock.monotonic()).toBeCloseTo(1 / 5)
  })

  it('takes another clock once the holder lets go', () => {
    const client = new AirtableClient({ token: 't' })
    client.bindClock(new ManualClock(), 'a')
    expect(() => {
      client.bindClock(new ManualClock(), 'b')
    }).toThrow(/another clock/)
    client.releaseClock('a')
    client.bindClock(new ManualClock(), 'b')
  })
})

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

import { describe, expect, it, vi } from 'vitest'
import { runWithEgress } from '../../io/gateway.ts'
import { NetworkRule } from '../../io/network.ts'
import { Policies } from '../../policy/policies.ts'
import { S3StorageClient, type S3Connections } from './client.ts'

function connections() {
  return {
    handle: () => Promise.reject(new Error('unused')),
    destroy: vi.fn<() => void>(),
  } satisfies S3Connections
}

describe('the connections an S3 mount shares', () => {
  it('opens again after one failed open, which its waiting reads share', async () => {
    const made = connections()
    const open = vi
      .fn<() => Promise<S3Connections>>()
      .mockRejectedValueOnce(new Error('no agents'))
      .mockResolvedValue(made)
    const client = new S3StorageClient({ bucket: 'b' })
    const waiting = await Promise.allSettled([1, 2, 3].map(() => client.borrowConnections(open)))
    expect(waiting.map((w) => w.status)).toEqual(['rejected', 'rejected', 'rejected'])
    expect(open).toHaveBeenCalledTimes(1)
    const borrowed = await client.borrowConnections(open)
    expect(borrowed?.connections).toBe(made)
    borrowed?.release()
    await client.close()
    await vi.waitFor(() => {
      expect(made.destroy).toHaveBeenCalledTimes(1)
    })
  })

  it('keeps them apart for each network rule and closes them all', async () => {
    const client = new S3StorageClient({ bucket: 'b' })
    const made: ReturnType<typeof connections>[] = []
    const open = (): Promise<S3Connections> => {
      const next = connections()
      made.push(next)
      return Promise.resolve(next)
    }
    const under = (rule: NetworkRule | null): Promise<S3Connections | undefined> =>
      runWithEgress(rule, null, async () => {
        const borrowed = await client.borrowConnections(open)
        borrowed?.release()
        return borrowed?.connections
      })
    const narrow = new NetworkRule([{ allow: [] }])
    const wide = await under(null)
    expect(await under(narrow)).not.toBe(wide)
    expect(await under(null)).toBe(wide)
    expect(made).toHaveLength(2)
    await client.close()
    await vi.waitFor(() => {
      expect(made.map((each) => each.destroy.mock.calls.length)).toEqual([1, 1])
    })
  })

  it('lends none where a policy judges each connection', async () => {
    const client = new S3StorageClient({ bucket: 'b' })
    const policies = new Policies([{ preNetwork: () => null }])
    const open = vi.fn(() => Promise.resolve<S3Connections>(connections()))
    expect(await runWithEgress(null, policies, () => client.borrowConnections(open))).toBeNull()
    expect(open).not.toHaveBeenCalled()
  })

  it('lends none once closed', async () => {
    const client = new S3StorageClient({ bucket: 'b' })
    const open = vi.fn(() => Promise.resolve<S3Connections>(connections()))
    await client.close()
    expect(await client.borrowConnections(open)).toBeNull()
    expect(open).not.toHaveBeenCalled()
  })

  it('destroys connections still opening at the close once their read is done', async () => {
    const made = connections()
    let ready = (_: S3Connections): void => undefined
    const client = new S3StorageClient({ bucket: 'b' })
    const borrowing = client.borrowConnections(
      () => new Promise<S3Connections>((resolve) => (ready = resolve)),
    )
    await client.close()
    ready(made)
    const borrowed = await borrowing
    expect(made.destroy).not.toHaveBeenCalled()
    borrowed?.release()
    await vi.waitFor(() => {
      expect(made.destroy).toHaveBeenCalledTimes(1)
    })
  })
})

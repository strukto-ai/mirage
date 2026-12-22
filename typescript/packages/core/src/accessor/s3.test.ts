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
import { S3Accessor, type S3Connections } from './s3.ts'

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
    const accessor = new S3Accessor({ bucket: 'b' })
    const waiting = await Promise.allSettled([1, 2, 3].map(() => accessor.borrowConnections(open)))
    expect(waiting.map((w) => w.status)).toEqual(['rejected', 'rejected', 'rejected'])
    expect(open).toHaveBeenCalledTimes(1)
    const borrowed = await accessor.borrowConnections(open)
    expect(borrowed?.connections).toBe(made)
    borrowed?.release()
    await accessor.close()
    await vi.waitFor(() => {
      expect(made.destroy).toHaveBeenCalledTimes(1)
    })
  })

  it('destroys connections still opening at the close once their read is done', async () => {
    const made = connections()
    let ready = (_: S3Connections): void => undefined
    const accessor = new S3Accessor({ bucket: 'b' })
    const borrowing = accessor.borrowConnections(
      () => new Promise<S3Connections>((resolve) => (ready = resolve)),
    )
    await accessor.close()
    ready(made)
    const borrowed = await borrowing
    expect(made.destroy).not.toHaveBeenCalled()
    borrowed?.release()
    await vi.waitFor(() => {
      expect(made.destroy).toHaveBeenCalledTimes(1)
    })
  })
})

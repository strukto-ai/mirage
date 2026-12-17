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

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { onLog } from '@struktoai/mirage-core/test-utils'
import { DiskRecordClient } from '@struktoai/mirage-node/workspace/record/disk'
import { WorkerConnections } from './connections.ts'

describe('WorkerConnections', () => {
  let root: string
  let writer: WorkerConnections
  let reader: WorkerConnections

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'mirage-connections-'))
    writer = new WorkerConnections(join(root, 'a.sock'))
    reader = new WorkerConnections(join(root, 'b.sock'))
  })

  afterEach(async () => {
    await writer.close()
    vi.useRealTimers()
    vi.restoreAllMocks()
    await rm(root, { recursive: true, force: true })
  })

  it('fails closed on reservation but retries a committed write', async () => {
    const put = vi.spyOn(DiskRecordClient.prototype, 'put')
    put.mockRejectedValueOnce(new Error('write failed'))
    await expect(writer.publish(['work'], [], [], true)).rejects.toThrow('write failed')
    expect(await reader.peers()).toEqual([])
    await writer.publish(['work'], [], [], true)
    put.mockRejectedValueOnce(new Error('write failed'))
    await writer.publish([], [], [['work', 'clone']])
    expect(await reader.peers()).toEqual([{ binding: [], deleting: [], live: [['work', 'clone']] }])
  })

  it.each([false, true])('recovers only the latest state (superseded: %s)', async (supersede) => {
    await writer.publish(['work'], [], [], true)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const warn = vi.fn()
    const restore = onLog('mirage.server.workers.connections', 'warn', warn)
    try {
      const put = vi.spyOn(DiskRecordClient.prototype, 'put')
      put
        .mockRejectedValueOnce(new Error('disk full'))
        .mockRejectedValueOnce(new Error('disk full'))
      await writer.publish([], [], [['work', 'clone']])
      expect((await reader.peers())[0]?.binding).toEqual(['work'])
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('connection usage is stale'))
      if (supersede) await writer.publish([], [], [])
      await vi.advanceTimersByTimeAsync(1000)
      await writer.close()
      expect(await reader.peers()).toEqual([
        { binding: [], deleting: [], live: supersede ? [] : [['work', 'clone']] },
      ])
    } finally {
      restore()
    }
  })

  it('cancels pending repairs on close', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const put = vi
      .spyOn(DiskRecordClient.prototype, 'put')
      .mockRejectedValue(new Error('disk full'))
    await writer.publish([], [], [])
    await writer.close()
    await vi.advanceTimersByTimeAsync(1000)
    expect(put).toHaveBeenCalledTimes(2)
  })
})

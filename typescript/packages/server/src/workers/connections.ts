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

import { rmSync } from 'node:fs'
import { basename, dirname } from 'node:path'
import { getLogger } from '@struktoai/mirage-core/utils/log'
import { DiskRecordClient } from '@struktoai/mirage-node/workspace/record/disk'

const logger = getLogger('mirage.server.workers.connections')

interface WorkerRecord extends Record<string, unknown> {
  binding: string[]
  deleting: string[]
  live: [string, string][]
}

/**
 * One atomic record per worker in the pool's private, temporary directory.
 * Publish before checking peers so at least one overlapping binding and
 * deletion sees the other. Replacing a binding intent with live workspace
 * IDs takes one atomic rename.
 */
export class WorkerConnections {
  private readonly name: string
  private readonly records: DiskRecordClient
  private writer = Promise.resolve()
  private pending: WorkerRecord | undefined
  private retry: ReturnType<typeof setTimeout> | undefined

  constructor(socket: string) {
    this.name = basename(socket)
    this.records = new DiskRecordClient(dirname(socket), 'connections')
  }

  /** Forget a dead worker's reservations and live clients. */
  discard(): void {
    rmSync(this.records.path(this.name), { force: true })
  }

  /** Publish only names, never credentials or workspace documents. */
  async publish(
    binding: Iterable<string>,
    deleting: Iterable<string>,
    live: Iterable<[string, string]>,
    reserving = false,
  ): Promise<void> {
    const record = { binding: [...binding], deleting: [...deleting], live: [...live] }
    const write = async () => {
      if (reserving) {
        await this.records.put(this.name, record)
        this.pending = undefined
        return
      }
      this.pending = record
      for (let attempt = 0; attempt < 2; attempt++) {
        if (await this.flush()) return
      }
      if (!this.retry) {
        logger.warn?.('worker connection usage is stale, retrying')
        this.recover(1000)
      }
    }
    this.writer = this.writer.then(write, write)
    await this.writer
  }

  /** Publish the latest committed snapshot on the serialized writer. */
  private async flush(): Promise<boolean> {
    if (!this.pending) return true
    try {
      await this.records.put(this.name, this.pending)
    } catch (error) {
      logger.debug?.('could not publish worker connection usage', error)
      return false
    }
    this.pending = undefined
    return true
  }

  /** Retry without blocking newer snapshots or replaying an older one. */
  private recover(delay: number): void {
    this.retry = setTimeout(() => {
      const retry = async () => {
        this.retry = undefined
        if (!(await this.flush())) this.recover(Math.min(delay * 2, 30000))
      }
      this.writer = this.writer.then(retry, retry)
    }, delay)
    this.retry.unref()
  }

  /** Stop retrying before the pool discards this worker's record. */
  async close(): Promise<void> {
    await this.writer.catch((error: unknown) => {
      logger.debug?.('worker connection writer failed before close', error)
    })
    clearTimeout(this.retry)
    this.retry = undefined
  }

  /** Other workers' most recently published records. */
  async peers(): Promise<WorkerRecord[]> {
    const all = await this.records.getAll()
    all.delete(this.name)
    return Array.from(all.values(), ([fields]) => fields as WorkerRecord)
  }
}

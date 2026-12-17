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
import { DiskRecordClient } from '@struktoai/mirage-node/workspace/record/disk'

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
  ): Promise<void> {
    const record = { binding: [...binding], deleting: [...deleting], live: [...live] }
    const write = () => this.records.put(this.name, record)
    this.writer = this.writer.then(write, write)
    await this.writer
  }

  /** Other workers' most recently published records. */
  async peers(): Promise<WorkerRecord[]> {
    const all = await this.records.getAll()
    all.delete(this.name)
    return Array.from(all.values(), ([fields]) => fields as WorkerRecord)
  }
}

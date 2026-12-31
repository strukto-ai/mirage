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

import type * as MongoDb from 'mongodb'
import type { Db, MongoClient } from 'mongodb'
import { BackendClient } from '@struktoai/mirage-core/core/api/base'
import { FoundPaths, type ResponseCache } from '@struktoai/mirage-core/core/api/responses'
import { loadOptionalPeer } from '@struktoai/mirage-core/utils/optional_peer'
import { DEFAULT_TIMEOUT } from '@struktoai/mirage-core/core/api/constants'
import type { GridFSConfig } from '../../vfs/gridfs/config.ts'

export class GridFSClient extends BackendClient {
  readonly config: GridFSConfig
  readonly found = new FoundPaths()
  private driverPromise: Promise<MongoClient> | null = null

  constructor(config: GridFSConfig) {
    super()
    this.config = config
  }

  override caches(): readonly ResponseCache<unknown, unknown>[] {
    return [this.found]
  }

  /** The files bucket's name, which its two collections are named after. */
  get bucketName(): string {
    return this.config.bucket ?? 'fs'
  }

  /** The driver's module, an optional peer loaded on first use. */
  mongodb(): Promise<typeof MongoDb> {
    return loadOptionalPeer(() => import('mongodb'), {
      feature: 'GridFSVFS',
      packageName: 'mongodb',
    })
  }

  async driver(): Promise<MongoClient> {
    this.driverPromise ??= this._connect()
    return this.driverPromise
  }

  async db(): Promise<Db> {
    const driver = await this.driver()
    return driver.db(this.config.database)
  }

  private async _connect(): Promise<MongoClient> {
    const mod = await this.mongodb()
    const timeoutMs = (this.config.timeout ?? DEFAULT_TIMEOUT) * 1000
    const driver = new mod.MongoClient(this.config.uri, {
      connectTimeoutMS: timeoutMs,
      socketTimeoutMS: timeoutMs,
    })
    await driver.connect()
    return driver
  }

  override async close(): Promise<void> {
    if (this.driverPromise === null) return
    const driver = await this.driverPromise
    this.driverPromise = null
    await driver.close()
  }
}

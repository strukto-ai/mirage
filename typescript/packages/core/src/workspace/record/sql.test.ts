// ========= Copyright 2026 @ Strukto.AI All Rights Reserved. =========
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.
// ========= Copyright 2026 @ Strukto.AI All Rights Reserved. =========

import { expect, it, vi } from 'vitest'
import { SqlDialect, type SqlDriver } from '../../vfs/sql/types.ts'
import { RECORD_SQL, SqlRecordClient } from './sql.ts'

function makeDriver() {
  return {
    location: ':memory:',
    dialect: SqlDialect.SQLITE,
    exclusive: true,
    query: vi.fn<SqlDriver['query']>().mockResolvedValue([]),
    batch: vi.fn<SqlDriver['batch']>().mockResolvedValue(undefined),
    close: vi.fn<SqlDriver['close']>().mockResolvedValue(undefined),
  } satisfies SqlDriver
}

it('does not contact the database for an empty batch', async () => {
  const driver = makeDriver()
  const records = new SqlRecordClient(driver, 'nodes')
  await records.putMany(new Map())
  expect(driver.batch).not.toHaveBeenCalled()
  expect(driver.query).not.toHaveBeenCalled()
})

it('retries schema initialization before submitting the bulk write', async () => {
  const driver = makeDriver()
  const error = new Error('database temporarily unavailable')
  driver.batch.mockRejectedValueOnce(error)
  const records = new SqlRecordClient(driver, 'nodes')
  const fields = new Map([
    ['a', { mode: 0o600 }],
    ['b', { mode: 0o644, generation: 2 }],
  ])

  await expect(records.putMany(fields)).rejects.toBe(error)
  expect(driver.batch).toHaveBeenCalledTimes(1)
  const [initial] = driver.batch.mock.calls
  expect(initial?.[0][0]?.sql).toMatch(/^CREATE TABLE IF NOT EXISTS mirage_records/)

  await records.putMany(fields)
  expect(driver.batch).toHaveBeenNthCalledWith(2, initial?.[0])
  expect(driver.batch).toHaveBeenNthCalledWith(3, [
    { sql: RECORD_SQL.put, params: ['nodes', 'a', JSON.stringify({ mode: 0o600 }), 0] },
    {
      sql: RECORD_SQL.put,
      params: ['nodes', 'b', JSON.stringify({ mode: 0o644, generation: 2 }), 2],
    },
  ])
  expect(driver.batch).toHaveBeenCalledTimes(3)
})

it('rejects non-object fields in a persisted bulk result', async () => {
  const driver = makeDriver()
  driver.query.mockResolvedValueOnce([{ name: 'legacy', fields: '[]', generation: 0 }])
  const records = new SqlRecordClient(driver, 'nodes')

  await expect(records.getAll()).rejects.toThrow('record fields must be a JSON object')
  expect(driver.query).toHaveBeenCalledExactlyOnceWith(RECORD_SQL.getAll, ['nodes'])
})

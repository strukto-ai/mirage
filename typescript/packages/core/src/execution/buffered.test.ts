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

import { expect, it, vi } from 'vitest'
import { lineOf } from '../../tests/fixtures/execution_store.ts'
import { fileDriver } from '../../tests/workspace/fixtures/sqlite_driver.ts'
import * as serde from './serde.ts'
import { SqlExecutionStore } from './sql.ts'

it('serializes only the latest update per id', async () => {
  const driver = fileDriver(':memory:')
  const writer = new SqlExecutionStore(driver)
  const reader = new SqlExecutionStore(driver)
  const latest = lineOf(1, 3)
  const other = lineOf(2)
  const serialize = vi.spyOn(serde, 'lineToFields')
  try {
    writer.note(lineOf(1))
    writer.note(other)
    writer.note(latest)
    await writer.close()
    expect(serialize).toHaveBeenCalledTimes(2)
    expect(serialize).toHaveBeenCalledWith(latest)
    expect(serialize).toHaveBeenCalledWith(other)
    expect(await reader.findLines()).toEqual([latest, other])
  } finally {
    serialize.mockRestore()
    await reader.close()
    await driver.close()
  }
})

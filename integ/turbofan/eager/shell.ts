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
import { RSS } from '../../runners/typescript/rss.ts'

/** Hold a module's import, which compiles it, and its first use to the RSS budget. */
async function measure(id: string, use: () => Promise<void>): Promise<void> {
  const baseline = RSS.baseline(id)
  await use()
  const growth = (RSS.peak(id) - baseline) / (1024 * 1024)
  const result = `${id}: peak RSS grew ${growth.toFixed(1)} MiB`
  assert.ok(growth >= 8 && growth <= 112, `${result}, expected [8, 112] MiB`)
  process.stdout.write(`${result}\n`)
}

await measure('turbofan_eager_shell', async () => {
  const { parse } = await import('@struktoai/mirage-core/shell/parse')
  const root = parse('echo hi | wc -l')
  assert.equal(root.type, 'program')
  assert.equal(root.error, null)
})

await measure('turbofan_eager_rs', async () => {
  const { openStreamSync } = await import('@struktoai/mirage-core/rs/stream')
  const stream = openStreamSync('digest', { algorithm: 'md5' })
  assert.equal(new TextDecoder().decode(stream.finish()), 'd41d8cd98f00b204e9800998ecf8427e')
  stream.close()
})

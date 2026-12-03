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

import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { makeIntegrationWS, runResult } from '../../tests/workspace/fixtures/integration_fixture.ts'

interface DeclarationCase {
  id: string
  command: string
  stdout: string
  stderr: string
  exit: number
}

const fixture = new URL('../../../../../integ/fixtures/shell/declarations.json', import.meta.url)
const { cases } = JSON.parse(readFileSync(fixture, 'utf8')) as { cases: DeclarationCase[] }

describe('associative arrays', () => {
  it.each(cases)('$id', async ({ command, stdout, stderr, exit }) => {
    const { ws } = makeIntegrationWS()
    try {
      expect(await runResult(ws, command)).toEqual([exit, stdout, stderr])
    } finally {
      await ws.close()
    }
  })
})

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

import { runRamCommand } from '../../../tests/fixtures/ram_command.ts'
import { describe, expect, it } from 'vitest'
import { RAMVFS } from './ram.ts'
import { PathSpec } from '../../types.ts'

const ENC = new TextEncoder()

const TWENTY_LINES = Array.from({ length: 20 }, (_, i) => `line${String(i + 1)}`).join('\n')

async function runHead(
  vfs: RAMVFS,
  paths: PathSpec[],
  flags: Record<string, string | boolean | number | string[]> = {},
): Promise<string> {
  const io = await runRamCommand('head', vfs, { paths, flags })
  return io.stdoutStr()
}

describe('head', () => {
  it('returns first 10 lines by default', async () => {
    const vfs = new RAMVFS()
    vfs.store.files.set('/tmp/f.txt', ENC.encode(TWENTY_LINES))
    const expected = Array.from({ length: 10 }, (_, i) => `line${String(i + 1)}`).join('\n') + '\n'
    expect(await runHead(vfs, [PathSpec.fromStrPath('/tmp/f.txt')])).toBe(expected)
  })
})

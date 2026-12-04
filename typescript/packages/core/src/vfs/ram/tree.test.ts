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

async function runTree(
  vfs: RAMVFS,
  paths: PathSpec[],
  flags: Record<string, string | boolean | number | string[]> = {},
): Promise<{ lines: string[]; exitCode: number }> {
  const io = await runRamCommand('tree', vfs, { paths, flags })
  const text = await io.stdoutStr()
  const lines = text === '' ? [] : text.trimEnd().split('\n')
  return { lines, exitCode: io.exitCode }
}

describe('tree', () => {
  it('empty directory reports zero counts', async () => {
    const vfs = new RAMVFS()
    vfs.store.dirs.add('/tmp')
    const r = await runTree(vfs, [PathSpec.fromStrPath('/tmp')])
    expect(r.lines).toEqual(['/tmp', '', '0 directories, 0 files'])
    expect(r.exitCode).toBe(0)
  })
})

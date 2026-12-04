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

import { runTextCommand } from '../../../tests/fixtures/ram_command.ts'
import { describe, expect, it } from 'vitest'
import { RAMVFS } from './ram.ts'
import type { PathSpec } from '../../types.ts'

const ENC = new TextEncoder()

function runCmd(
  name: string,
  vfs: RAMVFS,
  paths: PathSpec[],
  flags: Record<string, string | boolean | number | string[]> = {},
  stdin: Uint8Array | null = null,
): Promise<{ out: string; exitCode: number }> {
  return runTextCommand(name, vfs, { paths, flags, stdin })
}

describe('expand', () => {
  it('default tab size of 8', async () => {
    const vfs = new RAMVFS()
    const r = await runCmd('expand', vfs, [], {}, ENC.encode('a\tb'))
    expect(r.exitCode).toBe(0)
    expect(r.out).toBe('a       b')
  })

  it('-t 4', async () => {
    const vfs = new RAMVFS()
    const r = await runCmd('expand', vfs, [], { tabs: '4' }, ENC.encode('a\tb'))
    expect(r.exitCode).toBe(0)
    expect(r.out).toBe('a   b')
  })
})

describe('unexpand', () => {
  it('-a -t 4', async () => {
    const vfs = new RAMVFS()
    const r = await runCmd('unexpand', vfs, [], { all: true, tabs: '4' }, ENC.encode('    hello'))
    expect(r.exitCode).toBe(0)
    expect(r.out).toBe('\thello')
  })
})

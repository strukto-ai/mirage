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

import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { DatabricksVolume, ROOT, spec } from '../../../tests/fixtures/databricks_volume.ts'
import { serve } from '../../../tests/fixtures/simworld_server.ts'
import { materialize } from '../../io/types.ts'
import { MountMode } from '../../types.ts'
import { Workspace } from '../../workspace/workspace/workspace.ts'
import { DatabricksVolumeVFS } from './databricks_volume.ts'

const DEC = new TextDecoder()

let origin = ''
let volume: DatabricksVolume
let vfs: DatabricksVolumeVFS

beforeAll(async () => {
  origin = await serve('databricks')
})

beforeEach(async () => {
  volume = new DatabricksVolume(origin)
  await volume.reset()
  await volume.mkdir(ROOT)
  vfs = new DatabricksVolumeVFS({ accessor: volume.accessor() })
})

afterEach(async () => {
  await volume.run.close()
})

describe('DatabricksVolumeVFS', () => {
  it('reads a range and says what exists', async () => {
    await volume.put(`${ROOT}/latest.md`, 'abcdef')
    const latest = spec('/volume/latest.md')
    expect(DEC.decode(await materialize(await vfs.read(latest, undefined, 1, 3)))).toBe('bcd')
    expect(await vfs.exists(latest)).toBe(true)
    expect(await vfs.exists(spec('/volume/missing.md'))).toBe(false)
  })

  it('writes, copies, moves and removes through the shell', async () => {
    const ws = new Workspace({ '/volume': vfs }, { mode: MountMode.WRITE })
    const run = async (line: string): Promise<[number, string, string]> => {
      const io = await ws.shell(line)
      return [io.exitCode, io.stdoutText, io.stderrText]
    }
    try {
      const made =
        'cd /volume && mkdir d e && echo one > d/a && touch d/b && cp d/a e/c && mv d/b e/b'
      expect(await run(`${made} && cat e/c && ls d e`)).toEqual([0, 'one\nd:\na\n\ne:\nb\nc\n', ''])
      expect(await run('rm d/a && rmdir d && rm -r e && ls')).toEqual([0, '', ''])
      expect([await volume.has(`${ROOT}/d`), await volume.has(`${ROOT}/e`)]).toEqual([false, false])
    } finally {
      await ws.close()
    }
  })
})

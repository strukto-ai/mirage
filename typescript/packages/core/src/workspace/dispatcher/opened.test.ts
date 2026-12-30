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

import { spec, ruled, tree } from '../../../tests/fixtures/dispatched_ops.ts'
import { describe, expect, it } from 'vitest'

const DEC = new TextDecoder()

describe("a folder's rename is judged on what the folder holds", () => {
  it('takes no open file along when it is only asked about', async () => {
    // `mv -b` asks for the move, puts the old folder aside and moves.
    const ws = await ruled({})
    try {
      const moved = await ws.shell(
        '{ mv -b -T /r/box /r/full; echo after; } > /r/box/log; cat /r/full/log; ls /r/full~',
        { sessionId: 's' },
      )
      expect([DEC.decode(moved.stdout), DEC.decode(moved.stderr)]).toEqual(['after\nkey\n', ''])
    } finally {
      await ws.close()
    }
  })

  it('is only asked about, made and recorded by nothing', async () => {
    const ws = await ruled({})
    try {
      const before = await tree(ws)
      const recorded = ws.vfs.records.length
      await ws.vfs.dispatch('rename', spec('/r/box'), [spec('/r/new')], { admit_only: true })
      expect(ws.vfs.records.length).toBe(recorded)
      expect(await tree(ws)).toBe(before)
    } finally {
      await ws.close()
    }
  })
})

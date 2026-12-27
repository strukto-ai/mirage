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

import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join as under } from 'node:path'
import { expect, it } from 'vitest'
import { MountMode } from '../../../../types.ts'
import { RAMVFS } from '../../../../vfs/ram/ram.ts'
import { Workspace } from '../../../../workspace/workspace/workspace.ts'
import { GIT } from './index.ts'
import { wholeChars } from './patch.ts'

const ENC = new TextEncoder()
const join = (...parts: Uint8Array[]): Uint8Array => Uint8Array.from(parts.flatMap((p) => [...p]))
const a = (n: number): Uint8Array => ENC.encode('A'.repeat(n))

// Pinned against git 2.47.3: a hunk header's function name loses the UTF-8
// sequence its cut leaves short, a lone lead byte included.
it.each<[Uint8Array, Uint8Array]>([
  [join(a(79), ENC.encode('가').subarray(0, 1)), a(79)],
  [join(a(78), ENC.encode('가').subarray(0, 2)), a(78)],
  [join(a(77), ENC.encode('가')), join(a(77), ENC.encode('가'))],
  [join(a(78), ENC.encode('😀').subarray(0, 2)), a(78)],
  [join(a(10), Uint8Array.of(0xe9)), a(10)],
  [ENC.encode('plain'), ENC.encode('plain')],
  [new Uint8Array(), new Uint8Array()],
])('drops a cut character', (data, kept) => {
  expect(wholeChars(data)).toEqual(kept)
})

// git takes back what `--binary` prints, at each length a line of base85 can end
// on and past what one line holds.
it('prints a binary patch that applies', async () => {
  const root = mkdtempSync(under(tmpdir(), 'mirage-binary-'))
  const who = ['-c', 'user.name=a', '-c', 'user.email=a@b']
  const git = (args: string[], input = ''): number | null =>
    spawnSync('git', ['-C', root, ...who, ...args], { input }).status
  const ws = new Workspace({ '/repo': new RAMVFS() }, { mode: MountMode.WRITE })
  ws.registerCli('git', GIT)
  const sizes = [0, 1, 2, 3, 4, 38, 39, 40, 41, 42, 60, 3000]
  const { stdoutText: made } = await ws.shell('cd /repo && git init -q -b main && echo $?')
  try {
    expect([made, git(['init', '-q', '-b', 'main'])]).toEqual(['0\n', 0])
    let noise = 7
    for (const turn of ['one', 'two']) {
      for (const size of sizes) {
        const body = Uint8Array.from({ length: size }, () => {
          noise = (noise * 16807) % 2147483647
          return noise & 255
        })
        const data = join(ENC.encode(turn), Uint8Array.of(0), body)
        writeFileSync(under(root, `n${String(size)}`), data)
        await ws.dispatch('write', `/repo/n${String(size)}`, [data])
      }
      expect([git(['add', '.']), git(['commit', '-qm', turn])]).toEqual([0, 0])
      await ws.shell(`cd /repo && git add . && git commit -qm ${turn}`)
    }
    const patch = (await ws.shell('git -C /repo diff --binary HEAD~1 HEAD')).stdoutText
    expect(patch.split('GIT binary patch').length - 1).toBe(sizes.length)
    expect(git(['checkout', '-q', 'HEAD~1'])).toBe(0)
    expect(git(['apply', '--index'], patch)).toBe(0)
    expect(git(['diff', '--cached', '--quiet', 'main'])).toBe(0)
  } finally {
    await ws.close()
    rmSync(root, { recursive: true, force: true })
  }
})

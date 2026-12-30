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

import { runCp } from '../../../../../tests/fixtures/copy_strategies.ts'
import { describe, expect, it } from 'vitest'
import { MountMode } from '../../../../types.ts'
import type { RAMState } from '../../../../core/ram/client.ts'
import { VFS } from '../../../../vfs/base.ts'
import { RAMVFS } from '../../../../vfs/ram/ram.ts'
import { stderrStr, stdoutStr } from '../../../../../tests/workspace/fixtures/workspace_fixture.ts'
import { Workspace } from '../../../../workspace/workspace/workspace.ts'

/** A mount that copies on the backend and has no write: RAM's calls minus write. */
class CopyOnly extends VFS<RAMState> {
  readonly ram: RAMVFS

  static {
    for (const name of 'read readdir stat mkdir copy unlink rmdir'.split(' ')) {
      Object.defineProperty(this.prototype, name, {
        value(this: CopyOnly, ...args: unknown[]) {
          const forward = (this.ram as unknown as Record<string, (...a: unknown[]) => unknown>)[
            name
          ]
          return forward?.apply(this.ram, args)
        },
      })
    }
  }

  constructor(ram: RAMVFS) {
    super({ name: 'copyonly', client: ram.client })
    this.ram = ram
  }
}

it('copies through a mount without write while a hide sits in the target directory', async () => {
  const ram = new RAMVFS()
  const seed = new Workspace({ '/t/': ram }, { mode: MountMode.WRITE })
  await seed.shell('mkdir -p /t/dir && echo s > /t/dir/secret && echo x > /t/x')
  await seed.close()
  const ws = new Workspace({ '/t/': new CopyOnly(ram) }, { mode: MountMode.WRITE })
  try {
    ws.createSession('hidden', { profile: { paths: { hide: ['/t/dir/secret'] } } })
    // The dispatcher judges the copy itself, so cp need not refuse it ahead.
    const into = await ws.shell('cp /t/x /t/dir/ && cat /t/dir/x', { sessionId: 'hidden' })
    expect([into.exitCode, stdoutStr(into), stderrStr(into)]).toEqual([0, 'x\n', ''])
    const onto = await ws.shell('cp /t/x /t/dir/secret', { sessionId: 'hidden' })
    expect([onto.exitCode, stderrStr(onto)]).toEqual([
      1,
      "cp: cannot create regular file '/t/dir/secret': Permission denied\n",
    ])
  } finally {
    await ws.close()
  }
})

describe('cpGeneric guards', () => {
  it('refuses recursive copy into a nested subtree', async () => {
    const files = new Map([['/d/a.txt', new Uint8Array([1])]])
    const [, io] = await runCp(files, new Set(['/d', '/d/sub']), ['/d', '/d/sub'], {
      recursive: true,
    })
    expect(io.exitCode).toBe(1)
    expect(await io.stderrStr()).toContain('into itself')
    expect([...files.keys()]).toEqual(['/d/a.txt', '/d/sub/d/a.txt'])
  })
})

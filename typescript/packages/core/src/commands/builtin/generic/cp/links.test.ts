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

import { describe, expect, it } from 'vitest'
import { MountMode } from '../../../../types.ts'
import { RAMVFS } from '../../../../vfs/ram/ram.ts'
import { Workspace } from '../../../../workspace/workspace/workspace.ts'

const DEC = new TextDecoder()

describe('a link reached through a linked directory', () => {
  // The table keys a link by its resolved directory, so `dl/al` stands at
  // `dir/al`; coreutils 9.7 copies the link itself. Mirrors python's
  // test_a_link_reached_through_a_linked_directory_copies_as_a_link.
  it('cp -P copies it as a link', async () => {
    const ws = new Workspace({ '/data/': new RAMVFS() }, { mode: MountMode.WRITE })
    await ws.shell(
      "cd /data && mkdir dir w && printf 'x\\n' > a.txt && ln -s ../a.txt dir/al && ln -s dir dl",
    )
    const r = await ws.shell('cd /data && cp -P dl/al w/x && ls -F w')
    expect([r.exitCode, DEC.decode(r.stdout)]).toEqual([0, 'x@\n'])
    await ws.close()
  })
})

it('cp -rL omits hidden links', async () => {
  const ws = new Workspace(
    { '/data': new RAMVFS(), '/other': new RAMVFS() },
    { mode: MountMode.WRITE },
  )
  try {
    await ws.shell(
      'mkdir -p /data/src/sec && echo visible > /data/src/a && ' +
        'ln -s a /data/src/public && ln -s /private/key /data/src/secret && ' +
        'ln -s /private/nested /data/src/sec/link',
    )
    ws.createSession('agent', {
      profile: { paths: { hide: ['/data/src/secret', '/data/src/sec'] } },
    })
    const result = await ws.shell('cp -rL /data/src /other/copy', { sessionId: 'agent' })
    expect(result.exitCode).toBe(0)
    expect(DEC.decode(result.stderr)).toBe('')
    const copied = await ws.shell('ls -A /other/copy && cat /other/copy/public')
    expect(DEC.decode(copied.stdout)).toBe('a\npublic\nvisible\n')
    expect(ws.namespace.isLink('/other/copy/secret')).toBe(false)
    expect(ws.namespace.isLink('/other/copy/sec/link')).toBe(false)
  } finally {
    await ws.close()
  }
})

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

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  command,
  DiskVFS,
  IOResult,
  MountMode,
  type PathSpec,
  RAMVFS,
  VFSName,
  specOf,
  Workspace,
} from '@struktoai/mirage-node'

const ENC = new TextEncoder()

const greet = command({
  name: 'greet',
  vfs: [VFSName.RAM, VFSName.DISK],
  spec: specOf('cat'),
  fn: (client, paths: readonly PathSpec[]) => {
    const backend = client.constructor.name
    const targets = paths.map((p) => p.virtual).join(', ')
    const body = ENC.encode(`hello from ${backend}: ${targets}\n`)
    return [body, new IOResult()]
  },
})

const root = await mkdtemp(join(tmpdir(), 'mirage-custom-cmd-'))
try {
  await writeFile(join(root, 'note.txt'), 'disk file\n')
  const ws = new Workspace(
    { '/ram/': new RAMVFS(), '/disk/': new DiskVFS({ root }) },
    { mode: MountMode.WRITE },
  )
  try {
    await ws.vfs.write('/ram/note.txt', ENC.encode('ram file\n'))
    for (const prefix of ['/ram/', '/disk/']) {
      ws.mount(prefix).registerCommands(greet)
      const result = await ws.shell(`greet ${prefix}note.txt`)
      process.stdout.write(result.stdoutText)
    }
  } finally {
    await ws.close()
  }
} finally {
  await rm(root, { recursive: true, force: true })
}

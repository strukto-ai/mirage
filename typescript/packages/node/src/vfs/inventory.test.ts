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
import { expect, it } from 'vitest'
import { GENERAL_COMMANDS } from '@struktoai/mirage-core/commands/builtin/general/index'
import { GENERIC_COMMANDS } from '@struktoai/mirage-core/commands/builtin/generic_bind/factory'
import { MountMode } from '@struktoai/mirage-core/types'
import { Observer } from '@struktoai/mirage-core/observe/observer'
import { HistoryViewVFS } from '@struktoai/mirage-core/vfs/history/history'
import { MountRegistry } from '@struktoai/mirage-core/workspace/mount/registry'
import { MountEntry } from '@struktoai/mirage-core/workspace/mount/mount'
import { buildVfs, knownVfsNames } from './registry.ts'

const groups = JSON.parse(
  readFileSync(
    new URL('../../../../../integ/fixtures/vfs/operations.json', import.meta.url),
    'utf8',
  ),
) as { ops: string[]; mounts: Record<string, Record<string, unknown>> }[]
const cases = groups.flatMap(({ ops, mounts }) =>
  Object.entries(mounts).map(([name, config]) => ({ name, config, ops })),
)
const dispatchOps = [...new Set(groups.flatMap(({ ops }) => ops))].sort()

function served(mount: MountEntry): string[] {
  return dispatchOps.filter((op) => mount.answers(op))
}

it('covers every registered backend exactly once', () => {
  expect(cases.map(({ name }) => name).sort()).toEqual(knownVfsNames())
})

it.each(cases)('dispatches the operations of $name', async ({ name, config, ops }) => {
  const vfs = await buildVfs(name, config)
  try {
    expect(vfs.name).toBe(name)
    const mount = new MountRegistry({}, MountMode.READ).mount('/data/', vfs)
    expect(served(mount)).toEqual(ops)
    expect(mount.commands()).toEqual(
      Object.fromEntries([...GENERIC_COMMANDS, ...GENERAL_COMMANDS].map((cmd) => [cmd.name, []])),
    )
  } finally {
    await vfs.close()
  }
})

it('serves history as read-only', () => {
  const mount = new MountEntry({ prefix: '/', vfs: new HistoryViewVFS(new Observer()) })
  expect(served(mount)).toEqual(['read', 'readdir', 'stat'])
})

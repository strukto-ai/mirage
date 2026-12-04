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

import { expect, it } from 'vitest'
import { command } from '../../../config.ts'
import { SPECS } from '../../../spec/index.ts'
import { IOResult } from '../../../../io/types.ts'
import { type FileStat, MountMode, PathSpec } from '../../../../types.ts'
import { eacces } from '../../../../errors/fs.ts'
import { RAMVFS } from '../../../../vfs/ram/ram.ts'
import { Workspace } from '../../../../workspace/workspace/workspace.ts'
import { parseFindExpression } from '../../../../rs/find.ts'
import { joints, shifted } from './find.ts'

const DEC = new TextDecoder()
const ENC = new TextEncoder()

function rowsFromItsOwnFind(rows = true, places?: readonly number[]) {
  const spec = SPECS.find
  if (spec === undefined) throw new Error('Missing spec: find')
  return command({
    name: 'find',
    vfs: 'ram',
    spec,
    fn: (_accessor, paths) => {
      const found = paths.map(
        (p) =>
          new PathSpec({
            virtual: `${p.virtual}/own`,
            directory: p.virtual,
            vfsPath: '',
            rawPath: `${p.rawPath}/own`,
          }),
      )
      return [
        ENC.encode(found.map((row) => `${row.rawPath}\n`).join('')),
        new IOResult({
          records: rows
            ? found.map((path) => ({
                path,
                run: 0,
                ...(places !== undefined ? { actions: places } : {}),
              }))
            : null,
        }),
      ]
    },
  })
}

function refused() {
  const spec = SPECS.find
  if (spec === undefined) throw new Error('Missing spec: find')
  return command({
    name: 'find',
    vfs: 'ram',
    spec,
    fn: (_accessor, paths) => Promise.reject(eacces(paths[0] ?? '/')),
  })
}

class Unlisted extends RAMVFS {
  override readdir(): Promise<FileStat[]> {
    return Promise.reject(eacces('/a'))
  }
}

function workspace(rows = true, outer = new RAMVFS(), places?: readonly number[]): Workspace {
  const inner = new RAMVFS()
  outer.loadState({
    type: 'ram',
    files: { '/d/f': ENC.encode('x'), '/n/shadowed': ENC.encode('y') },
    dirs: ['/', '/d', '/n'],
  })
  inner.loadState({ type: 'ram', files: { '/g': ENC.encode('z') } })
  const ws = new Workspace({ '/a': outer, '/a/n': inner }, { mode: MountMode.WRITE })
  for (const cmd of rowsFromItsOwnFind(rows, places)) ws.registry.mountFor('/a/n/x').register(cmd)
  return ws
}

it('names every test the expression reads', () => {
  const expr = parseFindExpression(['-name', '-prune', '-exec', 'echo', '-empty', ';', '-print'])
  expect(expr.predicates).toEqual(['-name', '-exec', '-print'])
})

it('counts the depth limits from the start point', () => {
  const expr = parseFindExpression(['-maxdepth', '3', '-mindepth', '2', '-name', 'x'])
  const moved = shifted(expr, 2)
  expect(moved).not.toBeNull()
  expect([moved?.maxDepth, moved?.minDepth, moved?.tree]).toEqual([1, 0, expr.tree])
  expect(shifted(expr, 4)).toBeNull()
  expect(shifted(expr, 1, true)).toBeNull()
  const alone = shifted(parseFindExpression(['-type', 'd']), 1, true)
  expect([alone?.maxDepth, alone?.minDepth]).toEqual([0, null])
})

it('names the directories between the operand and its mounts', () => {
  const root = PathSpec.fromStrPath('/')
  const starts = [root, ...['/usr/bin', '/a/b/c', '/a/b'].map((p) => PathSpec.fromStrPath(p))]
  expect(joints(root, starts).map((j) => j.virtual)).toEqual(['/a', '/usr'])
})

it('lets each mount answer for its own part', async () => {
  const ws = workspace()
  try {
    expect(DEC.decode((await ws.shell('find /a')).stdout)).toBe('/a\n/a/d\n/a/d/f\n/a/n/own\n')
    expect(DEC.decode((await ws.shell('find / -maxdepth 1 -name usr')).stdout)).toBe('/usr\n')
  } finally {
    await ws.close()
  }
})

// The mount below answers that its row reached the second action alone;
// the rows of the walk above it reached both.
it('keeps the actions a row reached across mounts', async () => {
  const ws = workspace(true, new RAMVFS(), [1])
  try {
    const result = await ws.shell("find /a -printf 'A:%p\\n' -printf 'B:%p\\n'")
    expect(DEC.decode(result.stdout)).toBe(
      'A:/a\nB:/a\nA:/a/d\nB:/a/d\nA:/a/d/f\nB:/a/d/f\nB:/a/n/own\n',
    )
  } finally {
    await ws.close()
  }
})

it.each(['find /a -name x -prune -o -print', 'find -L /a -type f'])(
  'keeps the one walk for an expression across mounts: %s',
  async (line) => {
    const ws = workspace()
    try {
      const rows = DEC.decode((await ws.shell(line)).stdout)
      expect(rows).toContain('/a/n/g')
      expect(rows).not.toContain('own')
    } finally {
      await ws.close()
    }
  },
)

it('keeps the one walk for a find without rows', async () => {
  const ws = workspace(false)
  try {
    expect(DEC.decode((await ws.shell('find /a -type f')).stdout)).toBe('/a/d/f\n/a/n/g\n')
  } finally {
    await ws.close()
  }
})

it.each([
  ['listed', new RAMVFS(), '/a/n/own\n'],
  ['unlisted', new Unlisted(), ''],
])('counts a mount below a failed part where the walk reaches: %s', async (_, outer, expected) => {
  const ws = workspace(true, outer)
  for (const cmd of refused()) ws.registry.mountFor('/a/x').register(cmd)
  try {
    const result = await ws.shell('find /a')
    expect(DEC.decode(result.stdout)).toBe(expected)
    expect(result.exitCode).toBe(1)
  } finally {
    await ws.close()
  }
})

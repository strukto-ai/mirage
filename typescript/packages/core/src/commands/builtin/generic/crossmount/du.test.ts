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
import { command } from '../../../registry.ts'
import { SPECS } from '../../../spec/index.ts'
import { duGeneric, parseFlags } from '../du.ts'
import { IOResult } from '../../../../io/types.ts'
import { FileStat, FileType, MountMode, PathSpec } from '../../../../types.ts'
import { eacces } from '../../../../errors/fs.ts'
import { RAMVFS } from '../../../../vfs/ram/ram.ts'
import { Workspace } from '../../../../workspace/workspace/workspace.ts'
import type { CommandFn } from '../../../types.ts'

const DEC = new TextDecoder()
const ENC = new TextEncoder()

const measured: CommandFn = (_client, paths, _texts, ctx) => {
  const parsed = parseFlags(ctx)
  if (parsed instanceof IOResult) throw new Error('refused')
  return duGeneric(
    parsed,
    paths,
    ctx,
    (targets) => Promise.resolve(targets),
    (p) => Promise.resolve(new FileStat({ name: p.virtual, type: FileType.DIRECTORY })),
    () => Promise.resolve(1000),
    () => Promise.resolve([[['/big', 1000]], 1000]),
  )
}

const unmeasured: CommandFn = (_client, paths) => [
  ENC.encode(`777\t${paths[0]?.rawPath ?? ''}\n`),
  new IOResult(),
]

const partlyMeasured: CommandFn = (_client, paths) => [
  new Uint8Array(),
  new IOResult({
    stderr: ENC.encode("du: cannot read directory '/a/d': Permission denied\n"),
    exitCode: 1,
    records: [
      ...paths.map((path) => ({ path, run: 0 })),
      { path: PathSpec.fromStrPath('/a/d/f'), run: 0, size: 5 },
      { path: PathSpec.fromStrPath('/a/d'), run: 0 },
    ],
  }),
]

class Unlisted extends RAMVFS {
  override readdir(): Promise<FileStat[]> {
    return Promise.reject(eacces('/a'))
  }
}

function workspace(fn: CommandFn, outer = new RAMVFS()): Workspace {
  const inner = new RAMVFS()
  const other = new RAMVFS()
  outer.loadState({
    type: 'ram',
    files: { '/d/f': ENC.encode('12345'), '/n/shadowed': ENC.encode('y'.repeat(50)) },
    dirs: ['/', '/d', '/n'],
  })
  inner.loadState({ type: 'ram', files: { '/g': ENC.encode('123') } })
  other.loadState({ type: 'ram', files: { '/h': ENC.encode('22') } })
  const ws = new Workspace({ '/a': outer, '/a/n': inner, '/b': other }, { mode: MountMode.WRITE })
  const spec = SPECS.du
  if (spec === undefined) throw new Error('Missing spec: du')
  for (const cmd of command({ name: 'du', vfs: 'ram', spec, fn }))
    ws.registry.mountFor('/a/n/x').register(cmd)
  return ws
}

it.each([
  ['du -b /a', '5\t/a/d\n1000\t/a/n\n1005\t/a\n'],
  ['du -b -s /a', '1005\t/a\n'],
  ['du -b -c -d 0 /a /b', '1005\t/a\n2\t/b\n1007\ttotal\n'],
  ['du -b -a /a/n /b', '1000\t/a/n/big\n1000\t/a/n\n2\t/b/h\n2\t/b\n'],
])('lets each mount measure its own part: %s', async (line, expected) => {
  const ws = workspace(measured)
  try {
    const result = await ws.shell(line)
    expect(DEC.decode(result.stdout)).toBe(expected)
    expect(result.exitCode).toBe(0)
  } finally {
    await ws.close()
  }
})

it.each(['du -b -c /a', 'du -b -c /a/n /b'])(
  'keeps the one walk for a du without a measurement: %s',
  async (line) => {
    const ws = workspace(unmeasured)
    try {
      const rows = DEC.decode((await ws.shell(line)).stdout)
      expect(rows).not.toContain('777')
      expect(rows).toContain('3\t/a/n\n')
    } finally {
      await ws.close()
    }
  },
)

it.each([
  ['listed', new RAMVFS(), '1005\t/a\n'],
  ['unlisted', new Unlisted(), '5\t/a\n'],
])('counts a mount below a failed part where the walk reaches: %s', async (_, outer, expected) => {
  const ws = workspace(measured, outer)
  const spec = SPECS.du
  if (spec === undefined) throw new Error('Missing spec: du')
  for (const cmd of command({ name: 'du', vfs: 'ram', spec, fn: partlyMeasured }))
    ws.registry.mountFor('/a/x').register(cmd)
  try {
    const result = await ws.shell('du -b -s /a')
    expect(DEC.decode(result.stdout)).toBe(expected)
    expect(result.exitCode).toBe(1)
  } finally {
    await ws.close()
  }
})

it.each([
  ['measured', measured],
  ['unmeasured', unmeasured],
])('measures no mount under an excluded path: %s', async (_, fn) => {
  const ws = workspace(fn)
  try {
    const result = await ws.shell('du -b --exclude=n /a')
    expect(DEC.decode(result.stdout)).toBe('5\t/a/d\n5\t/a\n')
    expect(result.exitCode).toBe(0)
  } finally {
    await ws.close()
  }
})

it('keeps the patterns read from stdin in the one walk', async () => {
  const ws = workspace(unmeasured)
  try {
    const rows = DEC.decode((await ws.shell("printf 'f\\n' | du -b -c -X - /a")).stdout)
    expect(rows).not.toContain('777')
    expect(rows).toContain('0\t/a/d\n')
    expect(rows.endsWith('3\t/a\n3\ttotal\n')).toBe(true)
  } finally {
    await ws.close()
  }
})

it('reads TIME_STYLE on a line across mounts', async () => {
  const ws = workspace(measured)
  try {
    const result = await ws.shell('export TIME_STYLE=+%Y; du -b --time -s /a/d /b')
    const rows = DEC.decode(result.stdout).trimEnd().split('\n')
    expect(rows.map((row) => row.split('\t').filter((_, i) => i !== 1))).toEqual([
      ['5', '/a/d'],
      ['2', '/b'],
    ])
    expect(rows.every((row) => row.split('\t')[1]?.length === 4)).toBe(true)
  } finally {
    await ws.close()
  }
})

// Rows from GNU du 9.7 (debian:stable-slim) over the same tree.
it.each([
  [
    'du -B1 /a/f /a /b/g',
    '4096\t/a/f\n8192\t/a/d/x\n12288\t/a/d\n4096\t/a/e\n20480\t/a\n4096\t/b/g\n',
  ],
  [
    'du -B1 /a/d /a /b',
    '8192\t/a/d/x\n12288\t/a/d\n4096\t/a/e\n12288\t/a\n4096\t/b/e\n12288\t/b\n',
  ],
  [
    'du -s -B1 /a/d/x /a/d /a /b/e /b',
    '8192\t/a/d/x\n4096\t/a/d\n12288\t/a\n4096\t/b/e\n8192\t/b\n',
  ],
  ['du --inodes /a/d /a /b', '2\t/a/d/x\n3\t/a/d\n1\t/a/e\n3\t/a\n1\t/b/e\n3\t/b\n'],
  ['du -B1 /b/e /a/f', '4096\t/b/e\n4096\t/a/f\n'],
  ['du -l -s -B1 /a/d /a /b', '12288\t/a/d\n24576\t/a\n12288\t/b\n'],
])('counts a file or folder once over operands on several mounts: %s', async (line, expected) => {
  const ws = new Workspace({ '/a': new RAMVFS(), '/b': new RAMVFS() }, { mode: MountMode.WRITE })
  try {
    await ws.shell('mkdir -p /a/d/x /a/e /b/e; echo hi > /a/f; echo ho > /a/d/x/h; echo yo > /b/g')
    const io = await ws.shell(line)
    expect([io.exitCode, io.stdoutText]).toEqual([0, expected])
  } finally {
    await ws.close()
  }
})

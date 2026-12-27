import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, basename } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { RAMVFS } from '@struktoai/mirage-core/vfs/ram/ram'
import { DiskVFS } from '../vfs/disk/disk.ts'
import * as diskUtils from '../core/disk/utils.ts'
import { Workspace } from '../workspace.ts'

const DEC = new TextDecoder()

async function setup(count = 0, walkLimit?: number) {
  const root = await mkdtemp(join(tmpdir(), 'mirage-walk-'))
  const opened: string[] = []
  const vfs = new DiskVFS({ root })
  if (walkLimit !== undefined) vfs.walkLimit = walkLimit
  for (const name of ['a', 'b', 'c']) {
    await mkdir(join(root, name))
    await writeFile(join(root, name, 'f'), 'x')
  }
  if (count > 0) {
    await mkdir(join(root, 'large'))
    for (let number = 0; number < count; number++)
      await writeFile(join(root, 'large', String(number)), 'x')
  }
  const original = diskUtils.readEntries
  vi.spyOn(diskUtils, 'readEntries').mockImplementation((path, links) => {
    opened.push(basename(path))
    if (basename(path) === 'c')
      return Promise.reject(Object.assign(new Error('denied'), { code: 'EACCES' }))
    return original(path, links)
  })
  const ws = new Workspace({ '/d': vfs, '/t': new RAMVFS() }, { mode: 'exec' })
  const close = async () => {
    await ws.close()
    vi.restoreAllMocks()
    await rm(root, { recursive: true, force: true })
  }
  return { ws, vfs, opened, close }
}

describe('partial traversal', () => {
  it('keeps readable output, redirects diagnostics and continues the command line', async () => {
    const { ws, close } = await setup()
    const diagnostic = "find: '/d/c': Permission denied\n"
    try {
      const cases: [string, number, string, string][] = [
        ['find /d -type f', 1, '/d/a/f\n/d/b/f\n', diagnostic],
        ['find /d -maxdepth 1', 0, '/d\n/d/a\n/d/b\n/d/c\n', ''],
        ['find /d -empty', 1, '', diagnostic],
        ['du -s /d', 1, '24\t/d\n', "du: cannot read directory '/d/c': Permission denied\n"],
        [
          'echo before; find /d -type f | head -3; echo after=$?',
          0,
          'before\n/d/a/f\n/d/b/f\nafter=0\n',
          diagnostic,
        ],
        [
          "echo before; find / -maxdepth 3 -type f -name '*zzz*' 2>/dev/null; echo after=$?",
          0,
          'before\nafter=1\n',
          '',
        ],
        [
          'echo before; find /d -type f >/t/o 2>/dev/null; echo after=$?; cat /t/o',
          0,
          'before\nafter=1\n/d/a/f\n/d/b/f\n',
          '',
        ],
      ]
      for (const [line, code, out, err] of cases) {
        const result = await ws.shell(line)
        expect(
          [result.exitCode, DEC.decode(result.stdout), DEC.decode(result.stderr)],
          line,
        ).toEqual([code, out, err])
      }
      const result = await ws.shell('echo before; du -s / 2>/dev/null; echo after=$?')
      expect(DEC.decode(result.stdout)).toMatch(/^before\n\d+\t\/\nafter=1\n$/)
      expect(DEC.decode(result.stderr)).toBe('')
    } finally {
      await close()
    }
  })

  it('never opens a directory at the depth limit', async () => {
    const { ws, opened, close } = await setup()
    try {
      expect((await ws.shell('find /d -maxdepth 1')).exitCode).toBe(0)
      expect(opened).not.toContain('c')
      const result = await ws.shell('find /d/c -maxdepth 0')
      expect([result.exitCode, DEC.decode(result.stdout)]).toEqual([0, '/d/c\n'])
      expect(opened).not.toContain('c')
    } finally {
      await close()
    }
  })
})

// Twin of test_du_stops_at_the_mounts_walk_limit.
it('du stops at the mount walk limit', async () => {
  const { ws, vfs, close } = await setup(10001)
  const limit = String(vfs.walkLimit)
  try {
    const summary = await ws.shell('du -s /d/large')
    expect([summary.exitCode, DEC.decode(summary.stderr), DEC.decode(summary.stdout)]).toEqual([
      1,
      `du: /d/large: stopped after ${limit} files (walk_limit); narrow the path\n`,
      // Each one-byte file a block, and the directory its own.
      `${String(4 * Number(limit) + 4)}\t/d/large\n`,
    ])
  } finally {
    await close()
  }
}, 60000)

// Twin of test_du_lifted_accounts_for_every_entry.
it('du lifted accounts for every entry', async () => {
  const { ws, close } = await setup(10001, -1)
  try {
    const summary = await ws.shell('du -s /d/large')
    expect([summary.exitCode, DEC.decode(summary.stderr)]).toEqual([0, ''])
    expect(DEC.decode(summary.stdout)).toBe('40008\t/d/large\n')
    const detailed = await ws.shell('du -a /d/large')
    expect([detailed.exitCode, DEC.decode(detailed.stderr)]).toEqual([0, ''])
    const rows = DEC.decode(detailed.stdout).trimEnd().split('\n')
    expect(rows).toHaveLength(10002)
    expect(rows.at(-1)).toBe('40008\t/d/large')
  } finally {
    await close()
  }
}, 60000)

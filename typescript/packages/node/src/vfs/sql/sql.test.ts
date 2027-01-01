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

import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  DEFAULT_CHUNK_SIZE,
  DIR,
  FILE,
  FLUSH_BYTES,
  READ_RUN_BYTES,
} from '@struktoai/mirage-core/core/sql/constants'
import { walk } from '@struktoai/mirage-core/core/sql/path'
import { pwrite } from '@struktoai/mirage-core/core/sql/fs/pwrite'
import { materialize } from '@struktoai/mirage-core/io/types'
import { SessionProfile } from '@struktoai/mirage-core/policy/profile'
import { recordingScope } from '@struktoai/mirage-core/observe/context'
import { ops } from '@struktoai/mirage-core/test-utils'
import {
  CapacityState,
  DirListing,
  FileType,
  Limit,
  MetadataFields,
  MountMode,
  PathSpec,
} from '@struktoai/mirage-core/types'
import { checkMutationContract } from '@struktoai/mirage-core/vfs/testing'
import {
  SqlDialect,
  type SqlDriver,
  type SqlRow,
  type SqlStatement,
  type SqlValue,
} from '@struktoai/mirage-core/vfs/sql/types'
import { RecordNamespaceStore } from '@struktoai/mirage-core/workspace/mount/namespace/store'
import { RECORD_SQL, SqlRecordClient } from '@struktoai/mirage-core/workspace/record/sql'
import type { RecordFields } from '@struktoai/mirage-core/workspace/record/types'
import { SqlWorkspaceStateStore } from '@struktoai/mirage-core/workspace/store/sql'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GIT } from '@struktoai/mirage-core/commands/cli/builtin/git/index'
import type { VFS } from '@struktoai/mirage-core/vfs/base'
import { AST_GREP } from '../../clis/index.ts'
import { Workspace } from '../../workspace.ts'
import { SqliteDriver } from './driver.ts'
import { PostgresSqlDriver } from './postgres.ts'
import { SqlVFS } from './sql.ts'
import { RAMVFS } from '@struktoai/mirage-core/vfs/ram/ram'

const DIRECTORY = new PathSpec({ virtual: '/sql/scratch', directory: '/sql', vfsPath: 'scratch' })
const POSTGRES_URL = process.env.POSTGRES_URL
const enc = new TextEncoder()
const dec = new TextDecoder()
const at = (p: string): PathSpec => PathSpec.fromStrPath(p)

async function bytes(
  vfs: SqlVFS,
  p: string,
  offset = 0,
  size: number | null = null,
): Promise<Uint8Array> {
  return materialize(await vfs.read(at(p), undefined, offset, size))
}

// eslint-disable-next-line @typescript-eslint/require-await
async function* streamed(...chunks: string[]): AsyncIterable<Uint8Array> {
  for (const chunk of chunks) yield enc.encode(chunk)
}

// A writer racing the next op: `other` (statements, or another mount's op)
// lands just before the op's own batch, after its lookups.
function racing(driver: SqlDriver, other: readonly string[] | (() => Promise<void>)): void {
  const batch = driver.batch.bind(driver)
  let pending = true
  driver.batch = async (statements) => {
    if (pending) {
      pending = false
      if (typeof other === 'function') await other()
      else await batch(other.map((s) => ({ sql: s })))
    }
    await batch(statements)
  }
}

function put(model: Uint8Array, offset: number, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(Math.max(model.byteLength, offset + data.byteLength))
  out.set(model)
  out.set(data, offset)
  return out
}

// Every batch the next ops land, in order.
function landedBatches(driver: SqlDriver): SqlStatement[][] {
  const landed: SqlStatement[][] = []
  const batch = driver.batch.bind(driver)
  driver.batch = async (statements) => {
    landed.push([...statements])
    await batch(statements)
  }
  return landed
}

function rowBytes(statements: readonly SqlStatement[]): number {
  let n = 0
  for (const s of statements) {
    if (!s.sql.startsWith('INSERT INTO fs_data')) continue
    for (const p of s.params ?? []) if (p instanceof Uint8Array) n += p.byteLength
  }
  return n
}

// The filesystem behaviour every driver owes, run once per database, and
// again on a folder of it: `top` is the inode of the mount's folder.
function behaves(open: () => Promise<{ vfs: SqlVFS; driver: SqlDriver }>): void {
  let vfs: SqlVFS
  let driver: SqlDriver
  let top: number

  beforeEach(async () => {
    ;({ vfs, driver } = await open())
    top = await vfs.client.rootIno()
  })
  afterEach(async () => {
    await vfs.close()
  })

  it('refuses a name that is not UTF-8', async () => {
    // A name is text in the database, which would keep another name in its place.
    const ws = new Workspace({ '/t': vfs }, { mode: MountMode.EXEC })
    try {
      const io = await ws.shell("cd /t; echo x > $'n\\xff'; cat $'n\\xff'; ls")
      expect(io.stdoutText).toBe('')
      expect(Buffer.from(io.stderr).toString('latin1')).toBe(
        'bash: line 1: n\xff: Invalid argument\ncat: n\xff: No such file or directory\n',
      )
    } finally {
      await ws.close()
    }
  })

  it('passes the mutation contract', async () => {
    await ops(vfs).mkdir(at('/scratch'))
    await checkMutationContract(vfs, { directory: DIRECTORY })
  })

  it('keeps every byte outside a pwrite', async () => {
    // In the middle of a row, across a row edge, at the end, and past the
    // end, whose gap reads as zeros: each keeps the rest of the file.
    const cs = DEFAULT_CHUNK_SIZE
    let model: Uint8Array = new Uint8Array(cs * 3 + 7).map((_, i) => i % 251)
    await ops(vfs).write(at('/f'), model)
    const cases: [number, string][] = [
      [cs + 5, 'm'.repeat(10)],
      [cs - 3, 'e'.repeat(6)],
      [model.byteLength, 'tail'],
      [model.byteLength + 4 + cs * 2 + 3, 'far'],
      [cs * 4 + 1, 'gap'],
    ]
    for (const [offset, text] of cases) {
      const data = enc.encode(text)
      await vfs.pwrite(at('/f'), data, offset)
      model = put(model, offset, data)
      expect(await bytes(vfs, '/f')).toEqual(model)
      expect((await ops(vfs).stat(at('/f'))).size).toBe(model.byteLength)
    }
  })

  it('rewrites only the rows a pwrite touches', async () => {
    const cs = DEFAULT_CHUNK_SIZE
    await ops(vfs).write(at('/f'), new Uint8Array(cs * 4).fill(97))
    const landed = landedBatches(driver)
    await vfs.pwrite(at('/f'), enc.encode('XY'), cs * 2 + 1)
    expect(landed).toHaveLength(1)
    const deletes = (landed[0] ?? []).filter((s) => s.sql.startsWith('DELETE FROM fs_data'))
    expect(deletes.every((s) => s.sql.includes('chunk_index'))).toBe(true)
    expect(rowBytes(landed[0] ?? [])).toBe(cs)
    await vfs.pwrite(at('/f'), enc.encode('ZZZZ'), cs - 2)
    expect(rowBytes(landed[1] ?? [])).toBe(cs * 2)
    const data = await bytes(vfs, '/f')
    expect(dec.decode(data.subarray(cs * 2, cs * 2 + 4))).toBe('aXYa')
    expect(dec.decode(data.subarray(cs - 3, cs + 3))).toBe('aZZZZa')
  })

  it('lands each of many small pwrites on only its own rows', async () => {
    // A file written a window at a time, as a FUSE flush writes it: each
    // window costs the one or two rows it spans, never the whole file.
    const window = new Uint8Array(291).map((_, i) => i % 97)
    let model: Uint8Array = new Uint8Array(0)
    const landed = landedBatches(driver)
    for (let i = 0; i < 60; i++) {
      await vfs.pwrite(at('/f'), window, i * window.byteLength)
      model = put(model, i * window.byteLength, window)
    }
    expect(await bytes(vfs, '/f')).toEqual(model)
    expect(model.byteLength).toBeGreaterThan(DEFAULT_CHUNK_SIZE * 4)
    expect(Math.max(...landed.map(rowBytes))).toBeLessThanOrEqual(DEFAULT_CHUNK_SIZE * 2)
  })

  it('makes a missing file on a pwrite and leaves one as it is on no bytes', async () => {
    await vfs.pwrite(at('/new'), enc.encode('ab'), 3)
    expect(await bytes(vfs, '/new')).toEqual(new Uint8Array([0, 0, 0, 97, 98]))
    await vfs.pwrite(at('/new'), new Uint8Array(), 100)
    expect((await ops(vfs).stat(at('/new'))).size).toBe(5)
    await vfs.pwrite(at('/empty'), new Uint8Array(), 5)
    expect((await ops(vfs).stat(at('/empty'))).size).toBe(0)
    await expect(vfs.pwrite(at('/gone/f'), enc.encode('x'), 0)).rejects.toMatchObject({
      code: 'ENOENT',
    })
  })

  it('lands a pwrite on a file made after its walk', async () => {
    // Another writer makes the file between the walk that found none and
    // the pwrite's own batch: the pwrite lands on that file, as pwrite(2)
    // under O_CREAT does, instead of failing on the name.
    const stale = await walk(vfs.client, at('/f'))
    await ops(vfs).write(at('/f'), enc.encode('abcdef'))
    expect(await pwrite(vfs.client, at('/f'), enc.encode('XY'), 2, stale)).toBe(6)
    expect(dec.decode(await bytes(vfs, '/f'))).toBe('abXYef')
  })

  it('seeds complete directory listings only within the depth and row budget', async () => {
    await vfs.mkdir(at('/root/a/sub/leaf'), true)
    await vfs.mkdir(at('/root/empty'))
    await vfs.write(at('/root/a/file'), enc.encode('body'))
    const listing = await vfs.readdir(at('/root'), { remainingDepth: 2 })
    expect(listing).toBeInstanceOf(DirListing)
    if (!(listing instanceof DirListing)) throw new Error('expected listing seeds')
    expect(new Set(listing.seeds.keys())).toEqual(new Set(['a', 'empty']))
    expect(listing.seeds.get('empty')).toEqual([])
    expect(listing.seeds.get('a')?.map((row) => row.name)).toEqual(['file', 'sub'])
    expect(listing.seeds.get('a')?.[1]).toEqual(await vfs.stat(at('/root/a/sub')))
    expect(await vfs.readdir(at('/root'), { remainingDepth: 2, limit: 4 })).toEqual(listing.entries)
  })

  it('find uses SQL seeds and admits namespace links', async () => {
    const ws = new Workspace({ '/work': vfs }, { mode: MountMode.WRITE, index: { ttl: 60 } })
    try {
      for (let i = 0; i < 12; i++) await vfs.mkdir(at(`/d${String(i)}/sub/deeper`), true)
      const query = vi.spyOn(vfs.client, 'query')
      const result = await ws.shell('find /work -maxdepth 2 -type d | wc -l')
      expect([result.exitCode, result.stdoutText]).toEqual([0, '25\n'])
      expect(query.mock.calls.length).toBeLessThanOrEqual(6)
      query.mockRestore()
      expect((await ws.shell('ln -s /work/d0 /work/shortcut')).exitCode).toBe(0)
      const linked = await ws.shell('find -L /work -maxdepth 2 -type d | wc -l')
      expect([linked.exitCode, linked.stdoutText]).toEqual([0, '27\n'])
    } finally {
      await ws.close()
    }
  })

  it('find lists directories when the SQL seed query fails', async () => {
    const ws = new Workspace({ '/work': vfs }, { mode: MountMode.WRITE, index: { ttl: 60 } })
    try {
      for (const name of ['a', 'b']) {
        await vfs.mkdir(at('/' + name))
        await vfs.write(at('/' + name + '/file'), enc.encode('body'))
      }
      const query = vfs.client.query.bind(vfs.client)
      let declined = false
      vi.spyOn(vfs.client, 'query').mockImplementation(async (sql, params) => {
        if (sql.startsWith('SELECT d.parent_ino, d.name')) {
          declined = true
          throw new Error('seed query unavailable')
        }
        return query(sql, params)
      })
      const result = await ws.shell('find /work -maxdepth 2 -type f | sort')
      expect(declined).toBe(true)
      expect([result.exitCode, result.stdoutText, result.stderrText]).toEqual([
        0,
        '/work/a/file\n/work/b/file\n',
        '',
      ])
    } finally {
      await ws.close()
    }
  })

  it('a seed cannot hide a file written while listing', async () => {
    const ws = new Workspace({ '/work': vfs }, { mode: MountMode.WRITE, index: { ttl: 60 } })
    try {
      await vfs.mkdir(at('/a'))
      await vfs.write(at('/a/f'), enc.encode('f'))
      let capture!: () => void
      let release!: () => void
      const captured = new Promise<void>((resolve) => {
        capture = resolve
      })
      const resume = new Promise<void>((resolve) => {
        release = resolve
      })
      let paused = false
      const query = vfs.client.query.bind(vfs.client)
      const spy = vi.spyOn(vfs.client, 'query').mockImplementation(async (sql, params) => {
        const rows = await query(sql, params)
        if (!paused && sql.startsWith('SELECT d.parent_ino, d.name')) {
          paused = true
          capture()
          await resume
        }
        return rows
      })
      const line = 'find /work -maxdepth 2 -type f | sort'
      const listing = ws.shell(line)
      try {
        await captured
        await ws.vfs.write('/work/a/g', enc.encode('g'))
      } finally {
        release()
      }
      const overlapping = await listing
      spy.mockRestore()
      const later = await ws.shell(line)
      expect([overlapping.stdoutText, later.stdoutText]).toEqual([
        '/work/a/f\n/work/a/g\n',
        '/work/a/f\n/work/a/g\n',
      ])
    } finally {
      await ws.close()
    }
  })

  it('skips directory counts for projected SQL listings', async () => {
    await vfs.mkdir(at('/d/sub'), true)
    const metadataFields = MetadataFields.BASIC
    const query = vi.spyOn(vfs.client, 'query')
    const directory = await vfs.stat(at('/d'), { metadataFields })
    const listing = await vfs.readdir(at('/'), { remainingDepth: 2, metadataFields })
    expect(directory.nlink).toBeNull()
    if (!(listing instanceof DirListing)) throw new Error('missing seeded listing')
    expect(listing.entries[0]?.nlink).toBeNull()
    expect(listing.seeds.get('d')?.[0]?.nlink).toBeNull()
    expect(query.mock.calls.some(([sql]) => sql.includes('AS subdirs'))).toBe(false)
    expect((await vfs.stat(at('/d'))).nlink).toBe(3)
    expect((await vfs.readdir(at('/')))[0]?.nlink).toBe(3)
  })

  it('keeps sparse line windows and declines when the byte allowance cannot cover a line', async () => {
    const cs = DEFAULT_CHUNK_SIZE
    await vfs.write(at('/full'), enc.encode('first\n' + 'x'.repeat(cs * 10) + '\nlast'))
    await vfs.truncate(at('/hole'), cs * 10)
    await pwrite(vfs.client, at('/hole'), enc.encode('\nlast'), cs * 10 - 5)
    const reads = vfs.readMany([at('/full'), at('/hole')], { lastLines: 1, inlineBytes: cs })
    expect(reads).not.toBeNull()
    const picked = []
    if (reads === null) throw new Error('expected an available line reader')
    for await (const row of reads) picked.push([row.path.virtual, dec.decode(row.data)])
    expect(picked).toEqual([
      ['/full', 'last'],
      ['/hole', 'last'],
    ])
    const small = vfs.readMany([at('/full')], { firstLines: 1, inlineBytes: 5 })
    expect(small).not.toBeNull()
    if (small === null) throw new Error('expected an available line reader')
    const declined = []
    for await (const row of small) declined.push(row)
    expect(declined).toEqual([])
  })

  it.each([
    ['head', 'first\n'],
    ['tail', 'last\n'],
  ])('batches SQL %s line windows', async (command, output) => {
    const cs = DEFAULT_CHUNK_SIZE
    const ws = new Workspace({ '/work': vfs }, { mode: MountMode.WRITE })
    try {
      for (const name of ['a', 'b', 'c']) {
        await vfs.write(at('/' + name), enc.encode('first\n' + 'x'.repeat(cs * 20) + '\nlast\n'))
      }
      const version = vfs.client.driver.readVersion
      const query = vfs.client.query.bind(vfs.client)
      const costs: number[] = []
      vi.spyOn(vfs.client, 'query').mockImplementation(
        async (sql: string, params?: readonly SqlValue[]) => {
          const rows = await query(sql, params)
          costs.push(
            rows.reduce(
              (sum, row) => sum + (row.data instanceof Uint8Array ? row.data.byteLength : 0),
              0,
            ),
          )
          return rows
        },
      )
      const result = await ws.shell(`${command} -q -n 1 /work/a /work/b /work/c`)
      expect([result.exitCode, result.stdoutText, result.stderrText]).toEqual([
        0,
        output.repeat(3),
        '',
      ])
      expect(vfs.client.driver.readVersion).toBe(version)
      expect(costs.length).toBeLessThanOrEqual(4)
      expect(costs.reduce((sum, cost) => sum + cost, 0)).toBeLessThanOrEqual(cs * 6)
      const reads = ws.vfs.records.filter((r) => r.op === 'read' && r.source === 'sql')
      expect(reads.map((r) => [r.path, r.bytes])).toEqual(
        ['a', 'b', 'c'].map((name) => ['/work/' + name, output.length]),
      )
      expect(reads.every((r) => r.fingerprint)).toBe(true)
    } finally {
      await ws.close()
    }
  })

  it('head uses the regular read when the SQL window query fails', async () => {
    const ws = new Workspace({ '/work': vfs }, { mode: MountMode.WRITE })
    try {
      await vfs.write(at('/f'), enc.encode('first\nsecond\n'))
      const query = vfs.client.query.bind(vfs.client)
      let declined = false
      vi.spyOn(vfs.client, 'query').mockImplementation(async (sql, params) => {
        if (sql.includes('LEFT JOIN fs_data d')) {
          declined = true
          throw new Error('line window unavailable')
        }
        return query(sql, params)
      })
      const result = await ws.shell('head -n 1 /work/f')
      expect(declined).toBe(true)
      expect([result.exitCode, result.stdoutText, result.stderrText]).toEqual([0, 'first\n', ''])
    } finally {
      await ws.close()
    }
  })

  it('takes a pwrite through a mount as a pwrite, not a rewrite', async () => {
    const cs = DEFAULT_CHUNK_SIZE
    const ws = new Workspace({ '/work': vfs }, { mode: MountMode.WRITE })
    try {
      // A rewrite would land the file's three rows again; a pwrite lands
      // only the one its bytes fall in.
      await ws.vfs.write('/work/f', new Uint8Array(cs * 3).fill(97))
      const landed = landedBatches(driver)
      await ws.vfs.pwrite('/work/f', enc.encode('XY'), cs + 1)
      expect(landed.map(rowBytes).reduce((a, b) => a + b, 0)).toBe(cs)
      const data = await bytes(vfs, '/f')
      expect(data.byteLength).toBe(cs * 3)
      expect(dec.decode(data.subarray(cs, cs + 4))).toBe('aXYa')
    } finally {
      await ws.close()
    }
  })

  it('keeps a file across chunk boundaries whole and in windows', async () => {
    const data = new Uint8Array(DEFAULT_CHUNK_SIZE * 2 + 5).map((_, i) => i % 251)
    const chunks = async (): Promise<number> =>
      Number((await driver.query('SELECT COUNT(*) AS n FROM fs_data'))[0]?.n)
    const before = await chunks()
    await ops(vfs).write(at('/big'), data)
    expect((await ops(vfs).stat(at('/big'))).size).toBe(data.length)
    expect(await bytes(vfs, '/big')).toEqual(data)
    expect(await bytes(vfs, '/big', DEFAULT_CHUNK_SIZE - 2, 6)).toEqual(
      data.slice(DEFAULT_CHUNK_SIZE - 2, DEFAULT_CHUNK_SIZE + 4),
    )
    expect(await bytes(vfs, '/big', DEFAULT_CHUNK_SIZE * 2)).toEqual(
      data.slice(DEFAULT_CHUNK_SIZE * 2),
    )
    expect((await chunks()) - before).toBe(3)
  })

  it('lands a batch write in one transaction', async () => {
    // A file replaced across a chunk edge, one made beside it and one made in
    // another folder all land in one batch, and each is recorded once.
    await ops(vfs).mkdir(at('/a'))
    await ops(vfs).write(at('/a/x'), enc.encode('old'))
    const batch = vi.spyOn(driver, 'batch')
    const big = new Uint8Array(DEFAULT_CHUNK_SIZE + 3).fill(121)
    const [, records] = await recordingScope(() =>
      vfs.batchWrite([
        [at('/a/x'), big],
        [at('/a/y'), enc.encode('new')],
        [at('/z'), new Uint8Array()],
      ]),
    )
    expect(batch).toHaveBeenCalledTimes(1)
    expect(await bytes(vfs, '/a/x')).toEqual(big)
    expect(dec.decode(await bytes(vfs, '/a/y'))).toBe('new')
    expect((await bytes(vfs, '/z')).byteLength).toBe(0)
    expect(records.map((r) => [r.op, r.path, r.bytes]).sort()).toEqual([
      ['write', '/a/x', DEFAULT_CHUNK_SIZE + 3],
      ['write', '/a/y', 3],
      ['write', '/z', 0],
    ])
  })

  it('writes none of a batch one file refuses', async () => {
    await ops(vfs).write(at('/x'), enc.encode('kept'))
    await ops(vfs).mkdir(at('/d'))
    await expect(
      vfs.batchWrite([
        [at('/x'), enc.encode('lost')],
        [at('/gone/y'), enc.encode('y')],
      ]),
    ).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(
      vfs.batchWrite([
        [at('/x'), enc.encode('lost')],
        [at('/d'), enc.encode('y')],
      ]),
    ).rejects.toMatchObject({ code: 'EISDIR' })
    expect(dec.decode(await bytes(vfs, '/x'))).toBe('kept')
    expect(await vfs.exists(at('/gone'))).toBe(false)
  })

  it('builds a batch write again when a file moves under it', async () => {
    // Another writer resizes a file after the batch walked it: the guard
    // fails the batch whole, the file's inode is read again and the batch
    // lands on the file as it is now.
    await ops(vfs).write(at('/x'), enc.encode('one'))
    racing(driver, [
      'UPDATE fs_inode SET size = size + 1, mtime = mtime + 1' +
        ` WHERE ino = (SELECT ino FROM fs_dentry WHERE parent_ino = ${String(top)} AND name = 'x')`,
    ])
    await vfs.batchWrite([
      [at('/x'), enc.encode('mine')],
      [at('/y'), enc.encode('too')],
    ])
    expect(dec.decode(await bytes(vfs, '/x'))).toBe('mine')
    expect(dec.decode(await bytes(vfs, '/y'))).toBe('too')
  })

  it('follows a file of a batch write moved away under it', async () => {
    // Another writer renames /x and touches it after the batch read it: the
    // batch lands on its inode where it went, as a single write follows its
    // inode, and makes no new /x. Mirrors Python's test.
    await ops(vfs).write(at('/x'), enc.encode('one'))
    racing(driver, [
      'UPDATE fs_inode SET mtime = mtime + 1 WHERE ino = (SELECT ino' +
        ` FROM fs_dentry WHERE parent_ino = ${String(top)} AND name = 'x')`,
      `UPDATE fs_dentry SET name = 'moved' WHERE parent_ino = ${String(top)} AND name = 'x'`,
    ])
    await vfs.batchWrite([
      [at('/x'), enc.encode('mine')],
      [at('/y'), enc.encode('too')],
    ])
    expect(dec.decode(await bytes(vfs, '/moved'))).toBe('mine')
    expect(await vfs.exists(at('/x'))).toBe(false)
    expect(dec.decode(await bytes(vfs, '/y'))).toBe('too')
  })

  it('never takes a name made under a batch write', async () => {
    // Another writer makes /y after the batch found it absent: the batch
    // fails whole on the database's unique name, as a single write making /y
    // would, rather than writing over the other writer's file.
    await ops(vfs).write(at('/x'), enc.encode('one'))
    racing(driver, [
      "INSERT INTO fs_dentry (name, parent_ino, ino) SELECT 'y'," +
        ` parent_ino, ino FROM fs_dentry WHERE parent_ino = ${String(top)} AND name = 'x'`,
    ])
    await expect(
      vfs.batchWrite([
        [at('/x'), enc.encode('mine')],
        [at('/y'), enc.encode('too')],
      ]),
    ).rejects.toThrow(/unique/i)
    expect(dec.decode(await bytes(vfs, '/x'))).toBe('one')
    expect(dec.decode(await bytes(vfs, '/y'))).toBe('one')
  })

  it('answers a batch read in a few queries however many files it names', async () => {
    // Each folder is walked once, the entries it names come in one query and
    // the rows of the files kept in one more, each split where a statement's
    // parameters run out (120 names here: two entry queries in /b, and three
    // row queries for the 121 files kept at two parameters a file); the walks
    // of /a, /b and the missing /gone make 3, so 9 in all. A file across rows
    // reads whole, and a folder, a file gone or one longer than the limit is
    // left for its own read. Each file kept is recorded once, one named twice
    // too.
    const data = new Uint8Array(DEFAULT_CHUNK_SIZE * 2 + 5).map((_, i) => i % 251)
    await ops(vfs).mkdir(at('/a'))
    await ops(vfs).mkdir(at('/a/sub'))
    await ops(vfs).mkdir(at('/b'))
    await ops(vfs).write(at('/a/big'), data)
    await ops(vfs).write(at('/a/long'), new Uint8Array(DEFAULT_CHUNK_SIZE * 3))
    const small = new Map<string, Uint8Array>()
    for (let i = 0; i < 120; i++) small.set(`/b/${String(i)}`, enc.encode(`${String(i)}\n`))
    for (const [key, body] of small) await ops(vfs).write(at(key), body)
    const query = vi.spyOn(vfs.client, 'query')
    const names = ['/a/big', '/a/sub', '/a/gone', '/a/long', '/gone/x', ...small.keys()]
    const [got, records] = await recordingScope(() => vfs.batchRead(names.map(at), data.length))
    expect(got).toEqual(new Map([['/a/big', data], ...small]))
    expect(query.mock.calls.length).toBeLessThanOrEqual(9)
    expect(records.map((r) => r.path).sort()).toEqual([...got.keys()].sort())
    const [twice, once] = await recordingScope(() =>
      vfs.batchRead([at('/a/big'), at('/a/big')], data.length),
    )
    expect(twice).toEqual(new Map([['/a/big', data]]))
    expect(once.map((r) => r.path)).toEqual(['/a/big'])
  })

  it('fetches the rows of a batch read a run at a time', async () => {
    // The rows a query answers live beside the files built from them, so a
    // query asks for the rows of at most READ_RUN_BYTES of files: three files
    // of 100 KiB come in two row queries, and a file longer than a run comes
    // alone in its own.
    const files = new Map<string, Uint8Array>()
    for (let i = 0; i < 3; i++) files.set(`/r${String(i)}`, new Uint8Array(100 * 1024).fill(i + 1))
    files.set('/long', new Uint8Array(READ_RUN_BYTES + 1).fill(76))
    for (const [key, body] of files) await ops(vfs).write(at(key), body)
    const query = vi.spyOn(vfs.client, 'query')
    expect(await vfs.batchRead([...files.keys()].map(at), 1 << 20)).toEqual(files)
    expect(query.mock.calls.filter(([sql]) => sql.includes('FROM fs_data')).length).toBe(3)
  })

  it('keeps an inode two paths of a batch read reach once', async () => {
    // Two paths can reach one inode (a file moved between the folders'
    // lookups, or a spec keyed by another path, as here), each with the size
    // it saw then; the first is kept and the later one is left for its own
    // read, so neither is answered with the size the other saw.
    await ops(vfs).mkdir(at('/a'))
    await ops(vfs).write(at('/a/f'), enc.encode('ffffff'))
    const alias = PathSpec.fromStrPath('/b/f', 'a/f')
    const [got, records] = await recordingScope(() => vfs.batchRead([at('/a/f'), alias], 64))
    expect(got).toEqual(new Map([['/a/f', enc.encode('ffffff')]]))
    expect(records.map((r) => r.path)).toEqual(['/a/f'])
  })

  it('fetches no row of a batch read past the size it kept', async () => {
    // The rows come in a query after the sizes were checked, so a file that
    // grew between them is fetched only as far as the size the batch kept it
    // at: here its inode answers one byte past a row of a file that is three
    // rows long now, so only its first two rows come. Those rows carry the size
    // it has now, so it is then left for its own read.
    await ops(vfs).write(at('/g'), new Uint8Array(DEFAULT_CHUNK_SIZE * 3).fill(103))
    const query = vfs.client.query.bind(vfs.client)
    const fetched: SqlRow[] = []
    vi.spyOn(vfs.client, 'query').mockImplementation(async (sql, params) => {
      const rows = await query(sql, params)
      if (sql.includes('d.name IN'))
        return rows.map((r) => ({ ...r, size: DEFAULT_CHUNK_SIZE + 1 }))
      if (sql.includes('FROM fs_data')) fetched.push(...rows)
      return rows
    })
    const got = await vfs.batchRead([at('/g')], DEFAULT_CHUNK_SIZE * 3)
    expect(got).toEqual(new Map())
    expect(fetched.map((r) => Number(r.chunk_index)).sort()).toEqual([0, 1])
  })

  it('leaves out a file of a batch read written between its queries', async () => {
    // A truncate or an unlink that lands after the sizes were checked and
    // before the rows come would leave a file padded with zeros to the size
    // the batch saw; each row carries the size its file has as it is read, so
    // a file whose rows carry another size, or that has none, is left for its
    // own read, and an untouched one still comes.
    await ops(vfs).write(at('/t'), enc.encode('ab'))
    await ops(vfs).write(at('/u'), enc.encode('uu'))
    await ops(vfs).write(at('/k'), enc.encode('kk'))
    const query = vfs.client.query.bind(vfs.client)
    let landed = false
    vi.spyOn(vfs.client, 'query').mockImplementation(async (sql, params) => {
      if (sql.includes('chunk_index <=') && !landed) {
        landed = true
        await ops(vfs).truncate(at('/t'), 1)
        await ops(vfs).unlink(at('/u'))
      }
      return query(sql, params)
    })
    const got = await vfs.batchRead([at('/t'), at('/u'), at('/k')], 64)
    expect(landed).toBe(true)
    expect(got).toEqual(new Map([['/k', enc.encode('kk')]]))
  })

  it('keeps the files of a batch read that fit its room', async () => {
    // A file that would take the batch past its room is left out before its
    // rows are asked for, and a smaller one after it still fits.
    for (const [key, size] of [
      ['/f', 16],
      ['/g', 16],
      ['/h', 4],
    ] as const) {
      await ops(vfs).write(at(key), new Uint8Array(size))
    }
    const files = ['/f', '/g', '/h'].map(at)
    expect([...(await vfs.batchRead(files, 64, [], 20)).keys()].sort()).toEqual(['/f', '/h'])
    expect((await vfs.batchRead(files, 64, [], -1)).size).toBe(0)
    expect((await vfs.batchRead(files, 64)).size).toBe(3)
  })

  it('declines a subtree over the listing limit and never returns a partial tree', async () => {
    await ops(vfs).mkdir(at('/folder'))
    await ops(vfs).write(at('/folder/a'), enc.encode('a'))
    await ops(vfs).write(at('/folder/b'), enc.encode('b'))
    expect(await vfs.readTree(at('/folder'), { limit: 1 })).toBeNull()
    const tree = await vfs.readTree(at('/folder'), { limit: 2 })
    expect(Array.from(tree?.keys() ?? [])).toEqual(['a', 'b'])
  })

  // The walk lists a declined subtree a level at a time, so the decline reads
  // none of its rows first: it counts the subtree, a batch of folders a turn.
  it('declines a subtree past the limit before reading its rows', async () => {
    await ops(vfs).mkdir(at('/folder'))
    await ops(vfs).mkdir(at('/folder/sub'))
    for (const name of ['a', 'b', 'sub/c', 'sub/d'])
      await ops(vfs).write(at(`/folder/${name}`), enc.encode(name))
    const query = vi.spyOn(vfs.client, 'query')
    expect(await vfs.readTree(at('/folder'), { limit: 4 })).toBeNull()
    const asked = query.mock.calls.map(([sql]) => sql)
    expect(asked.some((sql) => sql.includes('SELECT COUNT(*) AS n FROM'))).toBe(true)
    expect(asked.some((sql) => sql.includes('SELECT d.parent_ino, d.name'))).toBe(false)
    query.mockClear()
    const tree = await vfs.readTree(at('/folder'), { limit: 5 })
    expect(Array.from(tree?.keys() ?? [])).toEqual(['a', 'b', 'sub', 'sub/c', 'sub/d'])
  })

  // More folders than the count just named: the batch grew since it was
  // counted, so the subtree is declined rather than read past the count.
  it('declines a subtree that grew between its count and its folders', async () => {
    await ops(vfs).mkdir(at('/grown'))
    await ops(vfs).mkdir(at('/grown/a'))
    await ops(vfs).mkdir(at('/grown/b'))
    const query = vfs.client.query.bind(vfs.client)
    vi.spyOn(vfs.client, 'query').mockImplementation((sql, params) =>
      sql.includes('SELECT COUNT(*) AS n FROM') ? Promise.resolve([{ n: 1 }]) : query(sql, params),
    )
    expect(await vfs.readTree(at('/grown'), { limit: 10 })).toBeNull()
  })

  it('retains denied file diagnostics and counts for files without matches in recursive grep', async () => {
    const ws = new Workspace({ '/work': vfs }, { mode: MountMode.WRITE })
    try {
      const seed = await ws.shell(
        'mkdir -p /work/d/sub && echo none >/work/d/a && echo Needle >/work/d/sub/b',
      )
      expect(seed.exitCode).toBe(0)
      const first = await ws.shell('grep -rinF needle /work/d')
      expect([first.stdoutText, first.exitCode]).toEqual(['/work/d/sub/b:1:Needle\n', 0])
      const absent = await ws.shell('grep -rlF absent /work/d')
      expect([absent.stdoutText, absent.exitCode]).toEqual(['', 1])
      const counts = await ws.shell('grep -ricF needle /work/d')
      expect(counts.stdoutText).toBe('/work/d/a:0\n/work/d/sub/b:1\n')
      ws.createSession('agent', {
        profile: SessionProfile({
          commands: {
            '*': ['allow', { decision: 'deny', reason: 'sealed', paths: ['/work/d/a'] }],
          },
        }),
      })
      const refused = await ws.shell('grep -rilF needle /work/d', { sessionId: 'agent' })
      expect([refused.stdoutText, refused.exitCode]).toEqual(['/work/d/sub/b\n', 2])
      expect(refused.stderrText).toContain('/work/d/a: Permission denied')
    } finally {
      await ws.close()
    }
  })

  it('groups folded alternatives up to the SQLite bind limit', async () => {
    await ops(vfs).mkdir(at('/src'))
    await ops(vfs).write(at('/src/hit'), enc.encode('TERM12'))
    await ops(vfs).write(at('/outside'), enc.encode('TERM12'))
    for (const count of [13, 15, 16]) {
      const hits = await vfs.searchFiles(
        at('/src'),
        {
          texts: Array.from({ length: count }, (_, i) => 'term' + String(i).padStart(2, '0')),
          ignoreCase: true,
          wholeWord: false,
          shouldSearchFile: () => true,
          shouldEnterDirectory: () => true,
        },
        { inlineBytes: 100 },
      )
      if (count > 15 || driver.dialect !== SqlDialect.SQLITE) {
        expect(hits).toBeNull()
      } else {
        if (hits === null) throw new Error('SQLite declined grouped search')
        const rows = []
        for await (const h of hits) rows.push([h.path.virtual, h.content])
        expect(rows).toEqual([['/src/hit', enc.encode('TERM12')]])
      }
    }
  })

  it('keeps chunk-edge matches and UTF-16 files in SQLite search results', async () => {
    await ops(vfs).mkdir(at('/src'))
    for (const position of [1, 3, 5]) {
      await ops(vfs).write(
        at('/src/' + String(position)),
        enc.encode('.'.repeat(DEFAULT_CHUNK_SIZE - position) + 'ABCDEF'),
      )
    }
    await ops(vfs).write(at('/src/wide'), Buffer.from('\uFEFFABCDEF', 'utf16le'))
    await ops(vfs).write(at('/src/miss'), enc.encode('other'))
    await ops(vfs).write(at('/outside'), enc.encode('ABCDEF'))
    const scope = new PathSpec({ virtual: '/review/src/', directory: '/review', vfsPath: 'src/' })
    const flags = { wholeWord: false, ignoreCase: false }
    const hits = await vfs.filesContaining(scope, 'ABCDEF', flags)
    if (driver.dialect === SqlDialect.SQLITE) {
      expect(new Set(hits?.map((p) => p.virtual))).toEqual(
        new Set(['/review/src/1', '/review/src/3', '/review/src/5', '/review/src/wide']),
      )
    } else expect(hits).toBeNull()
    expect(await vfs.filesContaining(scope, 'é', flags)).toBeNull()
    expect(await vfs.filesContaining(scope, 'abcdef', { ...flags, ignoreCase: true })).toEqual(hits)
    expect(await vfs.filesContaining(scope, 'KIS', { ...flags, ignoreCase: true })).toBeNull()
  })

  it('appends across a chunk edge, and truncates down and back up as zeros', async () => {
    const head = new Uint8Array(DEFAULT_CHUNK_SIZE - 1).fill(97)
    await ops(vfs).write(at('/f'), head)
    await ops(vfs).append(at('/f'), enc.encode('xyz'))
    const grown = await bytes(vfs, '/f')
    expect(grown.length).toBe(DEFAULT_CHUNK_SIZE + 2)
    expect(dec.decode(grown.slice(-3))).toBe('xyz')
    await ops(vfs).truncate(at('/f'), 2)
    await ops(vfs).truncate(at('/f'), 5)
    expect(await bytes(vfs, '/f')).toEqual(new Uint8Array([97, 97, 0, 0, 0]))
    await vfs.truncate(at('/missing'), 3, true)
    expect(await vfs.exists(at('/missing'))).toBe(false)
  })

  it('lands a stream as it arrives', async () => {
    // eslint-disable-next-line @typescript-eslint/require-await
    async function* parts(): AsyncIterable<Uint8Array> {
      yield enc.encode('ab')
      yield enc.encode('cd')
    }
    await vfs.write(at('/s'), parts())
    expect(dec.decode(await bytes(vfs, '/s'))).toBe('abcd')
    await vfs.append(at('/s'), parts())
    expect(dec.decode(await bytes(vfs, '/s'))).toBe('abcdabcd')
  })

  // The inodes no entry names and the stage rows the database holds.
  async function stages(): Promise<[number[], string[]]> {
    const unnamed = await driver.query(
      'SELECT i.ino FROM fs_inode i WHERE i.ino <> 1 AND NOT EXISTS (SELECT 1 FROM fs_dentry d WHERE d.ino = i.ino)',
    )
    const rows = await driver.query("SELECT key FROM fs_config WHERE key LIKE 'stage:%'")
    return [unnamed.map((r) => Number(r.ino)), rows.map((r) => String(r.key))]
  }

  it('shows nothing of an atomic stream until it ends', async () => {
    // Past a block's worth of bytes the stream lands on a stage, and the file
    // keeps its old bytes until the stream has ended whole.
    await ops(vfs).write(at('/f'), enc.encode('old'))
    const big = new Uint8Array(FLUSH_BYTES + 5).fill(120)
    const seen: string[] = []
    async function* parts(): AsyncIterable<Uint8Array> {
      yield big
      seen.push(dec.decode(await bytes(vfs, '/f')))
      yield enc.encode('tail')
    }
    await vfs.write(at('/f'), parts(), undefined, undefined, true)
    expect(seen).toEqual(['old'])
    const landed = await bytes(vfs, '/f')
    expect(landed.byteLength).toBe(big.byteLength + 4)
    expect(dec.decode(landed.subarray(big.byteLength))).toBe('tail')
    expect((await ops(vfs).stat(at('/f'))).size).toBe(big.byteLength + 4)
    await vfs.write(at('/new'), streamed('made'), undefined, undefined, true)
    expect(dec.decode(await bytes(vfs, '/new'))).toBe('made')
    expect(await stages()).toEqual([[], []])
  })

  it('drops the stage of an atomic stream that fails', async () => {
    await ops(vfs).write(at('/f'), enc.encode('old'))
    // eslint-disable-next-line @typescript-eslint/require-await
    async function* parts(): AsyncIterable<Uint8Array> {
      yield new Uint8Array(FLUSH_BYTES + 1)
      throw new Error('the source failed')
    }
    await expect(vfs.write(at('/f'), parts(), undefined, undefined, true)).rejects.toThrow(
      'the source failed',
    )
    expect(dec.decode(await bytes(vfs, '/f'))).toBe('old')
    expect(await stages()).toEqual([[], []])
  })

  it('lands an atomic stream over what took the name, never over a directory', async () => {
    await ops(vfs).write(at('/f'), enc.encode('old'))
    async function* theirs(): AsyncIterable<Uint8Array> {
      yield enc.encode('mine')
      await vfs.unlink(at('/f'))
      await ops(vfs).write(at('/f'), enc.encode('theirs'))
    }
    await vfs.write(at('/f'), theirs(), undefined, undefined, true)
    expect(dec.decode(await bytes(vfs, '/f'))).toBe('mine')
    expect(await stages()).toEqual([[], []])
    async function* folder(): AsyncIterable<Uint8Array> {
      yield enc.encode('mine')
      await vfs.unlink(at('/f'))
      await vfs.mkdir(at('/f'))
    }
    await expect(vfs.write(at('/f'), folder(), undefined, undefined, true)).rejects.toMatchObject({
      code: 'EISDIR',
    })
    expect((await ops(vfs).stat(at('/f'))).type).toBe(FileType.DIRECTORY)
    expect(await stages()).toEqual([[], []])
  })

  it('drops the stages a crash left an hour idle with the next atomic write', async () => {
    // Idle on the host's clock: a younger stage, maybe another writer's,
    // stays, even after a file stamped far ahead moved the times files are given.
    await ops(vfs).write(at('/ahead'), enc.encode('x'))
    const [ahead] = await driver.query("SELECT ino FROM fs_dentry WHERE name = 'ahead'")
    await driver.batch([
      {
        sql: 'UPDATE fs_inode SET mtime = ? WHERE ino = ?',
        params: [4102444800, Number(ahead?.ino)],
      },
    ])
    await ops(vfs).write(at('/ahead'), enc.encode('y'))
    const now = Math.floor(Date.now() / 1000)
    const left: number[] = []
    for (const [n, idle] of [3600, 10].entries()) {
      const [row] = await driver.query(
        'INSERT INTO fs_inode (mode, size, mtime, mtime_nsec) VALUES (?, 0, 0, 0) RETURNING ino',
        [FILE],
      )
      const ino = Number(row?.ino)
      left.push(ino)
      await driver.batch([
        {
          sql: 'INSERT INTO fs_data (ino, chunk_index, data) VALUES (?, 0, ?)',
          params: [ino, enc.encode('partial')],
        },
        {
          sql: 'INSERT INTO fs_config (key, value) VALUES (?, ?)',
          params: [`stage:${String(ino)}`, `${String(now - idle)} left${String(n)}`],
        },
      ])
    }
    await vfs.write(at('/f'), streamed('new'), undefined, undefined, true)
    expect(dec.decode(await bytes(vfs, '/f'))).toBe('new')
    expect(await stages()).toEqual([[left[1]], [`stage:${String(left[1])}`]])
    const data = await driver.query('SELECT ino FROM fs_data WHERE ino IN (?, ?)', left)
    expect(data.map((r) => Number(r.ino))).toEqual([left[1]])
  })

  it('keeps a stage whose writer landed a block since the sweep read it', async () => {
    // The sweep drops a stage only while its row holds what the sweep read.
    const [row] = await driver.query(
      'INSERT INTO fs_inode (mode, size, mtime, mtime_nsec) VALUES (?, 0, 0, 0) RETURNING ino',
      [FILE],
    )
    const ino = Number(row?.ino)
    const old = Math.floor(Date.now() / 1000) - 3600
    await driver.batch([
      {
        sql: 'INSERT INTO fs_config (key, value) VALUES (?, ?)',
        params: [`stage:${String(ino)}`, `${String(old)} theirs`],
      },
    ])
    racing(driver, [
      `UPDATE fs_config SET value = '${String(old + 3600)} theirs' WHERE key = 'stage:${String(ino)}'`,
    ])
    await vfs.write(at('/f'), streamed('new'), undefined, undefined, true)
    expect(dec.decode(await bytes(vfs, '/f'))).toBe('new')
    expect(await stages()).toEqual([[ino], [`stage:${String(ino)}`]])
  })

  it('fails a stream whose stage a sweep dropped, leaving none of its bytes', async () => {
    // At its next block (EIO), rather than land them where nothing will name them.
    await ops(vfs).write(at('/f'), enc.encode('old'))
    async function* parts(): AsyncIterable<Uint8Array> {
      yield new Uint8Array(FLUSH_BYTES + 1).fill(120)
      const [row] = await driver.query("SELECT key FROM fs_config WHERE key LIKE 'stage:%'")
      const ino = Number(String(row?.key).split(':')[1])
      await driver.batch([
        { sql: "DELETE FROM fs_config WHERE key LIKE 'stage:%'" },
        { sql: `DELETE FROM fs_data WHERE ino = ${String(ino)}` },
        { sql: `DELETE FROM fs_inode WHERE ino = ${String(ino)}` },
      ])
      yield new Uint8Array(FLUSH_BYTES + 1).fill(121)
    }
    await expect(vfs.write(at('/f'), parts(), undefined, undefined, true)).rejects.toMatchObject({
      code: 'EIO',
    })
    expect(dec.decode(await bytes(vfs, '/f'))).toBe('old')
    expect(await stages()).toEqual([[], []])
    expect(
      await driver.query('SELECT ino FROM fs_data WHERE ino NOT IN (SELECT ino FROM fs_inode)'),
    ).toEqual([])
  })

  it('drops a stage that was not handed back at once', async () => {
    // Its row lost on the way, rather than wait an hour for the sweep.
    const query = driver.query.bind(driver)
    let lost = false
    driver.query = async (sql, params) => {
      if (!lost && sql.startsWith('SELECT key FROM fs_config WHERE key LIKE')) {
        lost = true
        throw new Error('the answer was lost')
      }
      return query(sql, params)
    }
    await expect(vfs.write(at('/f'), streamed('new'), undefined, undefined, true)).rejects.toThrow(
      'the answer was lost',
    )
    driver.query = query
    expect(await stages()).toEqual([[], []])
  })

  it('fails a read whose file went in the middle, and reads a hole as zeros', async () => {
    // Removed or replaced whole, rather than read the rest as zeros.
    const body = new Uint8Array(2 * FLUSH_BYTES + 7).fill(7)
    for (const gone of ['rm', 'replace']) {
      await ops(vfs).write(at('/f'), body)
      const source = (vfs.read(at('/f')) as AsyncIterable<Uint8Array>)[Symbol.asyncIterator]()
      const first = (await source.next()).value as Uint8Array
      expect(Buffer.from(first).equals(Buffer.from(body.subarray(0, first.byteLength)))).toBe(true)
      if (gone === 'rm') await vfs.unlink(at('/f'))
      else await vfs.write(at('/f'), streamed('new'), undefined, undefined, true)
      const rest = async (): Promise<void> => {
        for (let next = await source.next(); next.done !== true; next = await source.next());
      }
      await expect(rest()).rejects.toMatchObject({ code: 'EIO' })
    }
    await ops(vfs).write(at('/f'), new Uint8Array())
    await vfs.truncate(at('/f'), 3 * DEFAULT_CHUNK_SIZE)
    expect(await bytes(vfs, '/f')).toEqual(new Uint8Array(3 * DEFAULT_CHUNK_SIZE))
    expect(await bytes(vfs, '/f', DEFAULT_CHUNK_SIZE, DEFAULT_CHUNK_SIZE)).toEqual(
      new Uint8Array(DEFAULT_CHUNK_SIZE),
    )
  })

  it('moves a tree with one entry and removes it whole', async () => {
    const inodes = async (): Promise<number> =>
      Number((await driver.query('SELECT COUNT(*) AS n FROM fs_inode'))[0]?.n)
    const before = await inodes()
    await ops(vfs).mkdir(at('/a/b'), true)
    await ops(vfs).write(at('/a/b/f'), enc.encode('hi'))
    await ops(vfs).rename(at('/a'), at('/z'))
    expect(dec.decode(await bytes(vfs, '/z/b/f'))).toBe('hi')
    expect(await vfs.exists(at('/a'))).toBe(false)
    await expect(ops(vfs).rename(at('/z'), at('/z/b/in'))).rejects.toThrow()
    await vfs.rmR(at('/z'))
    expect(await ops(vfs).readdir(at('/'))).toEqual([])
    expect(await inodes()).toBe(before)
  })

  it('copies inside the database and keeps the source', async () => {
    await ops(vfs).write(at('/src'), enc.encode('copied'))
    await vfs.copy(at('/src'), at('/dst'))
    expect(dec.decode(await bytes(vfs, '/dst'))).toBe('copied')
    expect(dec.decode(await bytes(vfs, '/src'))).toBe('copied')
  })

  it('walks a path deeper than one query joins', async () => {
    const deep = `/${Array.from({ length: 40 }, (_, i) => `d${String(i)}`).join('/')}`
    await vfs.mkdir(at(deep), true)
    await ops(vfs).write(at(`${deep}/f`), enc.encode('deep'))
    expect(dec.decode(await bytes(vfs, `${deep}/f`))).toBe('deep')
    expect((await ops(vfs).stat(at(deep))).type).toBe(FileType.DIRECTORY)
    expect(await vfs.exists(at(`${deep}/nope/f`))).toBe(false)
  })

  it.each([19, 20, 31, 32, 96])(
    'makes, writes, reads, moves, copies and removes %i names deep',
    async (depth) => {
      const dir = `/${Array.from({ length: depth - 1 }, (_, i) => `d${String(i)}`).join('/')}`
      await vfs.mkdir(at(`${dir}/g`), true)
      await ops(vfs).write(at(`${dir}/f`), enc.encode('deep'))
      expect(dec.decode(await bytes(vfs, `${dir}/f`))).toBe('deep')
      expect((await ops(vfs).stat(at(`${dir}/g`))).type).toBe(FileType.DIRECTORY)
      await ops(vfs).rename(at(`${dir}/f`), at(`${dir}/h`))
      expect(dec.decode(await bytes(vfs, `${dir}/h`))).toBe('deep')
      await vfs.copy(at(`${dir}/h`), at(`${dir}/c`))
      expect(dec.decode(await bytes(vfs, `${dir}/c`))).toBe('deep')
      await vfs.unlink(at(`${dir}/h`))
      expect(await vfs.exists(at(`${dir}/h`))).toBe(false)
      expect(await ops(vfs).readdir(at(dir))).toEqual([`${dir}/c`, `${dir}/g`])
      await vfs.rmR(at('/d0'))
      expect(await ops(vfs).readdir(at('/'))).toEqual([])
    },
  )

  it('refuses a move onto a directory written into since its check, stranding nothing', async () => {
    await vfs.mkdir(at('/src'))
    await vfs.mkdir(at('/dst'))
    racing(driver, [
      `INSERT INTO fs_inode (ino, mode, size, mtime) VALUES (1000, ${String(FILE)}, 0, 0)`,
      `INSERT INTO fs_dentry (name, parent_ino, ino) SELECT 'new', ino, 1000 FROM fs_dentry WHERE parent_ino = ${String(top)} AND name = 'dst'`,
    ])
    await expect(vfs.rename(at('/src'), at('/dst'))).rejects.toMatchObject({ code: 'ENOTEMPTY' })
    expect(await vfs.exists(at('/dst/new'))).toBe(true)
    expect(await vfs.exists(at('/src'))).toBe(true)
  })

  it('fails a write whose directory went since its lookup, stranding nothing', async () => {
    await vfs.mkdir(at('/d'))
    racing(driver, [
      `DELETE FROM fs_inode WHERE ino IN (SELECT ino FROM fs_dentry WHERE parent_ino = ${String(top)} AND name = 'd')`,
      `DELETE FROM fs_dentry WHERE parent_ino = ${String(top)} AND name = 'd'`,
    ])
    await expect(ops(vfs).write(at('/d/f'), enc.encode('x'))).rejects.toThrow()
    expect(await driver.query(`SELECT ino FROM fs_inode WHERE ino > ${String(top)}`)).toEqual([])
  })

  it('lands an append another mount raced at the end that one left', async () => {
    await ops(vfs).write(at('/f'), enc.encode('a'))
    const other = new SqlVFS({ driver, root: vfs.client.root })
    racing(driver, () => ops(other).append(at('/f'), enc.encode('b')))
    await ops(vfs).append(at('/f'), enc.encode('c'))
    expect(dec.decode(await bytes(vfs, '/f'))).toBe('abc')
  })

  it('keeps a file another writer moved while an unlink of its old name ran', async () => {
    await ops(vfs).write(at('/a'), enc.encode('kept'))
    racing(driver, [
      `UPDATE fs_dentry SET name = 'b' WHERE parent_ino = ${String(top)} AND name = 'a'`,
    ])
    await vfs.unlink(at('/a'))
    expect(dec.decode(await bytes(vfs, '/b'))).toBe('kept')
  })

  it('retries an append on its own file, not on what now stands at its path', async () => {
    await ops(vfs).write(at('/f'), enc.encode('a'))
    racing(driver, [
      `UPDATE fs_dentry SET name = 'g' WHERE parent_ino = ${String(top)} AND name = 'f'`,
      `UPDATE fs_inode SET mtime = mtime + 1 WHERE ino = (SELECT ino FROM fs_dentry WHERE parent_ino = ${String(top)} AND name = 'g')`,
      `INSERT INTO fs_inode (ino, mode, size, mtime) VALUES (1000, ${String(DIR)}, 0, 0)`,
      `INSERT INTO fs_dentry (name, parent_ino, ino) VALUES ('f', ${String(top)}, 1000)`,
    ])
    await ops(vfs).append(at('/f'), enc.encode('c'))
    expect(dec.decode(await bytes(vfs, '/g'))).toBe('ac')
    expect((await ops(vfs).stat(at('/f'))).type).toBe(FileType.DIRECTORY)
  })

  it('restores into fresh inode numbers, past every one an op could hold', async () => {
    const deep = `/${Array.from({ length: 40 }, (_, i) => `d${String(i)}`).join('/')}`
    await vfs.mkdir(at(deep), true)
    await ops(vfs).write(at(`${deep}/f`), enc.encode('x'))
    const inos = async (): Promise<number[]> =>
      (await driver.query(`SELECT ino FROM fs_inode WHERE ino > ${String(top)}`)).map((r) =>
        Number(r.ino),
      )
    const before = Math.max(...(await inos()))
    await vfs.loadState(await vfs.getState())
    expect(Math.min(...(await inos()))).toBeGreaterThan(before)
    expect(dec.decode(await bytes(vfs, `${deep}/f`))).toBe('x')
    await ops(vfs).write(at('/later'), enc.encode('y'))
    expect(dec.decode(await bytes(vfs, '/later'))).toBe('y')
  })

  it("counts a folder's subfolders and dates its changes", async () => {
    const old = '2000-01-01T00:00:00Z'
    await ops(vfs).mkdir(at('/d'))
    await ops(vfs).mkdir(at('/d/s'))
    await ops(vfs).write(at('/d/f'), enc.encode('x'))
    expect([
      (await ops(vfs).stat(at('/d'))).nlink,
      (await ops(vfs).stat(at('/d/f'))).nlink,
    ]).toEqual([3, 1])
    const listed = await vfs.readdir(at('/d'))
    expect(Object.fromEntries(listed.map((e) => [e.name, e.nlink]))).toEqual({ f: 1, s: 2 })
    expect((await vfs.readTree(at('/')))?.get('d')?.nlink).toBe(3)
    for (const change of [
      () => ops(vfs).write(at('/d/g'), enc.encode('y')),
      () => ops(vfs).unlink(at('/d/g')),
      () => ops(vfs).rename(at('/d/f'), at('/d/h')),
      () => ops(vfs).rmdir(at('/d/s')),
    ]) {
      await vfs.setattr(at('/d'), { mtime: old })
      await change()
      expect((await ops(vfs).stat(at('/d'))).modified).not.toBe(old)
    }
    expect((await ops(vfs).stat(at('/d'))).nlink).toBe(2)
  })

  it('keeps the mtime and leaves the rest to the namespace', async () => {
    await ops(vfs).write(at('/f'), enc.encode('x'))
    const rest = await vfs.setattr(at('/f'), {
      mode: 0o600,
      uid: 7,
      atime: '2025-01-02T03:04:05Z',
      mtime: '2025-08-13T10:00:00.123456789Z',
    })
    expect(rest).toEqual({ mode: 0o600, uid: 7, atime: '2025-01-02T03:04:05Z' })
    expect((await ops(vfs).stat(at('/f'))).modified).toBe('2025-08-13T10:00:00.123456Z')
    await vfs.setattr(at('/f'), { mtime: '2025-08-13T10:00:00' })
    expect((await ops(vfs).stat(at('/f'))).modified).toBe('2025-08-13T10:00:00Z')
  })
}

it('finds more files than a remote service allows one walk', async () => {
  const ws = new Workspace({ '/work': new SqlVFS() }, { mode: MountMode.WRITE })
  try {
    const seeded = await ws.shell('mkdir /work/d && touch /work/d/f{1..1001}')
    expect(seeded.exitCode).toBe(0)
    const found = await ws.shell('find /work/d -type f | wc -l')
    expect([found.stdoutText.trim(), found.stderrText, found.exitCode]).toEqual(['1001', '', 0])
  } finally {
    await ws.close()
  }
})

it('resolves a replaced SQLite search scope in the same snapshot as its hits', async () => {
  const vfs = new SqlVFS({ root: '/mount/nested' })
  try {
    await ops(vfs).mkdir(at('/src'))
    const query = vfs.client.query.bind(vfs.client)
    const spy = vi.spyOn(vfs.client, 'query').mockImplementation(async (sql, params) => {
      if (sql.includes('FROM fs_data b')) {
        await ops(vfs).rename(at('/src'), at('/moved'))
        await ops(vfs).mkdir(at('/src'))
        await ops(vfs).write(at('/moved/new'), enc.encode('other'))
        await ops(vfs).write(at('/src/current'), enc.encode('match'))
      }
      return query(sql, params)
    })
    const flags = { ignoreCase: false, wholeWord: false }
    const hits = await vfs.searchFiles(
      at('/src'),
      {
        ...flags,
        texts: ['match', 'other'],
        shouldSearchFile: () => true,
        shouldEnterDirectory: () => true,
      },
      { inlineBytes: 100 },
    )
    spy.mockRestore()
    if (hits === null) throw new Error('SQLite declined grouped search')
    const rows = []
    for await (const h of hits) rows.push([h.path.virtual, h.content])
    expect(rows).toEqual([['/src/current', enc.encode('match')]])
    for (const scope of ['/missing', '/src/current']) {
      expect(await vfs.filesContaining(at(scope), 'match', flags)).toBeNull()
    }
  } finally {
    await vfs.close()
  }
})

it('groups SQL literals and replays complete small hits without a second walk', async () => {
  const vfs = new SqlVFS()
  const ws = new Workspace({ '/work': vfs }, { mode: MountMode.WRITE })
  try {
    await ops(vfs).write(at('/a'), enc.encode('transcript'))
    await ops(vfs).write(at('/b'), enc.encode('RECONCILIATION'))
    await ops(vfs).write(at('/c'), enc.encode('other'))
    const queries = vi.spyOn(vfs.client, 'query')
    const tree = vi.spyOn(vfs, 'readTree')
    const read = vi.spyOn(vfs, 'read')
    const result = await ws.shell("rg -il 'transcript|reconciliation' /work")
    expect([result.exitCode, result.stdoutText, result.stderrText]).toEqual([
      0,
      '/work/a\n/work/b\n',
      '',
    ])
    expect(queries.mock.calls.filter(([sql]) => sql.includes('WITH RECURSIVE scope'))).toHaveLength(
      1,
    )
    expect(tree).not.toHaveBeenCalled()
    expect(read).not.toHaveBeenCalled()
    await ops(vfs).mkdir(at('/.git'))
    await ops(vfs).write(at('/.gitignore'), enc.encode('a\n'))
    expect((await ws.shell("rg -il 'transcript|reconciliation' /work")).stdoutText).toBe(
      '/work/b\n',
    )
  } finally {
    await ws.close()
  }
})

it('applies the SQLite size limit before the grouped candidate cap', async () => {
  const vfs = new SqlVFS()
  try {
    await vfs.batchWrite(
      Array.from(
        { length: 65 },
        (_, i) => [at('/large' + String(i)), enc.encode('needle!')] as const,
      ),
    )
    await ops(vfs).write(at('/equal'), enc.encode('needle'))
    await ops(vfs).write(at('/.rgignore'), enc.encode('ignored\n'))
    const hits = await vfs.searchFiles(
      at('/'),
      {
        texts: ['needle'],
        wholeWord: false,
        ignoreCase: false,
        maxFilesize: 6,
        shouldSearchFile: () => true,
        shouldEnterDirectory: () => true,
      },
      { inlineBytes: 14 },
    )
    if (hits === null) throw new Error('SQLite declined grouped search')
    const rows = new Map<string, Uint8Array | undefined>()
    for await (const hit of hits) rows.set(hit.path.virtual, hit.content)
    expect(rows).toEqual(
      new Map([
        ['/equal', enc.encode('needle')],
        ['/.rgignore', enc.encode('ignored\n')],
      ]),
    )
  } finally {
    await vfs.close()
  }
})

// The store's one query scans every row under the scope, so it names the
// excluded b.log and hands back its body; grep and rg still leave the file
// out, and nothing reads it again.
it('leaves the grouped answer for an excluded file unused', async () => {
  const vfs = new SqlVFS()
  const ws = new Workspace(
    { '/work': [vfs, MountMode.WRITE, { '@all': new Limit({ exclude: ['*.log'] }) }] },
    { mode: MountMode.WRITE },
  )
  try {
    await ops(vfs).write(at('/a.txt'), enc.encode('needle\n'))
    await ops(vfs).write(at('/b.log'), enc.encode('needle\n'))
    for (const line of ['grep -r needle /work', 'rg needle /work']) {
      const queries = vi.spyOn(vfs.client, 'query')
      const read = vi.spyOn(vfs, 'read')
      const result = await ws.shell(line)
      expect([result.exitCode, result.stdoutText, result.stderrText]).toEqual([
        0,
        '/work/a.txt:needle\n',
        '',
      ])
      const searches = queries.mock.calls.filter(([sql]) => sql.includes('WITH RECURSIVE scope'))
      expect(searches).toHaveLength(1)
      expect(read).not.toHaveBeenCalled()
      queries.mockRestore()
      read.mockRestore()
      const [sql, params] = searches[0] ?? []
      if (sql === undefined) throw new Error('no grouped search')
      const rows = await vfs.client.query(sql, params)
      expect(new Set(rows.map((row) => String(row.rel)))).toEqual(new Set(['a.txt', 'b.log']))
    }
  } finally {
    await ws.close()
  }
})

it('bounds inline SQLite search bytes without dropping paths or splitting files', async () => {
  const vfs = new SqlVFS()
  try {
    const bytes = enc.encode('.'.repeat(DEFAULT_CHUNK_SIZE - 3) + 'ABCDEF')
    await ops(vfs).write(at('/a'), bytes)
    await ops(vfs).write(at('/b'), enc.encode('second'))
    const search = (inlineBytes: number, texts = ['ABCDEF', 'second']) =>
      vfs.searchFiles(
        at('/'),
        {
          texts,
          ignoreCase: false,
          wholeWord: false,
          shouldSearchFile: () => true,
          shouldEnterDirectory: () => true,
        },
        { inlineBytes },
      )
    const all = await search(2 * DEFAULT_CHUNK_SIZE)
    const rows = []
    if (all === null) throw new Error('SQLite declined grouped search')
    for await (const hit of all) rows.push(hit)
    expect(rows.find((r) => r.path.virtual === '/a')?.content).toEqual(bytes)
    const none = await search(0)
    const names = []
    if (none === null) throw new Error('SQLite declined paths without bytes')
    for await (const hit of none) {
      expect(hit.content).toBeUndefined()
      expect(hit.stat).toEqual(await vfs.stat(hit.path))
      names.push(hit.path.virtual)
    }
    expect(names.sort()).toEqual(['/a', '/b'])
    const single = await search(200, ['second'])
    if (single === null) throw new Error('SQLite declined a single text')
    const found = []
    for await (const hit of single) found.push([hit.path.virtual, hit.content])
    expect(found).toEqual([['/b', enc.encode('second')]])
    expect(await search(200, ['other', 'é'])).toBeNull()
    expect(
      await search(
        200,
        Array.from({ length: 20 }, (_, i) => String(i)),
      ),
    ).toBeNull()
    await vfs.batchWrite(
      Array.from(
        { length: 80 },
        (_, i) => [at('/file' + String(i)), enc.encode('second')] as const,
      ),
    )
    expect(await search(200)).toBeNull()
  } finally {
    await vfs.close()
  }
})

it('finds a short quiet match behind a one-file walk limit', async () => {
  const vfs = new SqlVFS()
  vfs.walkLimit = 1
  const ws = new Workspace({ '/work': vfs }, { mode: MountMode.WRITE })
  try {
    await ops(vfs).write(at('/a'), enc.encode('other'))
    await ops(vfs).write(at('/b'), enc.encode('Z'))
    const result = await ws.shell('grep -rqF Z /work')
    expect([result.exitCode, result.stdoutText, result.stderrText]).toEqual([0, '', ''])
  } finally {
    await ws.close()
  }
})

it('asks once with locale-aware word boundaries after a grouped decline', async () => {
  const vfs = new SqlVFS()
  const ws = new Workspace({ '/work': vfs }, { mode: MountMode.WRITE })
  try {
    await ops(vfs).write(at('/file'), enc.encode('needle\nneedleſ\n'))
    vi.spyOn(vfs, 'searchFiles').mockResolvedValue(null)
    const candidates = vi.spyOn(vfs, 'filesContaining').mockResolvedValue(null)
    const result = await ws.shell('grep -rlF needle /work')
    expect([result.stdoutText, result.exitCode]).toEqual(['/work/file\n', 0])
    expect(candidates).toHaveBeenCalledTimes(1)
    candidates.mockClear()
    expect((await ws.shell('grep -rqF n /work')).exitCode).toBe(0)
    expect(candidates).toHaveBeenCalledTimes(1)
    candidates.mockClear()
    const byte = await ws.shell('LC_ALL=C grep -rwF needle /work')
    expect([byte.exitCode, byte.stdoutText]).toEqual([0, '/work/file:needle\n/work/file:needleſ\n'])
    expect(candidates.mock.calls.map(([, , flags]) => flags.wholeWord)).toEqual([false])
    candidates.mockClear()
    const word = await ws.shell('LC_ALL=C.UTF-8 grep -rwF needle /work')
    expect([word.exitCode, word.stdoutText]).toEqual([0, '/work/file:needle\n'])
    expect(candidates.mock.calls.map(([, , flags]) => flags.wholeWord)).toEqual([true])
  } finally {
    await ws.close()
  }
})

it.each(['UTF-16le', 'UTF-16be'])('keeps folded candidates in a %s database', async (encoding) => {
  const driver = new SqliteDriver()
  try {
    await driver.query(`PRAGMA encoding = '${encoding}'`)
    const vfs = new SqlVFS({ driver })
    await ops(vfs).mkdir(at('/sub'))
    await ops(vfs).write(at('/sub/file'), enc.encode('NEEDLE!'))
    expect((await driver.query('PRAGMA encoding'))[0]?.encoding).toBe(encoding)
    const hits = await vfs.filesContaining(at('/'), 'needle', {
      wholeWord: false,
      ignoreCase: true,
    })
    expect(hits?.map((p) => [p.virtual, p.directory])).toEqual([
      ['/sub/file', at('/sub/file').directory],
    ])
  } finally {
    await driver.close()
  }
})

describe('SqlVFS over SQLite', () => {
  behaves(() => {
    const driver = new SqliteDriver()
    return Promise.resolve({ vfs: new SqlVFS({ driver }), driver })
  })
})

describe('SqlVFS on a folder of its database', () => {
  behaves(async () => {
    const driver = new SqliteDriver()
    await ops(new SqlVFS({ driver })).write(at('/beside'), enc.encode('kept'))
    return { vfs: new SqlVFS({ driver, root: '/a/b' }), driver }
  })
})

// A node:sqlite connection, whose limits a caller may lower from Node 24.15 on.
interface Limited {
  readonly limits: Record<string, number>
}
const probe = new DatabaseSync(':memory:')
const LOWERS_LIMITS = 'limits' in probe
probe.close()

// D1 and Durable Objects run SQLite with these limits lowered to 100.
describe.skipIf(!LOWERS_LIMITS)("SqlVFS over SQLite at workerd's limits", () => {
  behaves(async () => {
    const driver = new SqliteDriver()
    const db = await (driver as unknown as { open(): Promise<Limited> }).open()
    for (const limit of ['column', 'exprDepth', 'variableNumber']) db.limits[limit] = 100
    return { vfs: new SqlVFS({ driver }), driver }
  })
})

describe.skipIf(POSTGRES_URL === undefined)('SqlVFS over Postgres', () => {
  behaves(async () => {
    const driver = new PostgresSqlDriver(POSTGRES_URL ?? '')
    for (const table of ['fs_data', 'fs_dentry', 'fs_inode', 'fs_config']) {
      await driver.query(`DROP TABLE IF EXISTS ${table}`)
    }
    const vfs = new SqlVFS({ driver })
    // The borrowed driver closes with the suite's mount.
    const close = vfs.close.bind(vfs)
    vfs.close = async () => {
      await close()
      await driver.close()
    }
    return { vfs, driver }
  })
})

describe.skipIf(POSTGRES_URL === undefined)('SqlVFS on a folder of a Postgres database', () => {
  behaves(async () => {
    const driver = new PostgresSqlDriver(POSTGRES_URL ?? '')
    for (const table of ['fs_data', 'fs_dentry', 'fs_inode', 'fs_config']) {
      await driver.query(`DROP TABLE IF EXISTS ${table}`)
    }
    await ops(new SqlVFS({ driver })).write(at('/beside'), enc.encode('kept'))
    const vfs = new SqlVFS({ driver, root: '/a/b' })
    const close = vfs.close.bind(vfs)
    vfs.close = async () => {
      await close()
      await driver.close()
    }
    return { vfs, driver }
  })
})

const SEARCHES = [
  'git grep -n needle',
  'git grep -in needle',
  'git grep -c needle',
  'git grep -l needle',
  'git grep -L needle',
  'git grep -vn needle -- b.txt',
  "git grep -n 'nee[d]le'",
  'git grep -n -e alpha -e beta',
  'git grep -n absent',
  'git grep -n needle -- src',
  'git grep -qi needle -- d src; echo quiet=$?',
  'git grep -in needle -- d src',
  "ast-grep run -p 'needle($A)' .",
  "ast-grep run -l ts -p 'needle($A)' .",
  "ast-grep run -p '$A($B)' src",
  "ast-grep run -p 'needle($A)' src/two.ts",
  'grep -rn needle .',
  'rg -n needle',
]

// A repository on `vfs`, and what each search answers in it: with no rule, with
// one that seals a file, and with one that seals a folder.
async function searched(vfs: VFS): Promise<[Workspace, [string, string, string, number][]]> {
  const ws = new Workspace({ '/': new RAMVFS(), '/w': vfs }, { mode: MountMode.WRITE })
  ws.registerCli('git', GIT)
  ws.registerCli('ast-grep', AST_GREP)
  const seeded = await ws.shell(
    "cd /w && git init repo >/dev/null && cd repo && mkdir d src && printf 'alpha needle\\n' > a.txt && printf 'beta\\n' > b.txt && printf 'x\\nNeedle two\\n' > d/c.txt && printf 'needle(1)\\n' > src/one.ts && printf 'other(2)\\n' > src/two.ts && printf 'needle(3)\\n' > src/three.py && git add -A",
  )
  expect([seeded.stderrText, seeded.exitCode]).toEqual(['', 0])
  ws.createSession('sealed', {
    profile: SessionProfile({
      commands: {
        '*': ['allow', { decision: 'deny', reason: 'sealed', paths: ['/w/repo/b.txt'] }],
      },
    }),
  })
  ws.createSession('walled', {
    profile: SessionProfile({
      commands: {
        '*': ['allow', { decision: 'deny', reason: 'walled', paths: ['/w/repo/src'] }],
      },
    }),
  })
  const answers: [string, string, string, number][] = []
  for (const session of [undefined, 'sealed', 'walled']) {
    for (const line of SEARCHES) {
      const ran = await ws.shell(
        `cd /w/repo && ${line}`,
        session === undefined ? {} : { sessionId: session },
      )
      answers.push([line, ran.stdoutText, ran.stderrText, ran.exitCode])
    }
  }
  return [ws, answers]
}

describe('searches narrowed by the database', () => {
  it('answer as a full read does', async () => {
    const [ram, readAll] = await searched(new RAMVFS())
    const [sql, narrowed] = await searched(new SqlVFS({ driver: new SqliteDriver() }))
    try {
      expect(narrowed).toEqual(readAll)
    } finally {
      await ram.close()
      await sql.close()
    }
  })

  // The database is asked about the folder the search covers, no wider, and
  // not at all for a file the line names; no file it rules out is opened.
  it.each([
    ['git grep -n needle', ['b.txt', 'src/two.ts'], ['/w/repo']],
    ['git grep -n needle -- src', ['src/two.ts'], ['/w/repo/src']],
    ['git grep -n needle -- a.txt', ['b.txt'], []],
    ['git grep -n alpha', ['b.txt', 'd/c.txt', 'src/one.ts'], ['/w/repo']],
    ["ast-grep run -p 'needle($A)' .", ['src/two.ts'], ['/w/repo']],
  ])('read only the files the database names: %s', async (line, skipped, scope) => {
    const vfs = new SqlVFS({ driver: new SqliteDriver() })
    const [ws] = await searched(vfs)
    try {
      const read = vi.spyOn(vfs, 'read')
      const containing = vi.spyOn(vfs, 'filesContaining')
      const ran = await ws.shell(`cd /w/repo && ${line}`)
      expect([ran.stderrText, ran.exitCode]).toEqual(['', 0])
      expect(ran.stdoutText).not.toBe('')
      expect([...new Set(containing.mock.calls.map(([path]) => path.virtual))]).toEqual(scope)
      const opened = new Set(read.mock.calls.map(([path]) => path.virtual))
      expect(skipped.filter((name) => opened.has(`/w/repo/${name}`))).toEqual([])
    } finally {
      await ws.close()
    }
  })
})

describe('SqlVFS folders', () => {
  let driver: SqliteDriver

  beforeEach(() => {
    driver = new SqliteDriver()
  })
  afterEach(async () => {
    await driver.close()
  })

  it('serve a folder of the database, made when missing, which the whole database shows', async () => {
    const all = new SqlVFS({ driver })
    const folder = new SqlVFS({ driver, root: '/workspace/' })
    await ops(folder).write(at('/a.txt'), enc.encode('hi'))
    expect(await ops(folder).readdir(at('/'))).toEqual(['/a.txt'])
    expect(await ops(all).readdir(at('/'))).toEqual(['/workspace'])
    expect(dec.decode(await bytes(all, '/workspace/a.txt'))).toBe('hi')
    expect(folder.storageLocation()).toBe(`${all.storageLocation()}/workspace`)
  })

  it('make the folder again when it is gone, and refuse a file standing at it', async () => {
    const all = new SqlVFS({ driver })
    await ops(all).write(at('/f'), enc.encode('x'))
    await expect(ops(new SqlVFS({ driver, root: '/f' })).readdir(at('/'))).rejects.toMatchObject({
      code: 'ENOTDIR',
    })
    const folder = new SqlVFS({ driver, root: '/d' })
    await ops(folder).write(at('/a'), enc.encode('x'))
    await all.rmR(at('/d'))
    expect(await ops(folder).readdir(at('/'))).toEqual([])
    expect((await folder.getState()).files).toEqual({})
    await ops(folder).write(at('/b'), enc.encode('y'))
    expect(dec.decode(await bytes(all, '/d/b'))).toBe('y')
  })

  it('take no file standing at the folder since for a directory, nor write outside it', async () => {
    const all = new SqlVFS({ driver })
    const folder = new SqlVFS({ driver, root: '/d' })
    await ops(folder).write(at('/a'), enc.encode('x'))
    await all.rmR(at('/d'))
    await ops(all).write(at('/d'), enc.encode('file'))
    const refused = { code: 'ENOTDIR' }
    await expect(ops(folder).stat(at('/'))).rejects.toMatchObject(refused)
    await expect(folder.mkdir(at('/'))).rejects.toMatchObject(refused)
    await expect(folder.mkdir(at('/x/y'), true)).rejects.toMatchObject(refused)
    await expect(ops(folder).write(at('/'), enc.encode('z'))).rejects.toMatchObject(refused)
    expect(await driver.query("SELECT name FROM fs_dentry WHERE name = ''")).toEqual([])
    expect(
      await driver.query(
        "SELECT name FROM fs_dentry WHERE parent_ino = (SELECT ino FROM fs_dentry WHERE parent_ino = 1 AND name = 'd')",
      ),
    ).toEqual([])
  })

  it.each(['the whole database', 'the folder'])(
    'restore a snapshot of both, taken before the folder was made, %s first',
    async (first) => {
      const all = new SqlVFS({ driver })
      const folder = new SqlVFS({ driver, root: '/w' })
      await ops(all).write(at('/keep'), enc.encode('k'))
      // The whole database's snapshot comes first, before the folder's
      // first op made the folder.
      const whole = await all.getState()
      const own = await folder.getState()
      await ops(folder).write(at('/later'), enc.encode('l'))
      if (first === 'the folder') await folder.loadState(own)
      await all.loadState(whole)
      if (first !== 'the folder') await folder.loadState(own)
      expect(await ops(folder).readdir(at('/'))).toEqual([])
      expect(dec.decode(await bytes(all, '/keep'))).toBe('k')
    },
  )

  it('fail a restore whose folder went before its batch, stranding nothing', async () => {
    const all = new SqlVFS({ driver })
    const folder = new SqlVFS({ driver, root: '/d' })
    await ops(folder).write(at('/a'), enc.encode('x'))
    const state = await folder.getState()
    racing(driver, () => all.rmR(at('/d')))
    await expect(folder.loadState(state)).rejects.toThrow()
    expect(await ops(all).readdir(at('/'))).toEqual([])
    const [inodes] = await driver.query('SELECT COUNT(*) AS n FROM fs_inode')
    expect(Number(inodes?.n)).toBe(1)
  })

  it('mark two writes on one file through two mounts as overlapping', async () => {
    const all = new SqlVFS({ driver, capacity: 100 })
    const folder = new SqlVFS({ driver, root: '/w', capacity: 100 })
    await ops(all).mkdir(at('/w'))
    let release = (): void => undefined
    const gate = new Promise<void>((resolve) => (release = resolve))
    async function* slow(): AsyncIterable<Uint8Array> {
      yield enc.encode('ab')
      await gate
      yield enc.encode('cd')
    }
    const first = folder.write(at('/f'), slow())
    await vi.waitFor(() => {
      expect(all.usage?.active.length).toBe(1)
    })
    // The second lands while the first is open, and marks the count for a
    // recount, as two writes on one file through one mount do.
    expect(all.usage?.dirty).toBe(false)
    await ops(all).write(at('/w/f'), enc.encode('xyz'))
    expect(all.usage?.dirty).toBe(true)
    release()
    await first
  })

  it('counts only what a capped pwrite grew', async () => {
    const vfs = new SqlVFS({ driver, capacity: 10 })
    await vfs.write(at('/f'), enc.encode('abcd'))
    await vfs.pwrite(at('/f'), enc.encode('XY'), 1)
    expect(vfs.usage?.used).toBe(4)
    await vfs.pwrite(at('/f'), enc.encode('!'), 7)
    expect(vfs.usage?.used).toBe(8)
    expect(await bytes(vfs, '/f')).toEqual(enc.encode('aXYd\0\0\0!'))
    await expect(vfs.pwrite(at('/f'), enc.encode('123'), 9)).rejects.toMatchObject({
      code: 'EDQUOT',
    })
    expect(vfs.usage?.used).toBe(8)
    expect(await bytes(vfs, '/f')).toEqual(enc.encode('aXYd\0\0\0!'))
  })

  it("walks a capped write's path once and counts what it wrote", async () => {
    const vfs = new SqlVFS({ driver, capacity: 100 })
    await vfs.mkdir(at('/d'))
    await vfs.write(at('/d/warm'), new Uint8Array(0))
    const query = driver.query.bind(driver)
    let asked = 0
    driver.query = (sql, params) => {
      asked++
      return query(sql, params)
    }
    await vfs.write(at('/d/f'), enc.encode('abcd'))
    expect(asked).toBe(1)
    expect(vfs.usage?.used).toBe(4)
    await vfs.write(at('/d/f'), enc.encode('xy'))
    expect(vfs.usage?.used).toBe(2)
    await vfs.append(at('/d/f'), enc.encode('123'))
    expect(vfs.usage?.used).toBe(5)
    await vfs.write(at('/d/f'), streamed('ab', 'cd'))
    expect(vfs.usage?.used).toBe(4)
    await vfs.append(at('/d/f'), streamed('ab', 'cd'))
    expect(vfs.usage?.used).toBe(8)
    expect(dec.decode(await bytes(vfs, '/d/f'))).toBe('abcdabcd')
    // A replacement refused part way has emptied the file, and the count
    // follows the file as it stands, not as the write first found it.
    const small = new SqlVFS({ driver: new SqliteDriver(), capacity: 8 })
    await small.write(at('/f'), enc.encode('abcdefgh'))
    await expect(small.write(at('/f'), streamed('123456789'))).rejects.toMatchObject({
      code: 'EDQUOT',
    })
    expect(small.usage?.used).toBe(0)
    await small.write(at('/g'), enc.encode('1'))
    expect(small.usage?.used).toBe(1)
    await small.close()
  })

  it('shares one walk between stat and read until another writer lands', async () => {
    const sole = new SqliteDriver()
    const vfs = new SqlVFS({ driver: sole })
    const other = new SqlVFS({ driver: sole, root: '/src' })
    const path = at('/src/f')
    try {
      await vfs.mkdir(at('/src'))
      await vfs.write(path, enc.encode('one'))
      const query = vi.spyOn(sole, 'query')
      expect((await vfs.stat(path)).size).toBe(3)
      expect(dec.decode(await bytes(vfs, '/src/f'))).toBe('one')
      expect(query).toHaveBeenCalledTimes(2)
      await other.write(at('/f'), enc.encode('longer'))
      expect((await vfs.stat(path)).size).toBe(6)
      await sole.query("UPDATE fs_dentry SET name = 'moved' WHERE name = 'src'")
      await expect(vfs.stat(path)).rejects.toMatchObject({ code: 'ENOENT' })
      expect(dec.decode(await bytes(vfs, '/moved/f'))).toBe('longer')
    } finally {
      await sole.close()
    }
  })

  it('shares a missing ancestor across PATH probes until it is created', async () => {
    const sole = new SqliteDriver()
    const vfs = new SqlVFS({ driver: sole })
    try {
      await vfs.write(at('/usr2'), enc.encode('other'))
      const query = vi.spyOn(sole, 'query')
      for (const path of ['/usr/local/bin/grep', '/usr/bin/wc', '/usr'])
        await expect(vfs.stat(at(path))).rejects.toMatchObject({ code: 'ENOENT' })
      expect(query).toHaveBeenCalledTimes(1)
      expect((await vfs.stat(at('/usr2'))).size).toBe(5)
      await expect(vfs.stat(at('/usr/bin/wc'))).rejects.toMatchObject({ code: 'ENOENT' })
      await vfs.mkdir(at('/usr/bin'), true)
      await vfs.write(at('/usr/bin/wc'), enc.encode('now'))
      expect((await vfs.stat(at('/usr/bin/wc'))).size).toBe(3)
    } finally {
      await sole.close()
    }
  })

  it('walks one name through the folder a sole writer just walked', async () => {
    const sole = new SqliteDriver()
    expect(sole.exclusive).toBe(true)
    const vfs = new SqlVFS({ driver: sole })
    await vfs.mkdir(at('/a/b/c'), true)
    await vfs.write(at('/a/b/c/one'), enc.encode('1'))
    const query = sole.query.bind(sole)
    const asked: string[] = []
    sole.query = (sql, params) => {
      asked.push(sql)
      return query(sql, params)
    }
    await vfs.write(at('/a/b/c/two'), enc.encode('2'))
    expect(asked.map((sql) => sql.split('LEFT JOIN fs_dentry').length - 1)).toEqual([1])
    expect(dec.decode(await bytes(vfs, '/a/b/c/one'))).toBe('1')
    // A folder that moved is walked afresh: the old name misses, the new
    // one holds what was written.
    await vfs.rename(at('/a/b'), at('/a/z'))
    await expect(vfs.write(at('/a/b/c/three'), enc.encode('3'))).rejects.toMatchObject({
      code: 'ENOENT',
    })
    expect(dec.decode(await bytes(vfs, '/a/z/c/two'))).toBe('2')
    // One removed and made again is not the one remembered.
    await vfs.rmR(at('/a/z/c'))
    await vfs.mkdir(at('/a/other'))
    await expect(vfs.write(at('/a/z/c/four'), enc.encode('4'))).rejects.toMatchObject({
      code: 'ENOENT',
    })
    expect(await vfs.exists(at('/a/other/four'))).toBe(false)
    await vfs.mkdir(at('/a/z/c'))
    await vfs.write(at('/a/z/c/five'), enc.encode('5'))
    expect(dec.decode(await bytes(vfs, '/a/z/c/five'))).toBe('5')
    await vfs.close()
  })

  it('refuses a taken name in mkdir itself', async () => {
    const vfs = new SqlVFS({ driver })
    expect(vfs.refusesTaken).toBe(true)
    await vfs.mkdir(at('/d'))
    await vfs.write(at('/f'), enc.encode('x'))
    for (const taken of ['/d', '/f']) {
      await expect(vfs.mkdir(at(taken))).rejects.toMatchObject({ code: 'EEXIST' })
    }
    await vfs.mkdir(at('/d'), true)
    await expect(vfs.mkdir(at('/f'), true)).rejects.toMatchObject({ code: 'EEXIST' })
  })

  it('count every file of the database against one capacity on one driver', async () => {
    const all = new SqlVFS({ driver, capacity: 10 })
    const folder = new SqlVFS({ driver, root: '/w', capacity: 10 })
    expect(folder.usage).toBe(all.usage)
    expect(new SqlVFS({ driver, capacity: 20 }).usage).not.toBe(all.usage)
    expect(new SqlVFS({ capacity: 10 }).usage).not.toBe(all.usage)
    await ops(all).write(at('/x'), enc.encode('123456'))
    await expect(ops(folder).write(at('/y'), enc.encode('123456'))).rejects.toMatchObject({
      code: 'EDQUOT',
    })
    await ops(folder).write(at('/y'), enc.encode('1234'))
    expect(await folder.capacity()).toEqual(await all.capacity())
    expect(await all.capacity()).toMatchObject({ used: 10, available: 0 })
  })

  it('move room between files in a capped batch through a folder', async () => {
    // A batch fills the database, counting it first; then a batch through a
    // mount on /w that fills one file and empties another fits, and is
    // counted as measured; one past the cap writes nothing. Mirrors Python's
    // test.
    const all = new SqlVFS({ driver, capacity: 10 })
    const folder = new SqlVFS({ driver, root: '/w', capacity: 10 })
    await folder.batchWrite([[at('/a'), enc.encode('1234567890')]])
    expect((await all.capacity()).used).toBe(10)
    await folder.batchWrite([
      [at('/b'), enc.encode('abcdefghij')],
      [at('/a'), new Uint8Array(0)],
    ])
    expect(dec.decode(await bytes(folder, '/b'))).toBe('abcdefghij')
    expect((await all.capacity()).used).toBe(10)
    await expect(
      folder.batchWrite([
        [at('/a'), enc.encode('1')],
        [at('/c'), enc.encode('2')],
      ]),
    ).rejects.toMatchObject({ code: 'EDQUOT' })
    expect(dec.decode(await bytes(folder, '/a'))).toBe('')
    expect(await folder.exists(at('/c'))).toBe(false)
    expect((await all.capacity()).used).toBe(10)
  })

  it('snapshot and restore their own folder, and the database keeps the rest', async () => {
    const all = new SqlVFS({ driver })
    const folder = new SqlVFS({ driver, root: '/w' })
    await ops(all).write(at('/keep'), enc.encode('k'))
    await ops(folder).mkdir(at('/d'))
    await ops(folder).write(at('/d/a'), enc.encode('a'))
    const state = await folder.getState()
    expect(Object.keys(state.files)).toEqual(['/d/a'])
    expect(state.dirs).toEqual(['/', '/d'])
    await ops(folder).write(at('/b'), enc.encode('b'))
    await folder.rmR(at('/d'))
    await folder.loadState(state)
    expect(await ops(folder).readdir(at('/'))).toEqual(['/d'])
    expect(dec.decode(await bytes(folder, '/d/a'))).toBe('a')
    expect(await ops(all).readdir(at('/'))).toEqual(['/keep', '/w'])
    expect(dec.decode(await bytes(all, '/keep'))).toBe('k')
    // Every inode but the root has one entry naming it: the restore
    // stranded none, its own counting inode included.
    const [inodes] = await driver.query('SELECT COUNT(*) AS n FROM fs_inode')
    const [entries] = await driver.query('SELECT COUNT(*) AS n FROM fs_dentry')
    expect(Number(inodes?.n)).toBe(Number(entries?.n) + 1)
  })

  it('give the shell / and /workspace on one database, each its own mount', async () => {
    const ws = new Workspace(
      {
        '/': new SqlVFS({ driver, capacity: 1000 }),
        '/workspace': new SqlVFS({ driver, root: '/workspace', capacity: 1000 }),
      },
      { mode: MountMode.WRITE },
    )
    try {
      const r = await ws.shell(
        'printf hi > /workspace/a.txt && printf yo > /b.txt && ls /workspace && cat /workspace/a.txt && du -s /workspace',
      )
      expect(r.stderrText).toBe('')
      expect(r.stdoutText).toBe('a.txt\nhi8\t/workspace\n')
      expect(dec.decode(await bytes(new SqlVFS({ driver }), '/workspace/a.txt'))).toBe('hi')
    } finally {
      await ws.close()
    }
  })
})

describe('SqlVFS tables', () => {
  it('hold the tree and the bytes alone', async () => {
    const driver = new SqliteDriver()
    const vfs = new SqlVFS({ driver })
    try {
      await ops(vfs).mkdir(at('/d'))
      await ops(vfs).write(at('/d/f'), enc.encode('hi'))
      const tables = await driver.query(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'fs_%' ORDER BY name",
      )
      expect(tables.map((t) => t.name)).toEqual(['fs_config', 'fs_data', 'fs_dentry', 'fs_inode'])
      expect(await driver.query('SELECT key, value FROM fs_config')).toEqual([
        { key: 'chunk_size', value: String(DEFAULT_CHUNK_SIZE) },
      ])
      const tree = await driver.query(
        `SELECT d.name, i.mode, i.size FROM fs_dentry d JOIN fs_inode i ON i.ino = d.ino
         ORDER BY d.name`,
      )
      expect(tree).toEqual([
        { name: 'd', mode: DIR, size: 0 },
        { name: 'f', mode: FILE, size: 2 },
      ])
    } finally {
      await vfs.close()
      await driver.close()
    }
  })

  it('leave chmod to the namespace, which the workspace store keeps', async () => {
    const driver = new SqliteDriver()
    const ws = new Workspace({ '/w/': new SqlVFS({ driver }) }, { mode: MountMode.WRITE })
    try {
      const r = await ws.shell('touch /w/f && chmod 600 /w/f && stat -c %a /w/f')
      expect(r.stdoutText).toBe('600\n')
      expect(await driver.query('SELECT mode FROM fs_inode WHERE ino > 1')).toEqual([
        { mode: FILE },
      ])
    } finally {
      await ws.close()
      await driver.close()
    }
  })
})

describe('SqlRecordClient', () => {
  it('writes a CAS record only at the generation it expects', async () => {
    const driver = new SqliteDriver()
    const records = new SqlRecordClient(driver, 'w/sessions/')
    expect(await records.casPut('s', { generation: 1, cwd: '/' }, 0)).toBe(true)
    expect(await records.casPut('s', { generation: 1, cwd: '/x' }, 0)).toBe(false)
    expect(await records.casPut('s', { generation: 2, cwd: '/y' }, 1)).toBe(true)
    expect(await records.casPut('s', { generation: 3, cwd: '/z' }, 1)).toBe(false)
    expect((await records.get('s'))[0]).toEqual({ generation: 2, cwd: '/y' })
    await records.put('legacy', { cwd: '/' })
    await records.put('legacy', { cwd: '/' })
    expect(await records.casPut('legacy', { generation: 1, cwd: '/a' }, 0)).toBe(true)
    expect(await new SqlRecordClient(driver, 'other/').listNames()).toEqual([])
    expect(await records.listNames()).toEqual(['legacy', 's'])
    await driver.close()
  })

  it('batches namespace load, replacement and rename', async () => {
    const driver = new SqliteDriver()
    const records = new SqlRecordClient(driver, 'nodes')
    const store = new RecordNamespaceStore(records)
    const ws = new Workspace({ '/data': new RAMVFS() }, { namespaceStore: store })
    const old = new Map<string, RecordFields>([
      ['/data/old/a', { target: '/a', generation: 2 }],
      ['/data/old/b', { target: '/b' }],
    ])
    const batch = vi.spyOn(driver, 'batch')
    const query = vi.spyOn(driver, 'query')
    try {
      await new SqlRecordClient(driver, 'other').put('unused', { target: '/x' })
      await store.set('/stale', { mode: 1 })
      batch.mockClear()
      await store.replaceAll(old)
      expect(batch.mock.calls.map(([statements]) => statements.map(({ sql }) => sql))).toEqual([
        [RECORD_SQL.delete],
        [RECORD_SQL.put, RECORD_SQL.put],
      ])

      query.mockClear()
      expect(await store.load()).toEqual(old)
      expect(query).toHaveBeenCalledExactlyOnceWith(RECORD_SQL.getAll, ['nodes'])
      expect(await records.get('/data/old/a')).toEqual([old.get('/data/old/a'), '2'])

      await ws.namespace.ensureLoaded()
      batch.mockClear()
      expect(await ws.namespace.renameUnder('/data/old', '/data/new')).toBe(2)
      expect(batch.mock.calls.map(([statements]) => statements.map(({ sql }) => sql))).toEqual([
        [RECORD_SQL.put, RECORD_SQL.put],
        [RECORD_SQL.delete, RECORD_SQL.delete],
      ])
      expect(await store.load()).toEqual(
        new Map([
          ['/data/new/a', { target: '/a' }],
          ['/data/new/b', { target: '/b' }],
        ]),
      )
    } finally {
      await ws.close()
      await driver.close()
    }
  })
})

describe('SqlWorkspaceStateStore', () => {
  it("keeps a workspace's cwd and exported env for the next workspace on the same file", async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mirage-sql-'))
    const path = join(dir, 'state.db')
    const open = (): Workspace =>
      new Workspace(
        { '/work/': new SqlVFS({ path }) },
        {
          mode: MountMode.WRITE,
          workspaceId: 'w1',
          store: new SqlWorkspaceStateStore(new SqliteDriver(path), { ownsDriver: true }),
          ownsStore: true,
        },
      )
    try {
      const first = open()
      try {
        expect((await first.shell('mkdir -p /work/p && cd /work/p && export A=1')).exitCode).toBe(0)
      } finally {
        await first.close()
      }
      const second = open()
      try {
        expect((await second.shell('pwd; echo "A=$A"')).stdoutText).toBe('/work/p\nA=1\n')
      } finally {
        await second.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('SqlVFS', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'mirage-sql-'))
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('groups sibling stats without fetching file data', async () => {
    const vfs = new SqlVFS()
    const ws = new Workspace({ '/work': vfs })
    try {
      for (const name of ['a', 'bb', 'ccc']) await vfs.write(at('/' + name), enc.encode(name))
      const query = vi.spyOn(vfs.client, 'query')
      const result = await ws.shell('stat -c %s /work/ccc /work/a /work/bb /work/a')
      expect([result.exitCode, result.stdoutText]).toEqual([0, '3\n1\n2\n1\n'])
      expect(query).toHaveBeenCalledTimes(1)
      const [sql, params] = query.mock.calls[0] ?? []
      expect(sql).toContain('d.name IN')
      expect(sql).not.toContain('fs_data')
      expect(new Set(params?.slice(1))).toEqual(new Set(['a', 'bb', 'ccc']))

      const stat = vi.spyOn(vfs, 'stat')
      expect(vfs.readMany([at('/a'), at('/bb')], { firstLines: 0 })).toBeNull()
      const ordinary = await ws.shell('stat -c %s /work/a /work/bb')
      expect([ordinary.exitCode, ordinary.stdoutText]).toEqual([0, '1\n2\n'])
      expect(stat).toHaveBeenCalledTimes(2)
      stat.mockRestore()
      vi.spyOn(vfs, 'read')
      expect(vfs.readMany([at('/a'), at('/bb')], { firstLines: 0 })).toBeNull()
    } finally {
      await ws.close()
    }
  })

  it('skips unobserved directory counts on walks', async () => {
    const vfs = new SqlVFS()
    const ws = new Workspace({ '/work': vfs })
    try {
      await vfs.mkdir(at('/d/sub'), true)
      const query = vi.spyOn(vfs.client, 'query')
      const short = await ws.shell('ls /work')
      expect([short.exitCode, short.stdoutText]).toEqual([0, 'd\n'])
      const found = await ws.shell('find /work -maxdepth 1 -type d')
      expect([found.exitCode, found.stdoutText]).toEqual([0, '/work\n/work/d\n'])
      const tree = await ws.shell('tree -L 1 /work')
      expect(tree.exitCode).toBe(0)
      expect(tree.stdoutText).toContain('d')
      expect(query.mock.calls.some(([sql]) => sql.includes('AS subdirs'))).toBe(false)
      const long = await ws.shell('ls -l /work')
      expect(long.exitCode).toBe(0)
      expect(long.stdoutText).toContain(' 3 root ')
      expect(query.mock.calls.some(([sql]) => sql.includes('AS subdirs'))).toBe(true)
    } finally {
      await ws.close()
    }
  })

  it('drops a stat batch when a borrower writes', async () => {
    const vfs = new SqlVFS()
    const ws = new Workspace({ '/work': vfs })
    const borrower = new SqlVFS({ driver: vfs.client.driver })
    try {
      await vfs.write(at('/a'), enc.encode('x'))
      await vfs.write(at('/b'), enc.encode('xx'))
      expect(borrower.readMany([at('/a'), at('/b')], { firstLines: 0 })).toBeNull()
      const query = vfs.client.query.bind(vfs.client)
      let changed = false
      vi.spyOn(vfs.client, 'query').mockImplementation(async (sql, params) => {
        const rows = await query(sql, params)
        if (sql.includes('d.name IN') && !changed) {
          changed = true
          await borrower.write(at('/a'), enc.encode('longer'))
        }
        return rows
      })
      const result = await ws.shell('stat -c %s /work/a /work/b')
      expect(changed).toBe(true)
      expect([result.exitCode, result.stdoutText]).toEqual([0, '6\n2\n'])
    } finally {
      await borrower.close()
      await ws.close()
    }
  })

  it('checks the path again on a database with other writers', async () => {
    const path = join(dir, 'shared.db')
    const first = new SqlVFS({ path })
    const second = new SqlVFS({ path })
    try {
      await first.write(at('/f'), enc.encode('x'))
      expect((await first.stat(at('/f'))).size).toBe(1)
      await second.write(at('/f'), enc.encode('new bytes'))
      expect(dec.decode(await bytes(first, '/f'))).toBe('new bytes')
    } finally {
      await first.close()
      await second.close()
    }
  })

  it.each(['file', 'driver', 'owner', 'late-borrower'])(
    'a zero-TTL walk sees a second writer after listing (%s)',
    async (kind) => {
      const driver = kind === 'driver' ? new SqliteDriver() : null
      const file = kind === 'file' ? { path: join(dir, 'shared.db') } : {}
      const first = new SqlVFS(driver === null ? file : { driver })
      const shared = kind === 'file' ? file : { driver: first.client.driver }
      let second = kind === 'late-borrower' ? null : new SqlVFS(shared)
      const ws = new Workspace({ '/work': first }, { index: { ttl: 0 } })
      try {
        await first.write(at('/f'), enc.encode('x'))
        const readdir = first.readdir.bind(first)
        vi.spyOn(first, 'readdir').mockImplementationOnce(async (path, options) => {
          const rows = await readdir(path, options)
          second ??= new SqlVFS(shared)
          await second.write(at('/f'), enc.encode('new bytes'))
          return rows
        })
        const result = await ws.shell('find /work -maxdepth 1 -type f -size 9c')
        expect([result.exitCode, result.stdoutText]).toEqual([0, '/work/f\n'])
      } finally {
        await second?.close()
        await ws.close()
        await driver?.close()
      }
    },
  )

  it('serves the shell, and a reopened file keeps what was written', async () => {
    const path = join(dir, 'fs.db')
    const first = new Workspace({ '/work/': new SqlVFS({ path }) }, { mode: MountMode.WRITE })
    try {
      const r = await first.shell(
        "mkdir -p /work/out && printf 'b\\na\\n' > /work/out/x.txt && mv /work/out/x.txt /work/out/y.txt && sort /work/out/y.txt",
      )
      expect(r.exitCode).toBe(0)
      expect(r.stdoutText).toBe('a\nb\n')
    } finally {
      await first.close()
    }
    const second = new Workspace({ '/work/': new SqlVFS({ path }) }, { mode: MountMode.WRITE })
    try {
      const r = await second.shell('ls /work/out && cat /work/out/y.txt')
      expect(r.stdoutText).toBe('y.txt\nb\na\n')
    } finally {
      await second.close()
    }
  })

  it('carries its files into a fresh mount through a snapshot', async () => {
    const source = new SqlVFS()
    const ws = new Workspace({ '/w/': source }, { mode: MountMode.WRITE })
    let state: Awaited<ReturnType<SqlVFS['getState']>>
    try {
      expect((await ws.shell('mkdir -p /w/d && printf hi > /w/d/f')).exitCode).toBe(0)
      state = await source.getState()
    } finally {
      await ws.close()
    }
    expect(state.config).toEqual({})
    expect(Object.keys(state.files)).toEqual(['/d/f'])
    expect(state.dirs).toEqual(['/', '/d'])
    const copy = new SqlVFS()
    try {
      await copy.loadState(state)
      expect(dec.decode(await bytes(copy, '/d/f'))).toBe('hi')
      expect((await ops(copy).stat(at('/d'))).type).toBe(FileType.DIRECTORY)
    } finally {
      await copy.close()
    }
  })

  it('records its ops under its own name', async () => {
    const vfs = new SqlVFS()
    const path = at('/f')
    try {
      const [, records] = await recordingScope(async () => {
        await ops(vfs).write(path, enc.encode('hi'))
        await ops(vfs).read(path)
      })
      expect(records.map((r) => [r.op, r.source])).toEqual([
        ['write', 'sql'],
        ['read', 'sql'],
      ])
    } finally {
      await vfs.close()
    }
  })

  it('reads an uncapped database as growing', async () => {
    const vfs = new SqlVFS()
    try {
      expect((await vfs.capacity()).state).toBe(CapacityState.ELASTIC)
      expect(vfs.storageLocation()).toMatch(/^sql::memory:#\d+$/)
    } finally {
      await vfs.close()
    }
  })

  it('opens again after a first open failed', async () => {
    const driver = new SqliteDriver(join(dir, 'later', 'fs.db'))
    await expect(driver.query('SELECT 1 AS n')).rejects.toThrow()
    mkdirSync(join(dir, 'later'))
    expect(await driver.query('SELECT 1 AS n')).toEqual([{ n: 1 }])
    await driver.close()
  })

  it('tells two in-memory databases apart, and two names of one file alike', () => {
    expect(new SqlVFS().storageLocation()).not.toBe(new SqlVFS().storageLocation())
    const path = join(dir, 'fs.db')
    expect(new SqlVFS({ path }).storageLocation()).toBe(
      new SqlVFS({ path: join(dir, '.', 'fs.db') }).storageLocation(),
    )
  })

  it('takes a path or a driver, not both', () => {
    expect(() => new SqlVFS({ path: ':memory:', driver: new SqliteDriver() })).toThrow(
      'SqlVFS takes a path or a driver, not both',
    )
  })
})

// A workspace on a Postgres state store keeps its execution plane there:
// another daemon on the database lists the lines, jobs and processes the
// holder runs, once the holder has written them a moment after the line
// returns, kills its job, and a workspace opened later lists the lines that
// ended.
describe.skipIf(POSTGRES_URL === undefined)('SqlWorkspaceStateStore over Postgres', () => {
  it('keeps the execution plane in the database', async () => {
    const scope = `test/${randomUUID()}/`
    const open = (): Workspace =>
      new Workspace(
        { '/m': [new RAMVFS(), MountMode.WRITE] },
        {
          mode: MountMode.WRITE,
          workspaceId: 'shared',
          sessionId: 's',
          store: new SqlWorkspaceStateStore(new PostgresSqlDriver(POSTGRES_URL ?? ''), {
            scope,
            ownsDriver: true,
          }),
          ownsStore: true,
        },
      )
    const a = open()
    const b = open()
    try {
      const pid = Number(
        new TextDecoder().decode((await a.shell('sleep 30 & echo $!', { sessionId: 's' })).stdout),
      )
      // The holder writes its records a moment after the line returns.
      await vi.waitFor(
        async () => {
          const [line] = await b.lines()
          expect([line?.command, line?.state]).toEqual(['sleep 30 & echo $!', 'exited'])
        },
        { timeout: 5000, interval: 10 },
      )
      const [running] = await b.processes({ state: 'running' })
      expect(running?.id.pid).toBe(pid)
      const [job] = await b.jobs()
      expect([job?.command, job?.state]).toEqual(['sleep 30', 'running'])
      expect(await b.jobTable.kill(1, 's', 15)).toBe(true)
      expect((await b.jobTable.wait(1, 's')).exitCode).toBe(143)
    } finally {
      await a.close()
      await b.close()
    }
    const later = open()
    try {
      expect((await later.lines()).map((l) => l.command)).toEqual(['sleep 30 & echo $!'])
    } finally {
      await later.close()
    }
  })
})

describe('exclusive', () => {
  it('counts only a database in memory as written by the workspace alone', () => {
    expect(new SqlVFS().soleWriter).toBe(true)
    expect(new SqlVFS({ path: join(tmpdir(), 'shared.db') }).soleWriter).toBe(false)
    expect(new SqlVFS({ driver: new SqliteDriver() }).soleWriter).toBe(true)
    expect(new PostgresSqlDriver('postgresql://u@h/db').exclusive).toBe(false)
  })
})

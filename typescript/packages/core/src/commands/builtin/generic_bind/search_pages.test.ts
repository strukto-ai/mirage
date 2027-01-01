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

import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { eacces } from '../../../errors/fs.ts'
import type { Policy } from '../../../policy/base.ts'
import { PolicyDenied, PolicyError } from '../../../policy/errors.ts'
import { type FileEntry, FileStat, FileType, Limit, MountMode, PathSpec } from '../../../types.ts'
import { mountedPath } from '../../../utils/key_prefix.ts'
import { RAMVFS } from '../../../vfs/ram/ram.ts'
import { CachedReads } from '../../../workspace/dispatcher/cached_reads.ts'
import { Workspace } from '../../../workspace/workspace/workspace.ts'
import { compareComponents } from '../../../stdlib/str.ts'

// Four rows a page, so a few files reach the later pages of an index's answer.
vi.mock('../../../workspace/planner/constants.ts', async (original) => ({
  ...(await original<object>()),
  WALK_ROWS: 4,
}))

const ENC = new TextEncoder()
const NAMES = [
  'a/1',
  'a/2',
  'a/sub/3',
  'a/sub/4',
  'a/sub/5',
  'a.txt',
  'b/6',
  'b/7',
  'b/8',
  'c/9',
  'd',
  'e',
]
const COMMANDS = ['grep -rl', 'rg -l']

class DriverError extends Error {}

/** An index in walk order whose rows `serve` may replace, stop or follow with a change. */
class PagedRAM extends RAMVFS {
  override readonly searchCoversTree = true
  override readonly searchInWalkOrder = true
  readonly asked: string[] = []
  readonly listed: string[] = []
  readonly opened: string[] = []
  open = 0
  mostOpen = 0
  sent = 0
  onAsk: (folder: string) => unknown = () => undefined
  onRow: (row: number, folder: string) => unknown = () => undefined
  /** Whether rows carry their file's bytes while the allowance lasts. */
  inlines = false
  declines = false
  /** A folder whose answer begins with a row that is none. */
  broken: string | null = null
  first: FileEntry[] = []
  extra: FileEntry[] = []

  override readdir(...args: Parameters<RAMVFS['readdir']>): ReturnType<RAMVFS['readdir']> {
    this.listed.push(args[0].virtual)
    return super.readdir(...args)
  }

  override read(...args: Parameters<RAMVFS['read']>): ReturnType<RAMVFS['read']> {
    this.opened.push(args[0].virtual)
    return super.read(...args)
  }

  override async searchFiles(
    scope: PathSpec,
    _query: Parameters<RAMVFS['searchFiles']>[1],
    { inlineBytes }: Parameters<RAMVFS['searchFiles']>[2],
  ): Promise<AsyncIterable<FileEntry> | null> {
    this.asked.push(scope.virtual)
    await this.onAsk(scope.virtual)
    return this.declines ? null : this.hits(scope, this.inlines ? inlineBytes : 0)
  }

  private async *hits(scope: PathSpec, left: number): AsyncIterable<FileEntry> {
    this.open += 1
    this.mostOpen = Math.max(this.mostOpen, this.open)
    try {
      const below = scope.vfsPath === '' ? '/' : `/${scope.vfsPath}/`
      const files = [...this.store.files.entries()]
        .filter(([key, bytes]) => key.startsWith(below) && bytes[0] === ENC.encode('n')[0])
        .map(([key]) => key)
      let row = 0
      if (scope.virtual === this.broken) yield null as unknown as FileEntry
      yield* this.first
      for (const key of files.sort(compareComponents)) {
        await this.onRow((row += 1), scope.virtual)
        this.sent += 1
        const content = this.store.files.get(key) ?? new Uint8Array()
        const found = entry(mountedPath(scope, key), FileType.FILE, content.byteLength)
        yield content.byteLength > left ? found : { ...found, content }
        left -= content.byteLength > left ? 0 : content.byteLength
      }
      yield* this.extra
    } finally {
      this.open -= 1
    }
  }
}

function entry(path: PathSpec, type: FileType = FileType.FILE, size = 7): FileEntry {
  const name = path.virtual.slice(path.virtual.lastIndexOf('/') + 1)
  return { path, stat: new FileStat({ name, type, size: type === FileType.FILE ? size : null }) }
}

function row(key: string, type: FileType = FileType.FILE): FileEntry {
  const path = `/db/${key}`
  return entry(new PathSpec({ virtual: path, directory: path, vfsPath: key }), type)
}

async function searched(
  line: string,
  prepare: (db: PagedRAM, ws: Workspace) => void = () => undefined,
  options: {
    signal?: AbortSignal
    walkLimit?: number
    searchLimit?: number
    searchInWalkOrder?: boolean
    maxMemory?: number
  } = {},
) {
  const { signal, maxMemory, ...limits } = options
  // A mount's limits are read when it is mounted.
  const db = Object.assign(new PagedRAM(), limits)
  const uncapped = { '@all': new Limit({ maxLines: null, maxBytes: null }) }
  const ws = new Workspace(
    { '/db': db },
    { mode: MountMode.WRITE, commandLimits: uncapped, ...(maxMemory && { maxMemory }) },
  )
  try {
    await ws.shell('mkdir -p /db/a/sub /db/b /db/c')
    for (const name of NAMES) db.store.files.set(`/${name}`, ENC.encode('needle\n'))
    prepare(db, ws)
    const result = await ws.shell(line, signal === undefined ? {} : { signal })
    expect(db.open).toBe(0)
    return { db, said: [result.stdoutText, result.stderrText, result.exitCode] }
  } finally {
    await ws.close()
  }
}

const lines = (names: readonly string[]) => names.map((name) => `/db/${name}\n`).join('')
// The walk visits a folder before a file whose name goes on from the folder's.
const WALKED = [...NAMES].sort(compareComponents)

describe.each(COMMANDS)('%s over several pages of an index', (command) => {
  const name = command.split(' ')[0] ?? ''

  it('finds what each page names, in order', async () => {
    const { db, said } = await searched(`${command} needle /db`)
    expect(said).toEqual([lines(WALKED), '', 0])
    expect(db.asked).toEqual(['/db'])
  })

  it.each([
    ['twice', 'e', "search index named 'e' twice"],
    ['out of order', 'b/7', "search index named 'b/7' out of walk order"],
    ['with dots', '../f', 'search index named an invalid path'],
  ])('fails on a file named %s in a later page', async (_, key, message) => {
    const { said } = await searched(`${command} needle /db`, (db) => {
      db.extra = [row(key)]
    })
    expect(said[0]).not.toBe('')
    expect(lines(WALKED).startsWith(String(said[0]))).toBe(true)
    expect(said[1]).toContain(`${name}: /db: ${message}`)
    expect(said[2]).toBe(2)
  })

  it.each([
    ['an error of its own', () => new Error('index went away'), 'index went away'],
    ['a filesystem error', () => eacces('/db/b'), 'ermission denied'],
  ])('fails when the index ends in %s between pages', async (_, error, message) => {
    const { said } = await searched(`${command} needle /db`, (db) => {
      db.onRow = (row) => {
        if (row === 9) throw error()
      }
    })
    expect(said[0]).toBe(lines(WALKED.slice(0, 8)))
    expect(said[1]).toContain(message)
    expect(String(said[1]).trim().split('\n')).toHaveLength(1)
    expect(said[2]).toBe(2)
  })

  it.each([
    ['an error', new Error('index went away'), 'index went away'],
    ['a driver error', new DriverError('connection reset'), 'connection reset'],
    ['a type error', new TypeError('fetch failed'), 'fetch failed'],
    ['a filesystem error', eacces('/db/a'), 'Permission denied'],
    ['an abort of its own', new DOMException('client gave up', 'AbortError'), 'client gave up'],
    ['a policy denial', new PolicyDenied('denied', '/db/a'), 'Permission denied'],
  ])('goes on to the next folder when the index of one fails with %s', async (_, error, words) => {
    // Row 0 fails when asked, before any row.
    for (const [at, found] of [
      [0, []],
      [1, []],
      [5, ['a/1', 'a/2', 'a/sub/3', 'a/sub/4']],
    ] as const) {
      const { db, said } = await searched(`${command} needle /db/c /db/a /db/b`, (each) => {
        const fail = (row: number, folder: string) => {
          if (row === at && folder === '/db/a') throw error
        }
        each.onAsk = (folder) => {
          fail(0, folder)
        }
        each.onRow = fail
      })
      const all = ['c/9', ...found, 'b/6', 'b/7', 'b/8']
      expect(said).toEqual([lines(all), `${name}: /db/a: ${words}\n`, 2])
      expect(db.mostOpen).toBe(1)
    }
    // An index in no order answers whole: a folder that fails names nothing.
    for (const at of [0, 1, 5]) {
      const { said } = await searched(
        `${command} needle /db/c /db/a /db/b`,
        (each) => {
          each.onAsk = (folder) => {
            if (at === 0 && folder === '/db/a') throw error
          }
          each.onRow = (row, folder) => {
            if (row === at && folder === '/db/a') throw error
          }
        },
        { searchInWalkOrder: false },
      )
      const all = ['c/9', 'b/6', 'b/7', 'b/8']
      expect(said).toEqual([lines(all), `${name}: /db/a: ${words}\n`, 2])
    }
  })

  it.each(['/db', '/db/a /db/b'])('finds more in %s than fits in memory at once', async (over) => {
    const long = 'x'.repeat(200)
    const files = ['a', 'b'].flatMap((folder) =>
      Array.from({ length: 200 }, (_, i) => `${folder}/${String(i).padStart(3, '0')}${long}`),
    )
    const run = (searchInWalkOrder: boolean) =>
      searched(
        `${command} needle ${over}`,
        (db) => {
          db.store.files.clear()
          for (const file of files) db.store.files.set(`/${file}`, ENC.encode('needle\n'))
        },
        { searchInWalkOrder, maxMemory: 64 * 1024 },
      )
    expect((await run(true)).said).toEqual([lines(files), '', 0])
    // The same rows held whole do not fit.
    const { said } = await run(false)
    expect([said[1], said[2]]).toEqual([`${name}: memory exhausted\n`, 2])
  })

  // With -a the mount answers whole, though its index is in walk order.
  it.each(['', ' -a'])('lets each folder%s go before it needs its memory', async (flag) => {
    const folders = Array.from({ length: 12 }, (_, i) => `f${String(i).padStart(2, '0')}`)
    const line = `${command}${flag} needle ${folders.map((folder) => `/db/${folder}`).join(' ')}`
    const fill = (db: PagedRAM, files: readonly string[], text: string) => {
      db.store.files.clear()
      for (const folder of folders) db.store.dirs.add(`/${folder}`)
      for (const file of files) db.store.files.set(`/${file}`, ENC.encode(text))
    }
    const names = folders.flatMap((folder) =>
      Array.from({ length: 30 }, (_, i) => `${folder}/${String(i + 10)}${'x'.repeat(200)}`),
    )
    const listed = await searched(
      line,
      (db) => {
        fill(db, names, 'needle\n')
      },
      { maxMemory: 64 * 1024 },
    )
    expect(listed.said).toEqual([lines(names), '', 0])
    // Two folders' files would not fit beside each other in what is left.
    const size = 100 * 1024
    const texts = folders.map((folder) => `${folder}/1`)
    const inlined = await searched(
      line,
      (db) => {
        db.inlines = true
        fill(db, texts, `needle\n${'x'.repeat(size)}`)
      },
      { maxMemory: 13.5 * size },
    )
    expect(inlined.said).toEqual([lines(texts), '', 0])
  })

  it.each([true, false])('goes on after a row that is none: in order %s', async (inOrder) => {
    const { said } = await searched(
      `${command} needle /db/c /db/a /db/b`,
      (db) => {
        db.broken = '/db/a'
      },
      { searchInWalkOrder: inOrder },
    )
    expect([said[0], said[2]]).toEqual([lines(['c/9', 'b/6', 'b/7', 'b/8']), 2])
    expect(said[1]).toMatch(new RegExp(`^${name}: /db/a: .*\n$`))
  })

  it('names nothing on a later page that was hidden meanwhile', async () => {
    const { said } = await searched(`${command} needle /db`, (db, ws) => {
      db.onRow = (row) => {
        if (row !== 5) return
        const session = ws.sessionManager.get(ws.sessionManager.defaultId)
        session.visibility = { ...session.visibility, paths: { paths: ['/db/b'] } }
      }
    })
    expect(said).toEqual([lines(WALKED.filter((each) => !each.startsWith('b/'))), '', 0])
  })

  it('reads a folder the index declines before it asks about the next', async () => {
    let opened: string[] = []
    const { said } = await searched(`${command} needle /db/a /db/b`, (db) => {
      db.declines = true
      db.onAsk = (folder) => {
        if (folder === '/db/b') opened = [...db.opened]
      }
    })
    expect(said).toEqual([lines(WALKED.filter((each) => /^[ab]\//.test(each))), '', 0])
    expect(opened).toContain('/db/a/sub/5')
  })

  it('searches a page before it asks for the next', async () => {
    const early = ['!1', '!2', '!3', '!4', '!5']
    const { said } = await searched(`${command} needle /db`, (db) => {
      for (const file of early) db.store.files.set(`/${file}`, ENC.encode('needle\n'))
      db.onRow = (row) => {
        if (row === 5) throw new Error('index went away')
      }
    })
    expect(said).toEqual([lines(early.slice(0, 4)), `${name}: /db: index went away\n`, 2])
  })

  it('lets go of an answer that a policy added meanwhile refuses', async () => {
    const refuse: Policy = {
      postVfs: (ctx) =>
        ctx.call.name === 'search_files' ? { kind: 'deny', reason: 'no index' } : null,
    }
    const db = new PagedRAM()
    const ws = new Workspace({ '/db': db }, { mode: MountMode.WRITE })
    await ws.shell('mkdir /db/a /db/b; echo needle > /db/a/1; echo needle > /db/b/2')
    let added = false
    db.onAsk = () => {
      if (!added) ws.policies.add(refuse)
      added = true
    }
    const { stdoutText, stderrText, exitCode } = await ws.shell(`${command} needle /db/a /db/b`)
    // The mount declines once the policy is there, so the walk reads the next folder.
    expect([stdoutText, stderrText, exitCode]).toEqual([
      '/db/b/2\n',
      `${name}: /db/a: Permission denied\n`,
      2,
    ])
    expect(db.sent).toBe(0)
    // An unmount waits for the store's open answers.
    await ws.unmount('/db')
    await ws.close()
  }, 5000)

  it.each([0, 1, 5])('ends the command on a broken policy at row %i', async (at) => {
    const broken = new PolicyError('rule went wrong')
    const { db, said } = await searched(`${command} needle /db/c /db/a /db/b`, (each) => {
      each.onAsk = (folder) => {
        if (at === 0 && folder === '/db/a') throw broken
      }
      each.onRow = (row) => {
        if (row === at && each.asked.at(-1) === '/db/a') throw broken
      }
    })
    expect(said[0]).not.toContain('/db/b')
    expect(said.slice(1)).toEqual([`${name}: rule went wrong\n`, 2])
    expect(db.open).toBe(0)
  })

  it.each([
    ['/db', '', 'as a folder', FileType.DIRECTORY],
    ['/db/a', 'a', 'as a folder', FileType.DIRECTORY],
    ['/db/a', 'a', 'as a file', FileType.FILE],
    ['/db/a', 'a', 'without a stat', null],
  ])('passes over the row of the searched folder %s%s %s', async (folder, key, _, type) => {
    const { said } = await searched(`${command} needle ${folder}`, (db) => {
      const own = row(key, type ?? FileType.FILE)
      db.first = [type === null ? { path: own.path } : own]
    })
    const below = key === '' ? WALKED : WALKED.filter((each) => each.startsWith(`${key}/`))
    expect(said).toEqual([lines(below), '', 0])
  })

  it('passes over rows from beside the searched folder', async () => {
    const { said } = await searched(`${command} needle /db/b`, (db) => {
      db.first = [row('a/1'), row('c/9')]
    })
    expect(said).toEqual([lines(['b/6', 'b/7', 'b/8']), '', 0])
  })

  // The index's answer is a snapshot, so no write sends the walk to a listing.
  it.each([1, 5, 9, 12])('leaves a file written at row %i to the next search', async (at) => {
    const prepare = (db: PagedRAM, ws: Workspace) => {
      db.store.files.set('/dd', ENC.encode('plain\n'))
      db.onRow = async (each) => {
        if (each !== at) return
        await ws.vfs.write('/db/0', ENC.encode('needle\n'))
        await ws.vfs.write('/db/zz', ENC.encode('needle\n'))
        // The index named this one: its text is read as it is now.
        await ws.vfs.write('/db/e', ENC.encode('plain\n'))
      }
    }
    const { db, said } = await searched(`${command} needle /db`, prepare, {
      walkLimit: 0,
      searchLimit: 100,
    })
    expect(said).toEqual([lines(WALKED.filter((each) => each !== 'e')), '', 0])
    expect(db.asked).toEqual(['/db'])
    expect(db.listed).toEqual([])
  })

  it('goes on while a loop edits the files it finds', async () => {
    const line = `${command} needle /db | while read f; do echo plain > $f; echo $f; done`
    const { db, said } = await searched(line, undefined, { walkLimit: 0, searchLimit: 100 })
    expect(said).toEqual([lines(WALKED), '', 0])
    expect(db.listed).toEqual([])
  })

  it.each(['e', 'gone'])('pages one folder beside another path: %s', async (other) => {
    const { db } = await searched(`${command} needle /db/a /db/${other} | head -n 1`, (each) => {
      for (let i = 0; i < 1000; i += 1)
        each.store.files.set(`/a/f${String(i)}${'x'.repeat(200)}`, ENC.encode('needle\n'))
    })
    expect(db.sent).toBeLessThan(1000)
  })

  it.each([
    [12, 0],
    [11, 2],
  ])('counts each file once toward a search limit of %i', async (limit, exit) => {
    const { said } = await searched(`${command} needle /db`, undefined, { searchLimit: limit })
    expect([said[0], said[2]]).toEqual([lines(WALKED.slice(0, limit)), exit])
  })

  it.each([5, 6, 9, 12])('goes on with its answer after a link made at row %i', async (at) => {
    const { said } = await searched(`${command} needle /db`, (db, ws) => {
      db.onRow = async (each) => {
        if (each !== at) return
        await ws.shell('ln -s /db/a /link')
        await ws.vfs.write('/db/zz', ENC.encode('needle\n'))
      }
    })
    expect(said).toEqual([lines(WALKED), '', 0])
  })

  it('reports a store unmounted between pages', async () => {
    const { said } = await searched(`${command} needle /db`, (db, ws) => {
      db.onRow = async (each) => {
        if (each !== 6) return
        // The unmount ends only once this search has let go of the store.
        void ws.unmount('/db')
        await vi.waitFor(() => {
          expect(ws.mounts().map((mount) => mount.prefix)).not.toContain('/db/')
        })
      }
    })
    // The walk asks for a page while the files of the one before are read, so
    // each of those is found or reported.
    const [found = '', errors = '', exit] = said.map(String)
    for (const file of WALKED.slice(0, 4)) expect(`${found}${errors}`).toContain(`/db/${file}`)
    expect(errors).toContain(`${name}: /db: No such file or directory\n`)
    expect(exit).toBe('2')
  })

  it('closes the index when its reader leaves', async () => {
    // Names long enough to fill the pipe, so the search waits on its reader.
    const { db, said } = await searched(`${command} needle /db | head -n 1`, (each) => {
      for (let i = 0; i < 1000; i += 1)
        each.store.files.set(`/f${String(i)}${'x'.repeat(200)}`, ENC.encode('needle\n'))
    })
    expect(said).toEqual([lines(WALKED.slice(0, 1)), '', 0])
    expect(db.sent).toBeLessThan(1000)
  })

  it('closes the index when the command is cancelled', async () => {
    const stop = new AbortController()
    await expect(
      searched(
        `${command} needle /db`,
        (db) => {
          db.onRow = (row) => {
            if (row === 6) stop.abort()
          }
        },
        { signal: stop.signal },
      ),
    ).rejects.toThrow()
  })

  it('lets go of a folder deleted after it was asked for', async () => {
    let deleted = false
    const { db, said } = await searched(`${command} needle /db/c /db/a /db/b`, (each, ws) => {
      const asked = new Promise<void>((resolve) => {
        each.onRow = () => {
          if (each.asked.at(-1) === '/db/a') resolve()
        }
      })
      const judges = CachedReads.prototype as unknown as {
        judgeHeld: (...args: unknown[]) => Promise<unknown>
      }
      const judge = judges.judgeHeld
      const spy = vi.spyOn(judges, 'judgeHeld').mockImplementation(async function (
        this: unknown,
        ...args
      ) {
        const answer = await judge.apply(this, args)
        if (!deleted) {
          deleted = true
          await asked
          await ws.shell('rm -r /db/a')
        }
        return answer
      })
      onTestFinished(() => {
        spy.mockRestore()
      })
    })
    expect(said[0]).toBe('/db/c/9\n/db/b/6\n/db/b/7\n/db/b/8\n')
    expect(said[1]).toMatch(/\/db\/a.*: No such file or directory/)
    expect(db.mostOpen).toBe(1)
  })
})

// These print files without a match, so the walk reads every file and the
// index is asked only whether it refuses.
describe.each(['grep -rlv', 'rg --files-without-match'])('%s asks an index', (command) => {
  const name = command.split(' ')[0] ?? ''
  const searchedWith = (error: Error) =>
    searched(`${command} other /db/a /db/b`, (db) => {
      db.onAsk = (folder) => {
        if (folder === '/db/a') throw error
      }
    })

  it.each([
    ['a filesystem error', eacces('/db/a')],
    ['a policy denial', new PolicyDenied('denied', '/db/a')],
  ])('and reads the folder after %s', async (_, error) => {
    const { said } = await searchedWith(error)
    expect(said).toEqual([lines(WALKED.filter((file) => /^[ab]\//.test(file))), '', 0])
  })

  it.each([
    ['any other error', new DriverError('connection reset')],
    ['a lost connection', Object.assign(new Error('connection reset'), { code: 'ECONNRESET' })],
  ])('and leaves the folder out after %s', async (_, error) => {
    const { said } = await searchedWith(error)
    expect(said).toEqual([lines(['b/6', 'b/7', 'b/8']), `${name}: /db/a: connection reset\n`, 2])
  })
})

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
import { DatabaseSync, type StatementSync } from 'node:sqlite'
import { describe, expect, it, vi } from 'vitest'
import { StreamModule } from '../../../rs/wasm/stream_module.ts'
import { enoent } from '../../../errors/fs.ts'
import {
  type FileEntry,
  type FileSearchQuery,
  FileStat,
  FileType,
  Limit,
  LINK_TARGET_KEY,
  type PathSpec,
  SearchMode,
  SearchSyntax,
} from '../../../types.ts'
import { ManualClock } from '../../../utils/clock.ts'
import { mountedPath, normalize } from '../../../utils/key_prefix.ts'
import { VFS } from '../../../vfs/base.ts'
import { RAMVFS } from '../../../vfs/ram/ram.ts'
import type { FileSearchControls, Handed } from '../../../vfs/types.ts'
import { Workspace } from '../../../workspace/workspace/workspace.ts'
import { compareCodePoints } from '../../../stdlib/str.ts'

interface Fixture {
  documents: Record<'a' | 'child/b' | 'other', string>
  unrelated: number
  decoy: string
  literals: [string, string[]][]
  regexDocuments: Record<string, string>
  regexCases: [string, string[] | null, boolean, string, number, string[]][]
  setupSql: string[]
  indexSql: string
  rankSql: string
  commands: Record<'rg' | 'grep' | 'grepAlternatives' | 'column' | 'word', string>
}

const FIXTURE = JSON.parse(
  readFileSync(
    new URL('../../../../../../../integ/fixtures/search/sqlite-bm25.json', import.meta.url),
    'utf8',
  ),
) as Fixture
const CASES = FIXTURE.commands
const DIRECTORIES = new Map([
  ['', new FileStat({ name: '/', type: FileType.DIRECTORY })],
  ['child', new FileStat({ name: 'child', type: FileType.DIRECTORY })],
])

function fileStat(key: string, size: number | null): FileStat {
  return new FileStat({ name: key.slice(key.lastIndexOf('/') + 1), type: FileType.FILE, size })
}

function ftsQuery(texts: readonly string[]): string {
  return texts.map((text) => `"${text.replaceAll('"', '""')}"`).join(' OR ')
}

interface Options {
  wide?: boolean
  ignore?: boolean
  decline?: boolean
  refuse?: boolean
  fail?: boolean
  inlineCap?: number
  metadata?: 'known' | 'unknown' | 'omitted' | 'partial' | 'opaque' | 'opaque_revision'
}

class SQLiteVFS extends VFS {
  override walkLimit = -1
  readonly db = new DatabaseSync(':memory:')
  readonly selects: string[] = []
  readonly stats: string[] = []
  readonly listings: string[] = []
  readonly reads: string[] = []
  unreadable?: string

  constructor({ wide, ignore }: Options = {}) {
    super({ name: 'documents' })
    for (const sql of FIXTURE.setupSql) this.db.exec(sql)
    const insert = this.db.prepare('INSERT INTO documents VALUES (?, ?)')
    for (const [key, body] of Object.entries(FIXTURE.documents)) insert.run(key, body)
    if (wide === true) {
      for (let i = 0; i < FIXTURE.unrelated; i++) {
        insert.run(`unrelated-${String(i)}`, FIXTURE.decoy)
      }
    }
    if (ignore === true) insert.run('.rgignore', 'child/\n')
    this.db.exec(FIXTURE.indexSql)
  }

  select(sql: string): StatementSync {
    this.selects.push(sql)
    return this.db.prepare(sql)
  }

  override stat(path: PathSpec): Promise<FileStat> {
    const key = path.vfsPath
    this.stats.push(key)
    const dir = DIRECTORIES.get(key)
    if (dir !== undefined) return Promise.resolve(dir)
    const row = this.select(
      'SELECT length(CAST(body AS BLOB)) AS size FROM documents WHERE path = ?',
    ).get(key) as { size: number } | undefined
    return row === undefined
      ? Promise.reject(enoent(path))
      : Promise.resolve(fileStat(key, row.size))
  }

  override readdir(path: PathSpec): Promise<FileStat[]> {
    const key = path.vfsPath
    this.listings.push(key)
    if (!DIRECTORIES.has(key)) return Promise.reject(enoent(path))
    const rows = this.select(
      'SELECT path, length(CAST(body AS BLOB)) AS size FROM documents ' +
        "WHERE instr(path, ?1) = 1 AND instr(substr(path, length(?1) + 1), '/') = 0",
    ).all(normalize(key)) as { path: string; size: number }[]
    const files = rows.map((row) => fileStat(row.path, row.size))
    const child = DIRECTORIES.get('child')
    if (key === '' && child !== undefined) files.push(child)
    return Promise.resolve(files.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)))
  }

  override read(
    path: PathSpec,
    _handed?: Handed,
    offset = 0,
    size: number | null = null,
  ): Promise<Uint8Array> {
    const key = path.vfsPath
    this.reads.push(key)
    if (key === this.unreadable) return Promise.reject(enoent(path))
    const row = this.select('SELECT CAST(body AS BLOB) AS body FROM documents WHERE path = ?').get(
      key,
    ) as { body: Uint8Array } | undefined
    if (row === undefined) return Promise.reject(enoent(path))
    return Promise.resolve(row.body.slice(offset, size === null ? undefined : offset + size))
  }
}

interface SearchRow {
  path: string
  size: number
  content: Uint8Array | null
}

// Twin of test_a_mount_raises_what_its_searches_may_carry.
it.each([
  [null, null, 'rg -l apple /m', [1 << 20]],
  [8 << 20, null, 'rg -l apple /m', [8 << 20]],
  [8 << 20, null, 'grep -rl apple /m', [8 << 20]],
  [0, null, 'rg -l apple /m', [0]],
  // Shared among the folders of a mount a line names, and by no other mount's.
  [8 << 20, null, 'rg -l apple /m/a /m/b', [4 << 20, 4 << 20]],
  [8 << 20, null, 'rg -l apple /m/a /usual', [8 << 20, 1 << 20]],
  // Never more than the workspace may hold.
  [8 << 20, 2 << 20, 'rg -l apple /m', 2 << 20],
])('hands a search %s bytes of %s by %s', async (raised, maxMemory, line, handed) => {
  const budgets: number[] = []
  class Budgeted extends RAMVFS {
    override searchFiles(
      ...[, , { inlineBytes }]: Parameters<VFS['searchFiles']>
    ): Promise<AsyncIterable<FileEntry> | null> {
      budgets.push(inlineBytes)
      return Promise.resolve(null)
    }
  }
  const mount = new Budgeted()
  mount.searchInlineBytes = raised
  for (const folder of ['/a', '/b']) mount.store.dirs.add(folder)
  const ws = new Workspace(
    { '/m': mount, '/usual': new Budgeted() },
    maxMemory === null ? {} : { maxMemory },
  )
  try {
    await ws.shell(line)
    if (typeof handed === 'number') {
      expect(budgets).toHaveLength(1)
      expect(budgets[0]).toBeLessThanOrEqual(handed)
      expect(budgets[0]).toBeGreaterThan(1 << 20)
    } else expect(budgets).toEqual(handed)
  } finally {
    await ws.close()
  }
})

class IndexedSQLiteVFS extends SQLiteVFS {
  override readonly searchCoversTree: boolean
  readonly searches: [string, readonly string[], boolean, boolean][] = []
  readonly containing: string[] = []
  readonly yielded: string[] = []
  activeCursors = 0

  constructor(readonly options: Options = {}) {
    super(options)
    this.searchCoversTree = options.ignore !== true
  }

  override searchFiles(
    scope: PathSpec,
    { texts, ignoreCase, wholeWord }: Parameters<VFS['searchFiles']>[1],
    { inlineBytes }: Parameters<VFS['searchFiles']>[2],
  ): Promise<AsyncIterable<FileEntry> | null> {
    this.searches.push([scope.virtual, texts, ignoreCase, wholeWord])
    if (this.options.refuse === true && texts.length === 0) {
      return Promise.reject(new Error('search a word of 3 or more letters'))
    }
    if (
      this.options.decline === true ||
      texts.length === 0 ||
      texts.some((text) => text.length < 3)
    ) {
      return Promise.resolve(null)
    }
    const remaining = Math.min(inlineBytes, this.options.inlineCap ?? inlineBytes)
    return Promise.resolve(this.candidates(scope, texts, remaining))
  }

  private async *candidates(
    scope: PathSpec,
    texts: readonly string[],
    remaining: number,
  ): AsyncIterable<FileEntry> {
    this.activeCursors += 1
    try {
      const rows = this.select(FIXTURE.rankSql).iterate(
        remaining,
        ftsQuery(texts),
        normalize(scope.vfsPath),
      ) as Iterable<SearchRow>
      let first = true
      let parent = DIRECTORIES.get('child')
      for (const { path, size, content } of rows) {
        if (parent !== undefined && !scope.vfsPath && path.startsWith('child/')) {
          yield { path: mountedPath(scope, '/child'), stat: parent }
          parent = undefined
        }
        if (this.options.fail === true && !first) throw new Error('search cursor failed')
        first = false
        let data: Uint8Array | undefined
        if (content !== null && size <= remaining) {
          remaining -= size
          data = content
        }
        let stat: FileStat | undefined = fileStat(path, size)
        if (path === 'a') {
          if (this.options.metadata === 'unknown') stat = fileStat(path, null)
          if (this.options.metadata === 'opaque') stat = stat.with({ extra: { id: 42n } })
          if (this.options.metadata === 'opaque_revision')
            stat = stat.with({ extra: { id: 42n }, revision: 'v1' })
          if (this.options.metadata === 'omitted') stat = undefined
          if (this.options.metadata === 'partial') data = data?.slice(0, 2)
        }
        this.yielded.push(path)
        yield Promise.resolve({
          path: mountedPath(scope, `/${path}`),
          ...(stat === undefined ? {} : { stat }),
          ...(data === undefined ? {} : { content: data }),
        })
      }
    } finally {
      this.activeCursors -= 1
    }
  }

  override filesContaining(path: PathSpec, text: string): Promise<PathSpec[] | null> {
    this.containing.push(text)
    if (text.length < 3) return Promise.resolve(null)
    const rows = this.select(FIXTURE.rankSql).all(0, ftsQuery([text]), normalize(path.vfsPath)) as {
      path: string
    }[]
    return Promise.resolve(rows.map((row) => mountedPath(path, `/${row.path}`)))
  }
}

class NativeLinkSQLiteVFS extends IndexedSQLiteVFS {
  readonly link = new FileStat({
    name: 'a',
    type: FileType.SYMLINK,
    extra: { [LINK_TARGET_KEY]: 'target' },
  })

  override stat(path: PathSpec): Promise<FileStat> {
    return path.vfsPath === this.link.name ? Promise.resolve(this.link) : super.stat(path)
  }

  override async readdir(path: PathSpec): Promise<FileStat[]> {
    return (await super.readdir(path)).map((row) =>
      !path.vfsPath && row.name === this.link.name ? this.link : row,
    )
  }
}

async function shell(vfs: SQLiteVFS, command: string): Promise<[string, string, number]> {
  const workspace = new Workspace({ '/db': vfs })
  try {
    const result = await workspace.shell(command)
    const decoder = new TextDecoder()
    return [decoder.decode(result.stdout), decoder.decode(result.stderr), result.exitCode]
  } finally {
    await workspace.close()
    vfs.db.close()
  }
}

function seedRegexDocuments(vfs: SQLiteVFS): void {
  const insert = vfs.db.prepare('INSERT INTO documents VALUES (?, ?)')
  for (const [key, body] of Object.entries(FIXTURE.regexDocuments)) insert.run(key, body)
  vfs.db.exec(FIXTURE.indexSql)
}

describe('grouped search through Workspace.shell', () => {
  it('bounds candidate metadata across scopes', async () => {
    // On the clock, how many rows each folder's search has read when the
    // memory they share runs out depends on the host's speed.
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0)
    const db = new IndexedSQLiteVFS({ inlineCap: 0 })
    const ws = new Workspace({ '/db': db }, { maxMemory: 64 * 1024 })
    try {
      const insert = db.db.prepare('INSERT INTO documents VALUES (?, ?)')
      for (let i = 0; i < 140; i++) insert.run(`child/doc-${String(i)}`, 'transcript')
      db.db.exec(FIXTURE.indexSql)
      const result = await ws.shell('grep -rq transcript /db /db/child')
      expect(new TextDecoder().decode(result.stderr)).toContain('memory exhausted')
      expect(result.stdout.byteLength).toBe(0)
      expect(result.exitCode).toBe(2)
      expect(db.searches).toHaveLength(2)
      expect(db.yielded.length).toBeLessThan(2 * 140)
      expect(db.activeCursors).toBe(0)
      expect(db.containing).toEqual([])
    } finally {
      clock.mockRestore()
      await ws.close()
      db.db.close()
    }
  })

  it.each([
    ['grep', false],
    ['rg', false],
    ['grep', true],
    ['rg', true],
  ] as const)('shares one %s engine for lookup and matching (failure=%s)', async (name, fail) => {
    const open = vi.spyOn(StreamModule.prototype, 'open')
    try {
      const db = new IndexedSQLiteVFS({ fail })
      const [, , code] = await shell(db, CASES[name])
      expect(code).toBe(fail ? 2 : 0)
      expect(db.searches).toHaveLength(1)
      const opened = open.mock.results.filter((_, i) => open.mock.calls[i]?.[0] === name)
      expect(opened).toHaveLength(1)
      const [exports, handle] = opened[0]?.value as ReturnType<StreamModule['open']>
      // A call on a handle that was closed is refused.
      expect(exports.mirage_rs_drain(handle)).toBe(1)
    } finally {
      open.mockRestore()
    }
  })

  it.each(Object.entries(CASES))('%s matches the shell with one SELECT', async (name, command) => {
    const db = new IndexedSQLiteVFS({ wide: true })
    const ordinary = new SQLiteVFS({ wide: true })
    const result = await shell(db, command)
    expect(result).toEqual(await shell(ordinary, command))
    const [stdout, stderr, code] = result
    expect([stderr, code]).toEqual(['', 0])
    const paths = stdout
      .trimEnd()
      .split('\n')
      .map((line) => line.split(':', 1)[0])
    expect(new Set(paths)).toEqual(
      new Set(name === 'column' ? ['/db/child/b'] : ['/db/a', '/db/child/b']),
    )
    expect(db.searches).toHaveLength(1)
    const [scope, terms, ignoreCase, wholeWord] = db.searches[0] ?? []
    expect([scope, ignoreCase, wholeWord]).toEqual([
      '/db',
      name !== 'column',
      name === 'column' || name === 'word',
    ])
    expect(terms).toEqual(
      name === 'rg' || name === 'grepAlternatives'
        ? ['transcript', 'reconciliation']
        : ['transcript'],
    )
    expect(db.selects).toEqual([FIXTURE.rankSql])
    expect([db.listings, db.reads, db.containing]).toEqual([[], [], []])
    expect(db.stats.filter((key) => key !== '')).toEqual([])
    expect(db.activeCursors).toBe(0)
    if (name === 'rg') {
      expect(db.yielded).toEqual(['child/b', 'a'])
      expect(stdout.startsWith('/db/a:')).toBe(true)
      expect(ordinary.reads).toHaveLength(Object.keys(FIXTURE.documents).length + FIXTURE.unrelated)
    }
  })

  it.each([false, true])(
    'preserves aged unrelated writes precisely (overflow=%s)',
    async (overflow) => {
      const clock = new ManualClock()
      const db = new IndexedSQLiteVFS()
      const workspace = new Workspace({ '/db': db }, { clock })
      const original = db.searchFiles.bind(db)
      vi.spyOn(db, 'searchFiles').mockImplementation(async (scope, query, controls) => {
        const redirect = await workspace.shell('echo discarded > /dev/null')
        expect(redirect.exitCode).toBe(0)
        if (overflow) {
          for (let index = 0; index < 128; index++)
            workspace.registry.changes.note(`/elsewhere${String(index)}`)
        }
        clock.advance(1)
        return original(scope, query, controls)
      })
      try {
        const result = await workspace.shell(CASES.rg)
        const decoder = new TextDecoder()
        expect([
          decoder.decode(result.stdout),
          decoder.decode(result.stderr),
          result.exitCode,
        ]).toEqual(await shell(new SQLiteVFS(), CASES.rg))
        // Past the change log's bound every path counts as changed, so the
        // search is asked once more before the walk.
        expect(db.searches).toHaveLength(overflow ? 2 : 1)
        expect(db.listings.length > 0).toBe(overflow)
        expect(new Set(db.reads)).toEqual(new Set(overflow ? Object.keys(FIXTURE.documents) : []))
      } finally {
        await workspace.close()
        db.db.close()
      }
    },
  )

  it.each([true, false])(
    'keeps explicit walk bounds with searchLimit (override %s)',
    async (override) => {
      const db = new IndexedSQLiteVFS()
      db.searchLimit = override ? 5 : 1
      const commandLimits = override ? { rg: new Limit({ walkLimit: 1 }) } : {}
      const workspace = new Workspace({ '/db': db }, { commandLimits })
      try {
        const result = await workspace.shell(CASES.rg)
        expect(result.exitCode).toBe(2)
        expect(new TextDecoder().decode(result.stdout)).toMatch(/^\/db\/a:/)
        expect(new TextDecoder().decode(result.stderr)).toContain('stopped after 1 files')
        expect([db.reads, db.listings]).toEqual([[], []])
      } finally {
        await workspace.close()
        db.db.close()
      }
    },
  )

  it.each(FIXTURE.literals)('uses complete literals for %s', async (command, texts) => {
    const db = new IndexedSQLiteVFS()
    const result = await shell(db, command)
    expect(result).toEqual(await shell(new SQLiteVFS(), command))
    expect(result[0]).not.toBe('')
    expect(result[2]).toBe(0)
    expect(db.searches).toEqual([['/db', texts, true, false]])
    expect(db.selects).toEqual([FIXTURE.rankSql])
    expect([db.containing, db.listings, db.reads]).toEqual([[], [], []])
  })

  it.each(FIXTURE.regexCases)(
    'matches the same scan with grouped regex fragments for %s',
    async (command, texts, ignoreCase, stdout, code, reads) => {
      const indexed = new IndexedSQLiteVFS()
      const ordinary = new SQLiteVFS()
      seedRegexDocuments(indexed)
      seedRegexDocuments(ordinary)
      const result = await shell(indexed, command)
      expect(result).toEqual(await shell(ordinary, command))
      expect(result).toEqual([stdout, '', code])
      expect(indexed.containing).toEqual([])
      if (texts === null) {
        expect(indexed.searches).toEqual([['/db', [], false, false]])
        expect(indexed.listings.length).toBeGreaterThan(0)
        expect(indexed.selects).not.toContain(FIXTURE.rankSql)
      } else {
        expect(indexed.searches).toEqual([['/db', texts, ignoreCase, false]])
        expect(indexed.selects.filter((sql) => sql === FIXTURE.rankSql)).toHaveLength(1)
        expect(indexed.listings).toEqual([])
        expect(indexed.reads).toEqual(reads)
      }
    },
  )

  it('narrows a declined regex search through files_containing', async () => {
    const db = new IndexedSQLiteVFS({ decline: true })
    seedRegexDocuments(db)
    const [example] = FIXTURE.regexCases
    if (example === undefined) throw new Error('Missing grouped regex example')
    const [command, texts, , stdout, code] = example
    expect(await shell(db, command)).toEqual([stdout, '', code])
    expect(db.searches).toEqual([['/db', texts, false, false]])
    expect(db.containing).toEqual(texts)
    expect([...db.reads].sort()).toEqual([
      'other',
      'regex-a',
      'regex-b',
      'regex-both',
      'regex-decoy',
      'regex-fold',
    ])
  })

  it.each(['NEEDLE', '(NEEDLE)'])(
    'uses substrings for rg ASCII word boundaries in %s',
    async (pattern) => {
      const db = new IndexedSQLiteVFS()
      const command = `rg --no-unicode -wl '${pattern}' /db`
      expect(await shell(db, command)).toEqual(['/db/other\n', '', 0])
      expect(db.searches).toEqual([['/db', ['NEEDLE'], false, false]])
      expect([db.listings, db.reads]).toEqual([[], []])
    },
  )

  it.each([
    'grep -rc transcript /db',
    'grep -rL transcript /db',
    'grep -rv transcript /db',
    'rg --files-without-match transcript /db',
  ])('keeps files without matches when needed for %s', async (command) => {
    const db = new IndexedSQLiteVFS()
    const result = await shell(db, command)
    expect(result).toEqual(await shell(new SQLiteVFS(), command))
    expect(result[0]).toContain('/db/other')
    expect(db.listings.length).toBeGreaterThan(0)
  })

  it.each([
    ['-a --files-without-match', true],
    ['-a -c --include-zero', true],
    ['--text --count-matches --include-zero', true],
    ['-a --no-text --files-without-match', false],
    ['-a --binary -c --include-zero', false],
    ['-a -v -c --include-zero', false],
  ] as const)(
    'keeps rg misses without reading them in text mode for %s',
    async (flags, useIndex) => {
      const db = new IndexedSQLiteVFS()
      const ordinary = new SQLiteVFS()
      for (const vfs of [db, ordinary]) {
        const insert = vfs.db.prepare('INSERT INTO documents VALUES (?, ?)')
        insert.run('nul-hit', 'Transcript\0Transcript\n')
        insert.run('nul-miss', '\0nothing\n')
        insert.run('empty', '')
        vfs.db.exec(FIXTURE.indexSql)
        // Binary extensions need a real read even when the index omits them.
        insert.run('payload.bin', 'Transcript')
      }
      const command = `rg --sort path ${flags} Transcript /db`
      const result = await shell(db, command)
      expect(result).toEqual(await shell(ordinary, command))
      expect(result.slice(1)).toEqual(['', 0])
      expect(db.listings).toEqual(['', 'child'])
      if (useIndex) {
        expect(db.searches).toEqual([['/db', ['Transcript'], false, false]])
        // FTS also returns child/b, whose lowercase transcript fails rg.
        expect([...db.yielded].sort()).toEqual(['a', 'child/b', 'nul-hit'])
        expect(db.reads).toEqual(['payload.bin'])
      } else {
        expect([db.searches, db.containing]).toEqual([[['/db', [], false, false]], []])
        expect(db.reads).toContain('nul-miss')
      }
    },
  )

  it('falls back to files_containing on a decline and trusts an empty result', async () => {
    const db = new IndexedSQLiteVFS({ decline: true })
    expect(await shell(db, CASES.rg)).toEqual(await shell(new SQLiteVFS(), CASES.rg))
    expect(db.searches).toHaveLength(1)
    const terms = db.searches[0]?.[1] ?? []
    expect(terms).toEqual(['transcript', 'reconciliation'])
    expect(db.containing).toEqual(['cript', 'reconciliation'])
    expect(db.selects.filter((sql) => sql === FIXTURE.rankSql)).toHaveLength(db.containing.length)

    const empty = new IndexedSQLiteVFS()
    expect(await shell(empty, 'grep -rin absent /db')).toEqual(['', '', 1])
    expect(empty.selects).toEqual([FIXTURE.rankSql])
    expect([empty.containing, empty.listings, empty.reads]).toEqual([[], [], []])
  })

  it.each(['grep -rl signed /db', 'rg --no-ignore -q signed /db'])(
    'skips native symlinks in files_containing candidates for %s',
    async (command) => {
      const db = new NativeLinkSQLiteVFS({ decline: true })
      expect(await shell(db, command)).toEqual(['', '', 1])
      expect(db.containing).toEqual(['signed'])
      expect(db.reads).toEqual([])
    },
  )

  it.each([
    ['grep -rc signed /db/child /db/a', '/db/child/b:0\n/db/a:1\n'],
    ['rg signed /db/a /db/child', '/db/a:Transcript signed\n'],
  ])('falls back to files_containing without walk budget: %s', async (command, stdout) => {
    const db = new IndexedSQLiteVFS({ decline: true })
    db.walkLimit = 0
    db.searchLimit = 4
    expect(await shell(db, command)).toEqual([stdout, '', 0])
    expect(db.containing).toEqual(['signed'])
    expect(db.reads).toEqual(['a'])
  })

  it('refuses the directory without listing when both indexes decline', async () => {
    const db = new IndexedSQLiteVFS({ decline: true })
    db.walkLimit = 0
    db.searchLimit = 4
    expect(await shell(db, 'rg -il kit /db/child /db/other')).toEqual([
      '/db/other\n',
      'rg: /db/child: stopped after 0 files (walk_limit); narrow the path\n',
      2,
    ])
    expect(db.containing).toEqual(['it'])
    expect(db.listings).toEqual([])
    expect(db.reads).toEqual(['other'])
  })

  it('runs no other search of a refused folder', async () => {
    const db = new IndexedSQLiteVFS({ refuse: true })
    expect(await shell(db, 'grep -rlF no /db')).toEqual([
      '',
      'grep: /db: search a word of 3 or more letters\n',
      2,
    ])
    expect([db.containing, db.reads]).toEqual([[], []])
  })

  // A folder only the index may search is still asked first, so the mount's
  // message, not the walk limit, tells the agent what to narrow.
  it.each(['grep -rl ne /db', 'rg -l ne /db', 'grep -rlv needle /db', 'rg -lv needle /db'])(
    '%s keeps a refusal message without walk budget',
    async (line) => {
      const db = new IndexedSQLiteVFS({ refuse: true })
      db.walkLimit = 0
      db.searchLimit = 4
      expect(await shell(db, line)).toEqual([
        '',
        `${line.split(' ')[0] ?? ''}: /db: search a word of 3 or more letters\n`,
        2,
      ])
      expect([db.listings, db.reads]).toEqual([[], []])
    },
  )

  it.each([
    { term: 'needles', hint: 'needle', reads: ['other'] },
    { term: 'kit', hint: 'it', reads: ['a', 'child/b', 'other'] },
  ])('keeps Unicode matches when grouped search declines $term', async ({ term, hint, reads }) => {
    const db = new IndexedSQLiteVFS({ decline: true })
    expect(await shell(db, `rg -il ${term} /db`)).toEqual(['/db/other\n', '', 0])
    expect(db.searches).toEqual([['/db', [term], true, false]])
    expect(db.containing).toEqual([hint])
    // The read-ahead may fetch a folder's files before the walk enters the
    // next folder, so the backend sees them in its own order.
    expect([...db.reads].sort(compareCodePoints)).toEqual(reads)
  })

  it('never sends Unicode-only grep hints to files_containing', async () => {
    const db = new IndexedSQLiteVFS({ decline: true })
    expect(await shell(db, 'LC_ALL=C.UTF-8 grep -ril kit /db')).toEqual(['/db/other\n', '', 0])
    expect(db.searches).toEqual([['/db', ['kit'], true, false]])
    expect(db.containing).toEqual([])
    expect([...db.reads].sort(compareCodePoints)).toEqual(['a', 'child/b', 'other'])
  })

  it('closes a failed cursor without publishing or retrying hits', async () => {
    const db = new IndexedSQLiteVFS({ fail: true })
    const [stdout, stderr, code] = await shell(db, CASES.rg)
    expect(stdout).toBe('')
    expect(stderr).toContain('search cursor failed')
    expect(code).toBe(2)
    expect(db.yielded).toEqual(['child/b'])
    expect(db.activeCursors).toBe(0)
    expect(db.selects).toEqual([FIXTURE.rankSql])
    expect([db.containing, db.listings, db.reads]).toEqual([[], [], []])
  })

  it('respects ignore files when the index has no tree coverage', async () => {
    const db = new IndexedSQLiteVFS({ ignore: true })
    const result = await shell(db, CASES.rg)
    expect(result).toEqual(await shell(new SQLiteVFS({ ignore: true }), CASES.rg))
    expect(result[0].startsWith('/db/a:')).toBe(true)
    expect(result[0]).not.toContain('/db/child/b:')
    expect(db.listings.length).toBeGreaterThan(0)
  })

  it.each(['grep', 'rg'] as const)(
    'preserves %s read errors without tree coverage',
    async (name) => {
      const db = new IndexedSQLiteVFS({ ignore: true })
      const ordinary = new SQLiteVFS({ ignore: true })
      db.unreadable = 'other'
      ordinary.unreadable = 'other'
      const result = await shell(db, CASES[name])
      expect(result).toEqual(await shell(ordinary, CASES[name]))
      expect(result[1]).toContain('/db/other')
      expect(result[2]).toBe(2)
      expect(db.searches).toHaveLength(1)
      expect(db.reads).not.toContain('a')
    },
  )

  it.each(['unknown', 'omitted', 'partial', 'opaque', 'opaque_revision'] as const)(
    'preserves the result with %s candidate metadata or content',
    async (metadata) => {
      const db = new IndexedSQLiteVFS({ metadata })
      expect(await shell(db, CASES.grep)).toEqual(await shell(new SQLiteVFS(), CASES.grep))
      expect(db.selects.filter((sql) => sql === FIXTURE.rankSql)).toHaveLength(1)
      if (metadata === 'partial' || metadata === 'opaque_revision') expect(db.reads).toEqual(['a'])
      if (metadata === 'omitted' || metadata === 'opaque') {
        expect(db.stats).toContain('a')
        expect(db.reads).toEqual([])
      }
    },
  )

  it.each([1024, 0])(
    'checks unknown candidate sizes for --max-filesize with inline cap %s',
    async (inlineCap) => {
      const command = 'rg --max-filesize 10 transcript /db'
      const db = new IndexedSQLiteVFS({ metadata: 'unknown', inlineCap })
      expect(await shell(db, command)).toEqual(await shell(new SQLiteVFS(), command))
      expect(db.stats).toContain('a')
      expect(db.stats).not.toContain('child/b')
      expect([db.reads, db.listings]).toEqual([[], []])
    },
  )

  it('reads contents over the inline budget individually', async () => {
    const inlineCap = new TextEncoder().encode(FIXTURE.documents['child/b']).byteLength
    const db = new IndexedSQLiteVFS({ inlineCap })
    expect(await shell(db, CASES.rg)).toEqual(await shell(new SQLiteVFS(), CASES.rg))
    expect(db.yielded).toEqual(['child/b', 'a'])
    expect(db.reads).toEqual(['a'])
    expect(db.listings).toEqual([])
  })

  it.each([
    ['grep', true],
    ['grep', false],
    ['rg', true],
    ['rg', false],
  ] as const)('charges %s candidate reads once with inline content %s', async (name, inline) => {
    const indexed = new IndexedSQLiteVFS(inline ? {} : { inlineCap: 0 })
    const ordinary = new SQLiteVFS()
    indexed.walkLimit = ordinary.walkLimit = 1
    const result = await shell(indexed, CASES[name])
    expect(result).toEqual(await shell(ordinary, CASES[name]))
    expect(result[1]).toContain('walk_limit')
    expect(result[0]).not.toContain('/db/child/b:')
    expect(indexed.reads).toEqual(inline ? [] : ['a'])
    expect(indexed.selects.filter((sql) => sql === FIXTURE.rankSql)).toHaveLength(1)
    expect(indexed.listings).toEqual([])
  })

  it.each(['/db/child', '/db/child /db'])(
    'keeps hits within each operand in %s',
    async (operands) => {
      const command = `grep -rin transcript ${operands}`
      const db = new IndexedSQLiteVFS()
      const result = await shell(db, command)
      expect(result).toEqual(await shell(new SQLiteVFS(), command))
      if (operands === '/db/child') {
        expect(result).toEqual(['/db/child/b:1:reconciliation and transcript complete\n', '', 0])
        expect(db.yielded).toEqual(['child/b'])
      }
    },
  )
})

class AdmittingSQLiteVFS extends IndexedSQLiteVFS {
  override readonly handed = { searchFiles: ['index'] } as const
  readonly queries: Parameters<VFS['searchFiles']>[1][] = []
  readonly controls: Parameters<VFS['searchFiles']>[2][] = []

  override searchFiles(
    scope: PathSpec,
    query: Parameters<VFS['searchFiles']>[1],
    controls: Parameters<VFS['searchFiles']>[2],
  ): Promise<AsyncIterable<FileEntry> | null> {
    this.queries.push(query)
    this.controls.push(controls)
    return super.searchFiles(scope, query, controls)
  }
}

describe('file search query', () => {
  it('forwards line cancellation to the search hook', async () => {
    const db = new IndexedSQLiteVFS()
    const workspace = new Workspace({ '/db': db })
    const controller = new AbortController()
    let searchSignal: AbortSignal | undefined
    vi.spyOn(db, 'searchFiles').mockImplementation((_scope, _query, controls) => {
      searchSignal = controls.signal
      controller.abort()
      return Promise.resolve(null)
    })
    try {
      await expect(workspace.shell(CASES.rg, { signal: controller.signal })).rejects.toMatchObject({
        name: 'AbortError',
      })
      expect(searchSignal?.aborted).toBe(true)
    } finally {
      await workspace.close()
      db.db.close()
    }
  })

  it.each([
    [
      'grep -rl --include=b --exclude-dir=skip transcript /db',
      [
        ['child/b', false],
        ['child', true],
      ],
      [
        ['a', false],
        ['skip', true],
      ],
    ],
    [
      "rg -l -g '!child/' -g '!*.gguf' transcript /db",
      [
        ['a', false],
        ['other', true],
      ],
      [
        ['child', true],
        ['m.gguf', false],
      ],
    ],
  ] as const)('is handed what the walk of %s searches', async (command, kept, dropped) => {
    const db = new AdmittingSQLiteVFS()
    expect(await shell(db, command)).toEqual(await shell(new SQLiteVFS(), command))
    expect(db.queries).toHaveLength(1)
    const query = db.queries[0]
    if (query === undefined) throw new Error('missing file search query')
    expect(db.controls[0]?.handed?.index).toBeDefined()
    const admits = (key: string, isDir: boolean) =>
      isDir ? query.shouldEnterDirectory(key) : query.shouldSearchFile(key)
    expect(kept.every(([key, isDir]) => admits(key, isDir))).toBe(true)
    expect(dropped.some(([key, isDir]) => admits(key, isDir))).toBe(false)
  })

  it('builds one query per distinct scope with shared frozen terms', async () => {
    const db = new AdmittingSQLiteVFS()
    const command =
      "rg -l --max-depth 1 --max-filesize 100 'transcript|needle.zzz' /db /db/child /db/child"
    expect(await shell(db, command)).toEqual(await shell(new SQLiteVFS(), command))
    expect(db.searches.map(([scope]) => scope)).toEqual(['/db', '/db/child'])
    expect(db.queries).toHaveLength(2)
    const [root, child] = db.queries
    if (root === undefined || child === undefined) throw new Error('missing file search query')
    expect(root).not.toBe(child)
    expect([root.maxFilesize, child.maxFilesize]).toEqual([100, 100])
    expect(root.shouldSearchFile('child/b')).toBe(true)
    expect(child.shouldSearchFile('child/b')).toBe(false)
    expect(root.shouldEnterDirectory('child')).toBe(true)
    expect(child.shouldEnterDirectory('child')).toBe(false)

    expect(root.texts).toBe(child.texts)
    expect(root.patterns).toBe(child.patterns)
    expect(Object.isFrozen(root)).toBe(true)
    expect(Object.isFrozen(child)).toBe(true)
    expect(Object.isFrozen(root.texts)).toBe(true)
  })

  it('keeps directory checks at max count zero for rg', async () => {
    const db = new AdmittingSQLiteVFS()
    expect(await shell(db, 'rg -l -m0 --max-filesize 1 transcript /db')).toEqual(['', '', 1])
    expect(db.queries).toHaveLength(1)
    const [query] = db.queries
    if (query === undefined) throw new Error('missing file search query')
    expect(query.maxFilesize).toBeUndefined()
    expect(query.shouldEnterDirectory('child')).toBe(true)
    expect(query.shouldSearchFile('a')).toBe(false)
    expect(query.shouldSearchFile('child/b')).toBe(false)
  })

  it('lists files without matches for grep -rL -m0', async () => {
    const command = 'grep -rL -m0 transcript /db'
    const db = new AdmittingSQLiteVFS()
    const result = await shell(db, command)
    expect(result).toEqual(await shell(new SQLiteVFS(), command))
    expect(result[0].trim().split('\n').sort()).toEqual(['/db/a', '/db/child/b', '/db/other'])
    // Without -L, grep looks at no operand.
    const idle = new AdmittingSQLiteVFS()
    expect(await shell(idle, 'grep -rl -m0 transcript /db')).toEqual(['', '', 1])
    expect(idle.queries).toEqual([])
  })
})

type CandidatePlan = (scope: PathSpec, query: FileSearchQuery) => string[] | null

class PatternSQLiteVFS extends SQLiteVFS {
  override readonly searchCoversTree = true
  readonly queries: [string, FileSearchQuery][] = []
  readonly candidateCounts: (number | null)[] = []
  bytesInlined = 0

  constructor(
    protected readonly documents: Record<string, string>,
    private readonly plan?: CandidatePlan,
    private readonly inline = false,
  ) {
    super()
    this.db.exec('DELETE FROM documents')
    const insert = this.db.prepare('INSERT INTO documents VALUES (?, ?)')
    for (const [key, body] of Object.entries(documents)) insert.run(key, body)
    this.db.exec(FIXTURE.indexSql)
  }

  override searchFiles(
    scope: PathSpec,
    query: FileSearchQuery,
    controls: FileSearchControls,
  ): Promise<AsyncIterable<FileEntry> | null> {
    this.queries.push([scope.virtual, query])
    const keys = this.plan?.(scope, query) ?? null
    this.candidateCounts.push(keys?.length ?? null)
    return Promise.resolve(keys === null ? null : this.entries(scope, keys, controls.inlineBytes))
  }

  private async *entries(scope: PathSpec, keys: string[], room: number): AsyncIterable<FileEntry> {
    const encoder = new TextEncoder()
    for (const key of keys) {
      const data = encoder.encode(this.documents[key])
      const inline = this.inline && data.byteLength <= room
      if (inline) {
        room -= data.byteLength
        this.bytesInlined += data.byteLength
      }
      yield Promise.resolve({
        path: mountedPath(scope, '/' + key),
        stat: fileStat(key, data.byteLength),
        ...(inline ? { content: data } : {}),
      })
    }
  }
}

class RenderedIgnoreVFS extends PatternSQLiteVFS {
  override readonly renderers = { '.ignore': 'readIgnore' }

  readIgnore(): Promise<Uint8Array> {
    return Promise.resolve(new TextEncoder().encode('a\n'))
  }
}

describe.each(['rg -qw', 'grep -rqw'])('%s on inline search candidates', (command) => {
  it.each([
    [true, 'needle\n', 1],
    [true, 'needlework\n', 2],
    [false, 'needle\n', 3],
  ] as const)(
    'checks the hit before stopping (ordered %s, first %j)',
    async (ordered, first, expected) => {
      const docs = { a: first, b: 'needle\n', c: 'needle\n' }
      const db = Object.assign(new PatternSQLiteVFS(docs, () => Object.keys(docs), true), {
        searchInWalkOrder: ordered,
      })
      expect(await shell(db, command + ' needle /db')).toEqual(['', '', 0])
      expect(db.bytesInlined).toBe(Object.values(docs).slice(0, expected).join('').length)
    },
  )

  it('keeps the cursor when a listing is required', async () => {
    const docs = { 'a.md': 'needle\n', 'b.md': 'needle\n' }
    const db = Object.assign(new PatternSQLiteVFS(docs, () => Object.keys(docs), true), {
      searchInWalkOrder: true,
      searchable: ['*.md'],
    })
    expect(await shell(db, command + ' needle /db')).toEqual(['', '', 0])
    expect(db.bytesInlined).toBe(Object.values(docs).join('').length)
    expect(db.listings.length).toBeGreaterThan(0)
    expect(db.reads).toEqual([])
  })

  it('bounds false positive probes', async () => {
    const docs: Record<string, string> = {}
    for (let i = 0; i < 64; i++) docs['a' + String(i).padStart(2, '0')] = 'x'
    Object.assign(docs, { b: 'needle\n', c: 'needle\n' })
    const db = Object.assign(new PatternSQLiteVFS(docs, () => Object.keys(docs), true), {
      searchInWalkOrder: true,
    })
    expect(await shell(db, command + ' needle /db')).toEqual(['', '', 0])
    expect(db.bytesInlined).toBe(Object.values(docs).join('').length)
  })
})

it.each([
  ['rg -q', 1],
  ['grep -rq', 0],
])('%s and the rules that sort after a match', async (command, code) => {
  const docs = { '+a': 'needle\n', '.ignore': '+a\n', b: 'other\n' }
  const db = Object.assign(new PatternSQLiteVFS(docs, () => Object.keys(docs), true), {
    searchInWalkOrder: true,
  })
  expect(await shell(db, command + ' needle /db')).toEqual(['', '', code])
})

/** An index that names the files holding a text and hands out none. */
class NamingSQLiteVFS extends PatternSQLiteVFS {
  override filesContaining(path: PathSpec, text: string): Promise<PathSpec[] | null> {
    const held = Object.entries(this.documents).filter(([, body]) => body.includes(text))
    return Promise.resolve(held.map(([key]) => mountedPath(path, '/' + key)))
  }
}

class CachingSQLiteVFS extends NamingSQLiteVFS {
  override readonly cachesReads = true
}

it.each([
  ['grep -rl', ''],
  ['rg -l', ''],
  ['grep -rl', '/db/n00 '],
  ['rg -l', '/db/n00 '],
])('%s needle %s/db keeps the limit of its folder', async (name, beside) => {
  const docs: Record<string, string> = {}
  for (let n = 0; n < 40; n++) docs['n' + String(n).padStart(2, '0')] = 'needle\n'
  const db = new NamingSQLiteVFS(docs)
  db.searchLimit = 3
  const [out, err, code] = await shell(db, `${name} needle ${beside}/db`)
  // The named file costs nothing, there or in its folder.
  const found = ['/db/n00', '/db/n01', '/db/n02', '/db/n03']
  expect([...new Set(out.trimEnd().split('\n'))].sort()).toEqual(
    beside === '' ? found.slice(0, 3) : found,
  )
  expect(err).toContain('/db: stopped after 3 files (search_limit)')
  expect(code).toBe(2)
  expect(new Set(db.reads).size).toBeLessThanOrEqual(4)
})

it.each([
  ['grep -rl', 'other\n', 'b'],
  ['rg -l', 'other\n', 'b'],
  ['grep -rl', 'needle\n', 'a'],
  ['rg -l', 'needle\n', 'a'],
])('%s counts a cached file of %j only where the index names it', async (name, body, listed) => {
  const db = new CachingSQLiteVFS({ a: body, b: 'needle\n' })
  db.searchLimit = 1
  const workspace = new Workspace({ '/db': db }, { cache: {} })
  try {
    await workspace.shell('cat /db/a')
    const result = await workspace.shell(`${name} needle /db`)
    expect(result.stdoutText).toBe(`/db/${listed}\n`)
    expect([result.stderrText.includes('search_limit'), result.exitCode]).toEqual(
      listed === 'a' ? [true, 2] : [false, 0],
    )
    expect(db.reads.filter((path) => path === 'a')).toHaveLength(1)
  } finally {
    await workspace.close()
    db.db.close()
  }
})

describe('grouped ignore rules', () => {
  it.each(['.ignore', '.rgignore', '.gitignore'])('reads %s once', async (rule) => {
    const docs = { a: 'needle\n', b: 'needle\n', [rule]: 'b\n' }
    for (const inline of [true, false]) {
      const db = new PatternSQLiteVFS(docs, () => Object.keys(docs), inline)
      db.searchLimit = 1
      expect(await shell(db, 'rg --no-require-git -il needle /db')).toEqual(['/db/a\n', '', 0])
      expect(db.reads).toEqual(inline ? [] : [rule, 'a'])
      expect(db.listings).toEqual([])
    }
  })

  it('prefers rendered ignore rules to inline bytes', async () => {
    const docs = { a: 'needle\n', b: 'needle\n', '.ignore': 'b\n' }
    const db = new RenderedIgnoreVFS(docs, () => Object.keys(docs), true)
    expect(await shell(db, 'rg -il needle /db')).toEqual(['/db/b\n', '', 0])
  })
})

describe('original search patterns', () => {
  it.each([
    [
      'rg -ilw -e foo -e bar -e foo',
      ['foo', 'bar', 'foo'],
      SearchSyntax.RIPGREP,
      [SearchMode.INSENSITIVE, SearchMode.WORD],
    ],
    ['rg -lS -e needle -e OTHER', ['needle', 'OTHER'], SearchSyntax.RIPGREP, []],
    [
      'rg -lS -e needle -e other',
      ['needle', 'other'],
      SearchSyntax.RIPGREP,
      [SearchMode.INSENSITIVE],
    ],
    ["rg -l -e '(?i)other' -e needle", ['(?i)other', 'needle'], SearchSyntax.RIPGREP, []],
    [
      "rg -lU --multiline-dotall 'a.b'",
      ['a.b'],
      SearchSyntax.RIPGREP,
      [SearchMode.DOTALL, SearchMode.MULTILINE],
    ],
    [
      "rg -l -E none --crlf '^needle$'",
      ['^needle$'],
      SearchSyntax.RIPGREP,
      [SearchMode.CRLF, SearchMode.NO_BOM],
    ],
    ['rg -lxw needle', ['needle'], SearchSyntax.RIPGREP, [SearchMode.WORD]],
    [
      'rg -l --no-unicode --binary needle',
      ['needle'],
      SearchSyntax.RIPGREP,
      [SearchMode.BINARY, SearchMode.BYTES],
    ],
    ['rg -l --null-data -a needle', ['needle'], SearchSyntax.RIPGREP, [SearchMode.NUL_RECORDS]],
    ['rg -l --engine auto needle', ['needle'], SearchSyntax.RIPGREP, []],
    [
      "rg -lUF -e 'needle\n' -e ''",
      ['needle\n', ''],
      SearchSyntax.RIPGREP_FIXED,
      [SearchMode.MULTILINE],
    ],
    ["LC_ALL=C grep -rl 'a+b'", ['a+b'], SearchSyntax.GREP_BASIC, [SearchMode.BYTES]],
    [
      "LC_ALL=C grep -rlExw 'a+b'",
      ['a+b'],
      SearchSyntax.GREP_EXTENDED,
      [SearchMode.BYTES, SearchMode.LINE],
    ],
    ["LC_ALL=C grep -rlF 'a+b'", ['a+b'], SearchSyntax.GREP_FIXED, [SearchMode.BYTES]],
    [
      'LC_ALL=C.UTF-8 grep -rlI needle',
      ['needle'],
      SearchSyntax.GREP_BASIC,
      [SearchMode.SKIP_BINARY],
    ],
  ] as const)('names the effective matcher for %s', async (line, patterns, syntax, modes) => {
    const command = line + ' /db'
    const db = new PatternSQLiteVFS(FIXTURE.documents)
    expect(await shell(db, command)).toEqual(await shell(new SQLiteVFS(), command))
    expect(db.queries).toHaveLength(1)
    const [scope, query] = db.queries[0] ?? []
    expect(scope).toBe('/db')
    expect([query?.patterns, query?.syntax, query?.modes]).toEqual([patterns, syntax, modes])
    expect(Object.isFrozen(query?.patterns) && Object.isFrozen(query?.modes)).toBe(true)
  })

  it('keeps inline matches and falls back only for a declined scope without literal hints', async () => {
    const documents = { a: '123-4567\n', 'child/b': '987-6543\n', other: 'miss\n' }
    const command = "rg --sort path -l -d 1 '" + DIGIT_PATTERN + "' /db /db/child"
    const indexed = new PatternSQLiteVFS(
      documents,
      (scope, query) => {
        if (scope.virtual !== '/db/child') return null
        expect(query.patterns).toEqual([DIGIT_PATTERN])
        expect(query.texts).toEqual([])
        return query.shouldSearchFile('b') ? ['child/b'] : []
      },
      true,
    )
    const walk = new PatternSQLiteVFS(documents)
    const result = await shell(indexed, command)
    expect(result).toEqual(await shell(walk, command))
    expect(result).toEqual(['/db/a\n/db/child/b\n', '', 0])
    expect(indexed.queries.map(([scope]) => scope)).toEqual(['/db', '/db/child'])
    const root = indexed.queries[0]?.[1]
    const child = indexed.queries[1]?.[1]
    if (root === undefined || child === undefined) throw new Error('missing file search query')
    expect(root).not.toBe(child)
    expect(root.patterns).toBe(child.patterns)
    expect(root.modes).toBe(child.modes)
    expect(Object.isFrozen(root.patterns) && Object.isFrozen(root.modes)).toBe(true)
    expect(indexed.candidateCounts).toEqual([null, 1])
    expect(indexed.bytesInlined).toBe(documents['child/b'].length)
    expect(new Set(indexed.reads)).toEqual(new Set(['a', 'other']))
  })

  it.each([false, true])('handles no walk budget when indexed is %s', async (indexed) => {
    const db = new PatternSQLiteVFS(
      { a: '123-4567\n' },
      indexed ? digitCandidates : undefined,
      true,
    )
    db.walkLimit = 0
    db.searchLimit = 10
    const [stdout, stderr, status] = await shell(db, "rg -l '" + DIGIT_PATTERN + "' /db")
    if (indexed) {
      expect([stdout, stderr, status]).toEqual(['/db/a\n', '', 0])
    } else {
      expect([stdout, status]).toEqual(['', 2])
      expect(stderr).toContain('stopped after 0 files (walk_limit)')
    }
    expect(db.candidateCounts).toEqual([indexed ? 1 : null])
    expect(db.reads).toEqual([])
  })

  it.each([
    'rg -l -f /db/.literal /db',
    'grep -rlF -f /db/.literal /db',
    'rg -l -f /db/.patterns -e needle /db',
    'rg -l -e needle -f /db/.patterns /db',
    "printf '%s\\n' '" + DIGIT_PATTERN + "' | rg -l -f - /db",
    "printf '%s\\n' '" + DIGIT_PATTERN + "' | rg -l -f - -e needle /db",
    "rg -lP '(?<!un)supported' /db",
    "rg -l --engine auto '(?<!un)supported' /db",
    "rg -l '[' /db",
  ])('withholds originals when provenance or matcher is uncertain: %s', async (line) => {
    const documents = {
      '.literal': 'needle\n',
      '.patterns': DIGIT_PATTERN + '\n',
      a: 'needle\n123-4567\nsupported\n',
    }
    const db = new PatternSQLiteVFS(documents)
    const result = await shell(db, line)
    expect(result).toEqual(await shell(new PatternSQLiteVFS(documents), line))
    if (line === "rg -l '[' /db") {
      expect(result[2]).toBe(2)
      expect(result[1]).not.toBe('')
      expect(db.queries).toEqual([])
    } else {
      const expected = line.startsWith('grep') ? '/db/.literal\n/db/a\n' : '/db/a\n'
      expect(result).toEqual([expected, '', 0])
      if (line.includes('.patterns') || line.includes('-f -')) {
        expect(db.queries).not.toEqual([])
        for (const [, query] of db.queries) expect(query.texts).toEqual([])
      }
      for (const [, query] of db.queries)
        expect([query.patterns, query.syntax, query.modes]).toEqual([null, null, null])
    }
  })

  it.each([
    ['rg --sort path -l', SearchSyntax.RIPGREP],
    ['LC_ALL=C.UTF-8 grep -rlE', SearchSyntax.GREP_EXTENDED],
  ] as const)('rejects reversed decoys before the candidate cap for %s', async (tool, syntax) => {
    const source = 'needle|filler.zzz'
    const paths = Array.from({ length: 160 }, (_, i) => 'f' + String(i).padStart(3, '0'))
    const rows = Object.fromEntries(
      paths.map(
        (key, i) =>
          [key, (i < 150 ? 'zzz!filler' : i < 155 ? 'needle' : 'filler!zzz') + '\n'] as const,
      ),
    )
    const command = tool + " '" + source + "' /db"
    const walk = new PatternSQLiteVFS(rows)
    const expected = await shell(walk, command)
    expect(expected).toEqual([
      paths
        .slice(150)
        .map((key) => '/db/' + key + '\n')
        .join(''),
      '',
      0,
    ])
    expect(walk.candidateCounts).toEqual([null])
    expect(walk.reads).toHaveLength(160)

    for (const [strategy, candidates] of [
      ['literals', 160],
      ['capped literals', null],
      ['regex', 10],
      ['extra', 11],
    ] as const) {
      const db = new PatternSQLiteVFS(rows, (scope, query) => {
        expect(scope.virtual).toBe('/db')
        expect([query.patterns, query.syntax, query.modes]).toEqual([[source], syntax, []])
        expect([query.texts, query.wholeWord, query.ignoreCase]).toEqual([
          ['needle', 'filler'],
          false,
          false,
        ])
        let keys = Object.entries(rows)
          .filter(
            ([key, body]) =>
              query.shouldSearchFile(key) && query.texts.some((term) => body.includes(term)),
          )
          .map(([key]) => key)
        // This fixture only interprets the accepted expression over ASCII LF records.
        if (strategy === 'regex' || strategy === 'extra') {
          const pattern = query.patterns?.[0]
          if (pattern === undefined) throw new Error('missing original pattern')
          const regex = new RegExp(pattern)
          keys = keys.filter((key) => regex.test(rows[key] ?? ''))
        }
        if (strategy !== 'literals' && keys.length > 10) return null
        return strategy === 'extra' ? [...keys, 'f010'] : keys
      })
      expect(await shell(db, command)).toEqual(expected)
      expect(db.candidateCounts).toEqual([candidates])
      expect(db.reads).toHaveLength(candidates ?? 160)
    }
  })
})

const DIGIT_PATTERN = '[0-9]{3}-[0-9]{4}'

function digitCandidates(scope: PathSpec, query: FileSearchQuery): string[] | null {
  if (
    query.syntax !== SearchSyntax.RIPGREP ||
    query.modes?.length !== 0 ||
    query.patterns?.length !== 1 ||
    query.patterns[0] !== DIGIT_PATTERN
  )
    return null
  expect(query.texts).toEqual([])
  return scope.virtual === '/db' && query.shouldSearchFile('a') ? ['a'] : null
}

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
import { StreamModule } from '../../../rs/stream.ts'
import { enoent } from '../../../errors/fs.ts'
import {
  type FileEntry,
  FileStat,
  FileType,
  Limit,
  type PathSpec,
  type Requirement,
} from '../../../types.ts'
import { ManualClock } from '../../../utils/clock.ts'
import { literalGroups } from '../../../utils/file_search.ts'
import { mountedPath, normalize } from '../../../utils/key_prefix.ts'
import { BaseVFS } from '../../../vfs/base.ts'
import type { Handed } from '../../../vfs/types.ts'
import { Workspace } from '../../../workspace/workspace/workspace.ts'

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
const FOLDED_TRANSCRIPT = allOf(foldedSubstring('tran'), foldedSubstring('cript'))
const FOLDED_RECONCILIATION = foldedSubstring('reconciliation')
const REQUIREMENTS = {
  rg: anyOf(FOLDED_TRANSCRIPT, FOLDED_RECONCILIATION),
  grep: foldedSubstring('transcript'),
  grepAlternatives: anyOf(foldedSubstring('transcript'), FOLDED_RECONCILIATION),
  column: substring('transcript'),
  word: FOLDED_TRANSCRIPT,
}
const LITERAL_REQUIREMENTS = [
  foldedSubstring('needle'),
  foldedSubstring('itten'),
  FOLDED_TRANSCRIPT,
  anyOf(FOLDED_TRANSCRIPT, FOLDED_RECONCILIATION, FOLDED_TRANSCRIPT),
  allOf(foldedSubstring('next|relea'), foldedSubstring('e')),
]

function substring(text: string): Requirement {
  return { kind: 'substring', text }
}

function foldedSubstring(text: string): Requirement {
  return { kind: 'folded-substring', text }
}

function allOf(...parts: Requirement[]): Requirement {
  return { kind: 'all-of', parts }
}

function anyOf(...parts: Requirement[]): Requirement {
  return { kind: 'any-of', parts }
}
const DIRECTORIES = new Map([
  ['', new FileStat({ name: '/', type: FileType.DIRECTORY })],
  ['child', new FileStat({ name: 'child', type: FileType.DIRECTORY })],
])

function fileStat(key: string, size: number | null): FileStat {
  return new FileStat({ name: key.slice(key.lastIndexOf('/') + 1), type: FileType.FILE, size })
}

function ftsQuery(groups: readonly (readonly string[])[]): string {
  return groups
    .map((group) => `(${group.map((text) => `"${text.replaceAll('"', '""')}"`).join(' AND ')})`)
    .join(' OR ')
}

interface Options {
  wide?: boolean
  ignore?: boolean
  decline?: boolean
  fail?: boolean
  inlineCap?: number
  metadata?: 'known' | 'unknown' | 'omitted' | 'partial' | 'opaque' | 'opaque_revision'
}

class SQLiteVFS extends BaseVFS {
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

class IndexedSQLiteVFS extends SQLiteVFS {
  override readonly searchCoversTree: boolean
  readonly searches: [string, Requirement | null][] = []
  readonly legacy: string[] = []
  readonly yielded: string[] = []
  activeCursors = 0

  constructor(readonly options: Options = {}) {
    super(options)
    this.searchCoversTree = options.ignore !== true
  }

  override searchFiles(
    scope: PathSpec,
    { requires }: Parameters<BaseVFS['searchFiles']>[1],
    { inlineBytes }: Parameters<BaseVFS['searchFiles']>[2],
  ): Promise<AsyncIterable<FileEntry> | null> {
    this.searches.push([scope.virtual, requires])
    const groups = literalGroups(requires)
    if (this.options.decline === true || groups === null) return Promise.resolve(null)
    const indexable = groups.map((group) =>
      group.map((leaf) => leaf.text).filter((text) => Array.from(text).length >= 3),
    )
    if (indexable.some((group) => group.length === 0)) return Promise.resolve(null)
    const remaining = Math.min(inlineBytes, this.options.inlineCap ?? inlineBytes)
    return Promise.resolve(this.candidates(scope, ftsQuery(indexable), remaining))
  }

  private async *candidates(
    scope: PathSpec,
    match: string,
    remaining: number,
  ): AsyncIterable<FileEntry> {
    this.activeCursors += 1
    try {
      const rows = this.select(FIXTURE.rankSql).iterate(
        remaining,
        match,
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
    this.legacy.push(text)
    if (text.length < 3) return Promise.resolve(null)
    const rows = this.select(FIXTURE.rankSql).all(
      0,
      ftsQuery([[text]]),
      normalize(path.vfsPath),
    ) as {
      path: string
    }[]
    return Promise.resolve(rows.map((row) => mountedPath(path, `/${row.path}`)))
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
    const db = new IndexedSQLiteVFS({ inlineCap: 0 })
    const ws = new Workspace({ '/db': db }, { maxMemory: 64 * 1024 })
    try {
      const insert = db.db.prepare('INSERT INTO documents VALUES (?, ?)')
      for (let i = 0; i < 140; i++) insert.run(`child/doc-${String(i)}`, 'transcript')
      db.db.exec(FIXTURE.indexSql)
      const result = await ws.shell('grep -rq transcript /db /db/child')
      expect(new TextDecoder().decode(result.stderr)).toContain('memory exhausted')
      expect(result.stdout.byteLength).toBe(0)
      expect(result.exitCode).not.toBe(0)
      expect(db.searches).toHaveLength(2)
      expect(db.yielded.length).toBeLessThan(2 * 140)
      expect(db.activeCursors).toBe(0)
      expect(db.legacy).toEqual([])
    } finally {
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
    const open = vi.spyOn(StreamModule.prototype, 'openSync')
    try {
      const db = new IndexedSQLiteVFS({ fail })
      const [, , code] = await shell(db, CASES[name])
      expect(code !== 0).toBe(fail)
      expect(db.searches).toHaveLength(1)
      const opened = open.mock.results.filter((_, i) => open.mock.calls[i]?.[0] === name)
      expect(opened).toHaveLength(1)
      expect(opened[0]).toMatchObject({ type: 'return', value: { live: false } })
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
    expect(db.searches).toEqual([['/db', REQUIREMENTS[name as keyof typeof REQUIREMENTS]]])
    expect(db.selects).toEqual([FIXTURE.rankSql])
    expect([db.listings, db.reads, db.legacy]).toEqual([[], [], []])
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
        expect(db.searches).toHaveLength(1)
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

  it.each(
    FIXTURE.literals.map(([command], index) => [command, LITERAL_REQUIREMENTS[index]] as const),
  )('uses safe literal requirements for %s', async (command, requires) => {
    const db = new IndexedSQLiteVFS()
    const result = await shell(db, command)
    expect(result).toEqual(await shell(new SQLiteVFS(), command))
    expect(result[0]).not.toBe('')
    expect(result[2]).toBe(0)
    expect(db.searches).toEqual([['/db', requires]])
    expect(db.selects).toEqual([FIXTURE.rankSql])
    expect([db.legacy, db.listings, db.reads]).toEqual([[], [], []])
  })

  it.each(
    FIXTURE.regexCases.map(
      ([command, texts, , stdout, code, reads]) =>
        [command, texts !== null, stdout, code, reads] as const,
    ),
  )(
    'matches the same scan with grouped regex fragments for %s',
    async (command, dispatched, stdout, code, reads) => {
      const indexed = new IndexedSQLiteVFS()
      const ordinary = new SQLiteVFS()
      seedRegexDocuments(indexed)
      seedRegexDocuments(ordinary)
      const result = await shell(indexed, command)
      expect(result).toEqual(await shell(ordinary, command))
      expect(result).toEqual([stdout, '', code])
      expect(indexed.legacy).toEqual([])
      if (!dispatched) {
        expect(indexed.searches).toEqual([])
        expect(indexed.listings.length).toBeGreaterThan(0)
      } else {
        expect(indexed.searches).toHaveLength(1)
        const [scope, requires] = indexed.searches[0] ?? []
        expect(scope).toBe('/db')
        expect(requires).toBeDefined()
        expect(requires).not.toBeNull()
        if (command === "rg --sort path -c 'no.show|needle.xy' /db") {
          expect(requires).toEqual(
            anyOf(
              allOf(substring('no'), substring('show')),
              allOf(substring('needle'), substring('xy')),
            ),
          )
        }
        expect(indexed.selects.filter((sql) => sql === FIXTURE.rankSql)).toHaveLength(1)
        expect(indexed.listings).toEqual([])
        expect(indexed.reads).toEqual(reads)
      }
    },
  )

  it('narrows a declined regex search through the legacy index', async () => {
    const db = new IndexedSQLiteVFS({ decline: true })
    seedRegexDocuments(db)
    const [example] = FIXTURE.regexCases
    if (example === undefined) throw new Error('Missing grouped regex example')
    const [command, texts, , stdout, code] = example
    expect(await shell(db, command)).toEqual([stdout, '', code])
    expect(db.searches).toEqual([
      ['/db', anyOf(allOf(substring('no'), substring('show')), substring('needle'))],
    ])
    expect(db.legacy).toEqual(texts)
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
      expect(db.searches).toEqual([['/db', substring('NEEDLE')]])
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
        expect(db.searches).toEqual([['/db', substring('Transcript')]])
        // FTS also returns child/b, whose lowercase transcript fails rg.
        expect([...db.yielded].sort()).toEqual(['a', 'child/b', 'nul-hit'])
        expect(db.reads).toEqual(['payload.bin'])
      } else {
        expect([db.searches, db.legacy]).toEqual([[], []])
        expect(db.reads).toContain('nul-miss')
      }
    },
  )

  it('falls back to legacy on a decline and trusts an empty result', async () => {
    const db = new IndexedSQLiteVFS({ decline: true })
    expect(await shell(db, CASES.rg)).toEqual(await shell(new SQLiteVFS(), CASES.rg))
    expect(db.searches).toEqual([['/db', REQUIREMENTS.rg]])
    expect(db.legacy).toEqual(['cript', 'reconciliation'])
    expect(db.selects.filter((sql) => sql === FIXTURE.rankSql)).toHaveLength(db.legacy.length)

    const empty = new IndexedSQLiteVFS()
    expect(await shell(empty, 'grep -rin absent /db')).toEqual(['', '', 1])
    expect(empty.selects).toEqual([FIXTURE.rankSql])
    expect([empty.legacy, empty.listings, empty.reads]).toEqual([[], [], []])
  })

  it.each([
    ['grep -rc signed /db/child /db/a', '/db/child/b:0\n/db/a:1\n'],
    ['rg signed /db/a /db/child', '/db/a:Transcript signed\n'],
  ])('falls back to legacy without walk budget: %s', async (command, stdout) => {
    const db = new IndexedSQLiteVFS({ decline: true })
    db.walkLimit = 0
    db.searchLimit = 4
    expect(await shell(db, command)).toEqual([stdout, '', 0])
    expect(db.legacy).toEqual(['signed'])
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
    expect(db.legacy).toEqual(['it'])
    expect(db.listings).toEqual([])
    expect(db.reads).toEqual(['other'])
  })

  it.each([
    { term: 'needles', hint: 'needle', reads: ['other'] },
    { term: 'kit', hint: 'it', reads: ['a', 'child/b', 'other'] },
  ])('keeps Unicode matches when grouped search declines $term', async ({ term, hint, reads }) => {
    const db = new IndexedSQLiteVFS({ decline: true })
    expect(await shell(db, `rg -il ${term} /db`)).toEqual(['/db/other\n', '', 0])
    expect(db.searches).toEqual([['/db', foldedSubstring(hint)]])
    expect(db.legacy).toEqual([hint])
    expect(db.reads).toEqual(reads)
  })

  it('never sends Unicode-only grep hints to the legacy index', async () => {
    const db = new IndexedSQLiteVFS({ decline: true })
    expect(await shell(db, 'LC_ALL=C.UTF-8 grep -ril kit /db')).toEqual(['/db/other\n', '', 0])
    expect(db.searches).toEqual([['/db', foldedSubstring('it')]])
    expect(db.legacy).toEqual([])
    expect(db.reads).toEqual(['a', 'child/b', 'other'])
  })

  it('closes a failed cursor without publishing or retrying hits', async () => {
    const db = new IndexedSQLiteVFS({ fail: true })
    const [stdout, stderr, code] = await shell(db, CASES.rg)
    expect(stdout).toBe('')
    expect(stderr).toContain('search cursor failed')
    expect(code).not.toBe(0)
    expect(db.yielded).toEqual(['child/b'])
    expect(db.activeCursors).toBe(0)
    expect(db.selects).toEqual([FIXTURE.rankSql])
    expect([db.legacy, db.listings, db.reads]).toEqual([[], [], []])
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
  readonly queries: Parameters<BaseVFS['searchFiles']>[1][] = []
  readonly controls: Parameters<BaseVFS['searchFiles']>[2][] = []

  override searchFiles(
    scope: PathSpec,
    query: Parameters<BaseVFS['searchFiles']>[1],
    controls: Parameters<BaseVFS['searchFiles']>[2],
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

  it('builds one query per distinct scope with a shared frozen tree', async () => {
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

    const tree = root.requires
    expect(child.requires).toBe(tree)
    expect(Object.isFrozen(root)).toBe(true)
    expect(Object.isFrozen(child)).toBe(true)
    if (tree?.kind !== 'any-of') throw new Error('missing alternatives')
    expect(Object.isFrozen(tree)).toBe(true)
    expect(Object.isFrozen(tree.parts)).toBe(true)
    const [leaf, branch] = tree.parts
    if (leaf?.kind !== 'substring' || branch?.kind !== 'all-of') {
      throw new Error('missing literal or conjunction')
    }
    expect(Object.isFrozen(leaf)).toBe(true)
    expect(Object.isFrozen(branch)).toBe(true)
    expect(Object.isFrozen(branch.parts)).toBe(true)
    expect(branch.parts.every(Object.isFrozen)).toBe(true)
  })

  it.each(['grep -rl -m0 transcript /db', 'rg -l -m0 --max-filesize 1 transcript /db'])(
    'keeps directory checks at max count zero for %s',
    async (command) => {
      const db = new AdmittingSQLiteVFS()
      expect(await shell(db, command)).toEqual(['', '', 1])
      expect(db.queries).toHaveLength(1)
      const [query] = db.queries
      if (query === undefined) throw new Error('missing file search query')
      expect(query.maxFilesize).toBeUndefined()
      expect(query.shouldEnterDirectory('child')).toBe(true)
      expect(query.shouldSearchFile('a')).toBe(false)
      expect(query.shouldSearchFile('child/b')).toBe(false)
    },
  )

  it('lists files without matches for grep -rL -m0', async () => {
    const command = 'grep -rL -m0 transcript /db'
    const db = new AdmittingSQLiteVFS()
    const result = await shell(db, command)
    expect(result).toEqual(await shell(new SQLiteVFS(), command))
    expect(result[0].trim().split('\n').sort()).toEqual(['/db/a', '/db/child/b', '/db/other'])
    expect(db.queries).toEqual([])
  })
})

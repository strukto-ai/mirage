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
import { sweep } from '../../../../tests/sim/checks.ts'
import { shellLines } from '../../../../tests/sim/driver.ts'
import { currentCaller } from '../../../context/session_context.ts'
import { eacces } from '../../../errors/fs.ts'
import type { ByteSource } from '../../../io/types.ts'
import { PolicyDenied } from '../../../policy/errors.ts'
import { SessionProfile } from '../../../policy/profile.ts'
import {
  FileStat,
  FileType,
  MountMode,
  PathSpec,
  type FileEntry,
  type FileRead,
  type FileSearchQuery,
} from '../../../types.ts'
import { mountedPath } from '../../../utils/key_prefix.ts'
import { RAMVFS } from '../../../vfs/ram/ram.ts'
import type { BatchStream, FileSearchControls, Handed } from '../../../vfs/types.ts'
import type { MountView } from '../../../view/types.ts'
import { CachedReads } from '../../../workspace/dispatcher/cached_reads.ts'
import { WALK_ROWS } from '../../../workspace/planner/constants.ts'
import { Workspace } from '../../../workspace/workspace/workspace.ts'
import { GIT } from '../../cli/builtin/git/index.ts'
import { OPERAND_CONCURRENCY } from '../constants.ts'
import { cappedReads, ChargedReads } from './search.ts'
import { compareCodePoints, compareComponents } from '../../../stdlib/str.ts'

const TREE: Record<string, string> = {
  '/d/a.txt': 'ada here\nnothing\n',
  '/d/b.txt': 'conn was refused\nbob\n',
  '/d/c.txt': 'nothing\n',
  '/d/sub/d.txt': 'ADA upper\nada lovelace\n',
  '/d/w.bin': 'ada in a blob\n',
  '/d/z.txt': '\0noise\n',
}
const ENC = new TextEncoder()
const DEC = new TextDecoder('utf-8', { ignoreBOM: true })

function holds(data: string, text: string, ignoreCase: boolean): boolean {
  return ignoreCase ? data.toLowerCase().includes(text.toLowerCase()) : data.includes(text)
}

interface Mount {
  files?: boolean
  lines?: 'bytes' | 'stream' | 'decline' | null
  upper?: boolean
  resource?: boolean
  indexBinary?: boolean
}

// A RAM mount whose search answers by substring, counting reads. Like a real
// index it never covers a binary-extension file, unless `indexBinary`, which
// also declares it covers every name. Mirrors Python's SearchRAM.
class SearchRAM extends RAMVFS {
  reads: string[] = []
  asked: [string, boolean][] = []
  pulled: string[] = []
  open = 0
  streams: AsyncIterable<Uint8Array>[] = []

  constructor(readonly mount: Mount = {}) {
    super()
    if (mount.files === false) Object.assign(this, { filesContaining: undefined })
    if (mount.lines === null) Object.assign(this, { linesContaining: undefined })
    if (mount.resource === true) Object.assign(this, { search: () => Promise.resolve(null) })
    if (mount.indexBinary === true) Object.assign(this, { unsearchable: [] })
  }

  override read(
    path: PathSpec,
    handed?: Handed,
    offset?: number,
    size?: number | null,
  ): Promise<ByteSource> | AsyncIterable<Uint8Array> {
    this.reads.push(path.vfsPath)
    return super.read(path, handed, offset, size)
  }

  override filesContaining(
    scope: PathSpec,
    text: string,
    opts: { wholeWord: boolean; ignoreCase: boolean },
  ): Promise<PathSpec[]> {
    this.asked.push([text, opts.wholeWord])
    const found = [...this.store.files]
      .filter(
        ([key, data]) =>
          holds(DEC.decode(data), text, opts.ignoreCase) &&
          (this.mount.indexBinary === true || !key.endsWith('.bin')),
      )
      .map(([key]) => mountedPath(scope, this.mount.upper === true ? key.toUpperCase() : key))
    return Promise.resolve(found)
  }

  override linesContaining(
    path: PathSpec,
    text: string,
    opts: { ignoreCase: boolean },
  ): Promise<ByteSource | null> {
    if (this.mount.lines === 'decline') return Promise.resolve(null)
    const data = DEC.decode(this.store.files.get(`/${path.vfsPath}`))
    const kept = data.split(/(?<=\n)/).filter((line) => holds(line, text, opts.ignoreCase))
    if (this.mount.lines !== 'stream') return Promise.resolve(ENC.encode(kept.join('')))
    const pulled = this.pull(kept)
    this.streams.push(pulled)
    return Promise.resolve(pulled)
  }

  private async *pull(kept: string[]): AsyncIterable<Uint8Array> {
    this.open += 1
    try {
      for (const line of kept) {
        this.pulled.push(line)
        yield ENC.encode(line)
        await Promise.resolve()
      }
    } finally {
      this.open -= 1
    }
  }
}

async function run(
  vfs: RAMVFS,
  line: string,
  hide?: string[],
  pins: Record<string, string> = {},
  deny?: string[],
  maxMemory?: number,
): Promise<[string, string, number]> {
  for (const dir of ['/d', '/d/sub']) vfs.store.dirs.add(dir)
  for (const [key, data] of Object.entries(TREE)) vfs.store.files.set(key, ENC.encode(data))
  const ws = new Workspace(
    { '/': vfs },
    { mode: MountMode.WRITE, ...(maxMemory === undefined ? {} : { maxMemory }) },
  )
  for (const [path, rev] of Object.entries(pins)) ws.mount('/').revisions.set(path, rev)
  const scoped = hide !== undefined || deny !== undefined
  try {
    if (scoped) {
      const sealed = { decision: 'deny', reason: 'sealed', paths: deny }
      ws.createSession('agent', {
        profile: SessionProfile({
          paths: { hide: hide ?? [] },
          ...(deny === undefined ? {} : { commands: { '*': sealed } }),
        }),
      })
    }
    const out = await ws.shell(line, scoped ? { sessionId: 'agent' } : {})
    return [DEC.decode(out.stdout), DEC.decode(out.stderr), out.exitCode]
  } finally {
    await ws.close()
  }
}

class PagedRAM extends RAMVFS {
  calls: [string, number | undefined][] = []
  closed = 0
  constructor(private readonly refuse = false) {
    super()
  }

  override async *walkTree(path: PathSpec, handed?: Handed): AsyncGenerator<[string, FileStat][]> {
    this.calls.push([path.virtual, handed?.limit])
    try {
      const rows = await super.readTree(path)
      if (rows === null) throw new Error('missing tree')
      for (const row of [...rows].sort(([a], [b]) => compareCodePoints(a, b))) {
        yield [row]
        if (this.refuse) throw eacces(path)
      }
    } finally {
      this.closed++
    }
  }
}

class RefusedPageRAM extends PagedRAM {
  override read(...args: Parameters<RAMVFS['read']>): ReturnType<RAMVFS['read']> {
    if (args[0].virtual === '/tree/z/locked') throw eacces(args[0])
    return super.read(...args)
  }
}

it('keeps unread pages available while rg settles a closed pipe', async () => {
  const vfs = new RefusedPageRAM()
  vfs.store.dirs.add('/tree')
  vfs.store.dirs.add('/tree/z')
  vfs.store.files.set('/tree/a', ENC.encode('ada' + 'x'.repeat(65536) + '\n'))
  // Hidden entries fill lookahead without producing a second write.
  for (let i = 0; i < WALK_ROWS; i++) vfs.store.files.set(`/tree/z/.${String(i)}`, new Uint8Array())
  vfs.store.files.set('/tree/z/locked', ENC.encode('ada\n'))
  expect(await run(vfs, 'rg -j1 ada /tree | head -c 1; echo "${PIPESTATUS[*]}"')).toEqual([
    '/2 0\n',
    'rg: /tree/z/locked: Permission denied (os error 13)\n',
    0,
  ])
  expect(vfs.closed).toBe(1)
})

class BatchedPagedRAM extends PagedRAM {
  batches: number[] = []
  singles = 0

  override read(...args: Parameters<RAMVFS['read']>): ReturnType<RAMVFS['read']> {
    this.singles++
    return super.read(...args)
  }

  protected bytes(path: PathSpec): Uint8Array {
    const data = this.store.files.get(path.virtual)
    if (data === undefined) throw new Error(path.virtual)
    return data
  }
}

class ReadManyRAM extends BatchedPagedRAM {
  override async *readMany(
    paths: readonly PathSpec[],
    options: { firstLines?: number; lastLines?: number },
  ): AsyncGenerator<FileRead> {
    if (options.firstLines !== undefined || options.lastLines !== undefined) return
    this.batches.push(paths.length)
    for (const path of paths) {
      yield { path, data: this.bytes(path), stat: await super.stat(path) }
    }
  }
}

class BatchReadRAM extends BatchedPagedRAM {
  override batchRead(paths: PathSpec[]): Promise<Map<string, Uint8Array>> {
    this.batches.push(paths.length)
    return Promise.resolve(new Map(paths.map((path) => [path.virtual, this.bytes(path)])))
  }
}

for (const Store of [ReadManyRAM, BatchReadRAM]) {
  it.each(['grep -r', 'rg'])(
    `%s batches whole files across folders on ${Store.name}`,
    async (command) => {
      const vfs = new Store()
      vfs.store.dirs.add('/corpus')
      const expected: string[] = []
      for (let i = 0; i < 20; i++) {
        const folder = `/corpus/${String(i).padStart(2, '0')}`
        vfs.store.dirs.add(folder)
        for (let j = 0; j < 10; j++) {
          const name = `${folder}/${String(j)}.txt`
          vfs.store.files.set(name, ENC.encode('ada\n'))
          expected.push(`${name}:ada\n`)
        }
      }
      expect(await run(vfs, `${command} ada /corpus`)).toEqual([expected.join(''), '', 0])
      expect(vfs.singles).toBe(0)
      expect(vfs.batches.reduce((sum, n) => sum + n, 0)).toBe(200)
      expect(vfs.batches.length).toBeLessThanOrEqual(4)
    },
  )
}

it.each([
  'rg --files --hidden /d',
  'rg -ac --include-zero ada /d',
  'rg --files-without-match ada /d',
  'grep -rL ada /d',
  'grep -rc ada /d',
])('preserves search rows and recovers after a refused page: %s', async (line) => {
  for (const refuse of [false, true]) {
    const vfs = new PagedRAM(refuse)
    expect(await run(vfs, line)).toEqual(await run(new RAMVFS(), line))
    expect(vfs.calls).toEqual([['/d', vfs.walkLimit + 1]])
    expect(vfs.closed).toBe(1)
  }
})

it.each([
  'rg -q ada /d',
  'grep -rq ada /d',
  'rg --files /d',
  'rg --files --hidden --max-depth 1 /d',
  'grep -r --exclude-dir=sub ada /d',
])('leaves early and pruned searches on direct listings: %s', async (line) => {
  const vfs = new PagedRAM()
  expect(await run(vfs, line)).toEqual(await run(new RAMVFS(), line))
  expect(vfs.calls).toEqual([])
})

// A paged mount whose every listing is a request. Mirrors RemotePagedRAM.
class RemotePagedRAM extends PagedRAM {
  override readonly local = false
  rows = 0

  override async *walkTree(path: PathSpec, handed?: Handed): AsyncGenerator<[string, FileStat][]> {
    for await (const batch of super.walkTree(path, handed)) {
      this.rows += batch.length
      yield batch
    }
  }
}

// Twin of test_a_search_past_one_walks_rows_lists_no_folder_again: more rows
// than a walk holds, in folders of two files, are still named by the pages.
it.each(['rg -l ada /tree', 'grep -rl ada /tree'])(
  'lists no folder again past what a walk holds: %s',
  async (line) => {
    class ListedRAM extends RemotePagedRAM {
      listed: string[] = []
      override readdir(path: PathSpec): Promise<FileStat[]> {
        this.listed.push(path.virtual)
        return super.readdir(path)
      }
    }
    const vfs = new ListedRAM()
    vfs.walkLimit = -1
    vfs.store.dirs.add('/tree')
    const expected: string[] = []
    for (let i = 0; i < WALK_ROWS / 2; i++) {
      const folder = `/tree/${String(i).padStart(4, '0')}`
      vfs.store.dirs.add(folder)
      for (const name of ['a', 'b'])
        vfs.store.files.set(`${folder}/${name}`, ENC.encode(i % 500 === 0 ? 'ada\n' : 'hay\n'))
      if (i % 500 === 0) expected.push(`${folder}/a\n${folder}/b\n`)
    }
    expect(await run(vfs, line)).toEqual([expected.join(''), '', 0])
    expect(vfs.listed.length).toBeLessThanOrEqual(2)
  },
)

// Twin of test_a_search_reads_a_folder_past_an_ignored_one_whole.
it('reads a folder past an ignored one whole', async () => {
  class CountedRAM extends RemotePagedRAM {
    trees: string[] = []
    listed: string[] = []
    override readTree(path: PathSpec): ReturnType<RAMVFS['readTree']> {
      this.trees.push(path.virtual)
      return super.readTree(path)
    }
    override readdir(path: PathSpec): Promise<FileStat[]> {
      this.listed.push(path.virtual)
      return super.readdir(path)
    }
  }
  const vfs = tree(new CountedRAM(), '/tree/node_modules')
  vfs.store.files.set('/tree/.ignore', ENC.encode('node_modules/\n'))
  vfs.store.dirs.add('/tree/src')
  for (let i = 0; i < 6; i++) {
    vfs.store.dirs.add(`/tree/src/${String(i)}`)
    vfs.store.files.set(`/tree/src/${String(i)}/a.md`, ENC.encode('ada\n'))
  }
  expect(await run(vfs, 'rg -l ada /tree | wc -l')).toEqual(['7\n', '', 0])
  expect(vfs.trees).toContain('/tree/src')
  expect(vfs.listed.filter((folder) => folder.startsWith('/tree/src'))).toEqual([])
})

// Twin of test_a_search_reads_ahead_no_file_it_leaves_out.
it.each(['--exclude-dir=skip', "--include='*.md'", "--exclude='*.txt'"])(
  'reads ahead no file %s leaves out',
  async (options) => {
    const vfs = new ReadManyRAM()
    vfs.store.dirs.add('/tree')
    for (const [folder, ext] of [
      ['a', 'md'],
      ['skip', 'txt'],
      ['z', 'md'],
    ] as const) {
      vfs.store.dirs.add(`/tree/${folder}`)
      for (let i = 0; i < 20; i++)
        vfs.store.files.set(
          `/tree/${folder}/${String(i).padStart(2, '0')}.${ext}`,
          ENC.encode('ada\n'),
        )
    }
    const [out] = await run(vfs, `grep -rl ${options} ada /tree | wc -l`)
    expect(out.trim()).toBe('40')
    expect(vfs.singles + vfs.batches.reduce((sum, n) => sum + n, 0)).toBe(40)
  },
)

// `vfs` holding more than WALK_ROWS files at `skipped`, and /tree/z/a.
// Mirrors _tree.
function tree<T extends RAMVFS>(vfs: T, skipped: string): T {
  const parent = skipped.slice(0, skipped.lastIndexOf('/'))
  for (const dir of ['/tree', parent, skipped, '/tree/z']) vfs.store.dirs.add(dir)
  for (let i = 0; i < WALK_ROWS + 100; i++)
    vfs.store.files.set(`${skipped}/${String(i).padStart(5, '0')}`, new Uint8Array())
  vfs.store.files.set('/tree/z/a', ENC.encode('ada\n'))
  return vfs
}

it.each([
  ['rg --files /tree', true],
  ["rg --files -g '!.cache' --hidden /tree", true],
  ['grep -r --exclude-dir=.cache ada /tree', true],
  ['ls -R /tree', true],
  ['ls -RA -I .cache /tree', true],
  ['ln -s a /tree/z/link; ls -R /tree; rg --files -L /tree', false],
  ['chmod 700 /tree/z/a; ls -lR /tree/z | cut -c 1-10', false],
])('reads no further into a folder the walk passes over: %s', async (line, passedOver) => {
  const vfs = tree(new RemotePagedRAM(), '/tree/.cache')
  expect(await run(vfs, line)).toEqual(await run(tree(new RAMVFS(), '/tree/.cache'), line))
  if (passedOver) {
    // The hidden folder is given up on, then only z is read.
    expect(vfs.rows).toBeGreaterThan(WALK_ROWS)
    expect(vfs.rows).toBeLessThan(WALK_ROWS + 10)
    expect(vfs.closed).toBe(vfs.calls.length)
  }
})

it.each([
  ['rg --files --no-ignore --hidden /tree | tail -n 1', '/tree/z/a\n'],
  ['ls -RA /tree | tail -n 1', 'a\n'],
])('reads past a large folder the walk enters: %s', async (line, last) => {
  expect(await run(tree(new RemotePagedRAM(), '/tree/.cache'), line)).toEqual([last, '', 0])
})

it('reads no further into a folder an ignore file above names', async () => {
  const vfs = tree(new RemotePagedRAM(), '/tree/src/modules')
  const plain = tree(new RAMVFS(), '/tree/src/modules')
  for (const mount of [vfs, plain]) mount.store.files.set('/tree/.ignore', ENC.encode('modules/\n'))
  const found = await run(vfs, 'rg --files /tree')
  expect(found).toEqual(await run(plain, 'rg --files /tree'))
  expect(found[0]).toBe('/tree/z/a\n')
  // /tree and /tree/src each stop there; z is read to its end.
  expect(vfs.rows).toBeGreaterThan(2 * WALK_ROWS)
  expect(vfs.rows).toBeLessThan(2 * WALK_ROWS + 20)
})

it('never streams a hidden subtree during search', async () => {
  const vfs = new PagedRAM()
  const hidden = ['/d/sub']
  expect(await run(vfs, 'rg --files --hidden /d', hidden)).toEqual(
    await run(new RAMVFS(), 'rg --files --hidden /d', hidden),
  )
  expect(vfs.calls).toEqual([])
})

const LINES = [
  'grep -r ada /d',
  'grep -rc ada /d',
  'grep -rL ada /d',
  'grep -rlw ada /d',
  'grep -rn ada /d',
  'grep -ri ADA /d',
  "grep -rx 'ada lovelace' /d",
  'grep -r -e ada -e bob /d',
  "grep -rE 'conn.*refused' /d",
  'grep -r --exclude-dir=sub ada /d',
  'grep -r -C1 ada /d',
  "grep -rP 'ada\\s' /d",
  'grep -rv ada /d',
  'grep -ra ada /d',
  'grep -rh ada /d /d/w.bin',
  'grep -rq ada /d',
  'rg ada /d',
  'rg -c ada /d',
  'rg --files-without-match ada /d',
  'rg -q --files-without-match ada /d',
  'rg -c --include-zero ada /d',
  "rg -g '*.txt' -i ADA /d",
  'rg -n ada /d',
  'rg -w -e ada -e nothing /d',
  'rg --files /d',
  "echo 'x ada' | grep ada - /d/c.txt",
  "echo 'x ada' | rg ada - /d",
  'ln -s a.txt /d/la.txt && ln -s sub /d/ls && grep -R ada /d',
  'ln -s a.txt /d/la.txt && ln -s sub /d/ls && rg -L ada /d',
]

const MOUNTS: Record<string, Mount> = {
  files: { lines: null },
  lines: { files: false },
  both: {},
  stream: { files: false, lines: 'stream' },
  decline: { files: false, lines: 'decline' },
  upper: { lines: null, upper: true },
  resource: { lines: null, resource: true },
  'decline-resource': { files: false, lines: 'decline', resource: true },
}

// Twin of test_a_search_never_changes_what_grep_and_rg_print.
it.each(LINES.flatMap((line) => Object.keys(MOUNTS).map((mount) => [line, mount] as const)))(
  'prints what a plain scan prints: %s (%s)',
  async (line, mount) => {
    expect(await run(new SearchRAM(MOUNTS[mount]), line)).toEqual(await run(new RAMVFS(), line))
  },
)

it.each([
  ['grep -rwl ada /d', [['ada', true]], false],
  ['grep -rxl bob /d', [['bob', true]], false],
  [
    'grep -rlF -e ada -e nothing /d',
    [
      ['ada', false],
      ['nothing', false],
    ],
    false,
  ],
  [
    'grep -rm1 -e ada -e bob /d',
    [
      ['ada', false],
      ['bob', false],
    ],
    false,
  ],
  [
    'grep -rF -e missing -e absent /d',
    [
      ['missing', false],
      ['absent', false],
    ],
    false,
  ],
  [
    'grep -rc -e ada -e bob /d',
    [
      ['ada', false],
      ['bob', false],
    ],
    true,
  ],
  ['grep -raF ada /d', [['ada', false]], true],
] as const)(
  'keeps the walk answer with a complete files_containing index: %s',
  async (line, queries, walk) => {
    const vfs = new SearchRAM({ lines: null, indexBinary: true })
    Object.assign(vfs, { searchCoversTree: true })
    const listed = vi.spyOn(vfs, 'readTree')
    expect(await run(vfs, line)).toEqual(await run(new RAMVFS(), line))
    expect(vfs.asked).toHaveLength(queries.length)
    for (const query of queries) expect(vfs.asked).toContainEqual(query)
    expect(listed.mock.calls.length > 0).toBe(walk)
  },
)

class ContainingBatchRAM extends SearchRAM {
  override readonly searchCoversTree = true
  override readonly local = false
  batches: string[][] = []

  constructor(
    override readonly searchInWalkOrder = false,
    override readonly boundedReadAhead = true,
  ) {
    super({ lines: null, indexBinary: true })
  }

  override async *readMany(
    paths: readonly PathSpec[],
    options: { firstLines?: number; lastLines?: number; inlineBytes?: number },
  ): AsyncGenerator<FileRead> {
    if (options.firstLines !== undefined || options.lastLines !== undefined) return
    let left = this.boundedReadAhead ? options.inlineBytes : undefined
    this.batches.push(paths.map((path) => path.virtual))
    for (const path of paths) {
      const data = this.store.files.get(path.virtual)
      if (data === undefined) continue
      if (left !== undefined) {
        if (data.byteLength > left) continue
        left -= data.byteLength
      }
      yield { path, data, stat: await super.stat(path) }
    }
  }
}

it.each([
  ['grep -ril ada /d', false],
  ['rg --no-ignore -il ada /d', false],
  ['rg -il ada /d', true],
] as const)(
  'batches path-only hits across directories without child probes: %s',
  async (line, ordered) => {
    const vfs = new ContainingBatchRAM(ordered)
    if (!ordered) vfs.store.files.set('/d/.ignore', ENC.encode('sub/\n'))
    const stats = vi.spyOn(vfs, 'stat')
    const listed = vi.spyOn(vfs, 'readTree')
    expect(await run(vfs, line)).toEqual(await run(new RAMVFS(), line))
    expect(vfs.asked).toEqual([['ada', false]])
    expect(
      stats.mock.calls.map(([path]) => path.virtual).filter((p) => p.startsWith('/d')),
    ).toEqual(['/d'])
    expect(listed).not.toHaveBeenCalled()
    expect(vfs.reads).toEqual([])
    expect(vfs.batches).toEqual([['/d/a.txt', '/d/sub/d.txt', '/d/w.bin']])
  },
)

it.each(['grep -rl', 'rg -l'])('caps path-only reads and prefetch: %s', async (command) => {
  for (const walkLimit of [-1, 0, 1000]) {
    const vfs = new ContainingBatchRAM(true)
    vfs.searchLimit = 2
    vfs.walkLimit = walkLimit
    const listed = vi.spyOn(vfs, 'readTree')
    const name = command.startsWith('grep') ? 'grep' : 'rg'
    expect(await run(vfs, `${command} ada /d`)).toEqual([
      '/d/a.txt\n/d/sub/d.txt\n',
      `${name}: /d: stopped after 2 files (search_limit); narrow the path\n`,
      2,
    ])
    expect(vfs.batches).toEqual([['/d/a.txt', '/d/sub/d.txt']])
    expect(listed).not.toHaveBeenCalled()
    expect(vfs.reads).toEqual([])
  }
})

it.each(['grep -rl', 'rg -l'])('reads no hit at a zero path-only limit: %s', async (command) => {
  const vfs = new ContainingBatchRAM(true)
  vfs.searchLimit = 0
  const [out, err, code] = await run(vfs, `${command} ada /d`)
  expect([out, code]).toEqual(['', 2])
  expect(err).toContain('search_limit')
  expect(vfs.batches).toEqual([])
  expect(vfs.reads).toEqual([])
})

it.each(['grep -rnT ada /d', 'grep -rb --initial-tab ada /d'])(
  'sizes indexed grep initial tabs to each file: %s',
  async (line) => {
    const vfs = new ContainingBatchRAM()
    const listed = vi.spyOn(vfs, 'readTree')
    expect(await run(vfs, line)).toEqual(await run(new RAMVFS(), line))
    expect(listed).not.toHaveBeenCalled()
    expect(vfs.reads).toEqual([])
  },
)

it('keeps the listing sizes for the multiline rg buffer', async () => {
  const vfs = new ContainingBatchRAM()
  const listed = vi.spyOn(vfs, 'readTree')
  const line = 'rg -U --no-ignore ada /d'
  expect(await run(vfs, line)).toEqual(await run(new RAMVFS(), line))
  expect(listed).toHaveBeenCalledOnce()
  expect(vfs.reads).toEqual([])
  expect(vfs.batches).toEqual([['/d/a.txt', '/d/sub/d.txt', '/d/w.bin']])
})

it.each(['grep -rl ada /d', 'rg --no-ignore -l ada /d'])(
  'limits the whole files_containing batch: %s',
  async (line) => {
    const vfs = new ContainingBatchRAM()
    const data = ENC.encode('ada\n'.repeat(150_000))
    vfs.store.files.set('/d/x', data)
    vfs.store.files.set('/d/y', data)
    const listed = vi.spyOn(vfs, 'readTree')
    expect(await run(vfs, line)).toEqual(['/d/a.txt\n/d/sub/d.txt\n/d/w.bin\n/d/x\n/d/y\n', '', 0])
    expect(listed).not.toHaveBeenCalled()
    expect(vfs.reads).toEqual(['d/y'])
    expect(vfs.batches).toHaveLength(1)
  },
)

class DualBatchRAM extends ContainingBatchRAM {
  override batchRead(paths: PathSpec[], limit: number): Promise<Map<string, Uint8Array>> {
    this.batches.push(paths.map((path) => path.virtual))
    const found = new Map<string, Uint8Array>()
    for (const path of paths) {
      const data = this.store.files.get(path.virtual)
      if (data !== undefined && data.byteLength <= limit) found.set(path.virtual, data)
    }
    return Promise.resolve(found)
  }
}

it.each(['grep -rl ada /d', 'rg --no-ignore -l ada /d'])(
  'checks the hook files_containing read-ahead will use: %s',
  async (line) => {
    const vfs = new DualBatchRAM()
    const data = ENC.encode('ada\n'.repeat(150_000))
    vfs.store.files.set('/d/x', data)
    vfs.store.files.set('/d/y', data)
    expect(await run(vfs, line)).toEqual(['/d/a.txt\n/d/sub/d.txt\n/d/w.bin\n/d/x\n/d/y\n', '', 0])
    const sent = [...vfs.batches.flat(), ...vfs.reads.map((key) => `/${key}`)]
    expect(sent.sort(compareCodePoints)).toEqual([
      '/d/a.txt',
      '/d/sub/d.txt',
      '/d/w.bin',
      '/d/x',
      '/d/y',
    ])
  },
)

it.each([true, false])(
  'reads each files_containing hit once without a bounded batch, readTree=%s',
  async (whole) => {
    const vfs = new ContainingBatchRAM(false, false)
    const tree = vi.spyOn(vfs, 'readTree')
    const listed = vi.spyOn(vfs, 'readdir')
    if (!whole) Object.assign(vfs, { readTree: undefined })
    vfs.store.files.set('/d/x', ENC.encode('ada\n'.repeat((1 << 18) + 1)))
    expect(await run(vfs, 'grep -rl ada /d')).toEqual([
      '/d/a.txt\n/d/sub/d.txt\n/d/w.bin\n/d/x\n',
      '',
      0,
    ])
    expect(tree).not.toHaveBeenCalled()
    expect(listed).not.toHaveBeenCalled()
    expect(vfs.batches).toEqual([])
    expect(vfs.reads).toEqual(['d/a.txt', 'd/sub/d.txt', 'd/w.bin', 'd/x'])
  },
)

it.each(['', ' | cat'])('keeps indexed rg listing sizes for an unbounded batch%s', async (pipe) => {
  const vfs = new ContainingBatchRAM(false, false)
  const listed = vi.spyOn(vfs, 'readTree')
  vfs.store.files.set('/d/x', ENC.encode('ada\n'.repeat((1 << 18) + 1)))
  expect(await run(vfs, `rg --no-ignore -l ada /d${pipe}`)).toEqual([
    '/d/a.txt\n/d/sub/d.txt\n/d/w.bin\n/d/x\n',
    '',
    0,
  ])
  expect(listed).toHaveBeenCalledOnce()
  expect(vfs.reads).toEqual(['d/x'])
  expect(vfs.batches).toEqual([['/d/a.txt', '/d/sub/d.txt', '/d/w.bin']])
})

it('discovers ignore files absent from a files_containing search', async () => {
  const vfs = new ContainingBatchRAM()
  vfs.store.files.set('/d/.ignore', ENC.encode('sub/\n'))
  const listed = vi.spyOn(vfs, 'readTree')
  expect(await run(vfs, 'rg -il ada /d')).toEqual(['/d/a.txt\n/d/w.bin\n', '', 0])
  expect(listed).toHaveBeenCalledOnce()
})

it('applies an explicit ignore file before files_containing read-ahead', async () => {
  const vfs = new ContainingBatchRAM()
  vfs.store.files.set('/d/.ignore', ENC.encode('sub/\n'))
  expect(await run(vfs, 'rg --no-ignore --ignore-file /d/.ignore -il ada /d')).toEqual([
    '/d/a.txt\n/d/w.bin\n',
    '',
    0,
  ])
  expect(vfs.batches).toEqual([])
  expect(vfs.reads).not.toContain('d/sub/d.txt')
})

it('leaves hidden files and quiet matches out of files_containing read-ahead', async () => {
  const vfs = new ContainingBatchRAM()
  vfs.store.files.set('/d/.ada', ENC.encode('ada\n'))
  expect(await run(vfs, 'rg --no-ignore -il ada /d')).toEqual([
    '/d/a.txt\n/d/sub/d.txt\n/d/w.bin\n',
    '',
    0,
  ])
  expect(vfs.batches).toEqual([['/d/a.txt', '/d/sub/d.txt', '/d/w.bin']])
  const quiet = new ContainingBatchRAM()
  expect(await run(quiet, 'grep -rq ada /d')).toEqual(['', '', 0])
  expect(quiet.batches).toEqual([])
  expect(quiet.reads).toEqual(['d/a.txt'])
})

it('does not hide a match when the index declines one alternative', async () => {
  const vfs = new SearchRAM({ lines: null, indexBinary: true })
  const original = vfs.filesContaining.bind(vfs)
  Object.assign(vfs, {
    searchCoversTree: true,
    filesContaining: (...args: Parameters<typeof original>) =>
      args[1] === 'bob' ? Promise.resolve(null) : original(...args),
  })
  const line = 'grep -rlF -e ada -e bob /d'
  expect(await run(vfs, line)).toEqual(await run(new RAMVFS(), line))
  expect(vfs.reads).toContain('d/b.txt')
})

it.each(['grep -rcm0 ada /d', 'rg -a -m 0 ada /d', 'grep -rLm0 ada /d'])(
  'needs no content search for a zero count: %s',
  async (line) => {
    const vfs = new SearchRAM({ lines: null })
    const searchFiles = vi.fn(() => Promise.resolve(null))
    Object.assign(vfs, { searchFiles })
    expect(await run(vfs, line)).toEqual(await run(new RAMVFS(), line))
    expect(searchFiles).not.toHaveBeenCalled()
    expect(vfs.asked).toEqual([])
    expect(vfs.reads).toEqual([])
  },
)

it.each([
  ['grep -rq ada /d', false],
  ['rg -q ada /d', false],
  ['grep -rq lovelace /d', true],
  ['rg -q absent /d', true],
  ['grep -rm1 ada /d', true],
  ['rg -m1 ada /d', true],
] as const)('can finish a quiet search in the first directory: %s', async (line, descends) => {
  const vfs = new RAMVFS()
  Object.assign(vfs, { indexTtl: 60 })
  const subtrees = vi.spyOn(vfs, 'readTree')
  expect(await run(vfs, line)).toEqual(await run(new RAMVFS(), line))
  expect(subtrees.mock.calls.length > 0).toBe(descends)
})

class IndexedRAM extends SearchRAM {
  override readonly renderers: Readonly<Record<string, string>> = { '.tally': 'readTally' }
  active = 0
  peak = 0

  readTally(): Promise<Uint8Array> {
    return Promise.resolve(ENC.encode('rendered\n'))
  }

  override async filesContaining(
    path: PathSpec,
    text: string,
    opts: { wholeWord: boolean; ignoreCase: boolean },
  ): Promise<PathSpec[]> {
    this.active += 1
    this.peak = Math.max(this.peak, this.active)
    try {
      return await super.filesContaining(path, text, opts)
    } finally {
      this.active -= 1
    }
  }
}

it('shares bounded searches across repeated operands but prints each result', async () => {
  const vfs = new IndexedRAM({ lines: null })
  const line = 'grep -rwF -e cat -e dog -e fox -e owl -e ada /d /d'
  expect(await run(vfs, line)).toEqual(await run(new RAMVFS(), line))
  expect(vfs.asked).toHaveLength(5)
  expect(vfs.peak).toBeLessThanOrEqual(OPERAND_CONCURRENCY)
})

it('git grep searches rendered files omitted by the index', async () => {
  const vfs = new IndexedRAM({ lines: null })
  const ws = new Workspace({ '/repo': vfs }, { mode: MountMode.WRITE })
  ws.registerCli('git', GIT)
  try {
    const setup = await ws.shell(
      'cd /repo && git init -q && echo stored > books.tally && git add books.tally',
    )
    expect(setup.exitCode).toBe(0)
    const result = await ws.shell('git -C /repo grep rendered')
    expect(vfs.asked).toEqual([['rendered', false]])
    expect(result.exitCode).toBe(0)
    expect(result.stdoutText).toBe('books.tally:rendered\n')
  } finally {
    await ws.close()
  }
})

// rg drops a byte-order mark only where a file starts, which a line answer
// cannot say it does, so an answer that starts with one is not used, and the
// file is read as one no search answered. Twin of
// test_rg_reads_a_file_whose_line_answer_starts_with_a_mark.
const MARKED: Record<string, number[]> = {
  '/m/mid.txt': [...ENC.encode('skip\n'), 0xef, 0xbb, 0xbf, ...ENC.encode('ada\n')],
  '/m/top.txt': [0xef, 0xbb, 0xbf, ...ENC.encode('ada\n')],
}

function marked(vfs: RAMVFS): RAMVFS {
  vfs.store.dirs.add('/m')
  for (const [key, data] of Object.entries(MARKED)) vfs.store.files.set(key, new Uint8Array(data))
  return vfs
}

it.each(['bytes', 'stream'] as const)(
  'reads a file whose rg line answer starts with a mark (%s)',
  async (lines) => {
    const vfs = new SearchRAM({ files: false, lines })
    const searched = await run(marked(vfs), 'rg -x ada /m')
    expect(searched).toEqual(await run(marked(new RAMVFS()), 'rg -x ada /m'))
    expect(searched[0]).toBe('/m/top.txt:ada\n')
  },
)

// Under -E none rg keeps the mark, so the answer stands and nothing is read.
// Twin of test_rg_keeps_a_marked_line_answer_under_no_encoding.
it.each(['bytes', 'stream'] as const)(
  'keeps a marked rg line answer under -E none (%s)',
  async (lines) => {
    const vfs = new SearchRAM({ files: false, lines })
    const searched = await run(marked(vfs), 'rg -E none ada /m')
    expect(searched).toEqual(await run(marked(new RAMVFS()), 'rg -E none ada /m'))
    expect(vfs.reads).toEqual([])
  },
)

// Every file: where grep and rg read each text file, the read-ahead reads
// w.bin, which they pass over, with z.txt after it, as it reads a batch on a
// mount that holds its data locally.
const EVERY = 'a.txt b.txt c.txt sub/d.txt w.bin z.txt'

// Twin of test_what_a_search_reads_and_asks.
it.each<[string, string, string | null, string]>([
  ['grep -rc ada /d', 'files', 'a.txt sub/d.txt w.bin', 'ada'],
  ['rg -lw ada /d', 'files', 'a.txt sub/d.txt w.bin', 'ada -w'],
  ['rg -x bob /d', 'files', 'b.txt w.bin', 'bob -w'],
  ["grep -rE 'conn.*refused' /d", 'files', 'b.txt w.bin', 'refused'],
  ["grep -rP 'conn.*refused' /d", 'files', 'b.txt w.bin', 'refused'],
  ["grep -riP 'WAS\\s+REFUSED' /d", 'files', 'b.txt w.bin', 'refused'],
  ["rg -iP 'CONN\\s+WA' /d", 'files', 'b.txt w.bin', 'conn'],
  ["rg --engine auto -w '(?i:ADA)' /d", 'files', 'a.txt sub/d.txt w.bin', 'ada -w'],
  ['rg --engine auto café /d', 'files', 'w.bin', 'café'],
  ['grep -ra ada /d', 'files', 'a.txt sub/d.txt w.bin', 'ada'],
  ['grep -r ada /d /d/c.txt', 'files', 'a.txt c.txt c.txt sub/d.txt w.bin', 'ada'],
  ['grep -r ada /d', 'upper', 'a.txt sub/d.txt w.bin', 'ada'],
  ['grep -r ada /d', 'resource', 'a.txt sub/d.txt w.bin', 'ada'],
  ['grep -r ada /d', 'lines', '', ''],
  ['grep -rn ada /d', 'lines', 'a.txt sub/d.txt w.bin', ''],
  ['grep -rn ada /d', 'stream', 'a.txt sub/d.txt w.bin', ''],
  ['grep -r ada /d', 'decline', EVERY, ''],
  ['grep -rn ada /d', 'decline', EVERY, ''],
  ['grep -rv ada /d', 'both', null, ''],
  ['rg --passthru ada /d', 'both', null, ''],
  ["grep -r 'a.b' /d", 'both', null, ''],
  ['rg -L ada /d', 'both', null, ''],
  ['rg --files-without-match ada /d', 'both', null, ''],
  ['rg -c --include-zero ada /d', 'both', null, ''],
  ['rg --stats ada /d | grep -v second', 'both', EVERY, ''],
  ['rg -z ada /d', 'both', EVERY, ''],
  ["rg -U 'ada here\\nnothing' /d", 'both', EVERY, ''],
  ['rg -U ada /d', 'lines', 'a.txt sub/d.txt w.bin', ''],
  ['rg -q --files-without-match ada /d', 'files', null, 'ada'],
  ['rg --files /d', 'both', '', ''],
])('%s (%s) reads and asks what it should', async (line, mount, reads, asked) => {
  const vfs = new SearchRAM(MOUNTS[mount])
  expect(await run(vfs, line)).toEqual(await run(new RAMVFS(), line))
  const [text = '', word] = asked.split(' ')
  expect(vfs.asked).toEqual(text === '' ? [] : [[text, word !== undefined]])
  if (reads !== null) {
    const keys = reads === '' ? [] : reads.split(' ')
    expect([...vfs.reads].sort()).toEqual(keys.map((key) => `d/${key}`))
  }
})

// Twin of test_a_file_the_search_does_not_cover_is_always_read: a glob naming
// a directory covers what is below it, and `*` stays within one segment.
// Where every text file is read, the read-ahead reads w.bin with them.
it.each([
  [['d/sub'], ['d/a.txt', 'd/b.txt', 'd/c.txt', 'd/sub/d.txt', 'd/w.bin', 'd/z.txt']],
  [['d/*.txt'], ['d/a.txt', 'd/sub/d.txt', 'd/w.bin']],
])('always reads a file outside searchable %j', async (searchable, reads) => {
  const vfs = new SearchRAM({ lines: null })
  Object.assign(vfs, { searchable })
  const line = 'grep -r ada /d'
  expect(await run(vfs, line)).toEqual(await run(new RAMVFS(), line))
  expect([...vfs.reads].sort()).toEqual(reads)
})

// Twin of test_a_path_pinned_to_a_revision_is_always_read: a search sees the
// current content, so a pinned file is read whatever it answers.
it('always reads a path pinned to a revision', async () => {
  const vfs = new SearchRAM({ lines: null })
  const line = 'grep -r ada /d'
  expect(await run(vfs, line, undefined, { '/d/c.txt': 'r1' })).toEqual(
    await run(new RAMVFS(), line),
  )
  // w.bin, a name the search leaves out, is read too; z.txt, which it rules
  // out, is not, since the read-ahead takes only what the walk reads.
  expect([...vfs.reads].sort(compareCodePoints)).toEqual([
    'd/a.txt',
    'd/c.txt',
    'd/sub/d.txt',
    'd/w.bin',
  ])
})

class LiveSearchRAM extends SearchRAM {
  override readonly local: boolean = false
  override readonly concurrentReads: number = 4
  running = 0
  most = 0

  constructor() {
    super({ lines: null })
  }

  override read(
    path: PathSpec,
    handed?: Handed,
    offset?: number,
    size?: number | null,
  ): Promise<ByteSource> | AsyncIterable<Uint8Array> {
    this.running += 1
    this.most = Math.max(this.most, this.running)
    const read = async (): Promise<ByteSource> => {
      try {
        await Promise.resolve()
        return await (super.read(path, handed, offset, size) as Promise<ByteSource>)
      } finally {
        this.running -= 1
      }
    }
    return read()
  }
}

// Twin of test_a_live_source_reads_ahead_only_the_files_its_search_leaves_in.
it('reads ahead on a live source only the files its search leaves in', async () => {
  const vfs = new LiveSearchRAM()
  const line = 'grep -r ada /d'
  expect(await run(vfs, line)).toEqual(await run(new RAMVFS(), line))
  expect([...vfs.reads].sort(compareCodePoints)).toEqual(['d/a.txt', 'd/sub/d.txt', 'd/w.bin'])
  expect(vfs.most).toBeGreaterThan(1)
})

async function grepAfterEdit(vfs: RAMVFS): Promise<[string, string[]]> {
  Object.assign(vfs, { cachesReads: true })
  for (const dir of ['/d', '/d/sub']) vfs.store.dirs.add(dir)
  for (const [key, data] of Object.entries({ ...TREE, '/d/c.txt': 'ada cached\n' })) {
    vfs.store.files.set(key, ENC.encode(data))
  }
  const ws = new Workspace({ '/': vfs }, { cache: {} })
  try {
    await ws.shell('cat /d/c.txt')
    vfs.store.files.set('/d/c.txt', ENC.encode('nothing\n'))
    const reads = vfs instanceof SearchRAM ? vfs.reads : []
    reads.length = 0
    const out = await ws.shell('grep -rl ada /d')
    return [DEC.decode(out.stdout), [...reads].sort()]
  } finally {
    await ws.close()
  }
}

// Twin of test_a_cached_file_is_always_read: a search sees the current
// content and a read serves the cached copy, so a file edited since it was
// cached is read, not ruled out.
it('always reads a cached file', async () => {
  const [narrowed, reads] = await grepAfterEdit(new SearchRAM({ lines: null }))
  const [scanned] = await grepAfterEdit(new RAMVFS())
  expect([narrowed, scanned]).toEqual([
    '/d/a.txt\n/d/c.txt\n/d/sub/d.txt\n/d/w.bin\n',
    '/d/a.txt\n/d/c.txt\n/d/sub/d.txt\n/d/w.bin\n',
  ])
  expect(reads).toEqual(['d/a.txt', 'd/sub/d.txt', 'd/w.bin'])
})

// Twin of test_a_hidden_path_is_walked_without_the_search.
// Twin of test_a_hidden_path_keeps_the_search_and_loses_its_hits: the
// dispatcher drops the hidden d.txt from the answer, so the search still
// narrows and the hidden file is never read.
it('keeps the search under a hide and loses its hits', async () => {
  const vfs = new SearchRAM()
  const line = 'grep -r ada /d'
  expect(await run(vfs, line, ['/d/sub'])).toEqual(await run(new RAMVFS(), line, ['/d/sub']))
  expect(vfs.asked).toEqual([['ada', false]])
  expect(vfs.reads).not.toContain('d/sub/d.txt')
})

// Twin of test_a_hidden_operand_beside_a_visible_one_keeps_its_match: the
// hidden operand reaches no directory, so the walk reports it as absent.
it.each(['grep -r ada', 'rg ada'])('%s keeps a match beside a hidden operand', async (line) => {
  const [out, err] = await run(new RAMVFS(), `${line} /d/a.txt /d/b.txt`, ['/d/b.txt'])
  expect(out).toBe('/d/a.txt:ada here\n')
  expect(err).toContain('/d/b.txt')
})

// Twin of test_a_deny_rule_on_a_file_keeps_the_search_on: the search still
// narrows under the rule. The refused c.txt holds no match, so the search rules
// it out, and that answer meets the rule as the read it stands in for: it
// reports Permission denied, exit 2, as a full scan does, and only the files
// holding the text are read.
it.each(['grep -r ada /d', 'grep -rc ada /d', 'grep -rl ada /d', 'rg ada /d'])(
  'keeps the search on under a deny rule on a file: %s',
  async (line) => {
    const vfs = new SearchRAM(MOUNTS.files)
    const deny = ['/d/c.txt']
    const [out, err, code] = await run(vfs, line, undefined, {}, deny)
    expect([out, err, code]).toEqual(await run(new RAMVFS(), line, undefined, {}, deny))
    expect([err.includes('/d/c.txt: Permission denied'), code]).toEqual([true, 2])
    expect(vfs.asked).toEqual([['ada', false]])
    expect([...vfs.reads].sort()).toEqual(['d/a.txt', 'd/sub/d.txt', 'd/w.bin'])
  },
)

// Twin of test_a_path_rule_below_the_walk_keeps_greps_answer: the dispatcher
// asks no search below the rule and judges each line search as a read of its
// file, so a sealed file is reported as the plain walk reports it.
it.each(['grep -r ada /d', 'grep -rn ada /d', 'grep -rl ada /d'])(
  "keeps grep's answer under a path rule below the walk: %s",
  async (line) => {
    const deny = ['/d/sub/*']
    expect(await run(new SearchRAM(), line, undefined, {}, deny)).toEqual(
      await run(new RAMVFS(), line, undefined, {}, deny),
    )
  },
)

// Twin of test_a_streamed_answer_is_pulled_as_far_as_needed.
it.each([
  ['grep -ri ada /d', true],
  ['grep -rin ada /d', false],
  ['grep -ril ada /d', false],
  ['grep -riq ada /d', false],
  ['rg -i ada /d', true],
  ['rg -iq ada /d', false],
] as const)('pulls a streamed answer as far as %s needs', async (line, pullsEveryLine) => {
  const vfs = new SearchRAM(MOUNTS.stream)
  await run(vfs, line)
  expect([vfs.pulled.includes('ada lovelace\n'), vfs.open]).toEqual([pullsEveryLine, 0])
})

// Twin of test_rg_closes_a_streamed_answer_it_stops_inside: rg -q stops on a
// long first line of a streamed answer, which it closes all the same.
it('closes a streamed answer rg stops inside', async () => {
  const vfs = new SearchRAM(MOUNTS.stream)
  vfs.store.dirs.add('/big')
  vfs.store.files.set('/big/x.txt', ENC.encode('ada'.repeat(50_000) + '\nada'.repeat(9) + '\n'))
  await run(vfs, 'rg -q ada /big/x.txt')
  expect([vfs.pulled.length, vfs.open]).toEqual([1, 0])
})

// Twin of test_only_the_files_a_search_leaves_count_to_the_limit: the search
// leaves a.txt and sub/d.txt, and w.bin, a name it leaves out: the only files
// read, so a limit of three lets the walk finish and one stops it at sub/d.txt.
it.each<[number, [string, string, number] | null]>([
  [3, null],
  [
    1,
    ['/d/a.txt:ada here\n', 'grep: /d: stopped after 1 files (walk_limit); narrow the path\n', 2],
  ],
])('counts only the files a search leaves to a limit of %d', async (limit, out) => {
  const vfs = new SearchRAM({ lines: null })
  vfs.walkLimit = limit
  const line = 'grep -r ada /d'
  expect(await run(vfs, line)).toEqual(out ?? (await run(new RAMVFS(), line)))
  expect([...vfs.reads].sort()).toEqual(['d/a.txt', 'd/sub/d.txt', 'd/w.bin'].slice(0, limit))
})

it.each<[string, string[]]>([
  ['rg -w -e ada -e bob /d', ['ada', 'bob']],
  ["rg -w 'ada|bob' /d", ['ada', 'bob']],
  ['rg -w xy /d', ['xy']],
  ['rg -x xy /d', ['xy']],
])('asks the search for complete literal words in %s', async (line, terms) => {
  const vfs = new SearchRAM({ lines: null })
  vfs.store.files.set('/d/short.txt', ENC.encode('xy\n'))
  const plain = new RAMVFS()
  plain.store.files.set('/d/short.txt', ENC.encode('xy\n'))
  expect(await run(vfs, line)).toEqual(await run(plain, line))
  expect(vfs.asked).toEqual(terms.map((term) => [term, true]))
})

it.each<[string, string[], string[]]>([
  ['rg -iw alpha /d', ['alpha'], ['ALPHA', 'Alpha']],
  ['rg -Sw alpha /d', ['alpha'], ['ALPHA', 'Alpha']],
  ["rg -w '(?i:alpha)' /d", ['alpha'], ['ALPHA', 'Alpha']],
  ['rg -ix alpha /d', ['alpha'], ['ALPHA', 'Alpha']],
  ["rg -iw 'alpha|bravo' /d", ['alpha', 'bravo'], ['ALPHA', 'Alpha', 'BrAvO']],
  ['rg -iw -e alpha -e bravo /d', ['alpha', 'bravo'], ['ALPHA', 'Alpha', 'BrAvO']],
  ['rg -iw -e foo -e bar /d', ['foo', 'bar'], ['FOO', 'bar']],
  ["rg -w '(?i:alpha)|bravo' /d", ['alpha', 'bravo'], ['ALPHA', 'Alpha']],
])('asks the search for a caseless literal word in %s', async (line, terms, output) => {
  const vfs = new SearchRAM({ lines: null })
  vfs.store.files.set('/d/caseless.txt', ENC.encode('ALPHA\nAlpha\nBrAvO\nFOO\nbar\nalphabet\n'))
  const queries: [string, boolean, boolean][] = []
  const original = vfs.filesContaining.bind(vfs)
  vfs.filesContaining = (scope, text, opts) => {
    queries.push([text, opts.wholeWord, opts.ignoreCase])
    return original(scope, text, opts)
  }
  const expected = output.map((text) => `/d/caseless.txt:${text}\n`).join('')
  expect(await run(vfs, line)).toEqual([expected, '', 0])
  expect(queries).toEqual(terms.map((term) => [term, true, true]))
})

it.each<[string, string[], string]>([
  ['rg -il needle /m', ['needle'], '/m/needle.txt\n/m/variants.txt\n'],
  ['rg -il needles /m', ['needle'], '/m/variants.txt\n'],
  ['rg -il needled /m', ['needled'], '/m/variants.txt\n'],
  [
    "rg -i 'transcript|reconciliation' /m",
    ['cript', 'reconciliation'],
    '/m/variants.txt:TRANſCRIPT\n/m/variants.txt:ReCoNcIlIaTiOn\n',
  ],
  ['rg -il kilo /m', ['ilo'], '/m/variants.txt\n'],
  ["rg -i '^needles$' /m", ['needle'], '/m/variants.txt:NEEDLEſ\n'],
])('cuts caseless hints at s and k in %s', async (line, terms, output) => {
  const vfs = new SearchRAM({ lines: null })
  vfs.store.files.set('/needle.txt', ENC.encode('NEEDLE\ntransaction\nrecord\n'))
  vfs.store.files.set(
    '/variants.txt',
    ENC.encode('NEEDLEſ\nNEEDLED\npreNEEDLEſsuffix\nTRANſCRIPT\nReCoNcIlIaTiOn\nKILO\n'),
  )
  const ws = new Workspace({ '/m': vfs })
  try {
    const result = await ws.shell(line)
    expect([DEC.decode(result.stdout), DEC.decode(result.stderr), result.exitCode]).toEqual([
      output,
      '',
      0,
    ])
    expect(vfs.asked).toEqual(terms.map((term) => [term, false]))
  } finally {
    await ws.close()
  }
})

it('does not request a whole word for a truncated literal prefix', async () => {
  const vfs = new SearchRAM({ lines: null })
  const word = 'a'.repeat(101)
  vfs.store.files.set('/d/long.txt', ENC.encode(word + '\n'))
  const original = vfs.filesContaining.bind(vfs)
  vfs.filesContaining = async (scope, text, opts) => {
    const candidates = await original(scope, text, opts)
    const wholeWord = new RegExp(`\\b${text}\\b`)
    return candidates.filter(
      (found) =>
        !opts.wholeWord || wholeWord.test(DEC.decode(vfs.store.files.get('/' + found.vfsPath))),
    )
  }
  expect(await run(vfs, `rg -w '${word}' /d`)).toEqual([`/d/long.txt:${word}\n`, '', 0])
})

// A rule denies the search of `/d/a` and the index fails for `/d/b`. Mirrors
// Python's DeniedAndFailingRAM.
class DeniedAndFailingRAM extends RAMVFS {
  constructor() {
    super()
    for (const name of 'ab') {
      this.store.dirs.add(`/d/${name}`)
      this.store.files.set(`/d/${name}/1.txt`, ENC.encode('ada\n'))
    }
    this.store.dirs.add('/d')
  }

  override filesContaining(path: PathSpec): Promise<PathSpec[]> {
    if (path.virtual === '/d/a') throw new PolicyDenied('Permission denied', path.virtual)
    throw new Error('index went away')
  }
}

it.each(['grep -r', 'rg'])(
  'waits for the others to settle when a folder is denied: %s',
  async (command) => {
    const line = `${command} ada /d/a /d/b`
    const { runs, outcomes, faults } = await sweep(
      shellLines(() => new DeniedAndFailingRAM(), line),
    )
    expect(faults).toEqual([])
    const program = command.split(' ')[0] ?? ''
    expect(outcomes).toEqual([[['/d/a/1.txt:ada\n', `${program}: /d/b: index went away\n`, 2]]])
    const late = runs.map(
      ({ answers }) => answers.filter(({ op }) => op === 'filesContaining').at(-1)?.path,
    )
    expect(new Set(late)).toEqual(new Set(['/d/a', '/d/b']))
  },
  30_000,
)

it('answers the files a capped walk may still read', () => {
  const mounts: MountView = {
    descendants: () => [],
    visibleDescendants: () => [],
    isRoot: () => false,
    rootOf: () => '/db/',
    answers: () => false,
    searchable: () => null,
    walkLimit: () => 3,
  }
  const noBytes = async function* (): AsyncIterable<Uint8Array> {
    yield await Promise.resolve(new Uint8Array())
  }
  const walked = PathSpec.fromStrPath('/db')
  const [a, b] = ['a', 'b'].map((key) => PathSpec.fromStrPath(`/db/${key}`)) as [PathSpec, PathSpec]
  let { charge } = cappedReads(noBytes, [walked], mounts)
  expect(charge(a, null)).toBe(2)
  expect(charge(a, null)).toBe(2)
  expect(charge(b, null)).toBe(1)
  // A file the line names costs nothing, and may bring along what is left.
  ;({ charge } = cappedReads(noBytes, [walked, a], mounts))
  expect(charge(b, null)).toBe(2)
  expect(charge(a, null)).toBe(2)
  const shared: [PathSpec, number, number, boolean][] = []
  ;({ charge } = cappedReads(noBytes, [walked], mounts, undefined, (d, limit, count, separate) => {
    shared.push([d, limit, count, separate])
  }))
  // What is left of an allowance other walks share is not known here.
  expect(charge(a, null)).toBe(0)
  expect(shared).toEqual([[walked, 3, 0, false]])
})

class RefusingRAM extends RAMVFS {
  reads: string[] = []
  queries: [readonly string[], readonly string[] | null][] = []

  override read(
    path: PathSpec,
    handed?: Handed,
    offset?: number,
    size?: number | null,
  ): Promise<ByteSource> | AsyncIterable<Uint8Array> {
    this.reads.push(path.vfsPath)
    return super.read(path, handed, offset, size)
  }

  override searchFiles(
    _scope: PathSpec,
    query: FileSearchQuery,
    _controls: FileSearchControls,
  ): BatchStream<FileEntry> {
    this.queries.push([query.texts, query.patterns ?? null])
    if (query.texts.length === 0) throw new Error('search a word of 3 or more letters')
    return null
  }
}

// Twin of test_a_mount_refuses_a_search_it_cannot_narrow: a search no text
// narrows asks the mount first, without the patterns when no index could use
// them (-v), and its refusal is the operand's error, as grep and rg report a
// directory they cannot read. A dotted spelling of the folder is asked too,
// though no answer stands in for its walk.
it.each<[string, [string[], string[] | null][]]>([
  ['rg -lv ada /d', [[[], null]]],
  ['rg -l ad /d', [[[], ['ad']]]],
  ['grep -rlv ada /d', [[[], null]]],
  ['grep -rl ad /d', [[[], ['ad']]]],
  ['rg -lv ada /d/.', [[[], null]]],
  ['rg -l ad /d/.', [[[], ['ad']]]],
  ['grep -rlv ada /d/.', [[[], null]]],
  ['grep -rl ad /d/.', [[[], ['ad']]]],
])('lets a mount refuse %s, which no text narrows', async (line, queries) => {
  const vfs = new RefusingRAM()
  const words = line.split(' ')
  const [name, operand] = [words[0] ?? '', words.at(-1) ?? '']
  expect(await run(vfs, line)).toEqual([
    '',
    `${name}: ${operand}: search a word of 3 or more letters\n`,
    2,
  ])
  expect(vfs.queries).toEqual(queries)
  expect(vfs.reads).toEqual([])
})

it.each(['rg -lv', 'grep -rlv'])(
  '%s searches the other operands beside a refused folder',
  async (cmd) => {
    const vfs = new RefusingRAM()
    expect(await run(vfs, `${cmd} ada /d /d/c.txt`)).toEqual([
      '/d/c.txt\n',
      `${cmd.split(' ')[0] ?? ''}: /d: search a word of 3 or more letters\n`,
      2,
    ])
    expect(vfs.reads).toEqual(['d/c.txt'])
  },
)

it.each(['rg -qv', 'grep -rqv'])('%s exits 0 on a match beside a refused folder', async (cmd) => {
  const vfs = new RefusingRAM()
  expect(await run(vfs, `${cmd} ada /d /d/c.txt`)).toEqual([
    '',
    `${cmd.split(' ')[0] ?? ''}: /d: search a word of 3 or more letters\n`,
    0,
  ])
})

class FailingSearchRAM extends RAMVFS {
  override searchFiles(
    scope: PathSpec,
    _query: FileSearchQuery,
    _controls: FileSearchControls,
  ): BatchStream<FileEntry> {
    throw eacces(scope)
  }
}

// Twin of test_a_failed_refusal_ask_leaves_the_folder_to_the_walk: the ask is
// advisory, so a filesystem error from the hook is no refusal and the line
// answers as it does on a mount with no search hook.
it.each(['rg -lv ada /d', 'grep -rlv ada /d', 'rg -l ad /d/.'])(
  '%s answers as with no search hook when asking the mount fails',
  async (line) => {
    expect(await run(new FailingSearchRAM(), line)).toEqual(await run(new RAMVFS(), line))
  },
)

class AnsweringRAM extends RAMVFS {
  override searchFiles(
    scope: PathSpec,
    _query: FileSearchQuery,
    _controls: FileSearchControls,
  ): BatchStream<FileEntry> {
    const base = scope.virtual.replace(/\/+$/, '')
    const key =
      [...this.store.files.keys()]
        .filter((k) => k.startsWith(`${base}/`))
        .sort(compareCodePoints)[0] ?? ''
    const stat = new FileStat({
      name: key.split('/').at(-1) ?? '',
      type: FileType.FILE,
      size: this.store.files.get(key)?.byteLength ?? 0,
    })
    const path = mountedPath(scope, key.slice(base.length))
    return (async function* () {
      for (let i = 0; i < 200; i++) yield await Promise.resolve({ path, stat })
    })()
  }
}

// Twin of test_a_dropped_answer_holds_none_of_the_kept_answers_allowance: the
// dotted folder's answer is asked only whether the mount refuses and then
// dropped, so the folder beside it has the whole allowance.
it('leaves a dropped answer out of the allowance kept answers share', async () => {
  const line = 'rg -l ada /d/. /d/sub'
  expect(await run(new AnsweringRAM(), line, undefined, {}, undefined, 75_000)).toEqual(
    await run(new RAMVFS(), line, undefined, {}, undefined, 75_000),
  )
})

class OrderedRAM extends RAMVFS {
  override readonly searchCoversTree = true
  override readonly searchInWalkOrder = true
  override searchLimit = 1
  readonly yielded: string[] = []

  override async *searchFiles(
    scope: PathSpec,
    _query: FileSearchQuery,
    _controls: FileSearchControls,
  ): AsyncIterable<FileEntry> {
    for (const [key, content] of [...this.store.files].sort(([a], [b]) =>
      compareCodePoints(a, b),
    )) {
      const path = mountedPath(scope, key)
      const stat = new FileStat({
        name: key.slice(1),
        type: FileType.FILE,
        size: content.byteLength,
      })
      this.yielded.push(key)
      yield await Promise.resolve({ path, stat, content })
    }
  }
}

// Twin of test_a_search_tells_the_index_of_its_hits_together.
it.each([
  ['rg -l', false],
  ['rg -l', true],
  ['grep -rl', false],
  ['grep -rl', true],
])('%s tells the index of its hits together, paged: %s', async (command, paged) => {
  class Listed extends OrderedRAM {
    override readonly local = false
    override readonly searchInWalkOrder = paged as true
  }
  const db = new Listed()
  db.searchLimit = 100
  const names = Array.from({ length: 30 }, (_, at) => `/f${String(at).padStart(2, '0')}`)
  const last = names.at(-1) ?? ''
  for (const name of names.slice(0, -1)) db.store.files.set(name, ENC.encode('needle\n'))
  const ws = new Workspace({ '/db': db }, { mode: MountMode.WRITE })
  try {
    expect((await ws.shell('ls /db')).exitCode).toBe(0)
    db.store.files.set(last, ENC.encode('needle\n'))
    const index = ws.mount('/db').indexStore
    const told = vi.spyOn(index, 'invalidateMissing')
    const printed = (await ws.shell(`${command} needle /db | sort`)).stdoutText.trim().split('\n')
    expect(printed).toEqual(names.map((name) => `/db${name}`))
    expect(told.mock.calls[0]?.[0]).toEqual(expect.arrayContaining(printed))
    // Not one call a hit, whatever else the walk looks at.
    expect(told.mock.calls.length).toBeLessThan(4)
    // The listing left the new file out.
    expect((await ws.shell('ls /db')).stdoutText.trim().split('\n').at(-1)).toBe(last.slice(1))
  } finally {
    await ws.close()
  }
})

/** Run `act` on the path of each hit a search serves, just before. */
function onHit(act: (path: string) => Promise<void>): void {
  type Judge = (call: { path: PathSpec }, ...rest: unknown[]) => Promise<unknown>
  const judges = CachedReads.prototype as unknown as { judgeHeld: Judge }
  const judge = judges.judgeHeld
  const spy = vi.spyOn(judges, 'judgeHeld').mockImplementation(async function (
    this: unknown,
    call,
    ...rest
  ) {
    const answer = await judge.call(this, call, ...rest)
    await act(call.path.virtual)
    return answer
  })
  onTestFinished(() => {
    spy.mockRestore()
  })
}

it.each([
  ['rg -q', 'echo absent > /db/a', 'needle\n', 0],
  ['grep -rq', 'echo absent > /db/a', 'needle\n', 0],
  ['rg -q', 'echo absent > /db/a', 'absent\n', 1],
  ['grep -rq', 'echo absent > /db/a', 'absent\n', 1],
  ['rg -q', 'rm /db/a', 'needle\n', 0],
  ['grep -rq', 'rm /db/a', 'needle\n', 0],
  ['rg -q', 'rm /db/a', 'absent\n', 2],
  ['grep -rq', 'rm /db/a', 'absent\n', 2],
] as const)(
  '%s rechecks siblings after %s with content %j',
  async (command, write, sibling, expected) => {
    const db = new OrderedRAM()
    db.searchLimit = 2
    db.store.files.set('/a', ENC.encode('needle\n'))
    db.store.files.set('/b', ENC.encode(sibling))
    const ws = new Workspace({ '/db': db }, { mode: MountMode.WRITE })
    let changed = false
    onHit(async (path) => {
      if (!changed && path === '/db/a') {
        changed = true
        expect(db.yielded[0]).toBe('/a')
        expect((await ws.shell(write)).exitCode).toBe(0)
      }
    })
    try {
      const result = await ws.shell(`${command} --no-messages needle /db`)
      expect(changed).toBe(true)
      expect([result.stdoutText, result.stderrText, result.exitCode]).toEqual(['', '', expected])
    } finally {
      await ws.close()
    }
  },
)

it.each([
  ['rg -q needle /parent', ''],
  ['rg -l needle /parent', '/parent/db/c.txt\n'],
])('%s honors parent ignore rules before stopping a nested search', async (line, expected) => {
  const parent = new RAMVFS()
  parent.store.files.set('/.ignore', ENC.encode('a.txt\nb.txt\n'))
  const child = new OrderedRAM()
  for (const key of ['/a.txt', '/b.txt', '/c.txt'])
    child.store.files.set(key, ENC.encode('needle\n'))
  const ws = new Workspace({ '/parent': parent, '/parent/db': child })
  try {
    const result = await ws.shell(line)
    expect([DEC.decode(result.stdout), DEC.decode(result.stderr), result.exitCode]).toEqual([
      expected,
      '',
      0,
    ])
    expect(child.yielded).toEqual(['/a.txt', '/b.txt', '/c.txt'])
  } finally {
    await ws.close()
  }
})

it('rg asks the index for a subtree beside a nested mount', async () => {
  const parent = new SearchRAM({ lines: null })
  for (const dir of ['/other', '/skip', '/team']) parent.store.dirs.add(dir)
  for (const [key, data] of Object.entries({
    '/.ignore': 'other/gone.txt\nskip/\n',
    '/other/gone.txt': 'needle\n',
    '/other/kept.txt': 'needle\n',
    '/other/plain.txt': 'nothing\n',
    '/skip/s.txt': 'needle\n',
  }))
    parent.store.files.set(key, ENC.encode(data))
  const child = new RAMVFS()
  child.store.files.set('/z.txt', ENC.encode('needle\n'))
  const ws = new Workspace({ '/db': parent, '/db/team/old': child })
  try {
    const result = await ws.shell('rg -l needle /db')
    expect([DEC.decode(result.stdout), DEC.decode(result.stderr), result.exitCode]).toEqual([
      '/db/other/kept.txt\n/db/team/old/z.txt\n',
      '',
      0,
    ])
    expect(parent.asked).toEqual([['needle', false]])
    expect(parent.reads).not.toContain('other/plain.txt')
    expect(parent.reads).not.toContain('skip/s.txt')
  } finally {
    await ws.close()
  }
})

/** An index that names every file, ignore files included, in walk order. */
class NamedRAM extends RAMVFS {
  override readonly searchCoversTree = true
  override readonly searchInWalkOrder = true
  listings = 0

  override readdir(...args: Parameters<RAMVFS['readdir']>): ReturnType<RAMVFS['readdir']> {
    this.listings += 1
    return super.readdir(...args)
  }

  override async *searchFiles(scope: PathSpec): AsyncIterable<FileEntry> {
    for (const [key, content] of [...this.store.files].sort(([a], [b]) =>
      compareComponents(a, b),
    )) {
      const stat = new FileStat({
        name: key.slice(key.lastIndexOf('/') + 1),
        type: FileType.FILE,
        size: content.byteLength,
      })
      yield await Promise.resolve({ path: mountedPath(scope, key), stat })
    }
  }
}

describe('ignore files a paged search meets after names that sort first', () => {
  it.each([
    ['.ignore', { '#a.log': 'needle\n', '.ignore': '*.log\n', 'c.txt': 'needle\n' }],
    ['.rgignore', { '!a.log': 'needle\n', '.rgignore': '*.log\n', 'c.txt': 'needle\n' }],
    ['a repository', { '#a.log': 'needle\n', '.git/HEAD': '', '.gitignore': '*.log\n' }],
    ['a parent', { '+d/a.log': 'needle\n', '+d/b': 'needle\n', '.ignore': '*.log\n' }],
    ['a subfolder', { 'd/#a.log': 'needle\n', 'd/.ignore': '*.log\n', 'd/z': 'needle\n' }],
    ['hidden names', { '.a.log': 'needle\n', '.git2/b.log': 'needle\n', '.ignore': '*.log\n' }],
  ])('applies %s to the whole folder', async (_, files: Record<string, string>) => {
    for (const command of ['rg -l needle /db', 'rg --hidden -l needle /db']) {
      const answers = []
      for (const db of [new RAMVFS(), new NamedRAM()]) {
        db.walkLimit = -1
        const ws = new Workspace({ '/db': db }, { mode: MountMode.WRITE })
        for (const [name, text] of Object.entries(files)) {
          const folder = name.slice(0, Math.max(0, name.lastIndexOf('/')))
          if (folder !== '') await ws.shell(`mkdir -p '/db/${folder}'`)
          db.store.files.set(`/${name}`, ENC.encode(text))
        }
        if (db instanceof NamedRAM) db.listings = 0
        const result = await ws.shell(command)
        answers.push([result.stdoutText, result.stderrText, result.exitCode])
        if (db instanceof NamedRAM) expect(db.listings).toBe(0)
        await ws.close()
      }
      expect(answers[1]).toEqual(answers[0])
      expect(answers[1]?.[0]).not.toContain('.log')
    }
  })

  // It reads 4,200 files, which takes a slow runner about five seconds.
  it('lists no folder for one a later page names', async () => {
    const db = Object.assign(new NamedRAM(), { walkLimit: 0, searchLimit: 5000 })
    const ws = new Workspace({ '/db': db }, { mode: MountMode.WRITE })
    const early = Array.from({ length: 4200 }, (_, i) => `#${String(i).padStart(4, '0')}.log`)
    for (const name of early) db.store.files.set(`/${name}`, ENC.encode('needle\n'))
    db.store.files.set('/.ignore', ENC.encode('*.log\n'))
    const result = await ws.shell('rg -l needle /db | wc -l')
    expect([result.stdoutText.trim(), result.stderrText]).toEqual(['4200', ''])
    expect(db.listings).toBe(0)
    await ws.close()
  }, 30_000)
})

/** An index in walk order that keeps note of the folders it is asked for. */
class FoldersRAM extends RAMVFS {
  override readonly searchCoversTree = true
  override readonly searchInWalkOrder = true
  readonly asked: string[] = []
  open = 0
  mostOpen = 0
  refuses: string | null = null
  declines: string | null = null
  onAsk: (folder: string) => void | Promise<void> = () => undefined

  override searchFiles(scope: PathSpec): Promise<AsyncIterable<FileEntry> | null> {
    this.asked.push(scope.virtual)
    if (scope.virtual === this.refuses) throw new Error('search a longer word')
    return Promise.resolve(scope.virtual === this.declines ? null : this.hits(scope))
  }

  private async *hits(scope: PathSpec): AsyncIterable<FileEntry> {
    this.open += 1
    this.mostOpen = Math.max(this.mostOpen, this.open)
    try {
      await this.onAsk(scope.virtual)
      const below = scope.vfsPath === '' ? '/' : `/${scope.vfsPath}/`
      const files = [...this.store.files].filter(([key]) => key.startsWith(below))
      for (const [key, content] of files.sort(([a], [b]) => compareComponents(a, b))) {
        const name = key.slice(key.lastIndexOf('/') + 1)
        const stat = new FileStat({ name, type: FileType.FILE, size: content.byteLength })
        yield await Promise.resolve({ path: mountedPath(scope, key), stat, content })
      }
    } finally {
      this.open -= 1
    }
  }
}

describe('a search of several folders', () => {
  const names = ['a/1', 'a/sub/2', 'b/3', 'b/4', 'c/5', 'c/sub/5']

  async function answersOf(
    line: string,
    prepare: (db: FoldersRAM) => void = () => undefined,
    files: readonly string[] = names,
  ) {
    const answers = []
    const indexed = new FoldersRAM()
    prepare(indexed)
    for (const db of [new RAMVFS(), indexed]) {
      const ws = new Workspace({ '/db': db }, { mode: MountMode.WRITE })
      try {
        await ws.shell('mkdir -p /db/a/sub /db/b /db/c/sub')
        for (const name of files) db.store.files.set(`/${name}`, ENC.encode('needle\n'))
        db.store.files.set('/c/.ignore', ENC.encode('5\n'))
        const result = await ws.shell(line)
        answers.push([result.stdoutText, result.stderrText, result.exitCode])
      } finally {
        await ws.close()
      }
    }
    expect(indexed.open).toBe(0)
    return { plain: answers[0], indexed: answers[1], db: indexed }
  }

  it.each([
    'grep -rl needle /db/b /db/a /db/c',
    'grep -rn needle /db/a /db/nosuch /db/c',
    'grep -rl needle /db/a /db/b/3 /db/c',
    'rg -l needle /db/b /db/a /db/c',
    'rg --sort path -n needle /db/c /db/a',
    'rg -l needle /db/a /db/b/3 /db/c',
  ])('asks for each folder when it gets there: %s', async (line) => {
    const { plain, indexed, db } = await answersOf(line)
    expect(indexed).toEqual(plain)
    const folders = line.split(' ').filter((word) => /^\/db\/[abc]$/.test(word))
    expect(db.asked).toEqual(folders)
    expect(db.mostOpen).toBe(1)
  })

  // One file in each of two folders, and `asked`, which settles once the index
  // is asked for the second.
  async function twoFolders(run: (ws: Workspace, db: FoldersRAM, asked: Promise<void>) => unknown) {
    const db = new FoldersRAM()
    const ws = new Workspace({ '/db': db }, { mode: MountMode.WRITE })
    try {
      await ws.shell('mkdir -p /db/a /db/b')
      for (const name of ['a/1', 'b/2']) db.store.files.set(`/${name}`, ENC.encode('needle\n'))
      const asked = new Promise<void>((resolve) => {
        db.onAsk = (folder) => {
          if (folder === '/db/b') resolve()
        }
      })
      await run(ws, db, asked)
    } finally {
      await ws.close()
    }
  }

  it.each(['grep -rl', 'rg -l'])(
    '%s asks for the next folder while it reads the last files of one',
    async (command) => {
      await twoFolders(async (ws, db, asked) => {
        onHit(() => asked)
        const result = await ws.shell(`${command} needle /db/a /db/b`)
        expect(result.stdoutText).toBe('/db/a/1\n/db/b/2\n')
        expect([db.open, db.mostOpen]).toEqual([0, 1])
      })
    },
  )

  it.each(['grep -rl', 'rg -l'])(
    '%s leaves a file written to the next folder after it was asked for to the next search',
    async (command) => {
      await twoFolders(async (ws, _, asked) => {
        let written = false
        onHit(async () => {
          if (written) return
          written = true
          await asked
          await ws.vfs.write('/db/b/1', ENC.encode('needle\n'))
        })
        const result = await ws.shell(`${command} needle /db/a /db/b`)
        expect(result.stdoutText).toBe('/db/a/1\n/db/b/2\n')
      })
    },
  )

  it.each(['grep -rq', 'rg -q'])('%s asks for no folder past its match', async (command) => {
    await twoFolders(async (ws, db) => {
      const result = await ws.shell(`${command} needle /db/a /db/b`)
      expect([result.exitCode, db.asked, db.open]).toEqual([0, ['/db/a'], 0])
    })
  })

  it.each(['grep -rqw', 'rg -qw'])(
    '%s closes a folder asked for early that the walk never reaches',
    async (command) => {
      await twoFolders(async (ws, db) => {
        // The third page, two files at most, ends the first folder's answer.
        for (const at of [1, 2]) db.store.files.set(`/a/${String(at)}`, ENC.encode('needlework\n'))
        db.store.files.set('/a/3', ENC.encode('needle\n'))
        // The match waits until the next folder is being asked for.
        const asked = new Promise<void>((resolve) => {
          db.onAsk = async (folder) => {
            if (folder !== '/db/b') return
            const { fileSignal } = currentCaller()
            resolve()
            // It answers once the search that asked is closing.
            await new Promise((settle) => fileSignal?.addEventListener('abort', settle))
          }
        })
        onHit(async (path) => {
          if (path === '/db/a/3') await asked
        })
        const result = await ws.shell(`${command} needle /db/a /db/b`)
        expect([result.exitCode, db.asked, db.open]).toEqual([0, ['/db/a', '/db/b'], 0])
      })
    },
  )

  it.each([
    ['grep -rl', '/db/a /db/b /db/c'],
    ['rg -l', '/db/a /db/b /db/c'],
    ['grep -rl', '/db/b /db/a /db/c'],
    ['rg -l', '/db/b /db/a /db/c'],
  ])('%s refuses only the folder its index declines: %s', async (command, folders) => {
    const { indexed } = await answersOf(`${command} needle ${folders}`, (db) => {
      db.declines = '/db/b'
      db.walkLimit = 0
      db.searchLimit = 100
    })
    const last = command === 'rg -l' ? '' : '/db/c/5\n/db/c/sub/5\n'
    const said = 'stopped after 0 files (walk_limit); narrow the path'
    expect(indexed).toEqual([
      `/db/a/1\n/db/a/sub/2\n${last}`,
      `${command.split(' ')[0] ?? ''}: /db/b: ${said}\n`,
      2,
    ])
  })

  // More than a page of files, so the index is still open at the first match.
  const many = Array.from({ length: 4200 }, (_, i) => `a/${String(i).padStart(4, '0')}`)
  it.each(['grep -rq needle /db/a /db/b', 'rg -q needle /db/a /db/b'])(
    'closes the index at the first match and asks for no other folder: %s',
    async (line) => {
      const { indexed, db } = await answersOf(line, undefined, many)
      expect(indexed).toEqual(['', '', 0])
      expect(db.asked).toEqual(['/db/a'])
    },
  )

  it.each(['grep -rl', 'rg -l'])('%s walks a folder the index declines', async (command) => {
    const line = `${command} needle /db/a /db/b /db/c`
    const { plain, indexed } = await answersOf(line, (db) => (db.declines = '/db/b'))
    expect(indexed).toEqual(plain)
  })

  it.each(['grep -rl', 'rg -l'])(
    '%s counts each file of a folder the index declines, in the order it is listed',
    async (command) => {
      const { indexed } = await answersOf(`${command} needle /db/a /db/b`, (db) => {
        db.declines = '/db/b'
        db.walkLimit = 1
        db.searchLimit = 100
        db.readTree = () => Promise.resolve(null)
        const listed = db.readdir.bind(db)
        db.readdir = async (path) => (await listed(path)).reverse()
      })
      const said = 'stopped after 1 files (walk_limit); narrow the path'
      expect(indexed).toEqual([
        '/db/a/1\n/db/a/sub/2\n/db/b/4\n',
        `${command.split(' ')[0] ?? ''}: /db/b: ${said}\n`,
        2,
      ])
    },
  )

  it.each([
    ['grep', 'grep -rl needle /db/a /db/b /db/b /db/c', '/db/c/5\n/db/c/sub/5\n'],
    // The rules above the folder after the refused one still apply to it.
    ['rg', 'rg -l needle /db/a /db/b /db/b /db/c/sub', ''],
  ])('%s reports a folder the index refuses and goes on', async (name, line, last) => {
    const { indexed } = await answersOf(line, (db) => (db.refuses = '/db/b'))
    const said = `${name}: /db/b: search a longer word\n`
    expect(indexed).toEqual([`/db/a/1\n/db/a/sub/2\n${last}`, said + said, 2])
  })
})

it('remembers counted files by their place where they are read in walk order', () => {
  const charged = new ChargedReads()
  charged.add('/early', '/early/z')
  charged.inWalkOrder('/db')
  expect(charged.has('/early', '/early/z')).toBe(true)
  const files = ['/db/a/1', '/db/a.txt', '/db/b']
  for (const path of files) {
    expect(charged.has('/db', path)).toBe(false)
    charged.add('/db', path)
  }
  expect(files.filter((path) => charged.has('/db', path))).toEqual(files)
  expect(charged.has('/db', '/db/b/1')).toBe(false)
  expect(charged.has('/other', '/other/a')).toBe(false)
})

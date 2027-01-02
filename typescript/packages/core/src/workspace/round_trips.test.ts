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

import { describe, expect, it } from 'vitest'
import { MissingPathError } from '../errors/fs.ts'
import type { ByteSource } from '../io/types.ts'
import {
  DirListing,
  type FileEntry,
  type FileRead,
  type FileSearchQuery,
  FileStat,
  FileType,
  MountMode,
  type PathSpec,
} from '../types.ts'
import { childSpec, mountedPath } from '../utils/key_prefix.ts'
import { rstripSlash, stripSlash, compareCodePoints } from '../stdlib/str.ts'
import { VFS } from '../vfs/base.ts'
import { RAMVFS } from '../vfs/ram/ram.ts'
import type { FileSearchControls, Handed, ReadDirOptions } from '../vfs/types.ts'
import { captureLogs } from '../test-utils.ts'
import { Workspace } from './workspace/workspace.ts'

const ENC = new TextEncoder()
const DEC = new TextDecoder()

const AGENTS = Array.from({ length: 12 }, (_, i) => `a${String(i).padStart(2, '0')}`)
const AUTOMATIONS = ['x0', 'x1']
const FOLDERS = 1 + AGENTS.length * (2 + AUTOMATIONS.length)

type Ran = [exitCode: number, stdout: string, stderr: string]
type Waited = [rounds: number, calls: number]

function fill(vfs: RAMVFS): void {
  const { dirs, files } = vfs.store
  for (const agent of AGENTS) {
    dirs.add(`/${agent}`)
    dirs.add(`/${agent}/automations`)
    files.set(`/${agent}/AGENT.md`, ENC.encode(`agent ${agent}\n`))
    for (const name of AUTOMATIONS) {
      const folder = `/${agent}/automations/${name}`
      dirs.add(folder)
      files.set(`${folder}/config.json`, ENC.encode('{"on": true}\n'))
      files.set(`${folder}/prompt.md`, ENC.encode(`needle ${agent} ${name}\n`))
    }
  }
}

/**
 * A remote mount whose calls all wait for the ones asked beside them: `rounds`
 * counts how many times the line waited for the mount.
 */
class Rounds extends RAMVFS {
  override readonly local: boolean = false
  override readonly soleWriter: boolean = false
  override readonly concurrentReads: number = 8
  override readonly indexTtl: number = 600
  readonly calls: string[] = []
  rounds = 0
  private waiting: (() => void)[] = []
  private answering = false

  constructor() {
    super()
    fill(this)
  }

  private async answer(): Promise<void> {
    // The line has asked for all it can once no call joins for a while.
    let asked = -1
    while (this.waiting.length !== asked) {
      asked = this.waiting.length
      for (let turn = 0; turn < 60; turn++) {
        await new Promise<void>((resolve) => setImmediate(resolve))
      }
    }
    this.rounds += 1
    this.answering = false
    for (const go of this.waiting.splice(0)) go()
  }

  protected async trip(name: string, path: PathSpec): Promise<void> {
    this.calls.push(`${name} ${rstripSlash(path.virtual)}`)
    const answered = new Promise<void>((resolve) => this.waiting.push(resolve))
    if (!this.answering) {
      this.answering = true
      void this.answer()
    }
    await answered
  }

  override async readdir(path: PathSpec): Promise<FileStat[]> {
    await this.trip('readdir', path)
    return super.readdir(path)
  }

  override async stat(path: PathSpec): Promise<FileStat> {
    await this.trip('stat', path)
    return super.stat(path)
  }

  override async read(
    path: PathSpec,
    handed?: Handed,
    offset = 0,
    size: number | null = null,
  ): Promise<ByteSource> {
    await this.trip('read', path)
    return super.read(path, handed, offset, size)
  }
}

/** The same mount, answering no whole tree. */
class Listed extends Rounds {}
// eslint-disable-next-line @typescript-eslint/unbound-method
Object.defineProperty(Listed.prototype, 'readTree', { value: VFS.prototype.readTree })

/** The same mount, listing as many levels below a folder as the line goes on to read. */
class Leveled extends Listed {
  async levels(path: PathSpec, options?: ReadDirOptions): Promise<DirListing> {
    const depth = options?.remainingDepth ?? 1
    await this.trip(`readdir:${String(depth)}`, path)
    const entries = await this.rows(path)
    const seeds = new Map<string, FileStat[]>()
    let level: [string, FileStat[]][] = [['', entries]]
    for (let below = 1; below < Math.min(depth, 9); below++) {
      const next: typeof level = []
      for (const [folder, rows] of level) {
        for (const row of rows) {
          if (row.type !== FileType.DIRECTORY) continue
          const name = stripSlash(`${folder}/${row.name}`)
          next.push([name, await this.rows(childSpec(path, name))])
        }
      }
      for (const [name, rows] of next) seeds.set(name, rows)
      level = next
    }
    return new DirListing({ entries, seeds })
  }

  private rows(path: PathSpec): Promise<FileStat[]> {
    return RAMVFS.prototype.readdir.call(this, path)
  }
}
// eslint-disable-next-line @typescript-eslint/unbound-method
Object.defineProperty(Leveled.prototype, 'readdir', { value: Leveled.prototype.levels })

class Trees extends Rounds {
  override async readTree(path: PathSpec, handed?: Handed): Promise<Map<string, FileStat> | null> {
    await this.trip('readTree', path)
    return super.readTree(path, handed)
  }
}

/** The same mount with an index that covers it. */
class Searched extends Trees {
  override readonly searchCoversTree = true

  override searchFiles(
    scope: PathSpec,
    query: FileSearchQuery,
    _controls: FileSearchControls,
  ): Promise<AsyncIterable<FileEntry> | null> {
    return Promise.resolve(query.texts.length === 0 ? null : this.hits(scope, query))
  }

  private async *hits(scope: PathSpec, query: FileSearchQuery): AsyncIterable<FileEntry> {
    await this.trip('searchFiles', scope)
    const base = stripSlash(scope.vfsPath)
    const files = [...this.store.files].sort(([a], [b]) => compareCodePoints(a, b))
    for (const [key, content] of files) {
      if (base !== '' && !stripSlash(key).startsWith(`${base}/`)) continue
      if (!query.texts.some((text) => DEC.decode(content).includes(text))) continue
      yield {
        path: mountedPath(scope, key),
        stat: new FileStat({
          name: key.slice(key.lastIndexOf('/') + 1),
          type: FileType.FILE,
          size: content.byteLength,
        }),
        content,
      }
    }
  }
}

async function ran(vfs: RAMVFS, line: string, cwd = '/'): Promise<Ran> {
  const ws = new Workspace({ '/m': [vfs, MountMode.READ] })
  try {
    const out = await ws.shell(`cd ${cwd} && ${line}`)
    return [out.exitCode, DEC.decode(out.stdout), DEC.decode(out.stderr)]
  } finally {
    await ws.close()
  }
}

/** What the line prints over the same files in memory. */
function plain(line: string, cwd: string): Promise<Ran> {
  const ram = new RAMVFS()
  fill(ram)
  return ran(ram, line, cwd)
}

type Case = [line: string, cwd: string, listed: Waited, trees: Waited, searched: Waited]

// Six files of the same bytes, and those bytes' checksum.
const CONFIGS = AGENTS.slice(0, 6).map((agent) => `/m/${agent}/automations/x0/config.json`)
const CONFIG_MD5 = 'ba602d74887c36a622c822d5021e50e2'

const CASES: Case[] = [
  ['find /m', '/', [8, 50], [1, 2], [1, 2]],
  ['find /m -maxdepth 2', '/', [3, 14], [3, 14], [3, 14]],
  ['tree /m', '/', [8, 50], [1, 2], [1, 2]],
  ['tree -L 2 /m', '/', [3, 14], [3, 14], [3, 14]],
  ['tree -L 2 -r /m', '/', [14, 14], [14, 14], [14, 14]],
  ['du -s /m', '/', [8, 50], [1, 2], [1, 2]],
  ['ls -R /m', '/', [8, 49], [1, 1], [1, 1]],
  ['ls -Rr /m', '/', [49, 49], [1, 1], [1, 1]],
  ['ls -R /m/a00 /m/a01', '/', [4, 8], [1, 2], [1, 2]],
  ['tree /m/a00 /m/a01', '/', [4, 10], [2, 4], [2, 4]],
  ['tree -L 1 /m/a00 /m/a01 /m/a02', '/', [2, 6], [2, 6], [2, 6]],
  ['find /m -name x0 -prune -o -print', '/', [7, 38], [7, 38], [7, 38]],
  ['find . -name x0 -prune -o -print', '/m', [8, 39], [8, 39], [8, 39]],
  ['find /m -name prompt.md -print0', '/', [8, 50], [1, 2], [1, 2]],
  ['find /m -name prompt.md -quit', '/', [5, 5], [3, 3], [3, 3]],
  ['find /m/* -name prompt.md', '/', [8, 49], [5, 13], [5, 13]],
  ['du -s /m/*', '/', [8, 49], [4, 13], [4, 13]],
  ['cat /m/*/automations/x0/config.json', '/', [6, 25], [6, 25], [6, 25]],
  ['ls /m/*/automations/x0/config.json', '/', [5, 25], [5, 25], [5, 25]],
  ['sort /m/*/AGENT.md', '/', [5, 25], [5, 25], [5, 25]],
  ['du /m/a00/AGENT.md', '/', [1, 1], [1, 1], [1, 1]],
  ['tree /m/a00/AGENT.md', '/', [1, 1], [1, 1], [1, 1]],
  ['find /m/a00/AGENT.md -size +0', '/', [1, 1], [1, 1], [1, 1]],
  ['tar -cf - /m/a00/AGENT.md | wc -c', '/', [2, 2], [2, 2], [2, 2]],
  ['ls /m/a00/AGENT.md', '/', [2, 2], [2, 2], [2, 2]],
  ['ls -l /m/a00/AGENT.md', '/', [2, 2], [2, 2], [2, 2]],
  ['ls -la /m/a00/AGENT.md', '/', [1, 3], [1, 3], [1, 3]],
  ['ls -la /m/a00/automations', '/', [1, 3], [1, 3], [1, 3]],
  ['ls -la /m/nope', '/', [1, 3], [1, 3], [1, 3]],
  ['ls -l /m/a00/*', '/', [2, 2], [2, 2], [2, 2]],
  ['ls /m/a00/automations/x0/*', '/', [1, 1], [1, 1], [1, 1]],
  ['nl /m/a00/AGENT.md /m/a01/AGENT.md /m/a02/AGENT.md', '/', [4, 6], [4, 6], [4, 6]],
  ['cut -c1-3 /m/a00/AGENT.md /m/a01/AGENT.md /m/a02/AGENT.md', '/', [2, 6], [2, 6], [2, 6]],
  ['sed s/agent/x/ /m/a00/AGENT.md /m/a01/AGENT.md /m/a02/AGENT.md', '/', [1, 3], [1, 3], [1, 3]],
  ["awk '{print $2}' /m/a00/AGENT.md /m/a01/AGENT.md /m/a02/AGENT.md", '/', [1, 3], [1, 3], [1, 3]],
  ['paste /m/a00/AGENT.md /m/a01/AGENT.md /m/a02/AGENT.md', '/', [1, 3], [1, 3], [1, 3]],
  ['diff /m/a00/AGENT.md /m/a01/AGENT.md', '/', [2, 4], [2, 4], [2, 4]],
  ['comm /m/a00/AGENT.md /m/a01/AGENT.md', '/', [1, 2], [1, 2], [1, 2]],
  ['grep -r needle /m', '/', [40, 110], [10, 62], [2, 2]],
  ['rg -l needle /m/a00 /m/a01 /m/a02', '/', [20, 31], [8, 22], [2, 7]],
  ['rg -l needle /m/*/automations', '/', [53, 109], [29, 85], [7, 37]],
  ['rg -c needle /m/a00', '/', [8, 11], [4, 8], [2, 3]],
  ['grep -rl agent /m', '/', [40, 110], [10, 62], [2, 2]],
  ['nl /m/a00/AGENT.md /m/a01/AGENT.md | head -n 1', '/', [4, 4], [4, 4], [4, 4]],
  ['ls -R /m | head -n 3', '/', [8, 49], [1, 1], [1, 1]],
  ['rg -l needle', '/m', [41, 111], [11, 63], [3, 3]],
  ['rg -l absent', '/m', [41, 111], [11, 63], [4, 4]],
  ['rg needle', '/m/a03/automations', [7, 11], [5, 9], [3, 5]],
  [
    `printf '${CONFIGS.map((name) => `${CONFIG_MD5}  ${name}\\n`).join('')}' | md5sum -c`,
    '/',
    [3, 12],
    [3, 12],
    [3, 12],
  ],
  ...(
    [
      ['wc', [8, 12]],
      ['wc -c', [2, 12]],
      ['sort', [1, 6]],
    ] satisfies [string, Waited][]
  ).map(([command, waited]): Case => [
    `printf '${CONFIGS.join('\\0')}' | ${command} --files0-from=-`,
    '/',
    waited,
    waited,
    waited,
  ]),
]

// How many times each line waits for the mount, and how many calls that takes:
// on a mount that lists a folder at a time, on one that answers a whole tree,
// and on one whose index covers it too. A walk in another order than its names'
// (`-r`) asks for each folder as it opens it. What is named as a file is asks
// for nothing below it.
it.each(CASES)('%s in %s waits for its mount no more than it must', async (...row) => {
  const [line, cwd, listed, trees, searched] = row
  const expected = await plain(line, cwd)
  const waited: Waited[] = []
  for (const vfs of [new Listed(), new Trees(), new Searched()]) {
    expect(await ran(vfs, line, cwd)).toEqual(expected)
    waited.push([vfs.rounds, vfs.calls.length])
  }
  expect(waited).toEqual([listed, trees, searched])
})

// A listing says how many levels the line reads from there, so a mount that
// lists them together is asked once for a glob and for what the command lists
// below its matches.
it.each<[line: string, cwd: string, waited: Waited]>([
  ['cat /m/*/automations/x0/config.json', '/', [4, 13]],
  ['ls /m/*/automations/x0/config.json', '/', [1, 1]],
  ['ls -d /m/*/*', '/', [1, 1]],
  ['ls /m/*', '/', [1, 1]],
  ['find /m/* -name prompt.md', '/', [8, 49]],
  ['find /m -maxdepth 2', '/', [1, 2]],
  ['du -s /m/*', '/', [8, 49]],
  ['rg -l needle /m/*/automations', '/', [49, 85]],
  ['sort /m/*/AGENT.md', '/', [3, 13]],
  ['for f in */automations/*; do echo $f; done', '/m', [2, 2]],
])('%s in %s asks once a mount that lists several levels', async (line, cwd, waited) => {
  const vfs = new Leveled()
  expect(await ran(vfs, line, cwd)).toEqual(await plain(line, cwd))
  expect([vfs.rounds, vfs.calls.length]).toEqual(waited)
})

// A copy or an archive knows every file it reads once its walk is done, so they
// are read together whatever folder each is in. `-n` may leave some at the
// source, so it reads each as it comes to it.
it.each<[line: string, listed: Waited, trees: Waited]>([
  ['cp -r /m/a00 /out', [6, 10], [3, 7]],
  ['cp -rn /m/a00 /out', [10, 10], [6, 7]],
  [
    'cp /m/a00/AGENT.md /m/a00/automations/x0/prompt.md /m/a01/automations/x1/config.json /tmp',
    [2, 6],
    [2, 6],
  ],
  ['mv /m/a00 /out', [6, 10], [3, 7]],
  ['tar -cf /out.tar /m/a00', [5, 10], [2, 7]],
  ['tar -cf /out.tar --exclude=prompt.md /m/a00', [5, 8], [2, 5]],
  ['zip -qr /out.zip /m/a00', [5, 10], [2, 7]],
  ['cp -r /m/a00 /m/a01 /m/a02 /m/a03 /tmp', [13, 40], [7, 28]],
  ['tar -cf /out.tar /m/a00 /m/a01 /m/a02 /m/a03', [7, 40], [6, 28]],
  ['zip -qr /out.zip /m/a00 /m/a01 /m/a02 /m/a03', [7, 40], [6, 28]],
])('%s reads its files together', async (line, listed, trees) => {
  const made: Map<string, string>[] = []
  const waited: Waited[] = []
  const plainMount = new RAMVFS()
  fill(plainMount)
  for (const vfs of [plainMount, new Listed(), new Trees()]) {
    const root = new RAMVFS()
    const ws = new Workspace({ '/': [root, MountMode.WRITE], '/m': [vfs, MountMode.WRITE] })
    try {
      const out = await ws.shell(`mkdir -p /tmp && ${line}`)
      expect(out.exitCode, DEC.decode(out.stderr)).toBe(0)
      if (vfs instanceof Rounds) waited.push([vfs.rounds, vfs.calls.length])
      const unpacked = await ws.shell(
        'mkdir /x && cd /x && for f in /out.*; do case $f in' +
          ' *.tar) tar -xf $f ;; *.zip) unzip -q $f ;; esac; done',
      )
      expect(unpacked.exitCode, DEC.decode(unpacked.stderr)).toBe(0)
    } finally {
      await ws.close()
    }
    made.push(
      new Map(
        [...root.store.files]
          .filter(([name]) => !name.startsWith('/out.'))
          .map(([name, data]) => [name, DEC.decode(data)]),
      ),
    )
  }
  expect(made[0]?.size).toBeGreaterThan(0)
  expect(made[1]).toEqual(made[0])
  expect(made[2]).toEqual(made[0])
  expect(waited).toEqual([listed, trees])
})

// A folder the line copies into before it comes to it is copied with what the
// copy left there, so it is not walked ahead of that.
describe.each([Listed, Trees])('a copy off %o', (Kind) => {
  it.each([
    ['cp -r /m/a00 /m/a01 /m/a01', 1, '/m/a01/a01/a00/automations/x0/prompt.md'],
    [
      'mkdir -p /out/a00 && ln -s /m/a01 /out/a00/automations && cp -r /m/a00 /m/a01 /out',
      0,
      '/out/a01/x0/prompt.md',
    ],
  ])('takes what %s put into a later source', async (line, exitCode, holds) => {
    const ws = new Workspace({
      '/': [new RAMVFS(), MountMode.WRITE],
      '/m': [new Kind(), MountMode.WRITE],
    })
    try {
      expect((await ws.shell(line)).exitCode).toBe(exitCode)
      expect((await ws.shell(`cat ${holds}`)).stdoutText).toBe('needle a00 x0\n')
    } finally {
      await ws.close()
    }
  })
})

// A source that is the destination itself, or one its own mount renames, is not
// among the files the line copies.
it.each([
  ['cp /a/a01/automations/x0/prompt.md /b/a00/AGENT.md /b/a00', 1],
  ['rm /b/a00/AGENT.md && mv /a/a01/automations/x0/prompt.md /b/a01/AGENT.md /b/a00', 0],
])('%s reads no file that stays on its mount', async (line, exitCode) => {
  const [source, target] = [new Rounds(), new Rounds()]
  const ws = new Workspace({ '/a': [source, MountMode.WRITE], '/b': [target, MountMode.WRITE] })
  try {
    const out = await ws.shell(line)
    expect(out.exitCode, DEC.decode(out.stderr)).toBe(exitCode)
  } finally {
    await ws.close()
  }
  expect(source.calls).toContain('read /a/a01/automations/x0/prompt.md')
  expect(target.calls.filter((call) => call.startsWith('read '))).toEqual([])
})

it('leaves out of a search a folder nested past the stack', async () => {
  const vfs = new Trees()
  let folder = '/deep'
  for (let depth = 0; depth < 1100; depth++) {
    vfs.store.dirs.add(folder)
    folder += '/d'
  }
  vfs.store.dirs.add(folder)
  vfs.store.files.set(`${folder}/prompt.md`, new TextEncoder().encode('needle\n'))
  expect(await ran(vfs, "grep -rl --exclude-dir=deep 'needle a00 x0' /m")).toEqual([
    0,
    '/m/a00/automations/x0/prompt.md\n',
    '',
  ])
})

it('reads no operand an archive excludes', async () => {
  const kept = AGENTS.slice(0, 3).map((agent) => `${agent}/automations/x0/config.json`)
  const [first = '', ...rest] = kept
  const line = `tar -cf - --exclude=AGENT.md ${first} a00/AGENT.md ${rest.join(' ')} | tar -t`
  const vfs = new Rounds()
  expect(await ran(vfs, line, '/m')).toEqual(await plain(line, '/m'))
  expect(vfs.calls.filter((call) => call.startsWith('read '))).toEqual(
    kept.map((name) => `read /m/${name}`),
  )
})

it.each([Listed, Trees])('lists no start point find prunes (%o)', async (Kind) => {
  const line = 'find /m/a00 /m/a01 /m/a02 -name a01 -prune -o -print'
  const vfs = new Kind()
  expect(await ran(vfs, line)).toEqual(await plain(line, '/'))
  expect(vfs.calls.some((call) => call.endsWith(' /m/a02'))).toBe(true)
  expect(vfs.calls.filter((call) => call.includes('/m/a01'))).toEqual(['stat /m/a01'])
})

/** The same mount, whose walks stop after five entries. */
class Limited extends Rounds {
  override readonly walkLimit = 5
  readonly limits: (number | undefined)[] = []
  override async readTree(path: PathSpec, handed?: Handed): Promise<Map<string, FileStat> | null> {
    this.limits.push(handed?.limit)
    await this.trip('readTree', path)
    return super.readTree(path, handed)
  }
}

it('asks for a level at a time for a walk that prunes', async () => {
  // What lies below a folder it passes over is none of its business.
  const vfs = new Leveled()
  await ran(vfs, 'find /m -maxdepth 3 -name x0 -prune -o -print')
  const listed = vfs.calls.filter((call) => call.startsWith('readdir'))
  expect(listed[0]).toBe('readdir:1 /m')
  expect(listed.every((call) => call.startsWith('readdir:1 '))).toBe(true)
})

it.each(['du -s', 'ls -R', 'tree', 'find'])(
  '%s asks for no more ahead of itself than a limited walk reads',
  async (command) => {
    const vfs = new Limited()
    const [, , stderr] = await ran(vfs, `${command} /m/a00 /m/a01 /m/a02`)
    expect(stderr).toContain('stopped after 5 files')
    expect(vfs.limits.length).toBeGreaterThan(0)
    expect(Math.max(...vfs.limits.map((limit) => limit ?? Infinity))).toBeLessThanOrEqual(6)
  },
)

it.each(['find /m', 'tree /m', 'du -s /m', 'ls -R /m', 'rg x /m'])(
  '%s asks for each folder once',
  async (line) => {
    const vfs = new Listed()
    await ran(vfs, line)
    const listings = vfs.calls.filter((call) => call.startsWith('readdir '))
    expect(listings).toHaveLength(FOLDERS)
    expect(new Set(listings).size).toBe(FOLDERS)
  },
)

it.each(['grep -rl needle /m', 'rg -l needle /m'])(
  '%s reads the files of a folder together while it lists ahead',
  async (line) => {
    const vfs = new Listed()
    const { dirs, files } = vfs.store
    dirs.clear()
    files.clear()
    dirs.add('/')
    for (let i = 0; i < 40; i++) {
      const folder = `/f${String(i).padStart(2, '0')}`
      dirs.add(folder)
      for (let name = 0; name < 20; name++)
        files.set(`${folder}/${String(name).padStart(2, '0')}.md`, ENC.encode('needle\n'))
    }
    const [exitCode, stdout] = await ran(vfs, line)
    expect([exitCode, stdout.split('\n').length - 1]).toEqual([0, 800])
    expect([vfs.rounds, vfs.calls.length]).toEqual([123, 842])
  },
)

/** The same mount, where a file may be a pipe another program writes. */
class Piped extends Rounds {
  override readonly namedPipes = true
}

// A line that needs no more of a file ends its read, but for one that may be a
// pipe, whose writer would meet a closed reader.
it.each<[line: string, asks: boolean]>([
  ['sed 1q /m/a00/AGENT.md /m/a01/AGENT.md', false],
  ["awk '{print; exit}' /m/a00/AGENT.md /m/a01/AGENT.md", false],
  ['sed -n 2p /m/a00/AGENT.md', true],
])('%s reads no further once it can stop', async (line, asks) => {
  for (const vfs of [new Rounds(), new Piped()]) {
    vfs.store.files.set('/a00/AGENT.md', ENC.encode('agent a00\n'.repeat(300_000)))
    expect(await ran(vfs, line)).toEqual([0, 'agent a00\n', ''])
    const stated = asks && vfs.namedPipes ? ['stat /m/a00/AGENT.md'] : []
    expect(vfs.calls).toEqual(['read /m/a00/AGENT.md', ...stated])
  }
})

/** The same mount, whose own fault ends the listing of one folder. */
class Broken extends Listed {
  open = 0

  override async readdir(path: PathSpec): Promise<FileStat[]> {
    this.open += 1
    try {
      const rows = await super.readdir(path)
      if (rstripSlash(path.virtual) === '/m/a00') throw new Error('broken')
      return rows
    } finally {
      this.open -= 1
    }
  }
}

it.each([
  ['ls -R /m', 'ls: broken\n'],
  ['ls -R /m/a00', 'ls: broken\n'],
  ['tree /m', 'tree: broken\n'],
  ['tree /m/a00', 'tree: broken\n'],
])('%s leaves no listing running on a mount that breaks', async (line, stderr) => {
  const vfs = new Broken()
  const ws = new Workspace({ '/m': [vfs, MountMode.READ] })
  try {
    const out = await ws.shell(line)
    expect([out.exitCode, DEC.decode(out.stderr)]).toEqual([1, stderr])
    expect(vfs.open).toBe(0)
  } finally {
    await ws.close()
  }
})

/** The same mount, reading the files a line names in one call. */
class Batched extends Rounds {
  override readMany(paths: readonly PathSpec[]): AsyncIterable<FileRead> {
    return this.together(paths)
  }

  private async *together(paths: readonly PathSpec[]): AsyncIterable<FileRead> {
    const [first] = paths
    if (first !== undefined) await this.trip('readMany', first)
    for (const path of paths) {
      const data = this.store.files.get(`/${stripSlash(path.vfsPath)}`) ?? new Uint8Array()
      const name = path.virtual.slice(path.virtual.lastIndexOf('/') + 1)
      const stat = new FileStat({ name, type: FileType.FILE, size: data.byteLength })
      yield { path, data, stat }
    }
  }
}

// The listing that matched a glob holds its files' rows, so none is asked for.
it.each(['ls -l', 'wc -c', 'stat', 'du -ab'])(
  '%s asks for no file the line listed',
  async (command) => {
    for (const vfs of [new Rounds(), new Batched()]) {
      const [exitCode] = await ran(vfs, `${command} /m/a00/automations/x0/*`)
      expect(exitCode).toBe(0)
      expect(vfs.calls).toEqual(['readdir /m/a00/automations/x0'])
    }
  },
)

/** The same mount, whose batch says which operands are not there. */
class Reported extends Trees {
  override async *readMany(
    paths: readonly PathSpec[],
  ): AsyncGenerator<FileRead | MissingPathError> {
    const [first] = paths
    if (first !== undefined) await this.trip('readMany', first)
    for (const path of paths) if (path.virtual === '/m/gone') yield new MissingPathError(path)
  }
}

it.each(['ls -R /m/a00 /m/gone /m/a01', 'ls -R /m/gone /m/a00'])(
  '%s lists the operands beside a missing one',
  async (line) => {
    const vfs = new Reported()
    const expected = await plain(line, '/')
    expect(expected[0]).toBe(2)
    expect(expected[1]).toContain('/m/a00/automations/x1:')
    expect(await ran(vfs, line)).toEqual(expected)
    expect(vfs.calls[0]).toMatch(/^readMany /)
  },
)

// How many batches and single reads each line makes: none before its options
// hold, nor of a file it may leave alone. Into a pipe its reader may close, the
// first file is read on its own and the next ahead of it.
it.each<[line: string, batches: number, reads: number]>([
  ['expand -t 0 A B', 0, 0],
  ['unexpand --tabs=0 A B', 0, 0],
  ['nl -w abc A B', 0, 0],
  ['sort --files0-from=/m/list A B', 0, 0],
  ["sed 'k;;(' A B", 0, 0],
  ['comm A B C', 0, 0],
  ["awk '{' A B", 0, 0],
  ['diff A A', 0, 0],
  [`awk 'NR==1 {ARGV[2]=""} {print}' A B`, 0, 1],
  ["awk '{print}' A ARGC=2 B", 0, 1],
  ['comm A B | head -n 1', 1, 1],
  ['paste -s A B | head -n 1', 1, 1],
  ['comm A B', 1, 0],
  ['diff A B', 1, 0],
  ['nl A B', 1, 0],
  ['sort A B', 1, 0],
])('%s reads its files together once it looks at one', async (typed, batches, reads) => {
  const line = typed.replace(
    /\b[ABC]\b/g,
    (name) => `/m/${AGENTS['ABC'.indexOf(name)] ?? ''}/AGENT.md`,
  )
  const vfs = new Batched()
  expect(await ran(vfs, line)).toEqual(await plain(line, '/'))
  const kinds = vfs.calls.map((call) => call.split(' ')[0])
  const made = (kind: string): number => kinds.filter((name) => name === kind).length
  expect([made('readMany'), made('read')]).toEqual([batches, reads])
})

// The same mount, whose batches fail.
class Unanswered extends Batched {
  protected override async trip(name: string, path: PathSpec): Promise<void> {
    await super.trip(name, path)
    if (name === 'readMany') throw new Error('no answer')
  }
}

it.each(['comm', 'diff', 'paste', 'sort', "awk '{print}'"])(
  '%s reads each file on its own where the batch fails',
  async (command) => {
    const line = `${command} /m/a00/AGENT.md /m/a01/AGENT.md`
    const vfs = new Unanswered()
    const logs = captureLogs()
    try {
      expect(await ran(vfs, line)).toEqual(await plain(line, '/'))
    } finally {
      logs.restore()
    }
    const failed = logs.records.filter((record) => record.message.includes('no answer'))
    expect(new Set(failed.map((record) => record.level))).toEqual(new Set(['debug']))
    expect(vfs.calls.filter((call) => call.startsWith('read '))).toHaveLength(2)
  },
)

// Another mount has its own limits, and may be slower: nothing of it is asked
// for before the walk comes to it.
it.each([
  ['listed', Listed],
  ['trees', Trees],
])('reads a tree ahead on the mount it is on: %s', async (_name, Kind) => {
  const [near, far] = [new Kind(), new Kind()]
  const asked: string[] = []
  for (const vfs of [near, far]) {
    const push = vfs.calls.push.bind(vfs.calls)
    vfs.calls.push = (...calls) => {
      asked.push(...calls.map((call) => (call.split(' ')[1] ?? '').split('/')[1] ?? ''))
      return push(...calls)
    }
  }
  const ws = new Workspace({ '/near': [near, MountMode.READ], '/far': [far, MountMode.READ] })
  try {
    const out = await ws.shell('tree /near/a00 /near/a01 /far/a02 /far/a03')
    expect(out.exitCode).toBe(0)
  } finally {
    await ws.close()
  }
  expect(asked).toEqual([...asked].sort().reverse())
  expect(new Set(asked)).toEqual(new Set(['near', 'far']))
})

/** The same mount, copying nothing by itself. */
class NoCopy extends Rounds {
  override readonly copy = undefined as never
}

it.each([
  ['a mount that copies', Rounds, false],
  ['a mount that does not', NoCopy, true],
])('reads ahead for a copy only what no mount copies: %s', async (_name, Kind, ahead) => {
  const [near, far] = [new Rounds(), new Kind()]
  far.store.dirs.add('/to')
  const ws = new Workspace({ '/near': [near, MountMode.WRITE], '/far': [far, MountMode.WRITE] })
  try {
    const out = await ws.shell(
      'cp /near/a00/AGENT.md /far/a01/automations/x0/config.json' +
        ' /far/a01/automations/x0/prompt.md /far/to',
    )
    expect(out.exitCode).toBe(0)
  } finally {
    await ws.close()
  }
  expect(near.calls).toContain('read /near/a00/AGENT.md')
  const first = far.calls.findIndex((call) => call.startsWith('read '))
  const wanted = ['config.json', 'prompt.md'].map((name) => `read /far/a01/automations/x0/${name}`)
  expect(far.calls.filter((call) => call.startsWith('read '))).toEqual(ahead ? wanted : [])
  // Side by side, before the first copy is made.
  if (ahead) expect(far.calls.slice(first, first + 2)).toEqual(wanted)
})

// --ignore-file's rules are in hand before the walk, so a file they leave out
// is not fetched. One an .ignore below brings back is still searched.
it.each([
  ['rounds', Rounds, false],
  ['rounds', Rounds, true],
  ['trees', Trees, false],
  ['trees', Trees, true],
])('fetches no file its ignore file names: %s, brought back %s', async (_name, Kind, back) => {
  const [vfs, rules] = [new Kind(), new RAMVFS()]
  rules.store.files.set('/skip', ENC.encode('prompt.md\n'))
  if (back) vfs.store.files.set('/a03/.ignore', ENC.encode('!prompt.md\n'))
  const ws = new Workspace({ '/m': [vfs, MountMode.READ], '/rules': [rules, MountMode.READ] })
  let found: string[]
  try {
    const out = await ws.shell('rg -l --sort path --ignore-file /rules/skip needle /m')
    found = DEC.decode(out.stdout).split('\n').filter(Boolean)
  } finally {
    await ws.close()
  }
  const kept = [0, 1].map((i) => `/m/a03/automations/x${String(i)}/prompt.md`)
  expect(found).toEqual(back ? kept : [])
  expect(new Set(vfs.calls.filter((call) => call.endsWith('/prompt.md')))).toEqual(
    new Set(found.map((path) => `read ${path}`)),
  )
})

/** The same mount, which lets no whole walk of a00 run and never lists a01. */
class Refused extends Listed {
  override beforeFullWalk(path: PathSpec): Promise<void> {
    return path.virtual === '/m/a00' ? Promise.reject(new Error('not that one')) : Promise.resolve()
  }

  override readdir(path: PathSpec): Promise<FileStat[]> {
    if (!path.virtual.startsWith('/m/a01')) return super.readdir(path)
    this.calls.push('readdir /m/a01')
    return new Promise(() => undefined)
  }
}

it('does not wait for the folders ahead of a refused copy', async () => {
  const vfs = new Refused()
  const [code, , said] = await ran(vfs, 'cp -r /m/a00 /m/a01 /')
  expect([code, said]).toEqual([1, 'cp: not that one\n'])
  expect(vfs.calls).not.toContain('readdir /m/a01')
})

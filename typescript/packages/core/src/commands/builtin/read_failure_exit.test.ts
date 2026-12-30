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
import { RAMVFS } from '../../vfs/ram/ram.ts'
import { MemoryExhausted } from '../../io/errors.ts'
import { CLI, CLIHandler } from '../cli/types.ts'
import { command } from '../registry.ts'
import { CommandSpec } from '../spec/types.ts'
import { IOResult, type ByteSource } from '../../io/types.ts'
import { FileStat, MountMode, type PathSpec } from '../../types.ts'
import { rstripSlash } from '../../utils/slash.ts'
import { Workspace } from '../../workspace/workspace/workspace.ts'

// The twin of python's tests/commands/builtin/test_read_failure_exit.py.
// Same GNU pin, same reasoning; see that file's comment for the image and
// tool versions and for why the code belongs to the command rather than
// to the errno. [directoryExit, missingExit] per command line.
const GNU_READ_EXIT: Record<string, [number, number]> = {
  'cat {p}': [1, 1],
  'wc {p}': [1, 1],
  'head {p}': [1, 1],
  'cut -c1 {p}': [1, 1],
  'nl {p}': [1, 1],
  'tac {p}': [1, 1],
  'rev {p}': [1, 1],
  'fold {p}': [1, 1],
  'fmt {p}': [1, 1],
  'expand {p}': [1, 1],
  'strings {p}': [1, 1],
  'md5sum {p}': [1, 1],
  'base64 {p}': [1, 1],
  'od {p}': [1, 1],
  'uniq {p}': [1, 1],
  'paste {p}': [1, 1],
  'tsort {p}': [1, 1],
  'shuf {p}': [1, 1],
  'split {p}': [1, 1],
  'csplit {p} 1': [1, 1],
  'column {p}': [1, 1],
  'look x {p}': [1, 1],
  'comm {p} {p}': [1, 1],
  'join {p} {p}': [1, 1],
  'iconv -f utf-8 -t utf-8 {p}': [1, 1],
  'xxd {p}': [2, 2],
  'sort {p}': [2, 2],
  "awk '{print}' {p}": [2, 2],
  'jq . {p}': [2, 2],
  'grep x {p}': [2, 2],
  // One file named twice is equal unread, so the second operand is another
  // file.
  'cmp {p} /ram/dir/inner.txt': [2, 2],
  'sed -n p {p}': [4, 2],
  'gzip -c {p}': [2, 1],
  'gunzip -c {p}': [2, 1],
  'zcat {p}': [2, 1],
  'zgrep x {p}': [1, 2],
}

// zgrep runs gzip with -q, which keeps a directory's warning to itself, so
// GNU and mirage both exit 1 there without a word. jq 1.8.2 opens a
// directory, fails at its first read and says so without naming it, and
// glibc's iconv words it as "error while reading the input", and join as
// "read error" (see the python twin).
const SILENT_HERE: ReadonlySet<string> = new Set(['zgrep x {p}'])
const BARE_HERE: ReadonlyMap<string, string> = new Map([
  ['fmt {p}', 'fmt: read error\n'],
  ['jq . {p}', 'jq: error: Is a directory\n'],
  ['join {p} {p}', 'join: read error: Is a directory\n'],
  ['iconv -f utf-8 -t utf-8 {p}', 'iconv: error while reading the input: Is a directory\n'],
  ['xxd {p}', 'xxd: Is a directory\n'],
])

async function makeWs(): Promise<Workspace> {
  const ram = new RAMVFS()
  const ws = new Workspace({ '/ram': ram }, { mode: MountMode.WRITE })
  await ws.shell('mkdir -p /ram/dir')
  await ws.shell('echo inner > /ram/dir/inner.txt')
  return ws
}

describe('a read that fails answers like GNU', () => {
  for (const [template, [dirExit, missExit]] of Object.entries(GNU_READ_EXIT)) {
    it(`${template}: directory exits ${String(dirExit)}`, async () => {
      const ws = await makeWs()
      const io = await ws.shell(template.replaceAll('{p}', '/ram/dir'))
      expect(io.exitCode).toBe(dirExit)
    })

    it(`${template}: missing file exits ${String(missExit)}`, async () => {
      const ws = await makeWs()
      const io = await ws.shell(template.replaceAll('{p}', '/ram/nope.txt'))
      expect(io.exitCode).toBe(missExit)
    })

    const says = SILENT_HERE.has(template) ? 'is silent like GNU' : 'reports a read failure'
    it(`${template}: directory ${says}`, async () => {
      const ws = await makeWs()
      const io = await ws.shell(template.replaceAll('{p}', '/ram/dir'))
      const stderr = io.stderrText
      if (SILENT_HERE.has(template)) {
        expect(stderr).toBe('')
        return
      }
      const bare = BARE_HERE.get(template)
      if (bare !== undefined) {
        expect(stderr).toBe(bare)
        return
      }
      // FAILURE_WORDING's commands say the step in GNU's words where that
      // still names the operand (head/tail/uniq `error reading 'dir'`,
      // tac/tsort `dir: read error`, sed `read error on dir`); the rest say
      // the house `<cmd>: <path>: Is a directory`, awk mawk's `cannot open
      // "dir" (Is a directory)`, strings binutils' `Warning: 'dir' is a
      // directory` and the gzip family gzip's own `dir is a directory --
      // ignored` (see the python twin).
      expect(
        stderr.includes('/ram/dir: Is a directory') ||
          stderr.includes('/ram/dir: read error: Is a directory') ||
          stderr.includes("error reading '/ram/dir': Is a directory") ||
          stderr.includes('cannot open "/ram/dir" (Is a directory)') ||
          stderr.includes('gzip: /ram/dir is a directory -- ignored') ||
          stderr.includes("strings: Warning: '/ram/dir' is a directory"),
      ).toBe(true)
      expect(stderr).not.toContain('No such file')
    })
  }
})

// GNU sed splits a failed operand two ways and only sed does: an OPEN
// error is reported and the run continues, a READ error is fatal. Every
// other command in the family continues past a directory (pinned: `cat ok
// dir ok2`, `wc`, `cut`, `nl`, `md5sum`, `od` and `paste` all emit the
// operands after the directory). sort emits nothing on any failure
// because it needs all input before it can sort.
const GNU_MULTI: [string, number, string, string][] = [
  [
    'sed -n p /ram/nope /ram/ok.txt',
    2,
    'a\nb\n',
    "sed: can't read /ram/nope: No such file or directory\n",
  ],
  ['sed -n p /ram/dir /ram/ok.txt', 4, '', 'sed: read error on /ram/dir: Is a directory\n'],
  [
    'sed -n p /ram/ok.txt /ram/dir /ram/ok2.txt',
    4,
    'a\nb\n',
    'sed: read error on /ram/dir: Is a directory\n',
  ],
  [
    'sed -n p /ram/ok.txt /ram/nope /ram/ok2.txt',
    2,
    'a\nb\nc\nd\n',
    "sed: can't read /ram/nope: No such file or directory\n",
  ],
  ['sed -n p /ram/dir /ram/dir', 4, '', 'sed: read error on /ram/dir: Is a directory\n'],
  [
    'sed -n p /ram/nope /ram/dir',
    4,
    '',
    "sed: can't read /ram/nope: No such file or directory\nsed: read error on /ram/dir: Is a directory\n",
  ],
  [
    'sort /ram/ok.txt /ram/dir /ram/ok2.txt',
    2,
    '',
    'sort: read failed: /ram/dir: Is a directory\n',
  ],
  ['cat /ram/ok.txt /ram/dir /ram/ok2.txt', 1, 'a\nb\nc\nd\n', 'cat: /ram/dir: Is a directory\n'],
  [
    'zcat /ram/dir /ram/nope',
    1,
    '',
    'gzip: /ram/dir is a directory -- ignored\ngzip: /ram/nope.gz: No such file or directory\n',
  ],
  // gzip's error outranks its warning in EITHER order, so the reversed line
  // is 1 too: `progerror` assigns ERROR outright while `WARN` assigns only
  // when nothing has failed yet. Two warnings and no error stay 2.
  [
    'zcat /ram/nope /ram/dir',
    1,
    '',
    'gzip: /ram/nope.gz: No such file or directory\ngzip: /ram/dir is a directory -- ignored\n',
  ],
  [
    'zcat /ram/dir /ram/dir',
    2,
    '',
    'gzip: /ram/dir is a directory -- ignored\ngzip: /ram/dir is a directory -- ignored\n',
  ],
]

describe('a multi-operand read failure answers like GNU', () => {
  for (const [line, code, out, err] of GNU_MULTI) {
    it(line, async () => {
      const ws = await makeWs()
      await ws.shell("printf 'a\\nb\\n' > /ram/ok.txt")
      await ws.shell("printf 'c\\nd\\n' > /ram/ok2.txt")
      const io = await ws.shell(line)
      expect(io.stderrText).toBe(err)
      expect(io.stdoutText).toBe(out)
      expect(io.exitCode).toBe(code)
    })
  }
})

/** A store whose listings answer and whose reads fail. */
class UnreachableVFS extends RAMVFS {
  override read(): Promise<ByteSource> {
    return Promise.reject(new Error('store unreachable'))
  }
}

describe('a failed search is told from no match', () => {
  it.each([
    ['grep x /far/a.txt', 2],
    ['grep -r x /far', 2],
    ['egrep x /far/a.txt', 2],
    ['fgrep x /far/a.txt', 2],
    ['rgrep x /far', 2],
    ['zgrep x /far/a.txt', 2],
    ['zegrep x /far/a.txt', 2],
    ['zfgrep x /far/a.txt', 2],
    ['rg x /far/a.txt', 2],
    ['cat /far/a.txt', 1],
  ])('%s exits %d', async (line, code) => {
    const ws = new Workspace({ '/far': new UnreachableVFS() }, { mode: MountMode.WRITE })
    await ws.vfs.write('/far/a.txt', new TextEncoder().encode('inner\n'))
    const io = await ws.shell(line)
    expect(io.stderrText).toContain('store unreachable')
    expect(io.exitCode).toBe(code)
    await ws.close()
  })
})

/** A store that is lost once its files are written. */
class LostVFS extends RAMVFS {
  lost: Error | null = null

  override read(...args: Parameters<RAMVFS['read']>): ReturnType<RAMVFS['read']> {
    return this.lost === null ? super.read(...args) : Promise.reject(this.lost)
  }

  override stat(...args: Parameters<RAMVFS['stat']>): ReturnType<RAMVFS['stat']> {
    return this.lost === null ? super.stat(...args) : Promise.reject(this.lost)
  }

  override readdir(...args: Parameters<RAMVFS['readdir']>): ReturnType<RAMVFS['readdir']> {
    return this.lost === null ? super.readdir(...args) : Promise.reject(this.lost)
  }
}

/** A store that fails on one of its files. */
class LostFileVFS extends RAMVFS {
  override stat(...args: Parameters<RAMVFS['stat']>): ReturnType<RAMVFS['stat']> {
    return args[0].virtual === '/far/lost.txt'
      ? Promise.reject(new Error('store unreachable'))
      : super.stat(...args)
  }
}

describe('a search that fails before it reads an operand', () => {
  it.each([
    ['grep -f /far/a.txt /ok/b.txt', '', 'grep: store unreachable\n'],
    ['egrep -f /far/a.txt /ok/b.txt', '', 'grep: store unreachable\n'],
    ['zgrep -f /far/a.txt /ok/b.txt', '', 'zgrep: store unreachable\n'],
    ['rg -f /far/a.txt /ok/b.txt', '', 'rg: store unreachable\n'],
    ['grep x --exclude-from=/far/a.txt /ok/b.txt', '', 'grep: store unreachable\n'],
    ['grep -D skip x /far/a.txt /ok/b.txt', '/ok/b.txt:x\n', 'grep: store unreachable\n'],
    ['grep -d skip x /far/a.txt /ok/b.txt', '/ok/b.txt:x\n', 'grep: store unreachable\n'],
    ["grep --include='*.md' x /far/a.txt /ok/b.txt", '', 'grep: store unreachable\n'],
    ['grep x /ok/b.txt /far/*.txt', '/ok/b.txt:x\n', 'grep: store unreachable\n'],
    ['egrep x /ok/b.txt /far/*.txt', '/ok/b.txt:x\n', 'grep: store unreachable\n'],
    ['zgrep x /ok/b.txt /far/*.txt', '', 'zgrep: /far: store unreachable\n'],
    ['rg x /ok/b.txt /far/*.txt', '/ok/b.txt:x\n', 'rg: /far/*.txt: store unreachable\n'],
    ['rg x /ok/b.txt /far/a.txt', '/ok/b.txt:x\n', 'rg: /far/a.txt: store unreachable\n'],
    ['rg x /far/a.txt /ok/b.txt', '/ok/b.txt:x\n', 'rg: /far/a.txt: store unreachable\n'],
  ])('%s exits 2 and the line goes on', async (line, out, err) => {
    const far = new LostVFS()
    const ws = new Workspace({ '/far': far, '/ok': new RAMVFS() }, { mode: MountMode.WRITE })
    await ws.vfs.write('/far/a.txt', new TextEncoder().encode('x\n'))
    await ws.vfs.write('/ok/b.txt', new TextEncoder().encode('x\n'))
    far.lost = new Error('store unreachable')
    const io = await ws.shell(`${line}; echo after=$?`)
    expect(io.stdoutText).toBe(`${out}after=2\n`)
    expect(io.stderrText).toBe(err)
    await ws.close()
  })

  it.each([
    [
      'rg -j1 x /far/a.txt /far/lost.txt /far/a.txt',
      '/far/a.txt:x\n',
      'rg: store unreachable\n',
      2,
    ],
    [
      'rg --sort path -c x /far/a.txt /far/gone /far/lost.txt',
      '/far/a.txt:1\n',
      'rg: /far/gone: IO error for operation on /far/gone: ' +
        'No such file or directory (os error 2)\nrg: store unreachable\n',
      2,
    ],
    ['rg -j1 -q x /far/a.txt /far/lost.txt', '', '', 0],
    ['rg -q x /ok/b.txt /far/lost.txt', '', '', 0],
    [
      'rg x /ok/b.txt /ok/gone /far/lost.txt',
      '/ok/b.txt:x\n',
      'rg: /ok/gone: No such file or directory (os error 2)\n' +
        'rg: /far/lost.txt: store unreachable\n',
      2,
    ],
    [
      'rg x /ok/b.txt /far/lost.txt 2>&1',
      '/ok/b.txt:x\nrg: /far/lost.txt: store unreachable\n',
      '',
      2,
    ],
    [
      'rg x /far/lost.txt /ok/gone /ok/b.txt',
      '/ok/b.txt:x\n',
      'rg: /far/lost.txt: store unreachable\n' +
        'rg: /ok/gone: No such file or directory (os error 2)\n',
      2,
    ],
  ])('inside one store ends at the operand it fails on: %s', async (line, out, err, code) => {
    const ws = new Workspace(
      { '/far': new LostFileVFS(), '/ok': new RAMVFS() },
      { mode: MountMode.WRITE },
    )
    await ws.vfs.write('/far/a.txt', new TextEncoder().encode('x\n'))
    await ws.vfs.write('/ok/b.txt', new TextEncoder().encode('x\n'))
    const io = await ws.shell(line)
    expect(io.stdoutText).toBe(out)
    expect(io.stderrText).toBe(err)
    expect(io.exitCode).toBe(code)
    await ws.close()
  })

  it.each([
    ['grep -D skip x /far/a.txt /ok/b.txt', '/ok/b.txt:x\n'],
    ["grep --include='*.md' x /far/a.txt /ok/b.txt", ''],
    ['grep x /far/a.txt /ok/b.txt', '/ok/b.txt:x\n'],
    ['grep x /ok/b.txt /far/*.txt', '/ok/b.txt:x\n'],
  ])('%s out of memory exits 2 and the line goes on', async (line, out) => {
    const far = new LostVFS()
    const ws = new Workspace({ '/far': far, '/ok': new RAMVFS() }, { mode: MountMode.WRITE })
    await ws.vfs.write('/far/a.txt', new TextEncoder().encode('x\n'))
    await ws.vfs.write('/ok/b.txt', new TextEncoder().encode('x\n'))
    far.lost = new MemoryExhausted()
    const io = await ws.shell(`${line}; echo after=$?`)
    expect(io.stdoutText).toBe(`${out}after=2\n`)
    expect(io.stderrText).toBe('grep: memory exhausted\n')
    await ws.close()
  })

  it.each(['grep', 'zgrep', 'rg'])(
    '%s whose glob reaches a lost nested mount exits 2',
    async (name) => {
      const inner = new LostVFS()
      const ws = new Workspace({ '/ok': new RAMVFS(), '/ok/in': inner }, { mode: MountMode.WRITE })
      await ws.vfs.write('/ok/in/a.txt', new TextEncoder().encode('x\n'))
      inner.lost = new Error('store unreachable')
      const io = await ws.shell(`${name} x /ok/*/a.txt; echo after=$?`)
      expect(io.stdoutText).toBe('after=2\n')
      expect(io.stderrText.startsWith(`${name}: `)).toBe(true)
      await ws.close()
    },
  )

  it.each([
    ['grep -f - /ok/b.txt', 2],
    ['grep x --exclude-from=- /ok/b.txt', 2],
    ['zgrep -f - /ok/b.txt', 2],
    ['rg -f - /ok/b.txt', 2],
    ['sed -f - /ok/b.txt', 1],
    ['awk -f - /ok/b.txt', 2],
  ])('%s: a program too large to hold fails its command', async (line, code) => {
    const ws = new Workspace({ '/ok': new RAMVFS() }, { mode: MountMode.WRITE, maxMemory: 4096 })
    await ws.vfs.write('/ok/b.txt', new TextEncoder().encode('x\n'))
    const io = await ws.shell(`seq 1 5000 | ${line}; echo after=$?`)
    const name = line.split(' ')[0] ?? ''
    expect([io.stdoutText, io.stderrText]).toEqual([
      `after=${String(code)}\n`,
      `${name}: memory exhausted\n`,
    ])
    await ws.close()
  })
})

// 1 is an answer for cmp and diff ("they differ"), `sort -c` ("out of order")
// and `jq -e` ("false"), so a failure is 2.
describe.each([new Error('store unreachable'), new MemoryExhausted()])(
  'a store lost (%s)',
  (lost) => {
    it.each([
      ['sed -f /far/a.txt /ok/b.txt', 1],
      ['awk -f /far/a.txt /ok/b.txt', 2],
      ['awk 1 /far/a.txt', 2],
      ['cmp /ok/b.txt /far/a.txt', 2],
      ['diff /ok/b.txt /far/a.txt', 2],
      ['zcmp /ok/b.txt /far/a.txt', 2],
      ['zdiff /ok/b.txt /far/a.txt', 2],
      ['diff /far/a.txt /far/c.txt', 2],
      ['sort -c /far/a.txt', 2],
      ['sort /ok/b.txt /far/a.txt', 2],
      ['jq -e . /far/a.txt', 2],
    ])('fails its command alone: %s', async (line, code) => {
      const far = new LostVFS()
      const ws = new Workspace({ '/far': far, '/ok': new RAMVFS() }, { mode: MountMode.WRITE })
      for (const path of ['/far/a.txt', '/far/c.txt', '/ok/b.txt'])
        await ws.vfs.write(path, new TextEncoder().encode('1\n'))
      far.lost = lost
      const io = await ws.shell(`${line}; echo after=$?`)
      expect(io.stdoutText).toBe(`after=${String(code)}\n`)
      expect(io.stderrText.endsWith(`: ${lost.message}\n`)).toBe(true)
      await ws.close()
    })
  },
)

// An archive that left the file out would pass for a whole one, so tar and zip
// end there.
it.each<[string, string, string, number]>([
  ['sed -n p /far/a.txt /ok/b.txt', '1\n', "sed: can't read /far/a.txt: store unreachable\n", 2],
  [
    'jq -es . /ok/b.txt /far/a.txt',
    '[\n  1\n]\n',
    'jq: error: Could not open file /far/a.txt: store unreachable\n',
    2,
  ],
  ['fold /far/a.txt /ok/b.txt', '1\n', 'fold: /far/a.txt: store unreachable\n', 1],
  ['zgrep 1 /far/a.txt /ok/b.txt', '/ok/b.txt:1\n', 'gzip: /far/a.txt: store unreachable\n', 2],
  ['grep -r 1 /far /ok', '/ok/b.txt:1\n', 'grep: /far: store unreachable\n', 2],
  ['rg 1 /far /ok', '/ok/b.txt:1\n', 'rg: /far: store unreachable\n', 2],
  ['ls /far /ok', '/ok:\nb.txt\n', "ls: cannot access '/far': store unreachable\n", 2],
  [
    'tree /far /ok',
    '/far  [error opening dir]\n/ok\n`-- b.txt\n\n1 directory, 1 file\n',
    'tree: /far: store unreachable\n',
    2,
  ],
  [
    'sed -i s/1/2/ /far/a.txt /ok/b.txt; echo $?; cat /ok/b.txt',
    '2\n2\n',
    "sed: can't read /far/a.txt: store unreachable\n",
    0,
  ],
  [
    'file /far/a.txt /ok/b.txt',
    "/far/a.txt: cannot open `/far/a.txt' (store unreachable)\n/ok/b.txt:  ASCII text\n",
    '',
    0,
  ],
  ['realpath /far/a.txt /ok/b.txt', '/ok/b.txt\n', 'realpath: /far/a.txt: store unreachable\n', 1],
  [
    'zcmp /ok/b.txt /far/a.txt',
    '',
    '/usr/bin/zdiff: 96: cannot open /far/a.txt: store unreachable\n',
    2,
  ],
  ['tar -cf /ok/x.tar /ok/b.txt /far/a.txt', '', 'tar: store unreachable\n', 1],
  ['zip -q /ok/x.zip /ok/b.txt /far/a.txt', '', 'zip: store unreachable\n', 1],
])('a run over several stores goes on past a lost one: %s', async (line, out, err, code) => {
  const far = new LostVFS()
  const ws = new Workspace({ '/far': far, '/ok': new RAMVFS() }, { mode: MountMode.WRITE })
  for (const path of ['/far/a.txt', '/ok/b.txt'])
    await ws.vfs.write(path, new TextEncoder().encode('1\n'))
  far.lost = new Error('store unreachable')
  const io = await ws.shell(line)
  expect(io.stdoutText).toBe(out)
  expect(io.stderrText).toBe(err)
  expect(io.exitCode).toBe(code)
  await ws.close()
})

/** A store that fails at one call on one path. It lists one folder at a time,
 * without sizes. */
class PatchyVFS extends RAMVFS {
  override readonly readTree = (): Promise<null> => Promise.resolve(null)
  override readonly indexTtl: number = 0
  fails = ''

  private check(call: string, path: PathSpec): void {
    if (this.fails === `${call} ${rstripSlash(path.virtual)}`) throw new Error('store unreachable')
  }

  override async read(...args: Parameters<RAMVFS['read']>): Promise<ByteSource> {
    this.check('read', args[0])
    return super.read(...args)
  }

  override async stat(...args: Parameters<RAMVFS['stat']>): Promise<FileStat> {
    this.check('stat', args[0])
    return super.stat(...args)
  }

  override async readdir(...args: Parameters<RAMVFS['readdir']>): Promise<FileStat[]> {
    this.check('readdir', args[0])
    const rows = await super.readdir(...args)
    return rows.map(({ name, type }) => new FileStat({ name, type }))
  }
}

it.each([
  [
    'stat /far/a.txt',
    'tree -I in /far /ok',
    '/far\n`-- sub\n    `-- c.txt\n/ok\n`-- b.txt\n\n3 directories, 2 files\n',
    'tree: /far/a.txt: store unreachable\n',
  ],
  [
    'readdir /far/sub',
    'tree -I in /far /ok',
    '/far\n|-- a.txt\n`-- sub  [error opening dir]\n/ok\n`-- b.txt\n\n3 directories, 2 files\n',
    'tree: /far/sub: store unreachable\n',
  ],
  [
    'readdir /far/sub',
    'tree /far/sub /ok',
    '/far/sub  [error opening dir]\n/ok\n`-- b.txt\n\n1 directory, 2 files\n',
    'tree: /far/sub: store unreachable\n',
  ],
  [
    'read /far/.gitignore',
    'tree -I in --gitignore /far /ok',
    '/far\n|-- a.txt\n`-- sub\n    `-- c.txt\n/ok\n`-- b.txt\n\n3 directories, 3 files\n',
    'tree: /far/.gitignore: store unreachable\n',
  ],
  // What the file hides is searched, so a search that goes on says so.
  [
    'read /far/.ignore',
    'rg --sort path 1 /far /ok',
    '/far/a.txt:1\n/far/sub/c.txt:1\n/ok/b.txt:1\n',
    'rg: /far/.ignore: store unreachable\n',
  ],
  [
    'readdir /far',
    'rg --sort path 1 /far/sub /ok',
    '/far/sub/c.txt:1\n/ok/b.txt:1\n',
    'rg: /far: store unreachable\n',
  ],
  ['stat /far', 'ls -d /far /ok', '/ok\n', "ls: cannot access '/far': store unreachable\n"],
])('a store that fails in one place is named there: %s, %s', async (fails, line, out, err) => {
  // /far/in, a mount of its own, makes /far a folder even without its store.
  const far = new PatchyVFS()
  const ws = new Workspace(
    { '/far': far, '/far/in': new RAMVFS(), '/ok': new RAMVFS() },
    { mode: MountMode.WRITE },
  )
  await ws.vfs.mkdir('/far/sub')
  for (const path of ['/far/a.txt', '/far/sub/c.txt', '/ok/b.txt'])
    await ws.vfs.write(path, new TextEncoder().encode('1\n'))
  for (const path of ['/far/.gitignore', '/far/.ignore'])
    await ws.vfs.write(path, new TextEncoder().encode('a.txt\n'))
  far.fails = fails
  const io = await ws.shell(line)
  expect(io.stdoutText).toBe(out)
  expect(io.stderrText).toBe(err)
  expect(io.exitCode).toBe(2)
  await ws.close()
})

it.each([
  ['cmp', '/ok/b.txt'],
  ['zcmp', '/ok/b.txt'],
  ['diff', '/ok/b.txt'],
  ['zdiff', '/ok/b.txt'],
  ['diff', '--from-file=/ok/b.txt /ok/c.txt'],
  ['zdiff', '--from-file=/ok/b.txt /ok/c.txt'],
])('%s %s out of memory prints its own name alone', async (name, others) => {
  const far = new LostVFS()
  const ws = new Workspace({ '/far': far, '/ok': new RAMVFS() }, { mode: MountMode.WRITE })
  for (const path of ['/far/a.txt', '/ok/b.txt', '/ok/c.txt'])
    await ws.vfs.write(path, new TextEncoder().encode(`${path}\n`))
  // A file that is found and then does not fit.
  far.read = () => Promise.reject(new MemoryExhausted())
  const io = await ws.shell(`${name} ${others} /far/a.txt`)
  expect([io.stdoutText, io.stderrText, io.exitCode]).toEqual([
    '',
    `${name}: memory exhausted\n`,
    2,
  ])
  await ws.close()
})

it.each([
  ['grep', 2],
  ['rgrep', 2],
  ['zegrep', 2],
  ['rg', 2],
  ['look', 1],
])("a mount's own %s that fails exits %d", async (name, code) => {
  const ws = new Workspace({ '/m': new RAMVFS() }, { mode: MountMode.WRITE })
  const broken = command({
    name,
    vfs: 'ram',
    spec: new CommandSpec(),
    fn: () => Promise.reject(new Error('boom')),
  })
  ws.mount('/m').registerCommands(broken)
  const io = await ws.shell(`cd /m && ${name}`)
  expect([io.stderrText, io.exitCode]).toEqual([`${name}: boom\n`, code])
  await ws.close()
})

it.each([
  ['grep', 2],
  ['rgrep', 2],
  ['zegrep', 2],
  ['zfgrep', 2],
  ['look', 1],
])("a mount's own %s that misses a file exits %d", async (name, code) => {
  const ws = new Workspace({ '/m': new RAMVFS() }, { mode: MountMode.WRITE })
  const broken = command({
    name,
    vfs: 'ram',
    spec: new CommandSpec(),
    fn: () => Promise.reject(Object.assign(new Error('nope'), { code: 'ENOENT' })),
  })
  ws.mount('/m').registerCommands(broken)
  const io = await ws.shell(`cd /m && ${name}`)
  expect(io.exitCode).toBe(code)
  await ws.close()
})

it.each(['grep', 'rgrep', 'zegrep', 'sort', 'jq'])(
  "a mount's own %s reports a mount that is not ready",
  async (name) => {
    const ws = new Workspace({ '/m': new RAMVFS() }, { mode: MountMode.WRITE })
    const own = command({
      name,
      vfs: 'ram',
      spec: new CommandSpec(),
      fn: () => Promise.resolve([null, new IOResult()]),
    })
    ws.mount('/m').registerCommands(own)
    await ws.shell('cd /m')
    ws.mount('/m').beforeUse = () => Promise.reject(new Error('boom'))
    const io = await ws.shell(`${name}; echo after=$?`)
    expect(io.stdoutText).toBe('after=2\n')
    await ws.close()
  },
)

it.each([
  ['grep', 2],
  ['look', 1],
])("a mount's own command tree %s that fails exits %d", async (name, code) => {
  const ws = new Workspace({ '/m': new RAMVFS() }, { mode: MountMode.WRITE })
  const tree = new CLI({
    spec: new CommandSpec({ name }),
    handlers: { '': new CLIHandler({ fn: () => Promise.reject(new Error('boom')) }) },
  })
  ws.mount('/m').registerCommands([tree])
  const io = await ws.shell(`cd /m && ${name}`)
  expect([io.stderrText, io.exitCode]).toEqual([`${name}: boom\n`, code])
  await ws.close()
})

it("a mount's own search tree reports a mount that is not ready", async () => {
  const ws = new Workspace({ '/m': new RAMVFS() }, { mode: MountMode.WRITE })
  const tree = new CLI({
    spec: new CommandSpec({ name: 'grep' }),
    handlers: { '': new CLIHandler({ fn: () => Promise.resolve([null, new IOResult()]) }) },
  })
  ws.mount('/m').registerCommands([tree])
  await ws.shell('cd /m')
  ws.mount('/m').beforeUse = () => Promise.reject(new Error('boom'))
  const io = await ws.shell('grep; echo after=$?')
  expect([io.stdoutText, io.stderrText]).toEqual(['after=2\n', 'grep: boom\n'])
  await ws.close()
})

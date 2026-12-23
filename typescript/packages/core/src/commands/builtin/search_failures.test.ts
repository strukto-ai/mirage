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
import { MemoryExhausted } from '../../io/errors.ts'
import { MountMode } from '../../types.ts'
import { RAMVFS } from '../../vfs/ram/ram.ts'
import { Workspace } from '../../workspace/workspace/workspace.ts'

// The steps Mirage takes for a search, before it runs or while it does,
// against a store that fails. Every file holds a match, so exit 1 ("no match")
// is always wrong, and the line always goes on. A step added later needs a
// line here. Mirrors test_search_failures.py.

const GREPS = ['grep', 'egrep', 'fgrep', 'rgrep']
const ZGREPS = ['zgrep', 'zegrep', 'zfgrep']
const NAMES = [...GREPS, ...ZGREPS, 'rg']

// What a line does before the store is lost, and the line. `{r}` marks a
// search of a folder: `-r` for grep, nothing for rg, and no line for zgrep,
// which skips folders.
const LINES: Readonly<Record<string, readonly [string, string]>> = {
  'a file': ['', '{n} x /far/a.txt'],
  'a glob': ['', '{n} x /far/*.txt'],
  'a glob below a glob': ['', '{n} x /far/*/c.txt'],
  'a folder': ['', '{n} {r} x /far'],
  'a folder below': ['', '{n} {r} x /far/d'],
  'the working folder': ['cd /far', '{n} {r} x .'],
  'a relative file': ['cd /far', '{n} x a.txt'],
  'a relative glob': ['cd /far', '{n} x *.txt'],
  'a file across mounts': ['', '{n} x /ok/b.txt /far/a.txt'],
  'a glob across mounts': ['', '{n} x /ok/b.txt /far/*.txt'],
  'a glob first': ['', '{n} x /far/*.txt /ok/b.txt'],
  'a folder glob across mounts': ['', '{n} x /ok/b.txt /far/*/c.txt'],
  'folders across mounts': ['', '{n} {r} x /ok /far'],
  'a link': ['', '{n} x /ok/file'],
  'a link across mounts': ['', '{n} x /ok/b.txt /ok/file'],
  'a glob through a link': ['', '{n} x /ok/b.txt /ok/folder/*.txt'],
  'a nested mount': ['', '{n} {r} x /ok'],
  'a glob over a nested mount': ['', '{n} x /ok/*/a.txt'],
  globstar: ['shopt -s globstar', '{n} x /far/**/*.txt'],
  nullglob: ['shopt -s nullglob', '{n} x /ok/b.txt /far/*.txt'],
  failglob: ['shopt -s failglob', '{n} x /ok/b.txt /far/*.txt'],
  eval: ['', "eval '{n} x /ok/b.txt /far/*.txt'"],
  timeout: ['', 'timeout 5 {n} x /ok/b.txt /far/*.txt'],
  env: ['', 'env A=1 {n} x /far/*.txt'],
  command: ['', 'command {n} x /ok/b.txt /far/*.txt'],
  'one wrapper in another': ['', 'nohup nice -n 5 {n} x /far/*.txt'],
  'a program by its path': ['', '/usr/bin/{n} x /ok/b.txt /far/*.txt'],
  'a pipe': ['', 'cat /ok/b.txt | {n} x - /far/*.txt'],
}
const PATTERN_FILES: readonly (readonly [string, readonly string[], string])[] = [
  ['-f', NAMES, '{n} -f /far/a.txt /ok/b.txt'],
  ['--exclude-from', GREPS, '{n} x --exclude-from=/far/a.txt /ok/b.txt'],
]
const ERRORS: Readonly<Record<string, () => Error>> = {
  error: () => new Error('store unreachable'),
  'I/O error': () => Object.assign(new Error('Input/output error'), { code: 'EIO' }),
  memory: () => new MemoryExhausted(),
}
const CALLS = ['read', 'stat', 'readdir']

/** A store some of whose calls fail once its files are written. */
class FailingVFS extends RAMVFS {
  failing: readonly string[] = []
  error: () => Error = () => new Error('store unreachable')

  override read(...args: Parameters<RAMVFS['read']>): ReturnType<RAMVFS['read']> {
    return this.failing.includes('read') ? Promise.reject(this.error()) : super.read(...args)
  }

  override stat(...args: Parameters<RAMVFS['stat']>): ReturnType<RAMVFS['stat']> {
    return this.failing.includes('stat') ? Promise.reject(this.error()) : super.stat(...args)
  }

  override readdir(...args: Parameters<RAMVFS['readdir']>): ReturnType<RAMVFS['readdir']> {
    return this.failing.includes('readdir') ? Promise.reject(this.error()) : super.readdir(...args)
  }
}

/** What a line answers over a store that fails after `before`. */
async function run(
  name: string,
  before: string,
  line: string,
  fail: (ws: Workspace) => void,
): Promise<[string, string, number]> {
  const ws = new Workspace(
    { '/ok': new RAMVFS(), '/ok/in': new FailingVFS(), '/far': new FailingVFS() },
    { mode: MountMode.WRITE },
  )
  await ws.shell('mkdir /far/d')
  for (const path of ['/far/a.txt', '/far/d/c.txt', '/ok/b.txt', '/ok/in/a.txt'])
    await ws.vfs.write(path, new TextEncoder().encode('x\n'))
  await ws.shell('ln -s /far/a.txt /ok/file; ln -s /far /ok/folder')
  await ws.shell(before === '' ? ':' : before)
  fail(ws)
  const folder = GREPS.includes(name) ? '-r' : ''
  const typed = line.replaceAll('{n}', name).replaceAll('{r}', folder)
  const io = await ws.shell(`${typed}; echo after=$?`)
  await ws.close()
  return [io.stdoutText, io.stderrText, io.exitCode]
}

/** Fail `calls` of the stores beside `/ok`. */
function failing(calls: readonly string[], error: () => Error): (ws: Workspace) => void {
  return (ws) => {
    for (const prefix of ['/far', '/ok/in']) {
      const { vfs } = ws.mount(prefix)
      if (!(vfs instanceof FailingVFS)) throw new Error(`${prefix} is no failing store`)
      vfs.failing = calls
      vfs.error = error
    }
  }
}

/** The names a line is run under. */
const namesOf = (line: string): readonly string[] =>
  line.includes('{r}') ? [...GREPS, 'rg'] : NAMES

const lastLine = (out: string): string | undefined => out.trimEnd().split('\n').at(-1)

describe.each(Object.entries(LINES))('a search of %s', (_case, [before, line]) => {
  it.each(Object.entries(ERRORS))('over a lost store (%s) exits 2', async (_error, error) => {
    await Promise.all(
      namesOf(line).map(async (name) => {
        const [out, err] = await run(name, before, line, failing(CALLS, error))
        expect([name, lastLine(out)]).toEqual([name, 'after=2'])
        expect(err).not.toBe('')
      }),
    )
  })

  it.each(CALLS)('whose %s fails never says no match', async (call) => {
    for (const name of ['grep', 'zgrep', 'rg'].filter((n) => namesOf(line).includes(n))) {
      const [out, err] = await run(
        name,
        before,
        line,
        failing([call], () => new Error('store unreachable')),
      )
      const last = lastLine(out)
      expect(['after=0', 'after=2'], name).toContain(last)
      if (last !== 'after=0') expect(err).not.toBe('')
    }
  })
})

describe.each(PATTERN_FILES)('a lost %s file', (_option, names, line) => {
  it.each(Object.entries(ERRORS))('(%s) exits 2 unless out of memory', async (kind, error) => {
    for (const name of names) {
      const [out, err, code] = await run(name, '', line, failing(CALLS, error))
      if (kind === 'memory') expect([out, err, code]).toEqual(['', 'line: memory exhausted\n', 1])
      else {
        expect([name, out]).toEqual([name, 'after=2\n'])
        expect(err).not.toBe('')
      }
    }
  })
})

describe.each(['a file', 'a glob', 'a folder', 'the working folder', 'a link'])(
  'a search of %s on a mount that is not ready',
  (searched) => {
    it.each(Object.entries(ERRORS))('(%s) exits 2', async (_error, error) => {
      const [before, line] = LINES[searched] ?? ['', '']
      for (const name of namesOf(line)) {
        const [out, err] = await run(name, before, line, (ws) => {
          ws.mount('/far').beforeUse = () => Promise.reject(error())
        })
        expect([name, out]).toEqual([name, 'after=2\n'])
        expect(err).not.toBe('')
      }
    })
  },
)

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

import { spawnSync, execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, expect, it } from 'vitest'

import { RAMVFS } from '../../../../vfs/ram/ram.ts'
import { MountMode, PathSpec } from '../../../../types.ts'
import { Workspace } from '../../../../workspace/workspace/workspace.ts'
import { GIT } from './index.ts'
import { VERSION } from '../../../../version.ts'
import { ensureDir } from './io.ts'

const FIXTURE = fileURLToPath(
  new URL('../../../../../../../../integ/fixtures/git', import.meta.url),
)
const DEC = new TextDecoder()

let tmp: string
let repoPath: string
let cornerPath: string
let ws: Workspace

function walk(root: string, base = root): string[] {
  const out: string[] = []
  for (const entry of readdirSync(root)) {
    const full = join(root, entry)
    if (statSync(full).isDirectory()) out.push(...walk(full, base))
    else out.push(relative(base, full).split(sep).join('/'))
  }
  return out
}

async function run(line: string, folder = '/repo'): Promise<[number, string, string]> {
  const result = await ws.shell(`git -C '${folder}' ${line}`)
  return [result.exitCode, DEC.decode(result.stdout), DEC.decode(result.stderr)]
}

/** What the real git binary prints for the same line, as the truth to match. */
function native(line: string, folder: string): [number | null, string, string] {
  const told = spawnSync('bash', ['-c', `git -C "$1" ${line}`, 'native-git', folder], {
    env: {
      ...process.env,
      LC_ALL: 'C',
      LANG: 'C',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_COUNT: '0',
    },
    encoding: 'utf8',
  })
  return [told.status, told.stdout, told.stderr]
}

/** Build a fixture's repository on disk and copy it to a mount. */
async function build(name: string, mount: string): Promise<string> {
  const path = join(tmp, name)
  execFileSync('bash', [join(FIXTURE, `${name}.sh`), path], { stdio: 'ignore' })
  for (const rel of walk(path)) {
    const target = `${mount}/${rel}`
    await ensureDir(ws.vfs, PathSpec.fromStrPath(target).parent)
    await ws.dispatch('write', target, [new Uint8Array(readFileSync(join(path, rel)))])
  }
  return path
}

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), 'mirage-git-'))
  const mounts = { '/repo': new RAMVFS(), '/corners': new RAMVFS() }
  ws = new Workspace(mounts, { mode: MountMode.WRITE })
  repoPath = await build('read-only', '/repo')
  cornerPath = await build('corners', '/corners')
  ws.registerCli('git', GIT)
})

afterAll(() => {
  rmSync(tmp, { recursive: true, force: true })
})

const forms = JSON.parse(readFileSync(join(FIXTURE, 'read-only.json'), 'utf8')) as string[]
it.each(forms)('matches native Git: %s', async (form) => {
  expect(await run(form)).toEqual(native(form, repoPath))
})

const corners = Object.entries(
  JSON.parse(readFileSync(join(FIXTURE, 'corners.json'), 'utf8')) as Record<string, string[]>,
)
it.each(corners.flatMap(([folder, lines]) => lines.map((line) => [folder, line] as const)))(
  "matches native Git in '%s': %s",
  async (folder, form) => {
    expect(await run(form, `/corners/${folder}`)).toEqual(native(form, join(cornerPath, folder)))
  },
)

// A commit with no parent in the walk is drawn a column apart from the
// commit below it (git 2.56 in CI; Apple's git 2.54 does not, so these stay
// out of the native list).
it.each([
  ['log --graph --oneline --merges --all', '  * f72a17f evil merge\n* d07b9b4 merge side\n'],
  [
    'log --graph --oneline --no-merges -6 --all',
    '* 9e9a1bb élan aA\n \\ \n  * 0bddf6b ÉLAN Aa\n* a0c4dcf docs: FIX typo\n' +
      '* eab4670 fix: Remove_Caching_Layer flag\n \\ \n  * c90354f Add caching layer\n' +
      '* 6f45eae by Bob\n',
  ],
  [
    'log --graph --oneline --since=2025-01-01 --all',
    '* 9e9a1bb élan aA\n* 0bddf6b ÉLAN Aa\n| * a0c4dcf docs: FIX typo\n' +
      '| * eab4670 fix: Remove_Caching_Layer flag\n| * c90354f Add caching layer\n|/  \n' +
      '| * 6f45eae by Bob\n|/  \n| * c10668b skew hidden\n' +
      '| * 780b730 skew early\n| | * e0ebe82 skew shown\n| |/  \n' +
      '| * fdcb9cd skew shared\n|/  \n| * 7283b74 quoted change\n' +
      '| * fbcfad2 quoted base\n|/  \n| * eaca0d8 odd name\n' +
      '|/  \n| *   f72a17f evil merge\n| |\\  \n' +
      '| | * e1f041d evil side\n| * | 8b36756 evil main\n| |/  \n' +
      '| * 3aeb987 evil base\n|/  \n*   d07b9b4 merge side\n' +
      '|\\  \n| * cbab995 add feature\n \\ \n' +
      '  * c9d68db add app\n* 3653a0f rename with edits and binary addition\n',
  ],
])('stands a root apart: %s', async (form, stdout) => {
  expect(await run(form)).toEqual([0, stdout, ''])
})
it.each(['--version', 'version', '-v'])('version without repository: %s', async (form) => {
  const r = await ws.shell('git ' + form)
  expect(r.exitCode).toBe(0)
  expect(DEC.decode(r.stdout)).toBe(`git version ${VERSION} (Mirage)\n`)
})

it.each(['', '--find-renames', '--no-renames'])(
  'honors diff.renames and explicit override: %s',
  async (flag) => {
    const original = readFileSync(join(repoPath, '.git/config'))
    await ws.dispatch('write', '/repo/.git/config', [
      new TextEncoder().encode(DEC.decode(original) + '\n[diff]\nrenames = false\n'),
    ])
    try {
      const args = ['show', '--format=', '--name-status', ...(flag ? [flag] : []), 'HEAD~2']
      const native = spawnSync('git', ['-C', repoPath, '-c', 'diff.renames=false', ...args], {
        encoding: 'utf8',
        env: {
          ...process.env,
          LC_ALL: 'C',
          LANG: 'C',
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_CONFIG_NOSYSTEM: '1',
        },
      })
      expect(await run(args.join(' '))).toEqual([native.status, native.stdout, native.stderr])
    } finally {
      await ws.dispatch('write', '/repo/.git/config', [new Uint8Array(original)])
    }
  },
)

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

import { execFileSync, spawnSync } from 'node:child_process'
import {
  cpSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { MountMode, PathSpec } from '../../../../types.ts'
import { RAMVFS } from '../../../../vfs/ram/ram.ts'
import { Workspace } from '../../../../workspace/workspace/workspace.ts'
import type { wanted } from './fetch.ts'
import { ignoreFunny, prettify, summaryLines } from './fetch.ts'
import { GIT } from './index.ts'
import { ensureDir } from './io.ts'

const SCENARIO = fileURLToPath(
  new URL('../../../../../../../../integ/fixtures/git/remote.sh', import.meta.url),
)
const DEC = new TextDecoder()
const ENV = {
  ...process.env,
  LC_ALL: 'C',
  LANG: 'C',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'A',
  GIT_AUTHOR_EMAIL: 'a@example.com',
  GIT_COMMITTER_NAME: 'A',
  GIT_COMMITTER_EMAIL: 'a@example.com',
  GIT_AUTHOR_DATE: '2024-01-01T00:00:00Z',
  GIT_COMMITTER_DATE: '2024-01-01T00:00:00Z',
}
// macOS git writes these two into every new repository's config.
const HOST_ONLY = '\tignorecase = true\n\tprecomposeunicode = true\n'

let tmp: string
let native: string
let seed: string
let ws: Workspace

/** Every file and directory under a root, directories with a trailing slash. */
function walk(root: string, base = root): string[] {
  const out: string[] = []
  for (const name of readdirSync(root)) {
    const full = join(root, name)
    const rel = relative(base, full).split(sep).join('/')
    if (statSync(full).isDirectory()) out.push(`${rel}/`, ...walk(full, base))
    else out.push(rel)
  }
  return out
}

/** Copy one directory of the seed tree into the RAM mount, replacing it. */
async function load(name: string): Promise<void> {
  await ws.shell(`rm -rf /w/${name}`)
  const dispatch = ws.vfs
  await ensureDir(dispatch, PathSpec.fromStrPath(`/w/${name}`))
  for (const rel of walk(join(seed, name))) {
    const target = `/w/${name}/${rel}`
    if (rel.endsWith('/')) await ensureDir(dispatch, PathSpec.fromStrPath(target.slice(0, -1)))
    else await ws.dispatch('write', target, [new Uint8Array(readFileSync(join(seed, name, rel)))])
  }
}

function localized(root: string, text: string): string {
  let out = text
  for (const path of [realpathSync(root), root]) out = out.split(path).join('/w')
  return out.split(HOST_ONLY).join('')
}

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), 'mirage-remote-'))
  native = join(tmp, 'native')
  seed = join(tmp, 'seed')
  execFileSync('bash', [SCENARIO, native], { stdio: 'ignore', env: ENV })
  cpSync(native, seed, { recursive: true })
  const ram = new RAMVFS()
  ws = new Workspace({ '/w': ram }, { mode: MountMode.WRITE })
  ws.registerCli('git', GIT)
  for (const name of readdirSync(seed)) await load(name)
})

afterAll(() => {
  rmSync(tmp, { recursive: true, force: true })
})

it('drops a ref git refuses to name locally, with its error', () => {
  const oid = 'a'.repeat(40)
  const want = (remote: string, local: string | null): ReturnType<typeof wanted> => ({
    remote,
    oid,
    local,
    force: false,
    merge: false,
    listed: true,
  })
  const wants = [
    want('refs/heads/main', 'refs/remotes/o/main'),
    want('refs/tags/../../x', 'refs/tags/../../x'),
    want('refs/heads/main', 'HEAD'),
    want('HEAD', null),
  ]
  expect(ignoreFunny(wants)).toEqual([
    [wants[0], wants[3]],
    "error: * Ignoring funny ref 'refs/tags/../../x' locally\n" +
      "error: * Ignoring funny ref 'HEAD' locally\n",
  ])
})

it('strips the three namespaces when prettifying', () => {
  expect(['refs/heads/a', 'refs/tags/b', 'refs/remotes/o/c', 'HEAD'].map(prettify)).toEqual([
    'a',
    'b',
    'o/c',
    'HEAD',
  ])
})

it('widens the summary columns for a long ref', () => {
  expect(
    summaryLines(
      '/w/src.git/',
      [
        {
          code: '*',
          summary: '[new branch]',
          remote: 'a-very-long-branch-name',
          local: 'o/x',
          error: '',
          counted: true,
        },
        {
          code: ' ',
          summary: '1234567..89abcde',
          remote: 'main',
          local: 'o/main',
          error: '',
          counted: true,
        },
      ],
      7,
    ),
  ).toBe(
    'From /w/src\n' +
      ' * [new branch]      a-very-long-branch-name -> o/x\n' +
      '   1234567..89abcde  main                    -> o/main\n',
  )
})

// git 2.50.1, a fetch of the two branches.
it.each([
  ['\u65e5'.repeat(11), 22],
  ['\u65e5'.repeat(12), 10],
  ['\u00e9'.repeat(23), 23],
  ['\u00e9'.repeat(24), 10],
  ['\udcff' + '\u00e9'.repeat(11), 23],
  ['\udcff' + '\u00e9'.repeat(12), 10],
])('sizes the ref column by columns and pads by bytes: %#', (wide, lead) => {
  const rows = ['\u00e9', wide].map((name) => ({
    code: '*',
    summary: '[new branch]',
    remote: name,
    local: `origin/${name}`,
    error: '',
    counted: true,
  }))
  expect(summaryLines('/w/src', rows, 7)).toBe(
    'From /w/src\n' +
      ` * [new branch]      \u00e9${' '.repeat(lead - 2)} -> origin/\u00e9\n` +
      ` * [new branch]      ${wide} -> origin/${wide}\n`,
  )
})

it('reads local branches once for a warm fetch and follows new lightweight tags', async () => {
  const setup = await ws.shell(
    'cd /w && git init -q -b main warm && echo first > warm/a && ' +
      'git -C warm add a && git -C warm -c user.name=A ' +
      '-c user.email=a@example.com commit -q -m first && ' +
      'git clone -q --depth 1 file:///w/warm review',
  )
  expect(setup.exitCode, setup.stderrText).toBe(0)
  for (const tag of [false, true]) {
    if (tag) expect((await ws.shell('git -C /w/warm tag v1')).exitCode).toBe(0)
    const start = ws.records.length
    const fetched = await ws.shell('git -C /w/review fetch origin main')
    expect(fetched.exitCode, fetched.stderrText).toBe(0)
    const reads = ws.records
      .slice(start)
      .filter((r) => r.op === 'read' && r.path === '/w/review/.git/refs/heads/main')
    // Only a candidate tag needs a second listing, to check for an existing tag.
    expect(reads).toHaveLength(tag ? 2 : 1)
  }
  expect((await ws.shell('git -C /w/review tag')).stdoutText).toBe('v1\n')
})

it('guards no branch of a bare repository and reads its paths from here', async () => {
  const setup = await ws.shell(
    'mkdir -p /w/bare && cd /w/bare && git init -q -b main src && cd src && echo 1 > a && ' +
      'git add . && git commit -qm one && git clone -q /w/bare/src ../dst && ' +
      'git init -q --bare ../b.git && echo 2 > a && git commit -qam two',
  )
  expect(setup.exitCode, setup.stderrText).toBe(0)
  const ids = await ws.shell('git -C /w/bare/src log --reverse --format=%h')
  const [old = '', fresh = ''] = ids.stdoutText.split('\n')
  const asked: [string, number, string][] = [
    [
      'cd /w/bare/dst && git fetch ../src HEAD:main',
      128,
      "fatal: refusing to fetch into branch 'refs/heads/main' checked out at '/w/bare/dst'\n",
    ],
    // What the line says of core.bare counts (git 2.50.1).
    [
      'cd /w/bare/dst && git -c core.bare=true fetch ../src HEAD:main',
      0,
      `From ../src\n   ${old}..${fresh}  HEAD       -> main\n`,
    ],
    ['cd /w/bare/b.git/refs && git fetch -q ../../src main:new', 0, ''],
    ['cd /w/bare/b.git/refs && git ls-remote -q ../../src nosuch', 0, ''],
    ['cd /w/bare && git --git-dir=b.git fetch -q src main:other', 0, ''],
  ]
  for (const [line, code, told] of asked) {
    const got = await ws.shell(line)
    expect([line, got.exitCode, got.stderrText]).toEqual([line, code, told])
  }
})

it('clones and fetches between workspace repositories as native git does', async () => {
  const steps = JSON.parse(readFileSync(SCENARIO.replace('.sh', '.json'), 'utf8')) as string[]
  for (const step of steps) {
    if (step.startsWith('!')) {
      for (const root of [native, seed])
        execFileSync('bash', ['-ec', step.slice(1)], { cwd: root, env: ENV, stdio: 'ignore' })
      await load('src')
      continue
    }
    const want = spawnSync('bash', ['-c', step], { cwd: native, env: ENV, encoding: 'utf8' })
    const got = await ws.shell(`cd /w && ${step}`)
    // Git 2.56 can omit the ref prefix and compact the summary for a
    // full object id. Keep requiring Mirage's exact 2.54 spelling.
    const stderr = localized(native, want.stderr)
      .replace(
        /^error: (trying to write non-commit object [0-9a-f]{40} to branch '(refs\/heads\/[^'\n]+)')\n/,
        "error: cannot update ref '$2': $1\n",
      )
      .replace(/^( [*!] \[new ref\]) ([0-9a-f]{40} -> )/gm, '$1         $2')
      // Git 2.50 says it as it reaches the ref, after those above it.
      .replace(/^((?:(?!error: ).*\n)+)(error: cannot update ref .*\n)/, '$2$1')
    expect([got.exitCode, DEC.decode(got.stdout), DEC.decode(got.stderr)], step).toEqual([
      want.status,
      localized(native, want.stdout),
      stderr,
    ])
  }
}, 120_000)

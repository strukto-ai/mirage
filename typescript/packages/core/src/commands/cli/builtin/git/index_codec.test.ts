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
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { MountMode, PathSpec } from '../../../../types.ts'
import { RAMVFS } from '../../../../vfs/ram/ram.ts'
import { Workspace } from '../../../../workspace/workspace/workspace.ts'
import { GIT } from './index.ts'
import { parseIndex, renderIndex } from './index_codec.ts'
import { ensureDir } from './io.ts'

const BUILDER = fileURLToPath(
  new URL('../../../../../../../../integ/fixtures/git/marks.sh', import.meta.url),
)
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
}
const DEC = new TextDecoder()

let tmp: string

beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), 'mirage-index-'))
  execFileSync('bash', [BUILDER, join(tmp, 'marked')])
})

afterAll(() => {
  rmSync(tmp, { recursive: true, force: true })
})

/** What the machine's own git makes of a line. */
function run(line: string, cwd: string): [number | null, string, string] {
  const done = spawnSync('bash', ['-c', line], { cwd, env: ENV, encoding: 'utf8' })
  return [done.status, done.stdout, done.stderr]
}

/** An index file of raw rows. Its checksum is left out, which nothing checks. */
function packed(version: number, count: number, ...rows: Uint8Array[]): Uint8Array {
  const head = new Uint8Array([0x44, 0x49, 0x52, 0x43, 0, 0, 0, version, 0, 0, 0, count])
  return new Uint8Array(Buffer.concat([head, ...rows, new Uint8Array(20)]))
}

/** A row whose stat fields and id, which the codec only copies, are zero. */
function row(...rest: (number | string)[]): Uint8Array {
  const parts = rest.map((part) =>
    typeof part === 'string' ? Buffer.from(part) : Buffer.from([part]),
  )
  return Buffer.concat([new Uint8Array(60), ...parts])
}

it.each([2, 3, 4])('writes a version %i file git wrote back byte for byte', (version) => {
  // Version 4 cuts 130 bytes off the long name, which takes two to say.
  const repo = mkdtempSync(join(tmp, 'wrote-'))
  const marks = version === 2 ? '' : 'git add -N new && '
  const made = run(
    "git init -q && mkdir d && echo 1 | tee b c d/$(printf 'x%.0s' $(seq 130)) > d/a && " +
      `ln -s b l && git add . && echo n > new && ${marks}git update-index --assume-unchanged b && ` +
      `git update-index --index-version ${String(version)}`,
    repo,
  )
  expect(made[0]).toBe(0)
  const data = new Uint8Array(readFileSync(join(repo, '.git/index')))
  const [found, rows] = parseIndex(data)
  expect(found).toBe(version)
  const written = renderIndex(found, [...rows].reverse()).subarray(0, -20)
  expect(Buffer.compare(written, data.subarray(0, written.length))).toBe(0)
})

it.each([
  [packed(3, 1, row(0x40, 1, 1, 0, 'a', 0)), 'unknown index entry format 0x01000000'],
  [
    packed(4, 2, row(0, 1, 0, 'a', 0), row(0, 1, 5, 'b', 0)),
    "malformed name field in the index, near path 'a'",
  ],
  [
    packed(2, 0, Buffer.from('link\0\0\0\0')),
    'error: index uses link extension, which we do not understand\n' + 'fatal: index file corrupt',
  ],
  [packed(2, 1, row()), '.git/index: index file smaller than expected'],
  [packed(2, 1, row(0, 4, '../a', '\0'.repeat(6))), "invalid path '../a'"],
])('refuses a file it cannot read whole (%#)', (data, refused) => {
  // All but the last are git 2.50.1's words.
  expect(() => parseIndex(data)).toThrow(refused)
})

it('writes a row extended by nothing back as a plain one', () => {
  const extended = packed(3, 1, row(0x40, 1, 0, 0, 'a', '\0'.repeat(7)))
  const plain = packed(2, 1, row(0, 1, 'a', 0))
  expect(renderIndex(...parseIndex(extended)).subarray(0, -20)).toEqual(plain.subarray(0, -20))
})

/** Every file and directory under a root, directories with a trailing slash. */
function walk(root: string, base = root): string[] {
  return readdirSync(root).flatMap((name) => {
    const full = join(root, name)
    const path = relative(base, full).split(sep).join('/')
    return statSync(full).isDirectory() ? [`${path}/`, ...walk(full, base)] : [path]
  })
}

/** The version of an index file, and its rows and marks as git reads them. */
function listed(repo: string): [number | undefined, unknown] {
  return [readFileSync(join(repo, '.git/index'))[7], run('git ls-files -s -v', repo)]
}

/** The first two numbers of a version, or of a line that names it. */
function version(text: string): number {
  const [major = 0, minor = 0] = (text.match(/\d+/g) ?? []).map(Number)
  return major * 1000 + minor
}

const GIT_VERSION = version(run('git --version', process.cwd())[1])
const groups = JSON.parse(readFileSync(BUILDER.replace('.sh', '.json'), 'utf8')) as {
  given: string
  lines: string[]
  // The first git that answers so. An older one is not asked.
  since?: string
}[]
describe.each(groups)('$given', ({ given, lines, since = '' }) => {
  it.skipIf(GIT_VERSION < version(since)).each(lines)(
    'takes a marked entry through a verb as git does: %s',
    async (line) => {
      const native = realpathSync(mkdtempSync(join(tmp, 'native-')))
      cpSync(join(tmp, 'marked'), native, { recursive: true })
      expect(run(`git update-index --refresh && ${given}`, native)[0]).toBe(0)
      const ws = new Workspace({ '/repo': new RAMVFS() }, { mode: MountMode.WRITE })
      ws.registerCli('git', GIT)
      try {
        for (const name of walk(native)) {
          const target = `/repo/${name}`
          if (name.endsWith('/')) await ensureDir(ws.vfs, PathSpec.fromStrPath(target.slice(0, -1)))
          else await ws.vfs.write(target, new Uint8Array(readFileSync(join(native, name))))
        }
        const got = await ws.shell(
          `export GIT_AUTHOR_NAME=A GIT_AUTHOR_EMAIL=a@example.com; cd /repo && ${line}`,
        )
        const [status, ...said] = run(line, native)
        expect([got.exitCode, DEC.decode(got.stdout), DEC.decode(got.stderr)]).toEqual([
          status,
          ...said.map((text) => text.replaceAll(native, '/repo')),
        ])
        const real = listed(native)
        writeFileSync(join(native, '.git/index'), await ws.vfs.read('/repo/.git/index'))
        expect(listed(native)).toEqual(real)
      } finally {
        await ws.close()
      }
    },
  )
})

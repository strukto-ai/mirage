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
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'

import { ALL_COMMANDS } from '../../../../policy/builtin/output_cap.ts'
import { Limit, MountMode } from '../../../../types.ts'
import { RAMVFS } from '../../../../vfs/ram/ram.ts'
import { Workspace } from '../../../../workspace/workspace/workspace.ts'
import { tells } from '../../../../../tests/fixtures/git_lines.ts'
import { GIT } from './index.ts'

const DEC = new TextDecoder()
const ENV = {
  ...process.env,
  LC_ALL: 'C',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
}
// A repository `r` beside a folder that no repository holds.
const PLACES = String.raw`
mkdir -p r/a/k r/b/z out && git init -q -b main r && cd r &&
seq 1 30 > a/old && seq 1 30 > b/new && echo f > a/x && echo g > b/x &&
echo 1 > a/k/f && echo 1 > b/k && printf 'x \n' > b/ws &&
printf 'x\n' > a/ws && echo q > 'a/q"t' && ln -s old a/l && ln -s new b/l &&
printf '\0\1' > a/bin && printf '\0\2' > b/bin && echo t > t && ln -s a la &&
ln -s a/k lk &&
echo o > ../out/f && printf 'o \n' > ../out/g
`
const LINES = [
  ['r', 'diff --no-index a b'],
  ['r', 'diff --no-index --name-status a b'],
  ['r', 'diff --no-index --name-only --no-renames a b'],
  ['r', 'diff --no-index --stat --summary a b'],
  ['r', 'diff --no-index --numstat -z a b'],
  ['r', 'diff --no-index --raw --no-renames a b'],
  ['r', 'diff --no-index --binary a/bin b/bin'],
  ['r', 'diff --no-index --check a/ws b/ws'],
  ['r', 'diff --no-index a/l b/l'],
  ['r', 'diff --no-index a/l b/x'],
  ['r', 'diff --no-index a/x b'],
  ['r', 'diff --no-index a b/x'],
  ['r', 'diff --no-index a/x/ b/x'],
  ['r', 'diff --no-index --name-status la b'],
  ['r', 'diff --no-index --name-status la/ b'],
  ['r', 'diff --no-index --exit-code a/x a/x'],
  ['r', 'diff --no-index -R /dev/null t'],
  ['r', 'diff --no-index a nosuch'],
  ['r', 'diff --no-index lk/../x b/x'],
  ['r/b', 'diff --no-index x ../lk/../x'],
  ['r', 'diff --no-index --name-status lk/.. b'],
  ['r', 'diff --no-index lk/../t b/x'],
  ['r/a', 'diff --no-index --relative ./x ../b/x'],
  ['r/a', 'diff ../../out/f x'],
  ['r/a', 'diff --name-only -- ../../out/f ../../out/g'],
  ['r', 'diff a/x b/x'],
  ['out', 'diff f g'],
  ['out', 'diff --quiet f g'],
  ['out', 'diff f nosuch'],
] as const

it('compares two paths as git compares them', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mirage-no-index-'))
  const ws = new Workspace({ '/w': new RAMVFS() }, { mode: MountMode.WRITE })
  ws.registerCli('git', GIT)
  try {
    execFileSync('bash', ['-c', PLACES], { cwd: root, env: ENV })
    expect((await ws.shell(`cd /w && (${PLACES.trim()})`)).exitCode).toBe(0)
    for (const [where, line] of LINES) {
      const native = spawnSync('git', line.split(' '), {
        cwd: join(root, where),
        env: ENV,
        encoding: 'utf8',
      })
      const got = await ws.shell(`cd /w/${where} && git ${line}`)
      const answer = [line, got.exitCode, DEC.decode(got.stdout), DEC.decode(got.stderr)]
      expect(answer).toEqual([line, native.status, native.stdout, native.stderr])
    }
  } finally {
    await ws.close()
    rmSync(root, { recursive: true, force: true })
  }
})

it.each<[string, number, boolean]>([
  ['a b', 3, true],
  ['a b', 4, false],
  ['a/x b/x', 0, false],
])('compares %s under a walk_limit of %i, refused: %s', async (line, limit, refused) => {
  const limits = { [ALL_COMMANDS]: new Limit({ walkLimit: limit }) }
  const ws = new Workspace(
    { '/w': [new RAMVFS(), MountMode.WRITE, limits] },
    { mode: MountMode.WRITE },
  )
  ws.registerCli('git', GIT)
  await ws.shell(
    'cd /w && mkdir -p a/k b/k && for f in a/x a/k/f; do echo 1 > $f; done && ' +
      'for f in b/x b/k/f; do echo 2 > $f; done',
  )
  const got = await ws.shell(`cd /w && git diff --no-index --quiet ${line}`)
  const told = `fatal: more than ${String(limit)} files in the folders (walk_limit)\n`
  expect([got.exitCode, got.stderrText]).toEqual(refused ? [128, told] : [1, ''])
  await ws.close()
})

it('names a path that is not there as it is typed', async () => {
  // As git 2.56.1 says it: 2.50.1 names one from the top of the work tree and reads
  // an empty one as the folder the line runs in.
  const missing = (path: string): [number, string, string] => [
    1,
    '',
    `error: Could not access '${path}'\n`,
  ]
  await tells(
    'git init -q /repo && mkdir /repo/a && echo f > /repo/a/x',
    {
      'diff --no-index x ../nosuch': missing('../nosuch'),
      "diff --no-index '' x": missing(''),
      "diff --no-index x ''": missing(''),
    },
    '/repo/a',
  )
})

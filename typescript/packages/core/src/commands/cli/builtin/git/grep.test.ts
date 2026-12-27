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
import { ALL_COMMANDS } from '../../../../policy/builtin/output_cap.ts'
import { Limit, MountMode } from '../../../../types.ts'
import { RAMVFS } from '../../../../vfs/ram/ram.ts'
import { Workspace } from '../../../../workspace/workspace/workspace.ts'
import { GIT } from './index.ts'
import { ASSUME_UNCHANGED, parseIndex, renderIndex, rowEntry, stagedRow } from './index_codec.ts'
import { TOPIC, tells } from '../../../../../tests/fixtures/git_lines.ts'

const STOPPED = 'fatal: stopped after 2 files (walk_limit); narrow the pathspec\n'

// Twin of test_grep.py.
describe('git grep past the walk limit', () => {
  it.each([
    ['grep -e e', 128, 'a.txt:one changed\n', STOPPED],
    ['grep --cached -e e', 128, 'a.txt:one changed\n', STOPPED],
    ['grep -e e -- c.txt', 0, 'c.txt:three\n', ''],
    ['grep -q -e one', 0, '', ''],
  ])('git %s', async (line, code, out, err) => {
    const ws = new Workspace(
      { '/repo': [new RAMVFS(), MountMode.WRITE, { [ALL_COMMANDS]: new Limit({ walkLimit: 2 }) }] },
      { mode: MountMode.WRITE },
    )
    ws.registerCli('git', GIT)
    try {
      await ws.shell(
        'cd /repo && git init -q && echo "one changed" > a.txt && echo two > b.txt && ' +
          'echo three > c.txt && git add a.txt b.txt c.txt',
      )
      const result = await ws.shell(`git -C /repo ${line}`)
      expect([result.exitCode, result.stdoutText, new TextDecoder().decode(result.stderr)]).toEqual(
        [code, out, err],
      )
    } finally {
      await ws.close()
    }
  })
})

// Twin of test_a_work_tree_counts_against_the_mount_serving_it.
describe('git grep over a work tree on another mount', () => {
  it.each([
    ['', false, 'a.txt:one\n128\n', STOPPED],
    ['--cached ', false, 'a.txt:one\nc.txt:three\n0\n', ''],
    // git reads an assume-unchanged file from the repository.
    ['', true, 'a.txt:one\nc.txt:three\n0\n', ''],
  ])('git grep %s-e e, assumed unchanged: %s', async (flag, marked, out, err) => {
    const ws = new Workspace(
      {
        '/meta': [new RAMVFS(), MountMode.WRITE, { [ALL_COMMANDS]: new Limit({ walkLimit: -1 }) }],
        '/data': [new RAMVFS(), MountMode.WRITE, { [ALL_COMMANDS]: new Limit({ walkLimit: 2 }) }],
      },
      { mode: MountMode.WRITE },
    )
    ws.registerCli('git', GIT)
    const git = 'git --git-dir=/meta/.git --work-tree=/data'
    try {
      await ws.shell(
        'git init -q /meta && echo one > /data/a.txt && echo two > /data/b.txt && ' +
          `echo three > /data/c.txt && ${git} add a.txt b.txt c.txt`,
      )
      if (marked) {
        const [version, rows] = parseIndex(await ws.vfs.read('/meta/.git/index'))
        const valid = rows.map((row) =>
          stagedRow(row.path, { ...rowEntry(row), marks: ASSUME_UNCHANGED }),
        )
        await ws.vfs.write('/meta/.git/index', renderIndex(version, valid))
      }
      const result = await ws.shell(`${git} grep ${flag}-e e; echo $?`)
      expect([result.stdoutText, new TextDecoder().decode(result.stderr)]).toEqual([out, err])
    } finally {
      await ws.close()
    }
  })
})

/** The answer of a line git ends with a fatal. */
function refused(message: string): [number, string, string] {
  return [128, '', `fatal: ${message}\n`]
}

it('checks the words that follow the pattern', async () => {
  await tells(TOPIC, {
    'grep 2 main -- d': 'main:d/h:2',
    'grep 2 main d': 'main:d/h:2',
    'grep 2 topic': refused(
      "ambiguous argument 'topic': both revision and filename\n" +
        "Use '--' to separate paths from revisions, like this:\n" +
        "'git <command> [<revision>...] -- [<file>...]'",
    ),
    'grep 2 main d nosuch': refused(
      'nosuch: no such path in the working tree.\n' +
        "Use 'git <command> -- <path>...' to specify paths that do not exist locally.",
    ),
    'grep 2 main d -c': refused("option '-c' must come before non-option arguments"),
    'grep 2 main:nosuch -- d': refused('unable to resolve revision: main:nosuch'),
  })
})

// As git 2.50.1 answers without color, but for the name of its function.
it('picks a line by the first match in it', async () => {
  const line = `ok ${'a'.repeat(40)}b`
  const slow = String.raw`(a+)+\1$`
  const limit = refused('pcre2_jit_match failed with error code -47: match limit exceeded')
  await tells(`git init -q /repo && cd /repo && echo ${line} > f && git add f`, {
    [`grep -P 'ok|${slow}'`]: `f:${line}`,
    [`grep -Pw 'ok|${slow}'`]: `f:${line}`,
    [`grep -P --column 'ok|${slow}'`]: `f:1:${line}`,
    [`grep -Pco 'ok|${slow}'`]: 'f:1',
    [`grep -Pv 'ok|${slow}'`]: [1, '', ''],
    [`grep -Po 'ok|${slow}'`]: limit,
    // Each pattern is asked for its first match, but under -v.
    [`grep -Pl -e ok -e '${slow}'`]: limit,
    [`grep -Pv -e ok -e '${slow}'`]: [1, '', ''],
    [`grep -Pv -e '${slow}' -e ok`]: limit,
  })
})

it('stops a Perl search past its limit with a fatal', async () => {
  const ws = new Workspace({ '/repo': new RAMVFS() }, { mode: MountMode.WRITE })
  ws.registerCli('git', GIT)
  try {
    await ws.shell(`cd /repo && git init -q && echo ${'a'.repeat(40)}b > a.txt && git add a.txt`)
    const got = await ws.shell(String.raw`git -C /repo grep -P '(a+)+\1$'`)
    expect([got.exitCode, got.stdoutText, got.stderrText]).toEqual([
      128,
      '',
      'fatal: pcre2_jit_match failed with error code -47: match limit exceeded\n',
    ])
  } finally {
    await ws.close()
  }
})

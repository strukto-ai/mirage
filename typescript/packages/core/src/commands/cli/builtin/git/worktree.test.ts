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
import { type FileStat, Limit, MountMode, type PathSpec } from '../../../../types.ts'
import type { Handed } from '../../../../vfs/types.ts'
import { RAMVFS } from '../../../../vfs/ram/ram.ts'
import { Workspace } from '../../../../workspace/workspace/workspace.ts'
import { WALK_ROWS } from '../../../../workspace/planner/constants.ts'
import { GIT } from './index.ts'

const DEC = new TextDecoder()

// Twin of test_a_work_tree_past_the_walk_limit_fails_unless_named.
describe('a work tree past the walk_limit', () => {
  it.each([
    ['status', 2, true],
    ['add -A', 2, true],
    ['diff', 1, true],
    ['reset', 1, true],
    ['add sub', 2, true],
    ['add sub/x.txt', 2, false],
    ["add 'sub/[id].tsx'", 2, false],
    ['diff -- a.txt', 1, false],
    ['rm -q --cached b.txt', 1, false],
  ] as [string, number, boolean][])('git %s at %i refused: %s', async (line, limit, refused) => {
    const ws = new Workspace(
      {
        '/repo': [
          new RAMVFS(),
          MountMode.WRITE,
          { [ALL_COMMANDS]: new Limit({ walkLimit: limit }) },
        ],
      },
      { mode: MountMode.WRITE },
    )
    ws.registerCli('git', GIT)
    try {
      await ws.shell(
        'git init -q /repo && touch /repo/a.txt /repo/b.txt && git -C /repo add a.txt b.txt && ' +
          "mkdir /repo/sub && touch /repo/sub/x.txt /repo/sub/y.txt '/repo/sub/[id].tsx'",
      )
      const result = await ws.shell(`git -C /repo ${line} >/dev/null; echo $?`)
      const outcome = [DEC.decode(result.stdout), DEC.decode(result.stderr)]
      if (refused) {
        expect(outcome).toEqual([
          '128\n',
          `fatal: more than ${String(limit)} files in the work tree (walk_limit)\n`,
        ])
        expect((await ws.shell('git -C /repo ls-files')).stdoutText).toBe('a.txt\nb.txt\n')
      } else {
        expect(outcome).toEqual(['0\n', ''])
      }
    } finally {
      await ws.close()
    }
  })
})

// Twin of test_a_file_counts_on_the_mount_a_link_leads_to.
it.each([
  ['-C /fast/link status', 'more than 1 files in the work tree'],
  ['-C /fast/sub/../tree status', 'more than 1 files in the work tree'],
  ['-C /fast/link grep 1', 'stopped after 1 files'],
  ['diff --no-index /fast/link/ /fast/one', 'more than 1 files in the folders'],
  ['diff --no-index /fast/one /fast/sub/../tree', 'more than 1 files in the folders'],
])('counts a file on the mount a link leads to: git %s', async (line, told) => {
  const held = (walkLimit: number) => ({ [ALL_COMMANDS]: new Limit({ walkLimit }) })
  const ws = new Workspace(
    {
      '/fast': [new RAMVFS(), MountMode.WRITE, held(-1)],
      '/slow': [new RAMVFS(), MountMode.WRITE, held(1)],
    },
    { mode: MountMode.WRITE },
  )
  ws.registerCli('git', GIT)
  const made = await ws.shell(
    'mkdir -p /slow/tree /slow/sub /fast/one && ' +
      'ln -s /slow/tree /fast/link && ln -s /slow/sub /fast/sub && ' +
      'cd /slow/tree && echo 1 > x && echo 1 > y && echo 1 > /fast/one/x && ' +
      'git init -q && git add x y',
  )
  expect([made.exitCode, made.stderrText]).toEqual([0, ''])
  const got = await ws.shell(`git ${line} > /dev/null`)
  expect(got.exitCode).toBe(128)
  expect(got.stderrText.startsWith(`fatal: ${told} (walk_limit)`)).toBe(true)
  await ws.close()
})

// A RAM work tree held to ten files, noting each subtree read and the limit
// it was handed. Twin of Python's TreeRAM.
class TreeRAM extends RAMVFS {
  readonly trees: [string, number | undefined][] = []
  override walkLimit = 10

  override readTree(path: PathSpec, handed?: Handed): Promise<Map<string, FileStat> | null> {
    this.trees.push([path.virtual, handed?.limit])
    return super.readTree(path)
  }
}

async function scanned(
  setup: string,
  line: string,
  walkLimit = 10,
): Promise<[string, TreeRAM['trees']]> {
  const vfs = new TreeRAM()
  vfs.walkLimit = walkLimit
  const ws = new Workspace({ '/repo': vfs }, { mode: MountMode.WRITE })
  ws.registerCli('git', GIT)
  try {
    await ws.shell(`git init -q /repo && ${setup}`)
    vfs.trees.length = 0
    const out = await ws.shell(`git -C /repo ${line}`)
    return [DEC.decode(out.stdout), vfs.trees]
  } finally {
    await ws.close()
  }
}

// Twin of test_a_first_file_probe_lists_rather_than_reading_a_subtree.
it('a first-file probe lists rather than reading a subtree', async () => {
  expect(
    await scanned('mkdir -p /repo/new/deep && touch /repo/new/deep/b.txt', 'status --porcelain'),
  ).toEqual(['?? new/\n', []])
})

// Twin of test_a_full_walk_hands_a_subtree_read_what_it_may_still_count.
it('a full walk hands a subtree read what it may still count', async () => {
  expect(
    await scanned(
      'mkdir /repo/new && touch /repo/a.txt /repo/new/b.txt',
      'status --porcelain -uall',
    ),
  ).toEqual(['?? a.txt\n?? new/b.txt\n', [['/repo/new', 10]]])
})

// Twin of test_an_uncapped_walk_hands_a_subtree_read_what_it_keeps_at_once.
it('an uncapped walk hands a subtree read what it keeps at once', async () => {
  expect(
    await scanned(
      'mkdir /repo/new && touch /repo/a.txt /repo/new/b.txt',
      'status --porcelain -uall',
      -1,
    ),
  ).toEqual(['?? a.txt\n?? new/b.txt\n', [['/repo/new', WALK_ROWS]]])
})

/** A RAM work tree noting each folder a line lists or reads whole. */
class ListedRAM extends RAMVFS {
  readonly walked = new Set<string>()

  override readdir(path: PathSpec): Promise<FileStat[]> {
    this.walked.add(path.virtual)
    return super.readdir(path)
  }

  override readTree(path: PathSpec, handed?: Handed): Promise<Map<string, FileStat> | null> {
    this.walked.add(path.virtual)
    return super.readTree(path, handed)
  }
}

it.each<[string, string[]]>([
  ["status -- ':!big'", ['', 'app']],
  ["status -- ':!big/*' ':!app/deep/'", ['', 'app', 'app/[id]', 'app/i']],
  ["diff -- ':!big'", ['', 'app']],
  ["diff -- ':(exclude,glob)**/deep/**'", ['', 'app', 'app/[id]', 'app/i', 'big', 'big/b']],
  ["diff -- ':!*.md'", ['', 'app', 'big']],
  [
    "diff -- ':!*.md' ':(exclude,glob)app/**/er/**'",
    ['', 'app', 'app/[id]', 'app/deep', 'app/i', 'big'],
  ],
  ["add -- ':!big' ':!app/i'", ['', 'app', 'app/[id]', 'app/deep']],
  ["add 'app/[id]/page.tsx'", ['', 'app', 'app/[id]', 'app/i']],
  ["add 'app/[id]/page.tsx' ':!app/i'", ['', 'app', 'app/[id]']],
  ["rm -q --cached 'app/*/page.tsx'", ['', 'app', 'app/[id]', 'app/deep', 'app/deep/er', 'app/i']],
  ["ls-files -m -- app/i ':!app/i/no'", ['', 'app', 'app/i']],
])('reads only the folders a pathspec may name: %s', async (line, read) => {
  const vfs = new ListedRAM()
  const ws = new Workspace({ '/repo': vfs }, { mode: MountMode.WRITE })
  ws.registerCli('git', GIT)
  const made = await ws.shell(
    "cd /repo && git init -q && mkdir -p 'app/[id]' app/i app/deep/er big/b && " +
      "for at in 'app/[id]/page.tsx' app/i/page.tsx app/deep/er/x big/b/x; do " +
      'echo x > "$at"; done && git add -A',
  )
  expect([made.exitCode, made.stderr.length]).toEqual([0, 0])
  vfs.walked.clear()
  const done = await ws.shell(`cd /repo && git ${line} > /dev/null`)
  expect([done.exitCode, done.stderr.length]).toEqual([0, 0])
  const walked = [...vfs.walked].map((at) => at.replace(/^\/repo\/?/, ''))
  expect(walked.filter((at) => !at.startsWith('.git')).sort()).toEqual(read)
  await ws.close()
})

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

import {
  SearchedRAM,
  LimitedRAM,
  ListedRAM,
  CutRAM,
  searched,
  secretHidden,
} from '../../../tests/fixtures/dispatched_ops.ts'
import { ALL_COMMANDS } from '../../policy/constants.ts'
import { Command } from '../../commands/types.ts'
import { CLI, CLIHandler } from '../../commands/cli/types.ts'
import { CommandSpec } from '../../commands/spec/types.ts'
import { describe, expect, it } from 'vitest'
import { materialize, type ByteSource } from '../../io/types.ts'
import { setCurrentSession } from '../../context/session_context.ts'
import { RAMVFS } from '../../vfs/ram/ram.ts'
import type { FileStat, PathSpec } from '../../types.ts'
import { Limit, MountMode } from '../../types.ts'
import { Workspace } from '../workspace/workspace.ts'

// A RAM mount with no walk guard that counts its tree reads. Twin of
// Python's TreeCountingRAM.
class TreeCountingRAM extends RAMVFS {
  trees = 0
  override walkLimit = -1

  override readTree(path: PathSpec): Promise<Map<string, FileStat> | null> {
    this.trees += 1
    return super.readTree(path)
  }
}

// The limited mount handing each file's matching lines over itself. Twin of
// Python's LinedRAM.
class LinedRAM extends LimitedRAM {
  readonly asked: string[] = []

  override async linesContaining(path: PathSpec, text: string): Promise<ByteSource | null> {
    this.asked.push(path.virtual)
    const data = new TextDecoder().decode(await materialize(await this.read(path)))
    const lines = data.split(/(?<=\n)/).filter((line) => line.includes(text))
    return new TextEncoder().encode(lines.join(''))
  }
}

function limited<T extends RAMVFS>(cls: new () => T, files: number): T {
  const vfs = new cls()
  vfs.store.dirs.add('/d')
  vfs.store.dirs.add('/d/secret')
  vfs.store.files.set('/d/secret/b.txt', new TextEncoder().encode('b\n'))
  for (let i = 0; i < files - 1; i++) {
    vfs.store.files.set(`/d/a${String(i)}.txt`, new TextEncoder().encode('a\n'))
  }
  return vfs
}

describe('a hide filters a one-call read', () => {
  // Twin of test_a_hide_still_declines_a_tree_removal.
  it('still declines a tree removal', async () => {
    const ws = new Workspace({ '/ram': searched() }, { mode: MountMode.WRITE })
    try {
      await expect(
        setCurrentSession(secretHidden(), () => ws.dispatch('rm_r', '/ram/d')),
      ).rejects.toMatchObject({ declined: true })
    } finally {
      await ws.close()
    }
  })

  // Twin of test_a_scan_guard_counts_only_the_files_the_session_sees.
  it('hands a walk guard only the files the session sees', async () => {
    const vfs = searched()
    const ws = new Workspace({ '/ram': vfs })
    try {
      await setCurrentSession(secretHidden(), () => ws.dispatch('before_full_walk', '/ram/d'))
      expect(vfs.counted).toEqual([1])
    } finally {
      await ws.close()
    }
  })

  // Twin of test_a_mount_with_no_scan_guard_is_not_counted.
  it('counts nothing for a mount with no walk guard', async () => {
    const vfs = new TreeCountingRAM()
    vfs.store.dirs.add('/d')
    const ws = new Workspace({ '/ram': vfs })
    try {
      const answer = await ws.dispatch('before_full_walk', '/ram/d')
      expect([answer, vfs.trees]).toEqual([null, 0])
    } finally {
      await ws.close()
    }
  })

  // Twin of test_a_search_past_the_walk_limit_stops_there.
  it.each([LimitedRAM, ListedRAM])('stops a search past the walk limit (%o)', async (cls) => {
    const ws = new Workspace({ '/ram': limited(cls, 3) })
    try {
      const out = await ws.shell('grep -r a /ram/d')
      expect([out.stdoutText, new TextDecoder().decode(out.stderr), out.exitCode]).toEqual([
        '/ram/d/a0.txt:a\n/ram/d/a1.txt:a\n',
        'grep: /ram/d: stopped after 2 files (walk_limit); narrow the path\n',
        2,
      ])
    } finally {
      await ws.close()
    }
  })

  // Twin of test_a_listing_past_the_walk_limit_stops_there.
  it.each(
    [LimitedRAM, ListedRAM].flatMap((cls) =>
      (
        [
          ['find /ram/d', '/ram/d\n/ram/d/a0.txt\n/ram/d/a1.txt\n', 1],
          ['ls -R /ram/d', '/ram/d:\na0.txt\na1.txt\n', 1],
          ['tree /ram/d', '/ram/d\n|-- a0.txt\n`-- a1.txt\n\n1 directory, 2 files\n', 2],
          ['du -a /ram/d', '4\t/ram/d/a0.txt\n4\t/ram/d/a1.txt\n12\t/ram/d\n', 1],
        ] as const
      ).map(([line, out, code]) => [cls, line, out, code] as const),
    ),
  )('stops a listing past the walk limit (%o, %s)', async (cls, line, out, code) => {
    const ws = new Workspace({ '/ram': limited(cls, 3) })
    try {
      const result = await ws.shell(line)
      const name = line.split(' ')[0] ?? ''
      expect([result.stdoutText, new TextDecoder().decode(result.stderr), result.exitCode]).toEqual(
        [out, `${name}: /ram/d: stopped after 2 files (walk_limit); narrow the path\n`, code],
      )
    } finally {
      await ws.close()
    }
  })

  // Twin of test_a_listing_across_mounts_stops_at_each_mounts_limit.
  it('stops a listing across mounts at each mount limit', async () => {
    const ws = new Workspace({ '/a': limited(LimitedRAM, 3), '/b': limited(LimitedRAM, 3) })
    try {
      const result = await ws.shell('ls -R /a/d /b/d')
      expect([result.stdoutText, new TextDecoder().decode(result.stderr), result.exitCode]).toEqual(
        [
          '/a/d:\na0.txt\na1.txt\n\n/b/d:\na0.txt\na1.txt\n',
          'ls: /a/d: stopped after 2 files (walk_limit); narrow the path\n' +
            'ls: /b/d: stopped after 2 files (walk_limit); narrow the path\n',
          1,
        ],
      )
    } finally {
      await ws.close()
    }
  })

  // Twin of test_a_glob_past_the_walk_limit_is_refused.
  const refused = '/ram/d/*: matches more than 2 files (walk_limit); narrow the path'
  it.each([
    ['cat /ram/d/*; echo $?', '126\n', `cat: Argument list too long\ncat: ${refused}\n`],
    ['echo /ram/d/*; echo $?', '126\n', `echo: Argument list too long\necho: ${refused}\n`],
    ['for f in /ram/d/*; do echo $f; done; echo after', '', `bash: line 1: ${refused}\n`],
    ['cat /ram/d/a*', 'a\na\n', ''],
    ['echo /ram/d/*/b.txt', '/ram/d/secret/b.txt\n', ''],
  ])('refuses a glob past the walk limit: %s', async (line, out, err) => {
    const ws = new Workspace({ '/ram': limited(LimitedRAM, 3) })
    try {
      const result = await ws.shell(line)
      expect([result.stdoutText, new TextDecoder().decode(result.stderr)]).toEqual([out, err])
    } finally {
      await ws.close()
    }
  })

  // Twin of test_a_glob_counts_against_the_profiles_walk_limit.
  it("counts a glob against the profile's walk limit", async () => {
    const ws = new Workspace({ '/ram': limited(RAMVFS, 3) })
    try {
      ws.createSession('capped', {
        profile: { commandLimits: { [ALL_COMMANDS]: new Limit({ walkLimit: 2 }) } },
      })
      const result = await ws.shell('echo /ram/d/*; echo $?', { sessionId: 'capped' })
      expect([result.stdoutText, new TextDecoder().decode(result.stderr)]).toEqual([
        '126\n',
        `echo: Argument list too long\necho: ${refused}\n`,
      ])
    } finally {
      await ws.close()
    }
  })

  // Twin of test_a_named_file_counts_nothing_against_a_walk.
  it('counts a named file nothing against a walk', async () => {
    const vfs = new LimitedRAM()
    vfs.store.dirs.add('/d')
    for (let i = 0; i < 2; i++) {
      vfs.store.files.set(`/d/a${String(i)}.txt`, new TextEncoder().encode('a\n'))
    }
    const ws = new Workspace({ '/ram': vfs })
    try {
      const out = await ws.shell('grep -r a /ram/d /ram/d/a0.txt')
      expect([out.stdoutText, new TextDecoder().decode(out.stderr), out.exitCode]).toEqual([
        '/ram/d/a0.txt:a\n/ram/d/a1.txt:a\n/ram/d/a0.txt:a\n',
        '',
        0,
      ])
    } finally {
      await ws.close()
    }
  })

  // Twin of test_lines_a_search_hands_over_count_against_the_limit.
  it('counts the lines a search hands over against the limit', async () => {
    const vfs = new LinedRAM()
    vfs.store.dirs.add('/d')
    for (let i = 0; i < 4; i++) {
      vfs.store.files.set(`/d/f${String(i)}.txt`, new TextEncoder().encode('hello\nother\n'))
    }
    const ws = new Workspace({ '/ram': vfs })
    try {
      const out = await ws.shell('grep -r hello /ram/d')
      expect([out.stdoutText, new TextDecoder().decode(out.stderr), out.exitCode]).toEqual([
        '/ram/d/f0.txt:hello\n/ram/d/f1.txt:hello\n',
        'grep: /ram/d: stopped after 2 files (walk_limit); narrow the path\n',
        2,
      ])
    } finally {
      await ws.close()
    }
    expect(vfs.asked).toEqual(['/ram/d/f0.txt', '/ram/d/f1.txt'])
  })

  // Twin of test_a_planned_rg_counts_each_file_against_its_own_mount.
  it.each(['path', 'modified'])(
    'counts each file of a planned rg against its own mount (--sort %s)',
    async (sort) => {
      const top = new RAMVFS()
      top.store.files.set('/t.txt', new TextEncoder().encode('hello\n'))
      const remote = new RAMVFS()
      for (let i = 0; i < 4; i++) {
        remote.store.files.set(`/r${String(i)}.txt`, new TextEncoder().encode('hello\n'))
      }
      const ws = new Workspace(
        {
          '/a': [top, MountMode.READ, { [ALL_COMMANDS]: new Limit({ walkLimit: -1 }) }],
          '/a/remote': [remote, MountMode.READ, { [ALL_COMMANDS]: new Limit({ walkLimit: 2 }) }],
        },
        {},
      )
      try {
        const out = await ws.shell(`rg --sort ${sort} -l hello /a`)
        expect([
          out.stdoutText.split('\n').filter(Boolean).sort(),
          new TextDecoder().decode(out.stderr),
          out.exitCode,
        ]).toEqual([
          ['/a/remote/r0.txt', '/a/remote/r1.txt', '/a/t.txt'],
          'rg: /a/remote: stopped after 2 files (walk_limit); narrow the path\n',
          2,
        ])
      } finally {
        await ws.close()
      }
    },
  )

  // Twin of test_a_glob_counts_each_match_against_its_own_mount.
  it.each(['cat', 'echo'])('counts each glob match against its own mount (%s)', async (command) => {
    const top = new RAMVFS()
    top.store.dirs.add('/b')
    top.store.files.set('/b/t.txt', new TextEncoder().encode('t\n'))
    const remote = new RAMVFS()
    for (let i = 0; i < 3; i++) {
      remote.store.files.set(`/r${String(i)}.txt`, new TextEncoder().encode('r\n'))
    }
    const ws = new Workspace(
      {
        '/a': [top, MountMode.READ, { [ALL_COMMANDS]: new Limit({ walkLimit: -1 }) }],
        '/a/remote': [remote, MountMode.READ, { [ALL_COMMANDS]: new Limit({ walkLimit: 2 }) }],
      },
      {},
    )
    const refused = '/a/*/*.txt: matches more than 2 files (walk_limit); narrow the path'
    try {
      const out = await ws.shell(`${command} /a/*/*.txt; echo $?`)
      expect([out.stdoutText, new TextDecoder().decode(out.stderr)]).toEqual([
        '126\n',
        `${command}: Argument list too long\n${command}: ${refused}\n`,
      ])
    } finally {
      await ws.close()
    }
  })

  it('counts a glob through a link against the target mount', async () => {
    const top = new RAMVFS()
    top.store.dirs.add('/data')
    for (let i = 0; i < 3; i++) {
      top.store.files.set(`/data/t${String(i)}.txt`, new TextEncoder().encode('t\n'))
    }
    const ws = new Workspace(
      {
        '/a': [top, MountMode.WRITE, { [ALL_COMMANDS]: new Limit({ walkLimit: -1 }) }],
        '/a/remote': [
          new RAMVFS(),
          MountMode.WRITE,
          { [ALL_COMMANDS]: new Limit({ walkLimit: 2 }) },
        ],
      },
      { mode: MountMode.WRITE },
    )
    try {
      await ws.shell('ln -s /a/data /a/remote/link')
      const out = await ws.shell('echo /a/*/*/*.txt; echo $?')
      expect([out.stdoutText, new TextDecoder().decode(out.stderr)]).toEqual([
        '/a/remote/link/t0.txt /a/remote/link/t1.txt /a/remote/link/t2.txt\n0\n',
        '',
      ])
    } finally {
      await ws.close()
    }
  })

  // Twin of test_rm_r_leaves_the_files_a_nested_mount_covers.
  it.each([LimitedRAM, ListedRAM])(
    'rm -r leaves the files a nested mount covers (%o)',
    async (cls) => {
      const vfs = new cls()
      vfs.store.dirs.add('/d')
      vfs.store.dirs.add('/d/sub')
      vfs.store.files.set('/d/x.txt', new TextEncoder().encode('x\n'))
      for (let i = 0; i < 3; i++) {
        vfs.store.files.set(`/d/sub/c${String(i)}.txt`, new TextEncoder().encode('c\n'))
      }
      const ws = new Workspace(
        { '/ram': vfs, '/ram/d/sub': new RAMVFS() },
        { mode: MountMode.WRITE },
      )
      try {
        const out = await ws.shell('rm -r /ram/d; echo $?')
        expect([out.stdoutText, new TextDecoder().decode(out.stderr)]).toEqual([
          '1\n',
          "rm: skipping '/ram/d/sub', since it's on a different device\n",
        ])
      } finally {
        await ws.close()
      }
      expect([...vfs.store.files.keys()].sort()).toEqual([
        '/d/sub/c0.txt',
        '/d/sub/c1.txt',
        '/d/sub/c2.txt',
      ])
    },
  )

  // Twin of test_a_copy_past_the_walk_limit_is_refused.
  it.each([LimitedRAM, ListedRAM])('refuses a copy past the walk limit (%o)', async (cls) => {
    const ws = new Workspace({ '/ram': limited(cls, 3) }, { mode: MountMode.WRITE })
    try {
      const out = await ws.shell('tar -cf /ram/d.tar /ram/d')
      expect([out.stdoutText, new TextDecoder().decode(out.stderr), out.exitCode]).toEqual([
        '',
        'tar: more than 2 files in scope (walk_limit); narrow the path\n',
        1,
      ])
    } finally {
      await ws.close()
    }
  })

  // Twin of test_a_full_walk_follows_the_commands_walk_limit.
  it("follows the command's walk limit on a full walk", async () => {
    const vfs = limited(RAMVFS, 3)
    const ws = new Workspace(
      { '/ram': [vfs, MountMode.WRITE, { rm: new Limit({ walkLimit: 2 }) }] },
      { mode: MountMode.WRITE },
    )
    try {
      const out = await ws.shell('rm -r /ram/d')
      expect([new TextDecoder().decode(out.stderr), out.exitCode]).toEqual([
        'rm: more than 2 files in scope (walk_limit); narrow the path\n',
        1,
      ])
    } finally {
      await ws.close()
    }
    expect(vfs.store.files.size).toBe(3)
  })

  // Twin of test_a_backend_walk_rule_is_asked_within_the_commands_limit.
  it("asks a backend's walk rule within the command's walk limit", async () => {
    const vfs = new SearchedRAM()
    vfs.store.dirs.add('/d')
    for (let i = 0; i < 3; i++) {
      vfs.store.files.set(`/d/a${String(i)}.txt`, new TextEncoder().encode('a\n'))
    }
    const ws = new Workspace(
      { '/ram': [vfs, MountMode.WRITE, { rm: new Limit({ walkLimit: 2 }) }] },
      { mode: MountMode.WRITE },
    )
    try {
      const refused = await ws.shell('rm -r /ram/d')
      expect([new TextDecoder().decode(refused.stderr), [...vfs.counted]]).toEqual([
        'rm: more than 2 files in scope (walk_limit); narrow the path\n',
        [],
      ])
      const ran = await ws.shell('rm /ram/d/a0.txt && rm -r /ram/d')
      expect([ran.exitCode, vfs.counted]).toEqual([0, [2]])
    } finally {
      await ws.close()
    }
  })

  // Twin of test_a_null_walk_limit_lifts_the_mounts.
  it.each([
    ['tar', 'cd /ram && tar -cf d.tar d; echo $?', '0\n'],
    ['find', 'find /ram/d -type f | wc -l', '3\n'],
  ])("lifts the mount's walk limit with a null one: %s", async (name, line, out) => {
    const ws = new Workspace(
      {
        '/ram': [
          limited(LimitedRAM, 3),
          MountMode.WRITE,
          { [name]: new Limit({ walkLimit: null }) },
        ],
      },
      { mode: MountMode.WRITE },
    )
    try {
      const result = await ws.shell(line)
      expect([result.stdoutText, new TextDecoder().decode(result.stderr)]).toEqual([out, ''])
    } finally {
      await ws.close()
    }
  })

  // Twin of test_a_registered_command_walks_under_its_declared_limit.
  it('walks a registered command under its declared limit', async () => {
    const ws = new Workspace({ '/ram': limited(RAMVFS, 3) })
    try {
      const mount = ws.mount('/ram')
      const find = mount.resolveCommand('find')
      if (find === null) throw new Error('no find')
      mount.registerCommands([
        new Command({
          name: find.name,
          spec: find.spec,
          vfs: find.vfs,
          filetype: find.filetype,
          fn: find.fn,
          aggregate: find.aggregate,
          write: find.write,
          limit: new Limit({ walkLimit: 2 }),
        }),
      ])
      const result = await ws.shell('find /ram/d')
      expect([result.stdoutText, new TextDecoder().decode(result.stderr), result.exitCode]).toEqual(
        [
          '/ram/d\n/ram/d/a0.txt\n/ram/d/a1.txt\n',
          'find: /ram/d: stopped after 2 files (walk_limit); narrow the path\n',
          1,
        ],
      )
    } finally {
      await ws.close()
    }
  })

  // Twin of test_a_command_a_registered_one_runs_keeps_none_of_its_limit.
  it("keeps none of a registered command's limit in a command it runs", async () => {
    const tree = new CLI({
      spec: new CommandSpec({ name: 'outer' }),
      handlers: {
        '': new CLIHandler({
          fn: async (_client, _paths, _texts, ctx) => {
            if (ctx.shell === undefined) throw new Error('no shell')
            const inner = await ctx.shell('chmod -R 700 /ram/d')
            return [inner.stdout, inner]
          },
          limit: new Limit({ walkLimit: -1 }),
        }),
      },
    })
    const ws = new Workspace({ '/ram': limited(LimitedRAM, 3) }, { mode: MountMode.WRITE })
    try {
      ws.mount('/ram').registerCommands([tree])
      const result = await ws.shell('outer')
      expect(new TextDecoder().decode(result.stderr)).toBe(
        'chmod: more than 2 files in scope (walk_limit); narrow the path\n',
      )
    } finally {
      await ws.close()
    }
  })

  // Twin of test_a_copy_counts_no_file_a_nested_mount_covers.
  it.each([LimitedRAM, ListedRAM])('counts no file a nested mount covers (%o)', async (cls) => {
    const vfs = new cls()
    vfs.store.dirs.add('/d')
    vfs.store.dirs.add('/d/sub')
    vfs.store.files.set('/d/x.txt', new TextEncoder().encode('x\n'))
    for (let i = 0; i < 3; i++) {
      vfs.store.files.set(`/d/sub/c${String(i)}.txt`, new TextEncoder().encode('c\n'))
    }
    const ws = new Workspace({ '/ram': vfs, '/ram/d/sub': new RAMVFS() }, { mode: MountMode.WRITE })
    try {
      const out = await ws.shell('tar -cf /ram/d.tar /ram/d; tar -tf /ram/d.tar')
      expect([out.stdoutText, out.exitCode]).toEqual(['ram/d/\nram/d/sub/\nram/d/x.txt\n', 0])
    } finally {
      await ws.close()
    }
  })

  // Twin of test_a_walk_within_the_walk_limit_runs.
  it.each([LimitedRAM, ListedRAM])('runs a walk within the walk limit (%o)', async (cls) => {
    const ws = new Workspace({ '/ram': limited(cls, 2) })
    try {
      const out = await ws.shell('grep -rl a /ram/d')
      expect([out.stdoutText, out.exitCode]).toEqual(['/ram/d/a0.txt\n', 0])
    } finally {
      await ws.close()
    }
  })

  // Twin of test_a_hidden_file_does_not_count_to_the_walk_limit.
  it.each([LimitedRAM, ListedRAM])(
    'does not count a hidden file toward the walk limit (%o)',
    async (cls) => {
      const ws = new Workspace({ '/ram': limited(cls, 3) })
      try {
        const answer = await setCurrentSession(secretHidden(), () =>
          ws.dispatch('before_full_walk', '/ram/d'),
        )
        expect(answer).toBeNull()
      } finally {
        await ws.close()
      }
    },
  )

  // Twin of test_a_listed_count_stops_one_file_past_the_limit.
  it('stops a listed count one file past the limit', async () => {
    const vfs = new ListedRAM()
    vfs.store.dirs.add('/d')
    for (let i = 0; i < 6; i++) {
      vfs.store.dirs.add(`/d/s${String(i)}`)
      vfs.store.files.set(`/d/s${String(i)}/f.txt`, new TextEncoder().encode('f\n'))
    }
    const ws = new Workspace({ '/ram': vfs })
    try {
      await expect(ws.dispatch('before_full_walk', '/ram/d')).rejects.toThrow('more than 2 files')
      expect(vfs.listed).toHaveLength(4)
    } finally {
      await ws.close()
    }
  })

  // Twin of test_a_cut_listing_is_not_kept_as_the_whole_directory.
  it('does not keep a cut listing as the whole directory', async () => {
    const vfs = new CutRAM()
    const ws = new Workspace({ '/ram': vfs })
    try {
      const cut = (await ws.dispatch('readdir', '/ram/d', [], { limit: 2 })) as string[]
      const whole = (await ws.dispatch('readdir', '/ram/d')) as string[]
      expect(vfs.asked).toEqual([2, undefined])
      expect([cut.length, whole.length]).toEqual([2, 3])
    } finally {
      await ws.close()
    }
  })

  // Twin of test_a_hide_below_a_listing_drops_the_walks_limit.
  it('drops the walk limit from a listing a hide filters', async () => {
    const vfs = new CutRAM()
    const ws = new Workspace({ '/ram': vfs })
    try {
      const sess = ws.createSession('veiled', { profile: { paths: { hide: ['/ram/d/sec'] } } })
      const listed = await setCurrentSession(sess, () =>
        ws.dispatch('readdir', '/ram/d', [], { limit: 2 }),
      )
      expect(vfs.asked).toEqual([undefined])
      expect(listed).toEqual(['/ram/d/a', '/ram/d/b'])
    } finally {
      await ws.close()
    }
  })
})

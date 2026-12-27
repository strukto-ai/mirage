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

import { SessionProfile } from '../../../../policy/profile.ts'
import { MountMode } from '../../../../types.ts'
import { RAMVFS } from '../../../../vfs/ram/ram.ts'
import { Workspace } from '../../../../workspace/workspace/workspace.ts'
import { GIT } from './index.ts'
import { submoduleNames } from './submodules.ts'

const DEC = new TextDecoder()
const ENC = new TextEncoder()
const denied = (path: string): SessionProfile =>
  SessionProfile({ commands: { '*': { decision: 'deny', reason: 'kept', paths: [path] } } })
const PROFILES: Record<string, SessionProfile> = {
  veiled: { paths: { hide: ['/repo/.gitmodules'] } },
  sealed: denied('/repo/.gitmodules'),
  blind: { paths: { hide: ['/repo/in/deep'] } },
  screened: { paths: { hide: ['/repo/in/new', '/repo/e/new'] } },
  other: denied('/repo/a.txt'),
  file: denied('/repo/in/s'),
  history: denied('/repo/in/.git/HEAD'),
  modules: denied('/repo/.git/modules/lib/HEAD'),
  config: denied('/repo/.git/modules/lib/config'),
  pointer: denied('/repo/z/.git'),
  second: denied('/repo/.git/modules/two/HEAD'),
  inner: denied('/repo/.git/modules/lib/modules/deep/HEAD'),
  innerConfig: denied('/repo/.git/modules/lib/modules/deep/config'),
  innerPointer: denied('/repo/z/deep/.git'),
  innermost: denied('/repo/.git/modules/lib/modules/deep/modules/er'),
  childPointer: denied('/repo/new/in/deep/.git'),
  far: denied('/repo/far/lib/config'),
}
// A repository in another, which .gitmodules calls lib.
const NAMED =
  'git init -q -b main . && echo 1 > a.txt && git init -q -b main in && ' +
  'echo s > in/s && git -C in add s && git -C in commit -qm s && ' +
  'printf \'[submodule "lib"]\\n\\tpath = in\\n\' > .gitmodules && ' +
  'git add . 2> /dev/null && git commit -qm one'
// The same with a repository in that one, which its own .gitmodules names.
const DEEP = NAMED.replace(
  'git -C in add s && ',
  'git init -q -b main in/deep && echo d > in/deep/d && ' +
    'git -C in/deep add d && git -C in/deep commit -qm d && ' +
    'printf \'[submodule "deep"]\\n\\tpath = deep\\n\' > in/.gitmodules && ' +
    'git -C in add . 2> /dev/null && ',
)
// The history of that one is with the history around it, by another name.
const RENAMED =
  'mkdir in/.git/modules && mv in/deep/.git in/.git/modules/old && ' +
  "echo 'gitdir: ../.git/modules/old' > in/deep/.git && " +
  'git config -f in/.git/modules/old/config core.worktree ../../../deep'
// Another beside it.
const TWO =
  'git init -q -b main two && echo t > two/t && git -C two add t && ' +
  'git -C two commit -qm t && git add two 2> /dev/null && ' +
  'printf \'[submodule "two"]\\n\\tpath = two\\n\' >> .gitmodules && git commit -qam two'
const MIGRATED =
  "Migrating git directory of 'in' from\n'/repo/in/.git' to\n'/repo/.git/modules/lib'\n"
const CHANGED =
  'error: the following file has local modifications:\n    in\n' +
  '(use --cached to keep the file, or -f to force removal)\n'

/** A workspace whose lines run in /repo, answering as text. */
class Shell {
  readonly ws: Workspace

  constructor(...mounts: string[]) {
    const served = ['/repo', ...mounts].map((at) => [at, new RAMVFS()] as const)
    this.ws = new Workspace(Object.fromEntries(served), {
      mode: MountMode.WRITE,
      profiles: PROFILES,
    })
    this.ws.registerCli('git', GIT)
    for (const profile of Object.keys(PROFILES)) this.ws.createSession(profile, { profile })
  }

  async run(line: string, session: string | null = null): Promise<[number, string, string]> {
    const options = session === null ? undefined : { sessionId: session }
    const io = await this.ws.shell(`cd /repo && ${line}`, options)
    return [io.exitCode, DEC.decode(io.stdout), DEC.decode(io.stderr)]
  }

  /** Run the lines that set a test up, none of which may fail. */
  async made(...lines: string[]): Promise<void> {
    for (const line of lines) {
      const [code, , err] = await this.run(line)
      expect([line, code, err]).toEqual([line, 0, ''])
    }
  }

  /** What the index and the work tree hold, .git/modules included. */
  state(): Promise<[number, string, string]> {
    return this.run(
      'git ls-files -s; cat .gitmodules; find . -path ./.git -prune -o ' +
        '-print | sort; find .git/modules -name HEAD 2> /dev/null',
    )
  }
}

describe('the names .gitmodules gives', () => {
  it.each([
    ['[submodule "a"]\n\tpath = x\n\tpath = in\n', { in: 'a' }, ''],
    [
      '[submodule "a"]\n\tpath = in\n[submodule "b"]\n\tpath = in\n' +
        '[submodule "a"]\n\turl = u\n',
      { in: 'b' },
      '',
    ],
    [
      '[Submodule "a"] path = "p q" ; why\r\n[submodule.B]\n\tpath=x\\\n' +
        'y\n[submodule]\n\tpath = z\n[other]\n\tpath = z\n',
      { 'p q': 'a', xy: 'b' },
      '',
    ],
    [
      '[submodule "../a"]\n\tpath = in\n\turl = u\n[submodule "a\\\\.."]' +
        '\n\tpath = in\n[submodule ""]\n\tpath = in\n',
      {},
      'warning: ignoring suspicious submodule name: ../a\n'.repeat(2) +
        'warning: ignoring suspicious submodule name: a\\..\n' +
        'warning: ignoring suspicious submodule name: \n',
    ],
    [
      '[submodule "a"]\n\tpath = -in\n',
      {},
      "warning: ignoring 'submodule.a.path' which may be interpreted " +
        'as a command-line option: -in\n',
    ],
  ])('are read as git reads them (%#)', async (text, names, warned) => {
    const said: string[] = []
    const found = await submoduleNames(ENC.encode(text), 'file x', said)
    expect(Object.fromEntries(found)).toEqual(names)
    expect(said.join('')).toBe(warned)
  })

  it.each([
    ['[submodule "a"]\n\tpath\n', 2, "error: missing value for 'submodule.a.path'\n"],
    ['[submodule "a"]\n\tpath = in\n\twrong ]\n', 3, ''],
    ['[submodule "a"\n\tpath = in\n', 1, ''],
  ])('are refused where git cannot read the file (%#)', async (text, line, warned) => {
    const said: string[] = []
    await expect(submoduleNames(ENC.encode(text), 'file x', said)).rejects.toThrow(
      `bad config line ${String(line)} in file x`,
    )
    expect(said.join('')).toBe(warned)
  })
})

describe('a submodule under rm and mv', () => {
  it('reads a hidden .gitmodules as an absent one', async () => {
    const sh = new Shell()
    await sh.made(NAMED)
    expect(await sh.run('git rm in', 'veiled')).toEqual([
      128,
      '',
      "fatal: could not lookup name for submodule 'in'\n",
    ])
    expect(await sh.run('git mv in z', 'veiled')).toEqual([0, '', ''])
    expect(await sh.run('git status --short; cat .gitmodules')).toEqual([
      0,
      'R  in -> z\n[submodule "lib"]\n\tpath = in\n',
      '',
    ])
  })

  it.each(['git rm in', 'git rm --cached in', 'git mv in z', 'git mv -k in z'])(
    'is refused before anything changes where .gitmodules is denied: %s',
    async (line) => {
      const sh = new Shell()
      await sh.made(NAMED)
      const before = await sh.state()
      const verb = line.split(' ').slice(0, 2).join(' ')
      expect(await sh.run(line, 'sealed')).toEqual([
        1,
        '',
        `${verb}: /repo/.gitmodules: Permission denied\n`,
      ])
      expect(await sh.state()).toEqual(before)
    },
  )

  it.each([
    ['other', 'a.txt'],
    ['file', 'in/s'],
    ['history', 'in/.git/HEAD'],
    ['modules', '.git/modules/lib/HEAD'],
    ['second', '.git/modules/two/HEAD'],
    ['inner', '.git/modules/lib/modules/deep/HEAD'],
  ])('is refused by a rule before its history moves: %s', async (session, refused) => {
    const shell = new Shell()
    await shell.made(DEEP, TWO, 'echo k > in/kept')
    const before = await shell.state()
    expect(await shell.run('git rm -f a.txt in two', session)).toEqual([
      1,
      '',
      `git rm: /repo/${refused}: Permission denied\n`,
    ])
    expect(await shell.state()).toEqual(before)
  })

  it.each([
    // A link that only holds until the history around it has moved.
    [RENAMED, 'innerConfig', '.git/modules/lib/modules/deep/config'],
    [
      `${RENAMED.replaceAll('old', 'deep')} && rm in/.git/modules/deep/config`,
      'innerConfig',
      '.git/modules/lib/modules/deep/config',
    ],
    // The same where only the objects are there, through a symlink, and one to
    // that history itself.
    [
      `${RENAMED} && mkdir far && ` +
        'cp in/.git/modules/old/HEAD in/.git/modules/old/index far && ' +
        'echo ../in/.git/modules/old > far/commondir && ' +
        "echo 'gitdir: ../../far' > in/deep/.git",
      'innerConfig',
      '.git/modules/lib/modules/deep/config',
    ],
    [
      `${RENAMED} && ln -s .git in/alias && echo 'gitdir: ../alias/modules/old' > in/deep/.git`,
      'innerConfig',
      '.git/modules/lib/modules/deep/config',
    ],
    [
      `${RENAMED} && echo 'gitdir: ../.git' > in/deep/.git`,
      'innerConfig',
      '.git/modules/lib/modules/deep/config',
    ],
    // A link that leads nowhere, to a history that holds another.
    [
      'git init -q -b main in/deep/er && echo e > in/deep/er/e && ' +
        'git -C in/deep/er add e && git -C in/deep/er commit -qm e && ' +
        'printf \'[submodule "er"]\\n\\tpath = er\\n\' > in/deep/.gitmodules && ' +
        `git -C in/deep add . 2> /dev/null && ${RENAMED.replaceAll('old', 'deep')} && ` +
        "echo 'gitdir: ../nowhere' > in/deep/.git",
      'innermost',
      '.git/modules/lib/modules/deep/modules/er/config',
    ],
    // A symlink above the place.
    ['mkdir far && ln -s ../far .git/modules', 'far', 'far/lib/config'],
  ])(
    'is refused as early by a rule on a place linked by name: %s, %s',
    async (given, session, refused) => {
      const shell = new Shell()
      await shell.made(DEEP, given)
      const before = await shell.state()
      expect(await shell.run('git rm -f in', session)).toEqual([
        1,
        '',
        `git rm: /repo/${refused}: Permission denied\n`,
      ])
      expect(await shell.state()).toEqual(before)
    },
  )

  it.each([
    [NAMED, 'true', 'config', '.git/modules/lib/config'],
    [
      NAMED,
      "ln -s .git alias && echo 'gitdir: ../../alias/modules/lib' > box/in/.git",
      'config',
      '.git/modules/lib/config',
    ],
    [
      DEEP,
      'rm box/in/deep/.git && git config -f .git/modules/lib/config submodule.deep.active true',
      'childPointer',
      'new/in/deep/.git',
    ],
  ])(
    'keeps a folder where a link in it may not be written: %s, %s, %s',
    async (made, then, session, refused) => {
      const shell = new Shell()
      await shell.made(made, 'echo k > in/kept && mkdir box')
      // Refused for the new file, once its history is in .git/modules.
      expect((await shell.run('git rm in'))[0]).toBe(1)
      await shell.made('git mv in box && git commit -qm two', then)
      const before = await shell.state()
      expect(await shell.run('git mv box new', session)).toEqual([
        1,
        '',
        `git mv: /repo/${refused}: Permission denied\n`,
      ])
      expect(await shell.state()).toEqual(before)
    },
  )

  it.each([
    ['config', '.git/modules/lib/config'],
    ['pointer', 'z/.git'],
    ['innerConfig', '.git/modules/lib/modules/deep/config'],
    ['innerPointer', 'z/deep/.git'],
  ])('stays where its links may not be written: %s', async (session, refused) => {
    const shell = new Shell()
    await shell.made(DEEP, 'echo k > in/kept')
    // Refused for the new file, once its history is in .git/modules.
    expect((await shell.run('git rm in'))[0]).toBe(1)
    const before = await shell.state()
    expect(await shell.run('git mv in z', session)).toEqual([
      1,
      '',
      `git mv: /repo/${refused}: Permission denied\n`,
    ])
    expect(await shell.state()).toEqual(before)
  })

  it.each(['in', 'e'])(
    'stays, as a folder does, where it would show a hidden file: %s',
    async (folder) => {
      const shell = new Shell()
      await shell.made(
        NAMED,
        'mkdir d e && echo e > e/e && git add e && git commit -qm two',
        'echo k > in/new && echo k > e/new',
      )
      const before = await shell.state()
      // Refused before a.txt goes, which the line names first.
      expect(await shell.run(`git mv a.txt ${folder} d`, 'screened')).toEqual([
        128,
        '',
        `fatal: Permission denied, source=${folder}, destination=d/${folder}\n`,
      ])
      expect(await shell.state()).toEqual(before)
      const line = `git mv -k a.txt ${folder} d && ls d`
      expect(await shell.run(line, 'screened')).toEqual([0, 'a.txt\n', ''])
    },
  )

  it('keeps the history of one inside another', async () => {
    const sh = new Shell()
    await sh.made(DEEP)
    expect(await sh.run('git rm in')).toEqual([
      0,
      "rm 'in'\n",
      `${MIGRATED}Migrating git directory of 'in/deep' from\n'/repo/in/deep/.git' to\n` +
        "'/repo/.git/modules/lib/modules/deep'\n",
    ])
    expect(
      await sh.run(
        'ls -A; git --git-dir .git/modules/lib/modules/deep --work-tree . log --format=%s',
      ),
    ).toEqual([0, '.git\n.gitmodules\na.txt\nd\n', ''])
  })

  it('has the history itself moved where .git is a symlink to it', async () => {
    // As git 2.50.1 does, which writes the new .git file through the link.
    const sh = new Shell()
    await sh.made(NAMED, 'mv in/.git store && ln -s ../store in/.git')
    expect(await sh.run('git rm in; git status --short; cat store')).toEqual([
      0,
      "rm 'in'\nM  .gitmodules\nD  in\n?? store\ngitdir: ../.git/modules/lib\n",
      MIGRATED.replace('in/.git', 'store'),
    ])
    expect(await sh.run('git --git-dir .git/modules/lib --work-tree . log --format=%s')).toEqual([
      0,
      's\n',
      '',
    ])
  })

  it.each([null, 'blind'])('does not name a hidden one inside another (%s)', async (session) => {
    const sh = new Shell()
    await sh.made(DEEP.replace('[submodule "deep"]', '[other]'))
    const refused = [
      128,
      '',
      `${MIGRATED}fatal: could not lookup name for submodule 'deep'\n` +
        "fatal: could not recurse into submodule 'in'\n",
    ]
    const gone = [0, "rm 'in'\n", MIGRATED]
    expect(await sh.run('git rm in', session)).toEqual(session === null ? refused : gone)
  })

  it('is still a repository all the way down once moved', async () => {
    const sh = new Shell()
    await sh.made(DEEP)
    // The refusal comes after both .git folders have moved.
    expect((await sh.run('echo x > in/new; git rm in'))[0]).toBe(1)
    const line = 'rm in/new; mkdir -p p/q; git mv in p/q/z && cat p/q/z/deep/.git'
    expect(await sh.run(line)).toEqual([
      0,
      'gitdir: ../../../../.git/modules/lib/modules/deep\n',
      '',
    ])
    for (const at of ['p/q/z', 'p/q/z/deep'])
      expect(await sh.run(`git -C ${at} status --short`)).toEqual([0, '', ''])
    expect(await sh.run('git status --short; tail -1 .gitmodules')).toEqual([
      0,
      'M  .gitmodules\nR  in -> p/q/z\n\tpath = p/q/z\n',
      '',
    ])
  })

  it('does not lose new commits with the folder', async () => {
    // git 2.50.1 does not see them when the same line has moved `.git`.
    const sh = new Shell()
    await sh.made(NAMED)
    const line = 'echo t > in/t; git -C in add t; git -C in commit -qm t; git rm in'
    expect(await sh.run(line)).toEqual([1, '', MIGRATED + CHANGED])
    expect(await sh.run('ls in; git ls-files in')).toEqual([0, 's\nt\nin\n', ''])
  })

  it('is kept where it cannot be compared', async () => {
    // Its config names another folder's files as the ones to compare.
    const sh = new Shell()
    await sh.made(NAMED, 'echo x > in/new && ! git rm in 2> /dev/null')
    const line = 'git config -f .git/modules/lib/config core.worktree ../../..; '
    expect(await sh.run(`${line}rm in/new; git rm in`)).toEqual([1, '', CHANGED])
    expect(await sh.run('ls in')).toEqual([0, 's\n', ''])
  })

  it.each([
    ['git rm in', "cannot remove '/repo/in': '/repo/in/box' is a mount root"],
    ['git rm -f a.txt in', "cannot remove '/repo/in': '/repo/in/box' is a mount root"],
    ['git mv in z', "renaming 'in' to 'z' failed: Device or resource busy"],
  ])('keeps a mount inside it: %s', async (line, refusal) => {
    const sh = new Shell()
    await sh.made(NAMED)
    sh.ws.addMount('/repo/in/box', new RAMVFS(), MountMode.WRITE)
    await sh.made('echo kept > in/box/file')
    const before = await sh.state()
    expect(await sh.run(line)).toEqual([128, '', `fatal: ${refusal}\n`])
    expect(await sh.state()).toEqual(before)
    expect(await sh.run('git rm --cached in; cat in/box/file')).toEqual([0, "rm 'in'\nkept\n", ''])
  })

  it('does not have its history moved to another mount', async () => {
    const sh = new Shell('/repo/.git')
    await sh.made(NAMED)
    const before = await sh.state()
    expect(await sh.run('git rm in')).toEqual([
      128,
      '',
      `${MIGRATED}fatal: could not migrate git directory from '/repo/in/.git' to ` +
        "'/repo/.git/modules/lib': Invalid cross-device link\n",
    ])
    expect(await sh.state()).toEqual(before)
  })
})

it.each([
  ['git mv -k x/o y/o t', 'R  x/o/one -> t/o/one\n?? y/o/new\n'],
  ['git mv -k y/o no/z', '?? y/o/new\n'],
])('leaves a folder that cannot move as it is under -k: %s', async (line, status) => {
  // git 2.50.1 deletes such a folder, new files too, and moves its entries.
  const sh = new Shell()
  await sh.made(
    'git init -q -b main . && mkdir -p x/o y/o t && echo 1 > x/o/one && ' +
      'echo 2 > y/o/two && echo k > t/k && git add . && git commit -qm one && echo 3 > y/o/new',
  )
  expect(await sh.run(line)).toEqual([0, '', ''])
  expect(await sh.run('git status --short && cat y/o/two y/o/new')).toEqual([
    0,
    `${status}2\n3\n`,
    '',
  ])
})

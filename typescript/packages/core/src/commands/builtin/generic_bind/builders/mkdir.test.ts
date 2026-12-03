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
import { eacces } from '../../../../errors/fs.ts'
import { type FileStat, FileType, MountMode, type PathSpec } from '../../../../types.ts'
import { BaseVFS } from '../../../../vfs/base.ts'
import { RAMVFS } from '../../../../vfs/ram/ram.ts'
import { Workspace } from '../../../../workspace/workspace/workspace.ts'
import { FaultRAM } from '../../../../test-utils.ts'

// A RAM store with no setattr and no directory times, as an object store
// is: a mode and a made directory's time land in the overlay.
class Unattributed extends RAMVFS {
  static {
    Object.defineProperty(
      this.prototype,
      'setattr',
      Object.getOwnPropertyDescriptor(BaseVFS.prototype, 'setattr') ?? {},
    )
  }

  override async stat(path: PathSpec): Promise<FileStat> {
    const row = await super.stat(path)
    return row.type === FileType.DIRECTORY ? row.with({ modified: null }) : row
  }
}

// A store that keeps no empty directory, as hf does: mkdir succeeds and
// makes nothing until a key lands below.
class Unkept extends Unattributed {
  override mkdir(): Promise<void> {
    return Promise.resolve()
  }
}

// A store whose `-p` chain stops after its first directory, as one whose
// second marker write is refused does.
class Halting extends Unattributed {
  override mkdir(path: PathSpec, parents = false): Promise<void> {
    if (!parents) return super.mkdir(path, parents)
    this.store.dirs.add('/p')
    return Promise.reject(eacces(path))
  }
}

// A store that stops answering stat once its chain has failed.
class Unanswering extends Halting {
  failed = false

  override async mkdir(path: PathSpec, parents = false): Promise<void> {
    try {
      await super.mkdir(path, parents)
    } finally {
      this.failed = parents
    }
  }

  override async stat(path: PathSpec): Promise<FileStat> {
    if (this.failed) throw new Error('stat stopped answering')
    return super.stat(path)
  }
}

async function run(line: string, vfs: RAMVFS = new Unattributed()): Promise<[number, string]> {
  const ws = new Workspace({ '/d': vfs }, { mode: MountMode.WRITE })
  try {
    const result = await ws.shell(line)
    return [result.exitCode, result.stdoutText]
  } finally {
    await ws.close()
  }
}

describe('mkdir on a store without attributes', () => {
  it('lands a mode where a chmod would', async () => {
    expect(
      await run(
        "mkdir -p -m 700 /d/a/kid && (umask 077; mkdir /d/m) && stat -c '%n %a' /d/a /d/a/kid /d/m",
      ),
    ).toEqual([0, '/d/a 755\n/d/a/kid 700\n/d/m 700\n'])
  })

  it('times every directory -p makes', async () => {
    expect(
      await run(
        'touch -d 2000-01-01 /d/ref && mkdir -p /d/p/a/b && find /d/p -newer /d/ref | sort',
      ),
    ).toEqual([0, '/d/p\n/d/p/a\n/d/p/a/b\n'])
  })

  it.each([
    ['ram', () => new RAMVFS()],
    ['unattributed', () => new Unattributed()],
  ])('leaves a directory -p finds its mode (%s)', async (_name, make) => {
    expect(
      await run(
        'mkdir /d/e && chmod 750 /d/e && (umask 077; mkdir -p /d/e) && mkdir -p -m 700 /d/e && stat -c %a /d/e',
        make(),
      ),
    ).toEqual([0, '750\n'])
  })

  it('takes a mask on a store keeping no empty directory', async () => {
    expect(
      await run('(umask 077; mkdir -p /d/new) && mkdir -m 700 /d/other && echo ok', new Unkept()),
    ).toEqual([0, 'ok\n'])
  })

  it('times what a chain that fails partway made', async () => {
    expect(
      await run(
        'touch -d 2000-01-01 /d/ref; mkdir -p /d/p/a/b; echo rc=$?; find /d/p -newer /d/ref',
        new Halting(),
      ),
    ).toEqual([0, 'rc=1\n/d/p\n'])
  })

  it.each(['mkdir -p -m 700 {}', '(umask 077; mkdir -p {})'])(
    'makes the next operand after a bad one (%s)',
    async (line) => {
      const ws = new Workspace({ '/d': new Unattributed() }, { mode: MountMode.WRITE })
      try {
        await ws.shell('touch /d/file')
        const result = await ws.shell(line.replace('{}', '/d/file/sub /d/good'))
        expect([result.exitCode, result.stderrText]).toEqual([
          1,
          "mkdir: cannot create directory '/d/file': Not a directory\n",
        ])
        expect((await ws.shell('stat -c %a /d/good')).stdoutText).toBe('700\n')
      } finally {
        await ws.close()
      }
    },
  )

  it('keeps the create error when timing cleanup fails', async () => {
    const ws = new Workspace({ '/d': new Unanswering() }, { mode: MountMode.WRITE })
    try {
      const result = await ws.shell('mkdir -p /d/p/a/b')
      expect([result.exitCode, result.stderrText]).toEqual([
        1,
        "mkdir: cannot create directory '/d/p/a/b': Permission denied\n",
      ])
    } finally {
      await ws.close()
    }
  })
})

// Outputs from GNU coreutils 9.7 (debian:stable-slim), each line in a fresh
// directory: -p enters every typed name, a dangling link there existing
// (EEXIST), a looping one ELOOP, a file ENOTDIR; -v names each directory it
// made as typed; -m sets the mode of the named one. Mirrors test_mkdir.py.
it.each([
  [
    'mkdir -pv a/b/c',
    "mkdir: created directory 'a'\nmkdir: created directory 'a/b'\nmkdir: created directory 'a/b/c'\n",
    '',
    0,
  ],
  [
    'mkdir -pv nope/../m',
    "mkdir: created directory 'nope'\nmkdir: created directory 'nope/../m'\n",
    '',
    0,
  ],
  ['touch f; mkdir -p f/x', '', "mkdir: cannot create directory 'f': Not a directory\n", 1],
  ['touch f; mkdir -p f/../y', '', "mkdir: cannot create directory 'f': Not a directory\n", 1],
  ['ln -s gone dl; mkdir -p dl/x', '', "mkdir: cannot create directory 'dl': File exists\n", 1],
  [
    'ln -s lp lp; mkdir -p lp/x',
    '',
    "mkdir: cannot create directory 'lp': Too many levels of symbolic links\n",
    1,
  ],
  [
    'mkdir d; ln -s d dlink; mkdir -pv dlink/../z',
    "mkdir: created directory 'dlink/../z'\n",
    '',
    0,
  ],
  [
    'ln -s f3 fl; touch f3; mkdir -p fl/x',
    '',
    "mkdir: cannot create directory 'fl': Not a directory\n",
    1,
  ],
  ['mkdir -m 0700 d2; ls -ld d2 | cut -c1-10', 'drwx------\n', '', 0],
  ['mkdir -m bogus d3', '', "mkdir: invalid mode 'bogus'\n", 1],
  ['mkdir', '', "mkdir: missing operand\nTry 'mkdir --help' for more information.\n", 1],
  ['mkdir a; mkdir -pv a', '', '', 0],
  ['mkdir a; mkdir a', '', "mkdir: cannot create directory 'a': File exists\n", 1],
  ['mkdir -p ex/../ex/../q', '', '', 0],
  [
    'ln -s a b; ln -s b a; mkdir -p a/x; echo rc=$?',
    'rc=1\n',
    "mkdir: cannot create directory 'a': Too many levels of symbolic links\n",
    0,
  ],
  [
    'ln -s a b; ln -s b a; mkdir a; echo rc=$?',
    'rc=1\n',
    "mkdir: cannot create directory 'a': File exists\n",
    0,
  ],
  [
    'ln -s l l; mkdir -p l/x/y; echo rc=$?',
    'rc=1\n',
    "mkdir: cannot create directory 'l': Too many levels of symbolic links\n",
    0,
  ],
  ['mkdir d d; echo rc=$?', 'rc=1\n', "mkdir: cannot create directory 'd': File exists\n", 0],
  ['mkdir -p d/ d; echo rc=$?; ls -d d', 'rc=0\nd\n', '', 0],
  [
    'mkdir -pv a/b/c',
    "mkdir: created directory 'a'\nmkdir: created directory 'a/b'\nmkdir: created directory 'a/b/c'\n",
    '',
    0,
  ],
  [
    'mkdir -pv a/b/c a/b/d',
    "mkdir: created directory 'a'\nmkdir: created directory 'a/b'\nmkdir: created directory 'a/b/c'\nmkdir: created directory 'a/b/d'\n",
    '',
    0,
  ],
  ['mkdir -m 700 d; stat -c %a d', '700\n', '', 0],
  ["mkdir -m 700 -p a/b; stat -c '%a %n' a a/b", '755 a\n700 a/b\n', '', 0],
  ['mkdir -m x d; echo rc=$?', 'rc=1\n', "mkdir: invalid mode 'x'\n", 0],
  ['mkdir -m u+rwx,go= d; stat -c %a d', '700\n', '', 0],
  [
    'printf x > f; mkdir -p f/x; echo rc=$?',
    'rc=1\n',
    "mkdir: cannot create directory 'f': Not a directory\n",
    0,
  ],
  [
    'printf x > f; mkdir f/x; echo rc=$?',
    'rc=1\n',
    "mkdir: cannot create directory 'f/x': Not a directory\n",
    0,
  ],
  [
    'printf x > f; mkdir f; echo rc=$?',
    'rc=1\n',
    "mkdir: cannot create directory 'f': File exists\n",
    0,
  ],
  [
    'printf x > f; mkdir -p f; echo rc=$?',
    'rc=1\n',
    "mkdir: cannot create directory 'f': File exists\n",
    0,
  ],
  [
    "mkdir ''; echo rc=$?",
    'rc=1\n',
    "mkdir: cannot create directory '': No such file or directory\n",
    0,
  ],
  [
    "mkdir -p ''; echo rc=$?",
    'rc=1\n',
    "mkdir: cannot create directory '': No such file or directory\n",
    0,
  ],
  ['mkdir -p ./x/../y; ls', 'x\ny\n', '', 0],
  ['mkdir -p x/./y; ls -R', '.:\nx\n\n./x:\ny\n\n./x/y:\n', '', 0],
  [
    'mkdir x/../y; echo rc=$?',
    'rc=1\n',
    "mkdir: cannot create directory 'x/../y': No such file or directory\n",
    0,
  ],
  ['mkdir -p d/../d/e; ls -R d', 'd:\ne\n\nd/e:\n', '', 0],
  [
    'mkdir nope/x; echo rc=$?',
    'rc=1\n',
    "mkdir: cannot create directory 'nope/x': No such file or directory\n",
    0,
  ],
  ['mkdir -p a//b///c; ls -R a', 'a:\nb\n\na/b:\nc\n\na/b/c:\n', '', 0],
  [
    'mkdir -v d; mkdir -v d; echo rc=$?',
    "mkdir: created directory 'd'\nrc=1\n",
    "mkdir: cannot create directory 'd': File exists\n",
    0,
  ],
  [
    'mkdir --parents --verbose a/b',
    "mkdir: created directory 'a'\nmkdir: created directory 'a/b'\n",
    '',
    0,
  ],
  ['mkdir --mode=755 d; stat -c %a d', '755\n', '', 0],
  ['mkdir -Z d; echo rc=$?', 'rc=0\n', '', 0],
  [
    'mkdir --bogus d; echo rc=$?',
    'rc=1\n',
    "mkdir: unrecognized option '--bogus'\nTry 'mkdir --help' for more information.\n",
    0,
  ],
  [
    'mkdir; echo rc=$?',
    'rc=1\n',
    "mkdir: missing operand\nTry 'mkdir --help' for more information.\n",
    0,
  ],
  ['mkdir -p /data/abs/x; ls /data/abs', 'x\n', '', 0],
  [
    'ln -s nope dl; mkdir dl; echo rc=$?',
    'rc=1\n',
    "mkdir: cannot create directory 'dl': File exists\n",
    0,
  ],
  [
    'ln -s nope dl; mkdir -p dl; echo rc=$?',
    'rc=1\n',
    "mkdir: cannot create directory 'dl': File exists\n",
    0,
  ],
  ['mkdir t; ln -s t lt; mkdir -p lt/x; ls t', 'x\n', '', 0],
  [
    'mkdir t; ln -s t lt; mkdir lt; echo rc=$?',
    'rc=1\n',
    "mkdir: cannot create directory 'lt': File exists\n",
    0,
  ],
  ['mkdir t; ln -s t lt; mkdir -p lt; echo rc=$?', 'rc=0\n', '', 0],
])('answers %s as GNU coreutils does', async (line, stdout, stderr, status) => {
  const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
  try {
    await ws.shell('cd /data')
    const io = await ws.shell(line)
    const dec = new TextDecoder()
    expect([dec.decode(io.stdout), dec.decode(io.stderr), io.exitCode]).toEqual([
      stdout,
      stderr,
      status,
    ])
  } finally {
    await ws.close()
  }
})

// Outputs from GNU coreutils 9.7 (debian:stable-slim) run as an unprivileged
// user, each line in a fresh directory after a chmod that makes its
// refusals; here the mount refuses the same calls instead. Mirrors test_mkdir.py.
it.each([
  [
    [['mkdir', '/d/e', 'EACCES']],
    'mkdir d; mkdir d/e; echo rc=$?',
    'rc=1\n',
    "mkdir: cannot create directory 'd/e': Permission denied\n",
    0,
  ],
  [
    [['mkdir', '/d/e', 'EACCES']],
    'mkdir d; mkdir -p d/e/f; echo rc=$?',
    'rc=1\n',
    "mkdir: cannot create directory 'd/e': Permission denied\n",
    0,
  ],
  [
    [['mkdir', '/d/e/f', 'EACCES']],
    'mkdir -p d/e; mkdir -pv d/e/f/g d/h; echo rc=$?; ls d',
    "mkdir: created directory 'd/h'\nrc=1\ne\nh\n",
    "mkdir: cannot create directory 'd/e/f': Permission denied\n",
    0,
  ],
  [
    [['mkdir', '/d/e', 'EACCES']],
    'mkdir d; mkdir -pv d/e/f; echo rc=$?',
    'rc=1\n',
    "mkdir: cannot create directory 'd/e': Permission denied\n",
    0,
  ],
] as const)('refuses %j for %s as GNU does', async (faults, line, stdout, stderr, status) => {
  const ws = new Workspace({ '/data': new FaultRAM(faults) }, { mode: MountMode.WRITE })
  try {
    await ws.shell('cd /data')
    const io = await ws.shell(line)
    const dec = new TextDecoder()
    expect([dec.decode(io.stdout), dec.decode(io.stderr), io.exitCode]).toEqual([
      stdout,
      stderr,
      status,
    ])
  } finally {
    await ws.close()
  }
})

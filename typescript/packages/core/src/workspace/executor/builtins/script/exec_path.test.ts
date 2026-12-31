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
import { RAMVFS } from '../../../../vfs/ram/ram.ts'
import { MountMode } from '../../../../types.ts'
import { stderrStr, stdoutStr } from '../../../../../tests/workspace/fixtures/workspace_fixture.ts'
import { Workspace } from '../../../workspace/workspace.ts'
import { buildRuntime } from '../../../../runtime/table.ts'
import { SessionProfile } from '../../../../policy/profile.ts'

// Mirrors python/tests/workspace/executor/builtins/script/test_exec_path.py: a
// slash-carrying head word runs the file, bash's loader rule.

function makeWs(): Workspace {
  const root = new RAMVFS()
  const work = new RAMVFS()
  return new Workspace(
    { '/': root, '/work/': work },
    { mode: MountMode.WRITE, machines: [buildRuntime('monty')] },
  )
}

describe('direct path execution', () => {
  it.each([
    ['exec /work/binary', false],
    ['exec /work/missing', false],
    ['exec nosuch_zz', true],
  ])(
    'keeps the EXIT action of a failed %s only for a name it finds no file for',
    async (line, cleanup) => {
      // bash lets go of the shell's actions once it has a file to run, so an
      // exec it then refuses ends the shell without its EXIT action; a name it
      // finds no file for keeps it.
      const ws = makeWs()
      await ws.dispatch('write', '/work/binary', [
        Uint8Array.from('\x7fELF\x02\x01\x01\0binary', (c) => c.charCodeAt(0)),
      ])
      await ws.shell('chmod +x /work/binary')
      const result = await ws.shell(`(trap 'echo CLEANUP' EXIT; ${line}); echo rc=$?`)
      expect(stdoutStr(result).includes('CLEANUP\n')).toBe(cleanup)
    },
  )

  it.each([
    ['exec /work/binary', false],
    ['exec /work/missing', false],
    ['exec /work/plain', false],
    ['exec true', false],
    ['exec nosuch_zz', true],
  ])(
    "gives back a function's caller actions after %s in it only if exec kept them",
    async (line, kept) => {
      // A function holds its caller's ERR and RETURN actions while it runs; an
      // exec in it that let go of the shell's actions, whether its file then
      // ran or not, leaves none to give back, as one outside a function leaves
      // none, while a name it finds no file for keeps them.
      const ws = makeWs()
      await ws.dispatch('write', '/work/binary', [
        Uint8Array.from('\x7fELF\x02\x01\x01\0binary', (c) => c.charCodeAt(0)),
      ])
      await ws.shell("chmod +x /work/binary; printf 'echo hi\\n' > /work/plain")
      const ran = await ws.shell(
        `trap 'echo ERR' ERR; trap 'echo RETURN' RETURN; f() { ${line}; }; f; echo AFTER`,
      )
      expect(stdoutStr(ran)).toBe('')
      const result = await ws.shell('trap -p')
      expect(stdoutStr(result)).toBe(
        kept ? "trap -- 'echo ERR' ERR\ntrap -- 'echo RETURN' RETURN\n" : '',
      )
    },
  )

  it('runs a program named by its path as it writes', async () => {
    // Mirage's own program under /usr/bin writes where the statement does, so
    // `yes` there ends once head has read its line.
    const ws = makeWs()
    const result = await ws.shell('/usr/bin/yes | head -n1; echo "${PIPESTATUS[*]}"')
    expect(stdoutStr(result)).toBe('y\n141 0\n')
  })

  it('runs a script written to a mount', async () => {
    const ws = makeWs()
    await ws.shell("printf 'echo ran\\n' > /work/run.sh; chmod +x /work/run.sh")
    const io = await ws.shell('/work/run.sh')
    expect(io.exitCode).toBe(0)
    expect(stdoutStr(io)).toBe('ran\n')
  })

  // The loader refuses a file with no execute bit before it looks at what
  // it holds, as a PATH search refuses one; chmod lets it run. A process
  // substitution's pipe is no regular file and never runs, and is refused
  // before it is read, so an endless producer ends too.
  it.each([
    ['/work/run.sh', '/work/run.sh'],
    ['cd /work && ./run.sh', './run.sh'],
    ['command /work/run.sh', '/work/run.sh'],
    ['/work/binary', '/work/binary'],
    ['<(echo echo hi)', '/dev/fd/63'],
    ['<(yes)', '/dev/fd/63'],
  ])('refuses `%s` without an execute bit', async (line, named) => {
    const ws = makeWs()
    await ws.shell("printf 'echo ran\\n' > /work/run.sh")
    await ws.dispatch('write', '/work/binary', [Uint8Array.from([0x7f, 0x45, 0x4c, 0x46, 0])])
    const io = await ws.shell(line)
    expect(io.exitCode).toBe(126)
    expect(stdoutStr(io)).toBe('')
    expect(stderrStr(io)).toBe(`bash: line 1: ${named}: Permission denied\n`)
    await ws.shell('chmod +x /work/run.sh')
    expect(stdoutStr(await ws.shell('/work/run.sh'))).toBe('ran\n')
  })

  it('resolves a relative path against the cwd', async () => {
    const ws = makeWs()
    await ws.shell("printf 'echo rel\\n' > /work/run.sh; chmod +x /work/run.sh")
    const io = await ws.shell('cd /work && ./run.sh')
    expect(stdoutStr(io)).toBe('rel\n')
  })

  // EXEC is the interpreters' grant: the shell runs a script itself and
  // checks each of its commands like a typed one, while a python3 shebang
  // hands the file to python3, which checks. Only a run by path needs the
  // execute bit: bash, sh, source and `.` read the file without one.
  it.each([
    ['bash /work/run.sh', false],
    ['sh /work/run.sh', false],
    ['/work/run.sh', true],
    ['cd /work && ./run.sh', true],
    ['source /work/run.sh', false],
    ['. /work/run.sh', false],
  ] as [string, boolean][])('runs `%s` without exec mode', async (line, byPath) => {
    const ws = makeWs()
    await ws.shell("printf 'echo ran\\n' > /work/run.sh")
    await ws.shell("printf '#!/usr/bin/env python3\\nprint(1)\\n' > /work/run.py")
    await ws.shell('chmod +x /work/run.py')
    if (byPath) await ws.shell('chmod +x /work/run.sh')
    expect((await ws.shell('python3 /work/run.py')).exitCode).toBe(126)
    expect((await ws.shell('/work/run.py')).exitCode).toBe(126)
    const io = await ws.shell(line)
    expect(io.exitCode).toBe(0)
    expect(stdoutStr(io)).toBe('ran\n')
  })

  it('honors shebang interpreter options', async () => {
    const ws = makeWs()
    await ws.shell("printf '#!/bin/bash -x\\necho traced\\n' > /work/t.sh; chmod +x /work/t.sh")
    const io = await ws.shell('/work/t.sh')
    expect(stdoutStr(io)).toBe('traced\n')
    expect(stderrStr(io)).toBe('+ echo traced\n')
  })

  it('refuses a pipe with an execute bit', async () => {
    // Only a regular file runs: a process substitution's pipe given an
    // execute bit is still no program.
    const ws = makeWs()
    const io = await ws.shell('f() { chmod 700 "$1"; "$1"; }; f <(echo echo hi)')
    expect(io.exitCode).toBe(126)
    expect(stdoutStr(io)).toBe('')
    expect(stderrStr(io)).toBe('environment: line 1: /dev/fd/63: Permission denied\n')
  })

  it('a missing file is 127', async () => {
    const ws = makeWs()
    const io = await ws.shell('/work/nope.sh')
    expect(io.exitCode).toBe(127)
    expect(stderrStr(io)).toBe('bash: line 1: /work/nope.sh: No such file or directory\n')
  })

  it('a directory is 126', async () => {
    // The loader refuses a directory as EACCES: the shell names it a
    // directory, a program that execs it says the loader's words.
    const ws = makeWs()
    await ws.shell('mkdir -p /work/adir')
    const io = await ws.shell('/work/adir')
    expect(io.exitCode).toBe(126)
    expect(stderrStr(io)).toBe('bash: line 1: /work/adir: Is a directory\n')
    const run = await ws.shell('env /work/adir; echo $?; timeout 5 /work/adir')
    expect(run.exitCode).toBe(126)
    expect(stdoutStr(run)).toBe('126\n')
    expect(stderrStr(run)).toBe(
      "env: '/work/adir': Permission denied\n" +
        "timeout: failed to run command '/work/adir': Permission denied\n",
    )
  })

  it('an unknown interpreter reports command not found', async () => {
    const ws = makeWs()
    await ws.shell("printf '#!/usr/bin/env ruby\\nputs 1\\n' > /work/r.rb; chmod +x /work/r.rb")
    const io = await ws.shell('/work/r.rb')
    expect(io.exitCode).toBe(127)
    expect(stderrStr(io)).toBe('bash: line 1: ruby: command not found\n')
  })

  it('child shell state does not leak', async () => {
    const ws = makeWs()
    await ws.shell("printf 'cd /work\\nexit 3\\n' > /child.sh; chmod +x /child.sh")
    const io = await ws.shell('/child.sh; echo "$?:$(pwd)"')
    expect(stdoutStr(io)).toBe('3:/\n')
  })

  it("consumes env's -S and applies the split interpreter options", async () => {
    // GNU env's -S is how a shebang passes interpreter options; the
    // option must never read as the interpreter itself.
    const ws = makeWs()
    await ws.shell(
      "printf '#!/usr/bin/env -S bash -x\\necho ok\\n' > /work/s.sh; chmod +x /work/s.sh",
    )
    const io = await ws.shell('/work/s.sh')
    expect(stdoutStr(io)).toBe('ok\n')
    expect(stderrStr(io)).toBe('+ echo ok\n')
  })

  it('reads the attached and long -S spellings too', async () => {
    const ws = makeWs()
    await ws.shell("printf '#!/usr/bin/env -Sbash -x\\necho a\\n' > /work/a.sh")
    await ws.shell("printf '#!/usr/bin/env --split-string=bash -x\\necho b\\n' > /work/b.sh")
    await ws.shell('chmod +x /work/a.sh /work/b.sh')
    const a = await ws.shell('/work/a.sh')
    expect(stdoutStr(a)).toBe('a\n')
    expect(stderrStr(a)).toBe('+ echo a\n')
    const b = await ws.shell('/work/b.sh')
    expect(stdoutStr(b)).toBe('b\n')
    expect(stderrStr(b)).toBe('+ echo b\n')
  })

  it('a hide sees the executed file', async () => {
    // The executed file lives in argv[0], not the operands, so a hide
    // must reach it there or direct execution would run a hidden script.
    // The script is seeded through a workspace without the hide, sharing
    // the same VFS.
    const prod = new RAMVFS()
    const seed = new Workspace({ '/data/': prod }, { mode: MountMode.WRITE })
    await seed.shell('mkdir -p /data/prod')
    await seed.shell("printf 'echo leaked\\n' > /data/prod/run.sh")
    await seed.shell("printf 'echo fine\\n' > /data/ok.sh")
    const root = new RAMVFS()
    const ws = new Workspace(
      { '/': root, '/data/': prod },
      {
        mode: MountMode.WRITE,
        profiles: {
          default: SessionProfile({ paths: { hide: ['/data/prod/run.sh'] } }),
        },
      },
    )
    for (const line of ['/data/prod/run.sh', 'cd /data/prod && ./run.sh']) {
      const result = await ws.shell(line)
      expect(result.exitCode).toBe(127)
      expect(stderrStr(result)).toContain('No such file or directory')
      expect(stdoutStr(result)).toBe('')
    }
    await ws.shell('chmod +x /data/ok.sh')
    const outside = await ws.shell('/data/ok.sh')
    expect(outside.exitCode).toBe(0)
    expect(stdoutStr(outside)).toBe('fine\n')
  })
})

it('virtual programs need only their own permission, including through links', async () => {
  const ws = makeWs()
  try {
    await ws.shell('ln -s /usr/bin/echo /work/say')
    ws.createSession('narrow', {
      profile: SessionProfile({ commands: { '*': 'deny', echo: 'allow' } }),
    })
    for (const path of ['/usr/bin/echo', '/usr/bin/../bin/echo', '/work/say']) {
      const io = await ws.shell(`${path} 'two words'`, { sessionId: 'narrow' })
      expect(io.exitCode).toBe(0)
      expect(stdoutStr(io)).toBe('two words\n')
    }
    const io = await ws.shell('/usr/bin/cat /work/say', { sessionId: 'narrow' })
    expect(io.exitCode).toBe(126)
  } finally {
    await ws.close()
  }
})

it('virtual programs still check the target command policy', async () => {
  const ws = makeWs()
  try {
    ws.createSession('narrow', {
      profile: SessionProfile({
        commands: { '*': 'deny', echo: { '*': 'allow', operands: { blocked: 'deny' } } },
      }),
    })
    const io = await ws.shell('/usr/bin/echo blocked', { sessionId: 'narrow' })
    expect(io.exitCode).toBe(126)
    expect(stdoutStr(io)).toBe('')
  } finally {
    await ws.close()
  }
})

it('virtual programs skip functions and preserve caller aliases', async () => {
  const ws = makeWs()
  try {
    await ws.shell("cat() { echo shadow; }; alias cat='echo alias'; shopt -s expand_aliases")
    const io = await ws.shell('/usr/bin/cat /usr/bin/echo')
    expect(io.exitCode).toBe(0)
    expect(stdoutStr(io)).toContain('command echo')
    expect(stdoutStr(await ws.shell('cat'))).toBe('alias\n')
  } finally {
    await ws.close()
  }
})

it.each([
  '\x7fELFbinary',
  '\x7fELF\x02\x01\x01\0binary',
  'echo BAD\0data\n',
  'MZ\0exe',
  '\xcf\xfa\xed\xfe\0mach',
])('refuses binary bytes before parsing: %j', async (data) => {
  for (const command of [
    '/work/binary',
    'command /work/binary',
    'env /work/binary',
    'exec /work/binary',
    'exec -c /work/binary',
    'bash /work/binary',
    'sh /work/binary',
  ]) {
    const ws = makeWs()
    await ws.dispatch('write', '/work/binary', [Uint8Array.from(data, (c) => c.charCodeAt(0))])
    await ws.shell('chmod +x /work/binary')
    const result = await ws.shell(command)
    expect(result.exitCode).toBe(126)
    expect(stdoutStr(result)).toBe('')
    const message = /^(bash|sh) /.test(command)
      ? '/work/binary: /work/binary: cannot execute binary file\n'
      : '/work/binary: cannot execute binary file: Exec format error\n'
    expect(stderrStr(result)).toBe(
      // bash's exec says it twice, the second time with the errno it is
      // left with, which only -c leaves as the loader's.
      command.startsWith('exec ')
        ? `bash: line 1: ${message}bash: line 1: /work/binary: ${
            command.includes(' -c ') ? 'Exec format error' : 'Success'
          }\n`
        : /^(bash|sh|env) /.test(command)
          ? message
          : `bash: line 1: ${message}`,
    )
    expect(stdoutStr(await ws.shell('echo alive'))).toBe('alive\n')
  }
})

it.each([
  ['echo caf\xe9\n', '/work/text', 'caf\xe9\n'],
  ['echo BEFORE\necho AFTER\0junk\n', '/work/text', 'BEFORE\nAFTER\0junk\n'],
  ['echo BEFORE\0junk\n', 'source /work/text', 'BEFORE\0junk\n'],
])('keeps shell text rules: %j', async (data, command, expected) => {
  const ws = makeWs()
  await ws.dispatch('write', '/work/text', [Uint8Array.from(data, (c) => c.charCodeAt(0))])
  await ws.shell('chmod +x /work/text')
  const result = await ws.shell(command)
  expect(result.exitCode).toBe(0)
  expect(result.stdout).toEqual(Uint8Array.from(expected, (c) => c.charCodeAt(0)))
})

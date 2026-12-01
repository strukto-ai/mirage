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
import { MountMode } from '../../../../types.ts'
import { RAMVFS } from '../../../../vfs/ram/ram.ts'
import { Workspace } from '../../../workspace/workspace.ts'
import { parseBashArgs } from './bash.ts'
import type { BashArgs } from './types.ts'

describe('parseBashArgs', () => {
  it('ends option parsing at a script file operand', () => {
    const parsed = parseBashArgs(['run.sh', '-x', 'a'])
    expect(parsed.path).toBe('run.sh')
    expect(parsed.argv).toEqual(['-x', 'a'])
    expect(parsed.settings).toEqual([])
  })

  it('takes a flag-shaped file after --', () => {
    const parsed = parseBashArgs(['--', '-weird.sh', 'a'])
    expect(parsed.path).toBe('-weird.sh')
    expect(parsed.argv).toEqual(['a'])
  })

  it('ends option parsing at a single dash', () => {
    expect(parseBashArgs(['-', 'run.sh']).path).toBe('run.sh')
  })

  it('keeps set options from a cluster ending in c', () => {
    const parsed = parseBashArgs(['-xc', 'echo hi', 'name', 'a'])
    expect(parsed.script).toBe('echo hi')
    expect(parsed.argv).toEqual(['name', 'a'])
    expect(parsed.settings).toEqual([['xtrace', true]])
  })

  it('maps set flags to shell options', () => {
    const parsed = parseBashArgs(['-eux', 'run.sh'])
    expect(parsed.path).toBe('run.sh')
    expect(parsed.settings).toEqual([
      ['errexit', true],
      ['nounset', true],
      ['xtrace', true],
    ])
  })

  it('lets the last sign win within one invocation', () => {
    const parsed = parseBashArgs(['-e', '+e', 'run.sh'])
    expect(parsed.settings).toEqual([
      ['errexit', true],
      ['errexit', false],
    ])
  })

  it('keeps every operand positional under -s', () => {
    const parsed = parseBashArgs(['-s', 'A', 'B'])
    expect(parsed.path).toBeNull()
    expect(parsed.script).toBeNull()
    expect(parsed.argv).toEqual(['A', 'B'])
  })

  it('applies -o and its value', () => {
    const parsed = parseBashArgs(['-o', 'pipefail', 'run.sh'])
    expect(parsed.path).toBe('run.sh')
    expect(parsed.settings).toEqual([['pipefail', true]])
  })

  describe.each(['--rcfile', '--init-file'])('%s', (option) => {
    it.each(['rc', '', '--version', '--help'])('consumes its value %j', (value) => {
      const parsed = parseBashArgs([option, value, 'run.sh'])
      expect(parsed.path).toBe('run.sh')
      expect(parsed.help || parsed.version).toBe(false)
    })
  })

  it('reports an unsupported short option', () => {
    expect(parseBashArgs(['-Z']).invalid).toBe('-Z')
  })

  it('reports an unsupported long option', () => {
    expect(parseBashArgs(['--nosuch', 'run.sh']).invalid).toBe('--nosuch')
  })

  it('reports -c with no value', () => {
    expect(parseBashArgs(['-c']).needsValue).toBe('-c')
  })

  // bash 5.2.37 on debian:stable-slim: -c's program is the first word that
  // is not an option, so options may follow -c.
  it.each<[string[], [string, boolean][]]>([
    [['-c', '-x', 'echo hi', 'A', 'B'], [['xtrace', true]]],
    [
      ['-c', '-e', '+x', 'echo hi', 'A', 'B'],
      [
        ['errexit', true],
        ['xtrace', false],
      ],
    ],
    [['-c', '-o', 'pipefail', 'echo hi', 'A', 'B'], [['pipefail', true]]],
    [['-c', '-l', 'echo hi', 'A', 'B'], []],
    [['-c', '--', 'echo hi', 'A', 'B'], []],
    [['-c', '-', 'echo hi', 'A', 'B'], []],
    [['-c', '-x', '--', 'echo hi', 'A', 'B'], [['xtrace', true]]],
    [
      ['-cx', '-e', 'echo hi', 'A', 'B'],
      [
        ['xtrace', true],
        ['errexit', true],
      ],
    ],
  ])('reads options after -c before its program: %j', (args, settings) => {
    const parsed = parseBashArgs(args)
    expect(parsed.script).toBe('echo hi')
    expect(parsed.argv).toEqual(['A', 'B'])
    expect(parsed.settings).toEqual(settings)
  })

  it.each([[['-c', '--', '-x']], [['-c', '-', '-x']]])(
    'takes a dash program after the end of options: %j',
    (args) => {
      const parsed = parseBashArgs(args)
      expect(parsed.script).toBe('-x')
      expect(parsed.argv).toEqual([])
    },
  )

  it.each([[['-c', '-x']], [['-c', '--']], [['-c', '-e', '-']]])(
    'needs a program after -c and its options: %j',
    (args) => {
      expect(parseBashArgs(args).needsValue).toBe('-c')
    },
  )

  it.each<[string[], string]>([
    [['-c', '--norc', 'echo hi'], '--'],
    [['-c', '-q', 'echo hi'], '-q'],
    [['-c', '-O', 'extglob', 'echo hi'], '-O'],
  ])('refuses after -c what bash refuses: %j', (args, invalid) => {
    expect(parseBashArgs(args).invalid).toBe(invalid)
  })

  it.each<[string[], string]>([
    [['-o', 'nosuch', '-c', 'echo hi'], 'nosuch'],
    [['+o', 'nosuch', '-c', 'echo hi'], 'nosuch'],
    [['-c', '-o', 'nosuch'], 'nosuch'],
    [['-o', 'nosuch', '-q', '-c', ':'], 'nosuch'],
    [['-o', 'pipefail', '-o', 'NOUNSET', '-c', ':'], 'NOUNSET'],
    [['-o', 'nosuch'], 'nosuch'],
  ])('refuses an unknown option name: %j', (args, name) => {
    expect(parseBashArgs(args).invalidName).toBe(name)
  })

  it('refuses an earlier bad option before an unknown name', () => {
    const parsed = parseBashArgs(['-q', '-o', 'nosuch', '-c', ':'])
    expect([parsed.invalid, parsed.invalidName]).toEqual(['-q', null])
  })

  // bash 5.2.37 on debian:stable-slim: long options lead, then short.
  it.each([
    [['--version', '--help'], 'help', true],
    [
      ['--posix', '--verbose', '-c', ':'],
      'settings',
      [
        ['posix', true],
        ['verbose', true],
      ],
    ],
  ] as [string[], keyof BashArgs, unknown][])(
    'reads %j long options first',
    (args, field, expected) => {
      expect(parseBashArgs(args)[field]).toEqual(expected)
    },
  )
})

// bash reads the script from its own input when the operand names it
// (/dev/stdin, /dev/fd/0), a here-string or a pipe alike; a bare name is
// looked up on PATH first, so `. stdin` in /dev reads a PATH file of that
// name and the input only where PATH holds none.
describe('a script read from /dev/stdin', () => {
  it('runs for source, . and bash', async () => {
    const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
    await ws.shell("mkdir /data/scripts && echo 'echo from-scripts' > /data/scripts/stdin")
    const io = await ws.shell(
      ". /dev/stdin S1 <<< 'echo \"s=$1 $#\"'; . /dev/fd/0 <<< 'echo fd';" +
        " echo 'echo piped' | . /dev/stdin; echo 'echo b' | bash /dev/stdin;" +
        " cd /dev && echo 'echo from-input' | (PATH=/data/scripts; . stdin);" +
        " echo 'echo from-input' | (PATH=/nowhere; . stdin)",
    )
    expect([io.exitCode, io.stdoutText, io.stderrText]).toEqual([
      0,
      's=S1 1\nfd\npiped\nb\nfrom-scripts\nfrom-input\n',
      '',
    ])
    await ws.close()
  })
})

// bash's reader of a file or its input runs the EXIT action where `exit`
// stands, its redirection still in place, where `-c`, `eval`, a substitution
// and a trap action undo the redirection first (bash 5.2.37 on
// debian:stable-slim).
describe("a script shell's exit", () => {
  it('keeps its redirect for the EXIT action', async () => {
    const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
    const io = await ws.shell(
      'printf \'trap "echo file" EXIT\\nexit 6 > /data/o\\n\' | bash;' +
        ' echo "rc=$? [$(cat /data/o)]";' +
        ' bash -c \'trap "echo c" EXIT; exit 4 > /data/o\'; echo "[$(cat /data/o)]";' +
        ' printf \'trap "echo cleanup" EXIT\\ntrap "exit 5 > /data/q" ERR' +
        '\\nfalse\\necho after\\n\' | bash; echo "rc=$? [$(cat /data/q)]"',
    )
    expect([io.stdoutText, io.exitCode]).toEqual(['rc=6 [file]\nc\n[]\ncleanup\nrc=5 []\n', 0])
    await ws.close()
  })
})

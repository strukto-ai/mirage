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
import { SharedInput } from '../../../../io/async_line_iterator.ts'
import { IOResult } from '../../../../io/types.ts'
import { MountMode } from '../../../../types.ts'
import type { PolicyDecision } from '../../../../types.ts'
import { RAMVFS } from '../../../../vfs/ram/ram.ts'
import { SessionState } from '../../../session/session.ts'
import { Workspace } from '../../../workspace/workspace.ts'
import { parseBashArgs } from './bash.ts'
import { runInput } from './script.ts'
import type { BashArgs } from './types.ts'
import { FaultRAM } from '../../../../test-utils.ts'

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

async function readScript(script: string, line: string): Promise<[string, string, number]> {
  const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
  await ws.shell(`cat > /data/s <<'EOF'\n${script}EOF`)
  const io = await ws.shell(line)
  const result: [string, string, number] = [io.stdoutText, io.stderrText, io.exitCode]
  await ws.close()
  return result
}

// bash's reader takes a command at a time off its input (bash 5.2.37 on
// debian:stable-slim). Mirrors Python's test_a_script_on_stdin_* tests.
describe('a script on stdin', () => {
  it('shares its input with what it runs', async () => {
    // `read` and `cat` in the script take the lines after them, from a file
    // or a pipe alike.
    const script = 'read x\nhello\necho "got $x"\ncat\nrest one\nrest two\n'
    const line = 'bash < /data/s; echo "rc=$?"; cat /data/s | bash; echo "rc=$?"'
    expect(await readScript(script, line)).toEqual([
      'got hello\nrest one\nrest two\nrc=0\n'.repeat(2),
      '',
      0,
    ])
  })

  it('runs up to the line it cannot parse', async () => {
    // The commands before a syntax error run, then the refusal ends the shell
    // with 2 and its EXIT action runs; on stdin the diagnostic is the shell's
    // own (`bash: line 3:`), from a file the file's.
    const script = "trap 'echo bye $?' EXIT\necho a\nfi\necho b\n"
    const line =
      'cat /data/s | bash; echo "rc=$?"; bash /data/s; echo "rc=$?";' +
      ' printf \'echo a\\nif true; then\\n\' | bash; echo "rc=$?"'
    expect(await readScript(script, line)).toEqual([
      'a\nbye 2\nrc=2\na\nbye 2\nrc=2\na\nrc=2\n',
      "bash: line 3: syntax error near unexpected token `fi'\n" +
        "bash: line 3: `fi'\n" +
        "/data/s: line 3: syntax error near unexpected token `fi'\n" +
        "/data/s: line 3: `fi'\n" +
        'bash: line 3: syntax error: unexpected end of file\n',
      0,
    ])
  })

  it('stops reading once it exits', async () => {
    // `set -e` and an `exit` in a function end the reader there: the lines
    // after are never read.
    const script = "trap 'echo bye $?' EXIT\nset -e\nfalse\necho b\n"
    const line =
      'cat /data/s | bash; echo "rc=$?";' +
      ' printf \'f() { exit 5; }\\nf\\necho b\\n\' | bash; echo "rc=$?"'
    expect(await readScript(script, line)).toEqual(['bye 1\nrc=1\nrc=5\n', '', 0])
  })

  it('keeps the status across a blank or comment line', async () => {
    const line =
      'printf \'false\\n\\n\' | bash; echo "rc=$?";' +
      ' printf \'false\\n# c\\necho $?\\n\' | bash; echo "rc=$?"'
    expect(await readScript('', line)).toEqual(['rc=1\n1\nrc=0\n', '', 0])
  })

  it('numbers its lines and reads heredocs on', async () => {
    // Each command keeps its row in the script; an alias defined on one line
    // expands on the next, and a heredoc a substitution closes on still reads
    // its body from the lines after it.
    const script =
      'shopt -s expand_aliases\nalias say=echo\nsay "line $LINENO"\n' +
      'x=$(cat <<END)\nbody\nEND\nsay "x=$x"\n' +
      'f() {\n  echo "in $LINENO"\n}\nf\n'
    expect(await readScript(script, 'bash < /data/s; echo "rc=$?"')).toEqual([
      'line 3\nx=body\nin 9\nrc=0\n',
      'bash: line 4: warning: command substitution: 1 unterminated here-document\n',
      0,
    ])
  })

  it('reads a long heredoc body to its end', async () => {
    // Inside a body only a line that could end it is parsed again: a
    // 3000-line `<<-` body still ends at its tab-led delimiter, a delimiter a
    // line continuation splits (`EN\` then `D`) ends an unquoted body, and
    // the `read` after takes the line after that.
    const script =
      `cat <<-E | wc -l\n${'\tline\n'.repeat(3000)}\tE\n` +
      'cat <<END\nbody\nEN\\\nD\n' +
      'read y\nnext\necho "y=$y"\n'
    expect(await readScript(script, 'bash < /data/s; echo "rc=$?"')).toEqual([
      '3000\nbody\ny=next\nrc=0\n',
      '',
      0,
    ])
  })
})

describe('runInput', () => {
  it('keeps the latest refusal, as a -c string does', async () => {
    // A refused command's decision rides the shell's result past the commands
    // after it, as merging a `-c` string's results keeps it. Mirrors Python's
    // test_run_input_keeps_the_latest_refusal_as_a_c_string_does.
    const session = new SessionState({ sessionId: 's' })
    const refusal: PolicyDecision = {
      kind: 'deny',
      reason: 'rm is off',
      policy: 'NoRm',
      askId: null,
    }
    const ran: string[] = []
    const execute = (text: string): Promise<IOResult> => {
      ran.push(text)
      return Promise.resolve(
        text.startsWith('rm') ? new IOResult({ exitCode: 126, decision: refusal }) : new IOResult(),
      )
    }
    const source = new SharedInput(new TextEncoder().encode('rm x\necho ok\n'))
    const io = await runInput(execute, session, source)
    expect([ran, io.exitCode, io.decision]).toEqual([['rm x\n', 'echo ok\n'], 0, refusal])
  })
})

// Outputs from GNU bash 5.2 (debian:stable-slim) run as an unprivileged
// user, each line in a fresh directory after a chmod that makes its
// refusals; here the mount refuses the same calls instead. Mirrors test_bash.py.
it.each([
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; bash f; echo rc=$?",
    'rc=126\n',
    'bash: f: Permission denied\n',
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

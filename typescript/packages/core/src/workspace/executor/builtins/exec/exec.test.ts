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

import { describe, expect, it, vi } from 'vitest'
import { IOResult, materialize, type ByteSource } from '../../../../io/types.ts'
import type { DispatchFn } from '../../../../runtime/types.ts'
import { Channel, JobConsole, JobOutput } from '../../../../shell/console/index.ts'
import { FileDescription, Recorder } from '../../../../shell/descriptors.ts'
import { ExitSignal } from '../../../../shell/errors.ts'
import { MountMode, PathSpec } from '../../../../types.ts'
import { RAMVFS } from '../../../../vfs/ram/ram.ts'
import type { ExecuteFn } from '../../../expand/types.ts'
import { MountRegistry } from '../../../mount/registry.ts'
import { SessionState } from '../../../session/session.ts'
import { Workspace } from '../../../workspace/workspace.ts'
import { land, recordJobs, statementOutput, StatementRecorder } from '../../statement.ts'
import { handleExecCommand, landLate } from './exec.ts'

describe('exec cmd streams', () => {
  it.each([
    ['exec yes | head -n1; echo "${PIPESTATUS[@]}"', 'y\n141 0\n'],
    ['( exec yes ) | head -n1; echo "${PIPESTATUS[@]}"', 'y\n141 0\n'],
    ['{ exec yes; } | head -n1; echo "${PIPESTATUS[@]}"', 'y\n141 0\n'],
    ['f() { exec yes; }; f | head -n2', 'y\ny\n'],
    ["exec sh -c 'echo a >> /data/ran; yes' | head -n1; cat /data/ran", 'y\na\n'],
  ])('%s', async (command, stdout) => {
    // The program writes where the statement writes as it runs, so a
    // reader that stops early stops it (bash 5.2 on debian:stable-slim:
    // `exec yes | head -n1` is `y` and `141 0`).
    const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
    try {
      const r = await ws.shell(command)
      expect([r.stdoutText, r.exitCode]).toEqual([stdout, 0])
    } finally {
      await ws.close()
    }
  })

  it('hands on returned output unread', async () => {
    // With nowhere to write, what the program returned rides the signal as
    // it is, for the boundary the signal reaches to read.
    const registry = new MountRegistry({}, MountMode.WRITE)
    const session = new SessionState({ sessionId: 's' })
    const seen: (JobConsole | undefined)[] = []
    async function* returned(): AsyncGenerator<Uint8Array> {
      yield await Promise.resolve(new TextEncoder().encode('out\n'))
    }
    const stream = returned()
    const executeFn: ExecuteFn = (_line, opts) => {
      seen.push(opts.sink)
      return Promise.resolve(
        new IOResult({ stdout: stream, stderr: new TextEncoder().encode('err\n'), exitCode: 3 }),
      )
    }
    const raised: unknown = await handleExecCommand(
      ['echo', 'x'],
      session,
      executeFn,
      registry,
    ).catch((thrown: unknown) => thrown)
    expect(raised).toBeInstanceOf(ExitSignal)
    const sig = raised as ExitSignal
    expect(seen).toEqual([undefined])
    expect(sig.stdout).toBe(stream)
    expect([sig.exitCode, new TextDecoder().decode(sig.stderr)]).toEqual([3, 'err\n'])
    expect(new TextDecoder().decode(await materialize(sig.stdout))).toBe('out\n')
    const sink = new JobConsole()
    await handleExecCommand(['echo', 'x'], session, executeFn, registry, null, sink).catch(
      (thrown: unknown) => thrown,
    )
    expect(seen.at(-1)).toBe(sink)
  })
})

// Outputs from bash 5.2 and GNU coreutils 9.7 (debian:stable-slim).
it.each([
  ["printf abc > f; exec < f; stat -c '%F %s' -", 'regular file 3\n', '', 0],
  ['printf abc > f; exec < f; wc -c', '3\n', '', 0],
  ["printf abc > f; exec 3< f; stat -c '%F %s' - <&3", 'regular file 3\n', '', 0],
  ['mkdir d; exec < d; stat -c %F -', 'directory\n', '', 0],
  ['printf abc | { exec 3<&0; stat -c %F - <&3; }', 'fifo\n', '', 0],
  ['printf abc > f; exec < f; test -f /dev/stdin; echo rc=$?', 'rc=0\n', '', 0],
  ["mkdir -m 700 d; exec < d; stat -c '%F %a' -", 'directory 700\n', '', 0],
  [
    'printf abc > f; exec < f; mv f saved; mkdir f; stat -c %F -; test -f /dev/stdin; echo rc=$?; cat',
    'regular file\nrc=0\nabc',
    '',
    0,
  ],
  [
    "printf abc > f; exec < f; rm f; stat -c '%F %s' -; test -f /dev/stdin; echo rc=$?",
    'regular file 3\nrc=0\n',
    '',
    0,
  ],
  [
    "printf abc > f; exec 3< f; mv f g; printf xyzw > f; stat -c '%F %s' - <&3",
    'regular file 3\n',
    '',
    0,
  ],
  ['printf abc > f; touch other; exec < f; rm other; printf def >> f; stat -c %s -', '6\n', '', 0],
  [
    'printf abc > f; exec 3< f; mv f saved; printf def >> saved; stat -c %s - <&3; rm saved; stat -c %s - <&3',
    '6\n6\n',
    '',
    0,
  ],
  [
    "printf abc > f; touch other; exec < f; mv other elsewhere; printf def >> f; chmod 600 f; stat -c '%s %a' -",
    '6 600\n',
    '',
    0,
  ],
])('%s gives the shell what the redirect opened', async (line, stdout, stderr, status) => {
  const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
  try {
    await ws.shell('cd /data')
    const io = await ws.shell(line)
    expect([io.stdoutText, io.stderrText, io.exitCode]).toEqual([stdout, stderr, status])
  } finally {
    await ws.close()
  }
})

const encode = (text: string): Uint8Array => new TextEncoder().encode(text)
const text = async (data: ByteSource | null): Promise<string> =>
  new TextDecoder().decode(await materialize(data))
const noDispatch: DispatchFn = () => {
  throw new Error('dispatch should not have been called')
}

describe('landLate', () => {
  it('skips job output holds when statements have no late output', async () => {
    const session = new SessionState({ sessionId: 't' })
    const jobs = session.tty.jobs
    const hold = vi.spyOn(jobs, 'holdUntil')
    const merged = new IOResult()
    for (let i = 0; i < 32; i++) {
      const recorder = new StatementRecorder(session, null, null, noDispatch)
      const leave = recordJobs(session, recorder)
      await landLate(recorder, leave, [], merged)
    }
    expect(jobs.recorder).toBeNull()
    expect(hold).not.toHaveBeenCalled()
  })

  it('lands a job write made before its statement landed after the statement', async () => {
    // A job that writes after the statement's output was taken but before it
    // landed lands after it; one that writes once the recording ended goes
    // straight on to the shell.
    const session = new SessionState({ sessionId: 't' })
    const shell = new Recorder()
    const jobs = new JobOutput(shell)
    session.jobOutput = jobs
    const recorder = new StatementRecorder(session, null, null, noDispatch)
    const leave = recordJobs(session, recorder)
    await jobs.emit(Channel.STDOUT, encode('statement\n'))
    const written = await statementOutput(recorder, null, new IOResult())
    await jobs.emit(Channel.STDOUT, encode('late\n'))
    const landed: (ByteSource | null)[] = []
    const merged = await land(written, null, landed, new IOResult())
    await landLate(recorder, leave, landed, merged)
    await jobs.emit(Channel.STDOUT, encode('after\n'))
    expect(await Promise.all(landed.map(text))).toEqual(['statement\n', 'late\n'])
    expect(await Promise.all((await shell.take()).map(([, data]) => text(data)))).toEqual([
      'after\n',
    ])
  })

  it('keeps what a job writes while its statement lands behind it', async () => {
    // What a job writes while the file an exec moved stdout to takes what came
    // before goes in after it; once the recording ended, the job writes where
    // the shell's jobs do.
    const events: [string, string][] = []
    const dispatch: DispatchFn = async (op, _path, args) => {
      if (op === 'stat') throw Object.assign(new Error('missing'), { code: 'ENOENT' })
      const written = await text((args?.[0] ?? null) as ByteSource | null)
      await Promise.resolve()
      events.push(['file', written])
      return [null, new IOResult()]
    }
    class Shell extends JobConsole {
      override emit(_channel: Channel, data: Uint8Array): Promise<void> {
        events.push(['shell', new TextDecoder().decode(data)])
        return Promise.resolve()
      }
    }
    const session = new SessionState({ sessionId: 't' })
    const jobs = new JobOutput(new Shell())
    session.jobOutput = jobs
    const file = new FileDescription(PathSpec.fromStrPath('/data/f'), true)
    session.execStdout = '/data/f'
    session.descriptors.set(1, { identity: '/data/f', append: true, source: null, file })
    const recorder = new StatementRecorder(session, new Shell(), null, dispatch)
    const leave = recordJobs(session, recorder)
    await jobs.emit(Channel.STDOUT, encode('a\n'))
    await jobs.emit(Channel.STDOUT, encode('b\n'))
    const landing = landLate(recorder, leave, [], new IOResult())
    const late = jobs.emit(Channel.STDOUT, encode('c\n'))
    await landing
    await late
    await jobs.emit(Channel.STDOUT, encode('d\n'))
    expect(events).toEqual([
      ['file', 'a\nb\n'],
      ['file', 'c\n'],
      ['shell', 'd\n'],
    ])
  })
})

it('lets go of the file an exec opened when the line is cancelled', async () => {
  const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
  const stop = new AbortController()
  try {
    await ws.shell('cd /data; exec 3> f; exec >&3')
    const line = ws.shell('{ echo a; touch up; sleep 100; }', { signal: stop.signal })
    await vi.waitFor(async () => {
      expect(await ws.vfs.exists('/data/up')).toBe(true)
    })
    stop.abort()
    await expect(line).rejects.toThrow()
    await ws.shell('echo b >&3')
    expect(new TextDecoder().decode(await ws.vfs.read('/data/f'))).toMatch(/b\n$/)
  } finally {
    await ws.close()
  }
})

// Outputs from bash 5.2 (debian:stable-slim); mirrors python's test_exec_moves_only_the_shell_that_runs_it.
describe('what an exec moves stays with the shell that runs it', () => {
  it.each<[string, string, string, number]>([
    [
      'exec 3>&1 > f; n=$(echo a); echo "n=$n"; ( echo b ) | tr a-z A-Z; bash -c \'echo c\' | cat; exec >&3; cat f',
      'n=a\nB\nc\n',
      '',
      0,
    ],
    [
      'exec 3>&1 > f; read r < <(echo a); mapfile -t m < <(echo b); echo "$r ${m[0]}"; cat <(echo c); eval \'echo d\' | cat; exec >&3; cat f',
      'a b\nc\nd\n',
      '',
      0,
    ],
    [
      'exec 2>&1; x=$(ls /missing); echo "x=$x"; ls /missing | cat > /dev/null',
      "ls: cannot access '/missing': No such file or directory\nx=\nls: cannot access '/missing': No such file or directory\n",
      '',
      0,
    ],
    [
      'exec 3>&2 2> f; x=$(ls /missing); ( ls /missing2 ) | cat; exec 2>&3; cat f',
      "ls: cannot access '/missing': No such file or directory\nls: cannot access '/missing2': No such file or directory\n",
      '',
      0,
    ],
    [
      "{ exec > f; echo a; ls /missing; } 2>&1 | sed 's/^/P:/'; cat f",
      "P:ls: cannot access '/missing': No such file or directory\na\n",
      '',
      0,
    ],
    ["f() { exec > f; echo a; }; f | sed 's/^/P:/'; cat f", 'a\n', '', 0],
    ["while true; do exec > f; echo a; break; done | sed 's/^/P:/'; cat f", 'a\n', '', 0],
    [
      "{ exec 3>&1 > f; echo a; echo b >&3; exec >&3 3>&-; echo c; } | sed 's/^/P:/'; cat f",
      'P:b\nP:c\na\n',
      '',
      0,
    ],
    ["{ exec >&2; echo a; } | sed 's/^/P:/'", '', 'a\n', 0],
    ["( trap 'echo bye' EXIT; exec > f; echo a ) | sed 's/^/P:/'; cat f", 'a\nbye\n', '', 0],
    [
      'exec 3>&1 > f; { echo a; ( echo b ); echo c | cat; echo d; }; exec >&3; cat f',
      'a\nb\nc\nd\n',
      '',
      0,
    ],
    ['exec 3>&1 > f 4>&1; { echo a; echo b >&4; echo c; }; exec >&3; cat f', 'a\nb\nc\n', '', 0],
    ['for i in 1 2 3; do exec > f; echo $i; done; cat f >&2', '', '3\n', 0],
    ['exec 3>&1 > f; { echo a >&2; echo b; } 2>&1; exec >&3; cat f', 'a\nb\n', '', 0],
    ['{ exec > f; echo a >&2; echo b; } 2>&1; cat f >&2', 'a\n', 'b\n', 0],
    ['{ exec > g; echo a; echo b >&2; } > f 2>&1; cat f; echo -; cat g', 'b\n-\na\n', '', 0],
    ['exec 5>&1 > f; { exec >&5; echo a; } 2> g; echo b; cat f', 'a\nb\n', '', 0],
    [
      'exec 5>&1 > f; ( exec >&5; echo a; ( echo b ); echo c | cat ); echo d; exec >&5; cat f',
      'a\nb\nc\nd\n',
      '',
      0,
    ],
    [
      'exec 5>&1 > f; { { exec >&5; echo a; } 2> g; echo b; } 2> h; echo c; cat f',
      'a\nb\nc\n',
      '',
      0,
    ],
    [
      'exec 5>&1 > f; { exec >&5; echo a; exec > g; echo b; } 2> h; echo c; exec >&5; cat f; echo -; cat g',
      'a\n-\nb\nc\n',
      '',
      0,
    ],
    ['( exec 2> f; echo ${unset?no value} ); cat f', 'bash: line 1: unset: no value\n', '', 0],
    ['( exec > f; { echo a; exit 3; } ); echo $?; cat f', '3\na\n', '', 0],
    [
      'exec 3>&2 2> f; { exec 2> g < /missing; } 2> h; echo a >&2; exec 2>&3; cat f; echo -; cat g; echo -; cat h',
      'a\n-\nbash: line 1: /missing: No such file or directory\n-\n',
      '',
      0,
    ],
    [
      '{ exec 3>&1; echo a >&3; } 1>&-; echo b',
      'b\n',
      'bash: line 1: 1: Bad file descriptor\nbash: line 1: 3: Bad file descriptor\n',
      0,
    ],
    ["bash -c 'exec 3>&1 > f; echo a; echo b >&3' | sed 's/^/P:/'; cat f", 'P:b\na\n', '', 0],
    [
      "printf 'exec 3>&1 > f\\necho a\\necho b >&3\\n' > s; { . ./s; echo c; } | sed 's/^/P:/'; cat f",
      'P:b\na\nc\n',
      '',
      0,
    ],
    [
      "exec 3>&1 > f; { echo a; eval 'echo b; echo c >&2' 2>&1; echo d; }; exec >&3; cat f",
      'a\nb\nc\nd\n',
      '',
      0,
    ],
    [
      "exec 3>&1 > f; for i in 1 2; do echo $i; eval 'echo x$i'; done; exec >&3; cat f",
      '1\nx1\n2\nx2\n',
      '',
      0,
    ],
    [
      "exec 3>&1 > f; trap 'echo e' ERR; { echo a; false; echo b; }; exec >&3; cat f",
      'a\ne\nb\n',
      '',
      0,
    ],
    [
      "printf 'x\\n' > f; { exec 1< f; echo hi; echo rc=$? >&2; } 1>&-",
      '',
      'bash: line 1: echo: write error: Bad file descriptor\nrc=1\n',
      0,
    ],
    [
      'printf \'x\\n\' > f; exec 5>&1; { exec 1< f; read l <&1; echo "$l" >&5; } 1>&-',
      'x\n',
      '',
      0,
    ],
    [
      "printf 'x\\n' > f; exec 1< f; ( echo hi; echo rc=$? >&2 )",
      '',
      'bash: line 1: echo: write error: Bad file descriptor\nrc=1\n',
      0,
    ],
    [
      '{ exec 1>&0; echo hi; echo rc=$? >&2; } 1>&-',
      '',
      'bash: line 1: echo: write error: Bad file descriptor\nrc=1\n',
      0,
    ],
    [
      'exec 5>&1; { exec 1>&0; echo hi; echo rc=$? >&5; } 1>&- 2>&5',
      'bash: line 1: echo: write error: Bad file descriptor\nrc=1\n',
      '',
      0,
    ],
    ['{ exec 2>&-; echo hi >&2; echo rc=$?; } 2>&-', 'rc=1\n', '', 0],
  ])(
    '%s',
    async (line, stdout, stderr, status) => {
      const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
      try {
        await ws.shell('cd /data')
        const io = await ws.shell(line)
        expect([io.stdoutText, io.stderrText, io.exitCode]).toEqual([stdout, stderr, status])
      } finally {
        await ws.close()
      }
    },
    10_000,
  )
})

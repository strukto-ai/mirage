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
import { stderrStr, stdoutStr } from '../../../../../tests/workspace/fixtures/workspace_fixture.ts'
import { JobTable } from '../../../../execution/job/index.ts'
import { RAMExecutionStore } from '../../../../execution/ram.ts'
import type { Context } from '../../../../commands/config.ts'
import { LanguageRuntime } from '../../../../runtime/language.ts'
import type { Program, RunResult } from '../../../../runtime/types.ts'
import { MountMode } from '../../../../types.ts'
import { RAMVFS } from '../../../../vfs/ram/ram.ts'
import { RAMNamespaceStore } from '../../../mount/namespace/ram.ts'
import type { RecordFields } from '../../../record/types.ts'
import { SessionState } from '../../../session/session.ts'
import { Workspace } from '../../../workspace/workspace.ts'
import { handleKill } from './kill.ts'
import { pendingRun, quiet } from '../../../../../tests/workspace/fixtures/job_runners.ts'

function decode(b: Uint8Array): string {
  return new TextDecoder().decode(b)
}

function buildWs(): Workspace {
  return new Workspace({ '/m': [new RAMVFS(), MountMode.WRITE] }, { mode: MountMode.WRITE })
}

const KILL_USAGE =
  'kill: usage: kill [-s sigspec | -n signum | -sigspec] pid | jobspec ... or kill -l [sigspec]\n'

describe('handleKill', () => {
  it.each([
    [[], 2, KILL_USAGE],
    [['-9'], 2, KILL_USAGE],
    [['--'], 2, KILL_USAGE],
    [['-?'], 2, KILL_USAGE],
    [['-s'], 1, 'bash: kill: -s: option requires an argument\n'],
    [['-n'], 1, 'bash: kill: -n: option requires an argument\n'],
    [['-FOO'], 1, 'bash: kill: FOO: invalid signal specification\n'],
    [['-s', 'FOO', '1'], 1, 'bash: kill: FOO: invalid signal specification\n'],
    [['-65', '1'], 1, 'bash: kill: 65: invalid signal specification\n'],
    [['abc'], 1, 'bash: kill: abc: arguments must be process or job IDs\n'],
    [['0x1'], 1, 'bash: kill: 0x1: arguments must be process or job IDs\n'],
    [['--', '-'], 1, 'bash: kill: -: arguments must be process or job IDs\n'],
    [[''], 1, "bash: kill: `': not a pid or valid job spec\n"],
    [['999'], 1, 'bash: kill: (999) - No such process\n'],
    [['-0', '999'], 1, 'bash: kill: (999) - No such process\n'],
    [['%3'], 1, 'bash: kill: %3: no such job\n'],
    [['%abc'], 1, 'bash: kill: %abc: no such job\n'],
    [
      ['999', '998'],
      1,
      'bash: kill: (999) - No such process\nbash: kill: (998) - No such process\n',
    ],
  ] as const)('refuses %j in bash words', async (args, code, stderr) => {
    const [, io] = await handleKill(new JobTable(), ['kill', ...args])
    expect([io.exitCode, decode(io.stderr as Uint8Array)]).toEqual([code, stderr])
  })

  // bash takes any signal for a job it still lists, one that has ended too;
  // its pid names no process by then.
  it('answers for a job still listed', async () => {
    const table = new JobTable()
    const abort = new AbortController()
    const job = await table.submit({ command: 'job', run: pendingRun(abort), abort, cwd: '/' })
    const ended = await table.submit({
      command: 'ended',
      run: quiet,
      abort: new AbortController(),
      cwd: '/',
    })
    await table.wait(ended.id)
    for (const args of [['%1'], ['%1'], ['-0', '%1'], ['%2'], ['-9', '%2']]) {
      const [, io] = await handleKill(table, ['kill', ...args])
      expect([args, io.exitCode, io.stderr]).toEqual([args, 0, null])
    }
    expect(table.get(job.id)?.signal).toBe(15)
    const pid = String(ended.pid)
    const [, io] = await handleKill(table, ['kill', pid])
    expect([io.exitCode, decode(io.stderr as Uint8Array)]).toEqual([
      1,
      `bash: kill: (${pid}) - No such process\n`,
    ])
  })

  // One another daemon runs is listed here too, but no signal reaches it.
  it('refuses a running job of another daemon', async () => {
    const store = new RAMExecutionStore()
    const [owner, table] = [new JobTable(store), new JobTable(store)]
    const abort = new AbortController()
    const job = await owner.submit({ command: 'job', run: pendingRun(abort), abort, cwd: '/' })
    await table.sync()
    const pid = String(table.listJobs()[0]?.pid)
    const [, io] = await handleKill(table, ['kill', '%1'])
    expect([io.exitCode, decode(io.stderr as Uint8Array)]).toEqual([
      1,
      `bash: kill: (${pid}) - No such process\n`,
    ])
    expect(job.signal).toBeNull()
    await owner.killAll()
  })

  // A kill the shell runs after it took a signal to run its EXIT action leaves
  // the status that signal found for the action.
  it('keeps the status a fatal signal taken before it found', async () => {
    const session = new SessionState({ sessionId: 's1', cwd: '/' })
    session.fatalSignal = 15
    session.statusBeforeSignal = 3
    const [, io] = await handleKill(new JobTable(), ['kill', '999'], session)
    expect([io.exitCode, session.statusBeforeSignal]).toEqual([1, 3])
  })

  it('kills a known job and returns 0', async () => {
    const jt = new JobTable()
    const abort = new AbortController()
    const task = pendingRun(abort)
    const j = await jt.submit({ command: 'sleep', run: task, abort, cwd: '/' })
    const [, io] = await handleKill(jt, ['kill', String(j.pid)])
    expect(io.exitCode).toBe(0)
    expect(jt.get(j.id)?.signal).not.toBeNull()
  })
})

// bash starts a job ignoring INT and QUIT, so kill -INT or -QUIT reaches it
// and the job runs on; TERM still ends it. Pinned on bash 5.2, once the job
// has started (a kill right after `&` races bash's own setup).
describe('kill -INT and -QUIT on a job', () => {
  it.each([
    ['sleep 0.5 & sleep 0.1; kill -INT $!; wait $!; echo $?', '0\n'],
    ['sleep 0.5 & sleep 0.1; kill -s QUIT %1; wait %1; echo $?', '0\n'],
    ['(sleep 0.5; echo x $?) & sleep 0.1; kill -2 $!; wait $!; echo $?', 'x 0\n0\n'],
    ['f() { sleep 0.5; echo f; }; f & sleep 0.1; kill -INT $!; wait $!; echo $?', 'f\n0\n'],
    ["bash -c 'sleep 0.5; echo y' & sleep 0.1; kill -INT $!; wait; echo $?", 'y\n0\n'],
    ['sleep 5 & sleep 0.1; kill -TERM $!; wait $!; echo $?', '143\n'],
  ])('%s', async (line, out) => {
    const ws = new Workspace({ '/m': [new RAMVFS(), MountMode.WRITE] }, { mode: MountMode.WRITE })
    try {
      const io = await ws.shell(line)
      expect([stdoutStr(io), io.exitCode]).toEqual([out, 0])
    } finally {
      await ws.close()
    }
  })
})

// Every line of a session runs under one pid, its $$: a signal to it ends the
// line with 128 plus it, the next line's $?, and leaves its jobs running; a
// QUIT, which every shell ignores, does nothing. A nested shell is a process
// of its own, with a $$ of its own.
it("$$ names the session's shell", async () => {
  const ws = new Workspace({ '/m': [new RAMVFS(), MountMode.WRITE] }, { mode: MountMode.WRITE })
  try {
    const pid = stdoutStr(await ws.shell('echo $$')).trim()
    let io = await ws.shell('sleep 0.3 & echo before; kill $$; echo after')
    expect([stdoutStr(io), io.exitCode]).toEqual(['before\n', 143])
    io = await ws.shell(
      'echo $? $$; kill -QUIT $$; echo quit=$?; wait; echo job=$?; ' +
        `[ "$(bash -c 'echo $$')" != $$ ] && echo own; ` +
        "bash -c 'kill $$; echo no'; echo nested=$?",
    )
    expect(stdoutStr(io)).toBe(`143 ${pid}\nquit=0\njob=0\nown\nnested=143\n`)
  } finally {
    await ws.close()
  }
})

// A child's signal to its shell lands where the shell waits for the child, so
// the shell runs nothing more, as bash dies in that wait. The log holds what
// the line answered with.
it.each([
  ['echo hi; kill $$', 'hi\n', 143],
  ['echo hi; kill -9 $$; echo no', 'hi\n', 137],
  ['x=$(echo hi; kill $$); echo no', '', 143],
  ['x=$(kill -9 $$); echo no', '', 137],
  ['x=$(kill -- -$$); echo no', '', 143],
  ['(kill $$; kill -9 $$); echo no', '', 143],
  ['echo $(kill $$; echo in) out', '', 143],
  ["bash -c 'echo hi; kill $PPID'; echo no", 'hi\n', 143],
  ['(kill $$) && echo no; echo no', '', 143],
  ['for i in 1 2; do echo $i; (kill $$); done', '1\n', 143],
  ['cat <(kill $$); echo no', '', 143],
  ['echo a | kill $$; echo no', '', 143],
  ["bash -c 'x=$(kill $$); echo no'; echo $?", '143\n', 0],
  ["trap 'echo T' TERM; x=$(kill $$); echo $?", 'T\n0\n', 0],
  ["trap 'echo bye' EXIT; x=$(kill $$); echo no", 'bye\n', 143],
])('a killed shell runs nothing more: %s', async (line, out, code) => {
  const ws = buildWs()
  try {
    const io = await ws.shell(line)
    expect([stdoutStr(io), io.exitCode]).toEqual([out, code])
    const logged = (await ws.history()).at(-1)
    expect([logged?.stdout, logged?.exit_code]).toEqual([out, code])
    expect(logged?.stderr).toBe(stderrStr(io))
  } finally {
    await ws.close()
  }
})

// bash holds an INT while it waits for a child: it ends of it only if the child
// died of one, and otherwise goes on. It reads a substitution, which holds none.
// In a pipeline the last stage to end counts, so there one waits for the other.
// A program that runs another (xargs, find) holds none either.
it.each([
  ['(kill -INT $$); echo went $?', 'went 0\n', 0],
  ['(kill -INT $$; exit 3); echo went $?', 'went 3\n', 0],
  ['(kill -INT $$; sleep 0.05; echo in); echo went', 'in\nwent\n', 0],
  ["bash -c 'kill -INT $PPID'; echo went $?", 'went 0\n', 0],
  ['true | kill -INT $$; echo went $?', 'went 0\n', 0],
  [
    '(echo $BASHPID; exec sleep 5) | { read p; kill -INT $$ $p; ' +
      'while kill -0 $p; do sleep 0.01; done; } 2>/dev/null; echo $?',
    '0\n',
    0,
  ],
  [
    '(echo $BASHPID) | { read p; while kill -0 $p; do sleep 0.01; done; ' +
      'kill -INT $$ $BASHPID; } 2>/dev/null; echo went',
    '',
    130,
  ],
  ['for i in 1 2; do (kill -INT $$); echo $i; done', '1\n2\n', 0],
  ['(kill -INT $$); (kill -INT $BASHPID); echo $?', '130\n', 0],
  ['(kill -INT $$; kill -INT $BASHPID); echo went', '', 130],
  ['(kill -INT -- -$$); echo went', '', 130],
  ['x=$(kill -INT $$; echo in); echo went', '', 130],
  ['(kill -INT $$; kill -9 $$); echo went', '', 137],
  ["printf 'a\\nb\\n' | xargs -n1 sh -c 'echo $0; kill -INT $PPID'; echo $?", 'a\n130\n', 0],
  ["true | find / -maxdepth 0 -exec sh -c 'kill -INT $PPID' \\; -print; echo $?", '130\n', 0],
  [`bash -c 'trap "echo bye" EXIT; (kill -INT $$); echo went'`, 'went\nbye\n', 0],
  ["trap 'echo bye' EXIT; (kill -INT $$; kill -INT $BASHPID); echo no", 'bye\n', 130],
])('an INT waits for the child its shell waits for: %s', async (line, out, code) => {
  const ws = buildWs()
  try {
    const io = await ws.shell(line)
    expect([stdoutStr(io), io.exitCode]).toEqual([out, code])
    expect((await ws.history()).at(-1)?.exit_code).toBe(code)
  } finally {
    await ws.close()
  }
})

/** Runs a program that takes until `over` to stop. */
class SlowToStop extends LanguageRuntime {
  readonly language = 'python'
  readonly name = 'slow'
  over = (): void => undefined

  /** `started` is told as the program runs and `stopping` once it is to stop. */
  constructor(
    private readonly started: () => void,
    private readonly stopping: () => void,
  ) {
    super({ captures: ['python3'] })
  }

  async interpret(_engine: unknown, _program: Program, ctx: Context): Promise<RunResult> {
    ctx.signal?.addEventListener('abort', this.stopping)
    const over = new Promise<void>((resolve) => {
      this.over = resolve
    })
    this.started()
    await over
    return { exitCode: 0 }
  }
}

// A shell is gone from the TERM on, so a KILL while its program still stops, or
// while the session is saved, changes neither what the line answers with nor
// what the log holds. It acts on an INT only once that program has ended.
it.each([
  [15, 'stopping', 143],
  [15, 'saved', 143],
  [2, 'stopping', 137],
  [2, 'saved', 130],
])('a line answers as logged when a KILL follows %i: %s', async (first, when, status) => {
  const signal = (number: number): void => {
    const [shell] = ws.processTable.live()
    if (shell !== undefined) void ws.processTable.signal(shell, number)
  }
  class Store extends RAMNamespaceStore {
    override casSet(key: string, fields: RecordFields, generation: number): Promise<boolean> {
      if (when === 'saved') signal(9)
      return super.casSet(key, fields, generation)
    }
  }
  const slow = new SlowToStop(
    () => {
      signal(first)
    },
    () => {
      if (when === 'stopping') signal(9)
      slow.over()
    },
  )
  const ws = new Workspace(
    { '/': new RAMVFS() },
    { mode: MountMode.EXEC, machines: [slow], sessionStore: new Store() },
  )
  try {
    expect((await ws.shell('x=1; python3 -c x')).exitCode).toBe(status)
    expect((await ws.history()).at(-1)?.exit_code).toBe(status)
  } finally {
    await ws.close()
  }
})

// kill -SIG -- -PGID signals every process of a group, as killpg(2) does: the
// session's shell leads one, which its jobs and nested shells are in. A shell
// hands a QUIT to the program it runs right now; a job ignores an INT too,
// which ends the line's own shell.
it('kill signals a process group', async () => {
  const ws = new Workspace({ '/m': [new RAMVFS(), MountMode.WRITE] }, { mode: MountMode.WRITE })
  try {
    let io = await ws.shell(
      '{ sleep 1; echo "q $?"; } & sleep 0.1; kill -QUIT -- -$$; ' +
        'wait $!; echo after=$?; kill -0 -- -$$; echo grp=$?; ' +
        "bash -c 'kill -0 -- -$$' 2>/dev/null; echo nested=$?; " +
        'kill -s TERM -- -999999; echo missing=$?',
    )
    expect(stdoutStr(io)).toBe('q 131\nafter=0\ngrp=0\nnested=1\nmissing=1\n')
    expect(stderrStr(io)).toBe('bash: line 1: kill: (-999999) - No such process\n')
    io = await ws.shell('{ sleep 1; echo "a $?" > /m/a; } & sleep 0.1; kill -INT -- -$$; echo no')
    expect([stdoutStr(io), io.exitCode]).toEqual(['', 130])
    io = await ws.shell('wait; cat /m/a')
    expect(stdoutStr(io)).toBe('a 130\n')
  } finally {
    await ws.close()
  }
})

it('kill -0 checks signal permission without cancelling the process', async () => {
  const ws = buildWs()
  ws.createSession('owner')
  ws.createSession('audit', { profile: { processes: { list: 'workspace' } } })
  try {
    const pid = Number(stdoutStr(await ws.shell('sleep 30 & echo $!', { sessionId: 'owner' })))
    const result = await ws.shell(`kill -0 ${String(pid)}`, { sessionId: 'audit' })
    expect(result.exitCode).toBe(1)
    expect(stderrStr(result)).toContain('Operation not permitted')
    expect((await ws.shell(`kill -0 ${String(pid)}`, { sessionId: 'owner' })).exitCode).toBe(0)
    expect(ws.processTable.visible('owner').find((info) => info.id.pid === pid)?.state).toBe(
      'running',
    )
  } finally {
    await ws.close()
  }
})

it.each(['-kill', '-SIGkill', '-s kill', '-n KILL', '-s 9'])(
  'kill reads the signal name %s in any case',
  async (spelling) => {
    const ws = buildWs()
    try {
      const pid = stdoutStr(await ws.shell('sleep 30 & echo $!')).trim()
      const result = await ws.shell(`kill ${spelling} ${pid}`)
      expect([result.exitCode, stderrStr(result)]).toEqual([0, ''])
    } finally {
      await ws.close()
    }
  },
)

it('kill succeeds when any operand was signalled', async () => {
  const ws = buildWs()
  try {
    const pid = stdoutStr(await ws.shell('sleep 30 & echo $!')).trim()
    const result = await ws.shell(`kill 999999 %9 abc ${pid}; echo rc=$?`)
    expect(stdoutStr(result)).toBe('rc=0\n')
    expect(stderrStr(result)).toBe(
      'bash: line 1: kill: (999999) - No such process\nbash: line 1: kill: %9: no such job\n' +
        'bash: line 1: kill: abc: arguments must be process or job IDs\n',
    )
  } finally {
    await ws.close()
  }
})

// A pid is a number: kill and ps refuse any other operand in bash's and
// procps's words.
it('kill and ps refuse a pid that is no number', async () => {
  const ws = new Workspace({}, { sessionId: 's' })
  try {
    const killed = await ws.shell('kill ab12:3 :3', { sessionId: 's' })
    expect(killed.exitCode).toBe(1)
    expect(
      stderrStr(killed)
        .split('\n')
        .filter((l) => l !== ''),
    ).toEqual([
      'bash: line 1: kill: ab12:3: arguments must be process or job IDs',
      'bash: line 1: kill: :3: arguments must be process or job IDs',
    ])
    const picked = await ws.shell('ps -p ab12:3', { sessionId: 's' })
    expect(picked.exitCode).toBe(1)
    expect(stderrStr(picked)).toContain('process ID list syntax error')
  } finally {
    await ws.close()
  }
})

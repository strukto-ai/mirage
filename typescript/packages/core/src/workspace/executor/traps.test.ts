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
import { runAsProcess } from '../../context/session_context.ts'
import { ProcessTable } from '../../execution/process/table.ts'
import { LineEnded, PipeClosed } from '../../io/errors.ts'
import { IOResult, materialize } from '../../io/types.ts'
import { CallStack } from '../../shell/call_stack.ts'
import { Terminal, type JobConsole } from '../../shell/console/index.ts'
import { ExitSignal } from '../../shell/errors.ts'
import { MountMode } from '../../types.ts'
import { RAMVFS } from '../../vfs/ram/ram.ts'
import { EvaluationContext } from '../evaluation.ts'
import { SessionState } from '../session/session.ts'
import { Workspace } from '../workspace/workspace.ts'
import type { ExecuteFn } from '../expand/types.ts'
import { forkCommand } from './fork.ts'
import {
  clearTraps,
  ignoredSignals,
  inheritTraps,
  liftFunctionTraps,
  ownAction,
  restoreFunctionTraps,
  runExitTrap,
  runSignalTraps,
  startJobTraps,
} from './traps.ts'
import { shellLines, simulate } from '../../../tests/sim/driver.ts'

const DEC = new TextDecoder()
const ENC = new TextEncoder()

function makeSession(action: string | null = null): SessionState {
  const session = new SessionState({ sessionId: 's1' })
  session.exitTrap = action
  return session
}

interface Call {
  line: string
  stdin: unknown
  callStack: CallStack | undefined
}

function recorder(result: IOResult): { run: ExecuteFn; calls: Call[] } {
  const calls: Call[] = []
  const run: ExecuteFn = (line, opts) => {
    calls.push({ line, stdin: opts.stdin, callStack: opts.callStack })
    return Promise.resolve(result)
  }
  return { run, calls }
}

describe('runExitTrap', () => {
  it('runs the action once in the frames given', async () => {
    const { run, calls } = recorder(new IOResult({ stdout: ENC.encode('bye\n') }))
    const session = makeSession('echo bye')
    const frames = new CallStack()
    frames.push(['a'], 'f')
    const stdin = ENC.encode('in')
    const cleanup = await runExitTrap(run, session, 7, stdin, frames)
    expect(DEC.decode(await materialize(cleanup?.stdout))).toBe('bye\n')
    expect(cleanup?.exitCode).toBe(7)
    expect(session.lastExitCode).toBe(7)
    expect(calls).toEqual([{ line: 'echo bye', stdin, callStack: frames }])
    expect(session.exitTrap).toBeNull()
    expect(await runExitTrap(run, session, 7)).toBeNull()
  })

  // bash's subshell dies of SIGPIPE when its EXIT action writes into a pipe
  // whose reader is gone, so the status is 141, not the one it ended with,
  // and nothing after that write runs.
  it('ends the shell with SIGPIPE when the action writes into a closed pipe', async () => {
    const session = makeSession('echo bye; echo more')
    const run: ExecuteFn = () => Promise.reject(new PipeClosed())
    const cleanup = await runExitTrap(run, session, 0, null, null, new Terminal())
    expect(cleanup?.exitCode).toBe(141)
    expect(session.lastExitCode).toBe(141)
    expect(session.exitTrap).toBeNull()
  })

  // The action's own write into the closed pipe ends the shell's process by
  // SIGPIPE; a line that ended beneath the write leaves 141 a status, as it
  // does for a line's own write. Mirrors Python's
  // test_an_exit_action_dies_of_sigpipe_only_by_its_own_write.
  it.each([
    [PipeClosed, 13],
    [LineEnded, null],
  ])('dies of SIGPIPE only by its own write (%o)', async (Closed, endedBy) => {
    const processes = new ProcessTable()
    const run: ExecuteFn = () => Promise.reject(new Closed())
    const answer = await forkCommand(
      new EvaluationContext(new SessionState({ sessionId: 's' })),
      processes,
      'sh',
      async (evaluation) => {
        evaluation.session.exitTrap = 'echo bye'
        const [shell] = processes.live()
        if (shell === undefined) throw new Error('no process')
        const cleanup = await runAsProcess(
          () => runExitTrap(run, evaluation.session, 0, null, null, new Terminal()),
          shell,
        )
        return cleanup?.exitCode ?? 0
      },
      false,
    )
    expect(answer).toEqual([141, endedBy])
  })
})

// An evaluator that notes `$?` and the sink each line gets, then answers
// with a result or throws it.
function watcher(
  session: SessionState,
  answer: IOResult | ExitSignal,
): { run: ExecuteFn; seen: [string, number, JobConsole | undefined][] } {
  const seen: [string, number, JobConsole | undefined][] = []
  const run: ExecuteFn = (line, opts) => {
    seen.push([line, session.lastExitCode, opts.sink])
    return answer instanceof ExitSignal ? Promise.reject(answer) : Promise.resolve(answer)
  }
  return { run, seen }
}

// With `trap '' PIPE` a write the reader is gone for fails and the action goes
// on, but it still writes as it runs: a reader waiting for its first line
// (`read -r line; touch ack` while the action waits for `ack`) gets it, as
// bash's does.
it('writes the EXIT action as it runs in a shell that ignores PIPE', async () => {
  const session = makeSession('echo bye')
  session.signalTraps = new Map([[13, '']])
  const sink = new Terminal()
  const { run, seen } = watcher(session, new IOResult())
  await runExitTrap(run, session, 0, null, null, sink)
  expect(seen).toEqual([['echo bye', 0, sink]])
})

describe('runSignalTraps', () => {
  it.each<[string, () => IOResult | ExitSignal]>([
    ['returns', () => new IOResult({ stdout: ENC.encode('bye\n') })],
    ['exits', () => new ExitSignal(3, new Uint8Array(), ENC.encode('bye\n'))],
  ])(
    'runs the EXIT action for a fatal signal and keeps its status when it %s',
    async (_, answer) => {
      const session = makeSession('echo bye')
      session.fatalSignal = 15
      session.statusBeforeSignal = 4
      session.lastExitCode = 143
      const sink = new Terminal()
      const { run, seen } = watcher(session, answer())
      const raised = await runSignalTraps(run, session, null, null, sink).catch(
        (err: unknown) => err,
      )
      expect(raised).toBeInstanceOf(ExitSignal)
      expect((raised as ExitSignal).exitCode).toBe(143)
      expect(DEC.decode((raised as ExitSignal).cleanup)).toBe('bye\n')
      expect(seen).toEqual([['echo bye', 4, sink]])
      expect(session.lastExitCode).toBe(143)
      expect([session.fatalSignal, session.exitTrap]).toEqual([null, null])
    },
  )

  // `kill $BASHPID` in a subshell whose EXIT action then writes into a
  // closed pipe: bash ends it with 141, the SIGPIPE, not the 143 of the TERM.
  it('ends with SIGPIPE when the EXIT action a fatal signal runs meets a closed pipe', async () => {
    const session = makeSession('echo bye; echo more')
    session.fatalSignal = 15
    session.lastExitCode = 143
    const run: ExecuteFn = () => Promise.reject(new PipeClosed())
    const raised = await runSignalTraps(run, session, null, null, new Terminal()).catch(
      (err: unknown) => err,
    )
    expect(raised).toBeInstanceOf(ExitSignal)
    expect((raised as ExitSignal).exitCode).toBe(141)
    expect(session.lastExitCode).toBe(141)
  })

  it('ends a shell with no EXIT action on a fatal signal', async () => {
    const session = makeSession()
    session.fatalSignal = 2
    const { run, seen } = watcher(session, new IOResult())
    const raised = await runSignalTraps(run, session).catch((err: unknown) => err)
    expect([(raised as ExitSignal).exitCode, seen]).toEqual([130, []])
  })

  it('skips the action of a shell that leaves without it, but for a signal', async () => {
    const { run, calls } = recorder(new IOResult({ stdout: ENC.encode('bye\n') }))
    const session = makeSession('echo bye')
    session.skipsExitTrap = true
    expect(await runExitTrap(run, session, 3)).toBeNull()
    expect(calls).toEqual([])
    session.fatalSignal = 15
    session.statusBeforeSignal = 0
    const io = await runExitTrap(run, session, 3)
    expect([DEC.decode(await materialize(io?.stdout)), io?.exitCode]).toEqual(['bye\n', 143])
  })

  it('runs a queued action first, with the status the fatal signal found', async () => {
    const session = makeSession('echo bye')
    session.signalTraps.set(10, 'echo usr1')
    session.pendingSignals.add(10)
    session.fatalSignal = 15
    session.statusBeforeSignal = 4
    session.lastExitCode = 143
    const { run, seen } = watcher(session, new IOResult())
    const raised = await runSignalTraps(run, session).catch((err: unknown) => err)
    expect((raised as ExitSignal).exitCode).toBe(143)
    expect(seen.map(([line, status]) => [line, status])).toEqual([
      ['echo usr1', 4],
      ['echo bye', 4],
    ])
  })
})

describe('liftFunctionTraps', () => {
  type Pair = [string | null, string | null]
  it.each<[boolean, Pair, Pair, Pair]>([
    [false, [null, null], [null, null], ['echo e', 'echo r']],
    [false, [null, null], ['echo f', ''], ['echo f', '']],
    [true, ['echo e', 'echo r'], [null, null], ['echo e', 'echo r']],
  ])('lifts ERR and RETURN unless traced (%j)', (traced, inside, body, after) => {
    const session = makeSession()
    session.errTrap = 'echo e'
    session.returnTrap = 'echo r'
    session.shellOptions.errtrace = traced
    session.shellOptions.functrace = traced
    const lifted = liftFunctionTraps(session)
    expect([session.errTrap, session.returnTrap]).toEqual(inside)
    if (!traced) [session.errTrap, session.returnTrap] = body
    restoreFunctionTraps(session, lifted)
    expect([session.errTrap, session.returnTrap]).toEqual(after)
  })
})

describe('startJobTraps', () => {
  it.each<[boolean, boolean, [number, string][]]>([
    [
      true,
      false,
      [
        [15, ''],
        [2, ''],
      ],
    ],
    [
      false,
      false,
      [
        [15, ''],
        [2, 'echo i'],
      ],
    ],
    [
      true,
      true,
      [
        [15, ''],
        [2, 'echo i'],
      ],
    ],
  ])("lists a job's INT ignore when it runs commands (%j, %j)", (lists, monitor, traps) => {
    const session = makeSession()
    session.signalTraps = new Map([
      [15, ''],
      [2, 'echo i'],
    ])
    session.shellOptions.monitor = monitor
    startJobTraps(session, lists)
    expect([...session.signalTraps]).toEqual(traps)
    expect([...session.jobIgnored]).toEqual(new Map(traps).get(2) === '' ? [2] : [])
  })

  it("drops the ignore in a shell outside the job's process", () => {
    const job = makeSession()
    startJobTraps(job, true)
    startJobTraps(job, false)
    expect([[...job.signalTraps], [...job.jobIgnored]]).toEqual([[], []])
    const child = makeSession()
    startJobTraps(child, true)
    inheritTraps(child)
    expect([[...child.signalTraps], [...child.jobIgnored]]).toEqual([[], []])
    const shell = makeSession()
    startJobTraps(shell, true)
    clearTraps(shell)
    expect([[...shell.signalTraps], [...shell.entryIgnored]]).toEqual([[], []])
  })
})

describe('ignoredSignals', () => {
  it('passes on what a shell ignores but KILL and STOP', () => {
    const session = makeSession()
    session.signalTraps = new Map([
      [9, ''],
      [15, ''],
      [19, ''],
      [2, ''],
      [10, 'echo u'],
    ])
    session.jobIgnored = new Set([2])
    expect([...ignoredSignals(session)]).toEqual([15])
  })
})

describe('ownAction', () => {
  it("counts only a shell's own action as its own", () => {
    const session = makeSession()
    session.signalTraps = new Map([
      [10, 'echo u'],
      [15, ''],
    ])
    expect([10, 15, 1].map((s) => ownAction(session, s))).toEqual([true, false, false])
    session.signalTrapsInherited = true
    expect(ownAction(session, 10)).toBe(false)
  })
})

// bash numbers an EXIT or signal action's lines from 1, $LINENO with them,
// where an ERR action keeps the line its command stands on.
describe('trap action lines', () => {
  it('counts an EXIT or signal action from its own first line', async () => {
    const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
    const io = await ws.shell(
      "echo a\n( trap 'nosuch1' EXIT; : )\n( trap 'echo L=$LINENO\nnosuch2' INT; kill -INT $BASHPID )\n( trap 'nosuch3' ERR; false )",
    )
    expect([io.stdoutText, io.stderrText, io.exitCode]).toEqual([
      'a\nL=1\n',
      'bash: line 1: nosuch1: command not found\nbash: line 2: nosuch2: command not found\nbash: line 5: nosuch3: command not found\n',
      1,
    ])
    await ws.close()
  })
})

// A trap's action is one more command of its shell, so it reads what fd 0 is
// by then, not what the construct was handed.
it.each([
  [`echo hi | ( trap 'echo "[$(cat)]"' EXIT; exec < f; true )`, '[file]\n'],
  [`echo hi | ( trap 'cat' EXIT; exec < f; exit 3 )`, 'file\n'],
  [`echo hi | bash -c 'trap cat EXIT; exec < f'`, 'file\n'],
  [`echo hi | { x=$(trap cat EXIT; exec < f); echo "[$x]"; }`, '[file]\n'],
  [`echo hi | { trap 'echo "[$(cat)]"' ERR; exec < f; false; }`, '[file]\n'],
  [`echo hi | { trap cat ERR; exec < f; true | false; }`, 'file\n'],
  [`echo hi | ( trap cat ERR; exec < f; false )`, 'file\n'],
  [`echo hi | bash -c 'trap cat ERR; exec < f; false'`, 'file\n'],
  ['echo hi | { trap cat EXIT; exec < f; }', 'file\n'],
  ['echo hi | { trap cat EXIT; exec < f; echo ${nope?x}; }', 'file\n'],
  ['f() { echo hi | { trap cat EXIT; exec < f; return 3; }; }; f', 'file\n'],
  ["echo hi | bash -c 'trap cat EXIT; exec < f; exit 3'", 'file\n'],
  ["echo hi | bash -c 'set -e; trap cat EXIT; exec < f; false; :'", 'file\n'],
  ['echo hi | { trap cat ERR; exec < f && false; }', 'file\n'],
  [`echo hi | { g() { trap 'echo "[$(cat)]"' RETURN; exec < f; }; g; }`, '[file]\n'],
  [`echo hi | { trap 'cat; trap - RETURN' RETURN; source ./s; }`, 'file\n'],
  // A pipeline stage's action gets what its commands left.
  ["printf '1\\n2\\n' | { trap cat EXIT; read q; echo $q; }", '1\n2\n'],
  ["g() { trap cat EXIT; read q; echo $q; }; printf '1\\n2\\n' | g", '1\n2\n'],
  [`printf '1\\n2\\n' | awk 'BEGIN{system("read x; echo $x")} 1'`, '1\n2\n'],
  // A pipe attached after the `exec` still wins.
  ['exec < f; echo hi | { trap cat ERR; false; }', 'hi\n'],
])('reads what `exec <` opened in an action: %s', async (line, expected) => {
  const ws = new Workspace({ '/': new RAMVFS() }, { mode: MountMode.WRITE })
  try {
    await ws.shell("cd /; echo file > f; echo 'exec < f' > s")
    expect((await ws.shell(line)).stdoutText).toBe(expected)
  } finally {
    await ws.close()
  }
})

// bash leaves the shell it forked for an `if`, a loop, a `case` or a list
// without the EXIT action set there, unless a signal ends it. Pinned on bash
// 5.2.
it.each<[string, string]>([
  ["if true; then trap 'echo bye' EXIT; echo a; fi | cat", 'a\n'],
  ["for i in 1; do trap 'echo bye' EXIT; done | cat", ''],
  ["while trap 'echo bye' EXIT; do break; done >/f | cat", ''],
  ["case a in a) trap 'echo bye' EXIT; exit 3;; esac | cat", ''],
  ["true | if true; then trap 'echo bye' EXIT; fi", ''],
  ["if true; then trap 'echo bye' EXIT; fi & wait", ''],
  ["true && trap 'echo bye' EXIT & wait", ''],
  ["{ trap 'echo bye' EXIT; } | cat & wait", ''],
  ["{ trap 'echo bye' EXIT; } | cat", 'bye\n'],
  ["{ trap 'echo bye' EXIT; } & wait", 'bye\n'],
  ["( trap 'echo bye' EXIT ) | cat & wait", 'bye\n'],
  ["true && { trap 'echo bye' EXIT; } </dev/null | cat & wait", 'bye\n'],
  ["f() { trap 'echo bye' EXIT; }; f | cat; f & wait", 'bye\nbye\n'],
  ["trap 'echo bye' EXIT | cat", 'bye\n'],
  ["if true; then ( trap 'echo bye' EXIT ); fi | cat", 'bye\n'],
  ["if true; then { trap 'echo bye' EXIT; } | cat; fi | cat", 'bye\n'],
  ["if true; then trap 'echo bye' EXIT; kill $BASHPID; sleep 1; fi | cat", 'bye\n'],
])('a shell forked for a compound leaves without its action: %s', async (line, out) => {
  const { outcome } = await simulate(
    1,
    shellLines(() => new RAMVFS(), line),
  )
  expect(outcome[0]?.[0]).toBe(out)
})

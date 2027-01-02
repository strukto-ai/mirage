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

import { EvaluationContext, childContext } from '../evaluation.ts'

import { describe, expect, it, vi } from 'vitest'
import { CLI, CLIHandler } from '../../commands/cli/types.ts'
import { CommandSpec } from '../../commands/spec/types.ts'
import { currentCaller } from '../../context/session_context.ts'
import { stopSignal } from '../../machine/constants.ts'
import type { Policy } from '../../policy/base.ts'
import type { Action, CommandResultContext } from '../../policy/types.ts'
import type { DispatchFn } from '../../runtime/types.ts'
import { MountMode } from '../../types.ts'
import { RAMVFS } from '../../vfs/ram/ram.ts'
import { Workspace } from '../workspace/workspace.ts'
import { LineEnded, PipeClosed } from '../../io/errors.ts'
import { IOResult, materialize } from '../../io/types.ts'
import { OutputStream } from '../../io/stream.ts'
import { YIELD_INTERVAL } from '../../io/yield_budget.ts'
import { ProcessHandle } from '../../execution/process/handle.ts'
import { Channel, JobConsole } from '../../shell/console/index.ts'
import { PipeConsole } from '../../shell/console/pipe.ts'
import { NodeType as NT } from '../../shell/types.ts'
import type { TSNodeLike } from '../../shell/types.ts'
import { SessionState } from '../session/session.ts'
import { ExecutionNode } from '../types.ts'
import type { ExecuteNodeFn } from './command/types.ts'
import type { ExecuteNodeDeps } from './deps.ts'
import { JobTable } from '../../execution/job/index.ts'
import { Namespace } from '../mount/namespace/namespace.ts'
import { MountRegistry } from '../mount/registry.ts'
import { handleConnection, handlePipe, handleSubshell } from './pipes.ts'
import { CommandTimeoutError } from '../../errors/types.ts'
import { shellLines, simulate } from '../../../tests/sim/driver.ts'
import { makeIntegrationWS } from '../../../tests/workspace/fixtures/integration_fixture.ts'
import { makeAbortError } from '../../stdlib/asyncio.ts'

const noDispatch: DispatchFn = () => {
  throw new Error('dispatch should not have been called')
}

function buildDeps(): ExecuteNodeDeps {
  const registry = new MountRegistry({ '/ram': new RAMVFS() }, MountMode.WRITE)
  return {
    dispatch: noDispatch,
    registry,
    namespace: new Namespace(registry, (p) => Promise.resolve(registry.resolve(p))),
    jobTable: new JobTable(),
    executeFn: () => {
      throw new Error('executeFn should not have been called')
    },
  }
}

function node(text: string): TSNodeLike {
  return { type: 'command', text, children: [], namedChildren: [], isNamed: true }
}

function encode(s: string): Uint8Array {
  return new TextEncoder().encode(s)
}

function decode(b: Uint8Array | null): string {
  return b === null ? '' : new TextDecoder().decode(b)
}

describe('handlePipe', () => {
  it('connects stdout of cmd[i] to stdin of cmd[i+1]', async () => {
    const calls: { text: string; stdinBytes: string }[] = []
    const execute: ExecuteNodeFn = async (nd, _session, stdin) => {
      const stdinBytes = decode(await materialize(stdin))
      calls.push({ text: nd.text, stdinBytes })
      return [
        encode(`${nd.text}-out`),
        new IOResult({ exitCode: 0 }),
        new ExecutionNode({ command: nd.text, exitCode: 0 }),
      ]
    }

    const [stdout, io] = await handlePipe(
      execute,
      [node('a'), node('b'), node('c')],
      new EvaluationContext(new SessionState({ sessionId: 'test' })),
      noDispatch,
    )
    expect(io.exitCode).toBe(0)
    expect(decode(stdout as Uint8Array)).toBe('c-out')
    expect(calls[0]?.stdinBytes).toBe('')
    expect(calls[1]?.stdinBytes).toBe('a-out')
    expect(calls[2]?.stdinBytes).toBe('b-out')
  })

  it('passes empty stdin when left command errors with null stdout', async () => {
    const calls: { text: string; stdinBytes: string; stdinIsNull: boolean }[] = []
    const execute: ExecuteNodeFn = async (nd, _session, stdin) => {
      const stdinIsNull = stdin === null
      const stdinBytes = decode(await materialize(stdin))
      calls.push({ text: nd.text, stdinBytes, stdinIsNull })
      if (nd.text === 'left') {
        return [
          null,
          new IOResult({ stderr: encode('boom'), exitCode: 1 }),
          new ExecutionNode({ command: nd.text, exitCode: 1 }),
        ]
      }
      return [
        encode(`${nd.text}-out`),
        new IOResult({ exitCode: 0 }),
        new ExecutionNode({ command: nd.text, exitCode: 0 }),
      ]
    }

    await handlePipe(
      execute,
      [node('left'), node('right')],
      new EvaluationContext(new SessionState({ sessionId: 'test' })),
      noDispatch,
    )
    const right = calls.find((c) => c.text === 'right')
    expect(right?.stdinIsNull).toBe(false)
    expect(right?.stdinBytes).toBe('')
  })

  it('shows every segment the status the pipeline started with', async () => {
    const s = new SessionState({ sessionId: 'test' })
    s.lastExitCode = 1
    const seen: number[] = []
    const execute: ExecuteNodeFn = (nd, session) => {
      seen.push(session.session.lastExitCode)
      // An inner statement of a compound segment lands its own status.
      session.session.lastExitCode = 0
      return Promise.resolve([
        null,
        new IOResult({ exitCode: 0 }),
        new ExecutionNode({ command: nd.text, exitCode: 0 }),
      ])
    }
    await handlePipe(execute, [node('a'), node('b')], new EvaluationContext(s), noDispatch)
    expect(seen).toEqual([1, 1])
  })

  it('expands $? in a segment to the pre-pipeline status', async () => {
    // bash 5.2: each segment is a child of the shell as it stood before
    // the pipeline, so `$?` is the pre-pipeline status even after a
    // sibling segment ran a compound command or a function.
    const { ws } = makeIntegrationWS()
    try {
      for (const line of [
        'false; { true; } | echo $?',
        'f() { true; }; false; f | echo $?',
        'false; true | echo $?',
      ]) {
        const io = await ws.shell(line)
        expect([io.stdoutText, io.exitCode], line).toEqual(['1\n', 0])
      }
      expect((await ws.shell('false; { false; } | true; echo $?')).stdoutText).toBe('0\n')
    } finally {
      await ws.close()
    }
  })

  it('concatenates stderr from all stages into the final IOResult', async () => {
    const execute: ExecuteNodeFn = (nd) =>
      Promise.resolve<[Uint8Array | null, IOResult, ExecutionNode]>([
        null,
        new IOResult({ stderr: encode(`${nd.text}-err;`), exitCode: 0 }),
        new ExecutionNode({ command: nd.text, exitCode: 0 }),
      ])
    const [, io] = await handlePipe(
      execute,
      [node('a'), node('b')],
      new EvaluationContext(new SessionState({ sessionId: 'test' })),
      noDispatch,
    )
    expect(decode(await materialize(io.stderr))).toBe('a-err;b-err;')
  })
})

describe('handleConnection (&&, ||, ;)', () => {
  const leftOK: ExecuteNodeFn = () =>
    Promise.resolve([
      encode('left'),
      new IOResult({ exitCode: 0 }),
      new ExecutionNode({ exitCode: 0 }),
    ])
  const leftFail: ExecuteNodeFn = () =>
    Promise.resolve([
      encode('left'),
      new IOResult({ exitCode: 7 }),
      new ExecutionNode({ exitCode: 7 }),
    ])
  const right: ExecuteNodeFn = () =>
    Promise.resolve([
      encode('right'),
      new IOResult({ exitCode: 0 }),
      new ExecutionNode({ exitCode: 0 }),
    ])

  const pickLR = (l: ExecuteNodeFn, r: ExecuteNodeFn): ExecuteNodeFn => {
    let first = true
    return async (nd, s, i, cs) => {
      const fn = first ? l : r
      first = false
      return fn(nd, s, i, cs)
    }
  }

  it('&& runs right when left exits 0', async () => {
    const s = new SessionState({ sessionId: 'test' })
    const [stdout, io] = await handleConnection(
      pickLR(leftOK, right),
      node('l'),
      NT.AND,
      node('r'),
      new EvaluationContext(s),
    )
    expect(io.exitCode).toBe(0)
    expect(decode(await materialize(stdout))).toBe('leftright')
  })

  it('&& short-circuits when left fails', async () => {
    let rightCalled = false
    const leftFailFn: ExecuteNodeFn = () =>
      Promise.resolve([
        encode('L'),
        new IOResult({ exitCode: 9 }),
        new ExecutionNode({ exitCode: 9 }),
      ])
    const rightFn: ExecuteNodeFn = () => {
      rightCalled = true
      return Promise.resolve([null, new IOResult(), new ExecutionNode()])
    }
    const s = new SessionState({ sessionId: 'test' })
    const [, io] = await handleConnection(
      pickLR(leftFailFn, rightFn),
      node('l'),
      NT.AND,
      node('r'),
      new EvaluationContext(s),
    )
    expect(io.exitCode).toBe(9)
    expect(rightCalled).toBe(false)
  })

  it('|| runs right only when left fails', async () => {
    const s = new SessionState({ sessionId: 'test' })
    const [, io] = await handleConnection(
      pickLR(leftFail, right),
      node('l'),
      NT.OR,
      node('r'),
      new EvaluationContext(s),
    )
    expect(io.exitCode).toBe(0)
  })

  it('|| short-circuits when left succeeds', async () => {
    let rightCalled = false
    const rightFn: ExecuteNodeFn = () => {
      rightCalled = true
      return Promise.resolve([null, new IOResult(), new ExecutionNode()])
    }
    const s = new SessionState({ sessionId: 'test' })
    await handleConnection(
      pickLR(leftOK, rightFn),
      node('l'),
      NT.OR,
      node('r'),
      new EvaluationContext(s),
    )
    expect(rightCalled).toBe(false)
  })

  it('; runs both regardless of left exit code', async () => {
    let rightCalled = false
    const rightFn: ExecuteNodeFn = () => {
      rightCalled = true
      return Promise.resolve([encode('r'), new IOResult(), new ExecutionNode()])
    }
    const s = new SessionState({ sessionId: 'test' })
    await handleConnection(
      pickLR(leftFail, rightFn),
      node('l'),
      NT.SEMI,
      node('r'),
      new EvaluationContext(s),
    )
    expect(rightCalled).toBe(true)
  })
})

describe('handleSubshell', () => {
  it('runs multiple body statements and merges their IOResults', async () => {
    const s = new SessionState({ sessionId: 'test' })
    let i = 0
    const execute: ExecuteNodeFn = () => {
      i++
      return Promise.resolve([
        encode(`s${i.toString()}`),
        new IOResult({ exitCode: i }),
        new ExecutionNode(),
      ])
    }
    const [stdout, io] = await handleSubshell(
      buildDeps(),
      execute,
      [node('a'), node('b')],
      childContext(new EvaluationContext(s)),
    )
    expect(io.exitCode).toBe(2)
    expect(decode(await materialize(stdout))).toBe('s1s2')
  })

  it('seeds lastExitCode between body commands for $?', async () => {
    const s = new SessionState({ sessionId: 'test' })
    s.lastExitCode = 0
    const seen: number[] = []
    const execute: ExecuteNodeFn = (nd, session) => {
      seen.push(session.session.lastExitCode)
      const code = nd.text === 'a' ? 7 : 0
      return Promise.resolve([
        null,
        new IOResult({ exitCode: code }),
        new ExecutionNode({ command: nd.text, exitCode: code }),
      ])
    }
    await handleSubshell(
      buildDeps(),
      execute,
      [node('a'), node('b')],
      childContext(new EvaluationContext(s)),
    )
    expect(seen).toEqual([0, 7])
    expect(s.lastExitCode).toBe(0)
  })
})

it.each(['abort', 'timeout'])('closes a pipeline source on %s through wrappers', async (kind) => {
  const { asyncChain } = await import('../../io/stream.ts')
  let closed = false
  async function* source() {
    await Promise.resolve()
    try {
      yield encode('first')
      yield encode('rest')
    } finally {
      closed = true
    }
  }
  const input = source()
  const failure =
    kind === 'abort'
      ? new DOMException('cancelled', 'AbortError')
      : new CommandTimeoutError('wc', 1)
  const execute: ExecuteNodeFn = async (nd, _session, stdin) => {
    if (nd.text === 'cat')
      return [asyncChain([input]), new IOResult(), new ExecutionNode({ command: 'cat' })]
    if (stdin === null || stdin instanceof Uint8Array) throw new Error('expected stream')
    await stdin[Symbol.asyncIterator]().next()
    throw failure
  }
  await expect(
    handlePipe(
      execute,
      [node('cat'), node('wc')],
      new EvaluationContext(new SessionState({ sessionId: 'test' })),
      noDispatch,
    ),
  ).rejects.toBe(failure)
  expect(closed).toBe(true)
})

// A pipeline's stage is a process of its own, which a signal stops whole: in a
// job, whose shell ignores INT, an INT to the group stops the stage, so what
// the stage runs learns the signal it was stopped with.
it("a stage in a job is stopped with the group's signal", async () => {
  const seen: (number | null)[] = []
  const { outcome } = await simulate(1, async (_gate, afterwards) => {
    const ws = new Workspace({ '/m': [new RAMVFS(), MountMode.WRITE] }, { mode: MountMode.WRITE })
    afterwards(() => ws.close())
    ws.registerCli(
      'hang',
      new CLI({
        spec: new CommandSpec({ name: 'hang' }),
        handlers: {
          '': new CLIHandler({
            fn: (_client, _paths, _texts, ctx) => {
              const runner = currentCaller().process
              return new Promise((_resolve, reject) => {
                ctx.signal?.addEventListener(
                  'abort',
                  () => {
                    seen.push(stopSignal(runner))
                    reject(makeAbortError(ctx.signal))
                  },
                  { once: true },
                )
              })
            },
          }),
        },
      }),
    )
    const io = await ws.shell(
      "timeout -s INT 0.2 bash -c '{ seq 1 | hang; echo ${PIPESTATUS[@]} > /m/p; } & wait'; " +
        'sleep 0.2; cat /m/p',
    )
    return new TextDecoder().decode(io.stdout)
  })
  expect(outcome).toBe('0 130\n')
  expect(seen).toEqual([2])
})

it("streams a stage's stderr as it is written", async () => {
  const ws = new Workspace({ '/': new RAMVFS() }, { mode: MountMode.WRITE })
  try {
    const execution = await ws.shell('{ echo e1 >&2; echo o1; } | cat; echo o2', { stream: true })
    const events: [string, string][] = []
    for await (const event of execution.events)
      events.push([event.stream, new TextDecoder().decode(event.data)])
    await execution.wait()
    expect(events).toEqual([
      ['stderr', 'e1\n'],
      ['stdout', 'o1\n'],
      ['stdout', 'o2\n'],
    ])
  } finally {
    await ws.close()
  }
})

// The last stage writes to the shell's own fds as bash's does, so under a
// `2>&1` around the pipeline what it prints keeps its order (bash 5.2.37 on
// debian:stable-slim). Mirrors Python's
// test_the_last_stage_keeps_its_stdout_and_stderr_in_order.
it.each([
  '{ echo 1; echo e >&2; echo 3; }',
  '( echo 1; echo e >&2; echo 3 )',
  '{ cat /dev/null; echo 1; echo e >&2; echo 3; }',
  'while :; do echo 1; echo e >&2; echo 3; break; done',
])('keeps the last stage stdout and stderr in order: %s', async (stage) => {
  const ws = new Workspace({ '/': new RAMVFS() }, { mode: MountMode.WRITE })
  try {
    const io = await ws.shell(`{ true | ${stage}; } 2>&1`)
    expect(io.stdoutText).toBe('1\ne\n3\n')
  } finally {
    await ws.close()
  }
})

// The stage's stderr waits only until its stdout has been handed on, never
// until the outer reader asks for more: that reader waits for a file the
// stage writes after its stderr (bash 5.2.37 on debian:stable-slim). Mirrors
// Python's test_the_last_stage_s_stderr_waits_for_no_reader_downstream.
it("waits for no reader downstream before the last stage's stderr", async () => {
  const ws = new Workspace({ '/': new RAMVFS() }, { mode: MountMode.WRITE })
  try {
    const io = await ws.shell(
      '{ true | { echo x; echo err >&2; : > /ready; }; }' +
        ' | { read x; until [ -e /ready ]; do sleep 0.01; done; echo "got $x"; }',
    )
    expect([io.stdoutText, io.stderrText]).toEqual(['got x\n', 'err\n'])
  } finally {
    await ws.close()
  }
}, 10000)

// The last stage writes to the shell's own stdout, so once its reader has left
// (yes died of it first) the stage dies of SIGPIPE, or fails its write with
// PIPE ignored, and the shell goes on (bash 5.2.37 on debian:stable-slim).
// Mirrors Python's test_a_pipeline_whose_reader_left_ends_alone.
it.each([
  ['yes; seq 3 | cat; echo "st=$?" >&2', 'st=141\n'],
  [`yes; bash -c 'seq 3 | cat; echo "st=$?" >&2'; echo "o=$?" >&2`, 'st=141\no=0\n'],
  ['yes; ( seq 3 | cat; echo "st=$?" >&2 ); echo "o=$?" >&2', 'st=141\no=0\n'],
  ['yes; seq 3 | echo hi; echo "st=$?" >&2', 'st=141\n'],
  ['yes; seq 3 | true; echo "st=$?" >&2', 'st=0\n'],
  [
    `trap '' PIPE; yes 2>/dev/null; seq 3 | cat; echo "st=$?" >&2`,
    'cat: write error: Broken pipe\nst=1\n',
  ],
])('a pipeline whose reader left ends alone: %s', async (group, said) => {
  const ws = new Workspace({ '/': new RAMVFS() }, { mode: MountMode.WRITE })
  try {
    const io = await ws.shell(`{ ${group}; } | head -n1 >/dev/null; echo "\${PIPESTATUS[*]}"`)
    expect([io.stdoutText, io.stderrText]).toEqual(['0 0\n', said])
  } finally {
    await ws.close()
  }
})

// Under lastpipe the shell runs the last stage itself: a builtin there writes
// as the shell, which the closed pipe ends, and a program it runs dies alone
// (bash 5.2.37 on debian:stable-slim). Mirrors Python's
// test_lastpipe_s_last_stage_writes_as_its_shell.
it.each([
  ['echo x', '141 0', ''],
  ['cat', '0 0', 'survived\n'],
])("lastpipe's last stage writes as its shell: %s", async (last, status, said) => {
  const ws = new Workspace({ '/': new RAMVFS() }, { mode: MountMode.WRITE })
  try {
    const io = await ws.shell(
      `{ shopt -s lastpipe; yes; printf '' | ${last}; echo survived >&2; } | head -n1 >/dev/null; echo "\${PIPESTATUS[*]}"`,
    )
    expect([io.stdoutText, io.stderrText]).toEqual([`${status}\n`, said])
  } finally {
    await ws.close()
  }
})

/** Where a pipeline writes, its reader gone before it takes a write. */
class LeftBeforeTaking extends JobConsole {
  constructor(private readonly refusal: PipeClosed) {
    super()
  }

  override async emit(channel: Channel, data: Uint8Array): Promise<void> {
    if (channel === Channel.STDOUT) throw this.refusal
    await super.emit(channel, data)
  }
}

const RUNNING = '[1]+  Running                 sleep 100 &\n'
const OWN = '[1]+  Running                 sleep 1 &\n'

// Each line comes after `sleep 100 &` on a line of its own, and before `jobs`
// on another. bash forks a stage with none of its shell's jobs, so nothing it
// runs waits for them or reaches them. A stage that is one command still lists
// them while its words expand, a `<( )` among them for as long as it runs, and
// as it runs when it is `jobs`. The last stage under `lastpipe` is the shell
// itself. Mirrors Python's test_a_stage_knows_only_the_jobs_it_started.
it.each([
  ['{ sleep 1 & wait; jobs; echo x; } | cat', 'x\n' + RUNNING],
  ['f() { sleep 1 & wait; jobs; echo x; }; f | cat', 'x\n' + RUNNING],
  ['true | { sleep 1 & jobs; wait; }', OWN + RUNNING],
  ['true | { sleep 1 & jobs; wait; } 2>&1 | cat', OWN + RUNNING],
  ['{ sleep 1 & jobs; wait; } 2>/dev/null |& cat', OWN + RUNNING],
  ['{ sleep 1 & jobs | cat; } | cat', OWN + RUNNING],
  ['{ trap wait EXIT; sleep 1 & jobs; } | cat', OWN + RUNNING],
  ['{ sleep 9 >/dev/null & } | cat; wait %2; echo $?', '127\n' + RUNNING],
  ['wait | cat; wait %1 | cat; echo ${PIPESTATUS[0]}', '127\n' + RUNNING],
  ['{ wait -n; echo $?; wait $!; echo $?; } | cat', '127\n127\n' + RUNNING],
  ['{ disown -a; kill %1; echo $?; } | cat', '1\n' + RUNNING],
  ['eval jobs | cat; { jobs 2>&1; } |& cat', RUNNING],
  ['jobs | cat; command jobs 2>&1 | cat; j=jobs; $j | cat', RUNNING.repeat(4)],
  ['jobs -n | cat; jobs -n', RUNNING.repeat(3)],
  ['echo "$(jobs)" | cat; cat <<< "$(jobs)" | cat', RUNNING.repeat(3)],
  ['f() { echo "$1"; jobs; }; f "$(jobs)" | cat', RUNNING.repeat(2)],
  ['f() { cat "$1"; }; f <(sleep 1; jobs) | cat', RUNNING.repeat(2)],
  ['f() { sleep 1 & cat "$1"; }; f <(sleep 2; jobs) | cat', RUNNING.repeat(2)],
  ['eval cat <(sleep 1; jobs) | cat', RUNNING.repeat(2)],
  ['f() { :; }; : | f > "/x$(jobs | wc -l)" | cat; echo /x*', '/x0\n' + RUNNING],
  ['for x in "<$(jobs)>"; do echo "$x"; done | cat', '<>\n' + RUNNING],
  ['shopt -s lastpipe; true | { wait; echo x; }', 'x\n'],
  ['shopt -s lastpipe; true | disown -a', ''],
])('a stage knows only the jobs it started: %s', async (line, said) => {
  const lines = shellLines(() => new RAMVFS(), 'sleep 100 &', line, 'jobs')
  const { outcome } = await simulate(1, lines)
  expect(outcome.map(([stdout]) => stdout).join('')).toBe(said)
})

/** A stage that writes `x` and exits 0. */
const writesX: ExecuteNodeFn = (nd) =>
  Promise.resolve([
    encode('x'),
    new IOResult({ exitCode: 0 }),
    new ExecutionNode({ command: nd.text, exitCode: 0 }),
  ])

/** A two-stage pipeline of `writesX` into `sink`. */
const pipeInto = (sink: JobConsole) =>
  handlePipe(
    writesX,
    [node('a'), node('b')],
    new EvaluationContext(new SessionState({ sessionId: 't' })),
    noDispatch,
    null,
    null,
    undefined,
    undefined,
    null,
    undefined,
    sink,
  )

// The last stage wrote before the pipeline's reader left, which drops it as a
// kernel pipe drops what its reader never read: the pipeline ends with the
// stage's own status and its shell goes on. A line that ended beneath the
// write ends the pipeline with it. Mirrors Python's
// test_a_reader_that_left_drops_what_the_last_stage_wrote.
it('drops what the last stage wrote once its reader left', async () => {
  const [stdout, io] = await pipeInto(new LeftBeforeTaking(new PipeClosed()))
  expect([stdout, io.exitCode]).toEqual([null, 0])
  await expect(pipeInto(new LeftBeforeTaking(new LineEnded()))).rejects.toBeInstanceOf(LineEnded)
})

const SEQ_FAILS = 'seq: write error: Broken pipe\n'

// Under `trap '' PIPE`, which each program inherits, a write the reader left
// fails: a program says so in its own words and ends with its own status,
// through a wrapper too (bash 5.2.37 on debian:stable-slim). Mirrors Python's
// test_an_ignored_pipe_fails_a_writers_write_in_its_own_words.
it.each([
  ['seq 1000000', SEQ_FAILS, 1],
  ['yes', 'yes: standard output: Broken pipe\n', 1],
  ['cat /big', 'cat: write error: Broken pipe\n', 1],
  ['sort /big', "sort: write failed: 'standard output': Broken pipe\nsort: write error\n", 2],
  [
    "awk 'BEGIN{for(;;)print 1}'",
    'awk: write failure (Broken pipe)\nawk: close failed on file "/dev/stdout" (Broken pipe)\n',
    2,
  ],
  ['tee </big', '', 0],
  ['nice seq 1000000', SEQ_FAILS, 1],
  ['env LC_ALL=C seq 1000000', SEQ_FAILS, 1],
  ['timeout 5 seq 1000000', SEQ_FAILS, 1],
  ["printf '%s\\n' $(seq 30000)", 'bash: line 1: printf: write error: Broken pipe\n', 1],
  ["command printf '%s\\n' $(seq 30000)", 'bash: line 1: printf: write error: Broken pipe\n', 1],
  [
    'command sort /big',
    "sort: write failed: 'standard output': Broken pipe\nsort: write error\n",
    2,
  ],
])('an ignored PIPE fails a write in the writer own words: %s', async (writer, said, status) => {
  const ws = new Workspace({ '/': new RAMVFS() }, { mode: MountMode.WRITE })
  try {
    await ws.shell('seq 200000 > /big')
    const io = await ws.shell(
      `trap '' PIPE; ${writer} | head -c1 >/dev/null; echo "st=\${PIPESTATUS[0]}"`,
    )
    expect([io.stdoutText, io.stderrText]).toEqual([`st=${String(status)}\n`, said])
  } finally {
    await ws.close()
  }
})

// `timeout` ends as its program does, one that ended before its reader left
// too, and the printf builtin runs ahead into the pipe as seq does, so the
// reader leaving fails a later write (bash 5.2.37 on debian:stable-slim).
// Mirrors Python's test_a_writer_whose_reader_left_ends_as_bash_s_does.
it.each([
  ['timeout 5 seq 1000000', 'head -c1', 141],
  ["printf '%s\\n' $(seq 30000)", 'head -c1', 141],
  ['timeout 5 false', 'true', 1],
  ['timeout 5 true', 'true', 0],
])('a writer whose reader left ends as bash does: %s | %s', async (writer, reader, status) => {
  const ws = new Workspace({ '/': new RAMVFS() }, { mode: MountMode.WRITE })
  try {
    const io = await ws.shell(`${writer} | ${reader} >/dev/null; echo "st=\${PIPESTATUS[0]}"`)
    expect([io.stdoutText, io.stderrText]).toEqual([`st=${String(status)}\n`, ''])
  } finally {
    await ws.close()
  }
})

// A signal ended timeout's command before its reader left, so timeout ends as
// the command did, 128 plus the signal, though the reader left before timeout
// had read what the command printed: that read is held until the reader
// leaves (bash 5.2.37 on debian:stable-slim). A reader that leaves a stream
// early waits for the signal to end the command, which asyncio's order gives
// Python's test_timeout_keeps_a_signal_s_status_once_its_reader_left.
it("timeout keeps a signal's status once its reader left", async () => {
  const left = new WeakMap<PipeConsole, { at: Promise<void>; open: () => void }>()
  const gone = (sink: PipeConsole): { at: Promise<void>; open: () => void } => {
    const known = left.get(sink)
    if (known !== undefined) return known
    let open = (): void => undefined
    const at = new Promise<void>((resolve) => {
      open = resolve
    })
    const made = { at, open }
    left.set(sink, made)
    return made
  }
  // eslint-disable-next-line @typescript-eslint/unbound-method
  const closeReader = PipeConsole.prototype.closeReader
  const closing = vi.spyOn(PipeConsole.prototype, 'closeReader').mockImplementation(function (
    this: PipeConsole,
  ): void {
    closeReader.call(this)
    gone(this).open()
  })
  const held = vi.spyOn(PipeConsole.prototype, 'snapshot').mockImplementation(async function (
    this: PipeConsole,
    channel: Channel | null = null,
  ): Promise<Uint8Array> {
    if (channel === Channel.STDOUT) await gone(this).at
    return await JobConsole.prototype.snapshot.call(this, channel)
  })
  let signalled = (): void => undefined
  const killed = new Promise<void>((resolve) => {
    signalled = resolve
  })
  const handle = ProcessHandle.prototype as unknown as { settle: (...args: unknown[]) => unknown }
  const settle = handle.settle
  const settling = vi.spyOn(handle, 'settle').mockImplementation(function (
    this: ProcessHandle,
    ...args: unknown[]
  ): unknown {
    const made = settle.apply(this, args)
    if (this.endedBy !== null) signalled()
    return made
  })
  const reading = new WeakSet<OutputStream>()
  // eslint-disable-next-line @typescript-eslint/unbound-method
  const next = OutputStream.prototype.next
  const pulling = vi.spyOn(OutputStream.prototype, 'next').mockImplementation(async function (
    this: OutputStream,
  ): Promise<IteratorResult<Uint8Array>> {
    reading.add(this)
    try {
      return await next.call(this)
    } finally {
      reading.delete(this)
    }
  })
  // eslint-disable-next-line @typescript-eslint/unbound-method
  const stop = OutputStream.prototype.return
  const leaving = vi.spyOn(OutputStream.prototype, 'return').mockImplementation(async function (
    this: OutputStream,
  ): Promise<IteratorResult<Uint8Array>> {
    const open = (this as unknown as { closing: unknown }).closing === null
    if (open && !reading.has(this)) await killed
    return await stop.call(this)
  })
  const ws = new Workspace({ '/': new RAMVFS() }, { mode: MountMode.WRITE })
  try {
    const io = await ws.shell(
      `timeout 5 bash -c 'seq 100; kill $$' | head -n1 >/dev/null; echo "st=\${PIPESTATUS[0]}"`,
    )
    expect([io.stdoutText, io.stderrText]).toEqual(['st=143\n', ''])
  } finally {
    closing.mockRestore()
    held.mockRestore()
    settling.mockRestore()
    pulling.mockRestore()
    leaving.mockRestore()
    await ws.close()
  }
})

// Mirrors python's test_a_writer_goes_on_into_the_room_its_pipe_had.
class Heard implements Policy {
  postCommand(_ctx: CommandResultContext): Action | null {
    return null
  }
}

it('runs a steady writer on into the room its pipe had once the reader leaves', async () => {
  const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
  try {
    await ws.shell("echo aaa > /data/a; head -c 70000 /dev/zero | tr '\\0' x > /data/big")
    const short = await ws.shell(
      'cat /data/a /data/a | tee /data/copy | head -c 1 >/dev/null; echo "${PIPESTATUS[*]}"; cat /data/copy',
    )
    expect(short.stdoutText).toBe('0 0 0\naaa\naaa\n')
    for (const writer of ["printf 'aaa\\n'", 'echo aaa']) {
      const made = await ws.shell(
        `${writer} | cat - /data/a | tee /data/copy | head -c 1 >/dev/null; echo "\${PIPESTATUS[*]}"; cat /data/copy`,
      )
      expect(made.stdoutText, writer).toBe('0 0 0 0\naaa\naaa\n')
    }
    const long = await ws.shell(
      'cat /data/big /data/a | head -c 1 >/dev/null; echo "${PIPESTATUS[*]}"',
    )
    expect(long.stdoutText).toBe('141 0\n')
    const followed = await ws.shell('tail -f /data/a | grep a | head -c 1')
    const substituted = await ws.shell('cat <(tail -f /data/a) | head -c 1')
    const passed = await ws.shell('f() { cat "$1" | head -c 1; }; f <(tail -f /data/a)')
    expect([followed.stdoutText, substituted.stdoutText, passed.stdoutText]).toEqual([
      'a',
      'a',
      'a',
    ])
    ws.policies.add(new Heard())
    const heard = await ws.shell(
      'cat /data/a /data/a | tee /data/copy | head -c 1 >/dev/null; echo "${PIPESTATUS[*]}"; cat /data/copy',
    )
    expect(heard.stdoutText).toBe('0 0 0\naaa\naaa\n')
  } finally {
    await ws.close()
  }
  const staged = new Workspace(
    { '/data': new RAMVFS() },
    { mode: MountMode.WRITE, write: 'staged' },
  )
  try {
    const landed = await staged.shell(
      'echo aaa > /data/a; cat /data/a /data/a | tee /data/copy | head -c 1 >/dev/null; echo "${PIPESTATUS[*]}"; cat /data/copy',
    )
    expect(landed.stdoutText).toBe('0 0 0\naaa\naaa\n')
  } finally {
    await staged.close()
  }
})

// The first stage writes, waits until the last one is gone, and may write
// again; the last one reads only once the first has run two commands.
const GONE = 'until [ -s last ] && ! kill -0 $(cat last) 2>/dev/null; do sleep 0.01; done'
const GONE_FILE = 'until [ -e gone ]; do sleep 0.01; done'
const FIRST = `echo a; echo b; : > go; ${GONE}`
const LAST = 'echo $BASHPID > last'
const LATE = `{ ${LAST}; until [ -e go ]; do sleep 0.01; done; head -c 1 >/dev/null; }`
// Its `cat` goes on past its reader until the line says it is done.
const PAST =
  '{ echo x; echo y; until [ -e done ]; do sleep 0.01; done; } | cat | ' +
  `{ ${LAST}; head -n 1 >/dev/null; }`

// Mirrors python's test_a_stage_past_its_reader_ends_as_bash_s_does.
it.each([
  ['a burst', '{ echo a; echo b; echo c; } | cat | head -c 1 >/dev/null', '0 0 0'],
  [
    'a quick loop',
    'for i in 1 2 3 4 5 6 7 8 9; do echo x$i; done | sed s/x/y/ | head -n 1 >/dev/null',
    '0 0 0',
  ],
  ['one write more', `{ ${FIRST}; echo c; } | cat | ${LATE}`, '0 141 0'],
  [
    'one write more after a busy wait',
    '{ echo a; until [ -s last ]; do :; done; while kill -0 $(cat last); do :; done; echo b; } ' +
      `2>/dev/null | cat | { ${LAST}; sleep 0.01; head -c 1 >/dev/null; }`,
    '0 141 0',
  ],
  ['a loop', `{ ${FIRST}; while :; do echo c; sleep 0.01; done; } | cat | ${LATE}`, '141 141 0'],
  ['its input ends', `{ ${FIRST}; } | cat - nosuch 2>/dev/null | ${LATE}`, '0 1 0'],
  ['two in a row', `{ ${FIRST}; echo c; } | cat | cat | ${LATE}`, '0 0 141 0'],
  ['a group', `{ ${FIRST}; echo c; } | { cat; } | ${LATE}`, '0 141 0'],
  ['a group that passes a pipeline on', `{ { ${FIRST}; echo c; } | cat; } | ${LATE}`, '141 0'],
  ['a nested shell', `bash -c '${FIRST}; echo c' | cat | ${LATE}`, '0 141 0'],
  [
    'a program that has ended',
    `{ timeout 5 true && ${FIRST}; echo c; } | cat | ${LATE}`,
    '0 141 0',
  ],
  ['a function', `f() { ${FIRST}; echo c; }; f | cat | ${LATE}`, '0 141 0'],
  [
    'a pipeline',
    `{ echo a | cat; ${GONE}; echo b | cat; } | cat | { ${LAST}; head -c 1 >/dev/null; }`,
    '0 141 0',
  ],
  [
    'stderr',
    `{ echo a >&2; echo b >&2; : > go; ${GONE}; echo c >&2; } 2>&1 | cat | ${LATE}`,
    '0 141 0',
  ],
  ['a substitution', `cat <(${FIRST}; echo c) | ${LATE}`, '141 0'],
  [
    'its files',
    'for i in 1 2 3 4 5; do head -c 20000 /dev/zero > f$i; done; ' +
      '{ echo x; cat f1 f2 f3 f4 f5; } | head -c 1 >/dev/null',
    '141 0',
  ],
])(
  'ends a stage past its reader as bash does: %s',
  async (_name, line, status) => {
    // What was written by the time its reader left was on its way to it, and
    // what a command writes after that breaks its pipe; it ends as itself when
    // its input does (bash 5.2.37 on debian:stable-slim).
    const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
    try {
      const io = await ws.shell(`cd /data; ${line}; echo "\${PIPESTATUS[*]}"`)
      expect([io.stdoutText, io.stderrText]).toEqual([`${status}\n`, ''])
    } finally {
      await ws.close()
    }
  },
  10_000,
)

// Mirrors python's test_a_program_starts_once_its_readers_have_gone_on.
it.each([
  ['cat f | true', '141 0'],
  ['{ echo a; echo b; } | true', '0 0'],
  ['{ echo a; cat f; } | head -n 1 >/dev/null', '141 0'],
  ['{ cat f; cat f; } | cat | head -n 1 >/dev/null', '0 141 0'],
  [
    'for i in 1 2 3; do cat f; done | while read x; do echo $x; done | head -n 1 >/dev/null',
    '141 141 0',
  ],
  ['{ echo a; sleep 0.02; echo b; echo c; sleep 60; } | { echo d; cat; } | true', '141 141 0'],
])(
  'starts a program once its readers have gone on: %s',
  async (line, said) => {
    // A process takes longer to start than the ones down the line take to read
    // what was written before it, and to leave, where a builtin writes sooner
    // (bash 5.2.37 on debian:stable-slim).
    const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
    try {
      const io = await ws.shell(`cd /data; seq 3 > f; ${line}; echo "\${PIPESTATUS[*]}"`)
      expect(io.stdoutText).toBe(`${said}\n`)
    } finally {
      await ws.close()
    }
  },
  10_000,
)

// Mirrors python's test_a_stage_writes_what_it_has_before_its_reader_leaves.
it.each([
  ['{ echo a; echo b; } | true', '0 0'],
  ['f() { echo a; echo b; echo c; }; f | grep -q a', '0 0'],
  ['{ echo a; echo b; echo c; } | head -n 1 >/dev/null', '0 0'],
  ['cat <(echo a; echo b) | head -n 1 >/dev/null', '0 0'],
  ['{ echo a; echo b; } | while read x; do echo $x; done | head -n 1 >/dev/null', '0 0 0'],
  ['{ echo a; cat f; } | head -n 1 >/dev/null', '141 0'],
])(
  'lets a stage write what it has before its reader leaves: %s',
  async (line, said) => {
    // Also on a host so slow that every command would give its turn up for
    // time (bash 5.2.37 on debian:stable-slim).
    let now = 0
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => (now += YIELD_INTERVAL))
    const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
    try {
      const io = await ws.shell(`cd /data; seq 3 > f; ${line}; echo "\${PIPESTATUS[*]}"`)
      expect(io.stdoutText).toBe(`${said}\n`)
    } finally {
      clock.mockRestore()
      await ws.close()
    }
  },
  10_000,
)

// Mirrors python's test_a_pipeline_killed_as_it_starts_is_gone_by_the_next_line.
it('leaves nothing of a pipeline killed as it starts to the next line', async () => {
  // Its last command never reads, so the first may still wait for it.
  const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
  try {
    await ws.shell('sleep 60 | sleep 60 & kill $(jobs -p) $!')
    const io = await ws.shell('ps -o cmd=')
    expect(io.stdoutText).toBe('ps -o cmd=\n')
  } finally {
    await ws.close()
  }
})

// Mirrors python's test_a_stage_past_its_reader_leaves_the_rest_as_bash_s_does.
it('leaves the rest as a stage past its reader does in bash', async () => {
  // Of commands reading one input in turn, the one that ends takes what ended
  // it with it, and under `trap '' PIPE` its write fails instead (bash 5.2.37
  // on debian:stable-slim).
  const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
  try {
    const io = await ws.shell(
      `cd /data; { ${FIRST}; echo c; until [ -e next ]; do sleep 0.01; done; echo d; } | ` +
        `{ cat | ${LATE}; echo in \${PIPESTATUS[*]}; : > next; cat; }; rm go last; ` +
        `trap '' PIPE; { ${FIRST}; echo c; } | cat | ${LATE}; ` +
        'echo "${PIPESTATUS[*]}"',
    )
    expect([io.stdoutText, io.stderrText]).toEqual([
      'in 141 0\nd\n0 1 0\n',
      'cat: write error: Broken pipe\n',
    ])
  } finally {
    await ws.close()
  }
}, 10_000)

// Mirrors python's test_a_stage_past_its_reader_waits_for_no_job.
it.each([
  ['{ sleep 60 & echo a; echo b; } | cat | head -n 1', 'a\n0 0 0'],
  ['{ sleep 60 & for i in a b; do echo $i; done; } | cat | head -n 1', 'a\n0 0 0'],
  ['cat <(sleep 60 & echo a; echo b) | head -n 1', 'a\n0 0'],
  ['{ sleep 60 & yes; } | head -c 1 >/dev/null', '141 0'],
])(
  'waits for no job past its reader: %s',
  async (line, said) => {
    // bash prints the same, the first three once the sleep they wait for ends.
    const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
    try {
      const io = await ws.shell(`${line}; echo "\${PIPESTATUS[*]}"`)
      expect(io.stdoutText).toBe(`${said}\n`)
    } finally {
      await ws.close()
    }
  },
  10_000,
)

// Mirrors python's test_a_stage_past_its_reader_ends_at_a_job_s_write.
it.each([
  ['a job', `(${GONE_FILE}; echo b; echo c > all) & echo a; : > go`, '0 141 0 c'],
  [
    'a job the group waits for',
    `(${GONE_FILE}; echo b; echo c > all) & echo a; : > go; ` +
      'until [ -s all ]; do sleep 0.01; done; sleep 0.01; echo d',
    '141 141 0 c',
  ],
  ['a job that ended', `sleep 0.01 & wait $!; echo c > all; ${FIRST}; echo b`, '0 141 0 c'],
])(
  'ends a stage past its reader at the write of %s',
  async (_name, feed, said) => {
    // The job goes on past that write, as in bash.
    const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
    try {
      await ws.shell('cd /data')
      const io = await ws.shell(
        `{ ${GONE}; : > gone; } & { ${feed}; } | cat | ${LATE}; ` +
          'said="${PIPESTATUS[*]}"; until [ -s all ]; do sleep 0.01; done; echo "$said $(cat all)"',
      )
      expect(io.stdoutText).toBe(`${said}\n`)
    } finally {
      await ws.close()
    }
  },
  10_000,
)

// Mirrors python's test_a_stage_past_its_reader_answers_a_refused_write.
it.each([
  ['{ FEED; } | tee all', 'echo c', '0 141 0 a b'],
  ['tee all < <(FEED)', 'echo c', '141 0 a b'],
  ['{ FEED; } | tee -p all', 'echo c; echo d', '0 0 0 a b c d'],
  ["{ FEED; } | sed -u 'w all'", 'echo c', '0 141 0 a b c'],
  ['{ FEED; } | rg --line-buffered .', 'echo c', '0 1 0'],
  ['{ FEED; } | rg --line-buffered b', ':', '0 0 0'],
  [
    'echo z > z; rg --line-buffered -j1 . z - < <(FEED)',
    'echo c; until [ -e never ]; do sleep 0.01; done',
    '0 0',
  ],
])(
  'answers a refused write past its reader: %s',
  async (command, more, said) => {
    // tee writes to its stdout before its files and sed after them, tee -p
    // goes on without its stdout, and ripgrep counts for nothing the search
    // whose write was refused (coreutils 9.7 and sed 4.9 on
    // debian:stable-slim, ripgrep 14.1.1).
    const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
    try {
      const io = await ws.shell(
        `cd /data; touch all; ${command.replace('FEED', `${FIRST}; ${more}`)} | ${LATE}; ` +
          'echo "${PIPESTATUS[*]}" $(cat all)',
      )
      expect([io.stdoutText, io.stderrText]).toEqual([`${said}\n`, ''])
    } finally {
      await ws.close()
    }
  },
  10_000,
)

// Mirrors python's test_a_filter_past_its_reader_ends_without_a_match.
it.each([
  ['grep --line-buffered tick0', '141 141 0'],
  ['rg --line-buffered tick0', '141 1 0'],
  ["sed -u -n -e /tick0/p -e 'w all'", '141 141 0 tick0 tick1'],
  ['{ grep --line-buffered tick0; }', '141 141 0'],
])(
  'ends a filter past its reader without a match: %s',
  async (command, said) => {
    // The real ones read on until they write again, which may be never.
    const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
    try {
      const io = await ws.shell(
        'cd /data; touch all; i=0; while :; do echo tick$((i++)); sleep 0.01; done | ' +
          `${command} | head -n 1; echo "\${PIPESTATUS[*]}" $(head -n 2 all)`,
      )
      expect(io.stdoutText).toBe(`tick0\n${said}\n`)
    } finally {
      await ws.close()
    }
  },
  10_000,
)

const OTHERS: [string, string, string][] = [
  ['cat', 'cat "$1"', 'a\nb\nc\n'],
  ['sort', 'sort -r "$1"', 'c\nb\na\n'],
  ['wc', 'wc -l < "$1"', '3\n'],
  ['tee', 'tee all < "$1" >/dev/null; cat all', 'a\nb\nc\n'],
  ['read', 'while read x; do echo "$x"; done < "$1"', 'a\nb\nc\n'],
  ['mapfile', 'mapfile -t lines < "$1"; echo "${lines[*]}"', 'a b c\n'],
]

// Mirrors python's test_a_stage_past_its_reader_ends_no_other_command.
it.each(
  OTHERS.flatMap(([name, command, said]): [string, string, string, string][] => [
    [`${name}, later`, command, said, `echo a; ${GONE}; echo b; echo c`],
    [`${name}, a job`, command, said, `echo a; echo b; (${GONE}; echo c) &`],
  ]),
)(
  'ends no other command with a stage past its reader: %s',
  async (_name, command, said, feed) => {
    // It may read the `<( )` too, but another command does.
    const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
    try {
      const io = await ws.shell(
        `cd /data; f() { ${PAST} & ${command}; : > done; wait; }; f <(${feed})`,
      )
      expect([io.stdoutText, io.exitCode]).toEqual([said, 0])
    } finally {
      await ws.close()
    }
  },
  10_000,
)

// Mirrors python's test_a_job_writes_to_who_reads_on_past_a_reader.
it.each([
  ['tee', `{ FEED } | tee -p all | ${LATE}; cat all`, 'a\nb\nc\n'],
  ['tee of a substitution', `tee -p all < <(FEED) | ${LATE}; cat all`, 'a\nb\nc\n'],
  [
    'a loop',
    '{ FEED } | while read x; do echo "$x" >> all; [ $x = a ] && echo hi; done | ' +
      `${LATE}; cat all`,
    'a\nb\nc\n',
  ],
  ['a file', `{ FEED } | { echo hi; cat > all; } | ${LATE}; cat all`, 'a\nb\nc\n'],
  ['the next', `f() { head -n 2 "$1" | ${LATE}; cat "$1"; }; f <(FEED)`, 'c\n'],
])(
  'hands what a job writes to who reads on past a reader: %s',
  async (_name, line, said) => {
    // What a command reads is not for its stdout alone, nor its input for it
    // alone (bash 5.2.37 on debian:stable-slim).
    const feed = `echo a; echo b; : > go; (${GONE}; echo c) &`
    const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
    try {
      const io = await ws.shell(`cd /data; ${line.replace('FEED', () => feed)}`)
      expect(io.stdoutText).toBe(said)
    } finally {
      await ws.close()
    }
  },
  10_000,
)

// Mirrors python's test_a_filter_past_its_reader_ends_when_another_already_did.
it('ends a filter past its reader when another already did', async () => {
  // Both may read the `<( )`; the first goes on past its reader until the
  // second one's has left too.
  const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
  try {
    const io = await ws.shell(
      'cd /data; f() { { { echo x; echo y; until [ -e gone ]; do sleep 0.01; done; } | cat | ' +
        'head -n 1 >/dev/null; : > over; } & grep --line-buffered k "$1" | ' +
        `${LATE}; echo "\${PIPESTATUS[*]}"; }; f <(echo k; echo k; : > go; ${GONE}; : > gone; ` +
        'until [ -e over ]; do sleep 0.01; done; while :; do echo b; sleep 0.01; done)',
    )
    expect(io.stdoutText).toBe('141 0\n')
  } finally {
    await ws.close()
  }
}, 10_000)

// Mirrors python's test_a_writer_running_a_second_command_runs_on_no_more.
it('runs a writer on no more once it runs a second command', async () => {
  const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
  try {
    const looped = await ws.shell(
      'cat <(while :; do seq 1; sleep 0.05; done) | head -c 1 >/dev/null; echo "${PIPESTATUS[*]}"',
    )
    const echoed = await ws.shell(
      'while :; do echo y; sleep 0.05; done | cat | head -c 1 >/dev/null; echo "${PIPESTATUS[*]}"',
    )
    expect([looped.stdoutText, echoed.stdoutText]).toEqual(['141 0\n', '141 141 0\n'])
  } finally {
    await ws.close()
  }
}, 10_000)

it('streams a copied stream while the stage runs', async () => {
  const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
  ws.createSession('other')
  let wrote: () => void = () => undefined
  const first = new Promise<void>((resolve) => {
    wrote = resolve
  })
  class Seen extends JobConsole {
    override async emit(channel: Channel, data: Uint8Array): Promise<void> {
      await super.emit(channel, data)
      wrote()
    }
  }
  const seen = new Seen()
  const text = async (): Promise<string> => decode(await seen.snapshot(Channel.STDOUT))
  try {
    let done = false
    const line = ws
      .shell(
        "{ { echo w >&3; until [ -e /data/go ]; do sleep .01; done; echo a; } | sed 's/^/P:/'; } 3>&1",
        { sink: seen },
      )
      .then(() => {
        done = true
      })
    await first
    expect([await text(), done]).toEqual(['w\n', false])
    await ws.shell('touch /data/go', { sessionId: 'other' })
    await line
    expect(await text()).toBe('w\nP:a\n')
  } finally {
    await ws.close()
  }
}, 10_000)

// Outputs from bash 5.2 (debian:stable-slim); mirrors python's test_a_stage_writes_a_copied_stream_where_bash_does.
describe('a stream copied outside a pipeline or a capture goes past its pipe', () => {
  it.each<[string, string, string, number]>([
    [
      '{ true | { echo 1; echo 2 >&3; echo 3; echo 4 >&3; echo 5; }; } 3>&1',
      '1\n2\n3\n4\n5\n',
      '',
      0,
    ],
    ["{ { echo a; echo w >&3; } | sed 's/^/P:/'; } 3>&2", 'P:a\n', 'w\n', 0],
    [
      "{ { ls /missing; echo w >&3; echo a; } |& sed 's/^/P:/'; } 3>&2",
      "P:ls: cannot access '/missing': No such file or directory\nP:a\n",
      'w\n',
      0,
    ],
    [
      "{ { { echo w >&3; echo v >&4; echo u; } | sed 's/^/A:/'; } 4>&1 | sed 's/^/B:/' | sort; } 3>&2",
      'B:A:u\nB:v\n',
      'w\n',
      0,
    ],
    ["{ { echo w >&4; echo a; } 4>&3 3>&- | sed 's/^/P:/'; } 3>&2", 'P:a\n', 'w\n', 0],
    ["{ { exec 1>&3 3>&-; echo w; echo a >&2; } 2>&1 | sed 's/^/P:/'; } 3>&2", 'P:a\n', 'w\n', 0],
    [
      "{ ls /missing; echo out; } 3>&1 1>&2 2>&3 3>&- | sed 's/^/E:/'",
      "E:ls: cannot access '/missing': No such file or directory\n",
      'out\n',
      0,
    ],
    [
      'exec 3>&1; e=$( { echo out; echo err >&2; } 2>&1 1>&3 | tr a-z A-Z ); echo "e=$e"',
      'out\ne=ERR\n',
      '',
      0,
    ],
    ['{ v=$(echo w >&3 | cat); echo "v=$v"; } 3>&2', 'v=\n', 'w\n', 0],
    [
      'exec 3>&2; g() { echo w >&3; echo v; }; g | sed \'s/^/P:/\'; x=$(g); echo "x=$x"; g > f; cat f',
      'P:v\nx=v\nv\n',
      'w\nw\nw\n',
      0,
    ],
    ["{ cat <(echo w >&3; echo a) | sed 's/^/P:/'; } 3>&2", 'P:a\n', 'w\n', 0],
    [
      "{ echo a | tee >(cat >&3; touch done) | sed 's/^/P:/'; until [ -e done ]; do sleep .01; done; } 3>&2",
      'P:a\n',
      'a\n',
      0,
    ],
    ["{ ( trap 'echo w >&3' EXIT; echo a ) | sed 's/^/P:/'; } 3>&2", 'P:a\n', 'w\n', 0],
    [
      '{ printf \'1\\n2\\n\' | while read x; do echo "$x" >&3; echo "b$x"; done | sed \'s/^/P:/\'; } 3>&2',
      'P:b1\nP:b2\n',
      '1\n2\n',
      0,
    ],
    [
      "{ echo a b | xargs -n1 sh -c 'echo $0 >&3; echo o$0' | sed 's/^/P:/'; } 3>&2",
      'P:oa\nP:ob\n',
      'a\nb\n',
      0,
    ],
    [
      "{ find . -maxdepth 0 -exec sh -c 'echo w >&3; echo a' \\; | sed 's/^/P:/'; } 3>&2",
      'P:a\n',
      'w\n',
      0,
    ],
    ["{ timeout 5 sh -c 'echo w >&3; echo a' | sed 's/^/P:/'; } 3>&2", 'P:a\n', 'w\n', 0],
    ["{ nice env A=1 sh -c 'echo w$A >&3; echo a' | sed 's/^/P:/'; } 3>&2", 'P:a\n', 'w1\n', 0],
    [
      '{ shopt -s lastpipe; echo a | { read x; echo "x=$x" >&3; }; echo "$x"; } 3>&2',
      'a\n',
      'x=a\n',
      0,
    ],
    ['{ { echo w >&3; exit 3; } | cat; echo ${PIPESTATUS[0]}; } 3>&2', '3\n', 'w\n', 0],
    ['{ echo w >&3 | cat; } 3>&-', '', 'bash: line 1: 3: Bad file descriptor\n', 0],
    ["{ { echo piped >&3; } 3>&1 | sed 's/^/P:/'; } 3>&2", 'P:piped\n', '', 0],
    ['{ yes >&3 | true; } 3>&1 | head -n 2', 'y\ny\n', '', 0],
    [
      "{ find . . . -maxdepth 0 -exec sh -c 'echo found >&3; echo out' \\; | true; } 3>&1 2>/dev/null",
      'found\nfound\nfound\n',
      '',
      0,
    ],
    [
      '{ until [ -e go ]; do sleep .01; done; exec > f; seq 1 100000; } | touch go; wc -l < f',
      '100000\n',
      '',
      0,
    ],
    ['{ exec > f; seq 1 100000; } | true; wc -l < f', '100000\n', '', 0],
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

// `|&` is `2>&1 |`, the `2>&1` after the command's own redirects, so it
// copies what they left on stdout. What a word prints before those redirects
// apply goes around it, and `time` reports outside it. Pinned on bash 5.2.
it.each<[string, string, string]>([
  ['{ echo o; echo e >&2; } |& sed s/^/p:/', 'p:o\np:e\n', ''],
  ['{ echo o; echo e >&2; } >f |& cat; cat f', 'o\ne\n', ''],
  ['{ echo o; echo e >&2; } 2>f |& cat; cat f', 'o\ne\n', ''],
  ['{ echo b; } >&2 |& cat >/dev/null', '', 'b\n'],
  ['echo b >&2 |& cat >/dev/null', '', 'b\n'],
  ['f() { echo b; }; f >&2 |& cat >/dev/null', '', 'b\n'],
  ['( echo b ) >&2 |& cat >/dev/null', '', 'b\n'],
  ['for i in 1; do echo b; done >&2 |& cat >/dev/null', '', 'b\n'],
  ['true | echo b >&2 |& cat >/dev/null', '', 'b\n'],
  ['true && echo b >&2 |& cat >/dev/null', '', 'b\n'],
  ['! echo b >&2 |& cat >/dev/null', '', 'b\n'],
  ['{ echo b >&3; } 3>&2 |& cat >/dev/null', '', 'b\n'],
  ['echo a |& cat >&2 |& cat >/dev/null', '', 'a\n'],
  ['nosuch |& sed s/^/p:/', 'p:bash: line 1: nosuch: command not found\n', ''],
  ['echo $(echo w >&2) b >&2 |& cat >/dev/null', '', 'w\nb\n'],
  ['true | echo $(echo w >&2) b >&2 | cat', '', 'w\nb\n'],
  ['x=$(echo w >&2) |& cat >/dev/null', '', 'w\n'],
  ['TIMEFORMAT=t; time { echo b >&2; } >f |& cat; cat f', 'b\n', 't\n'],
  ["{ trap 'echo bye >&2' EXIT; } |& sed s/^/p:/", 'p:bye\n', ''],
  ['{ sleep 1; echo e >&2; } |& sed s/^/p:/ & wait', 'p:e\n', ''],
  ['{ { sleep 1; echo e >&2; } & } |& sed s/^/p:/', 'p:e\n', ''],
])("a |& follows the command's own redirects: %s", async (line, out, err) => {
  const { outcome } = await simulate(
    1,
    shellLines(() => new RAMVFS(), line),
  )
  expect(outcome[0]?.slice(0, 2)).toEqual([out, err])
})

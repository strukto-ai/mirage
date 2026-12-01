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
import { IOResult, materialize } from '../../../../io/types.ts'
import type { ExecuteFn } from '../../../expand/types.ts'
import { CallStack } from '../../../../shell/call_stack.ts'
import { Terminal, type JobConsole } from '../../../../shell/console/index.ts'
import { ExitSignal } from '../../../../shell/errors.ts'
import { SessionState } from '../../../session/session.ts'
import { ReturnSignal } from '../../../../shell/errors.ts'
import { handleColon, handleExit, handleFalse, handleReturn, handleTrue } from './control.ts'

const DEC = new TextDecoder()
const ENC = new TextEncoder()

function functionStack(): CallStack {
  const cs = new CallStack()
  cs.push([], 'f')
  return cs
}

describe('control builtins', () => {
  it('true, : and false carry a fixed status and no output', () => {
    expect(handleTrue()[1].exitCode).toBe(0)
    expect(handleTrue()[2].command).toBe('true')
    expect(handleColon()[1].exitCode).toBe(0)
    expect(handleColon()[2].command).toBe(':')
    expect(handleFalse()[1].exitCode).toBe(1)
    expect(handleFalse()[2].command).toBe('false')
    expect(handleFalse()[0]).toBeNull()
  })

  it('return outside a function fails with 2 and no signal', () => {
    const [out, io] = handleReturn([], new SessionState({ sessionId: 's1' }))
    expect(out).toBeNull()
    expect(io.exitCode).toBe(2)
    expect(DEC.decode(io.stderr as Uint8Array)).toContain("can only `return' from a function")
  })

  it('return in a function raises the signal with the status', () => {
    expect(() =>
      handleReturn(['7'], new SessionState({ sessionId: 's1' }), functionStack()),
    ).toThrow(ReturnSignal)
  })

  it('exit runs the exit action in its frames', async () => {
    const session = new SessionState({ sessionId: 's1' })
    session.exitTrap = 'echo cleanup:$1'
    const frames = functionStack()
    const seen: [string, CallStack | undefined, number][] = []
    const executeFn: ExecuteFn = (line, opts) => {
      seen.push([line, opts.callStack, session.lastExitCode])
      return Promise.resolve(
        new IOResult({ stdout: ENC.encode('cleanup\n'), stderr: ENC.encode('warn\n') }),
      )
    }
    const err: unknown = await handleExit(['abc'], session, executeFn, null, frames).catch(
      (thrown: unknown) => thrown,
    )
    expect(seen).toEqual([['echo cleanup:$1', frames, 2]])
    expect((err as ExitSignal).exitCode).toBe(2)
    expect(DEC.decode(await materialize((err as ExitSignal).stdout))).toBe('cleanup\n')
    expect(DEC.decode((err as ExitSignal).stderr)).toBe(
      'bash: exit: abc: numeric argument required\nwarn\n',
    )
  })

  // bash -c unwinds the redirections around `exit` before the EXIT action
  // runs (`exit 7 >&2` prints it on stdout), a `$( )` too, so there the
  // action is left to the line loop the exit unwinds to.
  it('exit outside a function or subshell leaves the action', async () => {
    const session = new SessionState({ sessionId: 's1' })
    session.exitTrap = 'echo cleanup'
    const seen: string[] = []
    const executeFn: ExecuteFn = (line) => {
      seen.push(line)
      return Promise.resolve(new IOResult())
    }
    for (const frames of [new CallStack(), new CallStack().fork(true, false)]) {
      const err: unknown = await handleExit(['7'], session, executeFn, null, frames).catch(
        (thrown: unknown) => thrown,
      )
      expect((err as ExitSignal).exitCode).toBe(7)
    }
    expect([seen, session.exitTrap]).toEqual([[], 'echo cleanup'])
  })

  // In a `( )` the action runs where `exit` was called, under the
  // redirections in effect there (`(trap 'echo T' EXIT; exit 7 >&2)` prints T
  // on stderr), writing through the builtin's sink.
  it('exit in a subshell runs the action under its redirections', async () => {
    const session = new SessionState({ sessionId: 's1' })
    session.exitTrap = 'echo cleanup'
    const sink = new Terminal()
    const seen: [string, JobConsole | undefined][] = []
    const executeFn: ExecuteFn = (line, opts) => {
      seen.push([line, opts.sink])
      return Promise.resolve(new IOResult())
    }
    const err: unknown = await handleExit(
      ['7'],
      session,
      executeFn,
      null,
      new CallStack().fork(true, true),
      sink,
    ).catch((thrown: unknown) => thrown)
    expect((err as ExitSignal).exitCode).toBe(7)
    expect(seen).toEqual([['echo cleanup', sink]])
  })

  it('bare exit in the action keeps the ending status', async () => {
    const session = new SessionState({ sessionId: 's1' })
    session.lastExitCode = 0
    session.trapStatus = 5
    const err: unknown = await handleExit([], session).catch((thrown: unknown) => thrown)
    expect((err as ExitSignal).exitCode).toBe(5)
  })

  it('exit raises the signal, wrapping the status mod 256', async () => {
    const err: unknown = await handleExit(['258'], new SessionState({ sessionId: 's1' })).catch(
      (thrown: unknown) => thrown,
    )
    expect(err).toBeInstanceOf(ExitSignal)
    expect((err as ExitSignal).exitCode).toBe(2)
  })
})

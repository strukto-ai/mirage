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

import { EvaluationContext } from '../evaluation.ts'
import { describe, expect, it, vi } from 'vitest'
import { command } from '../../commands/registry.ts'
import { specOf } from '../../commands/spec/builtins.ts'
import { type Ask, ShellTask } from '../../rs/shell.ts'
import * as stream from '../../rs/stream.ts'
import { IOResult, materialize } from '../../io/types.ts'
import { ExitSignal } from '../../shell/errors.ts'
import type { TSNodeLike } from '../../shell/types.ts'
import { SessionState } from '../session/session.ts'
import { ExecutionNode } from '../types.ts'
import { JobTable } from '../../execution/job/index.ts'
import { MountMode } from '../../types.ts'
import { RAMVFS } from '../../vfs/ram/ram.ts'
import { Namespace } from '../mount/namespace/namespace.ts'
import { MountRegistry } from '../mount/registry.ts'
import { parse } from '../../shell/parse/parse.ts'
import { NodeType as NT } from '../../shell/types.ts'
import { Workspace } from '../workspace/workspace.ts'
import {
  type BodyRun,
  carried,
  executeBody,
  handleWhile,
  quickLine,
  takeStdout,
} from './control.ts'
import type { ExecuteNodeFn } from './command/types.ts'
import type { ExecuteNodeDeps } from './deps.ts'

function node(text: string, nextSibling: TSNodeLike | null = null): TSNodeLike {
  return { type: 'command', text, children: [], namedChildren: [], isNamed: true, nextSibling }
}

const noLine = (): Promise<IOResult> => Promise.reject(new Error('nothing to run'))
const noTest = (): Promise<[boolean, boolean]> => Promise.resolve([false, true])

function bareDeps(): ExecuteNodeDeps {
  const registry = new MountRegistry({ '/ram': new RAMVFS() }, MountMode.WRITE)
  return {
    dispatch: () => {
      throw new Error('dispatch should not have been called')
    },
    registry,
    namespace: new Namespace(registry, (p) => Promise.resolve(registry.resolve(p))),
    jobTable: new JobTable(),
    executeFn: noLine,
  }
}

function runner(execute: ExecuteNodeFn, session: SessionState): BodyRun {
  const context = new EvaluationContext(session)
  const deps = bareDeps()
  return (nodes, bound) => executeBody(deps, execute, nodes, context, null, null, bound)
}

describe('handleWhile', () => {
  it('stops at a set -e failure in its body', async () => {
    let turns = 0
    const execute: ExecuteNodeFn = (n) => {
      if (n.text === 'cond') return Promise.resolve([null, new IOResult(), new ExecutionNode()])
      turns += 1
      expect(turns).toBeLessThan(3)
      return Promise.resolve([null, new IOResult({ exitCode: 1 }), new ExecutionNode()])
    }
    const s = new SessionState({ sessionId: 'test' })
    s.shellOptions.errexit = true
    const [, io] = await handleWhile(
      runner(execute, s),
      [node('cond')],
      [node('body')],
      new EvaluationContext(s),
      noLine,
      null,
      false,
      noTest,
    )
    expect([turns, io.exitCode]).toEqual([1, 1])
  })

  it('runs until its condition fails', async () => {
    let turns = 0
    const execute: ExecuteNodeFn = (n) => {
      if (n.text === 'cond') {
        turns += 1
        const exitCode = turns <= 10001 ? 0 : 1
        return Promise.resolve([null, new IOResult({ exitCode }), new ExecutionNode()])
      }
      return Promise.resolve([null, new IOResult(), new ExecutionNode()])
    }
    const s = new SessionState({ sessionId: 'test' })
    const [, io] = await handleWhile(
      runner(execute, s),
      [node('cond')],
      [node('body')],
      new EvaluationContext(s),
      noLine,
      null,
      false,
      noTest,
    )
    expect(turns).toBe(10002)
    expect((await materialize(io.stderr)).byteLength).toBe(0)
  })
})

describe('an exit carries a stream', () => {
  const enc = (text: string): Uint8Array => new TextEncoder().encode(text)
  const dec = (data: Uint8Array): string => new TextDecoder().decode(data)

  it('takeStdout hands on a stream unread', async () => {
    // An exec'd program's returned output reaches the redirects it ran
    // under as it is read; only an EXIT action's output at its end is cut
    // off, which needs the whole of it.
    async function* written(): AsyncGenerator<Uint8Array> {
      yield await Promise.resolve(enc('out\n'))
    }
    const stream = written()
    const sig = new ExitSignal(0, new Uint8Array(), stream)
    sig.unrouted = true
    expect(await takeStdout(sig)).toBe(stream)
    expect(sig.stdout).toBeNull()
    const left = new ExitSignal(0, new Uint8Array(), enc('out\nbye\n'))
    left.unrouted = true
    left.cleanup = enc('bye\n')
    expect(dec(await materialize(await takeStdout(left)))).toBe('out\n')
    expect(dec(await materialize(left.stdout))).toBe('bye\n')
  })

  it('carried chains an exit after the output before it', async () => {
    async function* written(): AsyncGenerator<Uint8Array> {
      yield await Promise.resolve(enc('program\n'))
    }
    const sig = await carried(
      new ExitSignal(3, new Uint8Array(), written()),
      enc('before\n'),
      new IOResult({ stderr: enc('said\n') }),
    )
    expect(sig).toBeInstanceOf(ExitSignal)
    const exit = sig as ExitSignal
    expect(dec(await materialize(exit.stdout))).toBe('before\nprogram\n')
    expect([exit.exitCode, dec(exit.stderr)]).toEqual([3, 'said\n'])
  })
})

describe('a line on the shell', () => {
  const statements = (line: string): TSNodeLike[] =>
    parse(line).namedChildren.filter((child) => child.type !== NT.COMMENT)

  it('runs only when the shell runs every statement', async () => {
    // The shell takes a line whose statements it runs itself, the host
    // running nothing inside them: no `if` or `case`, whose lists the host may
    // run, no `( )`, which the host forks, no `return` outside a function, no
    // format printf cannot write, no call whose body runs a program, and
    // nothing under an option or an ERR action that has the host watch every
    // statement.
    const ws = new Workspace({})
    const session = ws.getSession(ws.defaultSessionId)
    try {
      await ws.shell('f() { echo $1; }; g() { cat /x; }')
      for (const line of ['echo a; x=1; [ $x = 1 ]', 'f a; echo $(f b)']) {
        expect(quickLine(session, statements(line)), line).toBe(true)
      }
      for (const line of [
        '(true)',
        'if [ a ]; then echo t; fi',
        'return 1',
        "printf '%5s' a",
        'g',
        'echo a | cat',
        'cd /',
      ]) {
        expect(quickLine(session, statements(line)), line).toBe(false)
      }
      await ws.shell("trap 'echo E' ERR")
      expect(quickLine(session, statements('echo a'))).toBe(false)
      await ws.shell('trap - ERR; set -u')
      expect(quickLine(session, statements('echo a'))).toBe(false)
    } finally {
      await ws.close()
    }
  })
})

/** What a line wrote, and how many lists the shell handed to the host. */
async function hostRuns(ws: Workspace, line: string): Promise<[string, number]> {
  const step = vi.spyOn(ShellTask.prototype, 'step')
  try {
    const result = await ws.shell(line)
    const runs = step.mock.results.filter((r) => (r.value as Ask | null)?.[0] === 'run').length
    return [result.stdoutText, runs]
  } finally {
    step.mockRestore()
  }
}

describe('a pipeline the shell runs itself', () => {
  it('runs a filter a mount reads with a grammar of its own on the host', async () => {
    // A filetype's own sed brings the grammar the line is read with, which
    // may make a word a path, so the host reads the line.
    const own = command({
      name: 'sed',
      vfs: 'ram',
      filetype: '.txt',
      spec: specOf('cat'),
      fn: () => [new TextEncoder().encode('own\n'), new IOResult()],
    })
    const ws = new Workspace({ '/': new RAMVFS() }, { mode: MountMode.EXEC })
    ws.mount('/').registerCommands(own)
    try {
      const [, runs] = await hostRuns(ws, 'for i in 1; do echo $i | sed p; done')
      expect(runs).toBe(1)
    } finally {
      await ws.close()
    }
  })

  it('hands a filter whose stream fails as it closes to the host', async () => {
    // A stream that throws even from its cleanup still gets the statement
    // an answer, which the host then runs.
    const real = stream.openStreamSync
    const open = vi.spyOn(stream, 'openStreamSync').mockImplementation((kind, config, movable) => {
      const opened = real(kind, config, movable)
      if (!('cwd' in config)) return opened
      const close = opened.close.bind(opened)
      opened.close = () => {
        close()
        throw new Error('close failed')
      }
      return opened
    })
    const ws = new Workspace({})
    try {
      const [out, runs] = await hostRuns(ws, 'for i in a; do echo $i | sed s/a/b/; done')
      expect(out).toBe('b\n')
      expect(runs).toBe(1)
    } finally {
      open.mockRestore()
      await ws.close()
    }
  })

  it('hands a filter its stream cannot run to the host', async () => {
    // Whatever stops the stream, the host runs the statement. Only the
    // walker's filter, opened with sed's whole configuration, fails.
    const real = stream.openStreamSync
    const open = vi.spyOn(stream, 'openStreamSync').mockImplementation((kind, config, movable) => {
      if ('cwd' in config) throw new Error('no streams module')
      return real(kind, config, movable)
    })
    const ws = new Workspace({})
    try {
      const [out, runs] = await hostRuns(ws, 'for i in a; do echo $i | sed s/a/b/; done')
      expect(out).toBe('b\n')
      expect(runs).toBe(1)
    } finally {
      open.mockRestore()
      await ws.close()
    }
  })

  it('runs a pipeline of filters itself', async () => {
    // Each stage after the first runs as the stream its filter names, and
    // the loop leaves the last pipeline's statuses in PIPESTATUS.
    const ws = new Workspace({})
    try {
      const [out, runs] = await hostRuns(
        ws,
        'for i in a,1 b,21; do echo $i | cut -d, -f2 | sed s/1/x/ | tr x y; done; ' +
          'echo "${PIPESTATUS[*]}"',
      )
      expect(out).toBe('y\n2y\n0 0 0 0\n')
      expect(runs).toBe(0)
    } finally {
      await ws.close()
    }
  })

  it.each([['ram'], [null]])(
    'runs a filter a mount registers of its own on the host: %s',
    async (vfs) => {
      // The stream is the generic's, so a backend's own sed takes the stage
      // back to the host, which runs it, whatever it says of its backend.
      const own = command({
        name: 'sed',
        vfs,
        spec: specOf('sed'),
        fn: () => [new TextEncoder().encode('own\n'), new IOResult()],
      })
      const ws = new Workspace({ '/': new RAMVFS() }, { mode: MountMode.EXEC })
      ws.mount('/').registerCommands(own)
      try {
        const [out, runs] = await hostRuns(ws, 'for i in 1; do echo $i | sed p; done')
        expect(out).toBe('own\n')
        expect(runs).toBe(1)
      } finally {
        await ws.close()
      }
    },
  )
})

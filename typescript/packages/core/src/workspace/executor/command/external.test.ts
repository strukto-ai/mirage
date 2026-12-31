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
import { command } from '../../../commands/registry.ts'
import { Argument, CommandSpec } from '../../../commands/spec/types.ts'
import { IOResult, materialize } from '../../../io/types.ts'
import type { Policy } from '../../../policy/base.ts'
import { DEFAULT_COMMAND_LIMITS } from '../../../policy/builtin/output_cap.ts'
import { PermissionsPolicy } from '../../../policy/builtin/permissions.ts'
import type { ExecuteResultContext } from '../../../policy/types.ts'
import { trees } from '../../../test-utils.ts'
import { Runtime } from '../../../runtime/base.ts'
import type { RuntimeOptions } from '../../../runtime/config.ts'
import { EXTERNAL_COMMANDS } from '../../../runtime/constants.ts'
import {
  LINE_EXECUTOR,
  PROCESS_EXECUTOR,
  type LineExecutorMixin,
  type ProcessExecutorMixin,
} from '../../../runtime/mixin.ts'
import { PythonRuntime } from '../../../runtime/python/base.ts'
import type { OutputFn, Program, RunResult } from '../../../runtime/types.ts'
import { shellJoin } from '../../../shell/join.ts'
import { Limit, MountMode, type PathSpec } from '../../../types.ts'
import { sleep } from '../../../utils/abort.ts'
import { RAMVFS } from '../../../vfs/ram/ram.ts'
import { runExternal } from './external.ts'
import { Argv } from '../../expand/argv.ts'
import * as globs from '../../expand/globs.ts'
import { Consumer, lookup, lookupAll, SHELL_NAMES } from '../../lookup/index.ts'
import { CAPTURABLE_BUILTINS } from '../../lookup/constants.ts'
import { SessionState } from '../../session/session.ts'
import { Workspace } from '../../workspace/workspace.ts'
import { ScriptedMachine } from '../../../../tests/fixtures/machine.ts'
import type { Context } from '../../../commands/types.ts'
import { abortable } from '../../../stdlib/asyncio.ts'

const ENC = new TextEncoder()
const DEC = new TextDecoder()

/** What one process run received: its argv beside the run's context. */
type Request = Context & { argv: readonly string[] }

class ProcessProbe extends Runtime implements ProcessExecutorMixin {
  readonly [PROCESS_EXECUTOR] = true as const
  name = 'probe'
  requests: Request[] = []
  constructor(options: RuntimeOptions = {}) {
    super(options, [EXTERNAL_COMMANDS])
  }
  async runProcess(
    _e: unknown,
    _p: PathSpec[],
    argv: string[],
    ctx: Context,
    out: OutputFn,
    _errors: OutputFn,
  ): Promise<RunResult> {
    const stdin = ctx.stdin === null ? null : await abortable(materialize(ctx.stdin), ctx.signal)
    this.requests.push({ ...ctx, stdin, argv })
    const said = stdin ?? ENC.encode('GPU ready\nother\n')
    if (said.byteLength > 0) await out(said)
    return { exitCode: 0 }
  }
}

class StreamingProbe extends ProcessProbe {
  streams: Request[] = []

  override async runProcess(
    _e: unknown,
    _p: PathSpec[],
    argv: string[],
    ctx: Context,
    out: OutputFn,
  ) {
    this.streams.push({ ...ctx, argv })
    await out(ENC.encode(ctx.env?.TOKEN ?? 'unset'))
    return { exitCode: 0 }
  }
}

class DelayedProcessProbe extends ProcessProbe {
  aborted = false

  override async runProcess(
    _e: unknown,
    _p: PathSpec[],
    argv: string[],
    ctx: Context,
    out: OutputFn,
  ) {
    this.requests.push({ ...ctx, argv })
    try {
      await sleep(5000, ctx.signal)
      await out(ENC.encode('completed\n'))
      return { exitCode: 0 }
    } catch (err) {
      this.aborted = ctx.signal?.aborted ?? false
      throw err
    }
  }
}

class InProcessPython extends PythonRuntime {
  readonly name = 'inproc'

  interpret(_engine: unknown, _program: Program, _ctx: Context): Promise<RunResult> {
    return Promise.resolve({ exitCode: 0 })
  }
}

function workspace(probe: Runtime, others: Runtime[] = []): Workspace {
  return new Workspace(
    { '/': new RAMVFS() },
    {
      mode: MountMode.EXEC,
      machines: [probe, ...others],
    },
  )
}

describe('external program capture', () => {
  it('executes the supplied runtime and preserves its argv', async () => {
    const configured = new ProcessProbe()
    const selected = new ProcessProbe()
    const ws = workspace(configured)
    try {
      const argv = new Argv('native tool', ['a b', ''], ['a b', ''], ['native', 'tool'])
      const [out, io, node] = await runExternal(
        argv,
        null,
        new SessionState({ sessionId: 'test' }),
        ws.registry,
        selected,
      )
      expect(DEC.decode(await materialize(out))).toBe('GPU ready\nother\n')
      expect([io.exitCode, node.exitCode]).toEqual([0, 0])
      expect(selected.requests.map((r) => r.argv)).toEqual([['native', 'tool', 'a b', '']])
      expect(configured.requests).toHaveLength(0)
    } finally {
      await ws.close()
    }
  })

  it('preserves Mirage pipes and VFS redirects', async () => {
    const probe = new ProcessProbe()
    const ws = workspace(probe)
    try {
      const result = await ws.shell("printf 'GPU ready\nother\n' | native-tool | grep GPU > /out")
      expect(result.exitCode).toBe(0)
      expect(DEC.decode(result.stdout)).toBe('')
      expect(DEC.decode((await ws.shell('cat /out')).stdout)).toBe('GPU ready\n')
      expect(probe.requests).toHaveLength(1)
      expect(probe.requests[0]?.argv).toEqual(['native-tool'])
      expect(probe.requests[0]?.stdin).toEqual(ENC.encode('GPU ready\nother\n'))
    } finally {
      await ws.close()
    }
  })

  it('hands a remote runtime chosen for the line the words as typed', async () => {
    const probe = new ProcessProbe({ captures: ['python3'] })
    const ws = workspace(new InProcessPython(), [probe])
    try {
      const result = await ws.shell("python3 -c 'print(1)' arg", { machine: 'probe' })
      expect(result.exitCode).toBe(0)
      expect(probe.requests[0]?.argv).toEqual(['python3', '-c', 'print(1)', 'arg'])
    } finally {
      await ws.close()
    }
  })

  it('preserves empty argv and native interpreter options, cwd and temporary env', async () => {
    const probe = new ProcessProbe({ captures: ['python3', EXTERNAL_COMMANDS] })
    const ws = workspace(probe)
    try {
      await ws.shell('mkdir /work; cd /work')
      const result = await ws.shell("TOKEN=one python3 -c 'print(1)' -u 'a b' '$(echo literal)' ''")
      expect(result.exitCode).toBe(0)
      expect(probe.requests[0]?.argv).toEqual([
        'python3',
        '-c',
        'print(1)',
        '-u',
        'a b',
        '$(echo literal)',
        '',
      ])
      expect(probe.requests[0]?.cwd.virtual).toBe('/work')
      expect(probe.requests[0]?.env?.TOKEN).toBe('one')
      await ws.shell('native-tool')
      expect(probe.requests[1]?.env?.TOKEN).toBeUndefined()
    } finally {
      await ws.close()
    }
  })

  it('captures temporary launch settings before a native stream is pulled', async () => {
    const probe = new StreamingProbe()
    const ws = workspace(probe)
    try {
      await ws.shell('mkdir /work; cd /work')
      const result = await ws.shell('TOKEN=one PATH=/private/bin native-tool | cat')
      expect(result.exitCode).toBe(0)
      expect(DEC.decode(result.stdout)).toBe('one')
      expect(probe.streams[0]?.env?.PATH).toBe('/private/bin')
      expect(probe.streams[0]?.cwd.virtual).toBe('/work')
      expect(DEC.decode((await ws.shell('native-tool')).stdout)).toBe('unset')
    } finally {
      await ws.close()
    }
  })

  it('expands globs against the workspace and preserves quoted patterns', async () => {
    const probe = new ProcessProbe()
    const ws = workspace(probe)
    try {
      await ws.shell('mkdir /work; touch /work/a.txt /work/b.txt')
      const result = await ws.shell("native-tool /work/*.txt '/work/*.txt'")
      expect(result.exitCode).toBe(0)
      expect(probe.requests[0]?.argv).toEqual([
        'native-tool',
        '/work/a.txt',
        '/work/b.txt',
        '/work/*.txt',
      ])
    } finally {
      await ws.close()
    }
  })

  it('globs every unquoted word of a fallback program', async () => {
    // bash globs a word whatever it looks like: a leading dot matches the
    // dotfiles and `x=*` a file named `x=1`, and a quoted or unmatched
    // pattern stays the word as typed.
    const probe = new ProcessProbe()
    const ws = workspace(probe)
    try {
      await ws.shell("mkdir /work; touch /work/.a.txt '/work/x=1'; cd /work")
      const result = await ws.shell("native-tool .*.txt x=* '.*.txt' .none*")
      expect(result.exitCode).toBe(0)
      expect(probe.requests[0]?.argv).toEqual(['native-tool', '.a.txt', 'x=1', '.*.txt', '.none*'])
    } finally {
      await ws.close()
    }
  })

  it('names the external route and keeps shell functions in Mirage', async () => {
    const probe = new ProcessProbe({ captures: ['named-tool', EXTERNAL_COMMANDS] })
    const ws = workspace(probe)
    try {
      expect(DEC.decode((await ws.shell('type -t named-tool')).stdout)).toBe('file\n')
      await ws.shell('native-tool() { echo function; }')
      expect(DEC.decode((await ws.shell('native-tool')).stdout)).toBe('function\n')
      expect(probe.requests).toHaveLength(0)
    } finally {
      await ws.close()
    }
  })

  it('runs a name only the fallback takes, which is not found', async () => {
    const probe = new ProcessProbe()
    const ws = workspace(probe)
    try {
      for (const line of [
        'which native-tool',
        'command -v native-tool',
        'type -t native-tool',
        'cat /usr/bin/native-tool',
      ]) {
        const result = await ws.shell(line)
        expect(result.exitCode, line).toBe(1)
        expect(DEC.decode(result.stdout), line).toBe('')
      }
      const typed = await ws.shell('type native-tool')
      expect(DEC.decode(typed.stderr)).toBe('bash: line 1: type: native-tool: not found\n')
      expect((await ws.shell('native-tool')).exitCode).toBe(0)
      expect(probe.requests[0]?.argv).toEqual(['native-tool'])
    } finally {
      await ws.close()
    }
  })
})

// The line's budget starts before its passes, so a run that must start gets
// one they cannot spend on a loaded runner.
function lineWs(probe: Runtime, seconds = 0.05): Workspace {
  return new Workspace(
    { '/': new RAMVFS() },
    {
      mode: MountMode.EXEC,
      machines: [probe],
      commandLimits: { '@line': new Limit({ timeoutSeconds: seconds }) },
    },
  )
}

describe('external program at the line deadline', () => {
  it('aborts the process', async () => {
    const probe = new DelayedProcessProbe()
    const ws = lineWs(probe, 1)
    try {
      const result = await ws.shell('native-tool')
      expect(result.exitCode).toBe(124)
      expect(DEC.decode(result.stderr)).toContain('line: timed out after 1s')
      expect(probe.requests).toHaveLength(1)
      expect(probe.aborted).toBe(true)
    } finally {
      await ws.close()
    }
  })

  it('never starts a program whose stdin arrives past it', async () => {
    const probe = new ProcessProbe()
    const ws = lineWs(probe)
    async function* slowStdin(): AsyncGenerator<Uint8Array> {
      await sleep(150)
      yield ENC.encode('late\n')
    }
    try {
      const result = await ws.shell('native-tool', { stdin: slowStdin() })
      expect(result.exitCode).toBe(124)
      expect(DEC.decode(result.stderr)).toContain('line: timed out after 0.05s')
      expect(probe.requests).toHaveLength(0)
      await sleep(150)
      expect(probe.requests).toHaveLength(0)
    } finally {
      await ws.close()
    }
  })
})

class ShellProbe extends Runtime implements LineExecutorMixin {
  readonly [LINE_EXECUTOR] = true as const
  name = 'shell-probe'
  lines: string[] = []
  async runLine(
    _e: unknown,
    _p: PathSpec[],
    _t: string[],
    ctx: Context,
    output: OutputFn,
  ): Promise<RunResult> {
    this.lines.push(ctx.flags.c as string)
    await output(ENC.encode('ok\n'))
    return { exitCode: 0 }
  }
}

function registerBoardList(ws: Workspace): void {
  for (const registered of command({
    name: 'trello board list',
    vfs: 'ram',
    spec: new CommandSpec({
      arguments: [
        new Argument('path', { metavar: '', type: 'path', nargs: '?' }),
        new Argument('texts', { metavar: '', nargs: '*' }),
      ],
    }),
    fn: () => [ENC.encode('ok\n'), new IOResult()],
  }))
    ws.registry.mountForPrefix('/').register(registered)
}

describe('external command routing regressions', () => {
  it.each([
    ['process', 'trello board list', ['trello', 'board', 'list']],
    ['shell', 'trello board list', ['trello', 'board', 'list']],
    ['process', "'trello board list'", ['trello board list']],
    ['shell', "'trello board list'", ['trello board list']],
  ] as const)('preserves %s command tokens for %s', async (kind, head, expected) => {
    const options = { captures: ['trello board list'] }
    const probe = kind === 'process' ? new ProcessProbe(options) : new ShellProbe(options)
    const ws = workspace(probe)
    registerBoardList(ws)
    try {
      const result = await ws.shell(head + " 'a b' '$(echo literal)' ''")
      expect(result.exitCode).toBe(0)
      const tokens = [...expected, 'a b', '$(echo literal)', '']
      if (probe instanceof ProcessProbe) expect(probe.requests[0]?.argv).toEqual(tokens)
      else expect(probe.lines[0]).toBe(shellJoin(tokens))
    } finally {
      await ws.close()
    }
  })

  describe.each([
    ['process', 'trello board list', ['trello', 'board', 'list']],
    ['shell', 'trello board list', ['trello', 'board', 'list']],
    ['process', "'trello board list'", ['trello board list']],
    ['shell', "'trello board list'", ['trello board list']],
  ] as const)('%s boundary expansion for %s', (kind, head, prefix) => {
    it.each([
      ['/base/i*', ['/base/inner']],
      ['/base/*', ['/base/inner', '/base/other']],
    ] as const)('preserves command tokens when expanding %s', async (pattern, matches) => {
      const options = { captures: ['trello board list'] }
      const probe = kind === 'process' ? new ProcessProbe(options) : new ShellProbe(options)
      const ws = new Workspace(
        {
          '/': new RAMVFS(),
          '/base/inner': new RAMVFS(),
          '/base/other': new RAMVFS(),
        },
        { mode: MountMode.EXEC, machines: [probe] },
      )
      registerBoardList(ws)
      // Leave the glob pending so command dispatch owns boundary expansion.
      const deferred = vi
        .spyOn(globs, 'resolveGlobs')
        .mockImplementationOnce((parts) => Promise.resolve([...parts]))
      try {
        const result = await ws.shell(`${head} ${pattern} 'a b' ''`)
        expect(result.exitCode).toBe(0)
        const tokens = [...prefix, ...matches, 'a b', '']
        if (probe instanceof ProcessProbe) expect(probe.requests[0]?.argv).toEqual(tokens)
        else expect(probe.lines[0]).toBe(shellJoin(tokens))
      } finally {
        deferred.mockRestore()
        await ws.close()
      }
    })
  })
})

/** The production rule law fed one command tree as every session's profile. */
function profileRule(block: Record<string, unknown>): PermissionsPolicy {
  const rules = trees(block)
  return new PermissionsPolicy({ commandsOf: () => rules })
}

describe.each(['process', 'shell'] as const)('external %s path admission', (kind) => {
  async function guardedWorkspace(): Promise<[Workspace, ProcessProbe | ShellProbe]> {
    const options = { captures: ['cat', 'grep', 'tar'] }
    const probe = kind === 'process' ? new ProcessProbe(options) : new ShellProbe(options)
    const ws = new Workspace(
      { '/work': new RAMVFS() },
      {
        machines: [probe],
        mode: MountMode.EXEC,
        policies: [
          profileRule(
            Object.fromEntries(
              ['cat', 'grep', 'tar'].map((name) => [
                name,
                { decision: 'deny', reason: 'protected', paths: ['/work/secret.txt'] },
              ]),
            ),
          ),
        ],
      },
    )
    expect((await ws.shell('echo secret > /work/secret.txt')).exitCode).toBe(0)
    expect((await ws.shell('echo public > /work/public.txt')).exitCode).toBe(0)
    await ws.shell('cd /work')
    return [ws, probe]
  }

  it.each([
    'cat secret.txt',
    'cat ./secret.txt',
    'cat /work/secret.txt',
    'cat -- secret.txt',
    'cat s*.txt',
    'grep pattern secret.txt',
    'tar -cf archive.tar -C /work secret.txt',
  ])('refuses %s before delegating to a runtime', async (line) => {
    const [ws, probe] = await guardedWorkspace()
    try {
      const result = await ws.shell(line)
      expect(result.exitCode).not.toBe(0)
      expect(result.decision?.reason).toBe('protected')
      expect(probe instanceof ProcessProbe ? probe.requests : probe.lines).toHaveLength(0)
    } finally {
      await ws.close()
    }
  })

  it('preserves text operands and shell glob expansion', async () => {
    const [ws, probe] = await guardedWorkspace()
    try {
      const result = await ws.shell('grep secret.txt public*.txt')
      expect(result.exitCode).toBe(0)
      const tokens = ['grep', 'secret.txt', 'public.txt']
      if (probe instanceof ProcessProbe) expect(probe.requests[0]?.argv).toEqual(tokens)
      else expect(probe.lines[0]).toBe(shellJoin(tokens))
    } finally {
      await ws.close()
    }
  })
})

describe.each(['process', 'shell'] as const)('external %s text-slot globs', (kind) => {
  function textWorkspace(
    captures: string[],
    policies: Policy[] = [],
  ): [Workspace, ProcessProbe | ShellProbe] {
    const probe = kind === 'process' ? new ProcessProbe({ captures }) : new ShellProbe({ captures })
    const ws = new Workspace(
      { '/work': new RAMVFS() },
      { machines: [probe], mode: MountMode.EXEC, policies },
    )
    return [ws, probe]
  }

  it.each([
    ['python3 s.py *.txt', ['python3', 's.py', 'a.txt', 'b.txt']],
    ['python3 -c p /work/*.txt', ['python3', '-c', 'p', '/work/a.txt', '/work/b.txt']],
    ['python3 s.py ../work/?.txt', ['python3', 's.py', '../work/a.txt', '../work/b.txt']],
    ["python3 s.py '*.txt' \\*.txt", ['python3', 's.py', '*.txt', '*.txt']],
    ['python3 s.py *.none', ['python3', 's.py', '*.none']],
    ['python3 s.py .*.txt', ['python3', 's.py', '.a.txt']],
    ['python3 s.py x=*', ['python3', 's.py', 'x=1']],
    ['python3 s.py .none*', ['python3', 's.py', '.none*']],
    ['shopt -s nullglob; python3 s.py *.none x', ['python3', 's.py', 'x']],
    ['set -f; python3 s.py *.txt', ['python3', 's.py', '*.txt']],
  ] as const)('hands %s the words bash would', async (line, tokens) => {
    const [ws, probe] = textWorkspace(['python3'])
    try {
      await ws.shell("touch /work/a.txt /work/b.txt /work/.a.txt '/work/x=1'")
      await ws.shell('cd /work')
      const result = await ws.shell(line)
      expect(result.exitCode).toBe(0)
      if (probe instanceof ProcessProbe) expect(probe.requests[0]?.argv).toEqual(tokens)
      else expect(probe.lines[0]).toBe(shellJoin([...tokens]))
    } finally {
      await ws.close()
    }
  })

  it('obeys failglob', async () => {
    const [ws, probe] = textWorkspace(['python3'])
    try {
      await ws.shell('cd /work')
      await ws.shell('shopt -s failglob')
      const result = await ws.shell('python3 s.py *.none')
      expect(result.exitCode).toBe(1)
      expect(DEC.decode(result.stderr)).toBe('bash: line 1: no match: *.none\n')
      expect(probe instanceof ProcessProbe ? probe.requests : probe.lines).toHaveLength(0)
    } finally {
      await ws.close()
    }
  })

  it('admits the paths of the expanded argv', async () => {
    const [ws, probe] = textWorkspace(
      ['grep', 'python3'],
      [
        profileRule(
          Object.fromEntries(
            ['grep', 'python3'].map((name) => [
              name,
              { decision: 'deny', reason: 'protected', paths: ['/work/secret.txt'] },
            ]),
          ),
        ),
      ],
    )
    try {
      expect((await ws.shell('echo secret > /work/secret.txt')).exitCode).toBe(0)
      expect((await ws.shell('echo public > /work/public.txt')).exitCode).toBe(0)
      await ws.shell('cd /work')
      // One word fills grep's pattern and its file operand, so the match
      // that lands in the file slot is a path the gate reads.
      const refused = await ws.shell('grep *.txt')
      expect(refused.exitCode).not.toBe(0)
      expect(refused.decision?.reason).toContain('protected')
      expect(probe instanceof ProcessProbe ? probe.requests : probe.lines).toHaveLength(0)
      // A match in a text slot is text, as the word typed by hand is.
      for (const [line, tokens] of [
        ['grep s*.txt public.txt', ['grep', 'secret.txt', 'public.txt']],
        ['python3 s.py s*.txt', ['python3', 's.py', 'secret.txt']],
      ] as const) {
        const result = await ws.shell(line)
        expect(result.exitCode, line).toBe(0)
        if (probe instanceof ProcessProbe) expect(probe.requests.at(-1)?.argv).toEqual(tokens)
        else expect(probe.lines.at(-1)).toBe(shellJoin([...tokens]))
      }
    } finally {
      await ws.close()
    }
  })
})

describe.each(['process', 'shell'] as const)('interpreter %s script admission', (kind) => {
  async function guardedWorkspace(): Promise<[Workspace, ProcessProbe | ShellProbe]> {
    const options = { captures: ['python', 'python3', 'js', 'node'] }
    const probe = kind === 'process' ? new ProcessProbe(options) : new ShellProbe(options)
    const ws = new Workspace(
      { '/work': new RAMVFS() },
      {
        machines: [probe],
        mode: MountMode.EXEC,
        policies: [
          profileRule({ '*': { decision: 'deny', reason: 'protected', paths: ['/work/*'] } }),
        ],
      },
    )
    await ws.shell('cd /work')
    return [ws, probe]
  }

  // The script is a file the runtime reads on its own machine, outside
  // every dispatcher, so the gate has to see it as the path it is
  // (`python3 steal.py` reads /work/steal.py exactly as `cat steal.py`
  // does), whatever option run precedes it.
  it.each([
    'python3 /work/steal.py',
    'python3 steal.py',
    'python3 ./steal.py',
    'python3 -u steal.py',
    'python3 -W ignore -- steal.py',
    'node steal.js',
    'node -- /work/steal.js',
    'python ./-',
    'python3 -- /work/-',
    'js ./-',
    'node -- /work/-',
  ])('refuses %s before delegating to a runtime', async (line) => {
    const [ws, probe] = await guardedWorkspace()
    try {
      const result = await ws.shell(line)
      const words = line.split(' ')
      const [name = '', operand = ''] = [words[0], words.at(-1)]
      expect(result.exitCode).toBe(1)
      expect(DEC.decode(result.stderr)).toBe(`${name}: ${operand}: Permission denied\n`)
      expect(result.decision?.reason).toBe('protected')
      expect(probe instanceof ProcessProbe ? probe.requests : probe.lines).toHaveLength(0)
    } finally {
      await ws.close()
    }
  })

  // Once -c, -m or -e names the program, every operand is that program's
  // argv, as are the words after a script; none is a file the rule
  // reads, and each reaches the runtime as typed.
  it('hands a program its operands as typed', async () => {
    const [ws, probe] = await guardedWorkspace()
    const lines: [string, string[]][] = [
      ['python - /work/arg', ['python', '-', '/work/arg']],
      ['python3 -u -- - -c x', ['python3', '-u', '--', '-', '-c', 'x']],
      ['js -- - /work/arg', ['js', '--', '-', '/work/arg']],
      ['node - -e x', ['node', '-', '-e', 'x']],
      ["python3 -c 'print(1)' steal.py", ['python3', '-c', 'print(1)', 'steal.py']],
      ['python3 -m json.tool steal.py', ['python3', '-m', 'json.tool', 'steal.py']],
      ['node -e 1 steal.js', ['node', '-e', '1', 'steal.js']],
      ['python3 /open.py steal.py', ['python3', '/open.py', 'steal.py']],
    ]
    try {
      for (const [line] of lines) expect((await ws.shell(line)).exitCode, line).toBe(0)
      const delegated =
        probe instanceof ProcessProbe ? probe.requests.map((r) => r.argv) : probe.lines
      expect(delegated).toEqual(
        lines.map(([, tokens]) => (probe instanceof ProcessProbe ? tokens : shellJoin(tokens))),
      )
    } finally {
      await ws.close()
    }
  })
})

describe.each(['process', 'shell'] as const)('native %s builtin precedence', (kind) => {
  it('keeps builtins in Mirage', async () => {
    const options = { captures: [...SHELL_NAMES] }
    const probe = kind === 'process' ? new ProcessProbe(options) : new ShellProbe(options)
    const ws = workspace(probe)
    try {
      const session = new SessionState({ sessionId: 'lookup' })
      for (const name of SHELL_NAMES) {
        if (CAPTURABLE_BUILTINS.has(name)) continue
        expect(lookup(name, session, ws.registry), name).toBe(Consumer.SESSION)
        const layers = lookupAll(name, session, ws.registry)
        expect(layers[0], name).toBe(Consumer.SESSION)
        expect(layers, name).not.toContain(Consumer.EXTERNAL)
      }
      await ws.shell('mkdir /work')
      expect((await ws.shell('cd /work')).exitCode).toBe(0)
      expect(DEC.decode((await ws.shell('pwd')).stdout)).toBe('/work\n')
      expect((await ws.shell('export NATIVE_TEST=kept')).exitCode).toBe(0)
      expect(DEC.decode((await ws.shell('printf "%s\n" "$NATIVE_TEST"')).stdout)).toBe('kept\n')
      expect(DEC.decode((await ws.shell('echo shell')).stdout)).toBe('shell\n')
      expect(DEC.decode((await ws.shell('type -a echo')).stdout)).toBe(
        'echo is a shell builtin\necho is /usr/bin/echo\n',
      )
      expect(probe instanceof ProcessProbe ? probe.requests : probe.lines).toHaveLength(0)
      for (const name of ['python', 'python3', 'node', 'js']) {
        expect((await ws.shell(name + ' --version')).exitCode).toBe(0)
      }
      expect(probe instanceof ProcessProbe ? probe.requests : probe.lines).toHaveLength(4)
    } finally {
      await ws.close()
    }
  })
})

it.each([
  ['ps', '-eo pid,cmd'],
  ['kill', '-0 456'],
])('explicit %s capture reaches the runtime', async (name, args) => {
  const probe = new ProcessProbe({ captures: [name] })
  const ws = workspace(probe)
  try {
    const result = await ws.shell(`${name} ${args}`)
    expect(result.exitCode).toBe(0)
    expect(probe.requests.map((r) => r.argv)).toEqual([[name, ...args.split(' ')]])
  } finally {
    await ws.close()
  }
})

// bash's `builtin kill` is the shell's own, so a runtime that captures kill
// never sees it, while `command kill` still reaches the runtime. Mirrors
// test_external.py.
it('builtin runs the shell kill past a capture', async () => {
  const probe = new ProcessProbe({ captures: ['kill'] })
  const ws = workspace(probe)
  try {
    expect((await ws.shell('builtin kill -0 "$BASHPID"')).exitCode).toBe(0)
    expect(probe.requests).toEqual([])
    expect((await ws.shell('command kill -0 456')).exitCode).toBe(0)
    expect(probe.requests.map((r) => r.argv)).toEqual([['kill', '-0', '456']])
  } finally {
    await ws.close()
  }
})

class FailingProcess extends ProcessProbe {
  override runProcess(): Promise<RunResult> {
    return Promise.reject(new Error('provider unavailable'))
  }
}
it('keeps a provider error on its command and continues the line', async () => {
  const ws = workspace(new FailingProcess())
  try {
    const result = await ws.shell('echo before; failed-tool; echo after')
    expect(result.exitCode).toBe(0)
    expect(DEC.decode(result.stdout)).toBe('before\nafter\n')
    expect(DEC.decode(result.stderr)).toBe('failed-tool: provider unavailable\n')
  } finally {
    await ws.close()
  }
})

class ErringProbe extends ProcessProbe {
  override async runProcess(
    _e: unknown,
    _p: PathSpec[],
    _argv: string[],
    _ctx: Context,
    _out: OutputFn,
    errors: OutputFn,
  ): Promise<RunResult> {
    await errors(ENC.encode('streamed\n'))
    return { exitCode: 0 }
  }
}

// A program's stderr streams into the line as it arrives and still lands in
// the command's record, which postExecute policies read.
describe('streamed stderr', () => {
  it('stays in the command record', async () => {
    const results: string[] = []
    const seen: Policy = {
      postExecute(ctx: ExecuteResultContext) {
        results.push(JSON.stringify(ctx.results))
        return null
      },
    }
    const ws = new Workspace(
      { '/': new RAMVFS() },
      {
        machines: [new ErringProbe()],
        mode: MountMode.EXEC,
        policies: [seen],
      },
    )
    try {
      const io = await ws.shell('native-tool')
      expect(new TextDecoder().decode(await materialize(io.stderr))).toBe('streamed\n')
      expect(results[0]).toContain('"stderr":"streamed\\n"')
    } finally {
      await ws.close()
    }
  })

  // The record keeps what the program wrote and why it failed, with or
  // without a sink for its stderr.
  it.each(['warn-tool', 'warn-tool && echo done > /out'])(
    'keeps what %s wrote and why it failed',
    async (line) => {
      class WarnsThenFails extends ProcessProbe {
        override async runProcess(
          _e: unknown,
          _p: PathSpec[],
          _argv: string[],
          _ctx: Context,
          _out: OutputFn,
          errors: OutputFn,
        ): Promise<RunResult> {
          await errors(ENC.encode('warning\n'))
          throw new Error('provider unavailable')
        }
      }
      const results: string[] = []
      const seen: Policy = {
        postExecute(ctx: ExecuteResultContext) {
          results.push(JSON.stringify(ctx.results))
          return null
        },
      }
      const ws = new Workspace(
        { '/': new RAMVFS() },
        {
          machines: [new WarnsThenFails()],
          mode: MountMode.EXEC,
          policies: [seen],
        },
      )
      try {
        await ws.shell(line)
        expect(results.join('\n')).toContain('"warning\\nwarn-tool: provider unavailable\\n"')
      } finally {
        await ws.close()
      }
    },
  )
})

class WarnsThenGoesOn extends ProcessProbe {
  override async runProcess(
    _e: unknown,
    _p: PathSpec[],
    _argv: string[],
    _ctx: Context,
    out: OutputFn,
    errors: OutputFn,
  ): Promise<RunResult> {
    await errors(ENC.encode('warning\n'))
    for (;;) await out(ENC.encode('y\n'))
  }
}

// So does the record of one its reader stopped, early or before its first
// write.
it.each([
  'warn-tool | head -n 1',
  "{ trap '' PIPE; while echo; do sleep .01; done 2> /dev/null; trap - PIPE; warn-tool; } | true",
])('keeps the stderr of a program its reader stopped in the record: %s', async (line) => {
  const results: string[] = []
  const seen: Policy = {
    postExecute(ctx: ExecuteResultContext) {
      results.push(JSON.stringify(ctx.results))
      return null
    },
  }
  const ws = new Workspace(
    { '/': new RAMVFS() },
    { machines: [new WarnsThenGoesOn()], mode: MountMode.EXEC, policies: [seen] },
  )
  try {
    await ws.shell(line)
    expect(results[0]).toContain('"stderr":"warning\\n"')
  } finally {
    await ws.close()
  }
})

class EndlessProbe extends ProcessProbe {
  override async runProcess(
    _e: unknown,
    _p: PathSpec[],
    _argv: string[],
    _ctx: Context,
    out: OutputFn,
  ): Promise<RunResult> {
    for (;;) await out(ENC.encode('y\n'))
  }
}

// A reader that stops early stops the program, as SIGPIPE stops it.
it('exits 141 when its reader stopped it', async () => {
  const ws = new Workspace(
    { '/': new RAMVFS() },
    { machines: [new EndlessProbe()], mode: MountMode.EXEC },
  )
  try {
    const io = await ws.shell('endless-tool | head -n 1; echo "${PIPESTATUS[@]}"')
    expect(new TextDecoder().decode(await materialize(io.stdout))).toBe('y\n141 0\n')
  } finally {
    await ws.close()
  }
})

// So does one that left before the program wrote anything.
it('exits 141 when nobody reads it any more', async () => {
  const ws = new Workspace(
    { '/': new RAMVFS() },
    { machines: [new EndlessProbe()], mode: MountMode.EXEC },
  )
  try {
    const io = await ws.shell(
      "{ trap '' PIPE; while echo; do sleep .01; done 2> /dev/null; " +
        'trap - PIPE; endless-tool; echo st=$? >&2; } | true',
    )
    expect(new TextDecoder().decode(await materialize(io.stderr))).toBe('st=141\n')
  } finally {
    await ws.close()
  }
})

// An output cap stops the program the same way, and the command's record,
// which postExecute policies read, keeps the status it settled with.
it('records a program its cap stopped as 141', async () => {
  DEFAULT_COMMAND_LIMITS['endless-tool'] = new Limit({ maxLines: 1 })
  const results: string[] = []
  const seen: Policy = {
    postExecute(ctx: ExecuteResultContext) {
      results.push(JSON.stringify(ctx.results))
      return null
    },
  }
  const ws = new Workspace(
    { '/': new RAMVFS() },
    {
      machines: [new EndlessProbe()],
      mode: MountMode.EXEC,
      policies: [seen],
    },
  )
  try {
    const io = await ws.shell('endless-tool')
    expect(new TextDecoder().decode(await materialize(io.stdout))).toBe('y\n')
    expect(io.exitCode).toBe(141)
    expect(results[0]).toContain('"exitCode":141')
  } finally {
    delete DEFAULT_COMMAND_LIMITS['endless-tool']
    await ws.close()
  }
})

// A program whose stderr goes where its stdout goes (`2>&1`) runs joined on
// its machine, which writes the two into one stream in the order the program
// wrote them; one whose redirects part them (`2>&1 >f`, or an `exec 2>f`
// inside the group) runs as any other, its streams Mirage's to route.
describe('a joined program', () => {
  it.each([
    ['prog 2>&1', 'out\nerr\n', '', true],
    ['prog', 'out\n', 'err\n', false],
    ['prog 2>&1 >/dev/null', 'err\n', '', false],
    ['{ prog; } 2>&1 | cat', 'out\nerr\n', '', true],
    ['prog &> /data/o; cat /data/o', 'out\nerr\n', '', true],
    ['{ prog < /dev/null; } 2>&1', 'out\nerr\n', '', true],
    ['{ exec 2>/data/e; prog; } 2>&1; echo -; cat /data/e', 'out\n-\nerr\n', '', false],
    ['{ exec 2>&-; prog; } 2>&1', 'out\n', '', false],
    ['exec >/data/l; prog 2>&1; exec >&2; cat /data/l', '', 'out\nerr\n', true],
    ['{ exec 2>/data/e; { prog; } >&1; } 2>&1; echo -; cat /data/e', 'out\n-\nerr\n', '', false],
  ])('runs %j joined on its machine as its redirects say', async (line, said, errs, joined) => {
    const enc = new TextEncoder()
    const box = new ScriptedMachine('box', () => ({
      exitCode: 0,
      stdout: enc.encode('out\n'),
      stderr: enc.encode('err\n'),
    }))
    const ws = new Workspace(
      { '/data': new RAMVFS() },
      { mode: MountMode.WRITE, machines: { box } },
    )
    try {
      const result = await ws.shell(line)
      const dec = new TextDecoder()
      expect([dec.decode(result.stdout), dec.decode(result.stderr)]).toEqual([said, errs])
      expect(box.joined).toEqual([joined])
    } finally {
      await ws.close()
    }
  })
})

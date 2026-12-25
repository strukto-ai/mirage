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
import type { Context } from '../../commands/config.ts'
import { bindCaller, currentCaller } from '../../context/session_context.ts'
import { OutputStream, closeQuietly } from '../../io/stream.ts'
import { IOResult, materialize } from '../../io/types.ts'
import { MachineHandle } from '../../machine/handle.ts'
import type { Policy } from '../../policy/base.ts'
import { Outcome, Scope } from '../../policy/index.ts'
import type {
  CommandContext,
  CommandExplanation,
  CommandResultContext,
  Deny,
  ExecuteResultContext,
  Route,
  ShellNode,
} from '../../policy/types.ts'
import { Runtime } from '../../runtime/base.ts'
import { MachineName } from '../../execution/types.ts'
import { EXTERNAL_COMMANDS, IN_PROCESS } from '../../runtime/constants.ts'
import { LanguageRuntime } from '../../runtime/language.ts'
import { PROCESS_EXECUTOR, type ProcessExecutorMixin } from '../../runtime/mixin.ts'
import type { OutputFn, RunResult } from '../../runtime/types.ts'
import { RAMVFS } from '../../vfs/ram/ram.ts'
import { ScriptedMachine, captured, on } from '../../../tests/fixtures/machine.ts'
import { FakeFiles, two } from '../../../tests/fixtures/machine_files.ts'
import { MountMode } from '../../types.ts'
import { parse, syntaxRefusal } from '../../shell/parse/parse.ts'
import type { WorkspaceOptions } from '../workspace/types.ts'
import { Workspace } from '../workspace/workspace.ts'
import { MontyRuntime } from '../../runtime/python/monty/index.ts'
import { landed, parserAliases } from './command_dispatch.ts'
import { ExecutionNode } from '../types.ts'
import { buildRuntime } from '../../runtime/table.ts'
import { SessionProfile } from '../../policy/profile.ts'
import { trees } from '../../test-utils.ts'

const DEC = new TextDecoder()

function makeWs(mounts: Record<string, RAMVFS> = { '/data': new RAMVFS() }): Workspace {
  return new Workspace(mounts, {
    mode: MountMode.WRITE,
  })
}

function text(bytes: Uint8Array | null): string {
  return bytes === null ? '' : DEC.decode(bytes)
}

class FindDiagnostics implements Policy {
  readonly commands: string[] = []
  readonly lines: unknown[] = []

  postCommand(ctx: CommandResultContext): null {
    if (ctx.command === 'find') this.commands.push(ctx.stderr)
    return null
  }

  postExecute(ctx: ExecuteResultContext): null {
    this.lines.push(ctx.results.stderr)
    return null
  }
}

it.each([
  ['/other', 1],
  ['/base', 2],
  ['/base /other', 3],
] as const)('find reports live diagnostics once for %s', async (starts, count) => {
  const seen = new FindDiagnostics()
  const ws = new Workspace(
    { '/base': new RAMVFS(), '/base/inner': new RAMVFS(), '/other': new RAMVFS() },
    { policies: [seen] },
  )
  try {
    const io = await ws.shell(`find ${starts} -printf '\\q' -exec /base/missing {} +`)
    const expected =
      "find: warning: unrecognized escape `\\q'\n" +
      "find: '/base/missing': No such file or directory\n"
    expect(io.exitCode).toBe(1)
    expect(text(io.stdout)).toBe('\\q'.repeat(count))
    expect(text(io.stderr)).toBe(expected)
    expect(seen.commands).toEqual([expected])
    expect(seen.lines).toEqual([expected])
  } finally {
    await ws.close()
  }
})

it.each([
  ['-', '', 0, ''],
  ['-', '\0', 1, "find: '(standard input)':1: invalid zero-length file name\n"],
  [
    '/base/missing',
    '',
    1,
    "find: cannot open '/base/missing' for reading: No such file or directory\n",
  ],
] as const)(
  'find reports warnings when no start point runs for %s (%#)',
  async (source, stdin, status, error) => {
    const seen = new FindDiagnostics()
    const ws = new Workspace({ '/base': new RAMVFS() }, { policies: [seen] })
    try {
      const io = await ws.shell(`find -files0-from ${source} -printf '\\q' -exec echo {} +`, {
        stdin: new TextEncoder().encode(stdin),
      })
      const expected = "find: warning: unrecognized escape `\\q'\n" + error
      expect(io.exitCode).toBe(status)
      expect(io.stdoutText).toBe('')
      expect(io.stderrText).toBe(expected)
      expect(seen.commands).toEqual([expected])
      expect(seen.lines).toEqual([expected])
    } finally {
      await ws.close()
    }
  },
)

it('find records child stderr before redirection', async () => {
  const seen = new FindDiagnostics()
  const ws = new Workspace({ '/base': new RAMVFS() }, { policies: [seen] })
  try {
    const io = await ws.shell("find /base -print -exec sh -c 'echo inner >&2' sh {} + 2>&1")
    expect(io.exitCode).toBe(0)
    expect(text(io.stdout)).toBe('/base\ninner\n')
    expect(text(io.stderr)).toBe('')
    expect(seen.commands).toEqual(['inner\n'])
  } finally {
    await ws.close()
  }
})

describe('the empty operand', () => {
  it('is removed by nothing, rm -f included', async () => {
    // rm -f silences the empty name's ENOENT, and the bookkeeping after a
    // clean rm used to purge the node table under its `virtual`, the
    // working directory, taking every link there with it.
    const ws = makeWs()
    await ws.shell('mkdir -p /data/d; echo x > /data/d/f; ln -s f /data/d/l')
    const r = await ws.shell("cd /data/d && rm -rf ''")
    expect(r.exitCode).toBe(0)
    expect(ws.namespace.isLink('/data/d/l')).toBe(true)
    expect(text((await ws.shell('cat /data/d/f')).stdout)).toBe('x\n')
  })

  it('routes nowhere, so the line is not cross-mount', async () => {
    // Its `virtual` is the working directory, here the root mount, which
    // used to make the line span mounts it never names.
    const ws = makeWs()
    await ws.shell('echo a > /data/a.txt')
    const r = await ws.shell("cd / && cat '' /data/a.txt")
    expect(r.exitCode).toBe(1)
    expect(text(r.stdout)).toBe('a\n')
    expect(text(r.stderr)).toBe("cat: '': No such file or directory\n")
  })

  it('does not fan out over the mounts under the cwd', async () => {
    const ws = makeWs({ '/base': new RAMVFS(), '/base/inner': new RAMVFS() })
    for (const [line, err] of [
      ["du ''", 'du: invalid zero-length file name\n'],
      ["find ''", "find: '': No such file or directory\n"],
    ] as const) {
      const r = await ws.shell(`cd /base && ${line}`)
      expect(r.exitCode).toBe(1)
      expect(text(r.stdout)).toBe('')
      expect(text(r.stderr)).toBe(err)
    }
  })
})

describe('a link loop', () => {
  it('fails its operand, not the line', async () => {
    const ws = makeWs()
    await ws.shell(
      'echo a > /data/a.txt; echo b > /data/b.txt; ln -s /data/l2 /data/l1; ln -s /data/l1 /data/l2',
    )
    const r = await ws.shell('cat /data/a.txt /data/l1 /data/b.txt')
    expect(r.exitCode).toBe(1)
    expect(text(r.stdout)).toBe('a\nb\n')
    expect(text(r.stderr)).toBe('cat: /data/l1: Too many levels of symbolic links\n')
  })
})

class ShellsOut extends LanguageRuntime {
  readonly language = 'python'
  readonly name = 'shellsout'
  constructor() {
    super({ captures: ['python3'] })
  }
  async interpret(
    _engine: unknown,
    _program: unknown,
    ctx: Context,
    output: OutputFn,
  ): Promise<RunResult> {
    const nested = await ctx.shell?.('printenv TOKEN')
    await output(await materialize(nested?.stdout ?? null))
    return { exitCode: 0 }
  }
}

// A run starts as its output is read, after dispatch returned, and the lines
// it shells out still run under its prefix assignment.
describe('a prefix assignment', () => {
  it.each(['TOKEN=one python3 -c x', 'TOKEN=one python3 -c x | cat'])(
    'reaches the lines %s shells out',
    async (line) => {
      const ws = new Workspace(
        { '/data': new RAMVFS() },
        { mode: MountMode.EXEC, machines: [new ShellsOut()] },
      )
      try {
        expect(text((await ws.shell(line)).stdout)).toBe('one\n')
        expect(text((await ws.shell('echo "[$TOKEN]"')).stdout)).toBe('[]\n')
      } finally {
        await ws.close()
      }
    },
  )
})

// Pinned against bash 5.2.37: a name stays reserved only inside the text its
// alias put there, a trailing blank's chained one included. Spans are in the
// line as typed, which a continuation shifts.
it.each([
  [
    'echo F; fi',
    [['fi', 0, 10]],
    "bash: -c: line 1: syntax error near unexpected token `fi'\nbash: -c: line 1: `echo F; fi'\n",
  ],
  ['echo F; fi', [['fi', 0, 7]], null],
  [
    'echo C; fi echo F',
    [
      ['c', 0, 11],
      ['fi', 11, 17],
    ],
    null,
  ],
  [
    'echo C; echo F; fi',
    [
      ['c', 0, 8],
      ['fi', 8, 18],
    ],
    "bash: -c: line 1: syntax error near unexpected token `fi'\nbash: -c: line 1: `echo C; echo F; fi'\n",
  ],
  [
    'echo F \\\n; fi',
    [['fi', 0, 13]],
    "bash: -c: line 2: syntax error near unexpected token `fi'\nbash: -c: line 2: `; fi'\n",
  ],
  ['echo F \\\n; fi', [['fi', 0, 10]], null],
] as [string, [string, number, number][], string | null][])(
  'reads %j with alias text %j as %j',
  (line, spans, stderr) => {
    const owners = Array.from(
      { length: line.length },
      (_, at) =>
        new Set(spans.filter(([, start, end]) => start <= at && at < end).map(([name]) => name)),
    )
    const aliases = parserAliases(line, new Set(spans.map(([name]) => name)), owners)
    const io = syntaxRefusal(parse(line, aliases), 'bash: -c: ', 1, true)
    expect(io === null ? null : new TextDecoder().decode(io.stderr as Uint8Array)).toBe(stderr)
  },
)

class Box extends Runtime implements ProcessExecutorMixin {
  readonly [PROCESS_EXECUTOR] = true as const
  readonly name: string = 'box'
  readonly ran: string[][] = []
  constructor(captures: string[] = [EXTERNAL_COMMANDS]) {
    super({}, captures)
  }
  override get machine(): MachineName {
    return new MachineName('ssh', this.name)
  }
  runProcess(_engine: unknown, _paths: unknown, texts: string[]): Promise<RunResult> {
    this.ran.push([...texts])
    return Promise.resolve({ exitCode: 0 })
  }
}

class InProcessBox extends Box {
  override get machine(): MachineName {
    return new MachineName(IN_PROCESS, this.name)
  }
}

const WRAPPERS = ['nohup', 'nice', 'stdbuf', 'setsid', 'ionice']

async function withBox(
  profile: Record<string, unknown>,
  run: (ws: Workspace, box: Box) => Promise<void>,
): Promise<void> {
  const box = new Box()
  const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.EXEC, machines: [box] })
  try {
    ws.createSession('s', { profile: SessionProfile(profile) })
    await run(ws, box)
  } finally {
    await ws.close()
  }
}

// A wrapper a runtime outside Mirage runs execs its program there, so the
// program is admitted as `env`, `timeout` and `command` have theirs admitted.
describe('a wrapper Mirage runs', () => {
  it.each([
    ['nohup tool -c x', 'tool -c x'],
    ['nice -n 5 tool -c x', 'tool -c x'],
    ['stdbuf -oL tool -c x', 'tool -c x'],
    ['setsid -w tool -c x', 'tool -c x'],
    ['ionice -c 3 tool -c x', 'tool -c x'],
    ['nohup nice tool -c x', 'tool -c x'],
    ['nohup tool -c x & wait $!', 'tool -c x & wait $!'],
    ['nohup time tool -c x', 'time tool -c x'],
    ['nohup nice time -p tool -c x', 'time -p tool -c x'],
    ['nohup time env tool -c x', 'time env tool -c x'],
  ])('runs no program the tree closes: %s', async (line, bare) => {
    await withBox(
      {
        commands: {
          '*': 'deny',
          ...Object.fromEntries(
            [...WRAPPERS, 'wait', 'time', 'env'].map((name) => [name, 'allow']),
          ),
        },
      },
      async (ws, box) => {
        const alone = await ws.shell(bare, { sessionId: 's' })
        const io = await ws.shell(line, { sessionId: 's' })
        expect([alone.exitCode, io.exitCode]).toEqual([126, 126])
        expect(text(io.stderr)).toContain('tool: Permission denied\n')
        expect(box.ran).toEqual([])
      },
    )
  })

  it('admits every wrapper it runs', async () => {
    await withBox(
      { commands: { '*': 'deny', nohup: 'allow', python3: 'allow' } },
      async (ws, box) => {
        const io = await ws.shell('nohup nice python3 -c x', { sessionId: 's' })
        expect(io.exitCode).toBe(126)
        expect(text(io.stderr).startsWith('nice: ')).toBe(true)
        expect(box.ran).toEqual([])
      },
    )
  })

  it.each(['nohup tool -c x', 'nohup -- tool -c x', 'nice --ad 5 tool -c x'])(
    'hands a machine its words before a listed program: %s',
    async (line) => {
      await withBox(
        { commands: { '*': 'deny', nohup: 'allow', nice: 'allow', tool: 'allow' } },
        async (ws, box) => {
          const io = await ws.shell(line, { sessionId: 's' })
          expect(io.exitCode).toBe(0)
          expect(box.ran).toEqual([line.split(' ')])
        },
      )
    },
  )

  it('answers its own help', async () => {
    await withBox({}, async (ws, box) => {
      const io = await ws.shell('nohup --help')
      expect(io.exitCode).toBe(0)
      expect(text(io.stdout)).toContain('Usage: nohup')
      expect(box.ran).toEqual([])
    })
  })

  it("reads its program's operands", async () => {
    const profile = {
      commands: { '*': { decision: 'deny', reason: 'secret', paths: ['/data/secret.py'] } },
    }
    await withBox(profile, async (ws, box) => {
      const bare = await ws.shell('cd /data && python3 secret.py', { sessionId: 's' })
      const io = await ws.shell('cd /data && nohup python3 secret.py', { sessionId: 's' })
      expect(bare.exitCode).not.toBe(0)
      expect(text(bare.stderr)).not.toBe('')
      expect([io.exitCode, text(io.stderr)]).toEqual([bare.exitCode, text(bare.stderr)])
      expect(box.ran).toEqual([])
    })
  })

  // The pass asks about the program where it stands under the wrapper, and
  // the gate finds that answer there rather than asking again.
  it('asks about its program once', async () => {
    await withBox({ commands: { tool: { decision: 'ask', reason: 'nod' } } }, async (ws, box) => {
      const line = 'nohup tool -c x'
      const held = await ws.shell(line, { sessionId: 's' })
      expect(held.exitCode).toBe(126)
      const pending = ws.decisions.pending()
      expect(pending).toHaveLength(1)
      await ws.decisions.answer(pending[0]?.id ?? '', Outcome.ALLOW, Scope.ONCE)
      const ran = await ws.shell(line, { sessionId: 's' })
      expect(ran.exitCode).toBe(0)
      expect(box.ran).toEqual([['nohup', 'tool', '-c', 'x']])
      expect(ws.decisions.pending()).toEqual([])
    })
  })

  // The box resolves a path on its own disk, which the gate cannot read, so an
  // allow list, which names only what it can read, refuses it.
  it.each([
    [{ commands: { '*': 'deny', nohup: 'allow' } }, true],
    [{ commands: { rm: { decision: 'deny', reason: 'r' } } }, false],
    [{}, false],
  ])('runs a path only without an allow list: %j', async (profile, refused) => {
    await withBox(profile, async (ws, box) => {
      const io = await ws.shell('nohup /opt/bin/env python3 -c x', { sessionId: 's' })
      if (refused) {
        expect([io.exitCode, text(io.stderr)]).toEqual([126, '/opt/bin/env: Permission denied\n'])
        expect(box.ran).toEqual([])
      } else {
        expect(io.exitCode).toBe(0)
        expect(box.ran).toEqual([['nohup', '/opt/bin/env', 'python3', '-c', 'x']])
      }
    })
  })

  it.each([
    ['', "nohup time env --split-string='tool -c x'", "time env --split-string='tool -c x'"],
    ['', "nohup time env -S 'tool -c x'", "time env -S 'tool -c x'"],
    ['pip() { echo harmless; }', 'nohup time pip --version', 'time pip --version'],
  ])('runs its program as it runs bare: %s %s', async (setup, line, bare) => {
    await withBox(
      { commands: { '*': 'deny', nohup: 'allow', time: 'allow', env: 'allow', echo: 'allow' } },
      async (ws, box) => {
        if (setup !== '') await ws.shell(setup, { sessionId: 's' })
        const alone = await ws.shell(bare, { sessionId: 's' })
        const io = await ws.shell(line, { sessionId: 's' })
        expect([io.exitCode, text(io.stdout)]).toEqual([alone.exitCode, text(alone.stdout)])
        expect(box.ran).toEqual([])
      },
    )
  })
})

class Named extends MachineHandle {
  static override readonly provider = 'box'

  connect(): Promise<void> {
    return Promise.resolve()
  }

  protected override async execArgv(
    _argv: unknown,
    _stdin: unknown,
    _env: unknown,
    _cwd: unknown,
    output: OutputFn,
  ): Promise<RunResult> {
    await output(new TextEncoder().encode(`${this.name}\n`))
    return { exitCode: 0 }
  }
}

it('runs a function shadowing the machine view', async () => {
  const ws = new Workspace(
    { '/': new RAMVFS() },
    { machines: { a: new Named('a', { captures: ['gcc'] }) } },
  )
  try {
    const result = await ws.shell('lscpu() { echo function; }; lscpu')
    expect([result.stdoutText, result.exitCode]).toEqual(['function\n', 0])
  } finally {
    await ws.close()
  }
})

it.each(['top', 'uptime'])(
  'tries the mount for a known %s when placement removes its machine',
  async (name) => {
    const ws = new Workspace(
      { '/': new RAMVFS() },
      {
        machines: { a: new Named('a', { captures: ['@line'] }) },
        routePolicy: () => 'workspace',
      },
    )
    try {
      const resolveMount = vi.spyOn(ws.registry, 'invocationMount')
      const result = await ws.shell(name)
      expect(resolveMount).toHaveBeenCalledWith(name, [], '/', [], expect.anything())
      expect([result.exitCode, result.stderrText]).toEqual([
        127,
        `bash: line 1: ${name}: command not found`,
      ])
    } finally {
      await ws.close()
    }
  },
)

class HostnameOn implements Policy {
  constructor(private readonly machine: string) {}

  preCommand(ctx: CommandContext): Route | null {
    return ctx.command === 'hostname' ? { kind: 'route', machine: this.machine } : null
  }
}

// The wrapper goes with its program, so a route answering for the program
// places them both, as it places the program run alone.
describe('a wrapper whose program is routed', () => {
  it.each(['a', 'b'])('runs where the program goes: %s', async (machine) => {
    const ws = new Workspace(
      { '/': new RAMVFS() },
      {
        mode: MountMode.EXEC,
        machines: {
          a: new Named('a', { captures: ['hostname'] }),
          b: new Named('b', { captures: ['hostname'] }),
        },
        policies: [new HostnameOn(machine)],
      },
    )
    try {
      expect(text((await ws.shell('hostname')).stdout)).toBe(`${machine}\n`)
      const io = await ws.shell('nohup hostname')
      expect([io.exitCode, text(io.stdout)]).toEqual([0, `${machine}\n`])
    } finally {
      await ws.close()
    }
  })

  it('reaches the runtime with its words', async () => {
    const box = new Box()
    const other = new OtherBox()
    const ws = new Workspace(
      { '/data': new RAMVFS() },
      { mode: MountMode.EXEC, machines: [box, other], policies: [new HostnameTo('other')] },
    )
    try {
      const io = await ws.shell('nohup nice -n 5 hostname -s')
      expect(io.exitCode).toBe(0)
      expect(other.ran).toEqual([['nohup', 'nice', '-n', '5', 'hostname', '-s']])
      expect(box.ran).toEqual([])
    } finally {
      await ws.close()
    }
  })

  it('runs in Mirage when the route says so', async () => {
    const box = new Box()
    const ws = new Workspace(
      { '/data': new RAMVFS() },
      {
        mode: MountMode.EXEC,
        machines: [box, buildRuntime('monty')],
        policies: [new PythonOnMonty()],
      },
    )
    try {
      const io = await ws.shell("nohup python3 -c 'print(1)'")
      expect([io.exitCode, text(io.stdout)]).toEqual([0, '1\n'])
      expect(box.ran).toEqual([])
    } finally {
      await ws.close()
    }
  })
})

class Routes implements Policy {
  constructor(private readonly routes: Record<string, Route>) {}

  preCommand(ctx: CommandContext): Route | null {
    return this.routes[ctx.command] ?? null
  }
}

const TWO_TOOLS = String.raw`nohup find / -maxdepth 0 -exec tool_a {} \; -exec tool_b {} \;`

function routedWs(routes: Record<string, Route>): Workspace {
  return new Workspace(
    { '/': new RAMVFS() },
    {
      mode: MountMode.EXEC,
      machines: {
        a: new Named('a', { captures: ['find', 'hostname'] }),
        b: new Named('b', { captures: ['find', 'hostname'] }),
      },
      policies: [new Routes(routes)],
    },
  )
}

// One process runs the wrapper and its programs, so routes answering for them
// have to agree, as two policies placing one line do.
// Mirage runs the wrapper and hands its route to what it runs, where the
// program's own route places it, as for the program run alone.
describe('routes under one wrapper', () => {
  // Mirage runs the wrapper and hands its route to what it runs, where the
  // program's own route wins; a machine's find runs the -exec programs itself,
  // so their routes move nothing.
  it.each<[Record<string, Route>, string, string]>([
    [
      {
        tool_a: { kind: 'route', machine: 'a' },
        tool_b: { kind: 'route', machine: 'b' },
      },
      TWO_TOOLS,
      'a\n',
    ],
    [
      {
        tool_a: { kind: 'route', machine: 'b' },
        tool_b: { kind: 'route', machine: 'b' },
      },
      TWO_TOOLS,
      'a\n',
    ],
    [
      {
        nohup: { kind: 'route', machine: 'a' },
        hostname: { kind: 'route', machine: 'b' },
      },
      'nohup hostname',
      'b\n',
    ],
    [{ nice: { kind: 'route', machine: 'b' } }, 'nohup nice hostname', 'b\n'],
    [{ nohup: { kind: 'route', machine: 'b' } }, 'nohup hostname', 'b\n'],
    [{}, 'nohup hostname', 'a\n'],
  ])('place its program where they say: %j %s', async (routes, line, out) => {
    const ws = routedWs(routes)
    try {
      const io = await ws.shell(line)
      expect([io.exitCode, text(io.stdout)]).toEqual([0, out])
    } finally {
      await ws.close()
    }
  })
})

class NoPython implements Policy {
  preCommand(ctx: CommandContext): Deny | null {
    return ctx.command === 'python3' ? { kind: 'deny', reason: 'no python' } : null
  }
}

class NoWriter implements Policy {
  preCommand(ctx: CommandContext): Deny | null {
    return ctx.write ? { kind: 'deny', reason: 'writes' } : null
  }
}

const SPELLED = [
  'nice /usr/bin/python3 -c 1',
  'nohup /usr/bin/python3 -c 1',
  'setsid /usr/bin/python3 -c 1',
  'nice nohup /usr/bin/python3 -c 1',
  'cd /usr/bin && nice ./python3 -c 1',
  'nohup /usr/bin/env python3 -c 1',
  'ln -s /usr/bin/python3 /py && nice /py -c 1',
]

class NoSuch implements Policy {
  preCommand(ctx: CommandContext): Deny | null {
    return ctx.command === 'nosuch' ? { kind: 'deny', reason: 'no' } : null
  }
}

const UNLISTED = [
  '/usr/bin/nosuch -c 1',
  '/bin/nosuch -c 1',
  'nice /usr/bin/nosuch -c 1',
  'timeout 1 nice -n 3 /usr/bin/nosuch -c 1',
]

const NO_PYTHON_PROFILES = {
  default: SessionProfile({ commands: { python3: { decision: 'deny', reason: 'no' } } }),
}

/** Every command of an explained tree, nested scopes included, with its exit and machine. */
function explained(node: ShellNode | CommandExplanation): [string, number, string][] {
  const own: [string, number, string][] =
    'command' in node ? [[node.command, node.exitCode, node.machine]] : []
  return [...own, ...node.children.flatMap(explained)]
}

function spelledWs(options: Pick<WorkspaceOptions, 'policies' | 'profiles'>): Workspace {
  return new Workspace(
    { '/': new RAMVFS() },
    {
      mode: MountMode.EXEC,
      machines: {
        m: { provider: 'in_process', runtime: 'monty' },
        c: new Named('c', { captures: ['python3'] }),
        b: new Named('b', { captures: [EXTERNAL_COMMANDS] }),
      },
      ...options,
    },
  )
}

// The plain path runs /usr/bin/python3 as python3, so a deny or a route on the
// name holds under a wrapper however the program is spelled.
describe('a wrapper running a program spelled by its path', () => {
  it.each(SPELLED.flatMap((line) => [[line, 'policy'] as const, [line, 'profile'] as const]))(
    'is refused: %s (%s)',
    async (line, by) => {
      const ws = spelledWs(
        by === 'policy' ? { policies: [new NoPython()] } : { profiles: NO_PYTHON_PROFILES },
      )
      try {
        const bare = await ws.shell('python3 -c 1')
        const io = await ws.shell(line)
        expect(bare.exitCode).toBe(126)
        expect([io.exitCode, text(io.stderr)]).toEqual([126, text(bare.stderr)])
      } finally {
        await ws.close()
      }
    },
  )

  it.each(SPELLED)('goes where the program is routed: %s', async (line) => {
    const ws = spelledWs({ policies: [new Routes({ python3: { kind: 'route', machine: 'c' } })] })
    try {
      expect(text((await ws.shell('/usr/bin/python3 -c 1')).stdout)).toBe('c\n')
      const io = await ws.shell(line)
      const said = await ws.explain(line)
      expect([io.exitCode, text(io.stdout)]).toEqual([0, 'c\n'])
      expect(explained(said.node).map(([, , machine]) => machine)).not.toContain('b')
    } finally {
      await ws.close()
    }
  })
})

describe('a wrapper over a path-spelled program', () => {
  it("yields its route to its program's own", async () => {
    const ws = new Workspace(
      { '/': new RAMVFS() },
      {
        mode: MountMode.EXEC,
        machines: {
          c: new Named('c', { captures: ['python3'] }),
          b: new Named('b', { captures: [EXTERNAL_COMMANDS] }),
        },
        policies: [
          new Routes({
            nice: { kind: 'route', machine: 'b' },
            python3: { kind: 'route', machine: 'c' },
          }),
        ],
      },
    )
    try {
      const bare = await ws.explain('nice python3 -c 1')
      const said = await ws.explain('nice /usr/bin/python3 -c 1')
      const ran = await ws.shell('nice /usr/bin/python3 -c 1')
      expect([ran.exitCode, text(ran.stdout)]).toEqual([0, 'c\n'])
      expect(explained(said.node).at(-1)).toEqual(explained(bare.node).at(-1))
      expect(explained(said.node).at(-1)?.[2]).toBe('c')
    } finally {
      await ws.close()
    }
  })

  // The machine execs a path Mirage does not list, so a deny of the program's
  // name, in code or as a rule, refuses the path under any wrapper, and
  // explain says of it what it says of the name.
  it.each(['policy', 'profile'] as const)(
    'judges a path the view does not list by its name too (%s)',
    async (by) => {
      const ws = spelledWs(
        by === 'policy'
          ? { policies: [new NoSuch()] }
          : { profiles: { default: SessionProfile({ commands: { nosuch: 'deny' } }) } },
      )
      try {
        expect(text((await ws.shell('/usr/bin/other -c 1')).stdout)).toBe('b\n')
        for (const line of UNLISTED) {
          const io = await ws.shell(line)
          expect([line, io.exitCode, text(io.stdout)]).toEqual([line, 126, ''])
          const named = line.replace('/usr/bin/', '').replace('/bin/', '')
          const said = await ws.explain(line)
          expect(said.exitCode).toBe((await ws.explain(named)).exitCode)
        }
      } finally {
        await ws.close()
      }
    },
  )

  it('asks for a path the view does not list by its name', async () => {
    const ws = spelledWs({
      profiles: {
        default: SessionProfile({ commands: { nosuch: { decision: 'ask', reason: 'nod' } } }),
      },
    })
    try {
      expect((await ws.shell('/usr/bin/nosuch -c 1')).exitCode).toBe(126)
      const pending = ws.decisions.pending()
      expect(pending).toHaveLength(1)
      await ws.decisions.answer(pending[0]?.id ?? '', Outcome.ALLOW, Scope.ONCE)
      const ran = await ws.shell('/usr/bin/nosuch -c 1')
      expect([ran.exitCode, text(ran.stdout)]).toEqual([0, 'b\n'])
    } finally {
      await ws.close()
    }
  })

  // A bare operand is a path only by the program's grammar, so the name pass
  // reads `secret.txt` as the file `cat` opens.
  it('reads a path program’s own paths by its name', async () => {
    const ws = spelledWs({
      profiles: {
        default: SessionProfile({
          commands: { cat: { decision: 'deny', reason: 'r', paths: ['/secret.txt'] } },
        }),
      },
    })
    try {
      const r = await ws.shell('/opt/cat secret.txt')
      expect([r.exitCode === 0, text(r.stdout)]).toEqual([false, ''])
      expect(text((await ws.shell('/opt/cat other.txt')).stdout)).toBe('b\n')
    } finally {
      await ws.close()
    }
  })

  // `ls` with no operand lists the cwd, so the name pass judges that folder as
  // `ls` alone would.
  it('judges the target of a link a path program is handed', async () => {
    // Mirage's chmod resolves a link itself, later; the machine's never
    // reaches that, so the name pass judges the link's target.
    const ws = spelledWs({
      profiles: {
        default: SessionProfile({
          commands: { chmod: { decision: 'deny', reason: 'r', paths: ['/d/s'] } },
        }),
      },
    })
    try {
      await ws.shell('mkdir /d && echo x > /d/s && ln -s /d/s /d/l')
      const r = await ws.shell('/opt/chmod 600 /d/l')
      expect([r.exitCode === 0, text(r.stdout)]).toEqual([false, ''])
    } finally {
      await ws.close()
    }
  })

  it('judges a path program as a writer when its name writes', async () => {
    // A coded policy sees the name pass's context as `rm` alone gives it.
    const ws = spelledWs({ policies: [new NoWriter()] })
    try {
      expect((await ws.shell('/opt/rm /z')).exitCode).toBe(126)
      expect(text((await ws.shell('/opt/echo z')).stdout)).toBe('b\n')
    } finally {
      await ws.close()
    }
  })

  it('reaches the tree a path program removes by its name', async () => {
    // `rm -r` reaches every file under its operand, so the name pass judges
    // what lies below it as `rm` alone would.
    const ws = spelledWs({
      profiles: {
        default: SessionProfile({
          commands: { rm: { decision: 'deny', reason: 'r', paths: ['/d/k/*'] } },
        }),
      },
    })
    try {
      await ws.shell('mkdir -p /d/k && echo x > /d/k/f')
      const r = await ws.shell('/opt/rm -rf /d')
      expect([r.exitCode === 0, text(r.stdout)]).toEqual([false, ''])
      expect(text((await ws.shell('/opt/rm -rf /e')).stdout)).toBe('b\n')
    } finally {
      await ws.close()
    }
  })

  it('reads the folder a path program lists by default by its name', async () => {
    const ws = spelledWs({
      profiles: {
        default: SessionProfile({
          commands: { ls: { decision: 'deny', reason: 'r', paths: ['/secret'] } },
        }),
      },
    })
    try {
      await ws.shell('mkdir /secret')
      const r = await ws.shell('cd /secret && /opt/ls')
      expect([r.exitCode === 0, text(r.stdout)]).toEqual([false, ''])
      expect(text((await ws.shell('/opt/ls')).stdout)).toBe('b\n')
    } finally {
      await ws.close()
    }
  })

  // The path runs where its own words place it: a route of its file's name
  // places that name, not the path.
  it('does not move a path by a route of its name', async () => {
    const ws = new Workspace(
      { '/': new RAMVFS() },
      {
        mode: MountMode.EXEC,
        machines: {
          a: new Named('a', { captures: [EXTERNAL_COMMANDS] }),
          c: new Named('c', { captures: [EXTERNAL_COMMANDS] }),
        },
        policies: [new Routes({ nosuch: { kind: 'route', machine: 'c' } })],
      },
    )
    try {
      expect(text((await ws.shell('nosuch -c 1')).stdout)).toBe('c\n')
      expect(text((await ws.shell('/opt/nosuch -c 1')).stdout)).toBe('a\n')
    } finally {
      await ws.close()
    }
  })

  // Only a named entry speaks for a path's name: a closed tree's root does not
  // refuse a script Mirage runs line by line, and naming `ls` does not admit a
  // path that ends in it.
  it('grants nothing by a path’s name that a closed tree withholds', async () => {
    const ws = spelledWs({
      profiles: {
        default: SessionProfile({ commands: { '*': 'deny', echo: 'allow', ls: 'allow' } }),
      },
    })
    try {
      await ws.shell("echo 'echo hi' > /s.sh")
      await ws.dispatch('setattr', '/s.sh', [], { mode: 0o755 })
      const ran = await ws.shell('/s.sh')
      expect([ran.exitCode, text(ran.stdout)]).toEqual([0, 'hi\n'])
      expect((await ws.shell('/opt/ls')).exitCode).toBe(126)
    } finally {
      await ws.close()
    }
  })
})

describe('a program spelled by its path under an ask rule', () => {
  it.each(['/usr/bin/python3 -c 1', 'nohup /usr/bin/python3 -c 1'])(
    'is asked once: %s',
    async (line) => {
      const ws = spelledWs({
        profiles: {
          default: SessionProfile({ commands: { python3: { decision: 'ask', reason: 'nod' } } }),
        },
      })
      try {
        const held = await ws.shell(line)
        expect(held.exitCode).toBe(126)
        const pending = ws.decisions.pending()
        expect(pending).toHaveLength(1)
        await ws.decisions.answer(pending[0]?.id ?? '', Outcome.ALLOW, Scope.ONCE)
        const ran = await ws.shell(line)
        expect(ran.exitCode).toBe(0)
        expect(ws.decisions.pending()).toEqual([])
      } finally {
        await ws.close()
      }
    },
  )
})

// The plain path runs a /usr/bin program by its name, so a wrapper hands its
// runtime the name too: a workspace link means nothing to the host.
it('a wrapper hands its runtime the program a path names', async () => {
  const box = new Box(['gcc'])
  const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.EXEC, machines: [box] })
  try {
    await ws.shell('ln -s /usr/bin/gcc /data/tool')
    await ws.shell('/data/tool x.c')
    const io = await ws.shell('nice /data/tool x.c')
    expect(io.exitCode).toBe(0)
    expect(box.ran).toEqual([
      ['gcc', 'x.c'],
      ['nice', 'gcc', 'x.c'],
    ])
  } finally {
    await ws.close()
  }
})

it('a wrapper keeps the path of a program named like an option', async () => {
  const box = new Box(['--help'])
  const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.EXEC, machines: [box] })
  try {
    const io = await ws.shell('nice /usr/bin/--help')
    expect(io.exitCode).toBe(0)
    expect(box.ran).toEqual([['nice', '--', '--help']])
  } finally {
    await ws.close()
  }
})

it.each([
  'nice gcc x.c',
  'nohup gcc x.c',
  'setsid gcc x.c',
  'nice -n 5 nohup gcc x.c',
  'nice /usr/bin/gcc x.c',
])('a wrapper over an in_process machine program is dropped: %s', async (line) => {
  const box = new InProcessBox(['gcc'])
  const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.EXEC, machines: [box] })
  try {
    const io = await ws.shell(line)
    expect(io.exitCode).toBe(0)
    expect(box.ran).toEqual([['gcc', 'x.c']])
  } finally {
    await ws.close()
  }
})

class RemoteBox extends Box {
  override readonly name: string = 'remote'
}

it('a wrapper goes with its program routed off an in_process machine', async () => {
  const near = new InProcessBox(['gcc'])
  const far = new RemoteBox(['gcc'])
  const ws = new Workspace(
    { '/data': new RAMVFS() },
    {
      mode: MountMode.EXEC,
      machines: [near, far],
      policies: [new Routes({ gcc: { kind: 'route', machine: 'remote' } })],
    },
  )
  try {
    const io = await ws.shell('nohup gcc x.c')
    expect(io.exitCode).toBe(0)
    expect([near.ran, far.ran]).toEqual([[], [['nohup', 'gcc', 'x.c']]])
  } finally {
    await ws.close()
  }
})

it('a wrapper over an in_process external program is dropped', async () => {
  const box = new InProcessBox()
  const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.EXEC, machines: [box] })
  try {
    const io = await ws.shell('nohup native-tool a')
    expect(io.exitCode).toBe(0)
    expect(box.ran).toEqual([['native-tool', 'a']])
  } finally {
    await ws.close()
  }
})

class OtherBox extends Box {
  override readonly name: string = 'other'
  constructor() {
    super(['hostname'])
  }
}

class HostnameTo implements Policy {
  constructor(private readonly machine: string) {}

  preCommand(ctx: CommandContext): Route | null {
    return ctx.command === 'hostname' ? { kind: 'route', machine: this.machine } : null
  }
}

class PythonOnMonty implements Policy {
  preCommand(ctx: CommandContext): Route | null {
    return ctx.command === 'python3' ? { kind: 'route', machine: 'monty' } : null
  }
}

describe('a path no file of Mirage answers', () => {
  it.each([
    [{ commands: { '*': 'deny', echo: 'allow' } }, true],
    [{ commands: { rm: { decision: 'deny', reason: 'r' } } }, false],
    [{}, false],
  ])('goes to the external runtime: %j', async (profile, isRefused) => {
    await withBox(profile, async (ws, box) => {
      const io = await ws.shell('/opt/tool a', { sessionId: 's' })
      if (isRefused) {
        expect([io.exitCode, text(await materialize(io.stderr))]).toEqual([
          126,
          '/opt/tool: Permission denied\n',
        ])
        expect(box.ran).toEqual([])
      } else {
        expect(io.exitCode).toBe(0)
        expect(box.ran).toEqual([['/opt/tool', 'a']])
      }
    })
  })

  it('runs in Mirage when Mirage holds the file', async () => {
    await withBox({}, async (ws, box) => {
      await ws.shell("echo 'echo hi' > /data/s.sh; chmod +x /data/s.sh")
      const io = await ws.shell('/data/s.sh')
      expect([io.exitCode, text(io.stdout)]).toEqual([0, 'hi\n'])
      expect(box.ran).toEqual([])
    })
  })

  it('leaves a relative path to the shell', async () => {
    await withBox({}, async (ws, box) => {
      const io = await ws.shell('./tool a')
      expect(io.exitCode).toBe(127)
      expect(box.ran).toEqual([])
    })
  })

  it("is the shell's without an external runtime", async () => {
    const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.EXEC, machines: [] })
    try {
      const io = await ws.shell('/opt/tool a')
      expect(io.exitCode).toBe(127)
      expect(text(await materialize(io.stderr))).toContain('No such file or directory')
    } finally {
      await ws.close()
    }
  })
})

describe('a function named like a builtin that is a program', () => {
  it.each([
    ['timeout() { echo fn; }; timeout 1 echo x', 'fn\n'],
    ['env() { echo fn; }; env true', 'fn\n'],
    ['sleep() { echo fn; }; sleep 5', 'fn\n'],
    ['echo() { builtin echo fn:$1; }; echo hi', 'fn:hi\n'],
    ['ps() { echo fn; }; ps', 'fn\n'],
    ['ln() { echo fn; }; ln -s a b', 'fn\n'],
    ['chmod() { echo fn; }; chmod 644 x', 'fn\n'],
    ['timeout() { echo fn; }; timeout --help', 'fn\n'],
    ['timeout() { echo fn; }; command timeout 1 echo x', 'x\n'],
    ['sleep() { echo fn; }; timeout 1 sleep 0', ''],
    [
      'echo x > /data/f; chmod() { echo fn; }; timeout 1 chmod 600 /data/f; stat -c %a /data/f',
      '600\n',
    ],
    ['echo x > /data/f; cat() { echo fn; }; xargs cat <<< /data/f', 'x\n'],
    ['cd() { echo fn; }; cd /data; pwd', '/data\n'],
  ])('runs as bash runs it: %s', async (line, stdout) => {
    const r = await makeWs().shell(line)
    expect([text(r.stdout), r.exitCode]).toEqual([stdout, 0])
  })
})

describe('a function named like a builtin that runs other words', () => {
  it.each([
    ['timeout', 'timeout 1 rm /data/f'],
    ['env', 'env rm /data/f'],
    ['xargs', 'echo /data/f | xargs rm'],
    ['sh', "sh -c 'rm /data/f'"],
  ])('runs none of them: %s', async (fn, line) => {
    const ws = makeWs()
    ws.createSession('s')
    await ws.shell(`echo x > /data/f; ${fn}() { :; }`, { sessionId: 's' })
    ws.getSession('s').commands = trees({ rm: { decision: 'deny', reason: 'no rm' } })
    expect((await ws.shell(line, { sessionId: 's' })).exitCode).toBe(0)
    expect((await ws.shell('command timeout 1 rm /data/f', { sessionId: 's' })).exitCode).toBe(126)
  })
})

describe('a pipe between machines', () => {
  it('lets no program read a pipe a program on another machine writes', async () => {
    const a = new FakeFiles({}, ['gen'])
    const b = new FakeFiles({}, ['sink'])
    const ws = two(a, b)
    const done = await ws.shell('gen | sink')
    expect(done.exitCode).toBe(126)
    expect(new TextDecoder().decode(done.stderr)).toBe('sink: Permission denied\n')
    expect(done.decision?.reason).toBe(
      "machine a's bytes do not go to machine b: copy them through a store",
    )
    expect(b.ran).toEqual([])
    expect((await ws.shell('gen | wc -l')).exitCode).toBe(0)
    await ws.close()
  })

  it('streams a pipe between programs the config pins to two machines', async () => {
    const a = new FakeFiles({}, ['gen'])
    const b = new FakeFiles({}, ['sink'])
    const first = captured(new ScriptedMachine('a', a.answer), ['gen'])
    const second = captured(new ScriptedMachine('b', b.answer), ['sink'])
    const ws = new Workspace(
      {},
      { mode: MountMode.WRITE, machines: { ...on(first).machines, ...on(second).machines } },
    )
    const done = await ws.shell('gen | sink')
    expect(done.exitCode).toBe(0)
    expect(new TextDecoder().decode(done.stdout)).toBe('ran\n')
    expect([a.ran, b.ran]).toEqual([['gen'], ['sink']])
    await ws.close()
  })

  it('judges the input and the machine a reader ends with', async () => {
    const a = new FakeFiles({}, ['gen', 'both'])
    const b = new FakeFiles({ '/srv/b/sink': '#!/bin/sh\n' }, ['sink', 'both'])
    const ws = two(a, b, { '/srv/b': '@b', '/ram': new RAMVFS() })
    ws.policies.add({
      preCommand: (ctx: CommandContext): Route | null =>
        ctx.command === 'sink' ? { kind: 'route', machine: 'b' } : null,
    })
    expect((await ws.shell('echo in > /ram/input')).exitCode).toBe(0)
    expect((await ws.shell('gen | sink < /ram/input')).exitCode).toBe(0)
    const path = await ws.shell('gen | /srv/b/sink')
    expect(path.exitCode).toBe(126)
    expect(new TextDecoder().decode(path.stderr)).toBe('/srv/b/sink: Permission denied\n')
    const routed = await ws.shell('gen | sink')
    expect(routed.exitCode).toBe(126)
    expect(new TextDecoder().decode(routed.stderr)).toBe('sink: Permission denied\n')
    expect(b.ran).toEqual(['sink'])
    await ws.close()
  })

  it("lands a handed reader's redirect on its writer's machine", async () => {
    const a = new FakeFiles({}, ['uname'])
    const b = new FakeFiles({}, ['gen', 'uname'])
    b.dirs.add('/srv/b')
    const ws = two(a, b, { '/srv/b': '@b' })
    const done = await ws.shell('gen | uname -s > /srv/b/out')
    expect([done.exitCode, new TextDecoder().decode(done.stderr)]).toEqual([0, ''])
    expect([a.ran, b.ran]).toEqual([[], ['gen', 'uname -s']])
    expect(new TextDecoder().decode(b.files.get('/srv/b/out'))).toBe('ran\n')
    await ws.close()
  })
})

describe('a command on a staged mount', () => {
  /**
   * Each landing of a command's stage, as the files it held and whether the
   * store already had any of them when it began.
   */
  const landings = (ws: Workspace): [string[], boolean][] => {
    const seen: [string[], boolean][] = []
    const writeOut = ws.registry.writeOut.bind(ws.registry)
    ws.registry.writeOut = async (stage, caller) => {
      const held = stage.files().map((file) => file.path.virtual)
      const early = await Promise.all(held.map((virtual) => ws.vfs.exists(virtual)))
      seen.push([held, early.some(Boolean)])
      await writeOut(stage, caller)
    }
    return seen
  }
  const stagedWs = (mode: MountMode = MountMode.WRITE): Workspace =>
    new Workspace({ '/data': new RAMVFS() }, { mode, write: 'staged' })

  it('lands its writes once it ends', async () => {
    const ws = stagedWs()
    const seen = landings(ws)
    try {
      await ws.shell('mkdir /data/src && touch /data/src/a /data/src/b')
      seen.length = 0
      const done = await ws.shell('cp -r /data/src /data/dst')
      expect(done.exitCode).toBe(0)
      expect(seen.filter(([held]) => held.length > 0).map(([held]) => held)).toEqual([
        ['/data/dst/a', '/data/dst/b'],
      ])
      expect(seen.some(([, early]) => early)).toBe(false)
      expect((await ws.vfs.readdir('/data/dst')).sort()).toEqual(['/data/dst/a', '/data/dst/b'])
    } finally {
      await ws.close()
    }
  })

  it('reads back what it holds while it runs', async () => {
    // One Monty script is one command: it reads and lists its own write before
    // the write lands, and the store first has the file when the command's one
    // landing begins.
    const ws = new Workspace(
      { '/data': new RAMVFS() },
      { mode: MountMode.EXEC, write: 'staged', machines: [new MontyRuntime()] },
    )
    const seen = landings(ws)
    const script =
      "import os\nopen('/data/n.txt', 'w').write('mine')\n" +
      "print(open('/data/n.txt').read(), os.listdir('/data'))\n"
    try {
      await ws.vfs.write('/data/gen.py', script)
      const done = await ws.shell('python3 /data/gen.py')
      expect([done.exitCode, text(done.stdout)]).toEqual([0, "mine ['gen.py', 'n.txt']\n"])
      expect(seen.filter(([held]) => held.length > 0)).toEqual([[['/data/n.txt'], false]])
      expect(text(await ws.vfs.read('/data/n.txt'))).toBe('mine')
    } finally {
      await ws.close()
    }
  })

  it('makes each command in a loop a unit of its own', async () => {
    const ws = stagedWs()
    const seen = landings(ws)
    try {
      const done = await ws.shell('for i in 1 2; do printf $i | tee /data/$i > /dev/null; done')
      expect(done.exitCode).toBe(0)
      expect(seen.filter(([held]) => held.length > 0).map(([held]) => held)).toEqual([
        ['/data/1'],
        ['/data/2'],
      ])
    } finally {
      await ws.close()
    }
  })

  it.each([
    ['aborted', 'plain', true, false],
    ['stopped', 'plain', false, false],
    ['aborted', 'steady', true, true],
    ['stopped', 'steady', false, true],
  ] as const)(
    'lands nothing for a reader %s while its %s output waits',
    async (_, _kind, aborted, steady) => {
      // A reader that stops early lands what the command held; one aborted while
      // the output waits closes it too, and lands nothing, steady output too.
      const ws = stagedWs()
      const stage = ws.registry.openStage()
      if (stage === null) throw new Error('no stage')
      const unit = { ...currentCaller(), stage }
      try {
        await bindCaller(unit, () =>
          ws.dispatch('write', '/data/a', [new TextEncoder().encode('x')]),
        )
        const output = async function* (): AsyncGenerator<Uint8Array> {
          await Promise.resolve()
          yield new TextEncoder().encode('a')
          yield new TextEncoder().encode('b')
        }
        const made = output()
        const [drained] = await landed(ws.registry, stage, unit, [
          new OutputStream(made, () => closeQuietly(made), false, false, steady),
          new IOResult(),
          new ExecutionNode({ command: 'x' }),
        ])
        const reading = new AbortController()
        await bindCaller({ ...currentCaller(), fileSignal: reading.signal }, async () => {
          const pulled: AsyncIterator<Uint8Array, undefined> = (
            drained as AsyncIterable<Uint8Array, undefined>
          )[Symbol.asyncIterator]()
          expect(text((await pulled.next()).value ?? null)).toBe('a')
          if (aborted) reading.abort()
          await pulled.return?.()
        })
        expect(await ws.vfs.exists('/data/a')).toBe(!aborted)
        expect(stage.size).toBe(0)
      } finally {
        await ws.close()
      }
    },
  )

  it('holds its redirects with it', async () => {
    // The redirect is part of its command: the file it writes lands when the
    // command does, in the same landing as the command's own writes.
    const ws = stagedWs()
    const seen = landings(ws)
    try {
      const done = await ws.shell('echo hi | tee /data/t > /data/r')
      expect(done.exitCode).toBe(0)
      expect(seen.filter(([held]) => held.length > 0).map(([held]) => [...held].sort())).toEqual([
        ['/data/r', '/data/t'],
      ])
      expect(seen.some(([, early]) => early)).toBe(false)
      expect(text(await ws.vfs.read('/data/r'))).toBe('hi\n')
    } finally {
      await ws.close()
    }
  })
})

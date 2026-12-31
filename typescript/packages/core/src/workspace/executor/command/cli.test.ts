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
import { ScriptedMachine, captured, failed, ok, on } from '../../../../tests/fixtures/machine.ts'
import { ConfigClient } from '../../../core/api/base.ts'
import type { RAMState } from '../../../core/ram/client.ts'
import { AST_GREP } from '../../../commands/cli/builtin/ast_grep/index.ts'
import { CLI, CLIHandler } from '../../../commands/cli/types.ts'
import { command } from '../../../commands/registry.ts'
import { FlagView } from '../../../commands/spec/flag_view.ts'
import { Argument, CommandSpec, UsageStyle } from '../../../commands/spec/types.ts'
import { IOResult, materialize } from '../../../io/types.ts'
import { SessionProfile } from '../../../policy/profile.ts'
import { StreamRefusal } from '../../../rs/errors.ts'
import type { Runtime } from '../../../runtime/base.ts'
import { LanguageRuntime } from '../../../runtime/language.ts'
import { PythonRuntime } from '../../../runtime/python/base.ts'
import { MontyRuntime } from '../../../runtime/python/monty/index.ts'
import { noWorker } from '../../../runtime/python/pyodide/errors.ts'
import type { Language, OutputFn, Program, RunAnswer, RunResult } from '../../../runtime/types.ts'
import { ScriptSource } from '../../../runtime/types.ts'
import { HOST, IN_PROCESS } from '../../../runtime/constants.ts'
import { registerRuntime } from '../../../runtime/table.ts'
import { MountMode, PathSpec } from '../../../types.ts'
import { Activity } from '../../../utils/activity.ts'
import { RAMVFS } from '../../../vfs/ram/ram.ts'
import { varsFromEnv } from '../../session/session.ts'
import { ToolRegistry } from '../../tools/registry.ts'
import type { CLIInstall } from '../../tools/types.ts'
import * as lookup from '../../lookup/lookup.ts'
import { MountEntry } from '../../mount/mount.ts'
import { SessionState } from '../../session/session.ts'
import type { ExecutionNode } from '../../types.ts'
import { Workspace } from '../../workspace/workspace.ts'
import { reachesService } from '../../../commands/cli/walk.ts'
import { handleCli } from './cli.ts'
import * as commands from './command.ts'
import type { Context } from '../../../commands/types.ts'
import { type CommandFn } from '../../../commands/types.ts'

// Mirrors python/tests/workspace/executor/command/test_cli.py.

const calls: { client: ConfigClient; paths: PathSpec[]; texts: string[]; ctx: Context }[] = []
const dec = new TextDecoder()

function send(
  client: ConfigClient,
  paths: PathSpec[],
  texts: string[],
  ctx: Context,
): [Uint8Array, IOResult] {
  calls.push({ client, paths, texts, ctx })
  const token = (client.config as { token: string }).token
  return [new TextEncoder().encode(`sent[${token}]\n`), new IOResult()]
}

function makeInstall(name = 'prog'): CLIInstall {
  const spec = new CLI({
    spec: new CommandSpec({
      name: 'prog',
      arguments: [new Argument(['-v', '--verbose'], { action: 'count' })],
      subcommands: [
        new CommandSpec({
          name: 'message',
          subcommands: [
            new CommandSpec({
              name: 'send',
              arguments: [
                new Argument(['-t', '--to'], { required: true }),
                new Argument('--style', { choices: ['top', 'bottom'] }),
                new Argument('texts', { metavar: '', nargs: '*' }),
              ],
            }),
          ],
        }),
      ],
    }),
    handlers: { 'message send': new CLIHandler({ fn: send }) },
    configModel: (input) => input,
  })
  return installOf(name, spec, { token: 'tok' })
}

function installOf(name: string, cli: CLI, config: unknown = null): CLIInstall {
  return { name, cli, config, client: new ConfigClient(config), activity: new Activity() }
}

describe('handleCli', () => {
  it('runs the leaf with config, group flags, and texts', async () => {
    calls.length = 0
    const install = makeInstall()
    const parts = ['prog', '-vv', 'message', 'send', '-t', '#eng', 'hello', 'world']
    const session = new SessionState({ sessionId: 't', vars: varsFromEnv({ EDITOR: 'vi' }) })
    const [stdout, io, node] = await handleCli(install, parts, session)
    expect(io.exitCode).toBe(0)
    expect(dec.decode(await materialize(stdout))).toBe('sent[tok]\n')
    const inv = calls.pop()
    expect((inv?.client.config as { token: string }).token).toBe('tok')
    expect(inv?.texts).toEqual(['hello', 'world'])
    expect(inv?.ctx.flags.to).toBe('#eng')
    expect(inv?.ctx.flags.verbose).toBe(2)
    expect(inv?.ctx.argv).toEqual(['-vv', 'message', 'send', '-t', '#eng', 'hello', 'world'])
    // $PWD is exported, so a CLI subprocess inherits it as bash's would.
    expect(inv?.ctx.env).toEqual({ EDITOR: 'vi', PWD: '/' })
    expect(node.command).toBe('prog -vv message send -t #eng hello world')
    const pathsInstall = installOf(
      'paths',
      new CLI({
        spec: new CommandSpec({
          name: 'paths',
          arguments: [
            new Argument('prefix', { nargs: '?' }),
            new Argument('FILE', { type: 'path' }),
            new Argument('--output', {
              type: 'path',
              nargs: 1,
              env: 'OUTPUT',
              default: './default',
            }),
          ],
        }),
        handlers: { '': new CLIHandler({ fn: send }) },
      }),
      { token: 'tok' },
    )
    for (const words of [['report.txt'], ['prefix', 'report.txt']]) {
      const expectedOutput = words.length > 1 ? 'environment' : 'default'
      const pathSession = new SessionState({
        sessionId: 'paths',
        cwd: '/work',
        vars: varsFromEnv(words.length > 1 ? { OUTPUT: './environment' } : {}),
      })
      const [stdout, result] = await handleCli(pathsInstall, ['paths', ...words], pathSession)
      await materialize(stdout)
      expect(result.exitCode).toBe(0)
      const received = calls.pop()
      expect(received?.texts).toEqual(words.slice(0, -1))
      expect(received?.paths.map((path) => path.virtual)).toEqual(['/work/report.txt'])
      expect(received?.ctx.flags.output).toBeInstanceOf(PathSpec)
      const output = new FlagView(received?.ctx.flags ?? {}, received?.ctx.spec).asPaths('output')
      expect(output.map((path) => [path.virtual, path.rawPath])).toEqual([
        [`/work/${expectedOutput}`, `./${expectedOutput}`],
      ])
    }
  })

  it('refuses an unknown verb with git wording, exit 1', async () => {
    const install = makeInstall('renamed')
    const [, io, node] = await handleCli(
      install,
      ['renamed', 'bogus'],
      new SessionState({ sessionId: 't' }),
    )
    expect(io.exitCode).toBe(1)
    expect(dec.decode(await materialize(io.stderr))).toBe(
      "renamed: 'bogus' is not a renamed command. See 'renamed --help'.\n",
    )
    expect(node.exitCode).toBe(1)
  })

  it('bare group prints usage to stdout, exit 1', async () => {
    const install = makeInstall()
    const [stdout, io] = await handleCli(
      install,
      ['prog', 'message'],
      new SessionState({ sessionId: 't' }),
    )
    expect(io.exitCode).toBe(1)
    const out = dec.decode(await materialize(stdout))
    expect(out).toContain('usage: prog message')
    expect(out).toContain('send')
  })

  it('leaf --help prints the installed prog, exit 0', async () => {
    const install = makeInstall('renamed')
    const [stdout, io] = await handleCli(
      install,
      ['renamed', 'message', 'send', '--help'],
      new SessionState({ sessionId: 't' }),
    )
    expect(io.exitCode).toBe(0)
    const out = dec.decode(await materialize(stdout))
    expect(out.startsWith('usage: renamed message send ')).toBe(true)
    expect(out).toContain('--help')
  })

  it('a leaf declaring --help is handed the flag', async () => {
    // Injection is skipped for a leaf that declares --help, so the
    // answer is the leaf's too: intercepting it anyway would make the
    // declaration unreachable.
    const ownHelp: CommandFn = (_config, _paths, _texts, ctx) => [
      new TextEncoder().encode(`help=${String(ctx.flags.help as boolean | undefined)}\n`),
      new IOResult(),
    ]
    const spec = new CLI({
      spec: new CommandSpec({
        name: 'prog',
        arguments: [new Argument('--help', { action: 'store_true', help: 'own help' })],
      }),
      handlers: { '': new CLIHandler({ fn: ownHelp }) },
    })
    const install = installOf('prog', spec)
    const [stdout, io] = await handleCli(
      install,
      ['prog', '--help'],
      new SessionState({ sessionId: 't' }),
    )
    expect(io.exitCode).toBe(0)
    expect(dec.decode(await materialize(stdout))).toBe('help=true\n')
  })

  it('leaf usage errors exit 2 with prog attribution', async () => {
    const install = makeInstall()
    const [, io] = await handleCli(
      install,
      ['prog', 'message', 'send', 'hi'],
      new SessionState({ sessionId: 't' }),
    )
    expect(io.exitCode).toBe(2)
    expect(dec.decode(await materialize(io.stderr))).toMatch(
      /^prog message send: option '--to' is required/,
    )
    const [, refused] = await handleCli(
      install,
      ['prog', 'message', 'send', '-t', 'a', '--style=x'],
      new SessionState({ sessionId: 't' }),
    )
    expect(refused.exitCode).toBe(2)
    expect(dec.decode(await materialize(refused.stderr))).toBe(
      "prog message send: invalid argument 'x' for '--style'\n" +
        "Valid arguments are:\n  - 'top'\n  - 'bottom'\n" +
        "Try 'prog message send --help' for more information.\n",
    )
  })

  it('carries stdin on the invocation record, never as a flag', async () => {
    calls.length = 0
    const install = makeInstall()
    const stdin = new TextEncoder().encode('body')
    await handleCli(
      install,
      ['prog', 'message', 'send', '-t', 'x'],
      new SessionState({ sessionId: 't' }),
      stdin,
    )
    const inv = calls.pop()
    expect(inv?.ctx.stdin).toBe(stdin)
    expect(inv?.ctx.flags).not.toHaveProperty('stdin')
  })

  it('carries the session cwd on the invocation record', async () => {
    calls.length = 0
    await handleCli(
      makeInstall(),
      ['prog', 'message', 'send', '-t', 'x'],
      new SessionState({ sessionId: 't', cwd: '/data' }),
    )
    expect(calls.pop()?.ctx.cwd.virtual).toBe('/data')
  })
})

class FakePyRuntime extends LanguageRuntime {
  readonly name: string = 'fakepy'
  readonly language: Language = 'python'
  seen: (Context & Program)[] = []
  result: RunAnswer = {
    exitCode: 0,
    stdout: new TextEncoder().encode('ran\n'),
    stderr: new Uint8Array(),
  }

  interpret(
    _engine: unknown,
    program: Program,
    ctx: Context,
    output: OutputFn,
    errors: OutputFn,
  ): Promise<RunResult> {
    this.seen.push({ ...ctx, ...program })
    return this.answer(output, errors)
  }

  /** Write `result` through the sinks and end with its status. */
  protected async answer(output: OutputFn, errors: OutputFn): Promise<RunResult> {
    if (this.result.stdout.byteLength > 0) await output(this.result.stdout)
    if (this.result.stderr.byteLength > 0) await errors(this.result.stderr)
    return { exitCode: this.result.exitCode }
  }
}

class ShellingRuntime extends FakePyRuntime {
  override readonly name = 'shellpy'
  shell: Context['shell']

  override async interpret(
    _engine: unknown,
    _program: Program,
    ctx: Context,
    output: OutputFn,
    errors: OutputFn,
  ): Promise<RunResult> {
    this.shell = ctx.shell
    if (ctx.shell === undefined) throw new Error('missing invocation shell')
    await ctx.shell('echo nested')
    return this.answer(output, errors)
  }
}

class TierPyRuntime extends PythonRuntime {
  seen: (Context & Program)[] = []

  constructor(
    readonly name: string,
    captures?: readonly string[],
  ) {
    super(captures === undefined ? {} : { captures })
  }

  async interpret(
    _engine: unknown,
    program: Program,
    ctx: Context,
    output: OutputFn,
  ): Promise<RunResult> {
    this.seen.push({ ...ctx, ...program })
    await output(new TextEncoder().encode('ran\n'))
    return { exitCode: 0 }
  }
}

class GonePyRuntime extends FakePyRuntime {
  override interpret(): Promise<RunResult> {
    return Promise.reject(noWorker())
  }
}

class OtherPyRuntime extends FakePyRuntime {
  override readonly name = 'otherpy'
}

// Registered as the host's own runtime name, which the table places on a
// host machine.
class HostPyRuntime extends FakePyRuntime {
  override readonly name = 'local'
}

class FakeJsRuntime extends FakePyRuntime {
  override readonly name = 'fakejs'
  override readonly language: Language = 'js'
}

registerRuntime('otherpy', OtherPyRuntime)
registerRuntime('local', HostPyRuntime)
registerRuntime('fakejs', FakeJsRuntime)

class CrashingRuntime extends FakePyRuntime {
  override readonly name = 'crashpy'

  override interpret(): Promise<RunResult> {
    return Promise.reject(new Error('engine exploded'))
  }
}

class SleepingRuntime extends FakePyRuntime {
  override readonly name = 'sleepy'

  override async interpret(
    _engine: unknown,
    program: Program,
    ctx: Context,
    output: OutputFn,
    errors: OutputFn,
  ): Promise<RunResult> {
    this.seen.push({ ...ctx, ...program })
    await new Promise<void>((resolve) =>
      ctx.signal?.addEventListener(
        'abort',
        () => {
          resolve()
        },
        { once: true },
      ),
    )
    return this.answer(output, errors)
  }
}

function scriptInstall(
  opts: {
    machine?: string
    runtime?: string | null
    config?: Record<string, unknown> | null
    language?: Language
    options?: Argument[]
  } = {},
): CLIInstall {
  const spec = new CLI({
    spec: new CommandSpec({ name: 'pager', arguments: [...(opts.options ?? [])] }),
    script: new ScriptSource("print('hi')", opts.language ?? 'python'),
    machine: opts.machine ?? IN_PROCESS,
    runtime: opts.runtime ?? null,
  })
  return installOf('pager', spec, opts.config ?? null)
}

/** A CLI line run to the end of its output, which a script's run settles its status and stderr by. */
async function drained(
  ...args: Parameters<typeof handleCli>
): Promise<[Uint8Array, IOResult, ExecutionNode]> {
  const [stdout, io, node] = await handleCli(...args)
  return [await materialize(stdout), io, node]
}

it('runs a program CLI with verbatim argv on its own machine', async () => {
  const box = captured(new ScriptedMachine('sandbox', (_, data) => ok(data ?? 'done\n')), [])
  const ws = new Workspace(
    { '/': new RAMVFS() },
    { mode: MountMode.EXEC, machines: { monty: new MontyRuntime(), ...on(box).machines } },
  )
  try {
    const spec = new CLI({
      spec: new CommandSpec({ name: 'reports' }),
      program: '/usr/bin/reports',
      machine: 'sandbox',
    })
    ws.registerCli('private', spec)
    await ws.addTools({
      sales: {
        source: { program: '/usr/bin/reports' },
        machine: 'sandbox',
        interfaces: { code_mode: true, mcp: true },
      },
    })
    expect([...ws.tools.mcp.keys()]).toEqual(['mcp__sales__sales'])
    expect(reachesService(spec)).toBe(true)
    const said = await ws.shell("printf input | sales --help 'two words' '; false' -- '*'")
    expect([said.exitCode, said.stdoutText]).toEqual([0, 'input'])
    expect(box.lines).toEqual(["/usr/bin/reports --help 'two words' '; false' -- '*'"])
    const blocked = await ws.session('blocked', {
      profile: SessionProfile({ commands: { sales: 'deny' } }),
    })
    expect((await blocked.shell('sales denied')).exitCode).toBe(126)
    const reply = await ws.tools.mcp
      .get('mcp__sales__sales')
      ?.execute({ args: ['--month', 'March 2026'] })
    expect(reply?.isError).not.toBe(true)
    expect(reply?.content[0]?.text).toBe('done')
    expect(box.lines).toHaveLength(2)
    expect(box.lines.at(-1)).toBe("/usr/bin/reports --month 'March 2026'")
    const called = await ws.tools.codeExecute(
      'monty',
      'print((await tool_search(query="private"))["tools"])\n' +
        'print((await mcp__sales__sales(args=["--year", "2026"]))["content"][0]["text"])',
    )
    expect(called.content[0]?.text).toBe('[]\ndone\n')
    expect(box.lines.at(-1)).toBe('/usr/bin/reports --year 2026')
  } finally {
    await ws.close()
  }
})

it('preserves the exact machine of a program CLI across snapshots', async () => {
  const cli = new CLI({
    spec: new CommandSpec({ name: 'reports' }),
    program: '/opt/report',
    machine: 'sandbox',
  })
  const ws = new Workspace(
    { '/': new RAMVFS() },
    { mode: MountMode.EXEC, tools: { reports: { spec: cli } } },
  )
  ws.registerCli('yearly', cli, null, { codeMode: true })
  let tar: Uint8Array
  try {
    expect(ws.clis().get('reports')?.codeMode).toBe(false)
    tar = await ws.snapshot()
  } finally {
    await ws.close()
  }
  const other = new ScriptedMachine('other', () => ok())
  const box = new ScriptedMachine('sandbox', () => failed('missing\n', 7))
  for (const machine of [other, box]) {
    const loaded = await Workspace.load(tar, on(machine))
    try {
      expect(loaded.clis().get('reports')?.codeMode).toBe(false)
      expect(loaded.clis().get('yearly')?.codeMode).toBe(true)
      const result = await loaded.shell('reports --check')
      if (machine === other) {
        expect(result.exitCode).toBe(127)
        expect(result.stderrText).toContain('sandbox')
        expect(other.lines).toEqual([])
      } else {
        expect([result.exitCode, result.stderrText]).toEqual([7, 'missing\n'])
        expect(box.lines).toEqual(['/opt/report --check'])
      }
    } finally {
      await loaded.close()
    }
  }
})

describe('handleCli script arm', () => {
  it('selects by language and runs with verbatim argv', async () => {
    // The python script lands on the python-speaking entry even though
    // a js entry sits first in the world; argv reaches the program
    // verbatim so it can re-parse natively.
    const py = new FakePyRuntime()
    const js = new FakeJsRuntime()
    const [stdout, io, node] = await drained(
      scriptInstall(),
      ['pager', 'report.txt', 'x'],
      new SessionState({ sessionId: 't' }),
      null,
      { entries: [js, py] },
    )
    expect(io.exitCode).toBe(0)
    expect(dec.decode(await materialize(stdout))).toBe('ran\n')
    expect(js.seen).toEqual([])
    const run = py.seen.pop()
    expect(run?.code).toBe("print('hi')")
    expect(run?.args).toEqual(['report.txt', 'x'])
    expect(node.command).toBe('pager report.txt x')
    expect(node.exitCode).toBe(0)
  })

  it('declared options still pass verbatim', async () => {
    // The spec is a typed entry point: a declared option validates,
    // then the program still receives the raw tokens, the contract a
    // native binary could also honor.
    const py = new FakePyRuntime()
    const install = scriptInstall({
      options: [new Argument(['-n', '--lines'], { type: 'int' })],
    })
    const [, io] = await drained(
      install,
      ['pager', '-n', '3', 'report.txt'],
      new SessionState({ sessionId: 't' }),
      null,
      { entries: [py] },
    )
    expect(io.exitCode).toBe(0)
    expect(py.seen.pop()?.args).toEqual(['-n', '3', 'report.txt'])
  })

  it('the module bit reaches the runtime as a flag', async () => {
    // A .mjs source only runs as an ES module if the engine gets
    // flags.module; without it import and top-level await fail.
    const js = new FakeJsRuntime()
    const spec = new CLI({
      spec: new CommandSpec({ name: 'pager' }),
      script: new ScriptSource('export const x = 1', 'js', true),
    })
    const install = installOf('pager', spec)
    const [, io] = await drained(install, ['pager'], new SessionState({ sessionId: 't' }), null, {
      entries: [js],
    })
    expect(io.exitCode).toBe(0)
    expect(js.seen.pop()?.flags.module).toBe(true)
  })

  it('a non-module script sends no module flag', async () => {
    const py = new FakePyRuntime()
    await drained(scriptInstall(), ['pager'], new SessionState({ sessionId: 't' }), null, {
      entries: [py],
    })
    expect(py.seen.pop()?.flags).toEqual({ c: "print('hi')", scriptCli: true })
  })

  it('the env carries MIRAGE_CLI_CONFIG as JSON', async () => {
    const py = new FakePyRuntime()
    const session = new SessionState({ sessionId: 't', vars: varsFromEnv({ EDITOR: 'vi' }) })
    const [, io] = await drained(
      scriptInstall({ config: { apiKey: 'k1' } }),
      ['pager'],
      session,
      null,
      { entries: [py] },
    )
    expect(io.exitCode).toBe(0)
    expect(py.seen.pop()?.env).toEqual({
      EDITOR: 'vi',
      PWD: '/',
      MIRAGE_CLI_CONFIG: '{"apiKey":"k1"}',
    })
  })

  it('the env omits MIRAGE_CLI_CONFIG without config', async () => {
    const py = new FakePyRuntime()
    await drained(scriptInstall(), ['pager'], new SessionState({ sessionId: 't' }), null, {
      entries: [py],
    })
    expect(py.seen.pop()?.env).not.toHaveProperty('MIRAGE_CLI_CONFIG')
  })

  it('is named by its installed head word', async () => {
    // The program's own name rides argv slot 0, so its messages read
    // 'pager:' and two installs of one program are distinguishable.
    const py = new FakePyRuntime()
    const install = installOf('renamed', scriptInstall().cli)
    await drained(install, ['renamed', 'report.txt'], new SessionState({ sessionId: 't' }), null, {
      entries: [py],
    })
    const run = py.seen.pop()
    expect(run?.prog).toBe('renamed')
    expect(run?.args).toEqual(['report.txt'])
  })

  it('stdin reaches the program', async () => {
    const py = new FakePyRuntime()
    const stdin = new TextEncoder().encode('body')
    await drained(scriptInstall(), ['pager'], new SessionState({ sessionId: 't' }), stdin, {
      entries: [py],
    })
    expect(py.seen.pop()?.stdin).toEqual(stdin)
  })

  it('--help reaches a program that declared nothing', async () => {
    // A grammarless script root answers its own --help: mirage would
    // render a page documenting only --help, which documents nothing.
    const py = new FakePyRuntime()
    const [, io] = await drained(
      scriptInstall(),
      ['pager', '--help'],
      new SessionState({ sessionId: 't' }),
      null,
      { entries: [py] },
    )
    expect(io.exitCode).toBe(0)
    expect(py.seen.pop()?.args).toEqual(['--help'])
  })

  it('--help renders when the spec declares a grammar', async () => {
    // Declaring options opts back into the entry point, where the
    // rendered page is truthful and the program never runs.
    const py = new FakePyRuntime()
    const install = scriptInstall({
      options: [new Argument(['-n', '--lines'], { type: 'int' })],
    })
    const [stdout, io] = await drained(
      install,
      ['pager', '--help'],
      new SessionState({ sessionId: 't' }),
      null,
      { entries: [py] },
    )
    expect(io.exitCode).toBe(0)
    const out = dec.decode(await materialize(stdout))
    expect(out.startsWith('usage: pager ')).toBe(true)
    expect(out).toContain('--lines')
    expect(py.seen).toEqual([])
  })

  it('an undeclared flag reaches the program', async () => {
    // The program is the parser, so a flag it accepts must not be
    // refused on its behalf: a yaml tools entry declares no grammar at
    // all, which would leave the tier operand-only.
    const py = new FakePyRuntime()
    const [, io] = await drained(
      scriptInstall(),
      ['pager', '--width', '80', '-n', 'x'],
      new SessionState({ sessionId: 't' }),
      null,
      { entries: [py] },
    )
    expect(io.exitCode).toBe(0)
    expect(py.seen.pop()?.args).toEqual(['--width', '80', '-n', 'x'])
  })

  it('a script with a grammar refuses an undeclared flag', async () => {
    const py = new FakePyRuntime()
    const install = scriptInstall({
      options: [new Argument(['-n', '--lines'], { type: 'int' })],
    })
    const [, io] = await drained(
      install,
      ['pager', '--frobnicate'],
      new SessionState({ sessionId: 't' }),
      null,
      { entries: [py] },
    )
    expect(io.exitCode).toBe(2)
    expect(dec.decode(await materialize(io.stderr))).toMatch(
      /^pager: unrecognized option '--frobnicate'/,
    )
    expect(py.seen).toEqual([])
  })

  it('the runtime pin is honored', async () => {
    // The named runtime runs the script even when an earlier entry on the
    // same machine speaks the same language.
    const first = new FakePyRuntime()
    const pinned = new OtherPyRuntime()
    const [, io] = await drained(
      scriptInstall({ runtime: 'otherpy' }),
      ['pager'],
      new SessionState({ sessionId: 't' }),
      null,
      { entries: [first, pinned] },
    )
    expect(io.exitCode).toBe(0)
    expect(first.seen).toEqual([])
    expect(pinned.seen).toHaveLength(1)
  })

  it('the machine pin is honored', async () => {
    // A host script skips the in-process entry that speaks python.
    const first = new FakePyRuntime()
    const pinned = new HostPyRuntime()
    const [, io] = await drained(
      scriptInstall({ machine: HOST }),
      ['pager'],
      new SessionState({ sessionId: 't' }),
      null,
      { entries: [first, pinned] },
    )
    expect(io.exitCode).toBe(0)
    expect(first.seen).toEqual([])
    expect(pinned.seen).toHaveLength(1)
  })

  // python3 binds to the second entry, but the script names its own
  // machine, so the first in-process entry speaking python runs it.
  it('runs on its machine, not where python3 is bound', async () => {
    const first = new TierPyRuntime('first', [])
    const second = new TierPyRuntime('second')
    const ws = new Workspace(
      { '/ram/': new RAMVFS() },
      { mode: MountMode.EXEC, machines: [first, second] },
    )
    try {
      ws.registerCli('pager', scriptInstall().cli)
      const result = await ws.shell('pager')
      expect(result.exitCode).toBe(0)
      expect(first.seen).toHaveLength(1)
      expect(second.seen).toEqual([])
    } finally {
      await ws.close()
    }
  })

  // The interpreter is missing, not the program: 127, as python3 answers.
  it('exits 127 when its runtime is unavailable', async () => {
    const [, io, node] = await drained(
      scriptInstall(),
      ['pager'],
      new SessionState({ sessionId: 't' }),
      null,
      { entries: [new GonePyRuntime()] },
    )
    expect(io.exitCode).toBe(127)
    expect(dec.decode(await materialize(io.stderr))).toBe(`pager: ${noWorker().message}\n`)
    expect(node.exitCode).toBe(127)
  })

  it('exits 127 with no entry on its machine', async () => {
    const py = new FakePyRuntime()
    const [, io, node] = await drained(
      scriptInstall({ machine: HOST }),
      ['pager'],
      new SessionState({ sessionId: 't' }),
      null,
      { entries: [py] },
    )
    expect(io.exitCode).toBe(127)
    expect(dec.decode(await materialize(io.stderr))).toBe(
      "pager: no host machine runs python scripts (workspace machines: 'fakepy')\n",
    )
    expect(node.exitCode).toBe(127)
    expect(py.seen).toEqual([])
  })

  it('a runtime language mismatch exits 127', async () => {
    const js = new FakeJsRuntime()
    const [, io] = await drained(
      scriptInstall({ runtime: 'fakejs' }),
      ['pager'],
      new SessionState({ sessionId: 't' }),
      null,
      { entries: [js] },
    )
    expect(io.exitCode).toBe(127)
    expect(dec.decode(await materialize(io.stderr))).toBe(
      "pager: no in_process machine runs python scripts on 'fakejs' (workspace machines: 'fakejs')\n",
    )
    expect(js.seen).toEqual([])
  })

  it('no language match exits 127', async () => {
    const py = new FakePyRuntime()
    const [, io] = await drained(
      scriptInstall({ language: 'js' }),
      ['pager'],
      new SessionState({ sessionId: 't' }),
      null,
      { entries: [py] },
    )
    expect(io.exitCode).toBe(127)
    expect(dec.decode(await materialize(io.stderr))).toBe(
      "pager: no in_process machine runs js scripts (workspace machines: 'fakepy')\n",
    )
  })

  it('outside a workspace exits 127', async () => {
    const [, io] = await drained(scriptInstall(), ['pager'], new SessionState({ sessionId: 't' }))
    expect(io.exitCode).toBe(127)
    expect(dec.decode(await materialize(io.stderr))).toBe(
      'pager: no in_process machine runs python scripts (workspace machines: none)\n',
    )
  })

  it('a crash reports prog-prefixed exit 1', async () => {
    const crash = new CrashingRuntime()
    const [, io, node] = await drained(
      scriptInstall(),
      ['pager'],
      new SessionState({ sessionId: 't' }),
      null,
      { entries: [crash] },
    )
    expect(io.exitCode).toBe(1)
    expect(dec.decode(await materialize(io.stderr))).toBe('pager: engine exploded\n')
    expect(node.exitCode).toBe(1)
    expect(dec.decode(node.stderr)).toBe('pager: engine exploded\n')
  })

  // A script's run starts as its output is read, after the leaf returned,
  // so its shell stays live until that output settles.
  it('a script reaches the shell while its output is read', async () => {
    const evaluate = vi.fn(() => Promise.resolve(new IOResult()))
    const shelling = new ShellingRuntime()
    const [, io] = await drained(
      scriptInstall(),
      ['pager'],
      new SessionState({ sessionId: 't' }),
      null,
      { entries: [shelling], shell: evaluate },
    )
    expect(io.exitCode).toBe(0)
    expect(evaluate).toHaveBeenCalledTimes(1)
    if (shelling.shell === undefined) throw new Error('missing saved shell')
    await expect(shelling.shell('echo late')).rejects.toThrow('no longer active')
  })

  it('the exit code and stderr surface', async () => {
    const py = new FakePyRuntime()
    py.result = {
      exitCode: 3,
      stdout: new Uint8Array(),
      stderr: new TextEncoder().encode('boom\n'),
    }
    const [stdout, io, node] = await drained(
      scriptInstall(),
      ['pager'],
      new SessionState({ sessionId: 't' }),
      null,
      { entries: [py] },
    )
    expect(stdout).toEqual(new Uint8Array())
    expect(io.exitCode).toBe(3)
    expect(dec.decode(await materialize(io.stderr))).toBe('boom\n')
    expect(node.exitCode).toBe(3)
  })

  it("the caller's abort stops the run", async () => {
    const sleepy = new SleepingRuntime()
    await drained(scriptInstall(), ['pager'], new SessionState({ sessionId: 't' }), null, {
      entries: [sleepy],
      signal: AbortSignal.timeout(20),
    })
    expect(sleepy.seen[0]?.signal?.aborted).toBe(true)
  })

  it('settles its runtime however the program ends', async () => {
    const settled: Runtime[] = []
    const settle = (runtime: Runtime): Promise<void> => {
      settled.push(runtime)
      return Promise.resolve()
    }
    const py = new FakePyRuntime(),
      sleepy = new SleepingRuntime()
    await drained(scriptInstall(), ['pager'], new SessionState({ sessionId: 't' }), null, {
      entries: [py],
      settle,
    })
    await drained(scriptInstall(), ['pager'], new SessionState({ sessionId: 't' }), null, {
      entries: [sleepy],
      settle,
      signal: AbortSignal.timeout(20),
    })
    expect(settled).toEqual([py, sleepy])
  })
})

describe('a leaf that fails after printing', () => {
  it('keeps what it printed ahead of the diagnostic', async () => {
    const spec = new CLI({
      spec: new CommandSpec({ name: 'prog', subcommands: [new CommandSpec({ name: 'go' })] }),
      handlers: {
        go: new CLIHandler({
          fn: () => {
            throw new StreamRefusal('late boom', new TextEncoder().encode('first\n'))
          },
        }),
      },
      configModel: (input) => input,
    })
    const install = installOf('prog', spec, { token: 'tok' })
    const [stdout, io] = await handleCli(
      install,
      ['prog', 'go'],
      new SessionState({ sessionId: 't' }),
    )
    expect(dec.decode(await materialize(stdout))).toBe('first\n')
    expect([io.exitCode, dec.decode(await materialize(io.stderr))]).toEqual([
      1,
      'prog go: late boom\n',
    ])
  })
})

// A write may have landed before the leaf threw: `gh api -X PUT --jq`
// filters a response the service already applied, so the failure arm
// falls back to the spec's static `write` the same way the success arm
// does when a handler's result says nothing.
describe('cache drop on a thrown leaf', () => {
  function throwingInstall(write: boolean): CLIInstall {
    const spec = new CLI({
      spec: new CommandSpec({ name: 'prog', subcommands: [new CommandSpec({ name: 'push' })] }),
      handlers: {
        push: new CLIHandler({
          write,
          fn: () => {
            throw new Error('filter failed after the request')
          },
        }),
      },
      configModel: (input) => input,
    })
    return installOf('prog', spec, { token: 'tok' })
  }

  it('a write leaf that throws still drops caches', async () => {
    const dropped: boolean[] = []
    const [, io] = await handleCli(
      throwingInstall(true),
      ['prog', 'push'],
      new SessionState({ sessionId: 't' }),
      null,
      {},
      () => {
        dropped.push(true)
        return Promise.resolve()
      },
    )
    expect(io.exitCode).toBe(1)
    expect(dropped).toEqual([true])
  })

  it('a read leaf that throws drops nothing', async () => {
    const dropped: boolean[] = []
    const [, io] = await handleCli(
      throwingInstall(false),
      ['prog', 'push'],
      new SessionState({ sessionId: 't' }),
      null,
      {},
      () => {
        dropped.push(true)
        return Promise.resolve()
      },
    )
    expect(io.exitCode).toBe(1)
    expect(dropped).toEqual([])
  })
})

describe('reachesService', () => {
  it('identifies service and script CLIs while allowing configured VFS-only handlers', () => {
    expect(reachesService(AST_GREP)).toBe(false)
    expect(reachesService(makeInstall().cli)).toBe(true)
    expect(
      reachesService(
        new CLI({
          spec: new CommandSpec({ name: 'pager' }),
          script: new ScriptSource("print('hi')"),
        }),
      ),
    ).toBe(true)
    expect(
      reachesService(
        new CLI({
          spec: new CommandSpec({ name: 'tool' }),
          handlers: { '': new CLIHandler({ fn: send }) },
        }),
      ),
    ).toBe(false)
  })
})

it('keeps a custom CLI grammar when it uses Git usage formatting', async () => {
  const spec = new CLI({
    spec: new CommandSpec({
      name: 'custom',
      usageStyle: UsageStyle.GIT,
      subcommands: [
        new CommandSpec({
          name: 'branch',
          arguments: [new Argument('--topic', { action: 'store_true' })],
        }),
      ],
    }),
    handlers: { branch: new CLIHandler({ fn: send }) },
  })
  const install = installOf('custom', spec, { token: 'tok' })
  const [stdout, io] = await handleCli(
    install,
    ['custom', 'branch', '--top'],
    new SessionState({ sessionId: 't' }),
  )
  expect(io.exitCode).toBe(0)
  expect(dec.decode(await materialize(stdout))).toBe('sent[tok]\n')
})

it.each(['success', 'error', 'abort'] as const)(
  'revokes the invocation shell after %s',
  async (outcome) => {
    const abort = new AbortController()
    const evaluate = vi.fn(() => Promise.resolve(new IOResult()))
    let saved: Context['shell']
    const spec = new CLI({
      spec: new CommandSpec({ name: 'probe' }),
      handlers: {
        '': new CLIHandler({
          fn: async (_config, _paths, _texts, ctx) => {
            saved = ctx.shell
            if (ctx.shell === undefined) throw new Error('missing invocation shell')
            if (outcome === 'abort') {
              abort.abort()
              await expect(ctx.shell('echo denied')).rejects.toThrow('no longer active')
            } else {
              await ctx.shell('echo allowed')
            }
            if (outcome === 'error') throw new Error('handler failed')
            return [null, new IOResult()]
          },
        }),
      },
    })
    await handleCli(
      installOf('probe', spec),
      ['probe'],
      new SessionState({ sessionId: 's' }),
      null,
      { shell: evaluate, signal: abort.signal },
    )
    if (saved === undefined) throw new Error('missing saved shell')
    await expect(saved('echo late')).rejects.toThrow('no longer active')
    expect(evaluate).toHaveBeenCalledTimes(outcome === 'abort' ? 0 : 1)
  },
)

it.each([
  [null, UsageStyle.ARGPARSE, 2],
  [2, UsageStyle.ARGPARSE, 2],
  ['+', UsageStyle.ARGPARSE, 2],
  ['?', UsageStyle.ARGPARSE, 0],
  ['*', UsageStyle.ARGPARSE, 0],
  [null, UsageStyle.GIT, 7],
  [null, UsageStyle.COBRA, 1],
  [null, UsageStyle.CLICK, 2],
] as const)('handles missing positional arity %j in %s', async (nargs, usageStyle, expected) => {
  const fn = vi.fn((): [null, IOResult] => {
    if (usageStyle === UsageStyle.COBRA) throw new Error('handler requires ID')
    return [null, new IOResult({ exitCode: usageStyle === UsageStyle.GIT ? 7 : 0 })]
  })
  const cli = new CLI({
    spec: new CommandSpec({
      name: 'tool',
      usageStyle,
      subcommands: [new CommandSpec({ name: 'run', arguments: [new Argument('ID', { nargs })] })],
    }),
    handlers: { run: new CLIHandler({ fn }) },
  })
  const install = installOf('renamed', cli)
  const session = new SessionState({ sessionId: 'arity' })
  const [stdout, io] = await handleCli(install, ['renamed', 'run'], session)
  expect(io.exitCode).toBe(expected)
  if (usageStyle === UsageStyle.COBRA) {
    expect(stdout).toBeNull()
    expect(dec.decode(await materialize(io.stderr))).toBe('renamed run: handler requires ID\n')
    const [help, helped] = await handleCli(install, ['renamed', 'run', '-h'], session)
    expect(helped.exitCode).toBe(0)
    expect(dec.decode(await materialize(help))).toContain('USAGE\n  renamed run ID [flags]\n')
  }
  if (expected !== 2) expect(fn).toHaveBeenCalledOnce()
  else {
    expect(stdout).toBeNull()
    const message = dec.decode(await materialize(io.stderr))
    const usage =
      usageStyle === UsageStyle.CLICK
        ? /^Usage: renamed run \[OPTIONS\] ID/
        : /^usage: renamed run /
    expect(message).toMatch(usage)
    if (usageStyle === UsageStyle.CLICK) {
      expect(message).toContain(
        "Try 'renamed run --help' for help.\n\nError: Missing argument 'ID'.\n",
      )
    } else {
      expect(message).toContain('\nrenamed run: error: the following arguments are required: ID\n')
    }
    const [help, helped] = await handleCli(install, ['renamed', 'run', '--help'], session)
    expect(helped.exitCode).toBe(0)
    expect(dec.decode(await materialize(help))).toMatch(usage)
    expect(fn).not.toHaveBeenCalled()
  }
})

it('joins native producer when unstarted output closes', async () => {
  let closed = false
  const cli = new CLI({
    spec: new CommandSpec({ name: 'writer' }),
    handlers: {
      '': new CLIHandler({
        fn: () => [
          new HeldSource(new TextEncoder().encode('prefix'), () => {
            closed = true
          }),
          new IOResult(),
        ],
      }),
    },
  })
  const [output] = await handleCli(
    installOf('writer', cli),
    ['writer'],
    new SessionState({ sessionId: 'test' }),
  )
  await (output as AsyncIterableIterator<Uint8Array>).return?.()
  expect(closed).toBe(true)
})

/** Yields its bytes once, then waits until it is closed, once. */
class HeldSource implements AsyncIterableIterator<Uint8Array> {
  private sent = false
  private closed = false
  private release: (() => void) | null = null

  constructor(
    private readonly data: Uint8Array,
    private readonly onClose: () => void,
  ) {}

  [Symbol.asyncIterator](): AsyncIterableIterator<Uint8Array> {
    return this
  }

  async next(): Promise<IteratorResult<Uint8Array>> {
    if (!this.sent) {
      this.sent = true
      return { done: false, value: this.data }
    }
    if (!this.closed) {
      await new Promise<void>((resolve) => {
        this.release = resolve
      })
    }
    return { done: true, value: undefined }
  }

  return(): Promise<IteratorResult<Uint8Array>> {
    if (!this.closed) {
      this.closed = true
      this.onClose()
    }
    this.release?.()
    return Promise.resolve({ done: true, value: undefined })
  }
}

class ClosingClient extends ConfigClient {
  closed = false
  override close(): Promise<void> {
    this.closed = true
    return Promise.resolve()
  }
}

async function* doneOutput(): AsyncGenerator<Uint8Array> {
  yield await Promise.resolve(new TextEncoder().encode('done\n'))
}

describe('handleCli install lifetime', () => {
  it.each([false, true])(
    'retires the selected CLI after dispatch (fail preparation=%s)',
    async (failPreparation) => {
      const ws = new Workspace({ '/': new RAMVFS() })
      let select!: () => void
      const selected = new Promise<void>((resolve) => {
        select = resolve
      })
      let retire!: () => void
      const retiring = new Promise<void>((resolve) => {
        retire = resolve
      })
      const events: [string, ClosingClient][] = []
      async function* output(client: ClosingClient) {
        events.push(['output', client])
        yield* doneOutput()
      }
      const cli = new CLI({
        spec: new CommandSpec({ name: 'demo' }),
        client: (config) => new ClosingClient(config),
        handlers: {
          '': new CLIHandler({
            fn: (client: ClosingClient) => {
              events.push(['leaf', client])
              return [output(client), new IOResult()]
            },
          }),
        },
      })
      const install = ws.registerCli('demo', cli)
      const client = install.client as ClosingClient
      try {
        await ws.shell('type -a demo; command -v demo')
        await install.activity.wait()
        const resolveTarget = lookup.resolveTarget
        const handle = commands.handleCommand
        const wait = install.activity.wait.bind(install.activity)
        vi.spyOn(lookup, 'resolveTarget').mockImplementation((...args) => {
          const target = resolveTarget(...args)
          if (args[0] === 'demo') select()
          return target
        })
        vi.spyOn(install.activity, 'wait').mockImplementation(() => {
          const idle = wait()
          ws.registerCli('demo', cli)
          retire()
          return idle.then(() => {
            events.push(['idle', client])
          })
        })
        vi.spyOn(commands, 'handleCommand').mockImplementation(async (...args) => {
          await retiring
          events.push(['prepare', client])
          if (failPreparation) throw new Error('preparation failed')
          return handle(...args)
        })
        const running = ws.shell('demo')
        await selected
        const removal = ws.unregisterCli('demo')
        const result = await running
        if (failPreparation) {
          expect(result.exitCode).toBe(1)
          expect(result.stderrText).toContain('preparation failed')
        } else {
          expect([result.exitCode, result.stdoutText]).toEqual([0, 'done\n'])
        }
        await removal
        const expected = failPreparation
          ? ['prepare', 'idle']
          : ['prepare', 'leaf', 'output', 'idle']
        expect(events.map(([event]) => event)).toEqual(expected)
        for (const [, used] of events) expect(used).toBe(client)
        expect(client.closed).toBe(true)
        expect((ws.registry.tools.get('demo')?.client as ClosingClient).closed).toBe(false)
      } finally {
        vi.restoreAllMocks()
        await ws.close()
      }
    },
  )

  it('removal closes the client after the leaf and its output', async () => {
    let enter!: () => void
    const entered = new Promise<void>((resolve) => (enter = resolve))
    let finish!: () => void
    const finished = new Promise<void>((resolve) => (finish = resolve))
    const registry = new ToolRegistry()
    const install = registry.install(
      'prog',
      new CLI({
        spec: new CommandSpec({ name: 'prog' }),
        handlers: {
          '': new CLIHandler({
            fn: async () => {
              enter()
              await finished
              return [doneOutput(), new IOResult()]
            },
          }),
        },
        client: (config) => new ClosingClient(config),
      }),
    )
    const client = install.client as ClosingClient
    const running = handleCli(install, ['prog'], new SessionState({ sessionId: 't' }))
    await entered
    let removed = false
    const removing = registry.uninstall('prog').then(() => {
      removed = true
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(registry.get('prog')).toBeNull()
    expect(client.closed).toBe(false)
    finish()
    const [stdout] = await running
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(removed).toBe(false)
    expect(client.closed).toBe(false)
    expect(dec.decode(await materialize(stdout))).toBe('done\n')
    await removing
    expect(client.closed).toBe(true)
  })
})

describe('a command tree a mount serves', () => {
  const ENC = new TextEncoder()
  const NOTE = new Argument('note', { type: 'path' })
  // `add` writes past the dispatcher and declares its own --help.
  const NOTES = new CLI({
    spec: new CommandSpec({
      name: 'notes',
      subcommands: [
        new CommandSpec({
          name: 'show',
          aliases: ['ls'],
          arguments: [
            new Argument('-C', { type: 'path', action: 'append' }),
            new Argument('notes', { type: 'path', nargs: '+' }),
          ],
          operandBase: '-C',
        }),
        new CommandSpec({
          name: 'add',
          arguments: [
            new Argument('--help', { action: 'store_true' }),
            NOTE,
            new Argument('tags', { nargs: '+' }),
          ],
        }),
      ],
    }),
    handlers: {
      show: new CLIHandler({
        fn: async (_client, notes, _texts, ctx) => {
          if (ctx.vfs === undefined) throw new Error('no files')
          const out: number[] = []
          for (const note of notes) {
            out.push(...ENC.encode(`${note.rawPath}: `), ...(await ctx.vfs.read(note)))
          }
          return [new Uint8Array(out), new IOResult()]
        },
      }),
      add: new CLIHandler({
        write: true,
        fn: (client: RAMState, [note], texts) => {
          if (note === undefined) throw new Error('no note')
          client.store.files.set(`/${note.vfsPath}`, ENC.encode(`tags: ${texts.join(' ')}\n`))
          return [ENC.encode('tagged\n'), new IOResult()]
        },
      }),
    },
  })

  it.each([
    ['configModel', makeInstall().cli],
    [
      'client',
      new CLI({
        spec: new CommandSpec({ name: 'tool' }),
        handlers: { '': new CLIHandler({ fn: send }) },
        client: (config) => new ClosingClient(config),
      }),
    ],
    ['script', scriptInstall().cli],
  ])('refuses a tree that brings its own %s', (setting, cli) => {
    const mount = new MountEntry({ prefix: '/data/', vfs: new RAMVFS() })
    expect(() => {
      mount.registerCommands([cli])
    }).toThrow(new RegExp(`cli '${cli.spec.name}'.*${setting}`))
  })

  it('serves a tree until a command takes its name', () => {
    const mount = new MountEntry({ prefix: '/data/', vfs: new RAMVFS() })
    mount.registerCommands([NOTES])
    expect(mount.cliFor('notes')).toBe(NOTES)
    mount.registerCommands(
      command({ name: 'notes', vfs: null, spec: new CommandSpec(), fn: () => null }),
    )
    expect(mount.cliFor('notes')).toBeNull()
  })

  it('keeps the words of a tree named like ls', async () => {
    // No implied `.`: the tree's walk reads the words as typed.
    const tree = new CLI({
      spec: new CommandSpec({
        name: 'ls',
        subcommands: [new CommandSpec({ name: 'show', arguments: [NOTE] })],
      }),
      handlers: { show: new CLIHandler({ fn: () => null }) },
    })
    const ws = new Workspace({ '/n/': new RAMVFS() }, { mode: MountMode.WRITE })
    try {
      ws.mount('/n/').registerCommands([tree])
      const helped = await ws.shell('cd /n && ls --help')
      expect(helped.exitCode).toBe(0)
      expect(helped.stdoutText).toContain('show')
    } finally {
      await ws.close()
    }
  })

  it('leaves an unmatched glob as typed above a child mount below its base', async () => {
    // The shell found no q*.md in /n and left the word as typed; -C bases
    // it, and the child mount below /n/b must not expand it a second time.
    const ws = new Workspace(
      { '/n/': new RAMVFS(), '/n/b/sub/': new RAMVFS() },
      { mode: MountMode.WRITE },
    )
    try {
      ws.mount('/n/').registerCommands([NOTES])
      await ws.shell('mkdir -p /n/b && echo Q > /n/b/q1.md')
      const io = await ws.shell('cd /n && notes show -C /n/b q*.md')
      expect([io.exitCode, io.stdoutText, io.stderrText]).toEqual([
        1,
        '',
        'notes show: /n/b/q*.md: No such file or directory\n',
      ])
    } finally {
      await ws.close()
    }
  })

  it('runs like an installed CLI on its mount', async () => {
    const vfs = new RAMVFS()
    ;(vfs as unknown as { cachesReads: boolean }).cachesReads = true
    vfs.store.files.set('/a.md', ENC.encode('first\n'))
    const ws = new Workspace({ '/n/': vfs, '/o/': new RAMVFS() }, { mode: MountMode.WRITE })
    const stderr: Record<number, string> = {
      0: '',
      1: 'notes add: read-only mount at /n/\n',
      126: 'notes: Permission denied\n',
    }
    try {
      ws.mount('/n/').registerCommands([NOTES])
      expect((await ws.shell('cat /n/a.md')).stdoutText).toBe('first\n')
      const shown = await ws.shell('cd /n && notes ls a.md')
      expect([shown.exitCode, shown.stdoutText]).toEqual([0, 'a.md: first\n'])
      // Through a link: the leaf is handed the target, as a command is.
      const added = await ws.shell('ln -s a.md link.md && notes add link.md work')
      expect([added.exitCode, added.stdoutText]).toEqual([0, 'tagged\n'])
      expect((await ws.shell('cat /n/a.md')).stdoutText).toBe('tags: work\n')
      // One spelling, two files: each operand keeps its own -C.
      await ws.shell('mkdir a b && echo A > a/f && echo B > b/f')
      expect((await ws.shell('notes show -C /n/a f -C /n/b f')).stdoutText).toBe('f: A\nf: B\n')
      // A glob resolves before the walk, as an installed CLI's does.
      expect((await ws.shell('notes show /n/*/f')).stdoutText).toBe('/n/a/f: A\n/n/b/f: B\n')
      // So does one in a text slot; a quoted one stays as typed.
      await ws.shell('touch x.tag y.tag && notes add b/f *.tag "*.tag"')
      expect(dec.decode(vfs.store.files.get('/b/f'))).toBe('tags: x.tag y.tag *.tag\n')
      // An option's value spelled like the operand stays the option's.
      await ws.shell('echo AA > a/a')
      expect((await ws.shell('notes show -C a a')).stdoutText).toBe('a: AA\n')
      // The glob searches the working directory; -C bases what matched.
      await ws.shell('echo B-a > b/a.md && echo B-z > b/z.md')
      expect((await ws.shell('notes show -C /n/b [az].md')).stdoutText).toBe('a.md: B-a\n')
      // Matching nothing there, the word stays as typed, read under -C.
      await ws.shell("echo Q > 'b/q*.md'")
      expect((await ws.shell('notes show -C /n/b q*.md')).stdoutText).toBe('q*.md: Q\n')
      // The leaf keys /n/'s client, so another mount's file is refused.
      const foreign = await ws.shell('notes add /o/a.md work')
      expect([foreign.exitCode, foreign.stderrText]).toEqual([
        1,
        'notes add: /o/a.md: not on /n/, the mount serving notes\n',
      ])
      ws.setMountMode('/n/', MountMode.READ)
      ws.createSession('hidden', { profile: { paths: { hide: ['/n/x'] } } })
      ws.createSession('ruled', {
        profile: SessionProfile({
          commands: { notes: { add: { decision: 'deny', reason: 'no tagging' } } },
        }),
      })
      for (const [line, sessionId, code] of [
        ['notes show /n/a.md', undefined, 0],
        ['notes add /n/a.md w', undefined, 1],
        ['notes add /n/a.md w --help', undefined, 1],
        ['notes show /n/a.md', 'hidden', 0],
        ['notes ls /n/a.md', 'ruled', 0],
        ['notes add /n/a.md w', 'ruled', 126],
      ] as const) {
        const io = await ws.shell(line, sessionId === undefined ? {} : { sessionId })
        expect([line, io.exitCode, io.stderrText]).toEqual([line, code, stderr[code]])
      }
      expect(dec.decode(vfs.store.files.get('/a.md'))).toBe('tags: work\n')
    } finally {
      await ws.close()
    }
  })
})

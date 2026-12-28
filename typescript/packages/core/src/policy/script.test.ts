import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as z from 'zod'
import type { Context } from '../commands/config.ts'
import { WordKind } from '../commands/spec/types.ts'
import { IOResult } from '../io/types.ts'
import type { WorkspaceBinding } from '../runtime/binding.ts'
import type * as ScriptModule from '../runtime/script.ts'
import { SCRIPT_EVAL_TIMEOUT } from '../runtime/constants.ts'
import { LanguageRuntime } from '../runtime/language.ts'
import { MontyRuntime } from '../runtime/python/monty/runtime.ts'
import { PrefixResolver } from '../runtime/resolver.ts'
import { ScriptSource, type DispatchFn, type RunResult } from '../runtime/types.ts'
import {
  type CapacityResult,
  CapacityState,
  ContentType,
  DEFAULT_VISIBILITY,
  FileStat,
  FileType,
  type JsonValue,
  PathSpec,
  type VfsCall,
} from '../types.ts'
import { PyodideRuntime } from '../runtime/python/pyodide/runtime.ts'
import type { SessionView } from '../view/types.ts'
import { classifyPaths } from '../utils/hidden.ts'
import { Files } from '../workspace/files.ts'
import { captureLogs, readers } from '../test-utils.ts'
import { CALLS } from '../workspace/dispatcher/constants.ts'
import { registerSecrets } from '../secrets/registry.ts'
import { CTX_ENV, DEFAULT_ASK_REASON, DEFAULT_DENY_REASON } from './constants.ts'
import { Policies } from './policies.ts'
import { ScriptPolicy, checkProgram, programSource, scriptAction, scriptContext } from './script.ts'
import {
  CommandWord,
  VALIDITY,
  policyCaller,
  type CommandContext,
  type CommandResultContext,
  type ExecuteResultContext,
  type ProfileScript,
  type ProfileScripts,
  type RouteContext,
  type VfsContext,
  type VfsResultContext,
} from './types.ts'
import { sessionAccess } from '../context/session_context.ts'
import { SessionState } from '../workspace/session/session.ts'

// Mirrors python/tests/policy/test_script.py.

const built = vi.hoisted(() => ({
  factory: null as null | ((runtime: string, config: Readonly<Record<string, unknown>>) => unknown),
}))

vi.mock('../runtime/script.ts', async (importOriginal) => {
  const real = await importOriginal<typeof ScriptModule>()
  return {
    ...real,
    scriptEngine: (
      script: ScriptSource,
      runtime: string,
      config: Readonly<Record<string, unknown>> = {},
    ) =>
      built.factory === null
        ? real.scriptEngine(script, runtime, config)
        : built.factory(runtime, config),
  }
})

/** Stands in for a policy runtime, recording each run it was handed. */
class FakeProgram extends LanguageRuntime {
  readonly name = 'fake'
  readonly language = 'python' as const
  readonly requests: Context[] = []
  attached: WorkspaceBinding | null = null
  closed = false

  constructor(
    private readonly stdout = '',
    private readonly exitCode = 0,
    private readonly delayMs = 0,
    private readonly stderr = 'Traceback',
  ) {
    super()
  }

  override bind(binding: WorkspaceBinding): void {
    super.bind(binding)
    this.attached = binding
  }

  override async execute(
    ...[paths, texts, ctx, opts]: Parameters<LanguageRuntime['execute']>
  ): Promise<RunResult> {
    if ((opts.kind ?? 'code') !== 'code' || paths.length > 0 || texts.length > 0)
      throw new Error('a policy program is a code run')
    this.requests.push(ctx)
    if (this.delayMs > 0) await new Promise((resolve) => setTimeout(resolve, this.delayMs))
    await opts.output(new TextEncoder().encode(this.stdout))
    if (this.exitCode !== 0) await opts.errors(new TextEncoder().encode(this.stderr))
    return { exitCode: this.exitCode }
  }

  interpret(): Promise<RunResult> {
    throw new Error('unused')
  }

  override close(): Promise<void> {
    this.closed = true
    return Promise.resolve()
  }
}

/** A run that waits until a run on another runtime has started. */
class Waiting extends FakeProgram {
  constructor(private readonly started: Promise<void>) {
    super()
  }

  override async execute(...run: Parameters<FakeProgram['execute']>): Promise<RunResult> {
    await this.started
    return super.execute(...run)
  }
}

/** A run that says it started. */
class Starting extends FakeProgram {
  constructor(private readonly start: () => void) {
    super()
  }

  override async execute(...run: Parameters<FakeProgram['execute']>): Promise<RunResult> {
    this.start()
    return super.execute(...run)
  }
}

/** Records the most runs it was handed at once. */
class Overlapping extends FakeProgram {
  running = 0
  most = 0

  override async execute(...run: Parameters<FakeProgram['execute']>): Promise<RunResult> {
    this.running++
    this.most = Math.max(this.most, this.running)
    await new Promise((resolve) => setTimeout(resolve, 10))
    this.running--
    return super.execute(...run)
  }
}

const ENCODE = new TextEncoder()

function answer(fields: Record<string, string>): string {
  return JSON.stringify(fields)
}

function bytes(text: string): Uint8Array {
  return ENCODE.encode(text)
}

// Where an uncaught error was raised, as CPython and monty write it.
const RAISED =
  'Traceback (most recent call last):\n' +
  '  File "<string>", line 5, in <module>\n' +
  '  File "<string>", line 2, in pre_command\n'

// A program defining every method's function: the runner calls the one for
// its method, and a FakeProgram answers for it without running it.
const SOURCE = Object.keys(VALIDITY)
  .map((m) => `def ${m.replace(/[A-Z]/g, (l) => `_${l.toLowerCase()}`)}(ctx):\n    return None\n`)
  .join('')

function entry(
  runtime = 'monty',
  source = SOURCE,
  config: Record<string, unknown> = {},
): ProfileScript {
  return {
    profile: 'release',
    script: new ScriptSource(source, 'python'),
    runtime,
    config,
    env: {},
  }
}

function scripts(programs: ProfileScripts): { scriptsOf: () => ProfileScripts } {
  return { scriptsOf: () => programs }
}

function callOf(name: string): VfsCall {
  const call = CALLS.get(name)
  if (call === undefined) throw new Error(`no call ${name}`)
  return call
}

function refused(): Promise<void> {
  return Promise.reject(new Error('read only'))
}

function sessionView(cwd = '/data'): SessionView {
  const env: Record<string, string> = { TEAM: 'core', HOME: '/home/agent' }
  return {
    get: (name) => env[name] ?? null,
    snapshot: () => ({ ...env }),
    set: refused,
    unset: refused,
    mark: refused,
    isReadonly: (name) => name === 'HOME',
    profile: () => 'reviewer',
    cwd: () => cwd,
    sessionId: 'reviewer',
    access: () => sessionAccess(null),
  }
}

function files(): Files {
  const vis = { ...DEFAULT_VISIBILITY, paths: classifyPaths(['/vault']) }
  return new Files(
    () => Promise.reject(new Error('no file calls here')),
    readers(['/', '/data/', '/vault/'], null, vis),
  )
}

function ctx(
  command = 'cat',
  extra: Partial<CommandContext> = {},
  sessionId = 's',
): CommandContext {
  const sealed = PathSpec.fromStrPath('/repo/sealed/k')
  return {
    command,
    paths: [sealed],
    words: [
      new CommandWord(command, WordKind.NAME),
      new CommandWord('/repo/sealed/k', WordKind.OPERAND, null, sealed),
    ],
    argv: ['/repo/sealed/k'],
    cwd: '/repo',
    line: `${command} /repo/sealed/k`,
    sessionId,
    tokens: [command, '/repo/sealed/k'],
    program: [command],
    write: false,
    ...extra,
  }
}

function opsCtx(op = 'write', virtual = '/scratch/frozen/f', write = true): VfsContext {
  return {
    call: callOf(op),
    path: PathSpec.fromStrPath(virtual),
    write,
    prefix: '/scratch',
    sessionId: 's',
  }
}

function line(): RouteContext {
  return { line: 'python3 job.py', commands: [], sessionId: 's' }
}

/** A policy whose every program runs on the given fake, in order. */
function policyWith(method: keyof ProfileScripts, ...engines: FakeProgram[]): ScriptPolicy {
  const queue = [...engines]
  built.factory = () => queue.shift() ?? engines[engines.length - 1]
  const programs = engines.map((_, i) => entry('monty', `${SOURCE}# ${String(i)}\n`, { slot: i }))
  return track(new ScriptPolicy(scripts({ [method]: programs })))
}

const open: ScriptPolicy[] = []

function track(policy: ScriptPolicy): ScriptPolicy {
  open.push(policy)
  return policy
}

afterEach(async () => {
  built.factory = null
  for (const policy of open.splice(0)) await policy.close()
})

describe('scriptAction', () => {
  it('reads nothing printed as no opinion', () => {
    expect(scriptAction(bytes(''), 'preCommand')).toBeNull()
    expect(scriptAction(bytes('  \n'), 'preCommand')).toBeNull()
    expect(scriptAction(bytes('null\n'), 'preCommand')).toBeNull()
  })

  it('reads a deny or an ask with its reason', () => {
    expect(scriptAction(bytes(answer({ kind: 'deny', reason: 'no' })), 'preVfs')).toEqual({
      kind: 'deny',
      reason: 'no',
    })
    expect(scriptAction(bytes(answer({ kind: 'ask', reason: 'nod' })), 'preVfs')).toEqual({
      kind: 'ask',
      reason: 'nod',
    })
  })

  it("gives a reason left out or empty the document's default", () => {
    for (const printed of [answer({ kind: 'deny' }), answer({ kind: 'deny', reason: '' })]) {
      expect(scriptAction(bytes(printed), 'preCommand')).toEqual({
        kind: 'deny',
        reason: DEFAULT_DENY_REASON,
      })
    }
    for (const printed of [answer({ kind: 'ask' }), answer({ kind: 'ask', reason: '' })]) {
      expect(scriptAction(bytes(printed), 'preCommand')).toEqual({
        kind: 'ask',
        reason: DEFAULT_ASK_REASON,
      })
    }
  })

  it('places a line or a command only', () => {
    const printed = bytes(answer({ kind: 'route', machine: 'docker' }))
    expect(scriptAction(printed, 'preExecute')).toEqual({ kind: 'route', machine: 'docker' })
    expect(scriptAction(printed, 'preCommand')).toEqual({ kind: 'route', machine: 'docker' })
    expect(() => scriptAction(printed, 'preVfs')).toThrow('cannot answer route at pre_vfs')
  })

  it('carries the reason a route gives', () => {
    const printed = bytes(answer({ kind: 'route', machine: 'docker', reason: 'needs a GPU' }))
    expect(scriptAction(printed, 'preExecute')).toEqual({
      kind: 'route',
      machine: 'docker',
      reason: 'needs a GPU',
    })
  })

  it.each([
    'deny',
    '"deny"',
    '{"deny": "x"}',
    '{"kind": "allow"}',
    '{"kind": "route"}',
    '{"kind": "ask", "machine": "gpu"}',
    '{"kind": "deny", "machine": "docker"}',
    '{"kind": "route", "runtime": "docker"}',
    '{"kind": "deny", "reason": "x", "policy": "Mine"}',
    '{"kind": "deny"}\n{"kind": "ask"}',
  ])('refuses anything else: %s', (printed) => {
    expect(() => scriptAction(bytes(printed), 'preExecute')).toThrow('must return an answer')
  })
})

describe('scriptContext', () => {
  it('reads a context as its fields, with the session as data', () => {
    const data = scriptContext(ctx('cat', { session: sessionView(), vfs: files() }))
    expect(data.command).toBe('cat')
    expect(data.line).toBe('cat /repo/sealed/k')
    expect(data.paths).toEqual(['/repo/sealed/k'])
    expect(data.words).toEqual([
      { text: 'cat', kind: 'name', option: null, path: null },
      { text: '/repo/sealed/k', kind: 'operand', option: null, path: '/repo/sealed/k' },
    ])
    expect(data.session_id).toBe('s')
    expect(data.write).toBe(false)
    expect(data).not.toHaveProperty('agent_id')
    expect(data.cwd).toBe('/data')
    expect(data.env).toEqual({ TEAM: 'core', HOME: '/home/agent' })
    expect(data.profile).toBe('reviewer')
    expect(data.mounts).toEqual(['/data'])
    expect(Object.keys(data)).not.toContain('session')
    expect(Object.keys(data)).not.toContain('ns')
  })

  it("reads a caller as its session's id and working directory", () => {
    const session = new SessionState({ sessionId: 's', cwd: '/data' })
    const data = scriptContext(ctx('cat', { caller: policyCaller(session) }))
    expect(data.caller).toEqual({ session: { session_id: 's', cwd: '/data' }, account: null })
    expect(
      scriptContext(ctx('cat', { caller: { session: null, account: 'acme' } })).caller,
    ).toEqual({ session: null, account: 'acme' })
    expect(scriptContext(ctx('cat'))).not.toHaveProperty('caller')
  })

  it('reads a workspace config with its keys as written', () => {
    const config = {
      mounts: { '/host': { vfs: 'disk', config: { root: '/' } } },
      env: { HOME_DIR: '/h', camelCase: 'x' },
    }
    expect(scriptContext({ config, caller: { session: null, account: 'acme' } })).toEqual({
      config,
      caller: { session: null, account: 'acme' },
    })
  })

  it('lists each command of a line as preCommand reads it', () => {
    const line: RouteContext = {
      line: 'cat /repo/sealed/k',
      commands: [ctx('cat', { session: sessionView() })],
      sessionId: 's',
      session: sessionView(),
    }
    const data = scriptContext(line)
    expect(data.line).toBe('cat /repo/sealed/k')
    const [first] = data.commands as Record<string, unknown>[]
    expect(first?.command).toBe('cat')
    expect(Object.keys(first ?? {})).not.toContain('session')
    expect(first?.env).toEqual({ TEAM: 'core', HOME: '/home/agent' })
    expect(data.cwd).toBe('/data')
  })

  it('reads an op as its fields', () => {
    const op = scriptContext(opsCtx())
    expect((op.call as Record<string, unknown>).name).toBe('write')
    expect((op.call as Record<string, unknown>).effect).toBe('write')
    expect(op.path).toBe('/scratch/frozen/f')
    expect(op.write).toBe(true)
    expect([op.cwd, op.env, op.mounts]).toEqual(['/', {}, []])
  })

  it('keeps the keys of what a backend returned', () => {
    const extra = { reviewRequired: true, session: 'kept' }
    const stat = new FileStat({ name: 'f', type: FileType.FILE, extra })
    const done: VfsResultContext = { ...opsCtx('stat', '/scratch/f', false), result: stat }
    const data = scriptContext(done)
    expect((data.result as Record<string, unknown>).extra).toEqual(extra)
    expect(data.session_id).toBe('s')
    const capacity: CapacityResult = { state: CapacityState.QUOTA, inodesUsed: 1, inodesFree: 2 }
    const stated: VfsResultContext = {
      ...opsCtx('stat', '/scratch', false),
      result: ['ram', capacity],
    }
    const df = scriptContext(stated)
    expect((df.result as JsonValue[])[1]).toEqual({
      state: 'quota',
      inodes_used: 1,
      inodes_free: 2,
    })
  })
})

describe('ScriptPolicy', () => {
  it('judges a connection and sees how it ended', async () => {
    const connection = {
      host: 'api.example.com',
      address: '93.184.216.34',
      port: 443,
      command: 'curl',
      program: ['curl'],
      line: 'curl https://api.example.com/a',
      sessionId: 's',
    }
    const refused = policyWith('preNetwork', new FakeProgram(answer({ kind: 'deny' })))
    const denied = await refused.preNetwork(connection)
    expect(denied?.[0]?.kind).toBe('deny')
    const asked = scriptContext(connection)
    expect([asked.host, asked.address, asked.port, asked.command, asked.line]).toEqual([
      'api.example.com',
      '93.184.216.34',
      443,
      'curl',
      'curl https://api.example.com/a',
    ])
    const done = {
      ...connection,
      bytesSent: 80,
      bytesReceived: 512,
      seconds: 0.5,
      ended: 'closed' as const,
    }
    const held = policyWith('postNetwork', new FakeProgram())
    expect(await held.postNetwork(done)).toBeNull()
    const ended = scriptContext(done)
    expect([ended.bytes_sent, ended.bytes_received, ended.ended]).toEqual([80, 512, 'closed'])
  })

  it('runs nothing at a method without a program', async () => {
    const engine = new FakeProgram(answer({ kind: 'deny' }))
    const policy = policyWith('preCommand', engine)
    expect(await policy.preVfs(opsCtx())).toBeNull()
    expect(engine.requests).toEqual([])
  })

  it('runs a program unedited, with its context in the env and on stdin', async () => {
    const engine = new FakeProgram(answer({ kind: 'deny', reason: 'sealed' }))
    const policy = policyWith('preCommand', engine)
    const judged = ctx('cat', { session: sessionView('/'), vfs: files() })
    expect(await policy.preCommand(judged)).toEqual([{ kind: 'deny', reason: 'sealed' }])
    const [request] = engine.requests
    if (request === undefined) throw new Error('the program never ran')
    expect(request.cwd.virtual).toBe('/')
    const payload = request.env?.[CTX_ENV] ?? ''
    expect(JSON.parse(payload)).toEqual(scriptContext(judged))
    expect(request.stdin).toEqual(bytes(payload))
    expect(request.env).toEqual({ [CTX_ENV]: payload })
    expect((JSON.parse(payload) as { env: Record<string, string> }).env.TEAM).toBe('core')
    expect(request.flags).toEqual({ c: programSource(`${SOURCE}# 0\n`, 'preCommand') })
  })

  it("keeps the session's directory off a pyodide program's path", async () => {
    const engine = new FakeProgram('')
    built.factory = () => engine
    const policy = track(new ScriptPolicy(scripts({ preCommand: [entry('pyodide')] })))
    await policy.preCommand(ctx('cat', { session: sessionView('/data') }))
    expect(engine.requests[0]?.flags).toEqual({ c: programSource(SOURCE, 'preCommand'), P: true })
  })

  it('answers after the action too', async () => {
    const engine = new FakeProgram(answer({ kind: 'deny', reason: 'after' }))
    const policy = policyWith('postCommand', engine)
    const done: CommandResultContext = { ...ctx(), exitCode: 3, stderr: '', records: [] }
    expect(await policy.postCommand(done)).toEqual([{ kind: 'deny', reason: 'after' }])
    const payload = JSON.parse(engine.requests[0]?.env?.[CTX_ENV] ?? '{}') as { exit_code: number }
    expect(payload.exit_code).toBe(3)
  })

  it('cannot route after the action', async () => {
    const policy = policyWith(
      'postExecute',
      new FakeProgram(answer({ kind: 'route', machine: 'x' })),
    )
    const done = { ...line(), exitCode: 0, output: bytes('out') } as ExecuteResultContext
    expect(await policy.postExecute(done)).toEqual([
      { kind: 'deny', reason: "profile 'release' policy cannot answer route at post_execute" },
    ])
  })

  it("lets the policy's own read through after it, too", async () => {
    const engine = new FakeProgram(answer({ kind: 'deny', reason: 'frozen' }))
    built.factory = () => engine
    const stamped: symbol[] = []
    const policy = track(
      new ScriptPolicy(scripts({ preVfs: [entry()], postVfs: [entry()] }), {
        dispatch: (issuer) => {
          stamped.push(issuer)
          return () => Promise.resolve([null, new IOResult()])
        },
        resolver: new PrefixResolver(() => ['/repo/']),
      }),
    )
    await policy.preVfs(opsCtx('read', '/repo/a', false))
    const [token] = stamped
    if (token === undefined) throw new Error('the dispatch was never built')
    const done: VfsResultContext = { ...opsCtx('read', '/repo/a', false), result: bytes('x') }
    expect(await policy.postVfs({ ...done, issuer: token })).toBeNull()
    expect(await policy.postVfs(done)).toEqual([{ kind: 'deny', reason: 'frozen' }])
  })

  it('returns each answer in order, up to the first deny', async () => {
    const late = new FakeProgram(answer({ kind: 'ask', reason: 'late' }))
    const policy = policyWith(
      'preCommand',
      new FakeProgram(''),
      new FakeProgram(answer({ kind: 'ask', reason: 'nod' })),
      new FakeProgram(answer({ kind: 'deny', reason: 'no' })),
      late,
    )
    expect(await policy.preCommand(ctx())).toEqual([
      { kind: 'ask', reason: 'nod' },
      { kind: 'deny', reason: 'no' },
    ])
    expect(late.requests).toEqual([])
  })

  it("has the chain read each answer as its own policy's", async () => {
    const denies = policyWith(
      'preCommand',
      new FakeProgram(answer({ kind: 'ask', reason: 'nod' })),
      new FakeProgram(answer({ kind: 'deny', reason: 'no' })),
    )
    expect(await new Policies([denies]).preCommand(ctx())).toMatchObject({
      kind: 'deny',
      reason: 'no',
    })
    const asks = policyWith(
      'preVfs',
      new FakeProgram(''),
      new FakeProgram(answer({ kind: 'ask', reason: 'nod' })),
    )
    expect(await new Policies([asks]).preVfs(opsCtx())).toMatchObject({
      kind: 'ask',
      reason: 'nod',
    })
  })

  it('keeps an ask and a route both', async () => {
    const policy = policyWith(
      'preExecute',
      new FakeProgram(answer({ kind: 'ask', reason: 'nod' })),
      new FakeProgram(answer({ kind: 'route', machine: 'docker' })),
    )
    const [said, route] = await new Policies([policy]).preExecute(line())
    expect(said).toMatchObject({ kind: 'ask', reason: 'nod' })
    expect(route).toMatchObject({ kind: 'route', machine: 'docker' })
  })

  it('needs every route to agree', async () => {
    const agree = policyWith(
      'preExecute',
      new FakeProgram(answer({ kind: 'route', machine: 'docker' })),
      new FakeProgram(answer({ kind: 'route', machine: 'docker' })),
    )
    const [none, route] = await new Policies([agree]).preExecute(line())
    expect(none).toBeNull()
    expect(route).toMatchObject({ kind: 'route', machine: 'docker' })
    const differ = policyWith(
      'preExecute',
      new FakeProgram(answer({ kind: 'route', machine: 'docker' })),
      new FakeProgram(answer({ kind: 'route', machine: 'monty' })),
    )
    const [refused, unplaced] = await new Policies([differ]).preExecute(line())
    expect(unplaced).toBeNull()
    expect(refused).toMatchObject({
      kind: 'deny',
      reason:
        'policies place the line on different machines: ScriptPolicy on docker, ScriptPolicy on monty',
    })
  })

  it('fails closed on a program that exits non-zero', async () => {
    const policy = policyWith('preCommand', new FakeProgram('', 3))
    expect(await policy.preCommand(ctx())).toEqual([
      { kind: 'deny', reason: "profile 'release' policy exited 3" },
    ])
  })

  // SECRET is what the program was judging. A traceback can quote it in the
  // error's message and in the text of a SyntaxError; what the program wrote of
  // its own accord is its own.
  it.each([
    ['no traceback here\n', 'no traceback here\n'],
    [`${RAISED}MemoryError\n`, `${RAISED}MemoryError`],
    [
      'judging 7 bytes\n' +
        'Traceback (most recent call last):\n' +
        '  File "<string>", line 5, in <module>\n' +
        '    pre_command(ctx)\n' +
        '    ~~~~~~~~~~~^^^^^\n' +
        '  File "<string>", line 2, in pre_command\n' +
        "    int(ctx['line'])\n" +
        "ValueError: invalid literal for int(): 'SECRET'\n",
      `judging 7 bytes\n${RAISED}ValueError`,
    ],
    [
      `${RAISED}__main__.Odd: SECRET\nTraceback (most recent call last):\n` +
        '  File "SECRET", line 1, in SECRET\nKeyError: SECRET\n',
      `${RAISED}__main__.Odd`,
    ],
    [
      `${RAISED}  File "<unknown>", line 1\n` +
        '    SECRET oops\n' +
        '           ^^^^\n' +
        'SyntaxError: invalid syntax\n',
      `${RAISED}  File "<unknown>", line 1\nSyntaxError`,
    ],
    [
      `${RAISED}KeyError: 'SECRET'\n\n` +
        'During handling of the above exception, another exception occurred:\n\n' +
        `${RAISED}RuntimeError: SECRET\n`,
      `${RAISED}KeyError, then another error`,
    ],
    [
      '  + Exception Group Traceback (most recent call last):\n' +
        '  |   File "<string>", line 2, in pre_command\n' +
        '  | ExceptionGroup: SECRET (1 sub-exception)\n' +
        '  +-+---------------- 1 ----------------\n' +
        '    | ValueError: SECRET\n' +
        '    +------------------------------------\n',
      '  + Exception Group Traceback (most recent call last):\n' +
        '  File "<string>", line 2, in pre_command\n' +
        'ExceptionGroup',
    ],
    // Longer than what the log keeps of it.
    [`${RAISED}ValueError: ${'SECRET '.repeat(400)}\n`, `${RAISED}ValueError`],
  ])('logs nothing a failed program was judging (%#)', async (stderr, logged) => {
    const logs = captureLogs()
    try {
      await policyWith('preCommand', new FakeProgram('', 1, 0, stderr)).preCommand(ctx())
    } finally {
      logs.restore()
    }
    expect(logs.records.map((record) => [record.name, record.level, record.message])).toEqual([
      ['mirage.policy.script', 'error', `policy program on monty exited 1\n${logged}`],
      ['mirage.policy.script', 'error', "profile 'release' policy exited 1"],
    ])
  })

  it('fails closed on a program that timed out, and stops it', async () => {
    const seconds = SCRIPT_EVAL_TIMEOUT.seconds
    SCRIPT_EVAL_TIMEOUT.seconds = 0.01
    try {
      const engine = new FakeProgram('', 0, 1000)
      const policy = policyWith('preCommand', engine)
      expect(await policy.preCommand(ctx())).toEqual([
        { kind: 'deny', reason: "profile 'release' policy timed out after 0.01s" },
      ])
      const [request] = engine.requests
      expect(request?.timeoutSeconds).toBe(0.01)
      expect(request?.signal?.aborted).toBe(true)
    } finally {
      SCRIPT_EVAL_TIMEOUT.seconds = seconds
    }
  })

  it('leaves a run that finished in time alone', async () => {
    const engine = new FakeProgram()
    await policyWith('preCommand', engine).preCommand(ctx())
    const [request] = engine.requests
    expect(request?.timeoutSeconds).toBe(SCRIPT_EVAL_TIMEOUT.seconds)
    expect(request?.signal?.aborted).toBe(false)
  })

  it('fails closed on a wrong answer', async () => {
    const policy = policyWith('preCommand', new FakeProgram('{"deny": "x"}'))
    const [action] = (await policy.preCommand(ctx())) ?? []
    expect(action?.kind).toBe('deny')
    expect(action !== undefined && 'reason' in action ? action.reason : '').toMatch(
      /^profile 'release' policy must return an answer at pre_command/,
    )
  })

  it('fails closed on a runtime policies do not run on', async () => {
    const policy = track(new ScriptPolicy(scripts({ preCommand: [entry('quickjs')] })))
    expect(await policy.preCommand(ctx())).toEqual([
      {
        kind: 'deny',
        reason:
          "profile 'release' policy names runtime 'quickjs'; a policy program runs on monty or pyodide",
      },
    ])
  })

  it('fails closed on a runtime it cannot build', async () => {
    built.factory = (runtime) => {
      throw new Error(`script names runtime '${runtime}': nope`)
    }
    const policy = track(new ScriptPolicy(scripts({ preCommand: [entry('pyodide')] })))
    expect(await policy.preCommand(ctx())).toEqual([
      { kind: 'deny', reason: "profile 'release' policy names runtime 'pyodide': nope" },
    ])
  })

  it("gives a program its runtime's memory cap unless it names one", async () => {
    const settings: Record<string, unknown>[] = []
    built.factory = (_runtime, config) => {
      settings.push({ ...config })
      return new FakeProgram()
    }
    const policy = track(
      new ScriptPolicy(
        scripts({
          preCommand: [
            entry('monty'),
            entry('pyodide', `${SOURCE}# b\n`, { home: '/a' }),
            entry('pyodide', `${SOURCE}# c\n`, { home: '/a', maxMemory: '1G' }),
            entry('monty', `${SOURCE}# d\n`, { maxMemory: null }),
          ],
        }),
      ),
    )
    await policy.preCommand(ctx())
    expect(settings).toEqual([
      { maxMemory: '10M' },
      { maxMemory: '128M', home: '/a' },
      { maxMemory: '1G', home: '/a' },
      { maxMemory: null },
    ])
  })

  it('runs one program and throws what went wrong', async () => {
    const program = entry('monty', `${SOURCE}# 0\n`, { slot: 0 })
    const routing = policyWith(
      'preExecute',
      new FakeProgram(answer({ kind: 'route', machine: 'x' })),
    )
    expect(await routing.run(program, 'preExecute', line())).toEqual({
      kind: 'route',
      machine: 'x',
    })
    const failing = policyWith('preExecute', new FakeProgram('', 3))
    await expect(failing.run(program, 'preExecute', line())).rejects.toThrow(/^exited 3$/)
  })

  it('builds a runtime once per name and settings, and closes it', async () => {
    const engines: FakeProgram[] = []
    built.factory = () => {
      const engine = new FakeProgram()
      engines.push(engine)
      return engine
    }
    const policy = track(
      new ScriptPolicy(
        scripts({
          preCommand: [
            entry('pyodide', `${SOURCE}# a\n`, { home: '/a' }),
            entry('pyodide', `${SOURCE}# b\n`, { home: '/a' }),
            entry('pyodide', `${SOURCE}# c\n`, { home: '/b' }),
          ],
        }),
      ),
    )
    await policy.preCommand(ctx())
    await policy.preCommand(ctx())
    expect(engines.map((engine) => engine.requests.length)).toEqual([4, 2])
    await policy.close()
    expect(engines.every((engine) => engine.closed)).toBe(true)
  })

  it('runs programs on two runtimes at once', async () => {
    let start!: () => void
    const started = new Promise<void>((resolve) => {
      start = resolve
    })
    const engines: Record<string, FakeProgram> = {
      monty: new Waiting(started),
      pyodide: new Starting(start),
    }
    built.factory = (runtime) => engines[runtime]
    const policy = track(
      new ScriptPolicy({
        scriptsOf: (sessionId: string) => ({
          preCommand: [entry(sessionId === 's' ? 'monty' : 'pyodide')],
        }),
      }),
    )
    const answers = await Promise.all([
      policy.preCommand(ctx('cat', {}, 's')),
      policy.preCommand(ctx('cat', {}, 't')),
    ])
    expect(answers).toEqual([null, null])
  })

  it('never overlaps two runs on one runtime', async () => {
    const engine = new Overlapping()
    built.factory = () => engine
    const policy = track(new ScriptPolicy(scripts({ preCommand: [entry()] })))
    await Promise.all([
      policy.preCommand(ctx()),
      policy.preCommand(ctx()),
      policy.preCommand(ctx()),
    ])
    expect([engine.requests.length, engine.most]).toEqual([3, 1])
  })

  it('attaches the entry points it is wired to, and a bare policy none', async () => {
    const wired = new FakeProgram()
    built.factory = () => wired
    const dispatch: DispatchFn = () => Promise.resolve([null, new IOResult()])
    const resolver = new PrefixResolver(() => ['/repo/'])
    const policy = track(
      new ScriptPolicy(scripts({ preCommand: [entry()] }), { dispatch: () => dispatch, resolver }),
    )
    expect(await policy.preCommand(ctx())).toBeNull()
    expect(wired.attached?.resolver).toBe(resolver)
    const bare = new FakeProgram()
    built.factory = () => bare
    expect(
      await track(new ScriptPolicy(scripts({ preCommand: [entry()] }))).preCommand(ctx()),
    ).toBeNull()
    expect(bare.attached).toBeNull()
  })

  it('lets an op carrying its own token through, and judges every other', async () => {
    const engine = new FakeProgram(answer({ kind: 'deny', reason: 'frozen' }))
    built.factory = () => engine
    const stamped: symbol[] = []
    const policy = track(
      new ScriptPolicy(scripts({ preVfs: [entry()] }), {
        dispatch: (issuer) => {
          stamped.push(issuer)
          return () => Promise.resolve([null, new IOResult()])
        },
        resolver: new PrefixResolver(() => ['/repo/']),
      }),
    )
    expect(await policy.preVfs(opsCtx('read', '/repo/a', false))).toEqual([
      { kind: 'deny', reason: 'frozen' },
    ])
    const [token] = stamped
    if (token === undefined) throw new Error('the dispatch was never built')
    expect(await policy.preVfs({ ...opsCtx('read', '/repo/a', false), issuer: token })).toBeNull()
    expect(engine.requests).toHaveLength(1)
  })

  it('says which sessions a method speaks for', async () => {
    const policy = track(
      new ScriptPolicy({
        scriptsOf: (id) => (id === 's' ? { preCommand: [entry()] } : {}),
      }),
    )
    expect(await policy.wantsFor('preCommand', 's')).toBe(true)
    expect(await policy.wantsFor('preVfs', 's')).toBe(false)
    expect(await policy.wantsFor('preCommand', 't')).toBe(false)
    expect(await policy.wantsFor('postVfs', 's')).toBe(false)
    const policies = new Policies([policy])
    expect(policies.wants('preNetwork')).toBe(true)
    expect(await policies.wantsFor('preNetwork', 's')).toBe(false)
    expect(await policies.wantsFor('preCommand', 's')).toBe(true)
  })

  it("starts a program in the session's directory", async () => {
    const engine = new FakeProgram()
    const policy = policyWith('preCommand', engine)
    await policy.preCommand(ctx('cat', { session: sessionView('/data') }))
    expect(engine.requests[0]?.cwd.virtual).toBe('/data')
  })
})

// A program that asks about what an operand holds, not what it is called:
// the shape a content policy takes when it is a program.
const READER = `\
def pre_command(ctx):
    for p in ctx['paths']:
        try:
            body = open(p).read()
        except OSError:
            continue
        if 'payload' in body:
            return {'kind': 'ask', 'reason': 'sign-off on payload'}
`

/**
 * A read-only dispatcher over a few files, answering ENOENT for the rest. An
 * open lists the directory and stats the file before it reads, so the
 * dispatcher answers all three.
 */
function dispatchOver(files: Record<string, string>): DispatchFn {
  return (op, spec) => {
    const path = spec.virtual
    if (op === 'readdir') {
      const names = Object.keys(files).filter(
        (p) => p.startsWith(path) && !p.slice(path.length).includes('/'),
      )
      if (names.length === 0) {
        return Promise.reject(Object.assign(new Error(path), { code: 'ENOENT' }))
      }
      return Promise.resolve([names, new IOResult()])
    }
    const body = files[path]
    if (body === undefined) {
      return Promise.reject(Object.assign(new Error(path), { code: 'ENOENT' }))
    }
    const content = ENCODE.encode(body)
    if (op === 'read') return Promise.resolve([content, new IOResult()])
    if (op === 'stat') {
      return Promise.resolve([
        new FileStat({
          name: path,
          size: content.length,
          type: FileType.FILE,
          content: ContentType.TEXT,
        }),
        new IOResult(),
      ])
    }
    return Promise.reject(Object.assign(new Error(`${op} ${path}`), { code: 'EROFS' }))
  }
}

describe('programSource', () => {
  it("refuses a program without the method's function", () => {
    for (const source of [
      "print('x')",
      'def pre_vfs(ctx):\n    return None\n',
      'class Guard:\n    def pre_command(self, ctx):\n        return None\n',
    ]) {
      expect(() => programSource(source, 'preCommand')).toThrow('defines no pre_command(ctx)')
    }
  })

  it('reads no definition from a string or a comment', () => {
    const shown =
      '"""How to write one:\n\nasync def pre_command(ctx):\n    ...\n"""\n' +
      '# def pre_command(ctx) in a comment\n' +
      'def pre_command(ctx):\n    return None\n'
    expect(programSource(shown, 'preCommand')).not.toContain('await pre_command(')
    expect(() =>
      programSource("'''\ndef pre_command(ctx):\n'''\n# def pre_command(ctx):\n", 'preCommand'),
    ).toThrow('defines no pre_command(ctx)')
  })

  it.each([
    'RULE = f"Rules: {"""no deletes"""}"\n',
    'W = 3\nRULE = f"{1:{W}}" + f"{{literal}}"\n',
    'if"x" in "xy":\n    pass\n',
    'RULE = f"{1:[>4}"\n',
    'RULE = f"{1:\'>4}"\n',
    'RULE = f"""{1 # [\n}"""\n',
    'RULE = f"{1!r:>4}" + f"{1 != 2}" + rf"\\{1}"\n',
  ])('finds a definition after %j', (head) => {
    const source = `${head}async def pre_command(ctx):\n    return None\n`
    expect(programSource(source, 'preCommand')).toContain('await pre_command(')
  })

  it("calls the method's function after the program", () => {
    const source = 'def pre_command(ctx):\n    return None'
    expect(programSource(source, 'preCommand')).toBe(
      `${source}\n` +
        'import json as _mirage_json, os as _mirage_os\n' +
        `print(_mirage_json.dumps(pre_command(_mirage_json.loads(_mirage_os.environ["${CTX_ENV}"]))))\n`,
    )
  })

  it('awaits an async function', () => {
    const source = 'async def pre_command(ctx):\n    return None\n'
    expect(programSource(source, 'preCommand')).toMatch(
      /print\(_mirage_json\.dumps\(await pre_command\(/,
    )
  })
})

describe('checkProgram', () => {
  it('passes a program that defines each function and parses', async () => {
    await expect(checkProgram(SOURCE, ['preCommand', 'preVfs'])).resolves.toBeUndefined()
    await expect(checkProgram(SOURCE, [])).resolves.toBeUndefined()
  })

  it('refuses a program that defines no function for the method', async () => {
    await expect(
      checkProgram('def pre_command(ctx):\n    return None\n', ['preCommand', 'preVfs']),
    ).rejects.toThrow('script defines no pre_vfs(ctx)')
  })

  it('refuses a program monty cannot parse, naming the line', async () => {
    await expect(
      checkProgram(
        'def pre_command(ctx):\n    if ctx["command"] == "rm"\n        return None\n',
        [],
      ),
    ).rejects.toThrow('script has an error at line 2: Expected `:`, found newline')
    await expect(
      checkProgram('    def pre_command(ctx):\n        return None\n', ['preCommand']),
    ).rejects.toThrow('script has an error at line 1: Unexpected indentation')
  })
})

describe('a policy program that returns its answer', () => {
  const RETURNS = [
    'def pre_command(ctx):',
    '    if ctx["command"] == "rm":',
    '        return {"kind": "deny", "reason": "deletes are disabled"}',
  ].join('\n')

  it('answers with what its function returns on monty', async () => {
    const policy = track(new ScriptPolicy(scripts({ preCommand: [entry('monty', RETURNS)] })))
    expect(await policy.preCommand(ctx('rm'))).toEqual([
      { kind: 'deny', reason: 'deletes are disabled' },
    ])
    expect(await policy.preCommand(ctx('cat'))).toBeNull()
  }, 60_000)

  it('fails closed on a return value that is no answer', async () => {
    const source = "def pre_command(ctx):\n    return 'deny'\n"
    const policy = track(new ScriptPolicy(scripts({ preCommand: [entry('monty', source)] })))
    const [action] = (await policy.preCommand(ctx())) ?? []
    expect(action?.kind === 'deny' ? action.reason : '').toMatch(
      /^profile 'release' policy must return an answer at pre_command/,
    )
  }, 60_000)

  it("fails closed on a program without the method's function", async () => {
    const policy = track(new ScriptPolicy(scripts({ preCommand: [entry('monty', "print('x')")] })))
    expect(await policy.preCommand(ctx())).toEqual([
      { kind: 'deny', reason: "profile 'release' policy defines no pre_command(ctx)" },
    ])
  })
})

describe('a policy program that raises', () => {
  it.each([
    ['monty', '<python-input-0>', null],
    ['pyodide', '<string>', () => new PyodideRuntime()],
  ] as const)(
    'is logged on %s by where it raised, not by what it says',
    async (runtime, file, factory) => {
      built.factory = factory
      const source = 'def pre_command(ctx):\n    int(ctx["command"])\n'
      const policy = track(new ScriptPolicy(scripts({ preCommand: [entry(runtime, source)] })))
      const logs = captureLogs()
      try {
        expect(await policy.preCommand(ctx('SECRET'))).toEqual([
          { kind: 'deny', reason: "profile 'release' policy exited 1" },
        ])
      } finally {
        logs.restore()
      }
      expect(logs.records.find((record) => record.level === 'error')?.message).toBe(
        `policy program on ${runtime} exited 1\n` +
          'Traceback (most recent call last):\n' +
          `  File "${file}", line 5, in <module>\n` +
          `  File "${file}", line 2, in pre_command\n` +
          'ValueError',
      )
      expect(JSON.stringify(logs.records)).not.toContain('SECRET')
    },
    60_000,
  )
})

describe('a policy program on monty', () => {
  it('reads the workspace through the entry points it is wired to', async () => {
    const policy = track(
      new ScriptPolicy(scripts({ preCommand: [entry('monty', READER)] }), {
        dispatch: () => dispatchOver({ '/repo/sealed/k': 'subject: invoice\n\na payload\n' }),
        resolver: new PrefixResolver(() => ['/repo/']),
      }),
    )
    expect(await policy.preCommand(ctx('cat'))).toEqual([
      { kind: 'ask', reason: 'sign-off on payload' },
    ])
  }, 60_000)

  it('reads no file when unwired, so nothing is judged on content it never saw', async () => {
    const policy = track(new ScriptPolicy(scripts({ preCommand: [entry('monty', READER)] })))
    expect(await policy.preCommand(ctx('cat'))).toBeNull()
  }, 60_000)
})

describe('ScriptPolicy env and external functions', () => {
  const CALLS_LOOKUP = [
    'import os',
    '',
    'async def pre_command(ctx):',
    '    user = await lookup_user(os.environ["WHO"])',
    '    if user["admin"]:',
    '        return {"kind": "deny", "reason": "admin may not " + ctx["command"]}',
  ].join('\n')

  function withEnv(base: ProfileScript, env: ProfileScript['env']): ProfileScript {
    return { ...base, env }
  }

  beforeEach(() => {
    registerSecrets('env', z.strictObject({}), () =>
      Promise.resolve({ fields: { ...process.env } as Record<string, string> }),
    )
  })

  it("runs a program with its entry's env beside the context", async () => {
    const engine = new FakeProgram()
    built.factory = () => engine
    const policy = track(
      new ScriptPolicy(scripts({ preCommand: [withEnv(entry(), { LLM_URL: 'https://llm/v1' })] })),
    )
    await policy.preCommand(ctx('cat', { session: sessionView() }))
    const [request] = engine.requests
    expect(request?.env).toEqual({
      LLM_URL: 'https://llm/v1',
      [CTX_ENV]: request?.env?.[CTX_ENV],
    })
  })

  it('reads an env pointer on the first run and keeps it', async () => {
    vi.stubEnv('POLICY_TOKEN', 'first')
    const engine = new FakeProgram()
    built.factory = () => engine
    const pointer = { from: 'env', ref: '', key: 'POLICY_TOKEN' }
    const policy = track(
      new ScriptPolicy(scripts({ preCommand: [withEnv(entry(), { TOKEN: pointer })] })),
    )
    await policy.preCommand(ctx())
    vi.stubEnv('POLICY_TOKEN', 'second')
    await policy.preCommand(ctx())
    vi.unstubAllEnvs()
    expect(engine.requests.map((r) => r.env?.TOKEN)).toEqual(['first', 'first'])
  })

  it('fails closed on an env pointer it cannot read, until it can', async () => {
    vi.stubEnv('POLICY_TOKEN', undefined)
    const engine = new FakeProgram()
    built.factory = () => engine
    const pointer = { from: 'env', ref: '', key: 'POLICY_TOKEN' }
    const policy = track(
      new ScriptPolicy(scripts({ preCommand: [withEnv(entry(), { TOKEN: pointer })] })),
    )
    const [refusal] = (await policy.preCommand(ctx())) ?? []
    expect(refusal?.kind).toBe('deny')
    expect(refusal?.kind === 'deny' ? refusal.reason : '').toMatch(
      /^profile 'release' policy env\.TOKEN: /,
    )
    expect(engine.requests).toEqual([])
    vi.stubEnv('POLICY_TOKEN', 'late')
    expect(await policy.preCommand(ctx())).toBeNull()
    vi.unstubAllEnvs()
    expect(engine.requests[0]?.env?.TOKEN).toBe('late')
  })

  it("reads an env pointer through the workspace's declared sources", async () => {
    vi.stubEnv('POLICY_TOKEN', 't')
    const asked: string[] = []
    const engine = new FakeProgram()
    built.factory = () => engine
    const pointer = { from: 'env', ref: '', key: 'POLICY_TOKEN' }
    const policy = track(
      new ScriptPolicy(scripts({ preCommand: [withEnv(entry(), { TOKEN: pointer })] }), null, {
        secretSources: () => {
          asked.push('sources')
          return Promise.resolve({})
        },
      }),
    )
    await policy.preCommand(ctx())
    vi.unstubAllEnvs()
    expect(asked).toEqual(['sources'])
    expect(engine.requests[0]?.env?.TOKEN).toBe('t')
  })

  it("lets a monty program call the host's functions", async () => {
    const policy = track(
      new ScriptPolicy(
        scripts({ preCommand: [withEnv(entry('monty', CALLS_LOOKUP), { WHO: 'root' })] }),
        null,
        {
          externalLookup: {
            lookup_user: (name: string) => Promise.resolve({ admin: name === 'root' }),
          },
        },
      ),
    )
    expect(await policy.preCommand(ctx('rm'))).toEqual([
      { kind: 'deny', reason: 'admin may not rm' },
    ])
  }, 60_000)

  it('hands a function the dicts a program passes as plain objects', async () => {
    const source = [
      'async def pre_command(ctx):',
      '    said = await describe({"user": {"name": "root"}, "tags": [{"a": 1}]})',
      '    return {"kind": "deny", "reason": said}',
    ].join('\n')
    const policy = track(
      new ScriptPolicy(scripts({ preCommand: [entry('monty', source)] }), null, {
        externalLookup: { describe: (value: unknown) => Promise.resolve(JSON.stringify(value)) },
      }),
    )
    expect(await policy.preCommand(ctx())).toEqual([
      { kind: 'deny', reason: '{"user":{"name":"root"},"tags":[{"a":1}]}' },
    ])
  }, 60_000)

  it('fails closed on a monty program calling a function it was not handed', async () => {
    const policy = track(
      new ScriptPolicy(
        scripts({ preCommand: [withEnv(entry('monty', CALLS_LOOKUP), { WHO: 'root' })] }),
      ),
    )
    expect(await policy.preCommand(ctx('rm'))).toEqual([
      { kind: 'deny', reason: "profile 'release' policy exited 1" },
    ])
  }, 60_000)

  it('raises in the program what a function throws', async () => {
    const source = [
      'async def pre_command(ctx):',
      '    try:',
      '        await lookup_user("root")',
      '    except ValueError as exc:',
      '        return {"kind": "ask", "reason": str(exc)}',
    ].join('\n')
    const down = new Error('directory down')
    down.name = 'ValueError'
    const policy = track(
      new ScriptPolicy(scripts({ preCommand: [entry('monty', source)] }), null, {
        externalLookup: { lookup_user: () => Promise.reject(down) },
      }),
    )
    expect(await policy.preCommand(ctx())).toEqual([{ kind: 'ask', reason: 'directory down' }])
  }, 60_000)

  it('runs monty programs handed the functions at once', async () => {
    let entered = 0
    let release!: () => void
    const both = new Promise<void>((resolve) => {
      release = resolve
    })
    const policy = track(
      new ScriptPolicy(
        scripts({ preCommand: [withEnv(entry('monty', CALLS_LOOKUP), { WHO: 'root' })] }),
        null,
        {
          externalLookup: {
            lookup_user: async () => {
              entered += 1
              if (entered === 2) release()
              await both
              return { admin: false }
            },
          },
        },
      ),
    )
    expect(await Promise.all([policy.preCommand(ctx()), policy.preCommand(ctx())])).toEqual([
      null,
      null,
    ])
  }, 60_000)

  it('keeps a pool of its own for a monty runtime', () => {
    const policy = track(new ScriptPolicy(scripts({ preCommand: [entry()] })))
    const engine = (policy as unknown as { engine: (e: ProfileScript) => unknown }).engine(entry())
    expect(engine instanceof MontyRuntime && !engine.shared).toBe(true)
  })

  it('hands the functions to a monty runtime only', async () => {
    const engine = new FakeProgram()
    built.factory = () => engine
    const policy = track(
      new ScriptPolicy(scripts({ preCommand: [entry('pyodide')] }), null, {
        externalLookup: { lookup_user: () => ({}) },
      }),
    )
    await policy.preCommand(ctx())
    expect(engine instanceof MontyRuntime).toBe(false)
    expect('externalLookup' in engine).toBe(false)
  })
})

describe('ScriptPolicy env reads', () => {
  const pointer = { TOKEN: { from: 'env', ref: '', key: 'POLICY_TOKEN' } }

  beforeEach(() => {
    registerSecrets('env', z.strictObject({}), () =>
      Promise.resolve({ fields: { ...process.env } as Record<string, string> }),
    )
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('times out an env read that stalls, and tries again', async () => {
    vi.stubEnv('POLICY_TOKEN', 't')
    const seconds = SCRIPT_EVAL_TIMEOUT.seconds
    SCRIPT_EVAL_TIMEOUT.seconds = 0.05
    try {
      let calls = 0
      const engine = new FakeProgram()
      built.factory = () => engine
      const policy = track(
        new ScriptPolicy(scripts({ preCommand: [{ ...entry(), env: pointer }] }), null, {
          secretSources: () => {
            calls += 1
            return calls === 1 ? new Promise(() => undefined) : Promise.resolve({})
          },
        }),
      )
      expect(await policy.preCommand(ctx())).toEqual([
        { kind: 'deny', reason: "profile 'release' policy timed out after 0.05s" },
      ])
      expect(engine.requests).toEqual([])
      expect(await policy.preCommand(ctx())).toBeNull()
      expect(engine.requests[0]?.env?.TOKEN).toBe('t')
    } finally {
      SCRIPT_EVAL_TIMEOUT.seconds = seconds
    }
  })

  it('shares one env read among first runs together', async () => {
    vi.stubEnv('POLICY_TOKEN', 't')
    let reads = 0
    const engine = new FakeProgram()
    built.factory = () => engine
    const policy = track(
      new ScriptPolicy(scripts({ preCommand: [{ ...entry(), env: pointer }] }), null, {
        secretSources: async () => {
          reads += 1
          await new Promise((resolve) => setTimeout(resolve, 10))
          return {}
        },
      }),
    )
    await Promise.all([
      policy.preCommand(ctx()),
      policy.preCommand(ctx()),
      policy.preCommand(ctx()),
    ])
    expect(reads).toBe(1)
    expect(engine.requests.map((r) => r.env?.TOKEN)).toEqual(['t', 't', 't'])
  })

  it('reads one pointer apart for two programs', async () => {
    vi.stubEnv('POLICY_TOKEN', 'first')
    const engine = new FakeProgram()
    built.factory = () => engine
    let programs: ProfileScripts = {
      preCommand: [{ ...entry('monty', `${SOURCE}# one\n`), env: pointer }],
    }
    const policy = track(new ScriptPolicy({ scriptsOf: () => programs }))
    await policy.preCommand(ctx())
    vi.stubEnv('POLICY_TOKEN', 'second')
    programs = { preCommand: [{ ...entry('monty', `${SOURCE}# two\n`), env: pointer }] }
    await policy.preCommand(ctx())
    expect(engine.requests.map((r) => r.env?.TOKEN)).toEqual(['first', 'second'])
  })
})

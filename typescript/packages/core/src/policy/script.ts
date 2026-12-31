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

import { runWithTimeout } from '../commands/builtin/utils/limit.ts'
import { CommandTimeoutError } from '../errors/types.ts'
import { answerOf, WorkspaceBinding } from '../runtime/binding.ts'
import { SCRIPT_EVAL_TIMEOUT } from '../runtime/constants.ts'
import type { LanguageRuntime } from '../runtime/language.ts'
import { compileError } from '../runtime/python/monty/execution.ts'
import { MontyRuntime } from '../runtime/python/monty/runtime.ts'
import type { MountResolver } from '../runtime/resolver.ts'
import { scriptEngine } from '../runtime/script.ts'
import type { DispatchFn, RunAnswer } from '../runtime/types.ts'
import { SecretsError } from '../secrets/errors.ts'
import { resolveConfigSecrets } from '../secrets/sources.ts'
import type { ResolvedSource } from '../secrets/types.ts'
import { FileStat, PathSpec, type JsonValue } from '../types.ts'
import type { Policy } from './base.ts'
import {
  CTX_ENV,
  DEFAULT_ASK_REASON,
  DEFAULT_DENY_REASON,
  METHODS,
  PROGRAM_FLAGS,
  PROGRAM_MEMORY,
  PROGRAM_RUNTIMES,
} from './constants.ts'
import { SESSION_SCOPED, type SessionScopedMixin } from './mixin.ts'
import {
  Answer,
  VALIDITY,
  type Ask,
  type CommandContext,
  type CommandResultContext,
  type Deny,
  type ExecuteResultContext,
  type NetworkContext,
  type NetworkResultContext,
  type PolicyCaller,
  type PolicyMethod,
  type ProfileScript,
  type Route,
  type RouteContext,
  type ScriptMethod,
  type SessionScriptsQuery,
  type VfsContext,
  type VfsResultContext,
  type WorkspaceContext,
} from './types.ts'
import { getLogger } from '../utils/log.ts'
import { compareCodePoints } from '../stdlib/str.ts'

const logger = getLogger('mirage.policy.script')

const DECODER = new TextDecoder()
const ENCODER = new TextEncoder()

// The live handles every context carries, which a program reads as data
// instead: the session as its cwd, env and profile, the files as the mounts
// they show and through the program's own open().
const LIVE = new Set(['session', 'vfs', 'read', 'grammar'])

// What CPython and monty both start the report of an uncaught error with.
const TRACEBACK = 'Traceback (most recent call last):\n'

// What CPython prints between two errors, one of which led to the other.
const CHAINED = [
  '\nDuring handling of the above exception, another exception occurred:\n',
  '\nThe above exception was the direct cause of the following exception:\n',
]

/**
 * A context's caller as a program reads it: the facts a policy reads of
 * it, its session's id and working directory. Mirrors the Python
 * `_caller_data`.
 */
function callerData(caller: PolicyCaller | undefined): JsonValue {
  if (caller === undefined) return null
  const session = caller.session
  return {
    session: session === null ? null : { session_id: session.sessionId, cwd: session.cwd },
    account: caller.account,
  }
}

/**
 * A value as a program reads it: JSON-shaped data, bytes as text, a path
 * as its virtual spelling, a record as its fields under the Python
 * names (the live handles left out). A stat's `extra` is the backend's own
 * metadata: under `data` a plain object keeps its keys, as a Python dict
 * does, and a record in it still names its own fields. Mirrors the Python
 * `_plain`.
 */
function plain(value: unknown, data = false): JsonValue {
  if (value === null || value === undefined) return null
  if (typeof value === 'boolean' || typeof value === 'number' || typeof value === 'string') {
    return value
  }
  if (typeof value === 'bigint') return Number(value)
  if (value instanceof Uint8Array) return DECODER.decode(value)
  if (value instanceof PathSpec) return value.virtual
  if (Array.isArray(value) || value instanceof Set) {
    return [...value].map((item: unknown) => plain(item, data))
  }
  if (value instanceof Map) {
    return Object.fromEntries([...value].map(([key, item]) => [String(key), plain(item, data)]))
  }
  if (typeof value === 'object') {
    const own = value as { toDict?: () => unknown; toJSON?: () => unknown }
    if (typeof own.toDict === 'function') return plain(own.toDict(), data)
    if (typeof own.toJSON === 'function') return plain(own.toJSON(), data)
    const proto: unknown = Object.getPrototypeOf(value)
    const named = !data || (proto !== Object.prototype && proto !== null)
    return Object.fromEntries(
      Object.entries(value)
        .filter(
          ([key, item]) =>
            !(named && LIVE.has(key)) &&
            item !== undefined &&
            typeof item !== 'function' &&
            typeof item !== 'symbol',
        )
        // Under the field names the document and the Python host spell.
        .map(([key, item]) => [
          named ? key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`) : key,
          named && key === 'caller'
            ? callerData(item as PolicyCaller)
            : plain(item, data || (value instanceof FileStat && key === 'extra')),
        ]),
    )
  }
  return null
}

/**
 * A policy context as a program reads it: every field a coded policy
 * reads, under the Python name, as plain data. The live handles become
 * data: the session its `cwd`, `env` and `profile`, the namespace the
 * `mounts` the session sees. The files are the program's own `open()`,
 * which reads as the session. Each of a line's `commands` also holds the
 * `env` it runs with, its own `NAME=value` prefix included. Mirrors the
 * Python `script_context`.
 */
export function scriptContext(
  ctx: CommandContext | RouteContext | VfsContext | WorkspaceContext | NetworkContext,
): Record<string, JsonValue> {
  // A config is data as its writer spelled it: no field it holds is a
  // live handle or a camelCase name.
  if ('config' in ctx) return { config: plain(ctx.config, true), caller: callerData(ctx.caller) }
  const data = plain(ctx) as Record<string, JsonValue>
  if ('commands' in ctx) {
    const commands = data.commands as Record<string, JsonValue>[]
    data.commands = ctx.commands.map((command, at) => ({
      ...commands[at],
      env: { ...(command.session?.snapshot() ?? {}) },
    }))
  }
  const session = ctx.session
  if (session !== undefined) {
    data.cwd = session.cwd()
    data.env = { ...session.snapshot() }
    data.profile = session.profile() ?? ''
  } else {
    data.cwd ??= '/'
    data.env = {}
    data.profile = ''
  }
  const vfs = ctx.vfs
  data.mounts =
    vfs === undefined ? [] : vfs.submounts('/').filter((root) => root !== '/' && vfs.isMount(root))
  return data
}

// The letters a string literal's prefix may carry (r, b, u, f and t).
const PREFIX = new Set('rRbBuUfFtT')

/**
 * Where the string literal whose quote is at `start` ends: past its closing
 * quote, or at the newline that cuts a one-line string short. An f- or
 * t-string's replacement fields are skipped as code, strings nested in them
 * included (`fieldEnd`). Mirrors the Python `_string_end`.
 */
function stringEnd(source: string, start: number): number {
  let head = start
  while (head > 0 && PREFIX.has(source[head - 1] ?? '')) head -= 1
  let prefix = source.slice(head, start).toLowerCase()
  if (head > 0 && /\w/.test(source[head - 1] ?? '')) prefix = ''
  const fields = prefix.includes('f') || prefix.includes('t')
  const char = source[start] ?? ''
  const quote = source.startsWith(char.repeat(3), start) ? char.repeat(3) : char
  let end = start + quote.length
  while (end < source.length) {
    if (source.startsWith(quote, end)) return end + quote.length
    if (source[end] === '\n' && quote.length === 1) return end
    // An escape takes the character after it, but not an f-string's brace,
    // which still opens a field.
    if (source[end] === '\\') end += fields && source[end + 1] === '{' ? 1 : 2
    else if (fields && source.startsWith('{{', end)) end += 2
    else if (fields && source[end] === '{') end = fieldEnd(source, end + 1)
    else end += 1
  }
  return source.length
}

/**
 * Where an f-string's replacement field whose code starts at `start` ends:
 * past the brace that closes it. Its expression is code, strings and
 * comments skipped; a `!` conversion or `:` format spec at its top level is
 * text (`specEnd`). Mirrors the Python `_field_end`.
 */
function fieldEnd(source: string, start: number): number {
  let depth = 0
  let end = start
  while (end < source.length) {
    const char = source[end] ?? ''
    if (char === "'" || char === '"') {
      end = stringEnd(source, end)
      continue
    }
    if (char === '#') {
      end = source.indexOf('\n', end)
      if (end === -1) return source.length
      continue
    }
    if (depth === 0 && (char === ':' || (char === '!' && !source.startsWith('!=', end)))) {
      return specEnd(source, end + 1)
    }
    if ('([{'.includes(char)) depth += 1
    else if (')]}'.includes(char)) {
      if (depth === 0) return end + 1
      depth -= 1
    }
    end += 1
  }
  return source.length
}

/**
 * Where a replacement field whose conversion or format spec starts at `start`
 * ends: past the brace that closes it. The spec is text, so a fill such as
 * `[` or `'` opens nothing; only a nested field's braces count. Mirrors the
 * Python `_spec_end`.
 */
function specEnd(source: string, start: number): number {
  let end = start
  while (end < source.length) {
    if (source[end] === '{') end = fieldEnd(source, end + 1)
    else if (source[end] === '}') return end + 1
    else end += 1
  }
  return source.length
}

/**
 * `source` with every string literal and comment blanked to spaces, its
 * newlines kept, so a definition shown in a docstring is not read as the
 * program's own. Mirrors the Python `_unquoted`.
 */
function unquoted(source: string): string {
  const out = source.split('')
  let i = 0
  while (i < source.length) {
    const char = source[i] ?? ''
    let end: number
    if (char === '#') {
      end = source.indexOf('\n', i)
      if (end === -1) end = source.length
    } else if (char === "'" || char === '"') {
      end = stringEnd(source, i)
    } else {
      i += 1
      continue
    }
    for (let k = i; k < end; k++) if (out[k] !== '\n') out[k] = ' '
    i = end
  }
  return out.join('')
}

/**
 * The program a runtime runs at one method: the source as written, then a
 * call to the function it defines for the method at its top level
 * (`def pre_command(ctx)`, or `async def`), with the context, printing
 * what it returns as the answer.
 *
 * The call is appended, so the program's own lines keep their numbers in
 * a traceback. A definition inside a string or a comment is not the
 * program's (`unquoted`). Throws a clause about "script" when the program defines no
 * function for the method. Mirrors the Python `program_source`.
 */
export function programSource(source: string, method: PolicyMethod): string {
  const name = method.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`)
  const found = new RegExp(`^(async[ \\t]+)?def[ \\t]+${name}[ \\t]*\\(`, 'm').exec(
    unquoted(source),
  )
  if (found === null) throw new Error(`script defines no ${name}(ctx)`)
  let call = `${name}(_mirage_json.loads(_mirage_os.environ["${CTX_ENV}"]))`
  if (found[1] !== undefined) call = `await ${call}`
  return (
    `${source}\n` +
    'import json as _mirage_json, os as _mirage_os\n' +
    `print(_mirage_json.dumps(${call}))\n`
  )
}

/**
 * Whether a policy program can answer at each method it is given, found
 * without running it: monty parses and compiles it once (`compileError`),
 * and it defines each one's function at its top level (`programSource`), so a typo is refused where the program is written
 * rather than as a deny on every line it judges. Given no method, only the
 * parse. Throws a clause about "script" when it cannot, naming the line.
 * Mirrors the Python `check_program`.
 */
export async function checkProgram(
  source: string,
  methods: readonly PolicyMethod[],
): Promise<void> {
  // The parse first: a program indented whole defines no function at its
  // top level, but its indent is what to fix.
  const refused = await compileError(source)
  if (refused !== null) {
    const at = refused.line === null ? '' : ` at line ${String(refused.line)}`
    throw new Error(`script has an error${at}: ${refused.message}`)
  }
  for (const method of methods) programSource(source, method)
}

/**
 * The answer a policy program's function returned at one method, as
 * `programSource` printed it.
 *
 * `null` (the function returned `None`) is no opinion. Anything else is one JSON answer
 * (`Answer`): `{"kind": "deny", "reason": ...}`, `{"kind": "ask",
 * "reason": ...}`, or at `preExecute` and `preCommand` `{"kind": "route",
 * "machine": ...}`, naming a machine.
 * A deny or an ask without a reason carries the document's default one.
 * Throws a plain Error whose message is a clause about "script", for the
 * caller to prefix with whose policy it is. Mirrors the Python
 * `script_action`.
 */
export function scriptAction(output: Uint8Array, method: PolicyMethod): Deny | Ask | Route | null {
  const text = DECODER.decode(output).trim()
  if (text === '' || text === 'null') return null
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    parsed = undefined
  }
  const answer = Answer.safeParse(parsed)
  const name = method.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`)
  if (!answer.success) {
    throw new Error(
      `script must return an answer at ${name}, ` +
        '{"kind": "deny" | "ask" | "route", ...}, or None',
    )
  }
  const { kind, reason, machine } = answer.data
  if (!VALIDITY[method].has(kind)) throw new Error(`script cannot answer ${kind} at ${name}`)
  const said = reason ?? ''
  if (kind === 'deny') return { kind, reason: said === '' ? DEFAULT_DENY_REASON : said }
  if (kind === 'ask') return { kind, reason: said === '' ? DEFAULT_ASK_REASON : said }
  return {
    kind,
    ...(machine !== undefined && machine !== null ? { machine } : {}),
    ...(said === '' ? {} : { reason: said }),
  }
}

/**
 * The workspace's file calls, for the runtime a profile's programs run on.
 *
 * Some judgments are about what a file holds rather than what it is
 * called. The runtime is attached with these exactly as `Runtimes`
 * attaches an agent's, so a program's `open()` reads the mounts through
 * the same entry point an agent's program would, and a read from a policy
 * clears the dispatcher like any other. The dispatch is built for one
 * `issuer`, the policy's own token: every op it dispatches carries the
 * token to the dispatcher (`VfsContext.issuer`), which is how the
 * policy's `preVfs` tells its own read from anyone else's. The workspace
 * supplies them; a bare ScriptPolicy (outside a workspace) has none, and
 * its programs see no file.
 */
export interface ScriptWiring {
  dispatch: (issuer: symbol) => DispatchFn
  resolver: MountResolver
}

/**
 * Each profile's policy programs, run at the `pre` methods.
 *
 * The scripted twin of `PermissionsPolicy`, registered right after it:
 * where that policy evaluates the document's declarative rules, this one
 * runs the profile's programs. A profile names, per method, a list of
 * programs and the runtime each runs on; they are asked in order, up to
 * the first deny, and their answers reach the chain as one array, each
 * read as if its own policy had said it: an Ask from one program and a
 * Route from another both stand, and two routes that disagree refuse the
 * line. A method with no program is silence and costs nothing. It reads the
 * session's programs through the narrow `SessionScriptsQuery` by the
 * session id the entry point put in the context.
 *
 * A program runs as any program does on its runtime: in the session's cwd,
 * with the context as JSON (`scriptContext`) in `CTX_ENV` and on stdin,
 * and the call to the function it defines for the method appended
 * (`programSource`), which prints what the function returns on stdout as
 * its answer (`scriptAction`).
 * Beside `CTX_ENV` it is passed only its entry's own `env`, a pointer read
 * from the workspace's sources on the entry's first run and kept: the
 * session's variables are in the context, so none the agent sets changes
 * how the program starts,
 * and on pyodide it runs with `-P` (`PROGRAM_FLAGS`), so no file the agent
 * writes stands in for a module it imports. Every failure fails closed: a
 * program that defines no function for the method, exits non-zero, runs
 * past the timeout, returns something else, or names a runtime that cannot be built refuses the action with a
 * reason naming the profile, and is logged. The workspace's `routePolicy`
 * program runs here too (`run`), outside any profile.
 *
 * The runtime is the policy's own, built from the name and settings the
 * profile gives, shared across sessions and never the agent's, and capped
 * at `PROGRAM_MEMORY` unless the settings name a `maxMemory`. It is
 * wired to the workspace's files the way an agent's runtime is
 * (`ScriptWiring`), so a program reads what an operand holds as the
 * session reads it. A read from a program clears the dispatcher like any
 * other, except this policy's own `preVfs`: the policy is the one
 * asking, and judging its own read would re-enter the run waiting on it.
 * It knows its own read by `issuer`, a token only its dispatch stamps and
 * that rides each op as an argument: a mark kept in ambient context would
 * be whatever op another task dispatched while a read was in flight on a
 * runtime with no task isolation. Runs on one runtime are serialized; runs
 * on two runtimes go at once.
 *
 * A program on monty may also call the host's `externalLookup` functions
 * by name, sync or async, with plain data in and out (a dict arrives as
 * an object, as the Python host's arrives as a dict); one that throws
 * raises in the program. Its runs go at once: monty runs each on a worker
 * of its own, and a function may be slow or reach the workspace again. No
 * other runtime sees them. `secretSources` is the workspace's declared
 * sources an `env` pointer is read from; absent reads each from its
 * source's ambient defaults. Mirrors the Python `ScriptPolicy`.
 */
export class ScriptPolicy implements Policy, SessionScopedMixin {
  readonly [SESSION_SCOPED] = true as const
  private readonly sessions: SessionScriptsQuery
  private readonly wiring: ScriptWiring | null
  private readonly engines = new Map<string, LanguageRuntime>()
  // The mark on every op this policy's own runtimes dispatch, and nothing
  // else's: unexported, so only the dispatch built for it can stamp it.
  private readonly issuer = Symbol('policy read')
  // Each runtime's last run, which its next waits on.
  private readonly queues = new Map<LanguageRuntime, Promise<unknown>>()
  // The monty runtimes handed the external functions, whose runs go at once.
  private readonly unqueued = new Set<LanguageRuntime>()
  private readonly externalLookup: Readonly<Record<string, (...args: never[]) => unknown>>
  private readonly secretSources:
    | (() => Promise<Readonly<Record<string, ResolvedSource>>>)
    | undefined
  private readonly envs = new Map<string, Promise<Record<string, string>>>()

  constructor(
    sessions: SessionScriptsQuery,
    wiring: ScriptWiring | null = null,
    options: {
      externalLookup?: Readonly<Record<string, (...args: never[]) => unknown>> | undefined
      secretSources?: (() => Promise<Readonly<Record<string, ResolvedSource>>>) | undefined
    } = {},
  ) {
    this.sessions = sessions
    this.wiring = wiring
    const plain = (value: unknown): unknown =>
      value instanceof Map
        ? Object.fromEntries([...value].map(([key, item]) => [String(key), plain(item)]))
        : Array.isArray(value)
          ? value.map(plain)
          : value
    this.externalLookup = Object.fromEntries(
      Object.entries(options.externalLookup ?? {}).map(([name, fn]) => [
        name,
        (...args: unknown[]) => fn(...(args.map(plain) as never[])),
      ]),
    )
    this.secretSources = options.secretSources
  }

  async preExecute(ctx: RouteContext): Promise<(Deny | Ask | Route)[] | null> {
    return this.judge('preExecute', ctx)
  }

  async preCommand(ctx: CommandContext): Promise<(Deny | Ask | Route)[] | null> {
    return this.judge('preCommand', ctx)
  }

  async preVfs(ctx: VfsContext): Promise<(Deny | Ask | Route)[] | null> {
    if (ctx.issuer === this.issuer) return null
    return this.judge('preVfs', ctx)
  }

  async preWorkspace(ctx: WorkspaceContext): Promise<(Deny | Ask | Route)[] | null> {
    return this.judge('preWorkspace', ctx)
  }

  async preNetwork(ctx: NetworkContext): Promise<(Deny | Ask | Route)[] | null> {
    return this.judge('preNetwork', ctx)
  }

  async postNetwork(ctx: NetworkResultContext): Promise<(Deny | Ask | Route)[] | null> {
    return this.judge('postNetwork', ctx)
  }

  async postExecute(ctx: ExecuteResultContext): Promise<(Deny | Ask | Route)[] | null> {
    return this.judge('postExecute', ctx)
  }

  async postCommand(ctx: CommandResultContext): Promise<(Deny | Ask | Route)[] | null> {
    return this.judge('postCommand', ctx)
  }

  async postVfs(ctx: VfsResultContext): Promise<(Deny | Ask | Route)[] | null> {
    if (ctx.issuer === this.issuer) return null
    return this.judge('postVfs', ctx)
  }

  /** Whether this session's profile names a program at `method`. */
  wantsFor(method: PolicyMethod, sessionId: string): Promise<boolean> {
    const programs = Object.hasOwn(METHODS, method)
      ? this.sessions.scriptsOf(sessionId)[method as ScriptMethod]
      : []
    return Promise.resolve((programs?.length ?? 0) > 0)
  }

  /**
   * One program's answer at one method, outside any profile: the
   * workspace's `routePolicy`.
   *
   * @throws Error - the program failed: it exited non-zero, ran past the
   * timeout, printed something else, or names a runtime that cannot be
   * built. The message says what, as a clause for the caller to prefix
   * with whose program it is.
   */
  async run(
    entry: ProfileScript,
    method: ScriptMethod,
    ctx: CommandContext | RouteContext | VfsContext | NetworkContext,
  ): Promise<Deny | Ask | Route | null> {
    const payload = JSON.stringify(scriptContext(ctx))
    try {
      return await this.answer(entry, method, payload, await this.cwd(ctx))
    } catch (err) {
      throw new Error(clause(err))
    }
  }

  /** Close every runtime a program ran on. */
  async close(): Promise<void> {
    const engines = [...this.engines.values()]
    this.engines.clear()
    this.queues.clear()
    this.unqueued.clear()
    for (const engine of engines) await engine.close()
  }

  /**
   * Every program the session's profile names at one method, each answer
   * in order, up to the first deny.
   */
  private async judge(
    method: PolicyMethod,
    ctx: CommandContext | RouteContext | VfsContext | WorkspaceContext | NetworkContext,
  ): Promise<(Deny | Ask | Route)[] | null> {
    const programs =
      this.sessions.scriptsOf('config' in ctx ? '' : (ctx.sessionId ?? ''))[method] ?? []
    if (programs.length === 0) return null
    const payload = JSON.stringify(scriptContext(ctx))
    const cwd = await this.cwd(ctx)
    const answers: (Deny | Ask | Route)[] = []
    for (const entry of programs) {
      let answer: Deny | Ask | Route | null
      try {
        answer = await this.answer(entry, method, payload, cwd)
      } catch (err) {
        answer = failed(entry, clause(err))
      }
      if (answer !== null) answers.push(answer)
      if (answer?.kind === 'deny') break
    }
    return answers.length > 0 ? answers : null
  }

  /**
   * The directory a program starts in: the session's, or `/` once the
   * session's has gone, since a runtime that enters it first cannot start
   * in a directory that is not there.
   */
  private async cwd(
    ctx: CommandContext | RouteContext | VfsContext | WorkspaceContext | NetworkContext,
  ): Promise<string> {
    if ('config' in ctx) return '/'
    const cwd = ctx.session?.cwd() ?? '/'
    if (cwd !== '/' && ctx.vfs !== undefined && !(await ctx.vfs.exists(cwd))) return '/'
    return cwd
  }

  /** One program at one method; throws a clause about "script" when it fails. */
  private async answer(
    entry: ProfileScript,
    method: PolicyMethod,
    payload: string,
    cwd: string,
  ): Promise<Deny | Ask | Route | null> {
    const source = programSource(entry.script.source, method)
    let result: RunAnswer
    try {
      const engine = this.engine(entry)
      const env = await this.env(entry)
      const run = async (): Promise<RunAnswer> => {
        // The runtime stops itself at the deadline; the signal stops it
        // when the wait gives up first, before the next run takes the
        // runtime.
        const cancel = new AbortController()
        try {
          const ctx = {
            flags: { c: source, ...PROGRAM_FLAGS.get(entry.runtime) },
            cwd: PathSpec.fromStrPath(cwd),
            env: { ...env, [CTX_ENV]: payload },
            stdin: ENCODER.encode(payload),
            signal: cancel.signal,
            timeoutSeconds: SCRIPT_EVAL_TIMEOUT.seconds,
          }
          return await runWithTimeout(
            answerOf((output, errors) => engine.execute([], [], ctx, { output, errors })),
            SCRIPT_EVAL_TIMEOUT.seconds,
            'policy program',
          )
        } catch (err) {
          cancel.abort()
          throw err
        }
      }
      result = this.unqueued.has(engine) ? await run() : await this.serialized(engine, run)
    } catch (err) {
      if (err instanceof CommandTimeoutError) {
        throw new Error(`script timed out after ${String(SCRIPT_EVAL_TIMEOUT.seconds)}s`)
      }
      throw err
    }
    if (result.exitCode !== 0) {
      const stderr = loggable(DECODER.decode(result.stderr))
      logger.error?.(
        `policy program on ${entry.runtime} exited ${String(result.exitCode)}\n${stderr.slice(-2000)}`,
      )
      throw new Error(`script exited ${String(result.exitCode)}`)
    }
    return scriptAction(result.stdout, method)
  }

  /**
   * The policy's own runtime for one program, built on first use and
   * shared by every program naming the same runtime and settings. Throws
   * a clause about "script" when the runtime is not one a policy program
   * runs on, or cannot be built here.
   */
  private engine(entry: ProfileScript): LanguageRuntime {
    if (!PROGRAM_RUNTIMES.has(entry.runtime)) {
      throw new Error(
        `script names runtime '${entry.runtime}'; a policy program runs on ` +
          [...PROGRAM_RUNTIMES].sort(compareCodePoints).join(' or '),
      )
    }
    const config = { maxMemory: PROGRAM_MEMORY.get(entry.runtime), ...entry.config }
    const settings = Object.entries(config).sort(([a], [b]) => compareCodePoints(a, b))
    const key = JSON.stringify([entry.runtime, settings])
    let engine = this.engines.get(key)
    if (engine === undefined) {
      engine = scriptEngine(entry.script, entry.runtime, config)
      // Keep policy-origin attribution on the binding's dispatch.
      if (this.wiring !== null) {
        engine.bind(new WorkspaceBinding(this.wiring.dispatch(this.issuer), this.wiring.resolver))
      }
      // A program judges reads that runs on the shared pool make, so it must
      // not queue behind them for a worker.
      if (engine instanceof MontyRuntime) engine.shared = false
      if (Object.keys(this.externalLookup).length > 0 && engine instanceof MontyRuntime) {
        engine.externalLookup = this.externalLookup
        this.unqueued.add(engine)
      }
      this.engines.set(key, engine)
    }
    return engine
  }

  /**
   * One program's `env` with every pointer read: one read per program,
   * shared by the runs waiting on it and kept once it answers, given the
   * program's timeout and retried by the next run after it fails or runs
   * out of time. Throws a clause about "script" when a source cannot
   * answer.
   */
  private env(entry: ProfileScript): Promise<Record<string, string>> {
    const key = JSON.stringify([
      entry.profile,
      entry.runtime,
      entry.script.source,
      Object.entries(entry.env).sort(([a], [b]) => compareCodePoints(a, b)),
    ])
    let reading = this.envs.get(key)
    if (reading === undefined) {
      reading = runWithTimeout(this.readEnv(entry), SCRIPT_EVAL_TIMEOUT.seconds, 'policy program')
      this.envs.set(key, reading)
      reading.catch(() => {
        if (this.envs.get(key) === reading) this.envs.delete(key)
      })
    }
    return reading
  }

  /** One read of a program's `env` pointers; throws a clause about "script" when a source cannot answer. */
  private async readEnv(entry: ProfileScript): Promise<Record<string, string>> {
    const sources = this.secretSources === undefined ? undefined : await this.secretSources()
    let read: Record<string, unknown>
    try {
      read = await resolveConfigSecrets({ ...entry.env }, sources, 'env')
    } catch (err) {
      if (err instanceof SecretsError) throw new Error(`script ${err.message}`)
      throw err
    }
    return Object.fromEntries(Object.entries(read).map(([name, value]) => [name, String(value)]))
  }

  /** `work` after every run on `engine` before it: two runs on one runtime would interleave. */
  private serialized<T>(engine: LanguageRuntime, work: () => Promise<T>): Promise<T> {
    const run = (this.queues.get(engine) ?? Promise.resolve()).then(work)
    this.queues.set(
      engine,
      run.catch(() => undefined),
    )
    return run
  }
}

/**
 * What a program that failed wrote to stderr, as the log may hold it: its own
 * lines, then where the error that ended it was raised and the error's type.
 *
 * The rest of a traceback can quote what the program was judging: the error's
 * message (`int(ctx["output"])`), and the text a SyntaxError shows
 * (`ast.literal_eval(ctx["output"])`). Of errors that led to one another it
 * names the first and says that another followed: the first one's message can
 * hold anything, a traceback of its own included. Mirrors the Python
 * `_loggable`.
 */
function loggable(stderr: string): string {
  const at = stderr.indexOf(TRACEBACK)
  if (at === -1) return stderr
  const start = at + TRACEBACK.length
  const rest = stderr.slice(start)
  // An exception group draws its traceback behind a bar.
  const bar = stderr.slice(0, at).endsWith('Exception Group ') ? '  | ' : ''
  const more = CHAINED.some((mark) => rest.includes(mark)) ? ', then another error' : ''
  let said = stderr.slice(0, start)
  for (const drawn of rest.split('\n')) {
    const line = drawn.startsWith(bar) ? drawn.slice(bar.length) : drawn
    if (line.startsWith('  File "')) said += `${line}\n`
    else if (!line.startsWith(' ')) return said + (line.split(/[\s:]/, 1)[0] ?? '') + more
  }
  return said
}

/** The fail-closed refusal: one wording however the program broke, logged. */
function failed(entry: ProfileScript, detail: string): Deny {
  const reason = `profile '${entry.profile}' policy ${detail}`
  logger.error?.(reason)
  return { kind: 'deny', reason }
}

/**
 * An error's message as the clause after "policy": the runtime builder
 * and the answer reader both speak of "script", which is the program's
 * generic name, and the profile's word for its program is policy.
 */
function clause(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err)
  return message.replace(/^script /, '')
}

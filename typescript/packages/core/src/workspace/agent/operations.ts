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

import { strongestUnderSession } from '../../context/session_context.ts'
import {
  type ToolFunction,
  invokeFunction,
  mcpText,
  toolAttributes,
  toolInput,
  toolOutput,
} from '../tools/functions.ts'
import { MemoryExhausted } from '../../io/errors.ts'
import { runWithMemory } from '../../io/memory.ts'
import type { Clock } from '../../utils/clock.ts'
import { operationSpan, privateScope, toolSpan } from '../../observe/trace.ts'
import { type Files, pathMode, readerOf, withCaller } from '../files.ts'
import type { Decisions } from '../../policy/decisions.ts'
import { PolicyDenied } from '../../policy/errors.ts'
import { type JsonValue, MOUNT_MODE_RANK, MountMode } from '../../types.ts'
import { isEacces, isStaleWrite } from '../../errors/fs.ts'
import type { CodeControl, CodeMode, CodeRuntime } from '../../runtime/types.ts'
import { TooManyMatches } from '../../shell/errors.ts'
import { shellJoin } from '../../shell/join.ts'
import { createAsyncContext } from '../../stdlib/contextvars.ts'
import { pathVisible } from '../../utils/hidden.ts'
import { gnuDirname } from '../../utils/path.ts'
import { singleQuote } from '../../utils/quote.ts'
import { isRecord } from '../../utils/records.ts'
import { rstripSlash } from '../../stdlib/str.ts'
import { runs } from '../../policy/match/allow.ts'
import { closed } from '../../policy/match/reads.ts'
import type { MountEntry } from '../mount/mount.ts'
import { DEV_PREFIX } from '../mount/constants.ts'
import type { SessionState } from '../session/session.ts'
import type { ExecuteResult, SessionExecuteOptions } from '../workspace/types.ts'
import { INTERPRETERS, DEFAULT_READ_LIMIT, READ_BYTES } from './constants.ts'
import { TOOL_NAMES } from '../tools/constants.ts'
import { type ToolEntry, searchTools, sources } from '../tools/catalog.ts'
import type { ToolMatch, ToolSourceSummary } from '../tools/types.ts'
import {
  CODE_WAIT_DESCRIPTION,
  CODE_WAIT_INPUT,
  SHELL_DESCRIPTION,
  budgetDescription,
  codeExecuteDescription,
  codeExecuteInput,
} from './descriptions.ts'
import type { CodeModeLimits } from '../code_mode/config.ts'
import type { CodeCells, Observation } from '../code_mode/execution.ts'
import { checkedNumber, parseSource } from '../code_mode/input.ts'
import type { ShellExecution } from '../shell_execution.ts'
import { FileVersionTracker } from './file_version.ts'
import { heldLines } from './held.ts'
import { decode, errorText, ioToStr, replaceText } from './io_text.ts'
import { mayBeMedia, mediaOf, type WorkspaceMediaRead } from './read_file.ts'
import { getLogger } from '../../utils/log.ts'
import type { ToolResult, MCPTool, CodeTool } from './types.ts'

const logger = getLogger('mirage.workspace.agent.operations')
const codeInputCount = createAsyncContext<number | null>()

export function sameOperation(
  fn: ToolFunction | undefined,
  owner: ToolFunction['owner'],
  words: readonly string[],
): fn is ToolFunction {
  return (
    !!fn &&
    fn.owner === owner &&
    fn.words.length === words.length &&
    fn.words.every((word, i) => word === words[i])
  )
}

/** What a tool table acts through: one session's entry points (`Session`). */
export interface SessionLike {
  readonly sessionId: string
  readonly recordClock: Clock
  readonly state: SessionState
  readonly decisions: Decisions
  readonly vfs: Files
  mounts(): readonly MountEntry[]
  readonly codeMode: CodeMode
  readonly codeModeLimits: CodeModeLimits
  codeRuntimes(): readonly CodeRuntime[]
  toolCatalog(): ToolEntry[]
  callStructured(
    fn: ToolFunction,
    args: Readonly<Record<string, JsonValue>>,
    signal?: AbortSignal,
  ): Promise<Record<string, JsonValue>>
  boundMcp(name: string): ToolFunction | undefined
  boundTools(target: 'code' | 'mcp' | 'codex'): ReadonlyMap<string, ToolFunction>
  codeMachine(runtime: CodeRuntime): string
  readonly codeCells: CodeCells
  codeShell(command: string, machine: string, control: CodeControl): Promise<ShellExecution>
  shell(command: string, options?: SessionExecuteOptions): Promise<ExecuteResult>
  glob(pattern: string): Promise<string[]>
  loaded(): Promise<void>
  reads(): Promise<FileVersionTracker>
}

/** What an adapter takes to pick a session's tool table. */
export interface MirageToolOperationsOptions {
  staleWriteProtection?: boolean
  /**
   * The session the tools act as, with its cwd, environment and mount
   * grants; the workspace's default session when absent.
   */
  sessionId?: string
}

/**
 * Render a slice of a file the way the read tool reports it: split on
 * newlines only, each line kept with its terminator. Mirrors Python's
 * number_lines.
 */
function numberLines(text: string, offset: number, limit: number, skipped = 0): string {
  const raw = text.length === 0 ? [] : text.split(/(?<=\n)/)
  const lines = raw.length > 0 && raw[raw.length - 1] === '' ? raw.slice(0, -1) : raw
  const sliced = lines.slice(offset, offset + limit)
  return sliced
    .map((line, i) => `${String(i + skipped + offset + 1).padStart(6)}\t${line}`)
    .join('')
}

export function textResult(text: string): ToolResult {
  return { content: [{ type: 'text', text }] }
}

export function errorResult(text: string): ToolResult {
  return { content: [{ type: 'text', text }], isError: true }
}

function codeResult(observation: Observation): ToolResult {
  const result = observation.isError ? errorResult(observation.text) : textResult(observation.text)
  if (observation.cellId !== undefined) result.cellId = observation.cellId
  return result
}

function ioResult(io: ExecuteResult): ToolResult {
  const result = textResult(ioToStr(io))
  if (io.exitCode !== 0) result.isError = true
  return result
}

/**
 * A write or edit call's answer: a line per file, what was done to it or why
 * it was not written, and a failure when any file was not. A call of one file
 * answers its line alone, or its failure. Each entry is the file's line when
 * written, its path, and why it was not written, null when it was. Mirrors
 * Python's `batch_result`.
 */
export function batchResult(
  done: readonly (readonly [string, string, Error | null])[],
): ToolResult {
  const [only] = done
  if (done.length === 1 && only !== undefined) {
    const [line, , failure] = only
    return failure === null ? textResult(line) : errorResult(errorText(failure))
  }
  const text = done
    .map(([line, path, failure]) =>
      failure === null
        ? `${line}\n`
        : `Not written: ${path} (${errorText(failure).replace(/^Error: /, '')})\n`,
    )
    .join('')
  return done.some(([, , failure]) => failure !== null) ? errorResult(text) : textResult(text)
}

// The edit tool's fields for one edit, which its list form replaces.
const ONE_EDIT = ['path', 'old_string', 'new_string', 'replace_all']

/**
 * Make a path's missing parents, as `mkdir -p` would, tolerating a racing
 * creator.
 *
 * @param vfs the calls to make them with.
 * @param path the path whose parents must exist.
 */
export async function ensureParents(
  vfs: Pick<Files, 'exists' | 'mkdir'>,
  path: string,
): Promise<void> {
  const parent = gnuDirname(path)
  if (parent === '/' || parent === '' || parent === '.') return
  if (await vfs.exists(parent)) return
  await ensureParents(vfs, parent)
  try {
    await vfs.mkdir(parent)
  } catch (err) {
    if (!(await vfs.exists(parent))) throw err
  }
}

/**
 * Whether a path a read just failed on is absent, which picks the
 * failure's wording. A probe the workspace refuses means the path is
 * there: a hidden one answers absent, never refused. A probe that fails
 * for any other filesystem reason proves nothing either way. In both
 * cases the read's own error stands rather than the probe's.
 */
async function missing(vfs: Files, path: string): Promise<boolean> {
  try {
    return !(await vfs.exists(path))
  } catch (err) {
    // An errno-stamped error is the TypeScript shape of Python's OSError;
    // anything else (an unknown session) is not a probe answer. One that runs
    // out of memory proves nothing, so the read's own error stands.
    const answered =
      err instanceof MemoryExhausted || typeof (err as { code?: unknown } | null)?.code === 'string'
    if (!answered) throw err
    // A policy refusal is routine (the policy that refused the read refuses
    // the probe too); any other failure, a backend EACCES included, is logged.
    if (!(err instanceof PolicyDenied)) {
      logger.debug?.(`exists probe failed for ${path}: ${String(err)}`)
    }
    return false
  }
}

/**
 * Whether a session may write anywhere: a mount it can see whose mode,
 * narrowed by the profile or opened by a show entry below it, reaches
 * write. `/dev` is left out: its null sink takes a write from anyone and
 * stores nothing. Mirrors Python's `writes`.
 */
export function writes(session: SessionState, mounts: readonly MountEntry[]): boolean {
  return mounts.some(
    (mount) =>
      mount.prefix !== DEV_PREFIX &&
      pathVisible(session.visibility, mount.prefix) &&
      MOUNT_MODE_RANK[strongestUnderSession(session, mount.prefix, mount.mode)] >=
        MOUNT_MODE_RANK[MountMode.WRITE],
  )
}

/** Count a tool's returned error as a failure even without an exception. */
function operationResult<T extends ToolResult | WorkspaceMediaRead>(
  session: SessionLike,
  name: 'tool.call' | 'code.execute',
  attributes: Record<string, string | number | boolean>,
  run: () => Promise<T>,
  args?: Readonly<Record<string, unknown>>,
): Promise<T> {
  return toolSpan(
    session.recordClock,
    name,
    attributes,
    async (span, fail) => {
      if (args !== undefined) toolInput(span, args)
      const result = await run()
      if ('isError' in result && result.isError) fail()
      if ('content' in result && result.content.length === 1 && result.content[0]) {
        toolOutput(span, result.content[0].text)
      }
      return result
    },
    privateScope.sessions.get(session),
  )
}

/** Trace the method shared by direct and named calls to a builtin. */
function builtin<T extends ToolResult | WorkspaceMediaRead>(
  session: SessionLike,
  name: string,
  run: () => Promise<T>,
): Promise<T> {
  return operationResult(session, 'tool.call', toolAttributes(name, session.sessionId), run)
}

/**
 * A file tool's call as the unit an op-level answer covers
 * (`Decisions.withinCall`): an approval for a path runs every op the call
 * makes on it, and the call's end spends it. `run` gets the session's
 * files as that call, bound to the session by id (the default session's
 * `vfs` is the unnamed facade), so each op carries it and a call running
 * at the same time never claims this one's approval. The call is no
 * line's, so its ops never read as a line's I/O, which skips the policy
 * methods: without task isolation the caller in reach may be another
 * task's line. Mirrors Python's `one_call`.
 */
function oneCall<T extends ToolResult | WorkspaceMediaRead>(
  session: SessionLike,
  name: string,
  run: (vfs: Files) => Promise<T>,
): Promise<T> {
  return builtin(session, name, () =>
    session.decisions.withinCall(session.sessionId, (handed) =>
      run(
        withCaller(session.vfs.forSession(session.sessionId), {
          call: [session.decisions, handed, session.sessionId],
          refusals: null,
        }),
      ),
    ),
  )
}

/**
 * The agent tools for one session, independent of any agent framework.
 * `session.tools` is the session's own table. Every guarded table of a
 * session shares the session's read history, so a read through one
 * guards a write through another. Build one directly only to turn the
 * guard off.
 */
export class MirageToolOperations {
  private readonly own: FileVersionTracker | null

  /**
   * @param session The session the tools act as, with its cwd,
   *   environment and mount grants.
   * @param staleWriteProtection False lets an agent overwrite a file that
   *   changed since it read it.
   */
  constructor(
    private readonly session: SessionLike,
    staleWriteProtection = true,
  ) {
    this.own = staleWriteProtection ? null : new FileVersionTracker(session.vfs, false)
  }

  /**
   * What `shell` tells the model. A host that runs its lines another way, each
   * in a shell of its own for instance, says so here.
   */
  get shellDescription(): string {
    return SHELL_DESCRIPTION
  }

  /**
   * The read history this call uses: the session's, which every guarded
   * table of the session shares, or this table's own when the guard is
   * off. A call keeps the one it started with, so a restore during the
   * call cannot mix two histories.
   */
  private versions(): Promise<FileVersionTracker> {
    return this.own !== null ? Promise.resolve(this.own) : this.session.reads()
  }

  /**
   * The tools this session can use, in the order the entry points list them.
   * Read off the session's profile, so no entry point offers a tool every call
   * of which would be refused: `shell` needs a command no top-level tree
   * closes (`closed`), `ls` and `grep` run those commands and need them, and
   * `write` and `edit` need somewhere the session may write. `read` and
   * `glob` are always offered; what they cannot reach answers as the
   * error it is. `code_execute` needs a sandbox the workspace runs a program
   * on (`Workspace.codeRuntimes`: Monty, QuickJS) whose command the session
   * may run. A session not loaded yet
   * (a stored one before its first call) is offered every tool the
   * workspace can run, since its profile is not known here; the policies
   * still judge each call, and `offered` loads it first. Mirrors Python's
   * `names`.
   */
  names(): readonly string[] {
    const sandboxes = this.session.codeRuntimes()
    let session: SessionState
    try {
      session = this.session.state
    } catch (err) {
      if (err instanceof Error && err.message.startsWith('unknown session:')) {
        return TOOL_NAMES.filter(
          (name) => (name !== 'code_execute' && name !== 'code_wait') || sandboxes.length > 0,
        )
      }
      throw err
    }
    const writable = writes(session, this.session.mounts())
    const offered: Record<string, boolean> = {
      shell: !closed(session.commands),
      read: true,
      write: writable,
      edit: writable,
      ls: runs('ls', session.commands),
      grep: runs('grep', session.commands),
      glob: true,
      code_execute: sandboxes.length > 0,
      code_wait: sandboxes.length > 0 || this.session.codeCells.count(this.session.sessionId) > 0,
    }
    return TOOL_NAMES.filter((name) => offered[name] === true)
  }

  /**
   * The tools this session can use, its sessions loaded first, so a stored
   * session answers with its own profile: what an async entry point lists and
   * calls by. Mirrors Python's `offered`.
   */
  async offered(): Promise<readonly string[]> {
    await this.session.loaded()
    return this.names()
  }

  private lineOptions(signal: AbortSignal | undefined): SessionExecuteOptions {
    return signal === undefined ? {} : { signal }
  }

  /** Trace a builtin, including its streaming MCP implementation. */
  protected traceBuiltin(name: string, run: () => Promise<ToolResult>): Promise<ToolResult> {
    return builtin(this.session, name, run)
  }

  /** Run a line in the session's shell; `signal` aborts it, as in-app. */
  async shell(command: string, signal?: AbortSignal): Promise<ToolResult> {
    return this.traceBuiltin('shell', async () =>
      ioResult(await this.session.shell(command, this.lineOptions(signal))),
    )
  }

  /** Individual operations available even without a sandbox. For a stored
   * session await offered() first. */
  get mcp(): ReadonlyMap<string, MCPTool> {
    const tools = new Map<string, MCPTool>()
    for (const [name, fn] of this.session.boundTools('mcp')) tools.set(name, this.mcpTool(fn))
    return tools
  }

  /** @internal Bind a visible operation without sharing its schemas. */
  mcpTool(fn: ToolFunction): MCPTool {
    const { name, owner, words, description, inputSchema, definition } = fn
    return {
      name,
      description,
      inputSchema: structuredClone(inputSchema),
      ...(definition ? { definition: structuredClone(definition) } : {}),
      execute: (args, signal) => this.invokeMcp(name, owner, words, args, signal),
    }
  }

  /** @internal Recheck both the live profile and the identity behind the name. */
  async invokeMcp(
    name: string,
    owner: ToolFunction['owner'],
    words: readonly string[],
    args: Readonly<Record<string, unknown>>,
    signal?: AbortSignal,
  ): Promise<ToolResult> {
    await this.session.loaded()
    const current = this.session.boundMcp(name)
    if (!sameOperation(current, owner, words)) return errorResult(`${name}: tool unavailable`)
    return this.executeMcp(current, args, signal)
  }

  private async executeMcp(
    current: ToolFunction,
    args: Readonly<Record<string, unknown>>,
    signal?: AbortSignal,
  ): Promise<ToolResult> {
    return operationResult(
      this.session,
      'tool.call',
      toolAttributes(current, this.session.sessionId),
      () => this.mcpResult(current, args, signal),
      args,
    )
  }

  private async mcpResult(
    current: ToolFunction,
    args: Readonly<Record<string, unknown>>,
    signal?: AbortSignal,
  ): Promise<ToolResult> {
    if (!isRecord(args)) return errorResult(`${current.name}: expected an object`)
    if (current.operation) {
      const mcp = await this.session.callStructured(
        current,
        args as Record<string, JsonValue>,
        signal,
      )
      const text = mcpText(mcp)
      return { ...(mcp.isError === true ? errorResult(text) : textResult(text)), mcp }
    }
    const [text, failed] = await invokeFunction(
      current,
      args as Record<string, JsonValue>,
      (line, cliCall) =>
        this.session.shell(line, {
          ...this.lineOptions(signal),
          ...(cliCall ? { cliCall } : {}),
        }),
    )
    if (current.outputSchema === null) return failed ? errorResult(text) : textResult(text)
    const mcp = await current.mcpResult(text, failed)
    const output = mcpText(mcp)
    return { ...(mcp.isError === true ? errorResult(output) : textResult(output)), mcp }
  }

  /** List visible installed sources, one per source. */
  async list(): Promise<ToolSourceSummary[]> {
    return operationSpan('tool.list', { 'mirage.session.id': this.session.sessionId }, async () => {
      await this.session.loaded()
      return sources(this.session.toolCatalog())
    })
  }

  /** Find operations on any selected interface, or all interfaces by default. */
  async search(
    query: string,
    options: { cli?: boolean; mcp?: boolean; code_mode?: boolean; limit?: number } = {},
  ): Promise<ToolMatch[]> {
    return operationSpan(
      'tool.search',
      { 'mirage.session.id': this.session.sessionId },
      async (span) => {
        await this.session.loaded()
        const matches = searchTools(this.session.toolCatalog(), query, options)
        span.setAttribute('mirage.search.candidate_count', matches.length)
        return matches
      },
    )
  }

  /**
   * Bind code execution to this session for an agent SDK. Returns undefined
   * if unavailable. With one sandbox the agent supplies only `code`. With
   * both, pin a runtime here or let the agent choose. For a stored session
   * await `offered()` first.
   */
  codeTool(runtime?: CodeRuntime): CodeTool | undefined {
    const runtimes = this.session
      .codeRuntimes()
      .filter((name) => runtime === undefined || name === runtime)
    if (runtimes.length === 0) return undefined
    const pinned = runtimes.length === 1 ? runtimes[0] : undefined
    return {
      name: 'code_execute',
      description:
        codeExecuteDescription(
          this.session.boundTools(this.session.codeMode === 'codex' ? 'codex' : 'code'),
          runtimes,
          this.session.codeMode,
        ) +
        '\n\n' +
        budgetDescription(this.session.codeModeLimits),
      inputSchema: codeExecuteInput(runtimes),
      rawJs: pinned === 'quickjs' && this.session.codeMode === 'codex',
      execute: (args, signal) => this.executeCode(args, pinned, signal),
      wait: {
        name: 'code_wait',
        description: CODE_WAIT_DESCRIPTION,
        inputSchema: structuredClone({
          ...CODE_WAIT_INPUT,
          required: [...CODE_WAIT_INPUT.required],
        }),
        execute: (args, signal) => this.waitCode(args, signal),
      },
    }
  }

  private codeProgress?: (text: string) => void

  /** Bind previews to one call without sharing its listener with other requests. */
  protected withCodeProgress(progress: (text: string) => void): MirageToolOperations {
    const tools = new MirageToolOperations(this.session)
    tools.codeProgress = progress
    return tools
  }

  private async executeCode(
    args: Readonly<Record<string, unknown>>,
    pinned?: CodeRuntime,
    signal?: AbortSignal,
  ): Promise<ToolResult> {
    if (!isRecord(args) || typeof args.code !== 'string')
      return errorResult('code_execute: code must be a string\n')
    if (
      Object.keys(args).some(
        (key) =>
          !['code', 'yield_time_ms', 'max_output_tokens'].includes(key) &&
          (pinned !== undefined || key !== 'runtime'),
      )
    ) {
      return errorResult('code_execute: unexpected argument\n')
    }
    if ('runtime' in args && args.runtime !== 'monty' && args.runtime !== 'quickjs') {
      return errorResult('code_execute: choose monty or quickjs\n')
    }
    // Match Python's pre-dispatch rejection of explicit null options.
    for (const key of ['yield_time_ms', 'max_output_tokens']) {
      if (args[key] === null)
        return errorResult(`code_execute: ${key} must be a nonnegative safe integer\n`)
    }
    const runtime = pinned ?? (args.runtime as CodeRuntime | undefined)
    const code = args.code
    const options =
      'yield_time_ms' in args || 'max_output_tokens' in args
        ? {
            yieldTimeMs: args.yield_time_ms as number | undefined,
            maxOutputTokens: args.max_output_tokens as number | undefined,
            signal,
          }
        : signal
    // Scope the field count to this dispatch, including adapter overrides.
    return codeInputCount.run(Object.keys(args).length, () =>
      this.codeExecute(runtime, code, options),
    )
  }

  private async waitCode(
    args: Readonly<Record<string, unknown>>,
    signal?: AbortSignal,
  ): Promise<ToolResult> {
    if (
      !isRecord(args) ||
      Object.keys(args).some(
        (key) => !['cell_id', 'yield_time_ms', 'max_tokens', 'terminate'].includes(key),
      )
    ) {
      return errorResult('code_wait: unexpected argument\n')
    }
    return this.codeWait(args.cell_id as string, {
      yieldTimeMs: args.yield_time_ms as number | undefined,
      maxTokens: args.max_tokens as number | undefined,
      terminate: args.terminate as boolean | undefined,
      signal,
    })
  }

  /** Collect this session's next batch of code output or stop the running program. */
  async codeWait(
    cellId: string,
    {
      yieldTimeMs,
      maxTokens,
      terminate = false,
      signal,
    }: {
      yieldTimeMs?: number | undefined
      maxTokens?: number | undefined
      terminate?: boolean | undefined
      signal?: AbortSignal | undefined
    } = {},
  ): Promise<ToolResult> {
    return this.session.codeCells.withinRequest(() =>
      this.traceBuiltin('code_wait', async () => {
        if (typeof cellId !== 'string' || !cellId)
          return errorResult('code_wait: cell_id must be a nonempty string\n')
        if (typeof terminate !== 'boolean')
          return errorResult('code_wait: terminate must be a boolean\n')
        try {
          if (yieldTimeMs !== undefined) checkedNumber('yield_time_ms', yieldTimeMs)
          if (maxTokens !== undefined) checkedNumber('max_tokens', maxTokens)
        } catch (error) {
          return errorResult(`code_wait: ${(error as Error).message}\n`)
        }
        return codeResult(
          await this.session.codeCells.wait(
            this.session.sessionId,
            cellId,
            yieldTimeMs,
            maxTokens,
            terminate,
            signal,
            this.codeProgress,
          ),
        )
      }),
    )
  }

  /**
   * Run a program in the session and answer what it printed.
   *
   * The program runs as the line an agent would type, `python3 -c` on Monty
   * or `node` on QuickJS, so the session's profile, the policies, the limits
   * and history treat it as that line. CLI functions run as commands.
   * Structured operations receive their original arguments through the installed
   * client. The line is placed on the sandbox's own machine,
   * so a route policy cannot move it off the sandbox, while a policy that
   * refuses or asks about it still does. JavaScript answers the way the workspace's code
   * mode does: `node -p` under `claude_code`, whose result is the program's
   * last expression beside what it logged, and a module under `codex`, which
   * prints with `text()`. A runtime the workspace does not run answers as a
   * failure. Mirrors Python's `code_execute`.
   *
   * @param runtime the sandbox to run it on, `monty` for Python or
   *   `quickjs` for JavaScript.
   * @param code the program.
   * @param options observation timeout, output budget, progress callback and cancellation signal.
   */
  async codeExecute(
    runtime: CodeRuntime | undefined,
    code: string,
    options:
      | AbortSignal
      | {
          yieldTimeMs?: number | undefined
          maxOutputTokens?: number | undefined
          notify?: (text: string) => void
          signal?: AbortSignal | undefined
        } = {},
  ): Promise<ToolResult> {
    const count = codeInputCount.getStore() ?? null
    const run = async () => {
      await this.session.loaded()
      const sandboxes = this.session.codeRuntimes()
      if (runtime === undefined && sandboxes.length === 1) runtime = sandboxes[0]
      const attributes = {
        'mirage.session.id': this.session.sessionId,
        ...(count === null ? {} : { 'mirage.tool.input_count': count }),
        ...(runtime !== undefined && sandboxes.includes(runtime)
          ? { 'mirage.runtime': runtime }
          : {}),
      }
      return operationResult(this.session, 'code.execute', attributes, () =>
        this.runCode(runtime, code, sandboxes, options),
      )
    }
    return this.session.codeCells.withinRequest(() =>
      count === null ? run() : Promise.resolve(codeInputCount.run(null, run)),
    )
  }

  private async runCode(
    runtime: CodeRuntime | undefined,
    code: string,
    sandboxes: readonly CodeRuntime[],
    options: Parameters<MirageToolOperations['codeExecute']>[2] = {},
  ): Promise<ToolResult> {
    if (runtime === undefined) {
      return errorResult('code_execute: choose monty or quickjs\n')
    }
    if (!sandboxes.includes(runtime)) {
      const listed = sandboxes.length > 0 ? sandboxes.join(', ') : 'none'
      return errorResult(
        `code_execute: runtime '${runtime}' is not one of this workspace's: ${listed}\n`,
      )
    }
    const { yieldTimeMs, maxOutputTokens, notify, signal } =
      'aborted' in options ? { signal: options } : options
    let source
    try {
      source = parseSource(
        code,
        runtime === 'quickjs' && this.session.codeMode === 'codex',
        yieldTimeMs,
        maxOutputTokens,
      )
    } catch (error) {
      return errorResult(`code_execute: ${(error as Error).message}\n`)
    }
    code = source.code
    const command = INTERPRETERS[runtime]
    const words =
      runtime === 'monty'
        ? [command, '-c', code]
        : this.session.codeMode === 'codex'
          ? [command, '-m', '-e', code]
          : [command, '-p', code]
    const machine = this.session.codeMachine(runtime)
    return codeResult(
      await this.session.codeCells.run(
        this.session.sessionId,
        (control) => this.session.codeShell(shellJoin(words), machine, control),
        source.yieldTimeMs,
        source.maxOutputTokens,
        notify,
        signal,
        this.codeProgress,
      ),
    )
  }

  /** Read a file as line-numbered text; a relative path is taken under the session's cwd, spelled as given. */
  read(given: string, offset = 0, limit = DEFAULT_READ_LIMIT): Promise<ToolResult> {
    return oneCall(this.session, 'read', async (vfs) => {
      const versions = (await this.versions()).through(vfs)
      const path = given.startsWith('/') ? given : `${rstripSlash(this.session.state.cwd)}/${given}`
      let file
      try {
        const counted =
          Number.isSafeInteger(offset) && offset >= 0 && Number.isSafeInteger(limit) && limit >= 0
        if ((await pathMode(vfs, path)) === MountMode.READ) {
          if (!counted) {
            const data = await vfs.read(path)
            return textResult(numberLines(decode(data), offset, limit))
          }
          const stream = await vfs.read(path, { stream: true })
          const data = await runWithMemory(readerOf(vfs).memory, () =>
            heldLines(stream, offset, limit),
          )
          return textResult(numberLines(decode(data), 0, limit, offset))
        }
        file = counted ? await versions.readLines(path, offset, limit) : await versions.read(path)
        if (!file.whole) return textResult(numberLines(decode(file.data), 0, limit, offset))
      } catch (err) {
        return this.readFailure(versions, path, err)
      }
      return this.numbered(file.data, file.markSeen, offset, limit)
    })
  }

  /**
   * Use the normal line window for text. Images, PDFs and extensionless
   * files that need byte detection use the complete stored file.
   */
  readMedia(
    given: string,
    offset = 0,
    limit = DEFAULT_READ_LIMIT,
  ): Promise<ToolResult | WorkspaceMediaRead> {
    if (!mayBeMedia(given)) return this.read(given, offset, limit)
    return oneCall(this.session, 'read', async (vfs) => {
      const versions = (await this.versions()).through(vfs)
      const path = given.startsWith('/') ? given : `${rstripSlash(this.session.state.cwd)}/${given}`
      let file
      try {
        if ((await pathMode(vfs, path)) === MountMode.READ) {
          const data = await vfs.read(path, { raw: true })
          const media = mediaOf(path, data)
          if (media !== undefined) return { ...media, data: new Uint8Array(data) }
          return textResult(numberLines(decode(data), offset, limit))
        }
        file = await versions.read(path)
      } catch (err) {
        return this.readFailure(versions, path, err)
      }
      const media = mediaOf(path, file.data)
      if (media === undefined) return this.numbered(file.data, file.markSeen, offset, limit)
      file.markSeen()
      return media
    })
  }

  private async readFailure(
    versions: FileVersionTracker,
    path: string,
    err: unknown,
  ): Promise<ToolResult> {
    if (await missing(versions.vfs, path)) {
      return errorResult(`Error: file '${path}' not found`)
    }
    return errorResult(errorText(err))
  }

  private numbered(
    data: Uint8Array,
    markSeen: () => void,
    offset: number,
    limit: number,
  ): ToolResult {
    const text = decode(data)
    const lines = (text.match(/\n/g)?.length ?? 0) + (text !== '' && !text.endsWith('\n') ? 1 : 0)
    if (offset === 0 && limit >= lines) markSeen()
    return textResult(numberLines(text, offset, limit))
  }

  /**
   * Write a file; an existing one must have been read in full first. A
   * new file is created with its missing parents. An existing one is
   * overwritten only when the agent was shown all of it and it did not
   * change since, so a write never clobbers text the agent has not seen. A
   * relative path is taken under the session's cwd, spelled as given. A list
   * of one for `batchWrite`.
   */
  write(given: string, content: string): Promise<ToolResult> {
    return this.batchWrite([[given, content]])
  }

  /**
   * Write files, one or several, in one call. Every file is checked before
   * any is written: one that exists must have been read in full and not
   * changed since, and no file may be listed twice. A missing parent is
   * made. Then all go in one `Files.batchWrite`: a store that writes a batch
   * lands them together, any other lands each on its own, and the answer
   * names each file written and each not. A relative path is taken under the
   * session's cwd. Mirrors Python's `batch_write`.
   */
  batchWrite(files: readonly (readonly [string, string])[]): Promise<ToolResult> {
    return oneCall(this.session, 'write', async (vfs) => {
      const versions = (await this.versions()).through(vfs)
      const listed = files.map(
        ([given, content]) =>
          [
            given.startsWith('/') ? given : `${rstripSlash(this.session.state.cwd)}/${given}`,
            content,
          ] as const,
      )
      const keys = new Set<string>()
      for (const [path] of listed) {
        const key = versions.key(path)
        if (keys.has(key)) return errorResult(`Error: file '${path}' is listed twice`)
        keys.add(key)
        let present: boolean
        try {
          present = await versions.vfs.exists(path)
        } catch (err) {
          if (typeof (err as { code?: unknown } | null)?.code !== 'string') throw err
          return errorResult(errorText(err))
        }
        if (present && !versions.hasRead(path)) {
          return errorResult(
            versions.readTooLong(path)
              ? `Error: file '${path}' was too long to read in full (over ${String(READ_BYTES / 1024 / 1024)} MiB); overwrite it in a command`
              : `Error: file '${path}' exists; read all of it before overwriting it`,
          )
        }
      }
      let failures: (Error | null)[]
      try {
        for (const [path] of listed) await ensureParents(versions.vfs, path)
        failures = await versions.batchWrite(listed)
      } catch (err) {
        return errorResult(errorText(err))
      }
      return batchResult(
        listed.map(([path], i) => [`Written: ${path}`, path, failures[i] ?? null] as const),
      )
    })
  }

  /**
   * Make edits, one or several, in one call, in one file or many. Each
   * edit's old string must appear in its file once, or it must replace every
   * occurrence. Edits to one file apply in order, each to what the one
   * before it left. Every file is read and every edit made before
   * anything is written, so a file that changed since it was read or an edit
   * that does not match writes nothing. Then the files go in one
   * `Files.batchWrite`, as `batchWrite` sends them. Each edit is its path,
   * old string, new string and whether it replaces every occurrence; a
   * relative path is taken under the session's cwd. Mirrors Python's
   * `batch_edit`.
   */
  batchEdit(edits: readonly (readonly [string, string, string, boolean])[]): Promise<ToolResult> {
    return oneCall(this.session, 'edit', async (vfs) => {
      const versions = (await this.versions()).through(vfs)
      const files = new Map<string, [string, [number, string, string, boolean][]]>()
      for (const [i, [given, oldString, newString, every]] of edits.entries()) {
        const path = given.startsWith('/')
          ? given
          : `${rstripSlash(this.session.state.cwd)}/${given}`
        const key = versions.key(path)
        let entry = files.get(key)
        if (entry === undefined) {
          entry = [path, []]
          files.set(key, entry)
        }
        entry[1].push([i + 1, oldString, newString, every])
      }
      const editVersions = new Map<string, string>()
      const changed: [string, string, number][] = []
      const several = edits.length > 1
      for (const [path, steps] of files.values()) {
        let content: string
        try {
          content = await versions.readForEdit(path, editVersions)
        } catch (err) {
          if (isStaleWrite(err)) return errorResult(errorText(err))
          if (await missing(versions.vfs, path)) {
            return errorResult(`Error: file '${path}' not found`)
          }
          return errorResult(errorText(err))
        }
        let occurrences = 0
        for (const [number, oldString, newString, every] of steps) {
          const which = several ? `edit ${String(number)} (${path}): ` : ''
          const [next, count] = replaceText(content, oldString, newString, every)
          if (count === 0) {
            return errorResult(`Error: ${which}string not found in file: '${oldString}'`)
          }
          if (count > 1 && !every) {
            return errorResult(
              `Error: ${which}string appears ${String(count)} times. Pass replace_all=true`,
            )
          }
          content = next
          occurrences += every ? count : 1
        }
        changed.push([path, content, occurrences])
      }
      let failures: (Error | null)[]
      try {
        failures = await versions.batchWrite(
          changed.map(([path, content]) => [path, content] as const),
          editVersions,
        )
      } catch (err) {
        return errorResult(errorText(err))
      }
      return batchResult(
        changed.map(
          ([path, , count], i) =>
            [
              `Edited: ${path} (${String(count)} occurrence(s))`,
              path,
              failures[i] ?? null,
            ] as const,
        ),
      )
    })
  }

  /**
   * Replace a string in an existing file; a relative path is taken under the
   * session's cwd, spelled as given. A list of one for `batchEdit`.
   */
  edit(
    given: string,
    oldString: string,
    newString: string,
    replaceAll = false,
  ): Promise<ToolResult> {
    return this.batchEdit([[given, oldString, newString, replaceAll]])
  }

  async ls(path: string, signal?: AbortSignal): Promise<ToolResult> {
    return this.traceBuiltin('ls', async () =>
      ioResult(await this.session.shell(`ls ${singleQuote(path)}`, this.lineOptions(signal))),
    )
  }

  /**
   * Search recursively for a pattern, as `grep -rn` does. Each option is
   * the GNU grep flag of the same name, and the line runs in the
   * session's shell, so the search is the shell's own: the same policy,
   * push-down and history as typing it. grep exits 1 when nothing
   * matched, an empty answer rather than a failure, so only an exit above
   * 1 (a bad regex, an unreadable path) is a tool error.
   */
  async grep(
    pattern: string,
    path: string,
    options: {
      ignoreCase?: boolean | undefined
      fixedStrings?: boolean | undefined
      include?: string | undefined
      context?: number | undefined
      filesWithMatches?: boolean | undefined
      count?: boolean | undefined
      maxCount?: number | undefined
    } = {},
    signal?: AbortSignal,
  ): Promise<ToolResult> {
    const words = ['grep', '-rn']
    if (options.ignoreCase === true) words.push('-i')
    if (options.fixedStrings === true) words.push('-F')
    if (options.filesWithMatches === true) words.push('-l')
    if (options.count === true) words.push('-c')
    if (options.maxCount !== undefined) words.push('-m', String(options.maxCount))
    if (options.context !== undefined) words.push('-C', String(options.context))
    if (options.include !== undefined) words.push(singleQuote(`--include=${options.include}`))
    words.push('-e', singleQuote(pattern), singleQuote(path))
    return this.traceBuiltin('grep', async () => {
      const io = await this.session.shell(words.join(' '), this.lineOptions(signal))
      const result = textResult(ioToStr(io))
      if (io.exitCode > 1) result.isError = true
      return result
    })
  }

  /**
   * Find files, not directories, whose path matches a pattern. The
   * pattern is expanded by `Session.glob`, the shell's own resolver:
   * `**` matches any number of directories, and a relative pattern is
   * matched under `path`. A symlink to a file counts; a dangling one does
   * not, nor does a match the workspace refuses to stat, since nothing
   * says what it is. Any other failure propagates rather than pass for a
   * short list.
   */
  glob(pattern: string, path = '/'): Promise<ToolResult> {
    return oneCall(this.session, 'glob', async (vfs) => {
      const full =
        pattern.startsWith('/') || path === ''
          ? pattern
          : path.endsWith('/')
            ? `${path}${pattern}`
            : `${path}/${pattern}`
      let matches: string[]
      try {
        matches = await this.session.glob(full)
      } catch (err) {
        if (err instanceof TooManyMatches) return errorResult(err.reason)
        if (!isEacces(err)) throw err
        matches = []
      }
      const files: string[] = []
      for (const match of matches) {
        try {
          if (await vfs.isFile(match)) files.push(match)
        } catch (err) {
          if (!isEacces(err)) throw err
        }
      }
      return textResult(files.map((match) => `${match}\n`).join(''))
    })
  }

  /**
   * Run one tool by name with its JSON input. The one entry every entry point
   * shares: MCP, the HTTP routes, the CLI and the agent adapters hand a
   * tool's name and its input, as the tool's `*_INPUT` schema reads it,
   * to this method, so each tool answers the same way through each of
   * them. Throws for a name no tool has, or one the session's profile does
   * not offer (`offered`). Mirrors Python's `call`.
   */
  async call(
    name: string,
    args: Readonly<Record<string, unknown>>,
    signal?: AbortSignal,
  ): Promise<ToolResult> {
    if (
      (TOOL_NAMES as readonly string[]).includes(name) &&
      !(await this.offered()).includes(name)
    ) {
      throw new Error(`unknown tool: ${name}`)
    }
    switch (name) {
      case 'shell':
        return this.shell(args.command as string, signal)
      case 'read':
        return this.read(
          args.path as string,
          (args.offset as number | undefined) ?? 0,
          (args.limit as number | undefined) ?? DEFAULT_READ_LIMIT,
        )
      case 'write': {
        const files = args.files as readonly Record<string, unknown>[] | undefined
        if (files !== undefined) {
          if ('path' in args || 'content' in args) {
            return errorResult('Error: pass files, or path and content, not both')
          }
          return this.batchWrite(
            files.map((one) => [one.path as string, one.content as string] as const),
          )
        }
        if (!('path' in args) || !('content' in args)) {
          return errorResult('Error: pass path and content, or files')
        }
        return this.write(args.path as string, args.content as string)
      }
      case 'edit': {
        const edits = args.edits as readonly Record<string, unknown>[] | undefined
        if (edits !== undefined) {
          if (ONE_EDIT.some((field) => field in args)) {
            return errorResult('Error: pass edits, or path, old_string and new_string, not both')
          }
          return this.batchEdit(
            edits.map(
              (one) =>
                [
                  one.path as string,
                  one.old_string as string,
                  one.new_string as string,
                  (one.replace_all as boolean | undefined) ?? false,
                ] as const,
            ),
          )
        }
        if (!('path' in args) || !('old_string' in args) || !('new_string' in args)) {
          return errorResult('Error: pass path, old_string and new_string, or edits')
        }
        return this.edit(
          args.path as string,
          args.old_string as string,
          args.new_string as string,
          (args.replace_all as boolean | undefined) ?? false,
        )
      }
      case 'ls':
        return this.ls(args.path as string, signal)
      case 'grep':
        return this.grep(
          args.pattern as string,
          args.path as string,
          {
            ignoreCase: args.ignore_case as boolean | undefined,
            fixedStrings: args.fixed_strings as boolean | undefined,
            include: args.include as string | undefined,
            context: args.context as number | undefined,
            filesWithMatches: args.files_with_matches as boolean | undefined,
            count: args.count as boolean | undefined,
            maxCount: args.max_count as number | undefined,
          },
          signal,
        )
      case 'glob':
        return this.glob(args.pattern as string, (args.path as string | undefined) ?? '/')
      case 'code_execute':
        return this.executeCode(args, undefined, signal)
      case 'code_wait':
        return this.waitCode(args, signal)
      default: {
        await this.session.loaded()
        const fn = this.session.boundMcp(name)
        if (!fn) throw new Error(`unknown tool: ${name}`)
        return this.executeMcp(fn, args, signal)
      }
    }
  }
}

/** A workspace or session that provides agent tools. */
interface ToolHost {
  readonly tools: MirageToolOperations
}

/**
 * Bind code_execute and its code_wait companion for an agent SDK. Pass a loaded Session or a
 * Workspace to use its default session. Pin a runtime or let the agent choose
 * when both are available. Register CLIs before building the tool.
 *
 * Give the model its name, description and input schema. Run the program with
 * `await tool.execute(args)` in the same session.
 *
 * @throws If code execution is unavailable for this session or runtime.
 */
export function codeMode(session: ToolHost, runtime?: CodeRuntime): CodeTool {
  const code = session.tools.codeTool(runtime)
  if (code === undefined) throw new Error('code_execute is unavailable for this session')
  return code
}

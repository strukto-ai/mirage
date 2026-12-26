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
import { CommandSpec, type CommandSpecInit } from '../../../commands/spec/types.ts'

import {
  ARGPARSE_EXIT,
  directoryRefusal,
  clapMissingOperands,
  clapArgumentRefusal,
  clapStrayOperand,
  clickError,
  hfFormatRefusal,
  leafRefusal,
} from '../../../commands/cli/refusal.ts'
import { missCondition, pathStat } from '../../mount/namespace/probe.ts'
import { FileType, wordText, PathSpec, type Producer } from '../../../types.ts'
import { flagOccurrences } from '../../../commands/spec/flag_view.ts'
import type { SessionProcesses } from '../../../execution/process/session.ts'
import { COBRA_EXIT, cobraRefusal, leafMessage } from '../../../commands/cli/cobra.ts'
import { CLAP_EXIT, CLICK_EXIT, CLI_CONFIG_ENV } from '../../../commands/cli/constants.ts'
import { type CLI, type CLIHandler, FormattedCommandRoot } from '../../../commands/cli/types.ts'
import type { CommandFnResult, Context } from '../../../commands/config.ts'
import { getCurrentEvaluation } from '../../../context/session_context.ts'
import { leafParse, nodeHelp, ownsArgv, walk } from '../../../commands/cli/walk.ts'
import {
  type OutputFn,
  type RunResult,
  type ScriptSource,
  type ShellFn,
} from '../../../runtime/types.ts'
import type { FollowOperands, SessionView } from '../../../view/types.ts'
import type { Files } from '../../files.ts'
import { flagFacts } from '../../../policy/match/grammar.ts'
import type { FlagFact } from '../../../policy/types.ts'
import { flagKwargName } from '../../../commands/spec/constants.ts'
import { UsageStyle, type FlagValue } from '../../../commands/spec/types.ts'
import { IOResult, materialize, type ByteSource, type CommandOutput } from '../../../io/types.ts'
import { closeQuietly } from '../../../io/stream.ts'
import type { CLIInstall } from '../../tools/types.ts'
import type { MountEntry } from '../../mount/mount.ts'
import type { SessionState } from '../../session/session.ts'
import { envSnapshot } from '../../session/state.ts'
import { ExecutionNode } from '../../types.ts'
import { runtimeForScript } from '../../../runtime/routing/decide.ts'
import { executeProgram } from './external.ts'
import { execNode } from './run.ts'
import { answered, cliVoice, runHandler } from './handler.ts'
import { runOutput, runtimeUnavailable } from '../../../commands/builtin/general/interpreter.ts'
import type { Runtime } from '../../../runtime/base.ts'
import { RemoteRuntime } from '../../../runtime/machine/runtime.ts'
import { WorkspaceRuntime } from '../../../runtime/workspace.ts'
import { optionError, parseFlags } from './flags.ts'
import { decodeText, encodeText } from '../../../shell/bytes.ts'
import type { IdSource } from '../../../utils/ids.ts'
import { NOT_FOUND_STATUS } from '../../../shell/constants.ts'

/**
 * Pick the workspace entry that runs a program or script leaf.
 *
 * A machine program needs that exact machine, regardless of captures.
 * A script names the machine it runs on and, optionally, the runtime
 * there; the first entry on that machine speaking the script's language
 * serves (runtimeForScript). A miss names the world so the fix (add an
 * entry, or place the script elsewhere) is visible (127). Mirrors
 * Python's `_select_runtime`.
 */
function selectRuntime(
  prog: string,
  leaf: CLI,
  entries: readonly Runtime[],
): [Runtime, null] | [null, IOResult] {
  if (leaf.program !== null) {
    const runtime = entries.find(
      (entry) =>
        entry instanceof RemoteRuntime &&
        entry.name === leaf.machine &&
        entry.defaultMachine === leaf.machine,
    )
    return runtime
      ? [runtime, null]
      : [null, missing(`${prog}: no machine '${leaf.machine}' runs programs`)]
  }
  const script = leaf.script
  if (script === null) {
    throw new Error(`selecting a runtime for '${prog}' without a script`)
  }
  const chosen = runtimeForScript(entries, leaf.machine, leaf.runtime, script.language)
  if (chosen !== null) return [chosen, null]
  const known =
    entries
      .filter((entry) => !(entry instanceof WorkspaceRuntime))
      .map((entry) => `'${entry.name}'`)
      .join(', ') || 'none'
  const what =
    leaf.runtime === null
      ? `${script.language} scripts`
      : `${script.language} scripts on '${leaf.runtime}'`
  return [
    null,
    missing(`${prog}: no ${leaf.machine} machine runs ${what} (workspace machines: ${known})`),
  ]
}

/** The 127 a script CLI answers when no entry can run its program. */
function missing(message: string): IOResult {
  return new IOResult({ exitCode: NOT_FOUND_STATUS, stderr: encodeText(`${message}\n`) })
}

function programOutput(
  ctx: Context,
  program: string,
  runtime: Runtime,
  prog: string,
  settle: ((runtime: Runtime) => Promise<void>) | undefined,
): CommandOutput {
  const run = async (
    output: OutputFn,
    errors: OutputFn,
    signal: AbortSignal,
  ): Promise<RunResult> => {
    try {
      return await executeProgram(
        runtime,
        prog,
        [program, ...(ctx.argv ?? [])],
        { ...ctx, signal },
        { kind: 'process', output, errors },
      )
    } finally {
      await settle?.(runtime)
    }
  }
  return runOutput(run, null, undefined, ctx.stdin, ctx.signal)
}

/**
 * Render the invocation onto the selected runtime as one `-c` run.
 *
 * The script tier's whole contract, the one a native binary could also
 * honor: the program is named (argv slot 0, so its own messages read
 * `pager:` and a renamed install names itself), re-parses `argv` (the
 * verbatim tokens after the head), reads piped stdin, and finds the
 * install's config as `MIRAGE_CLI_CONFIG` (JSON) in its environment.
 * The output converts through the interpreter handlers' one mapping
 * (runOutput), handed over as the program runs.
 *
 * @param config the install's config, handed to the program as JSON.
 * @param ctx the line's context.
 * @param script the install's embedded program.
 * @param runtime the selected interpreter entry.
 * @param prog the installed head word.
 * @param settle settles the runtime once the program ends, however it ends.
 */
function scriptOutput(
  config: unknown,
  ctx: Context,
  script: ScriptSource,
  runtime: Runtime,
  prog: string,
  settle: ((runtime: Runtime) => Promise<void>) | undefined,
): CommandOutput {
  const env: Record<string, string> = { ...ctx.env }
  if (config !== null && config !== undefined) {
    env[CLI_CONFIG_ENV] = JSON.stringify(config)
  }
  // A .mjs source needs the engine's module mode, the same bit the js
  // command derives from the operand's extension.
  const flags: Record<string, FlagValue> = { c: script.source, scriptCli: true }
  if (script.module) flags.module = true
  // Renamed to the installed head word, which the program names itself by.
  const spec: CommandSpecInit = ctx.spec ?? {}
  const runCtx: Context = {
    ...ctx,
    flags,
    env,
    spec: new CommandSpec({ ...spec, name: prog }),
  }
  const run = async (output: OutputFn, errors: OutputFn, stop: AbortSignal): Promise<RunResult> => {
    try {
      return await runtime.execute(
        [],
        [...(ctx.argv ?? [])],
        { ...runCtx, signal: stop },
        { output, errors },
      )
    } catch (err) {
      // The interpreter is missing, not the program: 127, as the
      // interpreter command answers for the same runtime.
      if (!runtimeUnavailable(err)) throw err
      await errors(encodeText(`${prog}: ${err.message}\n`))
      return { exitCode: NOT_FOUND_STATUS }
    } finally {
      await settle?.(runtime)
    }
  }
  return runOutput(run, null, undefined, ctx.stdin, ctx.signal)
}

/**
 * Workspace facts the dispatcher can offer but most CLIs do not want: an API
 * client needs no filesystem, while `git` is nothing but one. Forwarded whole
 * onto the leaf's opts bag, so a leaf that does not read them ignores them and
 * there is no allowlist of filesystem-aware CLIs to keep in step (the same rule
 * `links` follows for mount commands).
 */
export interface CLIContext {
  shell?: ShellFn
  signal?: AbortSignal
  /**
   * The workspace's ordered runtime world, which a script leaf selects
   * its interpreter from; absent (outside a workspace) refuses script
   * installs.
   */
  entries?: readonly Runtime[]
  /**
   * The session's files, run as the line's session with the command's gate,
   * for a CLI whose subject is files rather than an API.
   */
  vfs?: Files
  session?: SessionView
  processes?: SessionProcesses
  /**
   * Lands what a script leaf's runtime holds and drops the caches its
   * program may have gone past; absent outside a workspace.
   */
  settle?: (runtime: Runtime) => Promise<void>
  /** The workspace's source, which the leaf's `ctx.ids` draws from. */
  ids?: IdSource
}

/**
 * Execute a line whose head word is an installed CLI.
 *
 * Dispatch is by NAME: the install resolves the program tree and the
 * validated config; no mount is consulted and no operand path picks a
 * backend (the one executor divergence from mount commands). The walk
 * consumes subcommand words and group options; the leaf's own argv
 * uses the shared CommandSpec parser. The leaf gets the line's one Context,
 * built here and nowhere else: an fn leaf runs as
 * `fn(client, paths, texts, ctx)`, a script
 * leaf runs its embedded program on a workspace runtime
 * (scriptOutput), so usage refusals, limits, and classification all
 * happen in front of either tier. Help too, for every node that declared
 * a grammar to render it from (parseSpecFor). The workspace facts in
 * `context` reach a verb on its `ctx`, so a verb that never reads `ctx.vfs`
 * cannot touch a mount.
 */
export async function handleCli(
  install: CLIInstall,
  parts: readonly (string | PathSpec)[],
  session: SessionState,
  stdin: ByteSource | null = null,
  context: CLIContext = {},
  dropCaches: (() => Promise<void>) | null = null,
): Promise<[ByteSource | null, IOResult, ExecutionNode]> {
  // Taken before the first await, so a removal racing this line waits for
  // the leaf and its output rather than closing the client under them.
  const release = install.activity.acquire()
  try {
    const [stdout, io, node] = await runCli(install, parts, session, stdin, context, dropCaches)
    return [stdout === null ? null : install.activity.hold(stdout), io, node]
  } finally {
    release()
  }
}

/**
 * A line a command tree's walk resolved to one leaf, parsed and ready to
 * run. Mirrors Python's `LeafCall`.
 */
export interface LeafCall {
  /** The installed CLI name. */
  head: string
  /** The line's words as typed, for the record. */
  cmdStr: string
  /** The words after the head as typed. */
  argv: readonly string[]
  /** The head and the verb path, the name a message, a limit and the output guards read. */
  prog: string
  /** The canonical verb path below the head. */
  path: readonly string[]
  leaf: CommandSpec
  handler: CLIHandler
  /** The group and leaf flags, one bag. */
  flags: Record<string, FlagValue>
  paths: PathSpec[]
  texts: string[]
  /** What the parse warned about, said ahead of the leaf's own stderr. */
  /**
   * The options the line carries at every level, by canonical spelling,
   * typed or filled from the environment. Include values only for a
   * `writeIf` predicate.
   */
  options: readonly (string | FlagFact)[]
}

/**
 * Walk a line down a command tree to the leaf it names and parse the
 * leaf's words, or answer the line without running anything.
 *
 * The walk consumes subcommand words and group options; the leaf's own argv
 * uses the shared CommandSpec parser. Help, usage refusals and an operand
 * base that is no directory are answered here, for an installed CLI and a
 * tree a mount serves alike. Mirrors Python's `walk_leaf`.
 */
export async function walkLeaf(
  name: string,
  cli: CLI,
  parts: readonly (string | PathSpec)[],
  session: SessionState,
  vfs: Files | undefined,
): Promise<LeafCall | [ByteSource | null, IOResult, ExecutionNode]> {
  // Words re-enter string space as typed (wordText): the walk owns
  // interpretation, so a quoted "Lunch?" must not arrive as the
  // glob-classified absolute /Lunch?. Leaf path operands are resolved
  // later by parseFlags against the session cwd.
  const words = parts.map((p) => wordText(p))
  const cmdStr = words.join(' ')
  const argv = words.slice(1)

  // The walk takes the same environment the leaf parse below does, so
  // a group-level option declaring `Argument.env` fills at its own
  // level; without it the fetched credential never enters groupFlags.
  const result = walk(name, cli.spec, argv, session.cwd, envSnapshot(session))
  if (result.leaf === null) {
    if (result.exitCode && cli.spec instanceof FormattedCommandRoot)
      return formattedRefusal(cmdStr, cli.spec.formatError(name, argv, decodeText(result.output)))
    const stderr = result.stream === 'stderr' ? result.output : new Uint8Array(0)
    const stdout = result.stream === 'stdout' ? result.output : null
    const io = new IOResult({ exitCode: result.exitCode, stderr })
    return [stdout, io, new ExecutionNode({ command: cmdStr, exitCode: result.exitCode, stderr })]
  }

  if (vfs !== undefined) {
    const dispatch = vfs.dispatch
    for (const base of result.operandBases) {
      const info = await pathStat(dispatch, base)
      if (info !== null && info.type === FileType.DIRECTORY) continue
      const reason = info === null ? await missCondition(dispatch, base) : 'ENOTDIR'
      const [stderr, code] = directoryRefusal(name, base.rawPath, reason, cli.spec.usageStyle)
      return [
        null,
        new IOResult({ exitCode: code, stderr }),
        new ExecutionNode({ command: cmdStr, exitCode: code, stderr }),
      ]
    }
  }

  const prog = [name, ...result.path].join(' ')
  const leaf = result.leaf
  const handler = cli.handlers[result.path.join(' ')]
  if (handler === undefined) throw new Error(`cli '${prog}': missing handler`)
  // No injected --version: that is a GNU coreutils convention, not an
  // argparse one.
  const grammar = leafParse(cli.spec, leaf, result.path, ownsArgv(cli))
  const { spec: parseSpec, mirageHelp } = grammar
  // The dialect is the root's, not the leaf's: a program answers in one voice
  // at every level.
  const style = cli.spec.usageStyle
  if (style === UsageStyle.CLICK && cli.spec.name === 'hf') {
    const error = hfFormatRefusal(prog, leaf, result.argv)
    if (error !== null) {
      return formattedRefusal(cmdStr, [
        null,
        new IOResult({ exitCode: CLICK_EXIT, stderr: encodeText(error) }),
      ])
    }
  }
  // The environment goes into the parse, not on top of it: an option
  // declaring one is coerced, choice-checked, path-resolved and credited
  // against required exactly as a typed value is.
  const parsed = parseFlags(
    [...result.argv],
    parseSpec,
    prog,
    session.cwd,
    envSnapshot(session),
    grammar.unknownIsOperand,
    grammar.abbreviations,
  )
  const { paths, texts, flagKwargs } = parsed
  const argumentError =
    style === UsageStyle.CLAP
      ? clapArgumentRefusal(prog, parseSpec, parsed, result.argv, mirageHelp)
      : null
  if (argumentError === null && mirageHelp && flagKwargs.help === true) {
    const helpText = encodeText(nodeHelp(prog, parseSpec, style))
    return [helpText, new IOResult(), new ExecutionNode({ command: cmdStr, exitCode: 0 })]
  }

  if (cli.spec instanceof FormattedCommandRoot) {
    const diagnostic = cli.spec.argumentError(name, leaf, parsed)
    if (diagnostic !== null) return formattedRefusal(cmdStr, diagnostic)
  }
  const typed = parsed.texts.map(String)
  const stray =
    argumentError ??
    (style === UsageStyle.CLAP ? clapStrayOperand(prog, parseSpec, typed, result.argv) : null)
  const refusal = stray !== null ? ([stray, CLAP_EXIT] as const) : optionError(prog, parsed)
  let msg: Uint8Array | null = null
  let shown: Uint8Array | null = null
  let code = 0
  const wording =
    style === UsageStyle.COBRA && refusal !== null
      ? leafMessage(parsed, leaf, result.argv, result.path.join(' '))
      : null
  if (wording !== null) {
    msg = encodeText(cobraRefusal(wording, prog, leaf))
    code = COBRA_EXIT
  } else if (refusal !== null) {
    ;[msg, code, shown] = leafRefusal(
      style,
      refusal[0],
      parsed,
      result.path.join(' '),
      leaf,
      prog,
      result.argv,
    )
  } else if (parsed.missingRequiredOperands.length > 0 && style === UsageStyle.CLAP) {
    msg = clapMissingOperands(
      prog,
      parseSpec,
      parsed.missingRequiredOperands,
      parsed.typedDests,
      session.env,
    )
    code = CLAP_EXIT
  } else if (parsed.missingRequiredOperands[0] !== undefined && style === UsageStyle.CLICK) {
    msg = encodeText(
      clickError(prog, parseSpec, `Missing argument '${parsed.missingRequiredOperands[0]}'.`),
    )
    code = CLICK_EXIT
  } else if (parsed.missingRequiredOperands.length > 0 && style === UsageStyle.ARGPARSE) {
    const usage = nodeHelp(prog, parseSpec, style).split('\n')[0] ?? ''
    const missing = [...new Set(parsed.missingRequiredOperands)].join(', ')
    msg = encodeText(`${usage}\n${prog}: error: the following arguments are required: ${missing}\n`)
    code = ARGPARSE_EXIT
  }
  if (msg !== null) {
    if (cli.spec instanceof FormattedCommandRoot)
      return formattedRefusal(cmdStr, cli.spec.formatError(name, argv, decodeText(msg)))
    return [
      shown,
      new IOResult({ exitCode: code, stderr: msg.length > 0 ? msg : null }),
      new ExecutionNode({ command: cmdStr, exitCode: code, stderr: msg }),
    ]
  }

  // Group flags merge into the one bag: ancestor/descendant collisions
  // are a build-time CLI error, so a group flag can never shadow a
  // leaf flag.
  const flags: Record<string, FlagValue> = {}
  for (const [spelling, value] of Object.entries(result.groupFlags)) {
    flags[flagKwargName(spelling)] = value
  }
  Object.assign(flags, flagKwargs)
  flagOccurrences(flags).push(...flagOccurrences(flagKwargs))
  // Only the injected flag is dropped; a leaf that declared --help
  // itself is handed the value it asked for.
  if (mirageHelp) delete flags.help
  const options = [...result.present, ...parsed.typedDests, ...parsed.envDests]
  return {
    head: name,
    cmdStr,
    argv,
    prog,
    path: result.path,
    leaf,
    handler,
    flags,
    paths,
    texts,
    options:
      handler.writeIf === null
        ? options
        : flagFacts(
            Object.fromEntries(options.map((key) => [key, flags[flagKwargName(key)] ?? false])),
            options,
          ),
  }
}

/**
 * Execute a line whose head word names a command tree a mount serves.
 *
 * The tree a VFS was handed (or one registered on its mount) is walked
 * exactly as an installed CLI's is (`walkLeaf`: verbs, help, usage
 * refusals, the leaf's parse); the leaf then runs on the mount, on its
 * client and under its refusals (`MountEntry.runLeaf`), with its own
 * limit: the profile's, then the mount's and the workspace's entry for the
 * verb path, then the leaf's declared one. A tree runs on the mount serving
 * its name, never by operand path, and its leaf keys that mount's client by
 * each operand: the operands the leaf parse resolved are followed through the
 * link table as the router follows a mount command's (`follow`), and one
 * another mount holds (`owner`) is refused before the leaf runs. Mirrors
 * Python's `handle_mount_cli`.
 */
export async function handleMountCli(
  mount: MountEntry,
  cli: CLI,
  parts: readonly (string | PathSpec)[],
  session: SessionState,
  stdin: ByteSource | null = null,
  context: CLIContext = {},
  owner?: (path: string) => MountEntry | null,
  follow?: FollowOperands,
  prepared?: LeafCall,
): Promise<[ByteSource | null, IOResult, ExecutionNode]> {
  const walked = prepared ?? (await walkLeaf(cli.spec.name, cli, parts, session, context.vfs))
  if (Array.isArray(walked)) return walked
  const paths =
    follow === undefined
      ? walked.paths
      : (await follow([...walked.paths])).filter((p): p is PathSpec => p instanceof PathSpec)
  const foreign = paths.find(
    (p) => owner !== undefined && p.rawPath !== '-' && owner(p.virtual) !== mount,
  )
  if (foreign !== undefined) {
    const msg = encodeText(
      `${walked.prog}: ${foreign.rawPath}: not on ${mount.prefix}, the mount serving ${cli.spec.name}\n`,
    )
    return [
      null,
      new IOResult({ exitCode: 1, stderr: msg }),
      new ExecutionNode({ command: walked.cmdStr, exitCode: 1, stderr: msg }),
    ]
  }
  const run = (ctx: Context): Promise<CommandFnResult> =>
    mount.runLeaf(
      walked.prog,
      cli,
      walked.handler,
      paths,
      walked.texts,
      ctx,
      walked.handler.writes(walked.options),
    )
  return runWalked(walked, session, stdin, context, run)
}

/** handleCli's body, run while the install is held. */
async function runCli(
  install: CLIInstall,
  parts: readonly (string | PathSpec)[],
  session: SessionState,
  stdin: ByteSource | null,
  context: CLIContext,
  dropCaches: (() => Promise<void>) | null,
): Promise<[ByteSource | null, IOResult, ExecutionNode]> {
  const walked = await walkLeaf(install.name, install.cli, parts, session, context.vfs)
  if (Array.isArray(walked)) return walked
  const { prog, handler: binding } = walked

  const source = install.cli.program ?? install.cli.script
  let producer: Producer = { command: prog, prefixes: [], declared: binding.limit }
  let start: (ctx: Context) => Promise<CommandOutput>
  if (source !== null) {
    const [runtime, refused] = selectRuntime(prog, install.cli, context.entries ?? [])
    if (runtime === null) {
      // The interpreter is missing, not the command: 127 like an
      // interpreter command no runtime entry captures.
      const stderr = await materialize(refused.stderr)
      return [
        null,
        new IOResult({ exitCode: refused.exitCode, stderr }),
        new ExecutionNode({ command: walked.cmdStr, exitCode: refused.exitCode, stderr }),
      ]
    }
    if (typeof source !== 'string') {
      start = (ctx) =>
        Promise.resolve(scriptOutput(install.config, ctx, source, runtime, prog, context.settle))
    } else {
      producer = { ...producer, native: true, machine: runtime.machine }
      start = (ctx) => Promise.resolve(programOutput(ctx, source, runtime, prog, context.settle))
    }
  } else {
    const fn = binding.fn
    if (fn === null) {
      // validateCli enforces a single source for each node and walk
      // only returns handler-bearing nodes as leaf; reaching this is a
      // bug.
      throw new Error(`walk returned a leaf without a handler for '${prog}'`)
    }
    // Defer the call into the promise: a synchronously-thrown leaf error
    // must land in the runner's catch arms, exactly as when the call sat
    // inside its try.
    start = (ctx) =>
      answered(Promise.resolve().then(() => fn(install.client, walked.paths, walked.texts, ctx)))
  }
  const run = (ctx: Context): Promise<CommandFnResult> => {
    const body = start(ctx)
    // Racing a promise does not stop its work: a body, or a renderer of the
    // rows it handed over, still running past its abort keeps the
    // install's client until the answer settles.
    const settled = install.activity.acquire()
    // The leaf's `write` is the one answer: the gate hands it to policy as
    // `CommandContext.write`, and the cache reads it too, so a verb that can
    // mutate (`gh api` under any method) costs the mounts a reload rather
    // than a stale read, and so does one that failed, timed out or was
    // cancelled after its request may have landed.
    return runHandler(body, prog, producer, cliVoice(prog), {
      settle: settled,
      ...(binding.writes(walked.options) && dropCaches !== null ? { drop: dropCaches } : {}),
      ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
      ...(ctx.vfs !== undefined ? { vfs: ctx.vfs } : {}),
    })
  }
  return runWalked(walked, session, stdin, context, run)
}

/**
 * Run a walked leaf with the one Context a leaf gets, and record it.
 */
export async function runWalked(
  walked: LeafCall,
  session: SessionState,
  stdin: ByteSource | null,
  context: CLIContext,
  run: (ctx: Context) => Promise<CommandFnResult>,
): Promise<[ByteSource | null, IOResult, ExecutionNode]> {
  let active = true
  const ended = (): void => {
    active = false
  }
  const shell: ShellFn = async (line, data = null) => {
    if (!active || context.signal?.aborted === true) {
      throw new Error('CLI shell is no longer active')
    }
    if (context.shell === undefined) throw new Error('CLI shell is unavailable')
    return context.shell(line, data)
  }
  // Most CLIs never read the files: an API client has no filesystem, while
  // `git` is nothing but one. Absent outside a workspace, so a verb that
  // needs a mount refuses there on its own. A leaf at the root is the program
  // itself, so its spec takes the name it is installed under.
  const leaf: CommandSpecInit = walked.leaf
  const evaluation = getCurrentEvaluation()
  const ctx: Context = {
    stdin: evaluation === null ? stdin : evaluation.frame.forProgram(stdin, session),
    flags: walked.flags,
    cwd: PathSpec.fromStrPath(session.cwd),
    env: envSnapshot(session),
    argv: walked.argv,
    cliName: walked.head,
    spec: walked.path.length > 0 ? walked.leaf : new CommandSpec({ ...leaf, name: walked.prog }),
    ...(context.signal !== undefined ? { signal: context.signal } : {}),
    ...(context.vfs !== undefined ? { vfs: context.vfs } : {}),
    ...(context.session !== undefined ? { session: context.session } : {}),
    ...(context.processes === undefined ? {} : { processes: context.processes }),
    ...(context.shell !== undefined ? { shell } : {}),
    ...(context.ids === undefined ? {} : { ids: context.ids }),
  }
  let out: CommandFnResult
  try {
    out = await run(ctx)
  } catch (err) {
    ended()
    throw err
  }
  const [answer, io] = out ?? [null, new IOResult()]
  // A run that starts as its output is read (a script's) may still call
  // back, so the shell stays live until that output settles.
  if (io.output !== null && !io.output.settled) io.output.callbacks.push(ended)
  else ended()
  const stdout = answer
  if (io.producer === null) {
    const stderr = await io.materializeStderr()
    return [
      stdout,
      io,
      new ExecutionNode({ command: walked.cmdStr, exitCode: io.exitCode, stderr }),
    ]
  }
  if (context.signal?.aborted === true) {
    // The caller was released at its abort, so nothing reads this output:
    // close it rather than leave its source open.
    await closeQuietly(stdout)
    await closeQuietly(io.stderr)
  }

  return [stdout, io, await execNode(walked.cmdStr, io, walked.paths)]
}

async function formattedRefusal(
  cmdStr: string,
  [stdout, io]: CommandOutput,
): Promise<[ByteSource | null, IOResult, ExecutionNode]> {
  const stderr = await materialize(io.stderr)
  return [stdout, io, new ExecutionNode({ command: cmdStr, exitCode: io.exitCode, stderr })]
}

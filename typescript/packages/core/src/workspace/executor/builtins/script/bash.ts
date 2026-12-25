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

import { specOf } from '../../../../commands/spec/index.ts'
import { helpPage, versionLine } from '../../../../commands/spec/standard.ts'
import type { RedirectResult } from '../../../../context/session_context.ts'
import {
  currentCaller,
  isProgramInvocation,
  clearProgramInvocation,
} from '../../../../context/session_context.ts'
import { SharedInput } from '../../../../io/async_line_iterator.ts'
import { yieldBytes } from '../../../../io/stream.ts'
import type { ByteSource } from '../../../../io/types.ts'
import { IOResult } from '../../../../io/types.ts'
import type { DispatchFn } from '../../../../runtime/types.ts'
import { encodeText } from '../../../../shell/bytes.ts'
import { endsEscaped } from '../../../../shell/escapes.ts'
import { CallStack } from '../../../../shell/call_stack.ts'
import { type JobConsole, JobOutput } from '../../../../shell/console/index.ts'
import { SET_OPTION_NAMES } from '../../../../shell/constants.ts'
import { ExitSignal } from '../../../../shell/errors.ts'
import type { JobTable } from '../../../../execution/job/index.ts'
import { parseOptionWord } from '../../../../shell/options.ts'
import { EvaluationContext } from '../../../evaluation.ts'
import { seedParent, seedShell, setPositionalParams } from '../../../session/state.ts'
import { ExecutionNode } from '../../../types.ts'
import { ended } from '../../control.ts'
import { fd0Binding, statementStdin } from '../../statement.ts'
import { reportReaped, startShell } from '../../background.ts'
import { clearTraps, finishShell } from '../../traps.ts'
import type { BuiltinCall } from '../types.ts'
import type { ExecuteFn } from '../../../expand/types.ts'
import { BASH_LONG_OPTIONS, BASH_START_FLAGS, BASH_UNSUPPORTED_LONG_OPTIONS } from './constants.ts'
import { namesStdin, readScriptFile, runInput, scriptError } from './script.ts'
import type { BashArgs } from './types.ts'

function bashArgs(partial: Partial<BashArgs>): BashArgs {
  return {
    script: null,
    path: null,
    argv: [],
    settings: [],
    invalid: null,
    needsValue: null,
    invalidName: null,
    help: false,
    version: false,
    ...partial,
  }
}

/**
 * Read Bash startup options, then select a program and its argv.
 *
 * GNU Bash 5.2 reads long options (one or two dashes) before short ones.
 * Help/version return after that pass: unknown long options still fail,
 * while help outranks version and unsupported modes. A long option after
 * a short one is refused as `--`. Unsupported short options name the
 * whole character here, rather than its first byte as GNU does.
 *
 * Options after a script file or `-c`'s program are positional; `-` and
 * `--` end option parsing. `-c` is a flag: its program is the first word
 * after the options, so `-cx 'echo hi'`, `-c -x 'echo hi'` and
 * `-c -- 'echo hi'` all run `echo hi`. `-O` is refused, where GNU takes a
 * shopt name. An `-o` name `set -o` lacks is refused where it is read,
 * before a later bad option or a missing program.
 */
export function parseBashArgs(args: string[]): BashArgs {
  const settings: [string, boolean][] = []
  let wantHelp = false
  let wantVersion = false
  let unsupported: string | null = null
  let i = 0
  while (i < args.length && (args[i] ?? '').startsWith('-')) {
    const spelling = args[i] ?? ''
    const spelledLong = spelling.startsWith('--') && spelling.length > 2
    const name = spelledLong ? spelling.slice(2) : spelling.slice(1)
    const takesValue = BASH_LONG_OPTIONS.get(name)
    if (takesValue === undefined) {
      if (spelledLong) return bashArgs({ invalid: spelling })
      break
    }
    if (takesValue) {
      if (i + 1 >= args.length) return bashArgs({ needsValue: name })
      i += 1
    } else if (SET_OPTION_NAMES.has(name)) {
      settings.push([name, true])
    } else if (BASH_UNSUPPORTED_LONG_OPTIONS.has(name)) {
      unsupported ??= spelling
    }
    wantHelp = wantHelp || name === 'help'
    wantVersion = wantVersion || name === 'version'
    i += 1
  }
  if (wantHelp || wantVersion) return bashArgs({ help: wantHelp, version: wantVersion })
  if (unsupported !== null) return bashArgs({ invalid: unsupported })
  let readStdin = false
  let command = false
  while (i < args.length) {
    const tok = args[i] ?? ''
    if (tok === '--' || tok === '-') {
      i += 1
      break
    }
    if (tok.startsWith('--')) return bashArgs({ invalid: '--' })
    const word = parseOptionWord(tok, args[i + 1] ?? null)
    if (word === null) break
    for (const ch of word.other) {
      if (!BASH_START_FLAGS.has(ch)) return bashArgs({ invalid: tok.charAt(0) + ch })
    }
    for (const [option] of word.settings) {
      if (!SET_OPTION_NAMES.has(option)) return bashArgs({ invalidName: option })
    }
    for (const item of word.settings) settings.push(item)
    readStdin = readStdin || word.other.includes('s')
    command = command || word.other.includes('c')
    i += word.consumed
  }
  if (command) {
    const script = args[i]
    if (script === undefined) return bashArgs({ needsValue: '-c' })
    return bashArgs({ script, argv: args.slice(i + 1), settings })
  }
  // The program comes from stdin whenever no operand names one, which is
  // the rule `-s` states explicitly for the case where operands do follow:
  // `bash -s A B` reads stdin and makes A and B positional.
  if (i < args.length && !readStdin) {
    return bashArgs({ path: args[i] ?? '', argv: args.slice(i + 1), settings })
  }
  return bashArgs({ argv: args.slice(i), settings })
}

/**
 * Run a nested shell: inline text from `-c`, or a script file.
 *
 * `name` is the head word (`bash` or `sh`). bash reports itself by
 * `argv[0]`, so the diagnostics follow the spelling the caller used.
 *
 * A nested shell is a program of its own, so it runs on a new shell started
 * from the session's environment (`SessionState.newShell`) and leaves the
 * caller's state alone: `bash -c 'cd /x'` leaves the caller where it was,
 * and `x=1; bash -c 'echo $x'` prints an empty line, as in bash, where the
 * nested shell is a separate process. `handleSource` is the opposite case
 * and deliberately runs on the caller's session, because a sourced file is
 * the caller.
 */
export async function handleBash(
  dispatch: DispatchFn,
  executeFn: ExecuteFn,
  args: string[],
  context: EvaluationContext,
  stdin: ByteSource | null = null,
  name = 'bash',
  sink?: JobConsole,
  jobTable?: JobTable,
  // The caller's frames, whose nesting the nested shell counts on from.
  callStack: CallStack | null = null,
  // Fires when the run is cancelled: a shell reading its input in place
  // stops a read that waits for more.
  stop?: AbortSignal,
): Promise<RedirectResult> {
  let session = context.session
  const parsed = parseBashArgs(args)
  if (parsed.help || parsed.version) {
    // bash answers --help ahead of --version, whatever their order, and
    // runs nothing else. The page and the version line are the ones every
    // mirage command prints, under the name typed. `sh` is this same shell,
    // so `sh --version` answers as bash invoked as sh does; Debian's dash
    // refuses it ("Illegal option --", 2).
    const text = parsed.help ? helpPage(name, specOf('bash')) : versionLine(name)
    return [
      yieldBytes(encodeText(text)),
      new IOResult(),
      new ExecutionNode({ command: name, exitCode: 0 }),
    ]
  }
  if (parsed.invalid !== null) {
    // GNU words this "invalid option" and follows it with a usage block.
    // One word covers both cases here on purpose: some of what lands here
    // is an option bash has and mirage does not implement (`-r`,
    // `--restricted`), and calling those invalid would be a lie. The exit
    // status is GNU's 2 either way.
    return scriptError(name, `${parsed.invalid}: unsupported option`, 2)
  }
  if (parsed.needsValue !== null) {
    return scriptError(name, `${parsed.needsValue}: option requires an argument`, 2)
  }
  if (parsed.invalidName !== null) {
    return scriptError(name, `line 0: ${name}: ${parsed.invalidName}: invalid option name`, 2)
  }
  let script = parsed.script
  let scriptName = script !== null && parsed.argv.length > 0 ? (parsed.argv[0] ?? name) : name
  const positional = script !== null ? parsed.argv.slice(1) : parsed.argv
  // A script read from the shell's input runs a command at a time off it,
  // sharing it with what it runs (`runInput`).
  let source: SharedInput | null = null
  if (script === null && parsed.path !== null) {
    scriptName = parsed.path
    if (!namesStdin(parsed.path, session.cwd)) {
      const [text, failure] = await readScriptFile(dispatch, name, parsed.path, session)
      if (failure !== null) return failure
      script = text
    }
  }
  if (script === null && stdin !== null) {
    source = stdin instanceof SharedInput ? stdin : new SharedInput(stdin)
    stdin = source
  }
  if (script === null && source === null) {
    return [null, new IOResult(), new ExecutionNode({ command: name, exitCode: 0 })]
  }
  // bash reads a file's final backslash as a line continuation onto
  // nothing, where -c keeps it; the newline it would have ended leaves it to
  // the reader, so a quoted heredoc's `END\` still closes.
  if (name === 'bash' && script !== null && parsed.script === null && endsEscaped(script)) {
    script += '\n'
  }
  const cs = callStack ?? new CallStack(session.shellNesting)
  cs.admit(name)
  const parentPid = session.processId
  const shell = context.frame.shell
  const caller = context
  context = new EvaluationContext(session.newShell(), context.frame.fork(), context)
  context.frame.substitution = false
  session = context.session
  // The arguments count against max_env, a refusal ending this shell alone.
  try {
    setPositionalParams(session, null, positional)
  } catch (err) {
    if (!(err instanceof ExitSignal)) throw err
    const io = ended(err)
    return [null, io, new ExecutionNode({ command: name, exitCode: io.exitCode })]
  }
  session.shellNesting = cs.nesting + 1
  session.readsInput = parsed.script === null
  session.jobOutput = new JobOutput(session.jobOutput ?? session.tty.jobs, session.terminal)
  session.scriptName = scriptName
  // A script file names its diagnostics, and the functions it defines, as a
  // sourced one does.
  session.parseName = parsed.script === null ? parsed.path : null
  session.sourceFiles = session.parseName === null ? [] : [session.parseName]
  // Its own input names them by the shell alone (`bash: line 2:`).
  session.parseHead =
    session.parseName !== null ? `${session.parseName}: ` : source !== null ? `${name}: ` : null
  for (const [option, enable] of parsed.settings) session.shellOptions[option] = enable
  // A nested shell is its own process, with its own jobs: its `jobs` and
  // `wait` see only them, its EXIT action's included, and they are not its
  // caller's.
  const jobs = jobTable === undefined ? {} : { jobTable: jobTable.child() }
  // A nested shell is a program of its own: the builtins it runs are its
  // builtins again, whatever `find -exec` marked the outer line.

  const shellContext = context
  const shellSession = session
  const program = script
  const input = source
  const run = async (signal: AbortSignal | null = null): Promise<IOResult> => {
    const stops = signal === null ? {} : { signal }
    clearTraps(shellSession)
    const bound = fd0Binding(shellSession)
    const execute = (text: string): Promise<IOResult> =>
      executeFn(text, {
        context: shellContext,
        sessionId: shellSession.sessionId,
        stdin,
        ...(sink === undefined ? {} : { sink }),
        ...jobs,
        ...stops,
      })
    try {
      return await clearProgramInvocation(async () =>
        finishShell(
          (action, opts) =>
            executeFn(action, { ...opts, ...jobs, ...stops, context: shellContext }),
          shellSession,
          input !== null
            ? await runInput(execute, shellSession, input, signal ?? stop ?? null)
            : await execute(program ?? ''),
          statementStdin(shellSession, stdin, bound),
          null,
          sink ?? null,
        ),
      )
    } finally {
      await shellSession.closeInputs()
    }
  }

  const label =
    parsed.path !== null
      ? `${name} ${parsed.path}`
      : script === null
        ? name
        : `${name} -c ${script}`
  let io: IOResult
  if (shell === null || jobTable === undefined) {
    // Run in place of the program bash replaces (`bash -c ... &`), its pid
    // the shell's `$$`, whose own subshells and programs it forks.
    const runner = currentCaller().process
    if (runner !== null) {
      // The shell runs commands of its own, so its first program is not the
      // one the runner was started for: only its last runs in its place.
      runner.oneCommand = false
      session.shellPid = runner.record.id.pid
      seedParent(session, runner.record.parent ?? 0)
      seedShell(session, true)
      if (jobTable !== undefined) context.frame.shell = runner
    }
    io = await run()
  } else {
    seedParent(session, parentPid ?? 0)
    seedShell(session, true)
    io = await inProcess(jobTable, context, caller, parentPid, label, run)
  }
  return [io.stdout, io, new ExecutionNode({ command: label, exitCode: io.exitCode })]
}

/**
 * Run a nested shell as a process its caller forks, whose pid is its `$$` and
 * which ignores a QUIT its programs still take; the caller (the evaluation
 * that runs it) reports a signal that ended it. Mirrors Python's
 * _in_process.
 */
async function inProcess(
  jobTable: JobTable,
  context: EvaluationContext,
  caller: EvaluationContext,
  parentPid: number | null,
  label: string,
  run: (signal: AbortSignal) => Promise<IOResult>,
): Promise<IOResult> {
  const session = context.session
  // The stop reaches the shell's own statements, not the frame its jobs
  // follow: a signal that stops the shell leaves its jobs running.
  const abort = new AbortController()
  const outer = context.frame.abortSignal
  const stops = outer === null ? abort.signal : AbortSignal.any([outer, abort.signal])
  let ran: IOResult | undefined
  const process = startShell(
    jobTable.processes,
    session,
    label,
    async () => {
      ran = await run(stops)
      return ran.exitCode
    },
    parentPid,
    () => {
      abort.abort()
    },
    (forked) => {
      session.processId = session.shellPid = forked.record.id.pid
      context.frame.shell = forked
    },
  )
  const code = await process.reap(outer)
  // A program that runs it (`xargs sh -c`) is its parent, not the shell.
  const node = caller.session.lineNode
  if (node !== null && !isProgramInvocation(caller.session)) {
    reportReaped(caller, [[process, code, node]])
  }
  return ran ?? new IOResult({ exitCode: code })
}

/** The `bash` / `sh` arm; the head word names the nested shell. */
export async function bashBuiltin(call: BuiltinCall): Promise<RedirectResult> {
  return handleBash(
    call.dispatch,
    call.executeFn,
    [...call.argv.args],
    call.context,
    call.stdin,
    call.argv.name,
    call.sink,
    call.jobTable,
    call.callStack,
    call.signal,
  )
}

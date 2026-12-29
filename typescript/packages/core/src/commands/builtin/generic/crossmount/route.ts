import type { IdSource } from '../../../../utils/ids.ts'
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

import { isStdin, resolveSource } from '../../utils/stream.ts'
import { SharedInput, share } from '../../../../io/async_line_iterator.ts'
import { IOResult, SizedInput, type ByteSource } from '../../../../io/types.ts'
import { closeQuietly, OutputStream } from '../../../../io/stream.ts'
import { awaitsAs, currentCaller, withCaller } from '../../../../context/session_context.ts'
import type { PathSpec } from '../../../../types.ts'
import type { FollowOperands, SessionView } from '../../../../view/types.ts'
import { formatFsError } from '../../../../errors/render.ts'
import { isFsError } from '../../../../errors/fs.ts'
import { strategyFor } from './detect.ts'
import { runFanout } from './fanout/index.ts'
import type { AggregateFn } from '../../../config.ts'
import { runOperands, mergeOperandIos, namingFailures } from './utils.ts'
import {
  Strategy,
  type Cmd,
  type CrossResult,
  type RunSingle,
  type OperandOrigin,
} from './types.ts'
import type { DispatchFn, ShellFn } from '../../../../runtime/types.ts'
import { runRelay } from './relay/index.ts'
import { runStream } from './stream/index.ts'
import { runSearch } from './search.ts'
import { runDu } from './du.ts'
import { isSearchCommand } from '../../../spec/builtins.ts'
import type { FlagValue } from '../../../spec/types.ts'
import { readFailExitCode } from '../../../spec/usage.ts'
import { UsageError } from '../../../errors.ts'
import { encodeText, utf8Locale } from '../../../../shell/bytes.ts'
import type { Files } from '../../../../workspace/files.ts'

/**
 * `result` with its stream pulled and closed as the command that made it: a
 * relay's ops run as its output is pulled (tee writes as it is read), and they
 * are the command's, its unit's stage included, whoever pulls and however
 * late, as one mount's stream keeps them. Mirrors Python's `_made_by_command`.
 */
function madeByCommand(result: CrossResult): CrossResult {
  const [stream, io] = result
  if (stream === null || stream instanceof Uint8Array) return result
  const caller = currentCaller()
  const iterator = (stream as AsyncIterable<Uint8Array>)[Symbol.asyncIterator]()
  const kept = withCaller({ [Symbol.asyncIterator]: () => iterator }, caller)
  const marked = stream instanceof OutputStream
  return [
    new OutputStream(
      kept[Symbol.asyncIterator](),
      awaitsAs(caller, () => closeQuietly(iterator)),
      marked && stream.eager,
      marked && stream.paced,
      marked && stream.steady,
    ),
    io,
  ]
}

// Run a command whose path operands span mounts. Every command combines
// per-mount work under one of three strategies (see Strategy): STREAM merges
// raw per-operand bytes and runs the command once on the merged stream,
// FANOUT runs the command natively once per operand and combines the
// outputs, RELAY moves per-file data through the dispatcher into one shared
// generic. STREAM and FANOUT execute through `runSingle`, so each mount
// expands its own glob operands and uses its own native command
// implementation. grep, rg and du compose each mount's own command instead: a
// search from its owned scopes (`runSearch`), du from its measurement
// (`runDu`).
export async function handleCrossMount(
  cmdName: string,
  scopes: PathSpec[],
  textArgs: string[],
  flagKwargs: Record<string, FlagValue>,
  dispatch: DispatchFn,
  runSingle: RunSingle,
  stdin: ByteSource | null = null,
  // Maps an operand to its storage identity (RELAY's transfer commands).
  storageKey?: (path: PathSpec) => string,
  // Name-plane facts for the RELAY generics that render them (ls).
  vfs?: Files,
  // The session view, for the RELAY generic that renders the
  // session's profile (ls).
  sessionView?: SessionView,
  // The session's working directory, which a typed operand resolves against
  // (cp's link sources).
  cwd = '/',
  argv: readonly string[] = [],
  aggregate: AggregateFn | null = null,
  checkUnlink?: (path: PathSpec) => void,
  // The line's operand resolution, which a walk through the dispatcher's
  // globs take.
  follow?: FollowOperands,
  ids?: IdSource,
  signal?: AbortSignal,
  // Runs a nested line in the session, for the RELAY generic that runs
  // commands of its own (rg --pre).
  shell?: ShellFn,
  requiresFileScopes?: (virtual: string) => boolean,
  operandOrigin?: OperandOrigin,
  // Whether a directory's owner searches it with a command of its own.
  searchesWhole?: (virtual: string) => boolean,
): Promise<CrossResult> {
  try {
    const searchName = aggregate === null && isSearchCommand(cmdName) ? cmdName : null
    const input =
      searchName === null
        ? resolveSource(stdin)
        : stdin instanceof SizedInput
          ? new SharedInput(stdin, null, true, stdin.fstat, null, stdin.path)
          : share(stdin)
    const runNative: RunSingle = (name, paths, texts, flags, options) =>
      runSingle(name, paths, texts, flags, {
        ...options,
        stdin: paths.some((p) => isStdin(p)) ? input : (options?.stdin ?? null),
      })
    if (searchName !== null) {
      const named = namingFailures(dispatch)
      return await runSearch(
        { name: searchName, paths: scopes, texts: textArgs, flags: flagKwargs },
        {
          dispatch: named,
          runNative,
          files: vfs?.over(named),
          cwd,
          utf8: utf8Locale(sessionView?.snapshot()),
          signal,
          requiresFileScopes,
          searchesWhole,
          operandOrigin,
        },
      )
    }
    if (aggregate !== null) {
      const results = await runOperands(runNative, cmdName, scopes, textArgs, flagKwargs)
      const body = aggregate(results.map((r) => [r.scope.virtual, r.data]))
      return [
        body,
        await mergeOperandIos(results, Math.max(0, ...results.map((r) => r.io.exitCode))),
      ]
    }
    if (cmdName === 'du') {
      return await runDu(
        scopes,
        textArgs,
        flagKwargs,
        dispatch,
        runNative,
        cwd,
        vfs,
        input,
        undefined,
        false,
        follow,
        sessionView?.snapshot(),
      )
    }
    const cmd = cmdName as Cmd
    const strategy = strategyFor(cmd)
    if (strategy === Strategy.RELAY) {
      return madeByCommand(
        await runRelay(
          cmd,
          scopes,
          textArgs,
          flagKwargs,
          dispatch,
          runNative,
          storageKey,
          vfs,
          sessionView,
          stdin,
          cwd,
          argv,
          checkUnlink,
          ids,
          signal,
          shell,
        ),
      )
    }
    if (strategy === Strategy.STREAM) {
      return await runStream(cmd, scopes, textArgs, flagKwargs, runNative)
    }
    return await runFanout(cmd, scopes, textArgs, flagKwargs, runNative)
  } catch (err) {
    // The command's own usage refusal (cmp's bad skip, an extra operand) is
    // its result, and the rest of the line runs, as the single-mount path
    // answers it.
    if (err instanceof UsageError) {
      return [
        null,
        new IOResult({
          exitCode: err.exitCode,
          stderr: encodeText(`${err.message}\n`),
        }),
      ]
    }
    // Only typed fs errors format as a GNU operand line, matching the
    // Python chokepoint (FS_ERRORS). Internal errors keep propagating
    // instead of being mangled into a plausible-looking stderr line.
    if (!isFsError(err)) throw err
    return [
      null,
      new IOResult({
        exitCode: readFailExitCode(cmdName, err),
        stderr: formatFsError(cmdName, err, scopes),
      }),
    ]
  }
}

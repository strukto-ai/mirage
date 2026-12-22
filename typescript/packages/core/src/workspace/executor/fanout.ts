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

import { DISPATCH_BUILDERS } from '../../commands/builtin/generic/crossmount/constants.ts'
import { runDu } from '../../commands/builtin/generic/crossmount/du.ts'
import { linksCrossMount } from '../../commands/builtin/generic/crossmount/scopes.ts'
import { runFind } from '../../commands/builtin/generic/crossmount/find.ts'
import { handleCrossMount } from '../../commands/builtin/generic/crossmount/route.ts'
import type {
  RunSingle,
  DispatchFn,
  OperandOrigin,
} from '../../commands/builtin/generic/crossmount/types.ts'
import type { FindExpr } from '../../rs/find.ts'
import { runDispatch } from '../../commands/builtin/generic_bind/dispatch.ts'
import { UsageError } from '../../commands/errors.ts'
import { CommandTimeoutError } from '../../errors/types.ts'
import type { FlagValue } from '../../commands/spec/types.ts'
import { readFailExitCode } from '../../commands/spec/usage.ts'
import { type ByteSource, IOResult } from '../../io/types.ts'
import type { FollowOperands, SessionView } from '../../view/types.ts'
import { encodeText } from '../../shell/bytes.ts'
import type { PathSpec } from '../../types.ts'
import { compareCodePoints } from '../../utils/sort.ts'
import { stripSlash } from '../../utils/slash.ts'
import { formatFsError } from '../../errors/render.ts'
import type { MountEntry } from '../mount/mount.ts'
import { MountCommandUnsupported, type MountRegistry } from '../mount/registry.ts'
import { ExecutionNode } from '../types.ts'
import { type Files, readerOf } from '../files.ts'
import { lineFacts } from '../lookup/index.ts'
import { framed, mountVoice } from './command/handler.ts'

const TRAVERSAL_CMDS: ReadonlySet<string> = new Set(['find', 'du'])

// The walks the fan-out composes over nested mounts: find and du from each
// mount's rows, ls and the searches from each mount's own part. tree walks
// them through the dispatcher's listings.
const COMPOSED: ReadonlySet<string> = new Set([
  ...TRAVERSAL_CMDS,
  'ls',
  'dir',
  'vdir',
  'grep',
  'rg',
])

/** The mount that owns a path the session sees, null for any other. */
function visibleOwner(
  registry: MountRegistry,
  files: Files | undefined,
  virtual: string,
): MountEntry | null {
  if (files === undefined) return null
  const reader = readerOf(files)
  const owner = reader.visible(virtual) ? reader.mountOf(virtual) : null
  return owner === null ? null : registry.tryMountForPrefix(owner, true)
}

/** Whether a directory's visible owner can route by filetype. */
export function requiresFileScopes(
  registry: MountRegistry,
  files: Files | undefined,
  name: string,
  virtual: string,
): boolean {
  return visibleOwner(registry, files, virtual)?.requiresFileScopes(name) ?? false
}

/** Whether a path's visible owner answers with a user command. */
export function runsOwnHandler(
  registry: MountRegistry,
  files: Files | undefined,
  name: string,
  virtual: string,
): boolean {
  return visibleOwner(registry, files, virtual)?.runsOwnHandler(name) ?? false
}

/**
 * One mount's part of a find or du, on the command that mount serves. A mount
 * that registers no find or du of its own still answers its part through the
 * generic walk over the dispatcher, since both read only the metadata every
 * mount serves.
 */
function ownPart(
  runSingle: RunSingle,
  registry: MountRegistry,
  dispatch: DispatchFn,
  cwd: string,
  vfs: Files | undefined,
  follow: FollowOperands | undefined,
  find: FindExpr | undefined,
): RunSingle {
  return async (cmdName, paths, texts, bag, opts) => {
    try {
      await registry.resolveMount(cmdName, paths, cwd)
    } catch (err) {
      if (!(err instanceof MountCommandUnsupported)) throw err
      const builder = DISPATCH_BUILDERS.get(cmdName)
      if (builder === undefined) throw new Error(`No dispatch builder for ${cmdName}`)
      return runDispatch(
        builder,
        paths,
        texts,
        bag,
        dispatch,
        cwd,
        vfs,
        opts?.stdin ?? null,
        opts?.signal,
        [],
        follow,
        registry.diff,
        registry.ids,
        opts?.find ?? find,
      )
    }
    return runSingle(cmdName, paths, texts, bag, opts ?? {})
  }
}

// Whether a walk over these operands fans out over the mounts nested in
// them: `walks` is read off the line's words, so the facts the admission
// gate kept for the line answer.
export function shouldFanOut(
  cmdName: string,
  paths: readonly PathSpec[],
  words: readonly (string | PathSpec)[],
  cwd: string,
  registry: MountRegistry,
  vfs?: Files,
): boolean {
  // Use the raw mount table: hidden descendants still shadow backend keys.
  // A refused operand names nothing; every valid operand may own a subtree.
  if (!COMPOSED.has(cmdName)) return false
  const facts = lineFacts(cmdName, words, cwd)
  return (
    facts.walks &&
    paths.some(
      (path) =>
        path.walkError === null &&
        (registry.descendantMounts(path.virtual).length > 0 ||
          (facts.walksLinks && linksCrossMount(path.virtual, vfs))),
    )
  )
}

/**
 * Compose a traversal over the mounts inside its operands. Each mount's own
 * command answers for its part: find and du from every mount's structured
 * rows and measurements, a search from its owned scopes. No output is
 * inspected to recover paths or repair depth and totals.
 */
export async function fanOutTraversal(
  cmdName: string,
  paths: readonly PathSpec[],
  texts: readonly string[],
  flagKwargs: Record<string, FlagValue>,
  registry: MountRegistry,
  primaryMount: MountEntry,
  cwd: string,
  cmdStr: string,
  stdin: ByteSource | null,
  vfs?: Files,
  sessionView?: SessionView,
  signal?: AbortSignal,
  dispatch?: DispatchFn,
  native?: RunSingle,
  // The line's operand resolution, which a walk through the dispatcher's
  // globs take.
  follow?: FollowOperands,
  // find's expression, parsed once for the line.
  find?: FindExpr,
  operandOrigin?: OperandOrigin,
): Promise<[ByteSource | null, IOResult, ExecutionNode]> {
  signal?.throwIfAborted()
  if (dispatch === undefined || native === undefined)
    throw new Error('traversal requires dispatcher and native execution')
  let stdout: ByteSource | null
  let io: IOResult
  const part = ownPart(native, registry, dispatch, cwd, vfs, follow, find)
  try {
    if (cmdName === 'find') {
      ;[stdout, io] = await runFind(
        paths,
        texts,
        flagKwargs,
        find,
        dispatch,
        part,
        cwd,
        vfs,
        stdin,
        signal,
        follow,
      )
    } else if (cmdName === 'du') {
      ;[stdout, io] = await runDu(
        paths,
        texts,
        flagKwargs,
        dispatch,
        part,
        cwd,
        vfs,
        stdin,
        signal,
        true,
        follow,
        sessionView?.snapshot(),
      )
    } else {
      ;[stdout, io] = await handleCrossMount(
        cmdName,
        [...paths],
        [...texts],
        flagKwargs,
        dispatch,
        native,
        stdin,
        undefined,
        vfs,
        sessionView,
        cwd,
        [],
        null,
        undefined,
        follow,
        registry.diff,
        registry.ids,
        signal,
        undefined,
        (virtual) => requiresFileScopes(registry, vfs, cmdName, virtual),
        (virtual) => runsOwnHandler(registry, vfs, cmdName, virtual),
        operandOrigin,
      )
    }
  } catch (err) {
    if (err instanceof CommandTimeoutError || (err instanceof Error && err.name === 'AbortError'))
      throw err
    stdout = null
    if (err instanceof UsageError) {
      io = new IOResult({
        exitCode: err.exitCode,
        stderr: encodeText(`${err.message}\n`),
      })
    } else {
      // A backend failure anywhere in the walk (a 5xx from a nested mount)
      // is this command's result, in its voice, as the single-mount entry point
      // reports it; the rest of the line still runs.
      io = new IOResult({
        exitCode: readFailExitCode(cmdName, err),
        stderr: formatFsError(cmdName, err, paths),
      })
    }
  }
  if (stdout !== null && !(stdout instanceof Uint8Array)) {
    // A walk that streams meets a failing mount as it is read; that failure
    // is this command's result too.
    stdout = framed(stdout, io, mountVoice(cmdName, paths))
  }
  // Only the mounts the walk can reach bound its output: a hidden one never
  // contributes a row, so its stricter limit must not apply.
  const prefixes = new Set([primaryMount.prefix])
  const reader = vfs === undefined ? null : readerOf(vfs)
  for (const path of paths) {
    if (path.walkError !== null) continue
    for (const mount of registry.descendantMounts(path.virtual))
      if (reader === null || reader.visible('/' + stripSlash(mount.prefix)))
        prefixes.add(mount.prefix)
  }
  io.producer = {
    command: cmdName,
    prefixes: [...prefixes].sort(compareCodePoints),
    declared: null,
  }
  return [
    stdout,
    io,
    new ExecutionNode({
      command: cmdStr,
      exitCode: io.exitCode,
      stderr: await io.materializeStderr(),
    }),
  ]
}

export function runWithFanout(
  runSingle: RunSingle,
  registry: MountRegistry,
  cwd: string,
  vfs: Files | undefined,
  sessionView?: SessionView,
  signal?: AbortSignal,
  dispatch?: DispatchFn,
  // The line's operand resolution, which a walk through the dispatcher's
  // globs take.
  follow?: FollowOperands,
  // find's expression, parsed once for the line.
  find?: FindExpr,
  // The line's words, name first, whose facts say whether it walks.
  words: readonly (string | PathSpec)[] = [],
): RunSingle {
  return async (cmdName, paths, texts, flagKwargs, opts) => {
    const stdin = opts?.stdin ?? null
    if (!shouldFanOut(cmdName, paths, words, cwd, registry, vfs)) {
      const run =
        TRAVERSAL_CMDS.has(cmdName) && dispatch !== undefined
          ? ownPart(runSingle, registry, dispatch, cwd, vfs, follow, find)
          : runSingle
      return run(cmdName, paths, texts, flagKwargs, opts ?? {})
    }
    let mount: MountEntry | null = null
    try {
      mount = await registry.resolveMount(cmdName, paths, cwd)
    } catch (err) {
      // The single-mount runner owns the wording for a command this mount
      // does not serve, so let it report rather than re-throwing.
      if (!(err instanceof MountCommandUnsupported)) throw err
    }
    if (mount === null) return runSingle(cmdName, paths, texts, flagKwargs, opts ?? {})
    const [stdout, io] = await fanOutTraversal(
      cmdName,
      paths,
      texts,
      flagKwargs,
      registry,
      mount,
      cwd,
      cmdName,
      stdin,
      vfs,
      sessionView,
      signal,
      dispatch,
      runSingle,
      follow,
      opts?.find ?? find,
    )
    return [stdout, io]
  }
}

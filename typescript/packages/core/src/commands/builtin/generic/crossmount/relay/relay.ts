import type { IdSource } from '../../../../../utils/ids.ts'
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

import type { ByteSource } from '../../../../../io/types.ts'
import type { PathSpec } from '../../../../../types.ts'
import { runAwk } from './awk.ts'
import { runCp } from './cp.ts'
import { runLs } from './ls.ts'
import { runMv } from './mv.ts'
import { runSed } from './sed.ts'
import { runTar } from './tar.ts'
import { runTee } from './tee.ts'
import { runUnzip } from './unzip.ts'
import { runWc } from './wc.ts'
import { runZip } from './zip_cmd.ts'
import { DISPATCH_BUILDERS, RELAY_COMMANDS } from '../constants.ts'
import { namingFailures } from '../utils.ts'
import { runDispatch } from '../../../generic_bind/dispatch.ts'
import { ReadAhead } from '../../../generic_bind/files.ts'
import type { CrossResult, RunSingle } from '../types.ts'
import type { DispatchFn, ShellFn } from '../../../../../runtime/types.ts'
import type { FlagValue } from '../../../../spec/types.ts'
import type { SessionView } from '../../../../../view/types.ts'
import type { Files } from '../../../../../workspace/files.ts'

// Run a command whose work must see every operand at once. Pure wiring:
// every operand is read or written through dispatch primitives on its owning
// mount, and the shared generic does the work in its primitive mode, so
// output matches the single-mount commands.
export async function runRelay(
  cmdName: string,
  scopes: PathSpec[],
  textArgs: string[],
  flagKwargs: Record<string, FlagValue>,
  dispatch: DispatchFn,
  // Single-mount runner: wc counts each operand with its own mount's wc,
  // since a mount can count without reading; only its layout spans the line.
  // awk runs once on its first file's mount, reading the rest through the
  // dispatcher, so every operand keeps its own name.
  runSingle: RunSingle,
  // Maps an operand to its storage identity, for the transfer commands
  // that must tell a real move from one whose two prefixes address a
  // single store.
  storageKey?: (path: PathSpec) => string,
  // Name-plane facts for the generics that render them (ls: links, attr
  // overlay, child mounts) and for the archivers' scan (tar, zip: links,
  // mount boundaries).
  vfs?: Files,
  // The session view, for the generic that renders the session's
  // profile (ls -l).
  sessionView?: SessionView,
  stdin: ByteSource | null = null,
  // The session's working directory, which cp resolves a typed link source
  // against.
  cwd = '/',
  argv: readonly string[] = [],
  checkUnlink?: (path: PathSpec) => void,
  ids?: IdSource,
  signal?: AbortSignal,
  // Runs a nested line in the session, for a generic that runs commands
  // of its own (rg --pre).
  shell?: ShellFn,
): Promise<CrossResult> {
  if (!RELAY_COMMANDS.has(cmdName))
    throw new Error(`Unsupported cross-mount relay command: ${cmdName}`)
  if (cmdName === 'awk') return runAwk(scopes, textArgs, flagKwargs, runSingle, stdin)
  // bc runs its files, then standard input, as one program, and link and
  // sync reach their operands through the session's files: once, on the
  // first operand's mount, reading the rest through the dispatcher. Only that
  // operand names the mount, so none of the others is checked against a
  // backend that does not hold it.
  if (cmdName === 'bc' || cmdName === 'link' || cmdName === 'sync')
    return runSingle(cmdName, scopes, textArgs, flagKwargs, {
      stdin,
      resolveHint: scopes[0] ?? null,
    })
  // A command that writes ends at a store that fails: a look at what it would
  // write over must not read as nothing there. sed writes back only what it
  // has read.
  if (cmdName === 'sed' || DISPATCH_BUILDERS.get(cmdName)?.write !== true) {
    dispatch = namingFailures(dispatch)
    vfs = vfs?.over(dispatch)
  }
  if (cmdName === 'sed')
    return runSed(scopes, textArgs, flagKwargs, dispatch, stdin, cwd, argv, sessionView?.snapshot())
  if (cmdName === 'wc')
    return runWc(scopes, flagKwargs, dispatch, runSingle, cwd, vfs, stdin, sessionView?.snapshot())
  if (cmdName === 'ls') return runLs(scopes, flagKwargs, dispatch, vfs, sessionView)
  // A copy or an archive reads what its walk lists, so each read warms the
  // files after it, as on one mount.
  const ahead = new ReadAhead(dispatch, [])
  const reads = (files: readonly PathSpec[]): void => {
    ahead.readsFiles(files)
  }
  if (['cp', 'mv', 'tar', 'zip'].includes(cmdName)) dispatch = ahead.dispatch
  if (cmdName === 'cp')
    return runCp(scopes, flagKwargs, dispatch, storageKey, vfs, cwd, stdin, reads)
  if (cmdName === 'mv') {
    return runMv(scopes, flagKwargs, dispatch, storageKey, vfs, stdin, checkUnlink, reads)
  }
  if (cmdName === 'tar')
    return runTar(
      scopes,
      textArgs,
      flagKwargs,
      dispatch,
      cwd,
      vfs,
      stdin,
      sessionView?.snapshot(),
      reads,
    )
  if (cmdName === 'tee') return runTee(scopes, flagKwargs, dispatch, stdin, storageKey)
  if (cmdName === 'unzip')
    return runUnzip(scopes, textArgs, flagKwargs, dispatch, cwd, sessionView?.snapshot())
  if (cmdName === 'zip')
    return runZip(
      scopes,
      flagKwargs,
      dispatch,
      vfs,
      cwd,
      stdin,
      sessionView?.snapshot(),
      ids,
      reads,
    )
  const builder = DISPATCH_BUILDERS.get(cmdName)
  if (builder !== undefined) {
    return runDispatch(
      builder,
      scopes,
      textArgs,
      flagKwargs,
      dispatch,
      cwd,
      vfs,
      stdin,
      signal,
      argv,
      undefined,
      ids,
      undefined,
      sessionView?.snapshot(),
      shell,
    )
  }
  throw new Error(`No cross-mount composition for ${cmdName}`)
}

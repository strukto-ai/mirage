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

import { resolvePathStat } from '../../../../commands/builtin/utils/paths.ts'
import type { RedirectResult } from '../../../../context/session_context.ts'
import { eisdir, fsStrerror } from '../../../../errors/fs.ts'
import type { SharedInput } from '../../../../io/async_line_iterator.ts'
import { readPrefix } from '../../../../io/cooperative.ts'
import { checkMemory } from '../../../../io/memory.ts'
import { asyncChain } from '../../../../io/stream.ts'
import type { ByteSource } from '../../../../io/types.ts'
import { IOResult, materialize } from '../../../../io/types.ts'
import { parseShell } from '../../../../rs/shell.ts'
import type { ShellTree } from '../../../../rs/shell.ts'
import type { DispatchFn } from '../../../../runtime/types.ts'
import { decodeText, encodeText } from '../../../../shell/bytes.ts'
import { endsEscaped } from '../../../../shell/escapes.ts'
import {
  CANNOT_EXECUTE_STATUS,
  NOT_FOUND_STATUS,
  STDIN_PATHS,
} from '../../../../shell/constants.ts'
import { NodeType as NT } from '../../../../shell/types.ts'
import { FileType } from '../../../../types.ts'
import type { PolicyDecision } from '../../../../types.ts'
import { concat } from '../../../../utils/bytes.ts'
import { resolvePath } from '../../../../utils/path.ts'
import type { SessionState } from '../../../session/session.ts'
import { ExecutionNode } from '../../../types.ts'
import { restoreStatus, snapshotStatus } from '../../statement.ts'
import { expandingAliases } from '../alias/alias.ts'
import { toScope } from '../scope.ts'

/**
 * A diagnostic from a shell that never got as far as running.
 *
 * `prefix` and `command` come apart because bash reports itself by
 * `argv[0]`, which for a script operand is the operand: the recorded
 * command still has to be the builtin that ran, not a file path.
 */
export function scriptError(
  prefix: string,
  message: string,
  code: number,
  command?: string,
): RedirectResult {
  const err = encodeText(`${prefix}: ${message}\n`)
  return [
    null,
    new IOResult({ exitCode: code, stderr: err }),
    new ExecutionNode({ command: command ?? prefix, exitCode: code, stderr: err }),
  ]
}

// The head of a file bash samples before it runs it, which tells a binary from
// a script (`isBinary`).
const SAMPLE_BYTES = 80

/**
 * Read a script file through the op dispatcher.
 *
 * Every way of running a script off a mount comes through here, so a backend
 * quirk is answered once rather than per caller. The one answered today is a
 * directory, which only a real filesystem reports as EISDIR on read: a keyed
 * backend has no directory object to open and answers ENOENT, ssh's raw error
 * carries no errno, and WebDAV serves the collection's HTML listing as bytes,
 * which a loader that read first would then run as a script. So the stat
 * probe runs before the read, and asks both channels a backend can answer on,
 * since on a prefix store a directory is the set of keys under it rather than
 * an object. A stat miss alone proves nothing (absence takes two channels), so
 * only a positive directory answer is acted on and the read still owns "no
 * such file".
 *
 * The caller owns the diagnostic: `source` and a nested shell word the same
 * failure differently and exit differently on it. With `sample` only the head
 * bash samples (`SAMPLE_BYTES`) is read, and the read stops there.
 */
export async function readScriptBytes(
  dispatch: DispatchFn,
  path: string,
  cwd: string,
  sample = false,
): Promise<Uint8Array> {
  const scope = toScope(resolvePath(path, cwd))
  const stat = await resolvePathStat(dispatch, scope)
  if (stat !== null && stat.type === FileType.DIRECTORY) throw eisdir(path)
  if (sample) {
    const [stream] = await dispatch('read', scope, [], { stream: true })
    return readPrefix((stream as ByteSource | null) ?? new Uint8Array(), SAMPLE_BYTES)
  }
  const [data] = await dispatch('read', scope)
  if (data === null || data === undefined) return new Uint8Array()
  return materialize(data as ByteSource)
}

/**
 * Whether a script operand names the shell's own input (`/dev/stdin`,
 * `/dev/fd/0`), which bash reads the script from. Mirrors Python's
 * `names_stdin`.
 */
export function namesStdin(path: string, cwd: string): boolean {
  return STDIN_PATHS.has(resolvePath(path, cwd))
}

/** Read a script file as text, a byte UTF-8 cannot read replaced. */
export async function readScriptText(
  dispatch: DispatchFn,
  path: string,
  cwd: string,
): Promise<string> {
  return decodeText(await readScriptBytes(dispatch, path, cwd))
}

export function isBinary(data: Uint8Array): boolean {
  // Bash checks ELF magic and NUL before the first newline in its
  // initial 80-byte sample, not whether the entire file is UTF-8.
  if (data[0] === 0x7f && data[1] === 0x45 && data[2] === 0x4c && data[3] === 0x46) return true
  for (const byte of data.subarray(0, SAMPLE_BYTES)) {
    if (byte === 0x0a) break
    if (byte === 0) return true
  }
  return false
}

/**
 * Read a script file operand, or the failure bash reports for it.
 *
 * GNU splits the diagnostics by how far startup got, and both halves fall out
 * of the errno rather than being listed case by case. A file the shell cannot
 * open at all is blamed on the shell, and only a missing one is exit 127
 * (`bash: run.sh: No such file or directory`); anything it found but could not
 * run is 126 (`Permission denied`, `Not a directory`). A directory is the
 * exception, because it opens fine and fails on the first read, by which point
 * `$0` is already the operand, so bash prints it twice (`/tmp: /tmp: Is a
 * directory`, exit 126). Reproduced rather than tidied up: it is what an agent
 * copying a message into a search box will find.
 */
export async function readScriptFile(
  dispatch: DispatchFn,
  name: string,
  path: string,
  session: SessionState,
): Promise<[string, null] | [null, RedirectResult]> {
  try {
    const data = await readScriptBytes(dispatch, path, session.cwd)
    if (isBinary(data)) {
      return [
        null,
        scriptError(path, `${path}: cannot execute binary file`, CANNOT_EXECUTE_STATUS, name),
      ]
    }
    return [decodeText(data), null]
  } catch (exc) {
    // A strerror is exactly what makes this a filesystem error, so the
    // lookup is both the test and the message.
    const strerror = fsStrerror(exc)
    if (strerror === null) throw exc
    const code = (exc as { code?: string }).code
    if (code === 'EISDIR') {
      return [null, scriptError(path, `${path}: ${strerror}`, CANNOT_EXECUTE_STATUS, name)]
    }
    return [
      null,
      scriptError(
        name,
        `${path}: ${strerror}`,
        code === 'ENOENT' ? NOT_FOUND_STATUS : CANNOT_EXECUTE_STATUS,
      ),
    ]
  }
}

/**
 * The status of an array bash cannot read: it drops that line alone, and the
 * reader goes on past it. Mirrors Python's ARRAY_REFUSAL_STATUS.
 */
export const ARRAY_REFUSAL_STATUS = 1

/**
 * Run a script read from the shell's own input a command at a time, as bash's
 * reader does (`bash < file`, `cmd | bash`, `bash /dev/stdin`).
 *
 * Lines come off `source` until they make a whole command, which then runs
 * with the rest of `source` as its standard input: a `read` or `cat` in it
 * takes the lines after it, and the reader goes on from wherever they
 * stopped. Each command keeps its rows in the script, so its diagnostics and
 * `$LINENO` count from the script's first line. A command bash cannot parse
 * ends the shell after its refusal, as `exit` and `set -e` do; a blank or
 * comment line leaves `$?`. Inside a heredoc's body only a line that could
 * end it is parsed again: one starting with its delimiter, or one a line
 * continuation joins on. The command read so far, and the output the
 * commands return when no sink takes it, count against the memory budget;
 * `signal` stops a read that waits for input. Each probe parse is released
 * as soon as the reader is done with it. `execute` runs one command in the shell, on
 * `source`. The result carries the status of the last command that ran and
 * the latest policy decision that refused one, as merging the results of a
 * `-c` string keeps it. Mirrors Python's run_input.
 */
export async function runInput(
  execute: (text: string) => Promise<IOResult>,
  session: SessionState,
  source: SharedInput,
  signal: AbortSignal | null = null,
): Promise<IOResult> {
  let row = 0
  let status = 0
  let decision: PolicyDecision | null = null
  const stdout: Uint8Array[] = []
  const stderr: Uint8Array[] = []
  let kept = 0
  session.shellExited = false
  // What it runs sets the flag as the shell ends, so each read is live.
  const exited = (): boolean => session.shellExited
  while (!exited()) {
    let tree: ShellTree | null = null
    try {
      let text = ''
      let size = 0
      let rows = 0
      let parsed = 0
      let awaited: ShellTree['awaits'] = null
      let escaped = false
      for (;;) {
        const line = await source.lines.readline(signal ?? undefined)
        if (line === null) break
        size += line.byteLength + 1
        checkMemory(size)
        const decoded = decodeText(line)
        text += `${decoded}\n`
        rows += 1
        const joined = escaped
        escaped = endsEscaped(decoded)
        if (awaited !== null && !joined && !closesBody(decoded, awaited)) continue
        tree?.dispose()
        tree = parseInput(text, session)
        parsed = rows
        awaited = tree.awaits
        if (!tree.readsOn) break
      }
      if (tree === null) break
      if (parsed !== rows) {
        tree.dispose()
        tree = parseInput(text, session)
      }
      const commands = tree.rootNode.children.some(
        (child) => child.isNamed && child.type !== NT.COMMENT,
      )
      const held = snapshotStatus(session)
      session.parseFrom = row
      const io = await execute(text)
      const out = await io.materializeStdout()
      const err = await io.materializeStderr()
      stdout.push(out)
      stderr.push(err)
      kept += out.byteLength + err.byteLength
      checkMemory(kept)
      row += rows
      if (commands || exited()) status = io.exitCode
      else restoreStatus(session, held, session.statusWriter)
      if (io.decision !== null) decision = io.decision
      const refusal = tree.error
      if (refusal !== null && refusal.status !== ARRAY_REFUSAL_STATUS) break
    } finally {
      tree?.dispose()
    }
  }
  const written = stdout.filter((chunk) => chunk.byteLength > 0)
  const err = concat(stderr)
  return new IOResult({
    stdout: written.length > 0 ? asyncChain(written) : null,
    stderr: err.length > 0 ? err : null,
    exitCode: status,
    decision,
  })
}

function parseInput(text: string, session: SessionState): ShellTree {
  return parseShell(text, expandingAliases(session), session.shopts.extglob ?? false)
}

function closesBody(
  line: string,
  awaited: { readonly delimiter: string; readonly dash: boolean },
): boolean {
  return (awaited.dash ? line.replace(/^\t+/, '') : line).startsWith(awaited.delimiter)
}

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

import { shellVoice } from '../../../../shell/voice.ts'
import type { RedirectResult } from '../../../../context/session_context.ts'
import {
  missingProgram,
  pinHead,
  setProgramInvocation,
} from '../../../../context/session_context.ts'
import { fsStrerror } from '../../../../errors/fs.ts'
import type { ByteSource } from '../../../../io/types.ts'
import { decodeText } from '../../../../shell/bytes.ts'
import type { CallStack } from '../../../../shell/call_stack.ts'
import { CANNOT_EXECUTE_STATUS, NOT_FOUND_STATUS } from '../../../../shell/constants.ts'
import { shellJoin } from '../../../../shell/join.ts'
import { type EvaluationContext, childContext } from '../../../evaluation.ts'
import { pathProgram } from '../../../lookup/lookup.ts'
import { executable, statBy } from '../../../lookup/search.ts'
import { resolvePath } from '../../../../utils/path.ts'
import { ExecutionNode } from '../../../types.ts'
import { FileType } from '../../../../types.ts'
import { handleCommandBuiltin } from '../command/command.ts'
import type { ExecuteNodeDeps } from '../../deps.ts'
import { handleBash } from './bash.ts'
import { isBinary, readScriptBytes, scriptError } from './script.ts'

/**
 * Consume env's -S/--split-string option on a shebang line.
 *
 * GNU env documents -S as the facility for passing an interpreter plus
 * options through a shebang (the kernel hands env everything after it
 * as one argument, and -S re-splits it), so the option is spelling, not
 * a word: `-S bash -x`, `-Sbash -x` and `--split-string=bash -x` all
 * name bash. The line is already whitespace-split here, so consuming
 * the option is all that is left.
 */
function envSplitString(words: string[]): string[] {
  const first = words[0]
  if (first === undefined) return words
  if (first === '-S' || first === '--split-string') return words.slice(1)
  let head: string
  if (first.startsWith('--split-string=')) {
    head = first.slice('--split-string='.length)
  } else if (first.startsWith('-S')) {
    head = first.slice(2)
  } else {
    return words
  }
  return head === '' ? words.slice(1) : [head, ...words.slice(1)]
}

/** The interpreter words a script's first line names, env resolved. */
function shebangWords(script: string): string[] {
  const first = script.split('\n', 1)[0] ?? ''
  if (!first.startsWith('#!')) return []
  let words = first
    .slice(2)
    .trim()
    .split(/\s+/)
    .filter((w) => w !== '')
  const head = words[0] ?? ''
  if (head.slice(head.lastIndexOf('/') + 1) === 'env') {
    words = envSplitString(words.slice(1))
  }
  const lead = words[0]
  if (lead !== undefined) {
    words[0] = lead.slice(lead.lastIndexOf('/') + 1)
  }
  return words
}

/**
 * Run a slash-carrying head word as a program, bash's loader rule.
 *
 * bash hands a word containing a slash straight to the loader: no
 * builtin, function, or install can claim it, and the file either runs
 * or the shell reports why not. A file without an execute bit, or a pipe
 * or device (a process substitution's `/dev/fd/63`), is `Permission
 * denied` before it is read, as the loader refuses it and as a PATH search
 * does; Mirage's own programs under `/usr/bin` always run.
 *
 * A shebang naming sh or bash (directly or via env) runs through the
 * nested-shell machinery, as does a script with none: the shell checks
 * each command it runs like a typed one, so a mount's `exec` mode is
 * never asked. Any other interpreter word is re-dispatched as a command
 * line, so `#!/usr/bin/env python3` reaches the python3 command wherever
 * the workspace routes it, `exec` check included, and an interpreter
 * nobody registers answers with its own "command not found".
 */
export async function handleExecPath(
  deps: ExecuteNodeDeps,
  path: string,
  args: string[],
  context: EvaluationContext,
  stdin: ByteSource | null = null,
  // The caller's frames, whose nesting a shell script counts on from.
  callStack: CallStack | null = null,
  // Runs the path where a runtime takes programs Mirage does not have, when
  // no file of Mirage's is there; unset answers `No such file or directory`.
  absent?: () => Promise<RedirectResult>,
): Promise<RedirectResult> {
  let session = context.session
  const { dispatch, executeFn, registry, namespace, sink, jobTable } = deps
  const name = pathProgram(path, session, registry, namespace.sessionLinks(session))
  if (name === null) {
    const row = await statBy(dispatch)(resolvePath(path, session.cwd))
    if (row !== null && row.type !== FileType.DIRECTORY && !executable(row))
      return scriptError(missingProgram(path)[0], 'Permission denied', CANNOT_EXECUTE_STATUS, path)
  }
  let data: Uint8Array
  try {
    data = await readScriptBytes(dispatch, path, session.cwd)
  } catch (exc) {
    const strerror = fsStrerror(exc)
    if (strerror === null) throw exc
    const code = (exc as { code?: string }).code
    if (absent !== undefined && code === 'ENOENT') return absent()
    const [lead, , fileLead] = missingProgram(path)
    return scriptError(
      lead,
      // The loader refuses a directory as EACCES, which a program that
      // execs it reports; only the shell names a directory.
      code === 'EISDIR' && fileLead === '' ? 'Permission denied' : strerror,
      code === 'ENOENT' ? NOT_FOUND_STATUS : CANNOT_EXECUTE_STATUS,
      path,
    )
  }
  if (isBinary(data))
    return scriptError(
      `${shellVoice()}${path}`,
      'cannot execute binary file: Exec format error',
      CANNOT_EXECUTE_STATUS,
      path,
    )
  const script = decodeText(data)
  if (name !== null) {
    // The read enforces visibility and path policy; the target still passes
    // its command gate, without needing permission for the stub's helper. It
    // runs as the program, as an `exec`'d or `env`'d head does:
    // `/usr/bin/printf -v x` prints `-v`, and PATH is not searched for it
    // again.
    context = childContext(context)
    session = context.session

    return await setProgramInvocation(session, () =>
      pinHead(name, () =>
        handleCommandBuiltin(
          (command, opts) => executeFn(command, { ...opts, context }),
          ['--', name, ...args],
          session,
          registry,
          stdin,
          null,
          undefined,
          new Map(),
          new Map(),
          sink,
        ),
      ),
    )
  }
  const words = shebangWords(script)
  const interp = words[0] ?? 'sh'
  if (interp === 'sh' || interp === 'bash') {
    return handleBash(
      dispatch,
      executeFn,
      [...words.slice(1), path, ...args],
      context,
      stdin,
      interp,
      sink,
      jobTable,
      callStack,
    )
  }
  const line = shellJoin([...words, path, ...args])
  const io = await executeFn(line, {
    sessionId: session.sessionId,
    stdin,
    ...(sink === undefined ? {} : { sink }),
  })
  const label = args.length > 0 ? `${path} ${args.join(' ')}` : path
  return [io.stdout, io, new ExecutionNode({ command: label, exitCode: io.exitCode })]
}

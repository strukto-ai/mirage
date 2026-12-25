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

import { ShellArray } from '../../shell/array.ts'
import { encodeText } from '../../shell/bytes.ts'
import type { CallStack } from '../../shell/call_stack.ts'
import { ExitSignal } from '../../shell/errors.ts'
import type { ShellValue } from '../../shell/variable.ts'
import { createAsyncContext } from '../../utils/async_context.ts'
import { concat } from '../../utils/bytes.ts'
import { byteLength } from '../../utils/sanitize.ts'
import { ENV_EXHAUSTED_STATUS } from './constants.ts'
import type { SessionState } from './session.ts'

// The running workspace's max_env, null for no cap.
const limits = createAsyncContext<number | null>()

/**
 * `fn` run under a workspace's max_env, which every write to a session's
 * shell state is checked against. Mirrors Python's `run_with_env_limit`.
 */
export function runWithEnvLimit<T>(limit: number | null, fn: () => Promise<T>): Promise<T> {
  return Promise.resolve(limits.run(limit, fn))
}

/**
 * The running workspace's max_env, null for no cap. A browser cannot tell one
 * task's binding from another's, so there it is the least any live line has.
 */
export function envLimit(): number | null {
  let limit: number | null = null
  for (const live of limits.liveStores()) {
    if (live !== null) limit = Math.min(limit ?? Infinity, live)
  }
  return limit
}

/**
 * The bytes one name and its value hold: a variable, a function and its
 * body, or an alias and its text. An array element counts one byte more, so
 * an empty one is not free.
 */
export function entryBytes(name: string, value: ShellValue | null | undefined): number {
  let held = 0
  if (typeof value === 'string') held = byteLength(value)
  else if (value instanceof ShellArray) {
    for (const item of value.elements.values()) held += byteLength(item) + 1
  } else if (value !== null && value !== undefined) {
    for (const [key, item] of Object.entries(value)) {
      held += byteLength(key) + byteLength(item) + 1
    }
  }
  return byteLength(name) + held
}

/**
 * The bytes a list of positional parameters holds, one more for each, so an
 * empty one is not free.
 */
export function argsBytes(args: readonly string[]): number {
  let held = 0
  for (const arg of args) held += byteLength(arg) + 1
  return held
}

/**
 * The bytes a session's positional parameters hold, measured once per array:
 * `setPositionalParams` replaces the array rather than change it, so a frame
 * or a write reads the count again without walking every parameter. Mirrors
 * Python's `positional_bytes`.
 */
export function positionalBytes(session: SessionState): number {
  let held = session.positionalHeld
  if (held?.[0] !== session.positionalArgs) {
    held = [session.positionalArgs, argsBytes(session.positionalArgs)]
    session.positionalHeld = held
  }
  return held[1]
}

/**
 * The bytes the frames on a call stack hold in positional parameters, which
 * `envBytes` does not count. Mirrors Python's `frames_bytes`.
 */
export function framesBytes(callStack: CallStack): number {
  let held = 0
  for (const args of callStack.positionals()) held += argsBytes(args)
  return held
}

/**
 * The bytes a session's shell state holds beside its variables: its
 * functions, aliases and positional parameters, names and values, and the
 * records a running prefix assignment set aside. Mirrors Python's
 * `outside_bytes`.
 */
export function outsideBytes(session: SessionState): number {
  let held = positionalBytes(session) + savesBytes(session)
  for (const [name, body] of Object.entries(session.functions)) held += entryBytes(name, body)
  for (const [name, text] of Object.entries(session.aliases)) held += entryBytes(name, text)
  return held
}

/** The bytes a session's shell state holds: its variables and `outsideBytes`. */
export function envBytes(session: SessionState): number {
  return session.vars.shell.held() + outsideBytes(session)
}

/**
 * The bytes the records running prefix assignments set aside hold. Mirrors
 * Python's `saves_bytes`.
 */
export function savesBytes(session: SessionState): number {
  let held = 0
  for (const saved of session.prefixSaves) {
    for (const [name, record] of saved) if (record !== null) held += entryBytes(name, record.value)
  }
  return held
}

/**
 * Refuse a session whose shell state is past max_env before it runs a line:
 * what the workspace's `env`, a profile's `env` or a snapshot gave it, which
 * no write grew. `added` is bytes the session gains before it starts, such as
 * the workspace's `env` entries a stored record lacks. Mirrors Python's
 * `check_env_fits`.
 */
export function checkEnvFits(session: SessionState, limit: number | null, added = 0): void {
  const held = envBytes(session) + added
  if (limit !== null && held > limit) {
    throw new Error(
      `session '${session.sessionId}' starts with ${String(held)} bytes of ` +
        `shell state, past max_env of ${String(limit)} bytes`,
    )
  }
}

/**
 * The end of a shell that would hold `size` bytes past max_env. Bash fails as
 * it does when it cannot allocate, a fatal error, and the message says the
 * bound is a setting, so an agent does not take it for a broken shell. `said`
 * is what a substitution whose value did not fit wrote to stderr first.
 * Mirrors Python's `env_exhausted`.
 */
export function envExhausted(
  size: number,
  limit: number,
  said: Uint8Array = new Uint8Array(),
): ExitSignal {
  const message =
    `bash: xmalloc: cannot allocate ${String(size)} bytes (past max_env of ` +
    `${String(limit)} bytes, a mirage workspace setting)\n`
  return new ExitSignal(ENV_EXHAUSTED_STATUS, concat([said, encodeText(message)]))
}

/**
 * Refuse a write that grows a session's shell state past max_env, from
 * `before` to `after` bytes for the entry written (`envExhausted`). A write
 * that does not grow passes unchecked. `held` is bytes the session holds
 * outside what `envBytes` counts, such as a function's own positional
 * parameters. Mirrors Python's `check_env`.
 */
export function checkEnv(session: SessionState, before: number, after: number, held = 0): void {
  const limit = envLimit()
  if (limit === null || after <= before) return
  if (envBytes(session) + held - before + after > limit) throw envExhausted(after, limit)
}

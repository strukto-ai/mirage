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

import type { Policy } from './base.ts'
import type { PolicyMethod } from './types.ts'

/**
 * The nominal session-scoped brand (python's SessionScopedMixin
 * inheritance). Detection is by this marker, never by probing for a
 * `wantsFor` method. `Symbol.for` keeps the brand stable even when two
 * copies of the package are loaded.
 */
export const SESSION_SCOPED: unique symbol = Symbol.for('mirage.policy.sessionScoped')

/**
 * A policy whose methods speak for some sessions and not others. A Policy
 * that also implements this defines a method on behalf of the sessions
 * that carry a rule for it (a profile's policy program speaks only for
 * the sessions under that profile), and says so through `wantsFor`.
 * `Policies.wants` is the static answer, true as soon as any policy
 * defines the method; the VFS op gate and every seam that pays ahead for a
 * method ask `Policies.wantsFor` instead, on each call, which consults this
 * brand so one profile's entry point does not charge every session. The
 * answer must be exact: a session it says no for is not asked at that
 * method at all.
 */
export interface SessionScopedMixin {
  readonly [SESSION_SCOPED]: true

  /**
   * Whether this policy's `method` will speak for one session. The answer
   * follows what the host sets on the session (its profile, the policies
   * added), never what a line writes. A policy that turns on a session's
   * variables (`ARMED=1`) reads them in the method itself, from the session
   * its context carries.
   */
  wantsFor(method: PolicyMethod, sessionId: string): Promise<boolean>
}

/** Whether this policy speaks per session. */
export function isSessionScoped(policy: Policy): policy is Policy & SessionScopedMixin {
  return (policy as Partial<SessionScopedMixin>)[SESSION_SCOPED] === true
}

/**
 * The nominal command-scoped brand (python's CommandScopedMixin
 * inheritance), detected by this marker as the session-scoped one is.
 */
export const COMMAND_SCOPED: unique symbol = Symbol.for('mirage.policy.commandScoped')

/**
 * A policy whose `preCommand` speaks for some commands and not others. A
 * Policy that also implements this says through `watchesCommand` which
 * commands its `preCommand` may answer for in a session, whatever their
 * words; `Policies.watchesCommand` consults it, so a test the shell evaluates
 * inside a loop runs there unread when no policy watches its command. A
 * policy without it watches every command, as does a subclass that overrides
 * `preCommand` without `watchesCommand` beside it. The answer must be exact: a command
 * it says no for gets no answer from it.
 */
export interface CommandScopedMixin {
  readonly [COMMAND_SCOPED]: true

  /**
   * Whether this policy's `preCommand` may answer for a command in one
   * session, whatever its words.
   */
  watchesCommand(command: string, sessionId: string): boolean
}

/** Whether this policy says which commands it judges. */
export function isCommandScoped(policy: Policy): policy is Policy & CommandScopedMixin {
  return (policy as Partial<CommandScopedMixin>)[COMMAND_SCOPED] === true
}

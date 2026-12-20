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

import { PROGRAM_CHECK, RUN_PROGRAM_AT, isRun } from '@struktoai/mirage-core/machine/constants'
import type { PauseAction } from '@struktoai/mirage-core/machine/types'

export const MICROSANDBOX_HINT =
  'the microsandbox machine needs `msb` on PATH (https://microsandbox.dev); ' +
  'start the machine before connecting'

export const RUNNING_STATE = 'Running'
export const PAUSED_STATE = 'Paused'

/** What the doctor says of a paused guest, which it leaves paused. */
export const PAUSED_DETAIL =
  'paused; reaching it would resume it, so it is checked when a program first runs'

/** What `onPause` takes for a sandbox: suspend it, keeping its memory on the host. */
export const ON_PAUSE: readonly PauseAction[] = ['pause']

/** What `msb pause` says of a sandbox already gone. */
export const SANDBOX_GONE = 'sandbox not found'
export const INSPECT_TIMEOUT_SECONDS = 10

/**
 * msb ends the session of an exec whose client goes, and a run's exec is let
 * go once its program has ended, so a program leads a session of its own:
 * what it left running stays, as on any machine. The run is not a group
 * leader there, so setsid keeps its pid. The run's three report words come
 * first, so a program the machine cannot run is reported in bash's words
 * (`PROGRAM_CHECK`) rather than setsid's.
 */
export const OWN_SESSION =
  '( ' +
  PROGRAM_CHECK +
  ' ) || exit $?; shift 3; ' +
  'command -v setsid >/dev/null 2>&1 && exec setsid "$@"; exec "$@"'

/**
 * What a run with no input of its own reads when its exec's input carries
 * its variables (`envStdin`) and so stays open: an empty pipe, as every
 * machine gives such a run (a program such as rg takes /dev/null for no
 * input at all and searches its directory).
 */
export const EMPTY_INPUT = ': | "$@"'

/**
 * Start a run's program in a session of its own (`OWN_SESSION`). Mirage's
 * own lines stay as they are. Mirrors Python's `own_session`.
 */
export function ownSession(argv: readonly string[]): readonly string[] {
  if (!isRun(argv)) return argv
  return [
    ...argv.slice(0, RUN_PROGRAM_AT),
    '/bin/sh',
    '-c',
    OWN_SESSION,
    'sh',
    ...argv.slice(RUN_PROGRAM_AT - 4, RUN_PROGRAM_AT - 1),
    ...argv.slice(RUN_PROGRAM_AT),
  ]
}

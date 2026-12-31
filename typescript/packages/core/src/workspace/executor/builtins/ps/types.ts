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

import type { Identity } from '../../../../commands/builtin/utils/identity.ts'
import type { Zone } from '../../../../stdlib/zoneinfo.ts'

/**
 * What a ps line selects and prints: the `-p` selection (a number under
 * `FIRST_PID` is a machine pid), whether a letter selected every process,
 * the `-o` keys and headers, and whether BSD `f` or `--forest` draws each
 * command under its parent's.
 */
export interface PsOptions {
  readonly pids: ReadonlySet<number>
  readonly all: boolean
  readonly columns: readonly (readonly [string, string])[]
  readonly forest: boolean
  readonly machine: string | null
  /** `-C` selection, each name cut to the 15 characters procps keeps of a command name. */
  readonly names: ReadonlySet<string>
}

/**
 * What every row of one ps line reads besides its runner: the moment ps runs
 * (epoch seconds), the zone times print in (the session's TZ), who the
 * calling session is, its runners' owner and group, and the calling session
 * with its `$$`.
 */
export interface PsContext {
  now: number
  zone: Zone
  identity: Identity
  sessionId: string
  shellPid: number | null
  running: number | null
  shown: ReadonlyMap<number, number>
}

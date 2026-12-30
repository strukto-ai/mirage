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

import type { Occurrence } from '../../policy/types.ts'
import type { SecretRef } from '../../secrets/config.ts'

/**
 * Where a function was defined, for the source it was defined as. The
 * body is parsed again from that source at every call, so its own rows
 * and offsets start at zero; the site puts them back where the
 * definition stood. A site whose source no longer matches the table (a
 * checkout, a stored session) is not the function's. `mark` is the parse
 * and row the body reads aliases at; `origin` the definition's place on
 * its line, which the body's approvals stand under, null outside a line;
 * `aliases` the aliases the body runs, as its definition saw them
 * (`aliasView`), absent or null to read them as they are when it runs;
 * `name` what the body's diagnostics name as their source, the file it was
 * sourced from, absent for `environment`; `row` the row the definition starts
 * on as its text was typed, which the body's `$LINENO` counts from, absent
 * for 0; `lines`, for a definition inside a body bash prints again (`$( )`),
 * the line each node of the body is numbered by and ends on, in order, from
 * the definition's own (`siteLines`), absent for the rows as typed. Mirrors
 * Python's FunctionSite.
 */
export interface FunctionSite {
  readonly source: string
  readonly mark: readonly [number, number]
  readonly origin: Occurrence | null
  readonly aliases?: Readonly<Record<string, string>> | null
  readonly name?: string
  readonly row?: number
  readonly lines?: readonly (readonly [number, number] | null)[] | null
}

export interface RuleJSON {
  reason: string
  decision?: string
  paths?: string[]
  at?: string
  mount?: string
  commands?: string[]
}

/** One command tree of a session record, with the mount it belongs to. */
export interface TreeJSON {
  mount: string
  commands: Record<string, unknown>
  inline?: boolean
}

/** One of a session's policy programs as the record stores it (the Python spelling). */
export interface ScriptJSON {
  profile: string
  language: string
  source: string
  runtime: string
  config?: Record<string, unknown>
  env?: Record<string, string | SecretRef>
}

/** A decision record as the session record stores it (the Python spelling). */
export interface DecisionJSON {
  id: string
  session_id: string
  command: string
  argv: string[]
  cwd: string
  paths: string[]
  reason: string
  rule: RuleJSON
  outcome: string | null
  scope: string
  note: string
}

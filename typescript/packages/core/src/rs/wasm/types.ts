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

/**
 * A heredoc the parser folded into its line as a `<` redirect from a
 * double-quoted word. `at` is where its `<` stands in the text the tree
 * reads; the other offsets are in the line as typed. Mirrors Python's
 * mirage._rs.ShellHeredoc.
 */
export interface ShellHeredoc {
  readonly at: number
  readonly operatorStart: number
  readonly wordEnd: number
  readonly bodyStart: number
  readonly end: number
  /** The delimiter word as typed. */
  readonly word: string
  /** The delimiter as bash reads it, quotes removed. */
  readonly delimiter: string
  /** The body as bash reads it. */
  readonly body: string
  /** A quoted delimiter: the body is not expanded. */
  readonly quoted: boolean
  /** `<<-`: its lines lose their leading tabs. */
  readonly dash: boolean
  /** Whether the delimiter line ended it, not the end of the input. */
  readonly terminated: boolean
  /**
   * Where expanding the body fails, bash reading what opens there only as it
   * expands the body: the index in `body` and the row the body starts on in
   * the line as typed; null when it does not.
   */
  readonly deferred: { readonly at: number; readonly row: number } | null
}

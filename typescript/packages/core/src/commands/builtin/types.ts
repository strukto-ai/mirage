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

import type { RowActionKind } from '../../core/generic/types.ts'

/** One `-exec`, `-execdir`, `-ok` or `-okdir` action: the words between
 * the action and its terminator, `{}`
 * still in place, and whether it is `{} +` (one run over every match)
 * rather than `;` (one run per match). */
export interface ExecAction {
  readonly kind: 'exec'
  readonly argv: readonly string[]
  readonly batch: boolean
  // -execdir: the command runs in the match's directory and `{}` is `./`
  // and the match's name.
  readonly inDir?: boolean
  // -ok and -okdir: find asks on stderr before each run and runs it only
  // on an answer starting `y` or `Y`, with no standard input of its own.
  readonly ask?: boolean
}

/** One of find's row actions, in the position it was written. `file` is
 * `-fprint` and `-fprint0`'s file as typed, absent for a row printed to
 * the output. */
export interface RowAction {
  readonly kind: RowActionKind
  readonly file?: string | null
}

/** A run of `-printf` output that is the same for every row, its escapes
 * already expanded. */
export interface PrintfLiteral {
  readonly lit: string
}

/** A `%` directive a row renders: `%p`, `%s`, `%y` and so on. */
export interface PrintfDirective {
  readonly dir: string
}

/** A `%T` directive: the row's modification time in one field. */
export interface PrintfTime {
  readonly time: string
}

export type PrintfPart = PrintfLiteral | PrintfDirective | PrintfTime

/** One `-printf` action: each row it reaches, rendered through a format
 * compiled once by mirage-rs. `format` is the format as typed, `parts` its
 * literal runs and directives, and `stat` whether a directive reads the
 * row's stat. */
export interface PrintfAction {
  readonly kind: 'printf'
  readonly format: string
  readonly parts: readonly PrintfPart[]
  readonly stat: boolean
  // -fprintf's file as typed, absent for a row printed to the output.
  readonly file?: string | null
}

export type FindAction = ExecAction | RowAction | PrintfAction

/**
 * The regex dialect a search pattern is written in. One translator per
 * dialect turns it into host source: `BASIC` and `EXTENDED` are glibc's
 * (grep's default and -E) and `PERL` is PCRE2's (grep -P, rg -P). The value
 * is also the spelling a pushed-down search carries. Mirrors `RegexSyntax` in
 * `types.py`.
 */
export enum RegexSyntax {
  BASIC = 'basic',
  EXTENDED = 'extended',
  PERL = 'perl',
}

/**
 * What grep or rg asks a mount's search, read off the line once: plain texts,
 * one held by every match; whether each is needed only as a whole word;
 * whether the match folds case; whether the output shows matching lines and
 * nothing positional, so a file's matching lines can stand in for it; and
 * whether the walk searches binary files as text (-a, rg's --text, --binary
 * or -z), so no search stands in for it. Mirrors Python's `SearchTerms`.
 */
export interface SearchTerms {
  readonly texts: readonly string[]
  readonly wholeWord: boolean
  readonly ignoreCase: boolean
  readonly lineOutput: boolean
  readonly readsBinary: boolean
}

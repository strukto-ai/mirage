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

import type { BackendClient } from '../../../core/api/base.ts'
import type { LineFacts, PathSpec, FilterStream } from '../../../types.ts'
import type { AggregateFn, CommandFn } from '../../config.ts'
import type { FlagView } from '../../spec/flag_view.ts'

// What a command's options make of one line: a pure, total function of its
// parsed flags and its operands in order, a path operand as the PathSpec it
// was classified as. A value the command refuses answers the side that keeps
// a rule in force.
export type FactsFn = (fl: FlagView, operands: readonly (string | PathSpec)[]) => LineFacts

// The stream one line of a command runs as when it reads nothing but its
// standard input, read off its parsed flags, its operands in order, the
// environment it is handed and its working directory; null for a line that
// reads a file or does anything more.
export type FilterStreamFn = (
  fl: FlagView,
  operands: readonly (string | PathSpec)[],
  env: Readonly<Record<string, string>>,
  cwd: string,
) => FilterStream | null

/**
 * A generic builder: its name, how its runs register, and its handler, an
 * ordinary command handler that reads and writes only through the session's
 * files (`commandFiles(ctx, paths)`). Mirrors Python's `GenericCommand`.
 */
export interface GenericCommand<A extends BackendClient = BackendClient> {
  name: string
  fn: CommandFn<A>
  write?: boolean
  aggregate?: AggregateFn
  read?: boolean
  /**
   * The command hands on what it reads (`cat`, `head -c`), so its input keeps
   * the producer's chunks instead of the 16 KiB pieces a scan reads. It then
   * writes a pipe in the writes the producer made, and a write the reader's
   * close cuts short is its SIGPIPE, as in Python, which passes every chunk
   * through. A scan inside such a command splits its own input.
   */
  passThrough?: boolean
  /**
   * The command cuts what it reads into pieces itself, with a yield between
   * them (`rg` feeds its stream 64 KiB at a time), so its input keeps the
   * producer's chunks.
   */
  cutsInput?: boolean
  /**
   * The command only reads its operands while its output drains (`comm`,
   * `fold`), so a cross-mount run hands that output on live.
   */
  streams?: boolean
  /**
   * The command cuts a shared standard input itself and hands back what it
   * leaves (`head`, `sed`, `grep -m`) or hands it on to the commands it runs
   * (`awk`), so that input reaches it whole.
   */
  givesBack?: boolean
  /**
   * What a line of it does: one answer no option changes, or the function
   * that reads it off the line. Absent is `new LineFacts()`.
   */
  facts?: LineFacts | FactsFn
  /**
   * The stream a line of it runs as when it reads nothing but its standard
   * input; absent for a command no loop runs that way.
   */
  filterStream?: FilterStreamFn
}

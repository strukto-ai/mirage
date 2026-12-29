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

import type { FlagValue } from '../../../commands/spec/types.ts'
import type { WordChoices } from '../../../commands/spec/word_choice.ts'
import type { ByteSource, IOResult } from '../../../io/types.ts'
import type { CommandRead, CommandWord, Grammar, HandOff } from '../../../policy/types.ts'
import type { CallStack } from '../../../shell/call_stack.ts'
import type { JobConsole } from '../../../shell/console/index.ts'
import type { JobTable } from '../../../execution/job/index.ts'
import type { Redirect, TSNodeLike } from '../../../shell/types.ts'
import type { PathSpec } from '../../../types.ts'
import type { EvaluationContext } from '../../evaluation.ts'
import type { LineHandle } from '../../../execution/line/handle.ts'
import type { ExecutionNode } from '../../types.ts'

/** Options and stdin as a custom search reads them before lowering. */
export interface ProgramInput {
  readonly flags: Record<string, FlagValue>
  stdin: Uint8Array | null
}

/** Classified operands, resolved flags and option errors in scan order. */
export interface ParsedCommand {
  readonly paths: PathSpec[]
  readonly texts: string[]
  readonly flagKwargs: Record<string, FlagValue>
  readonly beforeProgram?: ProgramInput
  readonly invalidOptions: string[]
  readonly ambiguousOptions: [string, readonly string[]][]
  readonly optionErrorKinds: string[]
  readonly needsValueOptions: string[]
  // The two wordings GNU picks between for a refused choice value, in scan
  // order: `invalid argument` for a value that matches no candidate,
  // `ambiguous argument` for one that prefixes candidates spanning two or
  // more values. optionErrorKinds orders them against each other and
  // against every other refusal on the line.
  readonly invalidValueOptions: [string, string, WordChoices][]
  readonly ambiguousValueOptions: [string, string, WordChoices][]
  readonly invalidIntOptions: [string, string][]
  readonly invalidFloatOptions: [string, string][]
  readonly missingRequiredOptions: string[]
  readonly oldOptionNeedsValue: string | null
  readonly oldOptionRefusal: string | null
  // The parse's `refusedAt`: how many tape entries precede each of its
  // refusals, for a program whose own option loop reads them first.
  readonly refusedAt: readonly number[]
  // Only a CLI reads these two: the display names of required operand
  // slots the line left empty, and the dests it actually typed in scan
  // order. Both feed a usage line rendered in another program's
  // dialect, which is why they carry names and order at all.
  readonly missingRequiredOperands: readonly string[]
  readonly typedDests: readonly string[]
  readonly builtin: boolean
  readonly envDests: readonly string[]
}

/** Per-call overrides a caller can layer onto the walker's deps. */
export interface ExecuteNodeOpts {
  /** @internal Scheduling scope; background jobs create their own. */
  lineHandle?: LineHandle
  sink?: JobConsole
  signal?: AbortSignal
  /** The hand-off the subtree runs on: a background job's own. */
  handed?: HandOff
  /**
   * The job list the subtree runs on: a background job's own, as bash's
   * forked job starts with none of its shell's, so a bare `wait` in it never
   * waits on itself.
   */
  jobTable?: JobTable
  /**
   * The node is the whole of a child shell (a background job), which runs
   * its EXIT action when the node ends.
   */
  endsShell?: boolean
  /**
   * False leaves what expanding the node printed to the caller, which
   * routes it around the node's redirects.
   */
  ownDiagnostics?: boolean
  /** The redirects the node runs under after any it holds (`PipelineStages.redirects`). */
  redirects?: readonly Redirect[]
}

export type ExecuteNodeFn = (
  node: TSNodeLike,
  context: EvaluationContext,
  stdin: ByteSource | null,
  callStack: CallStack | null,
  opts?: ExecuteNodeOpts,
) => Promise<[ByteSource | null, IOResult, ExecutionNode]>

/**
 * One command read once, as its grammar reads it: every view a policy gets
 * of the line comes from here. `words` holds one per word after the name, in
 * argv order, each with its kind, the option it belongs to and the path it
 * names; `supplied` the PATH option values no word typed, which a default
 * or the environment supplied; `tokens` the line as an admission pattern
 * reads it; `program` the name and a tree's verb path. Mirrors Python's
 * `LineReading`.
 */
export interface LineReading {
  readonly words: readonly CommandWord[]
  readonly supplied: readonly PathSpec[]
  readonly tokens: readonly string[]
  readonly program: readonly string[]
  /**
   * The line as its grammar reads it, the facts a rule pattern is compared
   * on; null for a command no spec describes or a line its spec refuses.
   */
  readonly read: CommandRead | null
  /** The grammar that read it; null with `read`. */
  readonly grammar: Grammar | null
}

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

import { type PrintMode, printShellFunction, printShellJob, printShellNode } from '../rs/shell.ts'
import { shellNode } from './parse/program.ts'
import type { TSNodeLike } from './types.ts'

/** Render a stored function as `declare -f` and `type` print it. */
export function storedFunctionText(
  name: string,
  source: string,
  aliases: ReadonlyMap<string, string> = new Map(),
): string {
  return printShellFunction(name, source, aliases)
}

function liveText(node: TSNodeLike, mode: PrintMode): string {
  const native = shellNode(node)
  if (native === null) throw new Error('shell printer requires a parsed node')
  return printShellNode(native, mode)
}

/** A `for` or `select` loop's first line as `set -x` prints it. */
export function loopHead(node: TSNodeLike): string {
  return liveText(node, 'loop_head')
}

/** A `case` statement's first line as `set -x` prints it. */
export function caseHead(node: TSNodeLike): string {
  return liveText(node, 'case_head')
}

/**
 * What `jobs` names a background job by: the text of each stage of a pipeline,
 * or of the one command it is, as the shell prints them.
 */
export function jobTexts(node: TSNodeLike): string[] {
  const native = shellNode(node)
  if (native === null) throw new Error('shell printer requires a parsed node')
  return printShellJob(native)
}

/** A command as the shell reports it in a job diagnostic. */
export function commandText(node: TSNodeLike): string {
  return liveText(node, 'command')
}

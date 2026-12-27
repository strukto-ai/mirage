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

import {
  type PrintMode,
  printParsedFunction,
  printShellFunction,
  printShellJob,
  printShellNode,
} from '../rs/shell.ts'
import { shellNode } from './parse/program.ts'
import type { ParseScope } from './parse/scope.ts'
import { NodeType, type TSNodeLike } from './types.ts'

interface Aliases {
  readonly values: ReadonlyMap<string, string>
  readonly parse: (line: string) => TSNodeLike
}

/** Render a stored function as `declare -f` and `type` print it. */
export function storedFunctionText(
  name: string,
  source: string,
  parser?: ParseScope,
  aliases: ReadonlyMap<string, string> = new Map(),
): string {
  if (parser === undefined) throw new Error('function rendering requires a parse scope')
  if (typeof parser.fork !== 'function') throw new TypeError('parser.fork is not a function')
  return printShellFunction(name, source, aliases)
}

/** Render a function from its parsed body. */
export function functionText(
  name: string,
  body: readonly TSNodeLike[],
  aliases: Aliases | null = null,
): string {
  const first = body[0]
  if (first === undefined) throw new Error('function: empty body')
  let native = shellNode(first)
  if (native === null && first.type === NodeType.REDIRECTED_STATEMENT && !first.parent) {
    const child = first.children[0]
    if (child !== undefined) native = shellNode(child)
  }
  if (native === null) throw new Error('shell printer requires a parsed node')
  return printParsedFunction(name, native, aliases?.values ?? new Map())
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

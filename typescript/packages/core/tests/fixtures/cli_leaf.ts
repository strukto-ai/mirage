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

import type { CLI } from '../../src/commands/cli/types.ts'
import type { CommandFnResult } from '../../src/commands/types.ts'
import { type CommandFn } from '../../src/commands/types.ts'

/** The verb a CLI registers for a leaf, whose module loads on the first call. */
export function leafVerb(
  cli: CLI,
  path: string,
): (...args: Parameters<CommandFn>) => Promise<CommandFnResult> {
  const fn = cli.handlers[path]?.fn
  if (fn === null || fn === undefined) throw new Error(`${cli.spec.name} ${path} has no handler`)
  return async (...args) => fn(...args)
}

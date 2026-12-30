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

import { diffGeneric, facts, readFlags, sameFile } from '../../generic/diff.ts'
import { IOResult } from '../../../../io/types.ts'
import { ensureStream } from '../../../../io/stream.ts'
import { linksOf, mountsOf } from '../../utils/links.ts'
import { stdinStream } from '../../utils/stream.ts'
import { utf8Locale } from '../../../../shell/bytes.ts'
import type { CommandFn } from '../../../types.ts'
import type { GenericCommand } from '../adapter.ts'
import { commandFiles, fileSize, resolveOrEmpty } from '../files.ts'
import type { PathSpec } from '../../../../types.ts'
import { CycleError } from '../../../../utils/errors.ts'

/**
 * Whether the operands name two files to read. A link loop names none, and
 * `diffGeneric` reports it. Mirrors Python's `_two_files`.
 */
function twoFiles(real: ((virtual: string) => string) | null, paths: readonly PathSpec[]): boolean {
  const [one, two] = paths
  if (one === undefined || two === undefined || paths.length !== 2) return false
  try {
    return !sameFile(real, one, two)
  } catch (err) {
    if (!(err instanceof CycleError)) throw err
    return false
  }
}

const diff: CommandFn = async (_client, paths, _texts, given) => {
  // One stdin cursor for the -X files and the comparison, so a `-X -` read
  // where it was typed is not read again as an operand. Mirrors Python's diff
  // builder.
  const ctx = given.stdin === null ? given : { ...given, stdin: ensureStream(given.stdin) }
  const files = commandFiles(ctx, paths)
  const parsed = await readFlags(ctx.flags, utf8Locale(ctx.env), stdinStream(files.read, ctx.stdin))
  if (parsed instanceof IOResult) return [null, parsed]
  const resolved = await resolveOrEmpty(files, paths)
  const links = linksOf(ctx)
  const real = links === undefined ? null : (virtual: string) => links.resolve(virtual)
  if (!(parsed.recursive || parsed.options.brief) && twoFiles(real, resolved))
    files.readOperands(resolved)
  return diffGeneric(
    parsed,
    resolved,
    ctx,
    files.read,
    files.readdir,
    files.stat,
    fileSize(files, ctx),
    files.readsFiles,
    mountsOf(ctx)?.concurrentReads,
  )
}

export const BUILDER: GenericCommand = {
  name: 'diff',
  streams: true,
  read: true,
  fn: diff,
  facts,
}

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

import type { FlagValue } from '../../../spec/types.ts'
import { FlagView, flagBag, flagOccurrences } from '../../../spec/flag_view.ts'
import { specOf } from '../../../spec/builtins.ts'
import { currentCaller, withCaller } from '../../../../context/session_context.ts'
import { isFsError } from '../../../../errors/fs.ts'
import { asyncChain, closeQuietly } from '../../../../io/stream.ts'
import { IOResult, materialize } from '../../../../io/types.ts'
import type { DispatchFn } from '../../../../runtime/types.ts'
import { encodeText } from '../../../../shell/bytes.ts'
import { FileType, type FileStat, type PathSpec } from '../../../../types.ts'
import { compareCodePoints } from '../../../../utils/sort.ts'
import { isStdin } from '../../utils/stream.ts'
import type { CrossResult, RunSingle } from './types.ts'

// Under these ls lays its operands out together or orders them by what a stat
// says of each, so listings made one at a time do not add up to one.
const JOINT_OPTIONS: ReadonlySet<string> = new Set([
  't',
  'S',
  'X',
  'v',
  'U',
  'f',
  'c',
  'u',
  'm',
  'C',
  'x',
  'sort',
  'time',
  'format',
  'width',
  'tabsize',
  'zero',
  'dired',
])

/**
 * Whether listing each operand on its own and joining the listings prints what
 * one ls of them all does. Mirrors Python's `lists_apart`.
 */
export function listsApart(bag: Record<string, FlagValue>): boolean {
  return !flagOccurrences(bag).some(([name]) => JOINT_OPTIONS.has(name))
}

/**
 * Whether ls lists what an operand holds, rather than the name itself; a link
 * to a directory counts as one where `follows`. Mirrors Python's `_lists`.
 */
async function lists(dispatch: DispatchFn, path: PathSpec, follows: boolean): Promise<boolean> {
  try {
    const [info] = await dispatch('stat', path, [], { nofollow: !follows })
    return (info as FileStat).type === FileType.DIRECTORY
  } catch (err) {
    // The run on it says why.
    if (!isFsError(err)) throw err
    return false
  }
}

/**
 * ls over mounts that list for themselves: each operand by the ls of the mount
 * that holds it, joined as one ls prints them, the names first and then what
 * each directory holds, both in name order, a directory's name above its
 * listing where there is more than one operand.
 *
 * Under `-R` the mounts below a directory follow it, each listed by its own ls:
 * `starts` gives an operand and the roots of the mounts below it
 * (`mountStarts`), left off where each run lists those itself. Mirrors Python's
 * `run_listings`.
 */
export async function runListings(
  paths: readonly PathSpec[],
  bag: Record<string, FlagValue>,
  dispatch: DispatchFn,
  runSingle: RunSingle,
  starts?: (path: PathSpec) => PathSpec[],
): Promise<CrossResult> {
  const view = new FlagView(bag, specOf('ls'))
  const recursive = view.asBool('recursive')
  // A long listing shows a link operand rather than what it leads to.
  const follows =
    view.asBool('dereference') ||
    view.asBool('dereference_command_line') ||
    !(view.asBool('args_l') || view.asBool('classify'))
  const names: PathSpec[] = []
  let folders: PathSpec[] = []
  for (const path of paths) {
    const listed =
      !view.asBool('directory') &&
      path.walkError === null &&
      !isStdin(path) &&
      (await lists(dispatch, path, follows))
    ;(listed ? folders : names).push(path)
  }
  const turn = view.asBool('reverse') ? -1 : 1
  for (const group of [names, folders])
    group.sort((a, b) => turn * compareCodePoints(a.rawPath, b.rawPath))
  if (recursive && starts !== undefined) folders = folders.flatMap(starts)
  const headed = paths.length > 1 && !recursive
  const io = new IOResult()
  async function* body(): AsyncGenerator<Uint8Array> {
    let printed = false
    for (const path of [...names, ...folders]) {
      const folder = folders.includes(path)
      const [out, run] = await runSingle('ls', [path], [], flagBag(bag))
      let first = true
      try {
        for await (const data of asyncChain(out === null ? [] : [out])) {
          if (data.length === 0) continue
          if (first && folder) {
            if (printed) yield encodeText('\n')
            if (headed) yield encodeText(`${path.rawPath}:\n`)
          }
          first = false
          printed = true
          yield data
        }
      } finally {
        await closeQuietly(out)
      }
      if (first && folder && headed && run.exitCode === 0) {
        // An empty directory is its name alone.
        yield encodeText(`${printed ? '\n' : ''}${path.rawPath}:\n`)
        printed = true
      }
      if (run.stderr !== null) io.addStderr(await materialize(run.stderr))
      io.exitCode = Math.max(io.exitCode, run.exitCode)
    }
  }
  return [withCaller(body(), currentCaller()), io]
}

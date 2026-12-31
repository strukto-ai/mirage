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
import { getLogger } from '../../../../utils/log.ts'
import { type Files, readerOf } from '../../../../workspace/files.ts'
import { linkView, mountView } from '../../utils/links.ts'
import { isStdin } from '../../utils/stream.ts'
import { heading, linkMode, listsName, parseFlags } from '../ls.ts'
import type { CrossResult, RunSingle } from './types.ts'
import { compareCodePoints } from '../../../../stdlib/str.ts'

const logger = getLogger('mirage.commands.builtin.generic.crossmount.sections')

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
    if (!isFsError(err)) throw err
    logger.debug?.(`ls: ${path.virtual} is listed as a name, not looked into: ${String(err)}`)
    return false
  }
}

/**
 * ls over mounts that list for themselves: each operand by the ls of the mount
 * that holds it, joined as one ls prints them, the names first and then what
 * each directory holds, both in name order, a directory's name above its
 * listing where there is more than one operand. Names in a row on one mount are
 * listed together, so their columns line up.
 *
 * Under `-R` a mount below a directory follows it only if ls would enter each
 * directory on the way down from the operand.
 * `starts` gives an operand and the roots of the mounts below it
 * (`mountStarts`), left off where each run lists those itself. `env` can name
 * the quoting style. Mirrors Python's `run_listings`.
 */
export async function runListings(
  paths: readonly PathSpec[],
  bag: Record<string, FlagValue>,
  dispatch: DispatchFn,
  runSingle: RunSingle,
  vfs: Files | undefined,
  env: Readonly<Record<string, string>> | undefined,
  starts?: (path: PathSpec) => PathSpec[],
): Promise<CrossResult> {
  const view = new FlagView(bag, specOf('ls'))
  const parsed = parseFlags(view, env)
  const follows = linkMode(view) !== 'none'
  const mounts = mountView(vfs)
  const reader = vfs == null ? null : readerOf(vfs)
  const links = linkView(vfs) ?? null
  const names: PathSpec[] = []
  let folders: PathSpec[] = []
  for (const path of paths) {
    const listed =
      !parsed.listDir &&
      path.walkError === null &&
      !isStdin(path) &&
      (await lists(dispatch, path, follows))
    ;(listed ? folders : names).push(path)
  }
  const turn = parsed.reverse ? -1 : 1
  for (const group of [names, folders])
    group.sort((a, b) => turn * compareCodePoints(a.rawPath, b.rawPath))
  if (parsed.recursive && starts !== undefined)
    folders = folders.flatMap((path) =>
      starts(path).filter((each) =>
        each.virtual
          .slice(path.virtual.length)
          .split('/')
          .every((name) => name === '' || listsName(parsed, name)),
      ),
    )
  const headed = paths.length > 1 && !parsed.recursive
  const parts: [PathSpec[], string | null][] = []
  let mount: string | null | undefined
  for (const path of names) {
    const root = reader?.visible(path) === false ? null : mounts?.rootOf(path.virtual)
    const last = parts.at(-1)
    if (last === undefined || root !== mount) parts.push([[path], null])
    else last[0].push(path)
    mount = root
  }
  for (const folder of folders)
    parts.push([
      [folder],
      headed ? `${heading(folder.rawPath, folder.virtual, parsed, links)}\n` : '',
    ])
  const io = new IOResult()
  async function* body(): AsyncGenerator<Uint8Array> {
    let printed = false
    // `above` is what a directory's listing goes below, null for names.
    for (const [part, above] of parts) {
      const [out, run] = await runSingle('ls', part, [], flagBag(bag))
      let first = true
      try {
        for await (const data of asyncChain(out === null ? [] : [out])) {
          if (data.length === 0) continue
          if (first && above !== null) yield encodeText(`${printed ? '\n' : ''}${above}`)
          first = false
          printed = true
          yield data
        }
      } finally {
        await closeQuietly(out)
      }
      if (first && above && run.exitCode === 0) {
        // An empty directory is its name alone.
        yield encodeText(`${printed ? '\n' : ''}${above}`)
        printed = true
      }
      if (run.stderr !== null) io.addStderr(await materialize(run.stderr))
      io.exitCode = Math.max(io.exitCode, run.exitCode)
    }
  }
  return [withCaller(body(), currentCaller()), io]
}

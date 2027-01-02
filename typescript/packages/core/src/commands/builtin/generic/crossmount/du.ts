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

import { OPERAND_CONCURRENCY } from '../../constants.ts'
import { DISPATCH_BUILDERS } from './constants.ts'
import { mountStarts, reached } from './scopes.ts'
import type { CrossResult, RunSingle } from './types.ts'
import { du, excludedStart, leavesOf, readFlags } from '../du.ts'
import { fileStreamOp } from './utils.ts'
import { stdinStream } from '../../utils/stream.ts'
import { runDispatch } from '../../generic_bind/dispatch.ts'
import { specOf } from '../../../spec/builtins.ts'
import { FlagView } from '../../../spec/flag_view.ts'
import type { FlagValue } from '../../../spec/types.ts'
import { boundedMap } from '../../../../concurrency/limiter.ts'
import { IOResult, materialize, type ByteSource, type PathRecord } from '../../../../io/types.ts'
import type { DispatchFn } from '../../../../runtime/types.ts'
import type { FollowOperands } from '../../../../view/types.ts'
import { PathSpec } from '../../../../types.ts'
import { stripSlash } from '../../../../stdlib/str.ts'
import { virtualKey } from '../../utils/paths.ts'
import type { Files } from '../../../../workspace/files.ts'
import { mountView } from '../../utils/links.ts'

// The flags that shape only the rendering: every mount measures without them,
// and the line renders once.
export const RENDERING: ReadonlySet<string> = new Set(['summarize', 'max_depth'])
// What --inodes takes back, which each mount's du would warn of again.
export const INEFFECTIVE: ReadonlySet<string> = new Set(['apparent_size', 'bytes'])

/**
 * What one operand's walks met: the files and directories below it, whether it
 * has a row, and whether it is a folder, whose own blocks count with nothing
 * left below it. Mirrors Python's `_Measured`.
 */
interface Measured {
  readonly path: PathSpec
  rows: PathRecord[]
  shown: boolean
  folder: boolean
}

/** Each directory an operand's walks met, its own first. */
function directoriesOf({ path, rows, folder }: Measured): string[] {
  const below = rows.flatMap((r) => (r.size === undefined ? [r.path.virtual] : []))
  return folder ? [path.virtual, ...below] : below
}

/**
 * Leave out what an earlier operand counted: what it found below a later one,
 * or that operand whole, which then has no row. Mirrors Python's
 * `_count_once`.
 */
function countOnce(operands: readonly Measured[]): void {
  const counted = new Set<string>()
  for (const operand of operands) {
    if (!operand.shown) continue
    const name = stripSlash(operand.path.virtual)
    operand.shown = !counted.has(name)
    operand.rows = operand.rows.filter((r) => !counted.has(stripSlash(r.path.virtual)))
    counted.add(name)
    for (const row of operand.rows) counted.add(stripSlash(row.path.virtual))
  }
}

/**
 * Render du over operands spanning mounts from each mount's own du.
 *
 * Every start point is measured by the du its mount registered, a few at a
 * time, and the measurements (`IOResult.records`) render as one tree: a
 * directory's row counts the mounts inside it, and `-c` totals the line. No
 * mount's output text is read back. A mount whose du fails adds its
 * diagnostic and status, and the mounts below it count only where the walk
 * could still reach them (`reached`); one that succeeds without a measurement
 * (a du not built on `duGeneric`) leaves the line to the one dispatcher walk.
 * With `nested`, `runSingle` answers only its own mount's part, so the mounts
 * below each operand are measured here unless `-x` keeps the walk on one
 * filesystem; otherwise each operand's run composes its own. The -X files are
 * read here, once, and every mount is handed their patterns as --exclude, so
 * a list read from stdin reaches them all, and a mount below a path they
 * leave out is never measured. `env` is the command's environment, which
 * TIME_STYLE is read from.
 */
export async function runDu(
  paths: readonly PathSpec[],
  texts: readonly string[],
  bag: Record<string, FlagValue>,
  dispatch: DispatchFn,
  runSingle: RunSingle,
  cwd: string,
  vfs?: Files,
  stdin: ByteSource | null = null,
  signal?: AbortSignal,
  nested = false,
  // The line's operand resolution, which the one walk's globs take.
  follow?: FollowOperands,
  env?: Record<string, string>,
): Promise<CrossResult> {
  const rendering = await readFlags(
    {
      stdin: null,
      flags: bag,
      cwd: PathSpec.fromStrPath(cwd),
      ...(env === undefined ? {} : { env }),
    },
    stdinStream(fileStreamOp(dispatch), stdin),
  )
  if (rendering instanceof IOResult) return [null, rendering]
  const view = new FlagView(bag, specOf('du'))
  const bounded = view.asBool('one_file_system')
  const excludes = rendering.excludes ?? []
  const resolved: Record<string, FlagValue> = Object.fromEntries(
    Object.entries(bag).filter(([k]) => k !== 'exclude_from'),
  )
  if (excludes.length > 0) resolved.exclude = [...excludes]
  const measuring: Record<string, FlagValue> = Object.fromEntries(
    Object.entries(resolved).filter(
      ([k]) => !RENDERING.has(k) && !(rendering.inodes === true && INEFFECTIVE.has(k)),
    ),
  )
  // Each start is then one mount's own part, and keeps only what that mount
  // owns: a part walked through the dispatcher reaches the mounts below it
  // too, which measure themselves.
  const mounts = nested && !bounded ? mountView(vfs) : undefined
  const plan: [number, PathSpec][] = paths.flatMap((path, index) =>
    (mounts !== undefined ? mountStarts(path, vfs) : [path])
      .filter((start) => start === path || !excludedStart(excludes, path, start))
      .map((start): [number, PathSpec] => [index, start]),
  )
  const ios = await boundedMap(
    plan,
    async ([, start]) => {
      const [out, io] = await runSingle(
        'du',
        [start],
        [...texts],
        measuring,
        signal === undefined ? {} : { signal },
      )
      await materialize(out)
      return io
    },
    OPERAND_CONCURRENCY,
  )
  // A run that failed measured nothing and says why; one that succeeded
  // without a measurement is a du this line cannot compose.
  if (ios.some((io) => io.records === null && io.exitCode === 0)) {
    const builder = DISPATCH_BUILDERS.get('du')
    if (builder === undefined) throw new Error('No dispatch builder for du')
    return runDispatch(
      builder,
      paths,
      texts,
      resolved,
      dispatch,
      cwd,
      vfs,
      stdin,
      signal,
      [],
      follow,
      undefined,
      undefined,
      env,
    )
  }
  const kept = await reached(
    paths,
    plan,
    ios.map((io) => io.exitCode !== 0),
    dispatch,
  )
  const done = plan.flatMap((step, i) => {
    const io = ios[i]
    return kept[i] === true && io !== undefined ? [{ step, io }] : []
  })
  const operands = paths.map((path): Measured => ({ path, rows: [], shown: false, folder: false }))
  let merged = new IOResult()
  for (const { step, io } of done) {
    const [index, start] = step
    const operand = operands[index]
    if (operand === undefined) continue
    const owner = mounts?.rootOf(start.virtual)
    const owned = (io.records ?? []).filter(
      (r) => mounts === undefined || mounts.rootOf(r.path.virtual) === owner,
    )
    // A file walks to itself.
    const folder = leavesOf(owned).every(([leaf]) => stripSlash(leaf) !== stripSlash(start.virtual))
    if (start === operand.path) {
      operand.shown = (io.records ?? []).length > 0
      operand.folder = folder
    } else if (folder) {
      // A mount root holding nothing still gets its row, unless the mount
      // is one file (/.bash_history).
      operand.rows.push({ path: start, run: index })
    }
    // A run's record of its own start is left out: the line renders the
    // operand's row from the operand, and a mount root's as above.
    operand.rows.push(
      ...owned
        .filter(
          (r) => r.size !== undefined || stripSlash(r.path.virtual) !== stripSlash(start.virtual),
        )
        .map((r) => ({ ...r, run: index })),
    )
    merged = await merged.merge(io)
  }
  if (!view.asBool('count_links')) countOnce(operands)
  const measured = new Map<PathSpec, Measured>()
  const records: PathRecord[] = []
  for (const [index, operand] of operands.entries()) {
    if (!operand.shown) continue
    const target = virtualKey(operand.path)
    measured.set(target, operand)
    records.push({ path: target, run: index }, ...operand.rows)
  }
  const entries = (path: PathSpec): Promise<[[string, number][], number]> => {
    const counted = leavesOf(measured.get(path)?.rows ?? [])
    return Promise.resolve([counted, counted.reduce((acc, [, size]) => acc + size, 0)])
  }
  const stamped = new Map<string, string>()
  for (const { io } of done) {
    for (const r of io.records ?? [])
      if (r.modified !== undefined) stamped.set(r.path.virtual, r.modified)
  }
  const out = await du(
    [...measured.keys()],
    rendering,
    async (path) => (await entries(path))[1],
    entries,
    [],
    undefined,
    null,
    undefined,
    (path) => {
      const operand = measured.get(path)
      return operand === undefined ? [] : directoriesOf(operand)
    },
    undefined,
    undefined,
    () => stamped,
  )
  merged.stderr = new Uint8Array([...out.stderr, ...(await materialize(merged.stderr))])
  merged.exitCode = Math.max(out.exitCode, ...done.map(({ io }) => io.exitCode))
  merged.records = records
  return [out.stdout, merged]
}

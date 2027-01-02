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

import { fsStrerror, isEacces, isEnotdir, isFsError, isMissingPath } from '../../../../errors/fs.ts'
import { underPath } from '../../../../utils/key_prefix.ts'
import {
  type FileStat,
  FileType,
  type LsTimeKind,
  MetadataFields,
  PathSpec,
} from '../../../../types.ts'
import { IOResult } from '../../../../io/types.ts'
import { respellOne } from '../../../../utils/path.ts'
import { timeOf } from '../../utils/formatting.ts'
import { stdinStream } from '../../utils/stream.ts'
import { depthFirst } from '../../utils/tree.ts'
import {
  FirstRead,
  listsLocally,
  SiblingReads,
  treeWalk,
  WalkBudget,
} from '../../../../workspace/planner/walk.ts'
import {
  type ComputeEntries,
  type ComputeSize,
  type DuEntries,
  duGeneric,
  excluded,
  facts,
  readFlags,
} from '../../generic/du.ts'
import { rstripSlash, stripSlash, compareCodePoints } from '../../../../stdlib/str.ts'
import type { LinkView, MountView } from '../../../../view/types.ts'
import type { CommandFn } from '../../../types.ts'
import type { GenericCommand } from '../adapter.ts'
import { type CommandFiles, commandFiles } from '../files.ts'
import { specOf } from '../../../spec/builtins.ts'
import { FlagView } from '../../../spec/flag_view.ts'
import { blockCount } from '../../../../utils/stat_view.ts'
import { linksOf, mountView, mountsOf } from '../../utils/links.ts'
import { BLOCK_UNIT } from '../../../../utils/constants.ts'
import type { Nested } from '../../utils/types.ts'
import type { WalkCall } from '../../../../workspace/planner/types.ts'

/**
 * What the walks of one `du` invocation met.
 *
 * Each operand's walk lists at most `walkLimit` entries of each mount it
 * crosses (`WalkBudget`): a walk the mount's `readTree` does not answer takes
 * one `readdir` per directory, which on an API-backed tree is one request per
 * directory. Slack, for instance, exposes a directory per channel per day, so
 * an unbounded walk of a real workspace is tens of thousands of requests.
 * Where a walk ran out is kept, so the answer says it is partial.
 */
export class DuTally {
  // Where a walk ran out, in the order met.
  readonly stopped: string[] = []
  // Paths the walk was refused (a rule denied them below the operand), in
  // the order it met them; the generic reports them after the walks the
  // way GNU names an unreadable directory.
  readonly unreadable: string[] = []
  // Every directory the last walk met, the operand's own included, which is
  // how one no file points at (an empty one, or a refused one) still gets
  // GNU's row. Each walk starts it afresh, so an operand's rows are its own
  // walk's.
  readonly directories: string[] = []
  // Under -L, each link that leads nowhere, with the strerror GNU adds for
  // a chain that loops.
  readonly inaccessible: [string, string | null][] = []
  // Under --time, each entry's time by virtual path; like directories, one
  // operand's walk.
  readonly times = new Map<string, string>()

  // Each path the walks counted, so a later operand counts none of it again,
  // as GNU counts a file once a line (an operand already counted prints
  // nothing); null under -l, and under -L, which counts by the file a link
  // reaches.
  counted: Set<string> | null = null

  // The mount table the limits come from; the --exclude and -X patterns, an
  // entry one matches neither stat'ed nor walked; under --time the clock each
  // entry's time is read from; and whether a file counts its bytes, where
  // otherwise it counts the blocks it holds.
  constructor(
    readonly mounts: MountView | null = null,
    readonly excludes: readonly string[] = [],
    readonly clock: LsTimeKind | null = null,
    readonly apparent = false,
  ) {}

  /** What a file the walk met counts: its bytes for an apparent size, else
   * the blocks it holds, as `stat %b` reports them. Mirrors Python's measure. */
  measure(info: FileStat): number {
    if (this.apparent) return info.size ?? 0
    return (blockCount(info) ?? 0) * BLOCK_UNIT
  }

  /** Whether an earlier operand's walk already counted this one. Mirrors Python's repeated. */
  repeated(path: PathSpec): boolean {
    return this.counted?.has(`/${stripSlash(path.virtual)}`) === true
  }
}

/**
 * Account for an error the walk met at `path`, or rethrow it.
 *
 * Absence counts as zero, because an entry listed a moment ago can be
 * gone by the time the walk reaches it; `isMissingPath` is that set (a
 * stamped ENOENT, or a path outside every mount), with ENOTDIR for one
 * whose directory became a plain file meanwhile. A refusal counts as
 * zero too, but never silently: GNU `du` skips what it cannot read,
 * names it on stderr and exits 1, so the path is recorded here for the
 * generic to report. Everything else -- a 429, a 5xx, an aborted line --
 * says the walk never saw that subtree, and a confidently wrong size is
 * worse than an unknown one, so it surfaces instead of being summed as
 * nothing.
 *
 * Both of the walk's calls come through here, because a refused `stat` is
 * the same fact as a refused `readdir`: a rule denying a path outright
 * refuses before the walk ever learns the entry is a directory. Recording
 * only the `readdir` one left a refused subtree missing from the total
 * with du still exiting 0, which no caller can tell from a small tree.
 * The reported line is `cannot read directory` either way, which is the
 * wording GNU uses once it knows the entry is one; a refused *file* is
 * named by a noun that does not fit it, and being named loudly is still
 * the better half of that trade.
 */
function accountForWalkError(err: unknown, path: PathSpec, tally: DuTally): void {
  if (isEacces(err)) {
    tally.unreadable.push(path.virtual)
    return
  }
  if (!isMissingPath(err) && !isEnotdir(err)) throw err
}

// The walk's readdir and stat, answered from the mount's `readTree` where it
// can. Mirrors Python's `Walk`.
interface Walk {
  readdir: WalkCall<string[]>
  stat: WalkCall<FileStat>
}

function treeOf(
  files: CommandFiles,
  listing: (path: PathSpec) => Promise<string[]>,
  reads: SiblingReads,
): Walk {
  const [readdir, stat] = treeWalk<string[], FileStat>(
    files.readTree,
    listing,
    files.stat,
    files.answers('read_tree'),
    files.signal,
    undefined,
    undefined,
    reads,
  )
  return { readdir, stat }
}

/**
 * What `du -L` follows links by, for one invocation.
 *
 * GNU counts each file once, under the first name its walks meet, across
 * every operand of the line (coreutils 9.7): what one operand reaches is not
 * counted again under another, and an operand already counted prints
 * nothing. A link leading back into its operand's own tree waits for
 * the walk to end, and counts only if the walk never reached the file under
 * the file's own name: mirage's sorted walk prefers that name (where GNU's
 * readdir order may reach the link first), and a directory the walk may not
 * list leaves the link the one name that reaches the file, which GNU then
 * counts it under. Under `-x` a link that leads onto another mount is left out
 * whole, as GNU leaves out what stat(2) places on another device. Under `-l`
 * GNU counts a file each time a name reaches it, its own tree's links and
 * every operand included, and leaves out only a link back to a directory the
 * walk is inside, the loop it would repeat.
 */
class Dereference {
  constructor(
    readonly links: LinkView,
    // The mount boundaries `-x` keeps the walks within, null without `-x`.
    readonly mounts: MountView | null,
    // What the walks counted so far, each as the path it resolves to.
    readonly counted = new Set<string>(),
    // The operand being walked, as the path it resolves to.
    readonly tree = '/',
    // Under `-x`, the mount that operand lies on.
    readonly home: string | null = null,
    // The walk's links into its tree, each with the path it resolves to.
    readonly waiting: [PathSpec, string][] = [],
    // `-l`, which counts a file under every name.
    readonly countLinks = false,
    // Under `-l`, the directories the walk is inside, each as the path it
    // resolves to.
    readonly inside: readonly string[] = [],
  ) {}

  /** This invocation's state, walking one operand. */
  operand(path: PathSpec): Dereference {
    const tree = this.links.resolve(path.virtual)
    const home = this.mounts === null ? null : this.mounts.rootOf(tree)
    return new Dereference(this.links, this.mounts, this.counted, tree, home, [], this.countLinks)
  }

  /** The same walk, inside one more directory, as the path it resolves to. */
  into(real: string): Dereference {
    return new Dereference(
      this.links,
      this.mounts,
      this.counted,
      this.tree,
      this.home,
      this.waiting,
      this.countLinks,
      [...this.inside, real],
    )
  }

  /** The same walk, settling a link into its tree under the link's name. */
  under(link: PathSpec): Dereference {
    return new Dereference(
      this.links,
      this.mounts,
      this.counted,
      link.virtual,
      this.home,
      this.waiting,
      this.countLinks,
      this.inside,
    )
  }

  /** Whether an earlier operand's walk already counted this one. */
  repeated(path: PathSpec): boolean {
    return this.counted.has(this.links.resolve(path.virtual))
  }
}

/**
 * What `du -L` counts an entry as, null when it counts nothing. `info` is the
 * entry's own stat, a link's row for a link; a link it cannot follow is
 * recorded on `tally`.
 */
async function counted(
  follow: Dereference,
  path: PathSpec,
  info: FileStat,
  tally: DuTally,
): Promise<FileStat | null> {
  let real: string
  let target: FileStat | null
  try {
    real = follow.links.resolve(path.virtual)
    target = info.type === FileType.SYMLINK ? await follow.links.targetStat(path.virtual) : info
  } catch (err) {
    if (!isFsError(err)) throw err
    tally.inaccessible.push([path.virtual, fsStrerror(err)])
    return null
  }
  if (target === null) {
    tally.inaccessible.push([path.virtual, null])
    return null
  }
  if (follow.home !== null && follow.mounts?.rootOf(real) !== follow.home) return null
  if (follow.countLinks) return follow.inside.includes(real) ? null : target
  if (info.type === FileType.SYMLINK && underPath(real, follow.tree)) {
    follow.waiting.push([path, real])
    return null
  }
  if (follow.counted.has(real)) return null
  follow.counted.add(real)
  return target
}

async function* duWalk(
  walk: Walk,
  path: PathSpec,
  tally: DuTally,
  scan: WalkBudget,
  entries: [string, number][] | null,
  follow: Dereference | null,
  skip: ((virtual: string) => boolean) | null = null,
): Nested<number> {
  let info
  try {
    info = await walk.stat(path)
  } catch (err) {
    accountForWalkError(err, path, tally)
    return
  }
  if (follow !== null) {
    const row = await counted(follow, path, info, tally)
    if (row === null) return
    info = row
  } else if (tally.counted !== null) {
    const key = `/${stripSlash(path.virtual)}`
    if (tally.counted.has(key)) return
    tally.counted.add(key)
  }
  if (tally.clock !== null) {
    const stamp = timeOf(info, tally.clock)
    if (stamp !== null) tally.times.set(path.virtual, stamp)
  }
  if (info.type !== FileType.DIRECTORY) {
    const size = tally.measure(info)
    if (entries !== null) entries.push([`/${stripSlash(path.virtual)}`, size])
    yield size
    return
  }
  tally.directories.push(path.virtual)
  if (!scan.opens(path.virtual)) return
  if (follow?.countLinks === true) follow = follow.into(follow.links.resolve(path.virtual))
  const limit = scan.listingLimit(path.virtual)
  let children: string[]
  try {
    children = await (limit === null ? walk.readdir(path) : walk.readdir(path, false, limit))
  } catch (err) {
    accountForWalkError(err, path, tally)
    return
  }
  for (const child of children) {
    if (!scan.spend(path.virtual)) break
    if (skip?.(child) === true) continue
    yield duWalk(walk, PathSpec.fromStrPath(child), tally, scan, entries, follow, skip)
  }
}

/**
 * Whether a walked path is one --exclude or -X leaves out, matched as du
 * prints it, under the operand as typed. Mirrors Python's `_skipped`.
 */
function skipped(patterns: readonly string[], operand: PathSpec, virtual: string): boolean {
  return excluded(patterns, respellOne(virtual, operand.virtual, operand.rawPath))
}

/**
 * Walk one operand, then count each link into its tree whose file the walk
 * never reached under the file's own name. `entries` collects each file's
 * size under its name, null for a total alone. Mirrors Python's
 * _walk_operand.
 */
async function walkOperand(
  walk: Walk,
  tally: DuTally,
  follow: Dereference | null,
  path: PathSpec,
  entries: [string, number][] | null,
): Promise<number> {
  tally.directories.length = 0
  tally.times.clear()
  const scan = new WalkBudget(path, tally.mounts)
  const state = follow === null ? null : follow.operand(path)
  const skip =
    tally.excludes.length === 0
      ? null
      : (virtual: string): boolean => skipped(tally.excludes, path, virtual)
  let total = 0
  const operand = duWalk(walk, path, tally, scan, entries, state, skip)
  for await (const size of depthFirst(operand)) total += size
  if (state !== null) {
    for (const [link, real] of state.waiting) {
      if (state.counted.has(real)) continue
      const linked = duWalk(walk, link, tally, scan, entries, state.under(link), skip)
      for await (const size of depthFirst(linked)) total += size
    }
  }
  for (const line of scan.stopped) {
    if (!tally.stopped.includes(line)) tally.stopped.push(line)
  }
  return total
}

export function walkSize(
  walk: Walk,
  tally: DuTally,
  follow: Dereference | null,
  path: PathSpec,
): Promise<number> {
  return walkOperand(walk, tally, follow, path, null)
}

export async function walkEntries(
  walk: Walk,
  tally: DuTally,
  follow: Dereference | null,
  path: PathSpec,
): Promise<DuEntries> {
  const entries: [string, number][] = []
  const total = await walkOperand(walk, tally, follow, path, entries)
  entries.sort((a, b) => compareCodePoints(a[0], b[0]))
  return [entries, total]
}

function metadataFields(flags: FlagView): MetadataFields {
  // Block counts fall back to size on stores without allocation data.
  let fields = MetadataFields.BASIC | MetadataFields.SIZE
  if (!(flags.asBool('bytes') || flags.asBool('apparent_size'))) fields |= MetadataFields.BLOCKS
  // readFlags needs this binding to read -X files before it resolves
  // --time aliases. Include both clocks timeOf can consult for a word.
  const when = flags.raw('time')
  if (when !== undefined && when !== false) {
    fields |= MetadataFields.MODIFIED
    if (when !== true) fields |= MetadataFields.ATIME
  }
  return fields
}

const du: CommandFn = async (_client, paths, _texts, ctx) => {
  const flags = new FlagView(ctx.flags, specOf('du'))
  const files = commandFiles(ctx, paths, { metadataFields: metadataFields(flags) })
  const parsed = await readFlags(ctx, stdinStream(files.read, ctx.stdin))
  if (parsed instanceof IOResult) return [new Uint8Array(), parsed]
  const tally = new DuTally(
    mountsOf(ctx) ?? null,
    parsed.excludes ?? [],
    parsed.time ?? null,
    parsed.apparent === true,
  )
  // Kept on one filesystem, a listing leaves out the roots of the mounts
  // below it, which the walk must neither list nor stat. Those names would
  // count toward a cut listing the walk then finds short, so such a listing
  // is never cut.
  const bound = flags.asBool('one_file_system') ? mountView(ctx.vfs) : undefined
  const listing =
    bound === undefined
      ? files.readdir
      : async (path: PathSpec, nofollow?: boolean): Promise<string[]> => {
          const owner = bound.rootOf(path.virtual)
          return (await files.readdir(path, nofollow)).filter(
            (e) => bound.rootOf(rstripSlash(e)) === owner,
          )
        }
  const links = linksOf(ctx)
  const follow =
    links !== undefined &&
    flags.typedOrder('dereference', 'no_dereference', 'dereference_args', 'H').at(-1) ===
      'dereference'
      ? new Dereference(
          links,
          flags.asBool('one_file_system') ? (mountsOf(ctx) ?? null) : null,
          new Set(),
          '/',
          null,
          [],
          flags.asBool('count_links'),
        )
      : null
  if (follow === null && !flags.asBool('count_links')) tally.counted = new Set()
  const mounts = mountsOf(ctx)
  const whole = files.answers('read_tree')
  // A walk that may pass over a folder, or enters one through a link, asks for
  // each as it opens it.
  const opensAll = whole || !(follow !== null || tally.excludes.length > 0 || bound !== undefined)
  const { signal } = files
  const first = new FirstRead(files.readTree, mounts, { whole, budgeted: true, signal })
  const reads = new SiblingReads(
    opensAll && !paths.some((path) => listsLocally(mounts, path))
      ? mounts?.concurrentReads
      : undefined,
    { whole, first, signal },
  )
  const computeSize: ComputeSize = (p) => walkSize(treeOf(files, listing, reads), tally, follow, p)
  const computeEntries: ComputeEntries = (p) =>
    walkEntries(treeOf(files, listing, reads), tally, follow, p)

  try {
    return await duGeneric(
      parsed,
      paths,
      ctx,
      files.resolveGlob,
      files.stat,
      computeSize,
      computeEntries,
      () => tally.stopped,
      () => tally.unreadable,
      () => tally.directories,
      () => tally.inaccessible,
      follow === null ? (p) => tally.repeated(p) : (p) => follow.repeated(p),
      () => tally.times,
      reads,
    )
  } finally {
    await reads.close()
  }
}

export const BUILDER: GenericCommand = {
  name: 'du',
  facts: facts,
  fn: du,
}

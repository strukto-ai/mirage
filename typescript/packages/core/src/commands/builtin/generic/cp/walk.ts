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

import { rstripSlash } from '../../../../stdlib/str.ts'
import { type PathSpec, type ReaddirFn, type StatFn, FileType } from '../../../../types.ts'
import type { LinkView, MountRoot } from '../../../../view/types.ts'
import { CycleError } from '../../../../utils/errors.ts'
import { isEacces, fsStrerror } from '../../../../errors/fs.ts'
import { descendantPath } from '../../utils/paths.ts'
import { sourceKind } from './operands.ts'
import { ConcurrencyLimiter } from '../../../../concurrency/limiter.ts'
import { WALK_ROWS } from '../../../../workspace/planner/constants.ts'
import { getLogger } from '../../../../utils/log.ts'

const logger = getLogger('mirage.commands.builtin.generic.cp.walk')

// Whether `path` is `root` or below it. Mirrors Python's within.
export function within(path: string, root: string): boolean {
  const base = rstripSlash(root)
  return rstripSlash(path) === base || path.startsWith(`${base}/`)
}

// The sources no copy on the line can change: none is, or is inside, a path a
// copy makes, by its name, by what links lead to or by the store that holds
// it, nor spelled through one (`dotted`). Then those among them whose tree no
// copy can change either: none holds such a path, and no link below one leads a
// copy elsewhere. One named twice counts once. Mirrors Python's apart_sources.
export function apartSources(
  pairs: readonly (readonly [PathSpec, PathSpec])[],
  links: LinkView | undefined,
  keyOf: (path: PathSpec) => string,
): [PathSpec[], PathSpec[]] {
  const named = (path: PathSpec): string[] => {
    let real = path.virtual
    try {
      real = links?.resolve(real) ?? real
    } catch (err) {
      if (!(err instanceof CycleError)) throw err
    }
    return [path.virtual, real, keyOf(path)].map((name) => rstripSlash(name))
  }
  const made = new Set(pairs.flatMap(([, target]) => named(target)))
  const above = (name: string): string => name.slice(0, Math.max(0, name.lastIndexOf('/')))
  const holding = new Set(made)
  for (let name of made)
    while (name !== '') {
      name = above(name)
      holding.add(name)
    }
  const elsewhere =
    links !== undefined && pairs.some(([, target]) => links.subtree(target.virtual).length > 0)
  const apart = (path: PathSpec): boolean =>
    named(path).every((name) => {
      let at = name
      while (!made.has(at)) {
        // The root, which every path is inside, is the empty name.
        if (at === '') return true
        at = above(at)
      }
      return false
    })
  const kept = pairs
    .map(([src]) => src)
    .filter((src) => src.walkError === null && src.dotted === null && apart(src))
  const whole = new Map<string, PathSpec>()
  for (const src of kept)
    if (!elsewhere && !whole.has(src.virtual) && !named(src).some((name) => holding.has(name)))
      whole.set(src.virtual, src)
  return [kept, [...whole.values()]]
}

// List a tree as {path, kind} pairs, parents before children. The kind is
// captured while the tree is intact so a caller that deletes as it goes (mv)
// never re-stats a path whose virtual parent has since vanished, and a copy
// knows a FIFO from a file without opening it. Mirrors the Python cp `walk`;
// used only by the primitive (no native copy) path. A folder a backend lists
// with a trailing slash (box, dropbox, gdrive) is walked without it. A
// directory the session may not open, or an entry it may not stat (a rule
// refused it below the operand), is GNU's `cannot access` / `cannot stat`
// line when `errors` is given and the walk goes on without its contents;
// with no channel the refusal propagates rather than leave a silent gap.
// `concurrentReads` is how many folders the mount serving a path lists at
// once; left off, one. `kind` is what the caller found the root to be; left
// off, it is stat'ed here.
export async function walk(
  readdir: ReaddirFn,
  stat: StatFn,
  root: PathSpec,
  cmdName = 'cp',
  errors?: string[],
  links?: LinkView,
  concurrentReads?: (path: string) => number,
  kind?: FileType,
): Promise<{ path: string; kind: FileType }[]> {
  const found = kind ?? (await stat(root)).type
  if (found !== FileType.DIRECTORY) return [{ path: root.virtual, kind: found }]
  const entries: { path: string; kind: FileType }[] = [
    { path: root.virtual, kind: FileType.DIRECTORY },
  ]
  // An array iterator reaches what is pushed while it runs: the walk's queue.
  const queue: PathSpec[] = [root]
  const width = concurrentReads ?? (() => 1)
  let answers: Promise<string[]>[] = []
  for (const [at, directory] of queue.entries()) {
    if (answers.length === 0) {
      const batch: PathSpec[] = []
      let next: PathSpec | undefined = directory
      // Each folder's own mount says how many it may go out with.
      while (next !== undefined && batch.length < Math.floor(width(next.virtual))) {
        batch.push(next)
        next = queue[at + batch.length]
      }
      answers = batch.map((each) => readdir(each))
      // A walk that ends on one leaves the later ones to settle unread.
      void Promise.allSettled(answers)
    }
    let children: string[] | undefined
    try {
      children = await answers.shift()
    } catch (err) {
      if (errors === undefined || !isEacces(err)) throw err
      errors.push(`${cmdName}: cannot access '${directory.rawPath}': ${String(fsStrerror(err))}`)
      continue
    }
    for (const listed of children ?? []) {
      const child = rstripSlash(listed)
      const childSpec = descendantPath(root, child)
      if (links?.statAt(childSpec.virtual) != null) continue
      let childInfo
      try {
        childInfo = await stat(childSpec)
      } catch (err) {
        if (errors === undefined || !isEacces(err)) throw err
        errors.push(`${cmdName}: cannot stat '${childSpec.rawPath}': ${String(fsStrerror(err))}`)
        continue
      }
      entries.push({ path: child, kind: childInfo.type })
      if (childInfo.type === FileType.DIRECTORY) queue.push(childSpec)
    }
  }
  return entries
}

/**
 * The trees a copy goes through file by file, each walked as the copy comes to
 * it, beside the next of those no copy on the line can change (`ahead`, in line
 * order). One is walked ahead, then twice as many each time, up to how many
 * listings their mount reads at once (`concurrentReads`; undefined walks none
 * ahead), and one again past a tree of `WALK_ROWS` entries, so few are held at
 * a time.
 *
 * A source that fails ahead of its turn is asked again on it, where the
 * failure is the copy's to report.
 *
 * `walker` gives the listing and the stat of one walk, a pair for each; `look`
 * stats a source, following it; `guard` lets a source's mount refuse its tree;
 * a walk skips the namespace's `links`; and `rootOf` is the mount serving a
 * path, undefined where one serves every source. Mirrors Python's
 * `SourceTrees`.
 */
export class SourceTrees {
  private readonly kinds = new Map<PathSpec, Awaited<ReturnType<typeof sourceKind>>>()
  private readonly walked = new Map<PathSpec, [{ path: string; kind: FileType }[], string[]]>()
  private readonly named = new Set<PathSpec>()
  private readonly at: ReadonlyMap<PathSpec, number>
  private room = 1

  constructor(
    private readonly walker: () => readonly [ReaddirFn, StatFn],
    private readonly look: StatFn,
    private readonly guard: (src: PathSpec, directory: boolean) => Promise<void>,
    private readonly links: LinkView | undefined,
    private readonly ahead: readonly PathSpec[],
    private readonly concurrentReads: ((path: string) => number) | undefined,
    private readonly rootOf: MountRoot | undefined,
  ) {
    this.at = new Map(ahead.map((src, at) => [src, at]))
  }

  /** What a source is (`sourceKind`), or why it is nothing. */
  async kind(src: PathSpec): ReturnType<typeof sourceKind> {
    const known = this.kinds.get(src)
    this.kinds.delete(src)
    return known ?? sourceKind(this.look, src)
  }

  /**
   * Let a source's mount refuse its tree before the copy touches the
   * destination. One no copy on the line can change is walked at once, beside
   * the next of them, which a refusal stops.
   */
  async admit(src: PathSpec, kind: FileType | null): Promise<void> {
    if (this.walked.has(src)) return
    const batch = this.after(src)
    if (batch.length === 0) return this.guard(src, kind === FileType.DIRECTORY)
    const limiter = new ConcurrencyLimiter(Math.floor(this.concurrentReads?.(src.virtual) ?? 1))
    const stop = new AbortController()
    const early = batch.map((each) => this.early(each, limiter, stop.signal))
    try {
      await this.walkAdmitted(src, kind, limiter)
    } catch (err) {
      stop.abort()
      throw err
    }
    await Promise.all(early)
    const large = [src, ...batch].some(
      (each) => (this.walked.get(each)?.[0].length ?? 0) >= WALK_ROWS,
    )
    this.room = large ? 1 : 2 * this.room
  }

  /**
   * An admitted source's tree (`walk`), and the files of the trees walked ahead
   * with it, in the order the copy reads them; null for one whose own files an
   * earlier source's answer named.
   */
  async entries(
    src: PathSpec,
    kind: FileType | null,
    errors: string[],
  ): Promise<[{ path: string; kind: FileType }[], PathSpec[] | null]> {
    const held = this.walked.get(src)
    this.walked.delete(src)
    const tree = held?.[0] ?? (await this.walk(src, kind, errors))
    for (const error of held?.[1] ?? []) errors.push(error)
    if (this.named.has(src)) return [tree, null]
    const place = (each: PathSpec): number => this.at.get(each) ?? 0
    const after = [...this.walked]
      .filter(([each]) => !this.named.has(each))
      .sort(([a], [b]) => place(a) - place(b))
    const files: PathSpec[] = []
    for (const [each, [entries]] of after) {
      this.named.add(each)
      for (const file of filesOf(each, entries)) files.push(file)
    }
    return [tree, files]
  }

  /** The sources walked ahead with this one, all on its mount. */
  private after(src: PathSpec): readonly PathSpec[] {
    const at = this.at.get(src)
    if (at === undefined || this.concurrentReads === undefined) return []
    const most = Math.min(this.room, Math.floor(this.concurrentReads(src.virtual)) - 1)
    const batch = this.ahead.slice(at + 1, at + 1 + Math.max(0, most))
    const { rootOf } = this
    if (rootOf === undefined) return batch
    const root = rootOf(src.virtual)
    const other = batch.findIndex((each) => rootOf(each.virtual) !== root)
    return other < 0 ? batch : batch.slice(0, other)
  }

  /** One source's tree, listed under `limiter` beside the walks it runs with,
   * no further once `stop` has fired. */
  private walk(
    src: PathSpec,
    kind: FileType | null,
    errors: string[],
    limiter?: ConcurrencyLimiter,
    stop?: AbortSignal,
  ): Promise<{ path: string; kind: FileType }[]> {
    const [readdir, stat] = this.walker()
    const listed: ReaddirFn = async (path) => {
      const release = await limiter?.acquire()
      try {
        stop?.throwIfAborted()
        return await readdir(path)
      } finally {
        release?.()
      }
    }
    return walk(
      listed,
      (path) => {
        stop?.throwIfAborted()
        return stat(path)
      },
      src,
      'cp',
      errors,
      this.links,
      this.concurrentReads,
      kind ?? undefined,
    )
  }

  /** Hold a source's tree, once its mount has let it be walked. */
  private async walkAdmitted(
    src: PathSpec,
    kind: FileType | null,
    limiter: ConcurrencyLimiter,
    stop?: AbortSignal,
  ): Promise<void> {
    await this.guard(src, kind === FileType.DIRECTORY)
    stop?.throwIfAborted()
    const errors: string[] = []
    const tree = await this.walk(src, kind, errors, limiter, stop)
    this.walked.set(src, [tree, errors])
  }

  /** Walk a source ahead of its turn, where it is a tree. */
  private async early(
    src: PathSpec,
    limiter: ConcurrencyLimiter,
    stop: AbortSignal,
  ): Promise<void> {
    try {
      const found = await this.kind(src)
      this.kinds.set(src, found)
      stop.throwIfAborted()
      if (found.kind === FileType.DIRECTORY) await this.walkAdmitted(src, found.kind, limiter, stop)
    } catch (err) {
      logger.debug?.(`${src.virtual} is not walked ahead: ${String(err)}`)
    }
  }
}

/** The files among a walked tree's entries, in the order they are copied.
 * Mirrors Python's files_of. */
export function filesOf(
  root: PathSpec,
  entries: readonly { path: string; kind: FileType }[],
): PathSpec[] {
  return entries
    .filter(({ kind }) => kind !== FileType.DIRECTORY)
    .map(({ path }) => descendantPath(root, path))
}

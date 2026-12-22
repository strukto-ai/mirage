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

import { activeCacheManager } from '../../cache/context.ts'
import { isEntryError } from '../../errors/classify.ts'
import { isEacces, isEnoent, isEnotdir } from '../../errors/fs.ts'
import { closeQuietly } from '../../io/stream.ts'
import { YieldBudget } from '../../io/yield_budget.ts'
import { FileType, PathSpec, type FileStat } from '../../types.ts'
import { rstripSlash, stripSlash } from '../../utils/slash.ts'
import { compareCodePoints } from '../../utils/sort.ts'
import { inMtimeWindow } from '../../utils/dates.ts'
import { DIR_SIZE } from '../../utils/stat_view.ts'
import { followedStat } from '../../view/namespace_view.ts'
import type { LinkView } from '../../view/types.ts'
import {
  bindTree,
  verdict,
  argsToTree,
  primeRegexes,
  printfKind,
  quitFired,
  treeHas,
  treeHasAction,
  treeHasEmpty,
  treeHasTime,
  treeReadsLink,
  treeReadsStat,
  timeTestsFailing,
} from './find_eval.ts'
import { type FindArgs, type FindEntry, type PredNode, type PrintfKind } from './types.ts'
import { getLogger } from '../../utils/log.ts'
import { walkKey } from '../object_store/fs/readdir.ts'

const logger = getLogger('mirage.core.generic.find')

export interface WalkFindDeps {
  readdir: (
    spec: PathSpec,
    nofollow?: boolean,
    limit?: number,
    remainingDepth?: number,
  ) => Promise<string[]>
  stat: (spec: PathSpec) => Promise<FileStat>
  // The table's stat and readdir see the namespace's links, so a link is an
  // entry like any other, kind `l`. Under -L (`follow`, the links it follows)
  // an entry is what it leads to instead: a link to a directory is walked, a
  // dangling one stays `l` (GNU reports the link when its target cannot be
  // statted), one whose chain loops is an error, and a directory reached
  // again lands in `loops` with the one above it that it repeats, neither a
  // row nor entered.
  follow?: LinkView | null
  loops?: [string, string][]
  // Where a directory the walk could not open (a rule refused it at the
  // guarded readdir) is recorded, as its virtual path: GNU names it and
  // walks on, so a caller that collects those gets the path and the walk
  // continues; one that does not is not left with a silent gap in its
  // listing, the refusal propagates.
  unreadable?: string[]
  // Where an entry the walk could not stat is recorded, with its error, in
  // walk order: GNU's find names it and carries on, and the entry stays in
  // the walk unclassified, a leaf, as a missing one already does, that
  // fails every test only its stat could answer. It is never statted
  // again. A caller that does not collect them gets the failure
  // propagated instead.
  unstatted?: Map<string, unknown>
  // -xdev's test of a directory's virtual path: one it fails is an entry
  // still, and -empty still reads it, but the walk does not descend.
  enters?: (virtual: string) => boolean
  // The walk's own listing of a directory through the readdir it is handed,
  // where the caller bounds it; absent lists with `readdir`.
  listing?: (readdir: WalkFindDeps['readdir'], spec: PathSpec, depth: number) => Promise<string[]>
  // The namespace's links whether or not the walk follows them, which
  // -xtype reads past.
  links?: LinkView | null
  // Receives the entry a -quit was reached on; the walk evaluates nothing
  // after it.
  stopped?: string[]
  // Receives, for each entry an action reached, the places of the actions
  // it reached, in order.
  reached?: Map<string, readonly number[]>
  // The start point's stat when the caller has it, which is how a directory
  // only a mount below it makes still reports itself; absent stats it.
  root?: FileStat | null
  // The names a directory holds as a streamed subtree read hands them on
  // (`TreeCursor.children`), in name order, so a walk that stops early
  // lists no further; absent lists each directory whole first.
  walked?: (directory: string) => AsyncIterable<string>
}

export function modifiedTs(modified: string | null): number | null {
  // Naive timestamps are UTC, mirroring the Python implementation.
  if (modified === null || modified === '') return null
  const hasTz = /(?:Z|[+-]\d{2}:?\d{2})$/.test(modified)
  const iso = hasTz ? modified : modified.includes(':') ? `${modified}Z` : `${modified}T00:00:00Z`
  const ts = Date.parse(iso) / 1000
  return Number.isNaN(ts) ? null : ts
}

async function statEntry(deps: WalkFindDeps, path: string): Promise<FileStat | null> {
  const spec = new PathSpec({
    virtual: path,
    directory: path,
    resolved: false,
    vfsPath: stripSlash(path),
  })
  if (deps.unstatted?.has(path) === true) return null
  try {
    const row = await deps.stat(spec)
    const size =
      row.type === FileType.FILE && row.size === null
        ? (await activeCacheManager()?.cachedSizes([spec]))?.[0]
        : null
    return size == null ? row : row.with({ size })
  } catch (err) {
    // Missing entries resolve to null. Any other failure does too when the
    // caller collects it; otherwise it (a rate limit, an auth failure)
    // propagates.
    if (isEnoent(err)) return null
    if (deps.unstatted === undefined || !isEntryError(err)) throw err
    deps.unstatted.set(path, err)
    return null
  }
}

async function isEmptyEntry(
  deps: WalkFindDeps,
  path: string,
  isDir: boolean,
  known: FileStat | null,
): Promise<boolean> {
  if (isDir) {
    const spec = new PathSpec({
      virtual: path,
      directory: path,
      resolved: false,
      vfsPath: stripSlash(path),
    })
    try {
      return (await deps.readdir(spec)).length === 0
    } catch (err) {
      if (isEnoent(err)) return false
      if (isEacces(err) && deps.unreadable !== undefined) {
        if (!deps.unreadable.includes(path)) deps.unreadable.push(path)
        return false
      }
      throw err
    }
  }
  const st = known ?? (await statEntry(deps, path))
  return st !== null && st.type === FileType.FILE && st.size === 0
}

/**
 * One streamed subtree read (`walkTree`), taken in the walk's order: a
 * directory the walk enters hands on the names it holds as the walk asks for
 * them, and what lies under a directory the walk left unentered (a `-prune`)
 * is passed over. `root` is the walked directory's virtual path; `batches` the
 * read, keyed below it, in a walk's order. Mirrors Python's `TreeCursor`.
 */
export class TreeCursor {
  private readonly root: string
  private readonly iterator: AsyncIterator<[string, FileStat][]>
  private pending: readonly [string, FileStat][] = []
  private at = 0
  private readonly rows = new Map<string, FileStat>()
  private done = false
  private readonly budget: YieldBudget
  /**
   * The read has handed on nothing below the directory `levels` last listed on
   * its own, so a reader may take that one whole.
   */
  unreached = false

  /**
   * Each row the cursor takes, passed over or not, spends a yield budget under
   * `signal`, so a long read answered from stored rows lets other work and a
   * cancellation in.
   */
  constructor(root: string, batches: AsyncIterable<[string, FileStat][]>, signal?: AbortSignal) {
    this.root = rstripSlash(root)
    this.iterator = batches[Symbol.asyncIterator]()
    this.budget = new YieldBudget(signal)
  }

  private async head(): Promise<[string, FileStat] | undefined> {
    while (this.at >= this.pending.length && !this.done) {
      const step = await this.iterator.next()
      if (step.done === true) this.done = true
      else {
        this.pending = step.value
        this.at = 0
      }
    }
    return this.pending[this.at]
  }

  /**
   * The names `directory` holds, each its virtual path and a directory's with
   * a trailing slash, in name order, as the read reaches them.
   */
  async *children(directory: string): AsyncGenerator<string> {
    const below = rstripSlash(directory)
    const prefix = below === this.root ? '' : `${below.slice(this.root.length + 1)}/`
    for (let head = await this.head(); head !== undefined; head = await this.head()) {
      await this.budget.run()
      const [rel, row] = head
      if (rel === '') {
        this.at += 1
        continue
      }
      if (!rel.startsWith(prefix)) return
      this.at += 1
      if (rel.includes('/', prefix.length)) continue
      const path = `${this.root}/${rel}`
      if (row.type === FileType.DIRECTORY) {
        yield `${path}/`
      } else {
        this.rows.set(path, row)
        yield path
      }
    }
  }

  /** `fallback`, answering first for a file the read handed on. */
  stat(fallback: (spec: PathSpec) => Promise<FileStat>): (spec: PathSpec) => Promise<FileStat> {
    return async (spec) => {
      const row = this.rows.get(spec.virtual)
      if (row === undefined) return fallback(spec)
      this.rows.delete(spec.virtual)
      return row
    }
  }

  /**
   * Give a capped walk complete sibling lists before it descends. Take no
   * further batch once `lookahead` descendants wait beyond the current listing.
   * If more separate two siblings, list just their parent, and keep the
   * descendants and the stream for the next level.
   */
  levels(
    fallback: WalkFindDeps['readdir'],
    lookahead: number,
    markDirs = true,
  ): WalkFindDeps['readdir'] {
    const waiting = new Map<string, [string, FileStat][]>()
    let held = 0
    let failed = false
    return async (path, nofollow, limit) => {
      if (failed) return fallback(path, nofollow, limit)
      const folder = rstripSlash(path.virtual).slice(this.root.length + 1)
      const prefix = folder === '' ? '' : folder + '/'
      const rows = waiting.get(folder) ?? []
      waiting.delete(folder)
      held -= rows.length
      let overflow = false
      try {
        while (limit === undefined || rows.length < limit) {
          if (this.at >= this.pending.length && held >= lookahead) {
            overflow = true
            break
          }
          const head = this.pending[this.at] ?? (await this.head())
          if (head === undefined) break
          const pause = this.budget.run()
          if (pause !== undefined) await pause
          const [rel] = head
          if (rel === '' || !rel.startsWith(prefix)) {
            if (rel !== '' && compareCodePoints(walkKey(rel), walkKey(prefix)) > 0) break
            this.at++
            continue
          }
          const parent = rel.substring(0, rel.lastIndexOf('/'))
          if (parent === folder) rows.push(head)
          else {
            let children = waiting.get(parent)
            if (children === undefined) {
              children = []
              waiting.set(parent, children)
            }
            children.push(head)
            held++
          }
          this.at++
        }
      } catch (err) {
        if (
          !isEacces(err) &&
          !isEnoent(err) &&
          !isEnotdir(err) &&
          (err as { code?: unknown }).code !== 'ENOTSUP'
        )
          throw err
        logger.debug?.(`find: streamed listing of ${path.virtual} failed: ${String(err)}`)
        failed = true
        waiting.clear()
      }
      if (overflow || failed) {
        this.unreached = failed || rows.length === 0
        return fallback(path, nofollow, limit)
      }
      return rows.map(([rel, row]) => {
        const name = `${this.root}/${rel}`
        if (markDirs && row.type === FileType.DIRECTORY) return name + '/'
        this.rows.set(name, row)
        return name
      })
    }
  }

  /** Let go of the read, listing no further. */
  async close(): Promise<void> {
    await closeQuietly(this.iterator)
  }
}

/** `names` handed on one at a time. Mirrors Python's `_each`. */
function each(names: readonly string[]): AsyncIterator<string> {
  const left = names[Symbol.iterator]()
  return { next: () => Promise.resolve(left.next()) }
}

// The most rows a walk hands over at once, about the 4 KiB findutils writes to
// a pipe at a time.
export const RUN_ROWS = 128

/**
 * Walk readdir/stat under one start point, yielding the entries the
 * expression keeps as the walk reaches them, a run at a time. A run ends
 * before the walk lists a directory, which can take a while and which a reader
 * that stops never needs, once it is as long as `RUN_ROWS`, and where the walk
 * met a failure, so what it collects or throws comes after the rows before it.
 * A directory's entries are visited in name order, where findutils takes them
 * in the order the directory lists them, so the rows come in a tree walk's
 * order: a directory, then what it holds, or under -depth what it holds, then
 * the directory. Each entry is judged once, when it is reached: a -prune keeps
 * the walk out of the directory it holds for, a -quit ends the walk, and a
 * reader that stops reading stops the walk with it.
 */
export async function* walkFind(
  path: PathSpec,
  found: WalkFindDeps,
  options: FindArgs = {},
): AsyncGenerator<string[]> {
  const links = found.follow
  // The last directory read and its names: -empty and the walk each read a
  // directory, and whichever comes second takes what the first read.
  let held: [string, string[]] | null = null
  const deps: WalkFindDeps = {
    ...found,
    readdir: async (spec, nofollow, limit, remainingDepth) => {
      if (held !== null && held[0] === spec.virtual) return held[1]
      const names = await found.readdir(spec, nofollow, limit, remainingDepth)
      held = [spec.virtual, names]
      return names
    },
    stat: (spec) => followedStat((p: PathSpec) => found.stat(p), links, spec),
  }
  // GNU lists the search root itself at depth 0 (even for the mount
  // root), so `-maxdepth 0` prints just the root and `-name` can match
  // the root's own basename.
  const rootPath = path.virtual !== '/' ? rstripSlash(path.virtual) : '/'
  const tree = bindTree(argsToTree(options), '', path.virtual, path.rawPath)
  const quits = treeHas(tree, ['quit'])
  const regexes = treeHas(tree, ['regex'])
  const needEmpty = treeHasEmpty(tree)
  const acts = treeHasAction(tree)
  const needSize = options.minSize != null || options.maxSize != null
  const windowed = options.mtimeMin != null || options.mtimeMax != null
  const needMtime = windowed || treeHasTime(tree)
  const needStat = needMtime || treeReadsStat(tree)
  const needLink = treeReadsLink(tree)
  const failing = timeTestsFailing(tree)
  // Set once a -quit is reached; the walk judges nothing after it.
  let quit = false
  const quitted = (): boolean => quit
  // The directory a -prune keeps the walk out of: the one just judged, which
  // the walk enters next if at all.
  let pruned: string | null = null
  const judge = async (
    p: string,
    kind: PrintfKind,
    depth: number,
    known: FileStat | null,
  ): Promise<boolean> => {
    const isDir = kind === 'd'
    const isEmpty = needEmpty ? await isEmptyEntry(deps, p, isDir, known) : null
    // With a time test in the tree the stat comes first, so the entry answers
    // the test itself; the stat that -size alone needs waits for the entries
    // the tree kept.
    let st: FileStat | null = null
    let mtime: number | null = null
    if (needStat) {
      st = known ?? (await statEntry(deps, p))
      if (st === null && windowed) return false
      // A failed stat leaves the time unknown, which fails every time test,
      // so another -o arm (-name) can still match the entry.
      mtime = st !== null ? modifiedTs(st.modified) : null
    }
    const [xkind, target] = needLink
      ? await otherSide(links ?? null, found.links ?? null, p, kind)
      : [null, null]
    if (regexes) await primeRegexes(tree, [p])
    const entry: FindEntry = {
      key: p,
      name: p.split('/').pop() ?? '',
      kind,
      depth,
      isEmpty,
      mtime,
      stat: st,
      xkind,
      target,
    }
    const judged = needMtime && mtime === null ? failing : tree
    const reached: number[] = []
    const [kept, prunes] = verdict(entry, judged, options.minDepth, acts, reached)
    if (reached.length > 0) found.reached?.set(p, reached)
    if (prunes) pruned = p
    if (quits && quitFired(judged)) {
      quit = true
      found.stopped?.push(p)
      return kept
    }
    if (!kept) return false
    if (needSize && !isDir && st === null) {
      st = known ?? (await statEntry(deps, p))
      if (st === null) return false
    }
    if (needSize && !sized(options, isDir ? DIR_SIZE : (st?.size ?? 0))) return false
    return st === null || inMtimeWindow(modifiedTs(st.modified), options.mtimeMin, options.mtimeMax)
  }
  // The names a directory the walk enters holds, in name order.
  const entries = async (p: string, depth: number): Promise<string[]> => {
    if (
      (options.maxDepth != null && depth >= options.maxDepth) ||
      (deps.enters !== undefined && !deps.enters(p)) ||
      p === pruned
    )
      return []
    const spec = new PathSpec({ virtual: p, directory: p, resolved: false, vfsPath: stripSlash(p) })
    let children: string[]
    try {
      children = await (deps.listing === undefined
        ? deps.readdir(spec)
        : deps.listing(deps.readdir, spec, depth))
    } catch (err) {
      if (isEnoent(err)) {
        // Only vanished dirs are skipped; API errors (rate limit, auth)
        // propagate.
        logger.debug?.(`find: ${p} vanished before its listing: ${String(err)}`)
        return []
      }
      if (isEacces(err) && deps.unreadable !== undefined) {
        if (!deps.unreadable.includes(p)) deps.unreadable.push(p)
        return []
      }
      throw err
    }
    return [...children].sort((a, b) => compareCodePoints(rstripSlash(a), rstripSlash(b)))
  }
  // The streamed read failed as a listing fails (refused, gone): the rest of
  // the walk lists folder by folder, where such a failure is named for the
  // directory it met and the walk goes on.
  let gaveUp = false
  // Read through a call: a directory's read may set it while another waits.
  const givenUp = (): boolean => gaveUp
  // A directory's names as the streamed read hands them on, then, once that
  // read has failed, the rest of them listed (`entries`), without the ones
  // already handed on.
  async function* streamed(p: string, depth: number): AsyncGenerator<string> {
    const seen = new Set<string>()
    const walked = found.walked
    if (!gaveUp && walked !== undefined) {
      const names = walked(p)[Symbol.asyncIterator]()
      try {
        for (let next = await names.next(); next.done !== true; next = await names.next()) {
          seen.add(rstripSlash(next.value))
          yield next.value
        }
        if (!givenUp()) return
      } catch (err) {
        if (!isEnoent(err) && !isEnotdir(err) && !isEacces(err)) throw err
        logger.debug?.(`find: the streamed walk at ${p} failed: ${String(err)}`)
        gaveUp = true
      } finally {
        await closeQuietly(names)
      }
    }
    for (const name of await entries(p, depth)) {
      if (!seen.has(rstripSlash(name))) yield name
    }
  }
  // The names a directory the walk enters holds, in name order: as the
  // streamed read hands them on, or listed whole first.
  const opened = async (p: string, depth: number): Promise<AsyncIterator<string>> => {
    if (found.walked === undefined || gaveUp) return each(await entries(p, depth))
    if (
      (options.maxDepth != null && depth >= options.maxDepth) ||
      (deps.enters !== undefined && !deps.enters(p)) ||
      p === pruned
    )
      return each([])
    return streamed(p, depth)
  }
  const failures = (): number =>
    (found.unreadable?.length ?? 0) + (found.unstatted?.size ?? 0) + (found.loops?.length ?? 0)
  let run: string[] = []
  let told = 0
  let start: FileStat | null = found.root ?? null
  if (start === null) {
    try {
      start = await deps.stat(path)
    } catch (err) {
      if (!isEnoent(err)) throw err
    }
  }
  const chain: readonly (readonly [string, string])[] =
    links != null ? [[rootPath, links.resolve(rootPath)]] : []
  // Each open directory: its path, depth, the -L chain above it, the entries
  // left to visit, whether it is judged itself (a start point that could not
  // be statted reports only what it holds), and its stat when known.
  const frames: {
    path: string
    depth: number
    chain: readonly (readonly [string, string])[]
    left: AsyncIterator<string>
    judged: boolean
    known: FileStat | null
  }[] = []
  // find's depth convention: the search root is depth 0, its children are depth
  // 1. A start point that is not a directory has no children, so readdir on
  // it is either an error the walk would have to swallow (Box answers
  // ENOTDIR) or a wasted round trip everywhere else.
  if (start === null) {
    const left = await opened(rootPath, 0)
    frames.push({ path: rootPath, depth: 0, chain, left, judged: false, known: null })
  } else {
    const kind = printfKind(start)
    const first = options.depthFirst !== true || kind !== 'd'
    if (first && (await judge(rootPath, kind, 0, start))) run.push(rootPath)
    if (kind === 'd' && !quitted()) {
      if (run.length > 0) {
        yield run
        run = []
      }
      const left = await opened(rootPath, 0)
      frames.push({ path: rootPath, depth: 0, chain, left, judged: true, known: start })
    }
  }
  try {
    while (frames.length > 0 && !quitted()) {
      const frame = frames[frames.length - 1]
      if (frame === undefined) break
      const step = await frame.left.next()
      if (step.done === true) {
        frames.pop()
        if (options.depthFirst === true && frame.judged) {
          if (needEmpty && run.length > 0) {
            yield run
            run = []
            told = failures()
          }
          if (await judge(frame.path, 'd', frame.depth, frame.known)) {
            if (failures() !== told || run.length === RUN_ROWS) {
              yield run
              run = []
              told = failures()
            }
            run.push(frame.path)
          }
        }
        continue
      }
      const child = step.value
      // Classification is stat's job (an index lookup right after the readdir
      // that populated it). The one in-band proof is a trailing slash on a cold
      // listing: no backend renders a file with one.
      const trimmed = child.endsWith('/') ? rstripSlash(child) : child
      const found = child.endsWith('/') ? null : await statEntry(deps, trimmed)
      const kind: PrintfKind = child.endsWith('/') ? 'd' : found === null ? 'f' : printfKind(found)
      let inner = frame.chain
      if (kind === 'd' && links != null) {
        // Under -L a directory is the one it resolves to, and one already open
        // above is find's file system loop: never a row, never entered.
        const here = links.resolve(trimmed)
        const ancestor = frame.chain.find(([, real]) => real === here)
        if (ancestor !== undefined) {
          deps.loops?.push([trimmed, ancestor[0]])
          continue
        }
        inner = [...frame.chain, [trimmed, here] as const]
      }
      const depth = frame.depth + 1
      if (needEmpty && kind === 'd' && run.length > 0) {
        yield run
        run = []
        told = failures()
      }
      const first = options.depthFirst !== true || kind !== 'd'
      if (first && (await judge(trimmed, kind, depth, found))) {
        if (failures() !== told || run.length === RUN_ROWS) {
          yield run
          run = []
          told = failures()
        }
        run.push(trimmed)
      }
      if (kind === 'd' && !quitted()) {
        if (run.length > 0) {
          yield run
          run = []
        }
        const left = await opened(trimmed, depth)
        frames.push({ path: trimmed, depth, chain: inner, left, judged: true, known: found })
      }
    }
  } catch (err) {
    if (run.length > 0) yield run
    throw err
  } finally {
    for (const frame of frames) await closeQuietly(frame.left)
  }
  if (run.length > 0) yield run
}

/**
 * Whether a directory is opened by every walk that meets it, which a `-prune`
 * decides, by the directory's virtual path and its row as its parent lists it;
 * null where a test before the `-prune` may read more than those (`-empty`,
 * `-regex`, what a link leads to). Start points that overlap each judge a
 * directory by the name they print it under. Mirrors Python's `folder_test`.
 */
export function folderTest(
  searches: readonly PathSpec[],
  options: FindArgs,
): ((virtual: string, row: FileStat) => boolean) | null {
  const expression = argsToTree(options)
  if (treeHas(expression, ['empty', 'regex']) || treeReadsLink(expression)) return null
  const timed = treeHasTime(expression)
  const trees = new Map<string, { tree: PredNode; failing: PredNode }[]>()
  for (const search of searches) {
    const tree = bindTree(expression, '', search.virtual, search.rawPath)
    const bound = { tree, failing: timeTestsFailing(tree) }
    const root = rstripSlash(search.virtual)
    const held = trees.get(root)
    if (held === undefined) trees.set(root, [bound])
    else held.push(bound)
  }
  return (virtual, row) => {
    let base = rstripSlash(virtual)
    const key = base || '/'
    const name = base.slice(base.lastIndexOf('/') + 1)
    const mtime = modifiedTs(row.modified)
    for (let depth = 0; ; depth++) {
      for (const { tree, failing } of trees.get(base) ?? []) {
        const entry: FindEntry = {
          key,
          name,
          kind: 'd',
          depth,
          isEmpty: null,
          mtime,
          stat: row,
          xkind: null,
          target: null,
        }
        if (verdict(entry, timed && mtime === null ? failing : tree, options.minDepth)[1])
          return false
      }
      if (base === '') return true
      base = base.slice(0, base.lastIndexOf('/'))
    }
  }
}

/**
 * The reference's `-depth` order over sorted siblings: a directory's contents, each
 * sorted, then the directory. The final component is flagged so a path
 * sorts after its descendants, whose entry at that depth carries the same
 * name unflagged. A start point spelled with a trailing slash prints as
 * `d/` while its descendants print as `d/a`, so the slash is dropped
 * before splitting: kept, it would leave an empty final component that
 * sorts the directory ahead of everything under it, which is the one
 * order `-delete` cannot remove a tree in.
 */
export function depthFirstOrder(a: string, b: string): number {
  const pa = rstripSlash(a).split('/')
  const pb = rstripSlash(b).split('/')
  const n = Math.min(pa.length, pb.length)
  for (let i = 0; i < n; i++) {
    const byName = compareCodePoints(pa[i] ?? '', pb[i] ?? '')
    if (byName !== 0) return byName
    const fa = i === pa.length - 1 ? 1 : 0
    const fb = i === pb.length - 1 ? 1 : 0
    if (fa !== fb) return fa - fb
  }
  return pa.length - pb.length
}

// Whether a size falls inside -size's window.
function sized(options: FindArgs, size: number): boolean {
  return !(
    (options.minSize != null && size < options.minSize) ||
    (options.maxSize != null && size > options.maxSize)
  )
}

// -xtype's kind for one entry and the stat of what a live link the walk keeps
// leads to: such a link is what it leads to (`l` when it leads nowhere), a
// link the walk followed is `l`, and anything else is its own kind.
async function otherSide(
  follow: LinkView | null,
  links: LinkView | null,
  path: string,
  kind: string,
): Promise<[string, FileStat | null]> {
  const view = follow ?? links
  if (view === null) return [kind, null]
  if (follow !== null) return [view.statAt(path) !== null ? 'l' : kind, null]
  if (kind !== 'l') return [kind, null]
  let target: FileStat | null
  try {
    target = await view.targetStat(path)
  } catch (err) {
    // A link whose chain fails to resolve leads nowhere.
    if (!isEntryError(err)) throw err
    logger.debug?.(`find: link ${path} leads nowhere: ${String(err)}`)
    return ['l', null]
  }
  return target !== null ? [printfKind(target), target] : ['l', null]
}

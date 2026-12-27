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

import { type PathSpec, FileType, type FileStat } from '../../../../types.ts'
import {
  dispatchedReadTree,
  type ReadTree,
  treeWalk,
  type WalkCall,
} from '../../../../workspace/planner/walk.ts'
import { linkLocation, linkView, mountView } from '../../../builtin/utils/links.ts'
import { isEisdir, isEnotdir, isMissingPath } from '../../../../errors/fs.ts'
import { GIT_DIR } from './constants.ts'
import { WorkTreeLimitError } from './errors.ts'
import {
  covers,
  leftOut,
  leftWhole,
  mayHold,
  maySkip,
  namedWhole,
  pathspecSelects,
  stemOf,
  under,
} from './pathspec.ts'
import { GITIGNORE, type IgnoreStack, loadIgnores } from './ignore.ts'
import { embeddedLocation } from './embedded.ts'
import { readNames, readOptional, statOf } from './io.ts'
import { entryName } from '../../../../utils/remnants.ts'

import type { PathPattern, RepoLocation, WorkTree } from './types.ts'
import type { LinkView, MountView } from '../../../../view/types.ts'
import type { Files } from '../../../../workspace/files.ts'
import { compareCodePoints } from '../../../../utils/sort.ts'
import { callerSignal } from '../../../../context/session_context.ts'

// git's three untracked modes. "normal" names an untracked directory once
// instead of everything inside it, "all" names every file, and "no" leaves them
// out and is the reason the mode is threaded into the walk rather than filtered
// afterwards: not reporting them means not looking for them, which is the whole
// saving.
export const UNTRACKED_NO = 'no'
export const UNTRACKED_NORMAL = 'normal'
export const UNTRACKED_ALL = 'all'

/**
 * Every directory that holds a tracked path, at any depth.
 *
 * Answering "does this directory contain anything tracked" per directory would
 * rescan the index once per directory walked; the same question asked of a
 * prepared set is a lookup.
 */
function trackedDirectories(tracked: ReadonlySet<string>): Set<string> {
  const directories = new Set<string>()
  for (const path of tracked) {
    const parts = path.split('/').slice(0, -1)
    for (let depth = 0; depth < parts.length; depth++) {
      directories.add(parts.slice(0, depth + 1).join('/'))
    }
  }
  return directories
}

/**
 * The files one walk has come to on each mount, held to the mount's `walkLimit`.
 * Each counts on the mount that serves it, which a link on the way to it may change.
 *
 * @param vfs the session's files
 * @param place what holds the files, for the refusal
 */
export class FileCount {
  private readonly mounts: MountView | undefined
  private readonly links: LinkView | undefined
  private readonly counted = new Map<string, number>()

  constructor(
    vfs: Files,
    private readonly place = 'the work tree',
  ) {
    this.mounts = mountView(vfs, true)
    this.links = linkView(vfs)
  }

  /** Where a path stands, every link above its name followed. */
  private served(path: PathSpec): string {
    if (this.links === undefined) return path.virtual
    return linkLocation(this.links, path.dotted ?? path.virtual)
  }

  /**
   * How many more files the walk may come to on the mount serving a path, null for
   * any number.
   */
  left(path: PathSpec): number | null {
    if (this.mounts?.walkLimit === undefined) return null
    const at = this.served(path)
    const limit = this.mounts.walkLimit(at)
    const spent = this.counted.get(this.mounts.rootOf(at)) ?? 0
    return limit < 0 ? null : Math.max(limit - spent, 0)
  }

  /**
   * Count one file against the mount serving it.
   *
   * @throws WorkTreeLimitError the mount's `walkLimit` is spent
   */
  add(path: PathSpec): void {
    if (this.mounts?.walkLimit === undefined) return
    const at = this.served(path)
    const root = this.mounts.rootOf(at)
    const limit = this.mounts.walkLimit(at)
    const spent = this.counted.get(root) ?? 0
    if (limit >= 0 && spent >= limit) throw new WorkTreeLimitError(limit, this.place)
    this.counted.set(root, spent + 1)
  }
}

/** One walk of the working tree, carrying what the walk needs. */
class Scanner {
  readonly found: WorkTree = {
    files: new Map(),
    untracked: [],
    ignored: [],
    caught: [],
    repos: [],
  }
  private readonly directories: Set<string>
  private readonly files: FileCount
  private readonly readTree: ReadTree
  private readonly treeReaddir: WalkCall<string[]>
  private readonly treeLstat: WalkCall<FileStat>
  private readonly named: ReadonlySet<string>

  constructor(
    private readonly vfs: Files,
    private readonly worktree: PathSpec,
    private readonly tracked: ReadonlySet<string>,
    private readonly mode: string,
    private readonly showIgnored = false,
    private readonly patterns: readonly PathPattern[] = [],
    private readonly perDirectory: string | null = GITIGNORE,
    private readonly keepEmpty = false,
    private readonly gitlinks: ReadonlySet<string> = new Set(),
    private readonly throughRepos = false,
    private readonly closed = false,
  ) {
    this.directories = trackedDirectories(tracked)
    this.named = new Set(
      patterns.filter((item) => item.exclude !== true).map((item) => stemOf(item.path)),
    )
    this.files = new FileCount(vfs)
    const links = linkView(vfs)
    this.readTree = dispatchedReadTree(
      vfs.dispatch,
      mountView(vfs),
      links === undefined ? null : (virtual) => linkLocation(links, virtual),
      true,
    )
    ;[this.treeReaddir, this.treeLstat] = treeWalk<string[], FileStat>(
      (path, limit, level) => this.subtree(path, level === true, limit),
      (path) => vfs.readdir(path),
      (path) => vfs.stat(path, undefined, { nofollow: true }),
      true,
      callerSignal(),
    )
  }

  /**
   * Count one file against the mount serving it; past that mount's
   * `walkLimit` the scan fails with `WorkTreeLimitError`. A file a pathspec
   * spells costs nothing, as a file handed to grep does.
   */
  private count(relative: string): void {
    if (!this.named.has(relative)) this.files.add(this.absolute(relative))
  }

  /** The virtual path a repository-relative path names. */
  private absolute(relative: string): PathSpec {
    return relative === '' ? this.worktree : this.worktree.join(relative)
  }

  /**
   * A directory's whole subtree in one read, given up once it holds more
   * entries than the walk keeps at once (`bound`) or than files the walk may
   * still count on its mount; with `level`, its one level.
   */
  private subtree(
    path: PathSpec,
    level = false,
    bound?: number,
  ): Promise<Map<string, FileStat> | null> {
    if (level) return this.readTree(path, undefined, true)
    const left = this.files.left(path)
    if (left === null) return this.readTree(path, bound)
    return this.readTree(path, bound === undefined ? left + 1 : Math.min(left + 1, bound))
  }

  /**
   * Whether the walk reads a directory's whole subtree, which a mount's
   * `readTree` may then answer in one call: any below the work tree's root,
   * whose own subtree holds the git directory the walk skips, that a pathspec
   * names and below which no exclusion leaves out a folder.
   */
  private whole(relative: string): boolean {
    return relative !== '' && this.takes(relative) && !maySkip(relative, this.patterns)
  }

  /**
   * Whether an exclusion leaves out a directory: all it may hold, or for one with
   * nothing tracked in it and no ignore rule on it, the directory as git lists it
   * (git 2.50.1).
   */
  private skips(relative: string, ignored: boolean): boolean {
    return (
      leftWhole(relative, this.patterns) ||
      (!ignored &&
        !this.directories.has(relative) &&
        !this.tracked.has(relative) &&
        leftOut(`${relative}/`, this.patterns))
    )
  }

  /** Whether the pathspecs name everything in a directory. */
  private takes(relative: string): boolean {
    return this.patterns.length === 0 || covers(relative, this.patterns)
  }

  /** A directory's entries, empty when it does not exist. */
  private async names(relative: string): Promise<string[]> {
    const path = this.absolute(relative)
    if (!this.whole(relative)) return readNames(this.vfs, path)
    try {
      return await this.treeReaddir(path)
    } catch (err) {
      if (isMissingPath(err) || isEnotdir(err) || isEisdir(err)) return []
      throw err
    }
  }

  /**
   * What the walk sees at one path, without following a link.
   */
  private async entryStat(relative: string): Promise<FileStat | null> {
    try {
      return await this.treeLstat(this.absolute(relative))
    } catch (err) {
      if (isMissingPath(err) || isEnotdir(err) || isEisdir(err)) return null
      throw err
    }
  }

  /** Whether the pathspecs keep a file. */
  private namesFile(relative: string): boolean {
    return this.patterns.length === 0 || pathspecSelects(relative, this.patterns)
  }

  /**
   * Whether an exclusion leaves out an untracked name the walk listed; a
   * directory it listed holds one that stays.
   */
  private drops(name: string): boolean {
    return !name.endsWith('/') && leftOut(name, this.patterns)
  }

  /**
   * Whether a directory holds anything git would call untracked.
   *
   * git lists a directory only when something inside it would be reported, so a
   * directory holding nothing but ignored files, or nothing at all, is not
   * mentioned. Nor is one whose files are all left out by the pathspecs, and what
   * they leave out whole is not read. Stops at the first find, so it lists one
   * directory at a time rather than reading a subtree whole.
   *
   * @param includeIgnored the directory is an ignored one, which takes a file the
   *   pathspecs name (git 2.50.1)
   */
  private async holdsAFile(
    relative: string,
    ignores: IgnoreStack,
    includeIgnored = false,
  ): Promise<boolean> {
    const entries = await this.listed(relative, ignores, () =>
      readNames(this.vfs, this.absolute(relative)),
    )
    const rules = await this.descend(relative, ignores, entries)
    for (const entry of entries) {
      const name = entryName(entry)
      if (name === '') continue
      const child = relative === '' ? name : `${relative}/${name}`
      if (includeIgnored && this.patterns.length > 0 && !mayHold(child, this.patterns)) continue
      const info = await this.entryStat(child)
      if (info === null) continue
      const directory = info.type === FileType.DIRECTORY
      let dropped: boolean
      if (directory) dropped = leftWhole(child, this.patterns)
      else if (includeIgnored) dropped = !this.namesFile(child)
      else dropped = leftOut(child, this.patterns)
      if (dropped) continue
      if (!directory) this.count(child)
      if (!includeIgnored && rules.isIgnored(child, directory)) continue
      if (!directory) return true
      if (await this.holdsAFile(child, rules, includeIgnored)) return true
    }
    return false
  }

  /**
   * Whether a directory holds a repository of its own, which git neither
   * enters nor lists file by file, whatever the untracked mode: a `.git`
   * inside it.
   */
  private async embedded(relative: string): Promise<boolean> {
    const dir = this.absolute(relative)
    if ((await statOf(this.vfs, dir.join(GIT_DIR))) === null) return false
    return (await embeddedLocation(this.vfs, dir)) !== null
  }

  /**
   * A directory's listing. One that refuses to be listed is asked for its
   * ignore file first, so what the walk reports is the refusal it always met
   * first there.
   */
  private async listed(
    relative: string,
    ignores: IgnoreStack,
    list: () => Promise<string[]>,
  ): Promise<string[]> {
    try {
      return await list()
    } catch (err) {
      await this.descend(relative, ignores, [this.perDirectory ?? ''])
      throw err
    }
  }

  /**
   * The ignore rules inside a directory, given the ones outside. `entries`
   * is its listing: a directory that lists no ignore file is not asked for
   * one, unless the file is named by a path, which no listing holds.
   */
  private async descend(
    relative: string,
    ignores: IgnoreStack,
    entries: readonly string[],
  ): Promise<IgnoreStack> {
    if (relative === '') return ignores
    if (this.perDirectory === null) return ignores
    const named = this.perDirectory
    if (!named.includes('/') && !entries.some((entry) => entryName(entry) === named)) return ignores
    const local = await readOptional(this.vfs, this.absolute(relative).join(this.perDirectory))
    return local === null ? ignores : ignores.push(relative, local)
  }

  /**
   * Decide what a subdirectory contributes, then walk it or not.
   *
   * An ignored directory is still walked when the index holds something inside
   * it. Ignore rules govern untracked files only, so a tracked file under an
   * ignored directory is still compared, and skipping the directory outright
   * would report it deleted.
   */
  private async visitDirectory(
    relative: string,
    ignored: boolean,
    ignores: IgnoreStack,
  ): Promise<void> {
    const holdsTracked = this.directories.has(relative)
    if (ignored) {
      if (holdsTracked || (this.showIgnored && this.mode === UNTRACKED_ALL))
        await this.walk(relative, true, ignores)
      else if (
        this.showIgnored &&
        this.mode !== UNTRACKED_NO &&
        (this.keepEmpty || (await this.holdsAFile(relative, ignores, true)))
      )
        this.found.ignored.push(`${relative}/`)
      return
    }
    if (holdsTracked || this.mode === UNTRACKED_ALL) {
      await this.walk(relative, false, ignores)
      return
    }
    if (this.showIgnored && this.mode === UNTRACKED_NORMAL) {
      const first = this.found.untracked.length
      const ignoredFirst = this.found.ignored.length
      await this.walk(relative, false, ignores)
      const fresh = this.found.untracked.splice(first)
      if (!fresh.every((name) => this.drops(name))) {
        this.found.untracked.push(`${relative}/`)
        return
      }
      // With no untracked file left, a directory a pathspec names is listed for
      // the ignored ones it keeps (git 2.50.1).
      const kept = this.found.ignored
        .splice(ignoredFirst)
        .filter((name) => name.endsWith('/') || this.namesFile(name))
      const whole = this.patterns.length === 0 || namedWhole(relative, this.patterns)
      this.found.ignored.push(...(kept.length > 0 && whole ? [`${relative}/`] : kept))
      return
    }
    if (
      this.mode === UNTRACKED_NORMAL &&
      (this.keepEmpty || (await this.holdsAFile(relative, ignores)))
    ) {
      this.found.untracked.push(`${relative}/`)
    }
  }

  /**
   * Walk one directory, recording files and untracked entries.
   *
   * @param relative repository-relative path, empty at the root
   * @param ignored whether this directory is itself ignored, in which case
   *   nothing inside it is reported untracked
   * @param ignores the rules governing its parent
   */
  async walk(relative: string, ignored: boolean, ignores: IgnoreStack): Promise<void> {
    const entries = (await this.listed(relative, ignores, () => this.names(relative))).sort(
      compareCodePoints,
    )
    const rules = await this.descend(relative, ignores, entries)
    const every = this.takes(relative)
    for (const entry of entries) {
      const name = entryName(entry)
      if (name === '' || name === GIT_DIR) continue
      const child = relative === '' ? name : `${relative}/${name}`
      if (!every && !mayHold(child, this.patterns)) continue
      const info = await this.entryStat(child)
      if (info === null) continue
      if (info.type === FileType.DIRECTORY) {
        const skipped = ignored || rules.isIgnored(child, true)
        if (this.skips(child, skipped)) continue
        if (this.closed && this.gitlinks.has(child)) continue
        if (skipped && !ignored) this.stopped(child)
        // An ignored directory the walk passes over is not probed: nothing
        // about it would be reported either way.
        const needed =
          !skipped || this.showIgnored || this.tracked.has(child) || this.named.has(child)
        if (!this.directories.has(child) && needed && (await this.embedded(child))) {
          this.found.repos.push(child)
          if (this.tracked.has(child) || this.mode === UNTRACKED_NO) continue
          if (this.throughRepos) {
            // A switch writes into it as into any directory, and its .git is
            // untracked content there too (git 2.47.3).
            if (!skipped) this.found.untracked.push(`${child}/${GIT_DIR}`)
            await this.visitDirectory(child, skipped, rules)
            continue
          }
          if (!skipped) this.found.untracked.push(`${child}/`)
          else if (this.showIgnored) this.found.ignored.push(`${child}/`)
          continue
        }
        // A gitlink whose repository is not there: what its directory holds
        // is not this one's.
        if (this.gitlinks.has(child)) continue
        await this.visitDirectory(child, skipped, rules)
        continue
      }
      this.count(child)
      this.found.files.set(child, info)
      if (this.tracked.has(child) || this.mode === UNTRACKED_NO) continue
      if (!ignored && !rules.isIgnored(child, false)) {
        this.found.untracked.push(child)
        continue
      }
      if (this.showIgnored) this.found.ignored.push(child)
      if (!ignored) this.stopped(child)
    }
  }

  /** Note a path an ignore rule covers when a pathspec spells it, or something below it. */
  private stopped(relative: string): void {
    for (const name of this.named) {
      if (name !== relative && !under(name, relative)) continue
      this.found.caught.push(relative)
      return
    }
  }
}

/**
 * Walk a working tree once, for both halves of a status report.
 *
 * One walk answers two questions, which is why they are not asked separately:
 * which tracked files still exist and how big they are, and which untracked ones
 * git would mention. Statting each index path instead would miss every untracked
 * file, and listing untracked files alone would leave the deletions unfound.
 *
 * @param vfs the session's files
 * @param location the discovered repository
 * @param tracked repository-relative paths the index holds
 * @param mode which untracked files to report
 * @param showIgnored whether to report ignored files too
 * @param patterns the pathspecs that say what the verb reads: the walk goes
 *   only where one may name something, and never into a directory an exclusion
 *   leaves out whole; none of them walks it all
 * @param throughRepos walk an untracked embedded repository as a plain
 *   directory, its `.git` one untracked entry, as a switch checks what it
 *   would write over
 * @param closed pass over a gitlink without looking for its repository
 */
export async function scan(
  vfs: Files,
  location: RepoLocation,
  tracked: ReadonlySet<string>,
  mode: string,
  showIgnored = false,
  patterns: readonly PathPattern[] = [],
  ignores: IgnoreStack | null = null,
  perDirectory: string | null = GITIGNORE,
  keepEmpty = false,
  gitlinks: ReadonlySet<string> = new Set(),
  throughRepos = false,
  closed = false,
): Promise<WorkTree> {
  const rules = ignores ?? (await loadIgnores(vfs, location.commondir, location.worktree))
  const scanner = new Scanner(
    vfs,
    location.worktree,
    tracked,
    mode,
    showIgnored,
    patterns,
    perDirectory,
    keepEmpty,
    gitlinks,
    throughRepos,
    closed,
  )
  await scanner.walk('', false, rules)
  return scanner.found
}

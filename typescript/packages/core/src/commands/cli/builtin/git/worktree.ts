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
import { dispatchedReadTree } from '../../../builtin/generic_bind/files.ts'
import { linkLocation, linkView, mountView } from '../../../builtin/utils/links.ts'
import { type ReadTree, treeWalk, type WalkCall } from '../../../builtin/utils/tree.ts'
import { isEisdir, isEnotdir, isMissingPath } from '../../../../errors/fs.ts'
import { GIT_DIR } from './constants.ts'
import { WorkTreeLimitError } from './errors.ts'
import { under } from './pathspec.ts'
import { GITIGNORE, type IgnoreStack, loadIgnores } from './ignore.ts'
import { embeddedLocation } from './embedded.ts'
import { readNames, readOptional, statOf } from './io.ts'
import { entryName } from '../../../../utils/remnants.ts'

import type { RepoLocation, WorkTree } from './types.ts'
import type { MountView } from '../../../../view/types.ts'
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

/** One walk of the working tree, carrying what the walk needs. */
class Scanner {
  readonly found: WorkTree = { files: new Map(), untracked: [], ignored: [], repos: [] }
  private readonly directories: Set<string>
  private readonly mounts: MountView | undefined
  private readonly counted = new Map<string, number>()
  private readonly readTree: ReadTree
  private readonly treeReaddir: WalkCall<string[]>
  private readonly treeLstat: WalkCall<FileStat>

  constructor(
    private readonly vfs: Files,
    private readonly worktree: PathSpec,
    private readonly tracked: ReadonlySet<string>,
    private readonly mode: string,
    private readonly showIgnored = false,
    private readonly roots: readonly string[] | null = null,
    private readonly perDirectory: string | null = GITIGNORE,
    private readonly keepEmpty = false,
    private readonly gitlinks: ReadonlySet<string> = new Set(),
    private readonly throughRepos = false,
  ) {
    this.directories = trackedDirectories(tracked)
    this.mounts = mountView(vfs, true)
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
   * Whether the walk goes to a path: one a root names or holds, or a
   * directory above a root.
   */
  private reaches(relative: string): boolean {
    return (
      this.roots === null ||
      this.roots.some((root) => relative === root || under(relative, root) || under(root, relative))
    )
  }

  /**
   * Count one file against the mount serving it; past that mount's
   * `walkLimit` the scan fails with `WorkTreeLimitError`. A file a root
   * names costs nothing, as a file handed to grep does.
   */
  private count(relative: string): void {
    if (this.roots?.includes(relative) === true) return
    if (this.mounts?.walkLimit === undefined) return
    const virtual = this.absolute(relative).virtual
    const limit = this.mounts.walkLimit(virtual)
    const root = this.mounts.rootOf(virtual)
    const seen = this.counted.get(root) ?? 0
    if (limit >= 0 && seen >= limit) throw new WorkTreeLimitError(limit)
    this.counted.set(root, seen + 1)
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
    const limit = this.mounts?.walkLimit?.(path.virtual) ?? -1
    if (limit < 0) return this.readTree(path, bound)
    const spent = this.counted.get(this.mounts?.rootOf(path.virtual) ?? '/') ?? 0
    const left = Math.max(limit - spent, 0) + 1
    return this.readTree(path, bound === undefined ? left : Math.min(left, bound))
  }

  /**
   * Whether the walk reads a directory's whole subtree, which a mount's
   * `readTree` may then answer in one call: any below the work tree's root,
   * whose own subtree holds the git directory the walk skips, at or under a
   * root.
   */
  private whole(relative: string): boolean {
    return (
      relative !== '' &&
      (this.roots === null || this.roots.some((root) => relative === root || under(relative, root)))
    )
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

  /**
   * Whether a directory holds anything git would call untracked.
   *
   * git lists a directory only when something inside it would be reported, so a
   * directory holding nothing but ignored files, or nothing at all, is not
   * mentioned. Stops at the first find, so it lists one directory at a time
   * rather than reading a subtree whole.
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
      const info = await this.entryStat(child)
      if (info === null) continue
      const directory = info.type === FileType.DIRECTORY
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
        (await this.holdsAFile(relative, ignores, true))
      )
        this.found.ignored.push(`${relative}/`)
      return
    }
    if (holdsTracked || this.mode === UNTRACKED_ALL) {
      await this.walk(relative, false, ignores)
      return
    }
    if (this.showIgnored && this.mode === UNTRACKED_NORMAL) {
      const first = this.found.untracked.length,
        ignoredFirst = this.found.ignored.length
      await this.walk(relative, false, ignores)
      if (this.found.untracked.length > first)
        this.found.untracked.splice(first, Infinity, `${relative}/`)
      else if (this.found.ignored.length > ignoredFirst)
        this.found.ignored.splice(ignoredFirst, Infinity, `${relative}/`)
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
    for (const entry of entries) {
      const name = entryName(entry)
      if (name === '' || name === GIT_DIR) continue
      const child = relative === '' ? name : `${relative}/${name}`
      if (!this.reaches(child)) continue
      const info = await this.entryStat(child)
      if (info === null) continue
      if (info.type === FileType.DIRECTORY) {
        const skipped = ignored || rules.isIgnored(child, true)
        // An ignored directory the walk passes over is not probed: nothing
        // about it would be reported either way.
        const needed =
          !skipped ||
          this.showIgnored ||
          this.tracked.has(child) ||
          this.roots?.includes(child) === true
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
      if (!ignored && !rules.isIgnored(child, false)) this.found.untracked.push(child)
      else if (this.showIgnored) this.found.ignored.push(child)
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
 * @param roots narrow the walk to these repository-relative paths and what
 *   lies under them, for a verb whose pathspecs say what it reads; null walks
 *   it all
 * @param throughRepos walk an untracked embedded repository as a plain
 *   directory, its `.git` one untracked entry, as a switch checks what it
 *   would write over
 */
export async function scan(
  vfs: Files,
  location: RepoLocation,
  tracked: ReadonlySet<string>,
  mode: string,
  showIgnored = false,
  roots: readonly string[] | null = null,
  ignores: IgnoreStack | null = null,
  perDirectory: string | null = GITIGNORE,
  keepEmpty = false,
  gitlinks: ReadonlySet<string> = new Set(),
  throughRepos = false,
): Promise<WorkTree> {
  const rules = ignores ?? (await loadIgnores(vfs, location.commondir, location.worktree))
  const scanner = new Scanner(
    vfs,
    location.worktree,
    tracked,
    mode,
    showIgnored,
    roots,
    perDirectory,
    keepEmpty,
    gitlinks,
    throughRepos,
  )
  await scanner.walk('', false, rules)
  return scanner.found
}

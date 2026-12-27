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

import type { ConfigClient } from '../../../../core/api/base.ts'
import { repoRelative, under, visiblePath } from './pathspec.ts'
import { type PathSpec, FileType } from '../../../../types.ts'
import { IOResult } from '../../../../io/types.ts'
import { sessionVisibility } from '../../../../context/session_context.ts'
import { classify } from '../../../../errors/classify.ts'
import { posixPhrase } from '../../../../errors/posix.ts'
import { eacces, isRefusal } from '../../../../errors/fs.ts'
import type { CommandFnResult, Context } from '../../../config.ts'
import { FlagView } from '../../../spec/flag_view.ts'
import { GIT_DIR, GITLINK } from './constants.ts'
import {
  GitError,
  MoveOverlapError,
  MoveRefusedError,
  NotADirectoryDestinationError,
  RenameFailedError,
  SparsePathsError,
  UsageError,
} from './errors.ts'
import { displaced, readIndex, skipWorktree, writeIndex } from './index_file.ts'
import {
  blockingAncestor,
  isDirectory,
  isLink,
  LeadingDirs,
  lstat,
  readNames,
  removeFile,
  renamePath,
  statOf,
} from './io.ts'
import { relativePath } from './render.ts'
import type { Repo } from './repo.ts'
import { checkRules, refuseEscapes } from './seen.ts'
import { opened } from './session.ts'
import { checkModules, editSection, pointers, stageModules, tie } from './submodules.ts'
import type { IndexState, RepoLocation, StagedEntry } from './types.ts'
import type { Files } from '../../../../workspace/files.ts'
import { checkSwitches, startPoint, verbUsage, requireVfs } from './util.ts'
import { moveReveals } from '../../../../utils/hidden.ts'
import { compareCodePoints } from '../../../../utils/sort.ts'
import { encodeText } from '../../../../shell/bytes.ts'
import { rstripSlash } from '../../../../utils/slash.ts'

// git's own wording for each way a source can be refused, in the shape
// `fatal: <reason>, source=<src>, destination=<dst>`.
const BAD_SOURCE = 'bad source'
const INTO_ITSELF = 'can not move directory into itself'
const DESTINATION_EXISTS = 'destination exists'
const DESTINATION_ALREADY_EXISTS = 'destination already exists'
const NO_DESTINATION_DIRECTORY = 'destination directory does not exist'
const DESTINATION_NOT_A_DIRECTORY = 'destination is not a directory'
const BEYOND_A_LINK = 'destination is beyond a symbolic link'
const CANNOT_OVERWRITE = 'Cannot overwrite'
const SOURCE_DIRECTORY_EMPTY = 'source directory is empty'
const NOT_UNDER_VERSION_CONTROL = 'not under version control'
const MULTIPLE_SOURCES = 'multiple sources for the same target'
const CONFLICTED = 'conflicted'
// Not wording but a case of its own: a skip-worktree file that is not there,
// which git answers with advice.
const SKIPPED = 'skipped'
const UNSTAGED_MODULES = 'Please stage your changes to .gitmodules or stash them to proceed'

/** The parsed shape of a `git mv` invocation. */
export interface MvFlags {
  /** `-f`, overwrite an existing destination file. */
  readonly force: boolean
  /** `-k`, skip a source that cannot move rather than refusing the line. */
  readonly skip: boolean
  /** `-n`, report what would move and move nothing. */
  readonly dryRun: boolean
  /** `-v`, print one line per move, as `-n` does, and say what `-f` overwrites. */
  readonly verbose: boolean
  /** `--sparse`, move skip-worktree entries whose file is not there. */
  readonly sparse?: boolean
}

/** Read the raw mv flag kwargs into a frozen struct. */
function parseFlags(fl: FlagView): MvFlags {
  return {
    force: fl.asBool('force'),
    skip: fl.asBool('k'),
    dryRun: fl.asBool('dry_run'),
    verbose: fl.asBool('verbose'),
    sparse: fl.asBool('sparse'),
  }
}

/**
 * One path to move and where it goes.
 *
 * A folder is one, and so is each entry in it, which git checks as if it had been
 * named itself.
 */
export class Move {
  /** A folder, which has no entry of its own. */
  folder = false
  /** A skip-worktree entry whose file is not there, so that only the entry moves. */
  absent = false
  /** Another repository's folder. */
  submodule = false
  /** A folder that lands beyond a symlink, where git moves no file. */
  beyond = false
  /** The git directories that name a submodule's folder (`pointers`). */
  pointers: readonly [string, PathSpec][] = []
  /** A rename that failed, which `-k` goes on past. */
  failed = false

  /**
   * @param source repository-relative path being moved
   * @param destination repository-relative path it moves to, ending in a slash
   *   where the line asks for a folder that is not there
   * @param parent the folder it goes with, null for a path the line names
   */
  constructor(
    readonly source: string,
    readonly destination: string,
    readonly parent: Move | null = null,
  ) {}
}

/**
 * Whether renaming a path would leave a mount behind.
 *
 * A mount nested in the repository is served by another VFS, and the
 * rename op reaches only the backend holding the parent path: that backend
 * cannot see the child's keys, so it moves everything except them and the index
 * is then re-keyed onto files that never moved. The mount root itself is the
 * same problem one level up, since the table still points at the old prefix.
 * Neither is something the verb can repair afterwards, so both are refused
 * before anything moves.
 *
 * The destination is the same fault read from the other end, and it catches an
 * ordinary file the first two questions pass: the op is bound to the backend
 * serving the source, so a landing another mount serves is written into the
 * source's backend at a path it does not own. The file is then hidden behind
 * the other mount while the index names the new path, which is the same broken
 * pair one level down.
 */
function spanning(vfs: Files, path: PathSpec, landing: PathSpec): boolean {
  if (vfs.isMount(path) || vfs.submounts(path).length > 0) return true
  const there = vfs.mountOf(landing)
  return there !== null && vfs.mountOf(path) !== there
}

/**
 * What moves with a folder: each path the index holds in it, or null where the
 * session does not see one of them, before or after.
 *
 * The rename takes every file along, so leaving such an entry out would leave it
 * at a path that no longer exists.
 */
function entriesBelow(location: RepoLocation, state: IndexState, folder: Move): Move[] | null {
  const held = new Set([...state.entries.keys(), ...state.conflicts.keys()])
  const found = [...held]
    .filter((path) => path.startsWith(`${folder.source}/`))
    .sort(compareCodePoints)
    .map((path) => new Move(path, folder.destination + path.slice(folder.source.length), folder))
  const seen = found.every(
    (move) => visiblePath(location, move.source) && visiblePath(location, move.destination),
  )
  return seen ? found : null
}

/**
 * Why git would put no file at a free name, or null: a symlink stands above it,
 * or no folder does (git 2.56). `dirs` are the folders the line has looked at.
 */
async function unreachable(
  vfs: Files,
  location: RepoLocation,
  destination: string,
  dirs: LeadingDirs,
): Promise<string | null> {
  const landing = location.worktree.join(destination)
  const above = await blockingAncestor(vfs, location.worktree, destination, dirs)
  if (above === null) return dirs.mayHold(landing) ? null : NO_DESTINATION_DIRECTORY
  if (await isLink(vfs, above)) return BEYOND_A_LINK
  return above.virtual === landing.parent.virtual
    ? DESTINATION_NOT_A_DIRECTORY
    : NO_DESTINATION_DIRECTORY
}

/**
 * Why a path cannot move, in git's own order of refusals, or null.
 *
 * What it learns about the path on the way is noted on the move. A refusal `-k`
 * does not go on past is thrown. Pinned against git 2.56.
 *
 * @param vfs the session's files
 * @param repo the opened repository
 * @param state the index
 * @param move the move, filled in
 * @param claimed where the files before this one land
 * @param dirs the folders the line has looked at
 * @param flags the parsed flags
 * @param warned what the verb says on stderr, added to
 */
async function check(
  vfs: Files,
  repo: Repo,
  state: IndexState,
  move: Move,
  claimed: ReadonlySet<string>,
  dirs: LeadingDirs,
  flags: MvFlags,
  warned: string[],
): Promise<string | null> {
  const { location } = repo
  const source = location.worktree.join(move.source)
  const entry = state.entries.get(move.source)
  const info = move.source === '' ? null : await lstat(vfs, source)
  if (info === null) {
    if (entry === undefined || !skipWorktree(entry) || !visiblePath(location, move.source))
      return BAD_SOURCE
    move.absent = true
    if (move.parent === null && flags.sparse !== true) return SKIPPED
  }
  if (move.destination === move.source || under(move.destination, move.source)) return INTO_ITSELF
  const slashed = move.destination.endsWith('/')
  // Nothing is below a folder's new name, which was found to be free.
  const target =
    move.destination === '' || move.parent !== null
      ? null
      : await lstat(vfs, location.worktree.join(rstripSlash(move.destination)))
  if (info?.type === FileType.DIRECTORY) {
    if (target !== null) return DESTINATION_ALREADY_EXISTS
    if (entry === undefined) {
      move.folder = true
      const reason = await unreachable(vfs, location, move.destination, dirs)
      move.beyond = reason === BEYOND_A_LINK
      return null
    }
    if (entry.mode !== GITLINK)
      throw new GitError(`Directory ${move.source} is in index and no submodule?`)
    await checkModules(vfs, repo, state, UNSTAGED_MODULES)
    move.submodule = true
    move.pointers = await pointers(vfs, source, move.source)
    return null
  }
  if (entry === undefined)
    return state.conflicts.has(move.source) ? CONFLICTED : NOT_UNDER_VERSION_CONTROL
  if (move.absent) {
    // An entry moved alone is in the way of no file, but of another entry.
    if (
      flags.sparse === true &&
      !flags.force &&
      state.entries.has(move.destination) &&
      visiblePath(location, move.destination)
    )
      return DESTINATION_EXISTS
  } else if (target !== null && !slashed) {
    if (!flags.force) return DESTINATION_EXISTS
    if (target.type === FileType.DIRECTORY) return CANNOT_OVERWRITE
    if (flags.verbose) warned.push(`warning: overwriting '${move.destination}'\n`)
  } else if (move.parent?.beyond === true) return BEYOND_A_LINK
  else if (move.parent === null && !slashed) {
    const reason = await unreachable(vfs, location, move.destination, dirs)
    if (reason !== null) return reason
  }
  if (claimed.has(move.destination)) return MULTIPLE_SOURCES
  return slashed ? NO_DESTINATION_DIRECTORY : null
}

/**
 * The first path a line names that sits inside a folder it names too.
 *
 * git reads this off the whole line once every path has passed its own checks,
 * which is why a path with a fault of its own is still refused for that fault
 * first, and why `-k` passing over one takes it out of this comparison too. The
 * pair reported is the first folder in operand order and the first path under it,
 * named child first whatever order the line put them in.
 */
function overlapping(moves: readonly Move[]): [string, string] | null {
  const named = moves.filter((move) => move.parent === null)
  for (const move of named) {
    if (!move.folder) continue
    for (const other of named)
      if (under(other.source, move.source)) return [other.source, move.source]
  }
  return null
}

/**
 * An operand relative to the repository.
 *
 * One that ends in a dot (`.`, `p/q/..`) keeps a slash after the folder it comes
 * to. The index holds nothing by such a name, so git never moves the folder a
 * line stands in (git 2.50.1). `kept` is the slash, where a typed one is kept too.
 */
function operandPath(location: RepoLocation, start: string, operand: string, kept = ''): string {
  const path = repoRelative(location, start, operand)
  const dotted = /(^|\/)\.\.?\/*$/.test(operand)
  const slashed = dotted || (kept !== '' && operand.endsWith(kept))
  return path !== '' && slashed ? `${path}/` : path
}

/**
 * Decide every move before making any, which is git's order too.
 *
 * The last operand is the destination. With several sources it has to be a
 * directory that exists; with one, an existing directory takes the source under
 * its own name and anything else is the new name.
 *
 * The entries of a folder join the end of the list, so a path the line names later
 * is refused before one in a folder it named first. `-k` passes over the paths
 * that cannot move, one in a folder keeping its entry where it is while the folder
 * goes.
 *
 * @param vfs the session's files
 * @param repo the opened repository
 * @param state the index
 * @param start absolute virtual path git is running in
 * @param operands the operands as typed
 * @param flags the parsed flags
 * @param lines what the verb prints, added to
 * @param warned what the verb says on stderr, added to
 */
async function plan(
  vfs: Files,
  repo: Repo,
  state: IndexState,
  start: string,
  operands: readonly string[],
  flags: MvFlags,
  lines: string[],
  warned: string[],
): Promise<Move[]> {
  const { location } = repo
  const last = operands[operands.length - 1] ?? ''
  let destination = repoRelative(location, start, last)
  const sources = operands.slice(0, -1).map((operand) => operandPath(location, start, operand))
  // A slash after a link stands for the folder the link leads to.
  const look = last.endsWith('/') ? statOf : lstat
  const target = await look(vfs, location.worktree.join(destination))
  const into = destination === '' || target?.type === FileType.DIRECTORY
  // Only a folder takes a new name with a slash after it.
  const alone = sources.length === 1 ? (sources[0] ?? '') : null
  if (!into && (alone === null || !(await isDirectory(vfs, location.worktree.join(alone)))))
    destination = operandPath(location, start, last, '/')
  if (sources.length > 1 && !into) throw new NotADirectoryDestinationError(destination)
  const listed = sources.map((source) => {
    const name = source.slice(source.lastIndexOf('/') + 1)
    const landing = destination === '' ? name : `${destination}/${name}`
    return new Move(source, into ? landing : destination)
  })
  const moves: Move[] = []
  const outside: string[] = []
  const claimed = new Set<string>()
  const dirs = new LeadingDirs()
  for (const move of listed) {
    if (flags.dryRun) lines.push(`Checking rename of '${move.source}' to '${move.destination}'\n`)
    let reason = await check(vfs, repo, state, move, claimed, dirs, flags, warned)
    if (move.absent && flags.sparse !== true && (reason === null || reason === SKIPPED))
      outside.push(move.source)
    if (reason === SKIPPED) continue
    let below: Move[] | null = []
    if (reason === null && move.folder) {
      below = entriesBelow(location, state, move)
      if (below === null) reason = posixPhrase('EACCES')
      else if (below.length === 0) reason = SOURCE_DIRECTORY_EMPTY
    }
    if (
      reason === null &&
      (move.folder || move.submodule) &&
      moveReveals(
        sessionVisibility(),
        location.worktree.join(move.source).virtual,
        location.worktree.join(move.destination).virtual,
      )
    )
      reason = posixPhrase('EACCES')
    if (
      reason === null &&
      move.parent === null &&
      spanning(vfs, location.worktree.join(move.source), location.worktree.join(move.destination))
    ) {
      // Last, after every check git itself makes, so a source git would refuse
      // anyway is refused in git's own words. git has no word for a mount,
      // mirage's own boundary, so the refusal borrows the kernel's EBUSY for a
      // rename it will not perform.
      if (flags.skip) continue
      throw new RenameFailedError(move.source, move.destination, 'EBUSY')
    }
    if (reason !== null) {
      if (flags.skip) continue
      throw new MoveRefusedError(reason, move.source, move.destination)
    }
    if (!move.folder && !move.submodule) claimed.add(move.destination)
    // One listing answers for every file in a folder, where a mount may have to
    // be asked about each.
    const parents = new Set((below ?? []).map((m) => m.source.slice(0, m.source.lastIndexOf('/'))))
    for (const parent of parents) await readNames(vfs, location.worktree.join(parent))
    for (const entry of below ?? []) listed.push(entry)
    moves.push(move)
  }
  // After the per-source loop rather than inside it, which is git's order. `-k`
  // does not reach it, since an overlap is not a rename this source could survive
  // being skipped for: moving the directory first is what makes the other source
  // disappear.
  const overlap = overlapping(moves)
  if (overlap !== null) throw new MoveOverlapError(overlap[0], overlap[1])
  if (outside.length > 0) {
    const refused = new SparsePathsError(outside)
    if (!flags.skip) throw refused
    warned.push(`${refused.message}\n`)
  }
  return moves
}

/**
 * Refuse moves of a path kept from the session, or to one.
 *
 * Asked before the first file moves, so a refusal leaves nothing half moved and
 * no file taken away for `-f`. A new name takes the place of no hidden entry
 * (`displaced`).
 */
async function admit(
  vfs: Files,
  location: RepoLocation,
  state: IndexState,
  moves: readonly Move[],
): Promise<void> {
  for (const move of moves) {
    if (move.parent !== null && !move.absent) continue
    for (const name of [move.source, move.destination]) {
      checkRules(location, name)
      if (!visiblePath(location, name)) throw eacces(location.worktree.join(name))
    }
    if (move.folder || move.submodule)
      await refuseEscapes(
        vfs,
        location.worktree.join(move.source),
        location.worktree.join(move.destination),
      )
    for (const [below, gitdir] of move.pointers) {
      // Both are written once the folder has moved.
      const folder = below === '' ? move.destination : `${move.destination}/${below}`
      checkRules(location, `${folder}/${GIT_DIR}`)
      const config = gitdir.join('config').virtual.slice(1)
      checkRules(location, relativePath(config, location.worktree.virtual.slice(1)))
    }
  }
  displaced(
    location,
    new Set(state.entries.keys()),
    moves.filter((move) => !move.folder).map((move) => move.destination),
  )
}

/**
 * Move a file or a folder in the working tree.
 *
 * Through the mount's own rename, so a folder carries its untracked files along.
 * Under `-f` a file already at the destination goes first, since not every mount
 * renames over one.
 */
async function rename(
  vfs: Files,
  location: RepoLocation,
  move: Move,
  force: boolean,
): Promise<void> {
  const source = location.worktree.join(move.source)
  const destination = location.worktree.join(move.destination)
  if (force && !move.folder && !move.submodule) await removeFile(vfs, destination)
  try {
    await renamePath(vfs, source, destination)
  } catch (err) {
    const reason = classify(err)
    if (reason === null || isRefusal(err)) throw err
    throw new RenameFailedError(move.source, move.destination, reason)
  }
}

/**
 * Make the moves in the working tree, and return what the index is to hold for
 * them.
 *
 * The entries are re-keyed with their blob ids and modes untouched. That is what
 * lets `status` read the result as a rename rather than a delete beside an add.
 *
 * A rename that fails ends the line, and with `-k` only what it would have moved
 * stays. git 2.50.1 deletes a folder whose rename failed under `-k`, untracked
 * files and all, and moves its entries; here the folder and its entries stay as
 * they were.
 *
 * @param vfs the session's files
 * @param repo the opened repository
 * @param state the index
 * @param moves the moves planned
 * @param flags the parsed flags
 * @param lines what the verb prints, added to
 * @param warned what the verb says on stderr, added to
 */
async function apply(
  vfs: Files,
  repo: Repo,
  state: IndexState,
  moves: readonly Move[],
  flags: MvFlags,
  lines: string[],
  warned: string[],
): Promise<[Map<string, StagedEntry>, string[]]> {
  const { location } = repo
  const staged = new Map<string, StagedEntry>()
  const removed: string[] = []
  let edited = false
  for (const move of moves) {
    if (move.parent?.failed === true) continue
    if (flags.verbose || flags.dryRun)
      lines.push(`Renaming ${move.source} to ${move.destination}\n`)
    if (flags.dryRun) continue
    if (move.parent === null && !move.absent)
      try {
        await rename(vfs, location, move, flags.force)
      } catch (err) {
        if (!(err instanceof RenameFailedError) || !flags.skip) throw err
        move.failed = true
        continue
      }
    if (move.submodule) {
      if (await editSection(vfs, repo, state, move.source, move.destination, warned)) edited = true
      const folder = location.worktree.join(move.destination)
      for (const [below, gitdir] of move.pointers)
        await tie(vfs, below === '' ? folder : folder.join(below), gitdir, warned)
    }
    const entry = state.entries.get(move.source)
    if (move.folder || entry === undefined) continue
    removed.push(move.source)
    staged.set(move.destination, entry)
  }
  if (edited)
    for (const [path, entry] of await stageModules(vfs, repo, state)) staged.set(path, entry)
  return [staged, removed]
}

/** Move or rename a file or directory, and stage the move. */
export async function mv(
  _client: ConfigClient,
  paths: PathSpec[],
  texts: string[],
  ctx: Context,
): Promise<CommandFnResult> {
  const fl = new FlagView(ctx.flags)
  const vfs = requireVfs(ctx)
  checkSwitches(ctx, texts)
  const flags = parseFlags(fl)
  if (texts.length < 2) throw new UsageError('', verbUsage(ctx))
  const repo = await opened(ctx, fl, true)
  const state = await readIndex(repo, vfs)
  const lines: string[] = []
  const warned: string[] = []
  try {
    const start = startPoint(fl).virtual
    const moves = await plan(vfs, repo, state, start, texts, flags, lines, warned)
    if (!flags.dryRun) await admit(vfs, repo.location, state, moves)
    const [staged, removed] = await apply(vfs, repo, state, moves, flags, lines, warned)
    await writeIndex(repo, staged, removed)
  } catch (err) {
    if (err instanceof GitError) {
      err.report = lines.join('')
      err.warned = warned.join('')
    }
    throw err
  }
  return [
    lines.length === 0 ? null : encodeText(lines.join('')),
    new IOResult({ stderr: warned.length === 0 ? null : encodeText(warned.join('')) }),
  ]
}

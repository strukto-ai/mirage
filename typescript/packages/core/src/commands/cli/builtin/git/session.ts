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

import { Buffer } from 'buffer'
import type { ConfigClient } from '../../../../core/api/base.ts'
import { materialize } from '../../../../io/types.ts'
import { concat } from '../../../../utils/bytes.ts'
import { FlagView } from '../../../spec/flag_view.ts'
import type { CLIVerbFn } from '../../types.ts'
import { configuredWorkTree, discover, inGitDir, isBare, requireDirectory } from './discover.ts'
import { GitError, IndexLockError, NotARepositoryError, NotAWorkTreeError } from './errors.ts'
import { configValues, openRepo, type Repo } from './repo.ts'
import type { ReadOnlyRefusal, RepoLocation } from './types.ts'
import { rstripSlash } from '../../../../utils/slash.ts'
import { checkColor, commandLineConfig, fatal, gitBool, startPoint, requireVfs } from './util.ts'
import { isErofs } from '../../../../errors/fs.ts'
import type { CommandFnResult, Context } from '../../../config.ts'
import { encodeText } from '../../../../shell/bytes.ts'
import type { Files } from '../../../../workspace/files.ts'

// The ambiguity warnings each invocation collects, keyed by the argv array
// `verb` handed it, which is its own and which a context derived from it
// (`{ ...ctx, flags }`) keeps.
const AMBIGUOUS = new WeakMap<readonly string[], string[]>()
// The repository each invocation opened, for the refusal a read-only mount
// gets in git's words.
const LOCATIONS = new WeakMap<readonly string[], RepoLocation>()

/** The refusal of every verb whose first write is the index's. */
export const indexLocked: ReadOnlyRefusal = (_texts, _ctx, location) =>
  new IndexLockError(location?.gitdir.virtual ?? '.git')

/**
 * Whether a write a read-only mount refused is one git is refused first, on the
 * lock in its own directory. git takes that lock before it touches anything
 * else, so a refused write on the mount holding the git directory, or before
 * any repository was opened (clone and init make their directory first), is
 * git's lock refusal. One elsewhere, a work tree on a read-only mount of its
 * own, is not, and keeps its own error.
 */
function gitWouldRefuse(
  ctx: Context,
  location: RepoLocation | null,
  path: string | undefined,
): boolean {
  if (location === null || path === undefined || path === '') return true
  const root = ctx.vfs?.mountOf(location.commondir) ?? '/'
  return [root, location.gitdir.virtual].some(
    (base) => path === base || path.startsWith(`${rstripSlash(base)}/`),
  )
}

/**
 * A git verb whose fatal errors are rendered as git renders them (`fatal`), so
 * no verb catches a `GitError` to render it; whose `refname is ambiguous`
 * warnings reach stderr ahead of what the verb says; and whose refusal by a
 * read-only mount is in git's words. Mirrors Python's `verb`.
 */
export function verb(
  fn: CLIVerbFn<ConfigClient>,
  refused: ReadOnlyRefusal | null = null,
): CLIVerbFn<ConfigClient> {
  return async (client, paths, texts, ctx) => {
    // isomorphic-git calls Node's global Buffer, which a page does not have.
    ;(globalThis as { Buffer?: unknown }).Buffer ??= Buffer
    const own = { ...ctx, argv: [...(ctx.argv ?? [])] }
    const lines: string[] = []
    AMBIGUOUS.set(own.argv, lines)
    let result: CommandFnResult
    try {
      checkColor(new FlagView(own.flags))
      result = await fn(client, paths, texts, own)
    } catch (err) {
      if (err instanceof GitError) {
        result = fatal(err)
      } else {
        const location = LOCATIONS.get(own.argv) ?? null
        const path = (err as { virtualPath?: string }).virtualPath
        if (refused === null || !isErofs(err) || !gitWouldRefuse(ctx, location, path)) throw err
        result = fatal(refused(texts, ctx, location))
      }
    }
    if (result === null || lines.length === 0) return result
    const [out, io] = result
    io.stderr = concat([encodeText(lines.join('')), await materialize(io.stderr)])
    return [out, io]
  }
}

/** The repository the line runs in, null outside one. */
export async function inside(ctx: Context, fl: FlagView): Promise<RepoLocation | null> {
  try {
    return await located(ctx, fl)
  } catch (err) {
    if (err instanceof NotARepositoryError) return null
    throw err
  }
}

/**
 * Locate a repository without opening its objects.
 *
 * @param ctx the line's context, whose files git reads
 * @param fl repository-selection flags
 */
export async function located(ctx: Context, fl: FlagView): Promise<RepoLocation> {
  const vfs = requireVfs(ctx)
  const overrides = commandLineConfig(ctx)
  const found = await discover(vfs, startPoint(fl), fl.asPath('git_dir'), fl.asPath('work_tree'))
  return { ...found, vfs, overrides }
}

/**
 * Discover and open the repository a verb was invoked against.
 *
 * Every verb starts the same way: honor `-C`, walk up to the mount root looking
 * for a `.git`, then open the object database across the dispatcher. Kept in one
 * place so a new verb inherits the discovery rules rather than restating them.
 *
 * @param ctx the line's context, one field per state plane
 * @param fl the leaf's flag bag, read for `-C`, `--git-dir` and `--work-tree`
 * @param workTree the verb reads or writes working files, so there must be a
 *   work tree to enter, as git's `NEED_WORK_TREE` asks
 */
export async function opened(ctx: Context, fl: FlagView, workTree = false): Promise<Repo> {
  const { vfs, location, ambiguous } = await prepared(ctx, fl, workTree)
  return openRepo(vfs, location, ambiguous)
}

/**
 * Whether the line has a work tree.
 *
 * One it names always is. Otherwise a bare repository has none. Nor has a line
 * run in the git directory, unless the config names a work tree, or the line
 * names that directory: where it runs is then the work tree (git 2.50.1).
 *
 * @param vfs the session's files
 * @param fl repository-selection flags
 * @param location the discovered repository
 */
export async function hasWorkTree(
  vfs: Files,
  fl: FlagView,
  location: RepoLocation,
): Promise<boolean> {
  if (fl.asPath('work_tree') !== undefined) return true
  if (await isBare(vfs, location)) return false
  if (fl.asPath('git_dir') !== undefined || !inGitDir(startPoint(fl).virtual, location)) return true
  return (await configuredWorkTree(vfs, location)) !== null
}

/**
 * Refuse, in git's words, a line with no work tree to enter, or one that names a
 * work tree that is not a directory. Asked by every verb that reads or writes
 * working files.
 *
 * @param vfs the session's files
 * @param fl repository-selection flags
 * @param location the discovered repository
 */
export async function requireWorkTree(
  vfs: Files,
  fl: FlagView,
  location: RepoLocation,
): Promise<void> {
  if (!(await hasWorkTree(vfs, fl, location))) throw new NotAWorkTreeError()
  await requireDirectory(vfs, location)
}

/**
 * Whether the line runs in its work tree, as `rev-parse --is-inside-work-tree`
 * answers.
 *
 * @param vfs the session's files
 * @param fl repository-selection flags
 * @param location the discovered repository
 */
export async function inWorkTree(
  vfs: Files,
  fl: FlagView,
  location: RepoLocation,
): Promise<boolean> {
  const top = rstripSlash(location.worktree.virtual)
  if (!`${startPoint(fl).virtual}/`.startsWith(`${top}/`)) return false
  return hasWorkTree(vfs, fl, location)
}

/**
 * The folder a path on the line is read from: the one it runs in, or the top of
 * the repository outside the work tree (git 2.50.1).
 *
 * @param vfs the session's files
 * @param fl repository-selection flags
 * @param location the discovered repository
 */
export async function pathBase(vfs: Files, fl: FlagView, location: RepoLocation): Promise<string> {
  const start = startPoint(fl).virtual
  const top = location.worktree.virtual
  return start === top || (await inWorkTree(vfs, fl, location)) ? start : top
}

/** Check the invocation before reading any objects or refs. */
async function prepared(ctx: Context, fl: FlagView, workTree: boolean) {
  // The mount root is the session's files' `mountOf`, the same answer a
  // runtime's guest gets.
  const vfs = requireVfs(ctx)
  const location = await located(ctx, fl)
  if (ctx.argv !== undefined) LOCATIONS.set(ctx.argv, location)
  if (workTree) await requireWorkTree(vfs, fl, location)
  // Discovery read the config file's core.bare. git reads what -c says of it
  // too, whatever the verb, and dies at a value it cannot read.
  const typed = (location.overrides ?? []).filter(([name]) => name === 'core.bare')
  gitBool(
    typed.map(([, value]) => value ?? 'true'),
    'core.bare',
    false,
  )
  const warn = gitBool(
    await configValues(vfs, location, 'core.warnAmbiguousRefs'),
    'core.warnambiguousrefs',
    true,
  )
  const lines = ctx.argv === undefined ? undefined : AMBIGUOUS.get(ctx.argv)
  return { vfs, location, ambiguous: warn ? (lines ?? null) : null }
}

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
import { abortable, Future, settledWithin } from '../../../../stdlib/asyncio.ts'
import { concat } from '../../../../stdlib/bytes.ts'
import { runCancellable } from '../../../../utils/abort.ts'
import { FlagView } from '../../../spec/flag_view.ts'
import { discover, requireDirectory } from './discover.ts'
import {
  GitError,
  IndexLockError,
  NotARepositoryError,
  NotAWorkTreeError,
  UnwritableOutputError,
} from './errors.ts'
import { GIT_DIR } from './constants.ts'
import { statOf } from './io.ts'
import { posixPhrase } from '../../../../errors/posix.ts'
import type { FsCondition } from '../../../../errors/types.ts'
import { FileType, PathSpec } from '../../../../types.ts'
import { configValues, openRepo, type Repo } from './repo.ts'
import type { ReadOnlyRefusal, RepoLocation } from './types.ts'
import { rstripSlash } from '../../../../stdlib/str.ts'
import { checkColor, commandLineConfig, fatal, gitBool, startPoint, requireVfs } from './util.ts'
import { fsStrerror, isErofs } from '../../../../errors/fs.ts'
import type { CommandFnResult, Context } from '../../../types.ts'
import { encodeText } from '../../../../shell/bytes.ts'
import { type Files, readerOf } from '../../../../workspace/files.ts'
import { type CommandFn } from '../../../types.ts'

// The ambiguity warnings each invocation collects, keyed by the argv array
// `verb` handed it, which is its own and which a context derived from it
// (`{ ...ctx, flags }`) keeps.
const AMBIGUOUS = new WeakMap<readonly string[], string[]>()
// The repository each invocation opened, for the refusal a read-only mount
// gets in git's words.
const LOCATIONS = new WeakMap<readonly string[], RepoLocation>()
// When each repository that a verb is changing is free, by where its bytes live (`alone`).
const CHANGING = new Map<string, Promise<void>>()
// How long the next verb waits for what a stopped one was writing: S3's client
// gives a write as long.
const LANDING_SECONDS = 30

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
 * A repository with nothing in it where the line runs, for a verb git runs outside
 * any: what `-c` set is all its config.
 */
export async function withoutRepository(ctx: Context, fl: FlagView): Promise<Repo> {
  const vfs = requireVfs(ctx)
  const start = startPoint(fl)
  const gitdir = start.join(GIT_DIR)
  return openRepo(vfs, {
    gitdir,
    commondir: gitdir,
    worktree: start,
    mountRoot: start,
    vfs,
    overrides: commandLineConfig(ctx),
    prefix: '',
  })
}

/**
 * What keeps a file from being opened for writing before any mount is asked, as
 * Linux answers: a folder on the way that is missing or is no folder, or a name that
 * can only be a folder's. Null when nothing does.
 */
async function unopened(vfs: Files, start: string, word: string): Promise<FsCondition | null> {
  if (word === '') return 'ENOENT'
  const name = rstripSlash(word)
  const folders = name.split('/')
  const last = folders.pop() ?? ''
  let at = word.startsWith('/') ? '/' : ''
  for (const folder of folders.filter((step) => step !== '')) {
    at += folder
    const info = await statOf(vfs, PathSpec.fromStrPath(at, undefined, start))
    if (info === null) return 'ENOENT'
    if (info.type !== FileType.DIRECTORY) return 'ENOTDIR'
    at += '/'
  }
  return name !== word || last === '.' || last === '..' ? 'EISDIR' : null
}

/**
 * Write what a verb would print to the file `--output` names, which git names from
 * the top of the work tree (git 2.50.1).
 */
async function writeOutput(ctx: Context, typed: string, data: Uint8Array): Promise<void> {
  const vfs = requireVfs(ctx)
  const location = LOCATIONS.get(ctx.argv ?? [])
  let start = startPoint(new FlagView(ctx.flags)).virtual
  let word = typed
  if (location?.prefix && !typed.startsWith('/')) {
    start = location.worktree.virtual
    word = location.prefix + typed
  }
  const refused = await unopened(vfs, start, word)
  if (refused !== null) throw new UnwritableOutputError(word, posixPhrase(refused))
  const target = PathSpec.fromStrPath(word, undefined, start)
  try {
    await vfs.write(target, data)
  } catch (err) {
    const reason = fsStrerror(err)
    if (reason === null) throw err
    throw new UnwritableOutputError(word, reason)
  }
}

/**
 * A diff verb whose `--output` writes a file in place of printing. What the file
 * holds is what the session would have been shown, so it is written once the
 * command boundary has dropped the rows it hides. Mirrors Python's `diverting`.
 */
export function diverting(fn: CommandFn<ConfigClient>): CommandFn<ConfigClient> {
  return async (client, paths, texts, ctx) => {
    const result = await fn(client, paths, texts, ctx)
    const word = new FlagView(ctx.flags).asStr('output')
    if (result === null || word === undefined) return result
    const [out, io] = result
    const rows = io.rows
    if (rows === null) {
      await writeOutput(ctx, word, await materialize(out))
      return [null, io]
    }
    io.rows = {
      items: rows.items,
      render: async (shown) => {
        try {
          await writeOutput(ctx, word, await materialize(await rows.render(shown)))
        } catch (err) {
          if (!(err instanceof GitError)) throw err
          const failed = fatal(err)?.[1]
          io.exitCode = err.exitCode
          io.stderr = failed?.stderr ?? null
        }
        return null
      },
    }
    return [null, io]
  }
}

/**
 * A git verb whose fatal errors are rendered as git renders them (`fatal`), so
 * no verb catches a `GitError` to render it; whose `refname is ambiguous`
 * warnings reach stderr ahead of what the verb says; and whose refusal by a
 * read-only mount is in git's words. Mirrors Python's `verb`.
 */
export function verb(
  fn: CommandFn<ConfigClient>,
  refused: ReadOnlyRefusal | null = null,
): CommandFn<ConfigClient> {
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

/**
 * A verb that changes the index or the commit HEAD is at, one at a time in a
 * repository: one run beside it waits, and starts from what it left. git holds
 * the index's lock for as long, and refuses the other. One that is stopped keeps
 * its turn until what it was writing has landed or failed, for `LANDING_SECONDS`
 * at most: landing later, it would undo what the next one wrote. Mirrors Python's
 * `alone`, where a cancelled write is over with its task.
 */
export function alone(fn: CommandFn<ConfigClient>): CommandFn<ConfigClient> {
  return async (client, paths, texts, ctx) => {
    const run = async () => fn(client, paths, texts, ctx)
    const location = await inside(ctx, new FlagView(ctx.flags))
    if (location === null) return run()
    if (ctx.argv !== undefined) LOCATIONS.set(ctx.argv, location)
    const at = readerOf(requireVfs(ctx)).storageKey(location.commondir.virtual)
    const before = CHANGING.get(at) ?? Promise.resolve()
    const turn = new Future()
    // One that is cancelled as it waits still leaves the next behind those before it.
    const free = before.then(() => turn.promise)
    CHANGING.set(at, free)
    void free.then(() => {
      if (CHANGING.get(at) === free) CHANGING.delete(at)
    })
    let running: Promise<unknown> = Promise.resolve()
    try {
      await abortable(before, ctx.signal)
      const result = run()
      running = result
      return await runCancellable(result, ctx.signal)
    } finally {
      void settledWithin(running, LANDING_SECONDS).then(() => {
        turn.resolve()
      })
    }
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
 * Refuse, in git's words, a line with no work tree to enter, or one that names a
 * work tree that is not a directory. Asked by every verb that reads or writes
 * working files.
 *
 * @param vfs the session's files
 * @param location the discovered repository
 */
export async function requireWorkTree(vfs: Files, location: RepoLocation): Promise<void> {
  if (location.noWorkTree === true) throw new NotAWorkTreeError()
  await requireDirectory(vfs, location)
}

/** Check the invocation before reading any objects or refs. */
async function prepared(ctx: Context, fl: FlagView, workTree: boolean) {
  // The mount root is the session's files' `mountOf`, the same answer a
  // runtime's guest gets.
  const vfs = requireVfs(ctx)
  const found = ctx.argv === undefined ? undefined : LOCATIONS.get(ctx.argv)
  const location = found ?? (await located(ctx, fl))
  if (ctx.argv !== undefined) LOCATIONS.set(ctx.argv, location)
  if (workTree) await requireWorkTree(vfs, location)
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

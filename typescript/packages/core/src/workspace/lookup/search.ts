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

import { ENOENT_REASON, isProgramInvocation } from '../../context/session_context.ts'
import { isFsError, isNoMount } from '../../errors/fs.ts'
import type { Runtime } from '../../runtime/base.ts'
import type { DispatchFn, RouteDecision } from '../../runtime/types.ts'
import { BIN_PREFIX, STANDARD_PATH } from '../../shell/constants.ts'
import { FileType, PathSpec, type FileStat } from '../../types.ts'
import { CycleError, parent, resolvePath } from '../../utils/path.ts'
import { rstripSlash, stripSlash } from '../../utils/slash.ts'
import type { NamespaceLinks, StatPath } from '../../view/types.ts'
import type { MountRegistry } from '../mount/registry.ts'
import type { SessionState } from '../session/session.ts'
import { envSnapshot, visibleEnv } from '../session/state.ts'
import { BASH_BUILTINS, KEYWORDS } from './constants.ts'
import { execs, lookup, program } from './lookup.ts'
import { Consumer, OffPath, type FoundFile } from './types.ts'

const EXECUTE_BITS = 0o111

/**
 * A stat through the op dispatcher, as the session sees each path,
 * answering null for a path that does not open. Mirrors Python's `stat_by`.
 */
export function statBy(dispatch: DispatchFn): StatPath {
  return async (path: string | PathSpec): Promise<FileStat | null> => {
    const target = path instanceof PathSpec ? path.virtual : path
    const at = target.lastIndexOf('/')
    const directory = at >= 0 ? target.slice(0, at + 1) : '/'
    try {
      const [found] = await dispatch(
        'stat',
        new PathSpec({ vfsPath: stripSlash(target), virtual: target, directory, resolved: true }),
      )
      return (found as FileStat | null) ?? null
    } catch (err) {
      if (!isFsError(err) && !isNoMount(err) && !(err instanceof CycleError)) throw err
      return null
    }
  }
}

/**
 * Whether bash's command search on PATH decides what runs `name`. bash runs
 * a function or one of its own builtins by name and looks every other word
 * without a slash up on PATH. A line a program runs (`env`, `xargs`) finds
 * no function or builtin of the shell's, so there every name is searched. A
 * name of several words (an installed CLI's `gws docs get`) is Mirage's own
 * and is not. Mirrors Python's `searches_path`.
 */
export function searchesPath(
  name: string,
  session: SessionState,
  registry: MountRegistry,
  routing?: RouteDecision<Runtime>,
): boolean {
  if (name === '' || name.includes('/') || name.includes(' ') || KEYWORDS.has(name)) return false
  if (isProgramInvocation(session)) return true
  const consumer = lookup(name, session, registry, routing)
  if (consumer === Consumer.FUNCTION) return false
  return !(consumer === Consumer.SESSION && BASH_BUILTINS.has(name))
}

/**
 * The files bash's command search finds for `name` on `path`, in PATH
 * order: the first that may run, or each of them with `every` (`type -a`).
 * Each entry is a directory: an empty one, or PATH unset (`path` null), is
 * the working directory, and a relative one is read from it. A directory
 * that does not open, or that holds a directory or nothing under the name,
 * is passed over. Where no file may run, the first one without an execute
 * bit is the answer, which then does not run. Mirrors Python's
 * `search_path`.
 */
export async function searchPath(
  name: string,
  session: SessionState,
  registry: MountRegistry,
  stat: StatPath,
  links: NamespaceLinks | null,
  path: string | null,
  every = false,
): Promise<FoundFile[]> {
  const found: FoundFile[] = []
  let denied: FoundFile | null = null
  for (const entry of path === null ? [''] : path.split(':')) {
    const spelled = entry === '' ? name : `${rstripSlash(entry)}/${name}`
    const file = await fileAt(spelled, session, registry, stat, links)
    if (file === null) continue
    if (!file.executable) {
      denied ??= file
      continue
    }
    found.push(file)
    if (!every) break
  }
  if (found.length === 0 && denied !== null && !every) return [denied]
  return found
}

/** The file one PATH entry holds under the name, null for none. */
async function fileAt(
  spelled: string,
  session: SessionState,
  registry: MountRegistry,
  stat: StatPath,
  links: NamespaceLinks | null,
): Promise<FoundFile | null> {
  const target = resolvePath(spelled, session.cwd)
  const held = followed(target, links)
  if (held === null) return null
  // /usr/bin holds Mirage's own programs, and no other file: a machine's
  // program shown beneath it is that machine's to search.
  if (parent(held) === BIN_PREFIX) {
    if (program(held.slice(held.lastIndexOf('/') + 1), session, registry) === null) return null
    return { path: spelled, executable: true, program: true }
  }
  if (registry.tryMountFor(held) === null) return null
  const found = await stat(target)
  if (found?.type !== FileType.FILE) return null
  const executable = found.mode !== null && (found.mode & EXECUTE_BITS) !== 0
  return { path: spelled, executable, program: false }
}

/** A path with the session's links followed, null for a link loop. */
function followed(target: string, links: NamespaceLinks | null): string | null {
  if (links === null) return target
  try {
    return links.follow(target)
  } catch (err) {
    if (!(err instanceof CycleError)) throw err
    return null
  }
}

/**
 * Whether a remembered file is one of Mirage's own programs, under
 * `/usr/bin`, which Mirage's layers run. Mirrors Python's `_is_program_file`.
 */
function isProgramFile(
  path: string,
  session: SessionState,
  registry: MountRegistry,
  links: NamespaceLinks | null,
): boolean {
  const held = followed(resolvePath(path, session.cwd), links)
  return (
    held !== null &&
    parent(held) === BIN_PREFIX &&
    program(held.slice(held.lastIndexOf('/') + 1), session, registry) !== null
  )
}

/** Options to `onPath`. */
export interface OnPathOptions {
  /** The line's placement. */
  readonly routing?: RouteDecision<Runtime> | undefined
  /** The PATH the command's prefix sets; null for the session's own. */
  readonly prefixPath?: string | null
  /**
   * The shell's own search, which passes over its functions and builtins and
   * keeps its table; false for `execvp`'s (`exec`, `find -exec`), which
   * searches every name and keeps nothing.
   */
  readonly shell?: boolean
  /**
   * Search the PATH the environment exports, as a program that execs the
   * name does (`env`, `find -exec`); false reads the shell's own PATH, as a
   * line a program runs does not.
   */
  readonly environ?: boolean
}

/**
 * What the command search answers for a word about to run: a file in the
 * workspace, which runs as its path would, or `OffPath.MISSING` for a name
 * only Mirage's own programs answer to while PATH reaches none of them
 * (`PATH=/opt grep`). Null leaves the name to Mirage's layers: a function or
 * builtin, Mirage's own program found where PATH reaches `/usr/bin`, or a
 * name nothing on PATH holds that a machine may still run.
 *
 * The shell remembers where it found a name (`hash`) and runs it from there
 * again without searching, the file gone or not, counting each time. A
 * command whose prefix sets PATH (`PATH=/opt tool`) is searched on that PATH
 * and remembered nowhere, and a line a program runs is searched by that
 * program, past the shell's table, on the PATH it was handed: the one the
 * environment exports, or the standard one (`/bin:/usr/bin`, glibc's) where
 * it exports none, as a session's own PATH is held unexported. Mirrors
 * Python's `on_path`.
 */
export async function onPath(
  name: string,
  session: SessionState,
  registry: MountRegistry,
  stat: StatPath,
  links: NamespaceLinks | null,
  options: OnPathOptions = {},
): Promise<FoundFile | OffPath | null> {
  const shell = options.shell ?? true
  const prefixPath = options.prefixPath ?? null
  if (shell && !searchesPath(name, session, registry, options.routing)) return null
  if (name === '' || name.includes('/')) return null
  session.syncHash()
  const environ = (options.environ ?? false) || isProgramInvocation(session)
  const remember = shell && prefixPath === null && !environ
  const hashed = remember ? session.commandHash.get(name) : undefined
  if (hashed !== undefined) {
    session.commandHash.set(name, { path: hashed.path, hits: hashed.hits + 1 })
    if (isProgramFile(hashed.path, session, registry, links)) return null
    return { path: hashed.path, executable: true, program: false }
  }
  let path: string | null
  if (prefixPath !== null) path = prefixPath
  else if (environ) path = envSnapshot(session).PATH ?? STANDARD_PATH
  else path = visibleEnv(session).PATH ?? null
  const found = await searchPath(name, session, registry, stat, links, path)
  const file = found[0]
  if (file === undefined) {
    return program(name, session, registry) !== null ? OffPath.MISSING : null
  }
  if (remember && file.executable) session.commandHash.set(name, { path: file.path, hits: 1 })
  return file.program ? null : file
}

/**
 * Why a program that execs a name (`xargs`, `timeout`, `nohup`) cannot run
 * it, in `execvp`'s words, null when it runs. PATH is searched as `execvp`
 * searches it, the one the environment exports: a file without an execute
 * bit is `Permission denied`, and a name PATH reaches none of Mirage's
 * programs for is `No such file or directory`. A name PATH holds no file
 * for is left to what Mirage runs by name (`execs`). A word with a slash is
 * the caller's to stat. Mirrors Python's `exec_failure`.
 */
export async function execFailure(
  name: string,
  session: SessionState,
  registry: MountRegistry,
  stat: StatPath,
): Promise<string | null> {
  if (name.includes('/')) return null
  const found = await onPath(name, session, registry, stat, null, { shell: false, environ: true })
  if (found !== null && found !== OffPath.MISSING) {
    return found.executable ? null : 'Permission denied'
  }
  if (found === OffPath.MISSING || !execs(name, session, registry)) return ENOENT_REASON
  return null
}

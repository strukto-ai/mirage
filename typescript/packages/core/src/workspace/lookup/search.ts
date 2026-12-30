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

import { isProgramInvocation, takesPinnedHead } from '../../context/session_context.ts'
import { isFsError, isNoMount } from '../../errors/fs.ts'
import type { Runtime } from '../../runtime/base.ts'
import type { DispatchFn, RouteDecision } from '../../runtime/types.ts'
import { BIN_PREFIX, SET_OPTION_DEFAULTS, STANDARD_PATH } from '../../shell/constants.ts'
import { FileType, PathSpec, WritePolicy, type FileStat } from '../../types.ts'
import { mountKey } from '../../utils/key_prefix.ts'
import { parent, resolvePath } from '../../utils/path.ts'
import { rstripSlash, stripSlash } from '../../utils/slash.ts'
import { MachineVFS } from '../../vfs/machine/machine.ts'
import { RAMVFS } from '../../vfs/ram/ram.ts'
import type { NamespaceLinks, StatPath } from '../../view/types.ts'
import type { MountRegistry } from '../mount/registry.ts'
import type { SessionState } from '../session/session.ts'
import { envSnapshot, visibleEnv } from '../session/state.ts'
import { BASH_BUILTINS, KEYWORDS } from './constants.ts'
import { execs, lookup, program } from './lookup.ts'
import { Consumer, OffPath, type FoundFile } from './types.ts'
import { getLogger } from '../../utils/log.ts'
import { CycleError } from '../../utils/errors.ts'
import { ENOENT_REASON } from '../../context/constants.ts'

const logger = getLogger('mirage.workspace.lookup.search')

const EXECUTE_BITS = 0o111

/**
 * Whether the loader runs a file: a regular file carrying an execute bit,
 * any of the three. A directory, a pipe or a device never runs; a file whose
 * backend keeps no mode shows `644` and has no bit until `chmod` gives it
 * one. Mirrors Python's `executable`.
 */
export function executable(row: FileStat): boolean {
  return row.type === FileType.FILE && row.mode !== null && (row.mode & EXECUTE_BITS) !== 0
}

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
      logger.debug?.(`${target} does not open: ${(err as Error).message}`)
      return null
    }
  }
}

/**
 * Whether the shell remembers where it found commands: bash's `hashall`, on
 * until `set +h` turns it off. Mirrors Python's `hashing`.
 */
export function hashing(session: SessionState): boolean {
  return session.shellOptions.hashall ?? SET_OPTION_DEFAULTS.get('hashall') ?? true
}

/**
 * Whether bash's command search on PATH decides what runs `name`. bash runs
 * a function or one of its own builtins by name and looks every other word
 * without a slash up on PATH. A line a program runs (`env`, `xargs`) finds
 * no function or builtin of the shell's, so there every name is searched.
 * Mirrors Python's `searches_path`.
 */
export function searchesPath(
  name: string,
  session: SessionState,
  registry: MountRegistry,
  routing?: RouteDecision<Runtime>,
): boolean {
  if (name === '' || name.includes('/') || KEYWORDS.has(name)) return false
  if (isProgramInvocation(session)) return true
  const consumer = lookup(name, session, registry, routing)
  if (consumer === Consumer.FUNCTION) return false
  return !(consumer === Consumer.SESSION && BASH_BUILTINS.has(name))
}

/**
 * The files bash's command search finds for `name` on `path`, in PATH
 * order: the first that may run, or each of them with `every` (`type -a`).
 * Each entry is a directory, a relative one read from the working directory
 * and an empty one the working directory itself, spelled `./name`. A PATH
 * empty or unset (`path` null) searches the working directory under the
 * bare name. A directory that does not open, or that holds a directory or
 * nothing under the name, is passed over. Where no file may run, the first
 * one without an execute bit is the answer, which then does not run. A file
 * found in an entry after one for the working directory is marked
 * `pastDot`. Mirrors Python's `search_path`.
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
  let pastDot = false
  for (const entry of path !== null && path !== '' ? path.split(':') : [null]) {
    const spelledAs = entry === null ? name : spelled(entry, name)
    let file = await fileAt(spelledAs, session, registry, stat, links)
    if (file !== null && pastDot) file = { ...file, pastDot: true }
    pastDot ||= entry !== null && (entry === '' || rstripSlash(entry) === '.')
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

/**
 * A name under one PATH entry, as bash spells it: `./name` for an empty
 * entry, the working directory. Mirrors Python's `_spelled`.
 */
function spelled(entry: string, name: string): string {
  return entry === '' ? `./${name}` : `${rstripSlash(entry)}/${name}`
}

/**
 * The file one PATH entry holds under the name, null for none. A file runs
 * when it carries an execute bit. One whose mount keeps no mode reads as
 * `ls -l` and `test -x` read it, 644, so it runs from PATH once `chmod +x`
 * gives it a mode. An entry a machine answers for holds nothing here, its own
 * mount or one the `/usr/bin` view shows (`/usr/bin/vendor`): the machine
 * searches its own PATH for the programs it runs, and asking it would wake it
 * for a name Mirage answers from `/usr/bin`. A file the shell's table names
 * (`hash -p ./tool t`, `pinned`), or one a link of Mirage's own leads to
 * (`/workspace/bin/hello -> /opt/tools/hello.sh`), is the user's own pick,
 * and is read wherever it lies. Mirrors Python's `_file_at`.
 */
async function fileAt(
  spelledAs: string,
  session: SessionState,
  registry: MountRegistry,
  stat: StatPath,
  links: NamespaceLinks | null,
  pinned = false,
): Promise<FoundFile | null> {
  const target = resolvePath(spelledAs, session.cwd)
  const held = followed(target, links)
  if (held === null) return null
  // /usr/bin holds Mirage's own programs, and no other file: a machine's
  // program shown beneath it is that machine's to search.
  if (parent(held) === BIN_PREFIX) {
    const name = held.slice(held.lastIndexOf('/') + 1)
    if (program(name, session, registry) === null) return null
    return { path: spelledAs, executable: true, program: name, pastDot: false }
  }
  const mount = registry.mountHolding(held)
  if (mount === null) return null
  if (!pinned && held === target && mount.vfs instanceof MachineVFS) return null
  // Most of PATH's directories hold nothing, which RAM says at once; a
  // command's own staged files are not in it yet.
  if (
    mount.vfs.constructor === RAMVFS &&
    mount.write !== WritePolicy.STAGED &&
    !(mount.vfs as RAMVFS).store.files.has(`/${mountKey(held, rstripSlash(mount.prefix))}`)
  )
    return null
  const found = await stat(target)
  if (found?.type !== FileType.FILE) return null
  return { path: spelledAs, executable: executable(found), program: null, pastDot: false }
}

/** A path with the session's links followed, null for a link loop. */
function followed(target: string, links: NamespaceLinks | null): string | null {
  if (links === null) return target
  try {
    return links.follow(target)
  } catch (err) {
    if (!(err instanceof CycleError)) throw err
    logger.debug?.(`a link loop on PATH holds no program: ${err.message}`)
    return null
  }
}

/**
 * Where the shell's table sends `name`, each look-up counted as a hit; null
 * when it holds nothing for the name, or nothing that runs where the shell
 * now is, which the caller searches PATH for again.
 *
 * bash runs a remembered file again without searching, the file gone or
 * not, and looks afresh in three places. A file it found through an entry
 * for the working directory (`./tool`) is read from there each time, and
 * answers nothing once none runs there. Any other relative file (`hash -p
 * bin/tool`) runs from the working directory (`./bin/tool`) while one runs
 * there, else as remembered. One found in an entry after one for the working
 * directory gives way to `./name` while the working directory holds one that
 * runs. Nothing is remembered while hashing is off (`set +h`). Mirrors
 * Python's `remembered`.
 */
export async function remembered(
  name: string,
  session: SessionState,
  registry: MountRegistry,
  stat: StatPath,
  links: NamespaceLinks | null,
): Promise<FoundFile | null> {
  const hashed = hashing(session) ? session.commandHash.get(name) : undefined
  if (hashed === undefined) return null
  session.commandHash.set(name, { ...hashed, hits: hashed.hits + 1 })
  const path = hashed.path
  if (path.startsWith('./') && !path.slice(2).includes('/')) {
    const file = await fileAt(path, session, registry, stat, links, true)
    return file?.executable === true ? file : null
  }
  let here: string | null = null
  if (!path.startsWith('/')) here = path.startsWith('./') ? null : `./${path}`
  else if (hashed.pastDot) here = `./${name}`
  if (here !== null) {
    const file = await fileAt(here, session, registry, stat, links, !path.startsWith('/'))
    if (file?.executable === true) return file
  }
  return {
    path,
    executable: true,
    program: programAt(path, session, registry, links),
    pastDot: false,
  }
}

/**
 * The name of Mirage's own program a remembered file is, under `/usr/bin`;
 * null for a file of the workspace. Mirrors Python's `_program_at`.
 */
function programAt(
  path: string,
  session: SessionState,
  registry: MountRegistry,
  links: NamespaceLinks | null,
): string | null {
  const held = followed(resolvePath(path, session.cwd), links)
  if (held === null || parent(held) !== BIN_PREFIX) return null
  const name = held.slice(held.lastIndexOf('/') + 1)
  return program(name, session, registry) !== null ? name : null
}

/** Options to `onPath`. */
export interface OnPathOptions {
  /** The line's placement. */
  readonly routing?: RouteDecision<Runtime> | undefined
  /** The PATH the command's prefix sets; null for the session's own. */
  readonly prefixPath?: string | null
  /**
   * The shell running a command, which passes over its functions and
   * builtins; false for its `exec` and for `execvp` (`find -exec`), which
   * search every name.
   */
  readonly shell?: boolean
  /**
   * Search the PATH the environment exports, as a program that execs the
   * name does (`env`, `find -exec`); false reads the shell's own PATH and its
   * table, as a line a program runs does not.
   */
  readonly environ?: boolean
}

/**
 * What the command search answers for a word about to run: a file in the
 * workspace, which runs as its path would, or `OffPath.MISSING` for a name
 * only Mirage's own programs answer to while PATH reaches none of them
 * (`PATH=/opt grep`). Null leaves the name to Mirage's layers: a function or
 * builtin, Mirage's own program of that name found where PATH reaches
 * `/usr/bin`, a head a run already chose (`pinHead`), or a name nothing on
 * PATH holds that a machine may still run, or holds only a file that may not
 * run while a machine takes the name. A name a machine takes by name
 * (`@python` takes `python3`) is the machine's to search for on its own PATH,
 * so a PATH without `/usr/bin` leaves it to the machine. A file that is
 * Mirage's program under another name (`hash -p /usr/bin/printf p`) runs by
 * its path.
 *
 * The shell remembers where it found a name (`hash`, while hashing is on)
 * and runs it from there again (`remembered`). A command whose prefix sets
 * PATH (`PATH=/opt tool`) is searched on that PATH and remembered nowhere,
 * as is a PATH empty or unset, and a line a program runs is searched by that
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
  if (takesPinnedHead(name)) return null
  const shell = options.shell ?? true
  const prefixPath = options.prefixPath ?? null
  if (shell && !searchesPath(name, session, registry, options.routing)) return null
  if (name === '' || name.includes('/')) return null
  session.syncHash()
  const environ = (options.environ ?? false) || isProgramInvocation(session)
  const remember = prefixPath === null && !environ
  if (remember) {
    const hashed = await remembered(name, session, registry, stat, links)
    if (hashed !== null) return hashed.program === name ? null : hashed
  }
  let path: string | null
  if (prefixPath !== null) path = prefixPath
  else if (environ) path = envSnapshot(session).PATH ?? STANDARD_PATH
  else path = visibleEnv(session).PATH ?? null
  const found = await searchPath(name, session, registry, stat, links, path)
  const file = found[0]
  if (file === undefined) {
    const bindings = options.routing?.bindings ?? registry.runtimeBindings
    if (
      Object.hasOwn(bindings, name) &&
      lookup(name, session, registry, options.routing) === Consumer.EXTERNAL
    ) {
      return null
    }
    return program(name, session, registry) !== null ? OffPath.MISSING : null
  }
  if (!file.executable && lookup(name, session, registry, options.routing) === Consumer.EXTERNAL) {
    return null
  }
  if (remember && path !== null && path !== '' && file.executable && hashing(session)) {
    session.commandHash.set(name, { path: file.path, hits: 1, pastDot: file.pastDot })
  }
  return file.program === name ? null : file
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
  links: NamespaceLinks | null,
): Promise<string | null> {
  if (name.includes('/')) return null
  const found = await onPath(name, session, registry, stat, links, { shell: false, environ: true })
  if (found !== null && found !== OffPath.MISSING) {
    return found.executable ? null : 'Permission denied'
  }
  if (found === OffPath.MISSING || !execs(name, session, registry)) return ENOENT_REASON
  return null
}

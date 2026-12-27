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

import { posixPhrase } from '../../../../errors/posix.ts'
import type { FsCondition } from '../../../../errors/types.ts'
import { IOResult } from '../../../../io/types.ts'
import { decodeText, encodeText } from '../../../../shell/bytes.ts'
import { type FileStat, FileType, type PathSpec } from '../../../../types.ts'
import { compareCodePoints } from '../../../../utils/sort.ts'
import type { Files } from '../../../../workspace/files.ts'
import { stageChanges } from './add.ts'
import { gitlinks, headEntries, workChanges } from './changes.ts'
import { type ConfigLine, configEdit, configLinesOf, physicalLines } from './config.ts'
import { GIT_DIR, GITLINK } from './constants.ts'
import { followGitfile } from './discover.ts'
import { embeddedLocation } from './embedded.ts'
import { BadConfigHeaderError, BadConfigLineError, GitError } from './errors.ts'
import { configLines } from './fs.ts'
import { readIndex } from './index_file.ts'
import { ensureDir, lstat, readNames, readOptional, renamePath, statOf, writeFile } from './io.ts'
import { visiblePath } from './pathspec.ts'
import { relativePath } from './render.ts'
import { openRepo, readBlobBytes, type Repo } from './repo.ts'
import { checkRules, refuseEscapes } from './seen.ts'
import type { IndexState, StagedEntry, WorkTree } from './types.ts'
import { withoutSection } from './util.ts'

const GITMODULES = '.gitmodules'
const SECTION = 'submodule'

/** The paths the index holds as other repositories, unmerged ones too. */
export function submodules(state: IndexState): Set<string> {
  const found = gitlinks(state)
  for (const [path, { ancestor, this: ours, other }] of state.conflicts)
    if ([ancestor, ours, other].some((stage) => stage?.mode === GITLINK)) found.add(path)
  return found
}

/** What a walk that met only `.gitmodules` found. */
function only(info: FileStat): WorkTree {
  return {
    files: new Map([[GITMODULES, info]]),
    untracked: [],
    ignored: [],
    caught: [],
    repos: [],
  }
}

/**
 * Refuse to move or remove a submodule while `.gitmodules` has edits the index
 * lacks, or where a rule keeps that file from the command.
 *
 * @param vfs the session's files
 * @param repo the opened repository
 * @param state the index
 * @param refusal how the verb words it
 */
export async function checkModules(
  vfs: Files,
  repo: Repo,
  state: IndexState,
  refusal: string,
): Promise<void> {
  const { location } = repo
  const info = await lstat(vfs, location.worktree.join(GITMODULES))
  if (info === null) return
  checkRules(location, GITMODULES)
  const entry = state.entries.get(GITMODULES)
  if (entry === undefined) return
  const entries = new Map([[GITMODULES, entry]])
  const changes = await workChanges(repo, vfs, location.worktree, entries, only(info))
  if (changes.size > 0) throw new GitError(refusal)
}

/** The value of the variable on one line of a config file. */
async function value(raw: readonly string[], line: ConfigLine): Promise<string | null> {
  const [first = '', ...rest] = raw.slice(line.start, line.end)
  const parts = [first.slice(line.headerEnd ?? 0), ...rest]
  if (parts[0]?.includes('=') !== true) return null
  // The parser reads one physical line, so a value that runs on is joined first.
  const last = parts.length - 1
  const text = parts.map((part, at) => (at < last ? part.replace(/\\\r?\n$/, '') : part)).join('')
  return (await configLines(`[x]\n${text}`))[0]?.value ?? ''
}

/**
 * The name `.gitmodules` gives the submodule at each path.
 *
 * A name's last path counts, and a path's last name. A name that would lead out
 * of `.git/modules` is left out, with a warning for each of its variables, as is
 * a path that reads as an option. Only `path` is read: git checks the values of
 * the other keys too. A line git cannot read is refused by its number. Pinned
 * against git 2.50.1.
 *
 * @param data the file
 * @param shown the file as git names it
 * @param warned what the verb says on stderr, added to
 */
export async function submoduleNames(
  data: Uint8Array,
  shown: string,
  warned: string[],
): Promise<Map<string, string>> {
  const raw = physicalLines(decodeText(data))
  let lines: ConfigLine[]
  try {
    lines = configLinesOf(raw, shown)
  } catch (err) {
    if (err instanceof BadConfigHeaderError) throw new BadConfigLineError(err.line, shown)
    throw err
  }
  const paths = new Map<string, string>()
  let name: string | null = null
  for (const line of lines) {
    if (line.header !== undefined)
      name = line.header[0].startsWith(`${SECTION}.`)
        ? line.header[0].slice(SECTION.length + 1)
        : null
    if (line.name === undefined || name === null) continue
    if (name === '' || name.split(/[/\\]/).includes('..')) {
      warned.push(`warning: ignoring suspicious submodule name: ${name}\n`)
      continue
    }
    if (line.name !== 'path') continue
    const path = await value(raw, line)
    if (path === null) {
      warned.push(`error: missing value for '${SECTION}.${name}.path'\n`)
      throw new BadConfigLineError(line.end, shown)
    }
    if (path.startsWith('-')) {
      warned.push(
        `warning: ignoring '${SECTION}.${name}.path' which may be interpreted as a command-line option: ${path}\n`,
      )
      continue
    }
    paths.delete(name)
    paths.set(name, path)
  }
  return new Map([...paths].map(([owner, path]) => [path, owner]))
}

/**
 * The submodules' names, from `.gitmodules` in the work tree, else from the one
 * in the index, else from HEAD's.
 */
async function recordedNames(
  vfs: Files,
  repo: Repo,
  state: IndexState,
  warned: string[],
): Promise<Map<string, string>> {
  const path = repo.location.worktree.join(GITMODULES)
  const data = await readOptional(vfs, path)
  if (data !== null) return submoduleNames(data, `file ${path.virtual}`, warned)
  if (!visiblePath(repo.location, GITMODULES)) return new Map()
  checkRules(repo.location, GITMODULES)
  const oid = state.entries.get(GITMODULES)?.oid ?? (await headEntries(repo))?.get(GITMODULES)?.oid
  if (oid === undefined) return new Map()
  return submoduleNames(await readBlobBytes(repo, oid), `blob ${oid}`, warned)
}

/**
 * Point a submodule's folder and its git directory at each other.
 *
 * @param vfs the session's files
 * @param folder the submodule's folder
 * @param gitdir its git directory
 * @param warned what the verb says on stderr, added to
 */
export async function tie(
  vfs: Files,
  folder: PathSpec,
  gitdir: PathSpec,
  warned: string[],
): Promise<void> {
  const [here, home] = [folder.virtual.slice(1), gitdir.virtual.slice(1)]
  await writeFile(vfs, folder.join(GIT_DIR), encodeText(`gitdir: ${relativePath(home, here)}\n`))
  const config = gitdir.join('config')
  const key = 'core.worktree'
  const back = relativePath(here, home)
  const edited = configEdit(
    decodeText((await readOptional(vfs, config)) ?? new Uint8Array()),
    key,
    back,
    false,
    `file ${config.virtual}`,
  )
  if (edited instanceof IOResult) {
    warned.push(`warning: ${key} has multiple values\n`)
    throw new GitError(`could not set '${key}' to '${back}'`)
  }
  await writeFile(vfs, config, encodeText(edited))
}

/**
 * The git directories outside a submodule's folder that `.git` files in it name,
 * its own and those of the submodules inside it: where each file's folder is
 * below this one, and the git directory.
 *
 * `tie` brings them up to date once the folder has moved, since they are
 * relative.
 *
 * @param vfs the session's files
 * @param folder the submodule's folder
 * @param shown the folder as git names it
 */
export async function pointers(
  vfs: Files,
  folder: PathSpec,
  shown: string,
): Promise<[string, PathSpec][]> {
  const pointer = folder.join(GIT_DIR)
  const info = await statOf(vfs, pointer)
  if (info === null || info.type === FileType.DIRECTORY) return []
  const gitdir = await followGitfile(vfs, pointer, `${shown}/${GIT_DIR}`, true)
  const found: [string, PathSpec][] = [['', gitdir]]
  const held = await readIndex({ location: { gitdir } }, vfs)
  for (const name of [...gitlinks(held)].sort(compareCodePoints))
    for (const [inner, at] of await pointers(vfs, folder.join(name), `${shown}/${name}`))
      found.push([inner === '' ? name : `${name}/${inner}`, at])
  return found
}

/**
 * Take the history of submodules out of their folders, before those go.
 *
 * One that keeps a `.git` folder of its own has it moved to
 * `.git/modules/<name>`, as git does, and is refused when `.gitmodules` has no
 * name for it: its history would go with the folder. The submodules inside it are
 * next. What has moved stays moved when the line is refused later. Pinned against
 * git 2.50.1.
 *
 * @param vfs the session's files
 * @param repo the opened repository
 * @param state its index
 * @param paths the submodules, in index order
 * @param warned what the verb says on stderr, added to
 * @param above the way to this repository from the one the line is about, ending
 *   in a slash unless it is empty
 */
export async function absorb(
  vfs: Files,
  repo: Repo,
  state: IndexState,
  paths: readonly string[],
  warned: string[],
  above = '',
): Promise<void> {
  let names: Map<string, string> | null = null
  for (const path of paths) {
    const folder = repo.location.worktree.join(path)
    const own = folder.join(GIT_DIR)
    const info = await statOf(vfs, own)
    if (info === null) continue
    if (info.type === FileType.DIRECTORY) {
      names ??= await recordedNames(vfs, repo, state, warned)
      const name = names.get(path)
      if (name === undefined) throw new GitError(`could not lookup name for submodule '${path}'`)
      if ((await embeddedLocation(vfs, folder)) === null)
        throw new GitError(
          `could not open '${path}/${GIT_DIR}' for writing: ${posixPhrase('EISDIR')}`,
        )
      const home = repo.location.gitdir.join(`modules/${name}`)
      warned.push(
        `Migrating git directory of '${above}${path}' from\n'${own.virtual}' to\n'${home.virtual}'\n`,
      )
      let refusal: FsCondition | null = null
      if ((await readNames(vfs, home)).length > 0) refusal = 'ENOTEMPTY'
      else if (vfs.mountOf(own) !== vfs.mountOf(home)) refusal = 'EXDEV'
      if (refusal !== null)
        throw new GitError(
          `could not migrate git directory from '${own.virtual}' to '${home.virtual}': ${posixPhrase(refusal)}`,
        )
      await refuseEscapes(vfs, own, home)
      await ensureDir(vfs, home.parent)
      await renamePath(vfs, own, home)
      await tie(vfs, folder, home, warned)
    }
    const location = await embeddedLocation(vfs, folder)
    if (location === null) continue
    const inner = await openRepo(vfs, location)
    const held = await readIndex(inner, vfs)
    const below = [...gitlinks(held)].sort(compareCodePoints)
    if (below.length === 0) continue
    try {
      await absorb(vfs, inner, held, below, warned, `${above}${path}/`)
    } catch (err) {
      if (!(err instanceof GitError)) throw err
      warned.push(`fatal: ${err.message}\n`)
      throw new GitError(`could not recurse into submodule '${path}'`)
    }
  }
}

/**
 * Have `.gitmodules` follow a submodule that has moved or gone, and say whether
 * the file is now to be staged.
 *
 * The path is rewritten where it stands, or the section taken out, and every
 * other line stays. Without the file there is nothing to do, and without a
 * section for the path a warning. Pinned against git 2.50.1.
 *
 * @param vfs the session's files
 * @param repo the opened repository
 * @param state the index
 * @param path where the submodule was, repository-relative
 * @param destination where it is now, null when it is gone
 * @param warned what the verb says on stderr, added to
 */
export async function editSection(
  vfs: Files,
  repo: Repo,
  state: IndexState,
  path: string,
  destination: string | null,
  warned: string[],
): Promise<boolean> {
  const file = repo.location.worktree.join(GITMODULES)
  const data = await readOptional(vfs, file)
  if (data === null) return false
  if (state.conflicts.has(GITMODULES))
    throw new GitError(`Cannot change unmerged ${GITMODULES}, resolve merge conflicts first`)
  const shown = `file ${file.virtual}`
  const name = (await submoduleNames(data, shown, warned)).get(path)
  if (name === undefined) {
    warned.push(`warning: Could not find section in ${GITMODULES} where path=${path}\n`)
    return false
  }
  if (destination === null) {
    await vfs.write(file, encodeText(withoutSection(decodeText(data), SECTION, name)))
    return true
  }
  const key = `${SECTION}.${name}.path`
  const edited = configEdit(decodeText(data), key, destination, false, shown)
  if (edited instanceof IOResult) {
    warned.push(`warning: ${key} has multiple values\n`)
    return false
  }
  await vfs.write(file, encodeText(edited))
  return true
}

/** What to stage for `.gitmodules` as it stands. */
export async function stageModules(
  vfs: Files,
  repo: Repo,
  state: IndexState,
): Promise<Map<string, StagedEntry>> {
  const info = await lstat(vfs, repo.location.worktree.join(GITMODULES))
  if (info === null) throw new GitError(`unable to stat '${GITMODULES}': ${posixPhrase('ENOENT')}`)
  const [staged] = await stageChanges(
    repo,
    vfs,
    state.entries,
    only(info),
    new Set([GITMODULES]),
    new Set(),
  )
  return staged
}

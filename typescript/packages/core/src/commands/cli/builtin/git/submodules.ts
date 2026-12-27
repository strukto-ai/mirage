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

import { getAdmission } from '../../../../context/session_context.ts'
import { posixPhrase } from '../../../../errors/posix.ts'
import type { FsCondition } from '../../../../errors/types.ts'
import { IOResult } from '../../../../io/types.ts'
import { decodeText, encodeText } from '../../../../shell/bytes.ts'
import { type FileStat, FileType, PathSpec } from '../../../../types.ts'
import { underPath } from '../../../../utils/key_prefix.ts'
import { compareCodePoints } from '../../../../utils/sort.ts'
import { type Files, readerOf } from '../../../../workspace/files.ts'
import { stageChanges } from './add.ts'
import { gitlinks, headEntries, workChanges } from './changes.ts'
import { type ConfigLine, configEdit, configLinesOf, physicalLines } from './config.ts'
import { GIT_DIR, GITLINK } from './constants.ts'
import { commonDir, followGitfile } from './discover.ts'
import { embeddedLocation } from './embedded.ts'
import {
  BadConfigHeaderError,
  BadConfigLineError,
  GitError,
  InvalidGitFileError,
  NotARepositoryError,
} from './errors.ts'
import { configLines } from './fs.ts'
import { readIndex } from './index_file.ts'
import { ensureDir, lstat, readNames, readOptional, renamePath, statOf, writeFile } from './io.ts'
import { pathspecPatterns, pathspecSelects, visiblePath } from './pathspec.ts'
import { relativePath } from './render.ts'
import { configValues, openRepo, readBlobBytes, type Repo } from './repo.ts'
import { checkPlace, checkRules, refuseEscapes } from './seen.ts'
import type { IndexState, RepoLocation, StagedEntry, WorkTree } from './types.ts'
import { gitBool, withoutSection } from './util.ts'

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
 *
 * @param vfs the session's files
 * @param repo the opened repository
 * @param state the index
 * @param warned what the verb says on stderr, added to
 * @param landing where the work tree is when a refusal names the file, where it is
 *   now by default
 */
async function recordedNames(
  vfs: Files,
  repo: Repo,
  state: IndexState,
  warned: string[],
  landing: PathSpec = repo.location.worktree,
): Promise<Map<string, string>> {
  const data = await readOptional(vfs, repo.location.worktree.join(GITMODULES))
  if (data !== null) return submoduleNames(data, `file ${landing.join(GITMODULES).virtual}`, warned)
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
 * The `.git` files of a submodule and of those inside it, which name git
 * directories outside its folder and move with it.
 */
export interface Links {
  /** The git directories, each with where the folder it belongs to is below the submodule's. */
  readonly places: [string, PathSpec][]
  /** What git says on stderr as it looks for the ones inside, once the folder has moved. */
  readonly warned: string[]
  /** What stops it there. */
  fault: GitError | null
}

/**
 * What names a submodule's folder and will have to name its new one, looked up
 * before it moves. One whose own `.git` file leads to no repository throws.
 *
 * @param vfs the session's files
 * @param location the repository it is in
 * @param path the submodule, repository-relative
 * @param landing repository-relative path it moves to
 */
export async function links(
  vfs: Files,
  location: RepoLocation,
  path: string,
  landing: string,
): Promise<Links> {
  const found: Links = { places: [], warned: [], fault: null }
  const folder = location.worktree.join(path)
  const pointer = folder.join(GIT_DIR)
  const info = await statOf(vfs, pointer)
  if (info === null || info.type === FileType.DIRECTORY) return found
  const gitdir = await followGitfile(vfs, pointer, `${path}/${GIT_DIR}`, true)
  found.places.push(['', gitdir])
  const { mountRoot, overrides = [] } = location
  const inner = { gitdir, commondir: gitdir, worktree: folder, mountRoot, vfs, overrides }
  try {
    await linksInside(vfs, inner, location.worktree.join(landing), found)
  } catch (err) {
    if (!(err instanceof GitError)) throw err
    found.fault = err
  }
  return found
}

/** The submodules in a repository that the session sees, in order. */
function seenInside(location: RepoLocation, state: IndexState): string[] {
  return [...gitlinks(state)].filter((path) => visiblePath(location, path)).sort(compareCodePoints)
}

/**
 * Add the links of the submodules inside one.
 *
 * One in use is found by its name, whatever its `.git` file says (git 2.50.1). git
 * leaves those of the others behind, which breaks them; here they follow too where
 * that file leads to a repository.
 *
 * @param vfs the session's files
 * @param location the submodule's own repository
 * @param landing where its folder moves to
 * @param found added to
 * @param above the way to it from the one that moves, ending in a slash unless it
 *   is empty
 */
async function linksInside(
  vfs: Files,
  location: RepoLocation,
  landing: PathSpec,
  found: Links,
  above = '',
): Promise<void> {
  const state = await readIndex({ location }, vfs)
  const within = seenInside(location, state)
  if (within.length === 0) return
  const names = await recordedNames(
    vfs,
    await openRepo(vfs, location),
    state,
    found.warned,
    landing,
  )
  for (const path of within) {
    const folder = location.worktree.join(path)
    const name = names.get(path)
    let gitdir: PathSpec
    if (name !== undefined && (await inUse(vfs, location, name, path)))
      gitdir = location.gitdir.join(`modules/${name}`)
    else {
      const own = await statOf(vfs, folder.join(GIT_DIR))
      if (own === null || own.type === FileType.DIRECTORY) continue
      try {
        gitdir = await followGitfile(vfs, folder.join(GIT_DIR), undefined, true)
      } catch (err) {
        if (err instanceof InvalidGitFileError || err instanceof NotARepositoryError) continue
        throw err
      }
    }
    found.places.push([`${above}${path}`, gitdir])
    const inner = { ...location, gitdir, commondir: gitdir, worktree: folder }
    await linksInside(vfs, inner, landing.join(path), found, `${above}${path}/`)
  }
}

/**
 * Whether git counts a submodule as active (gitsubmodules(7)): by its own
 * `active`, else by the pathspecs of `submodule.active`, else by whether it has a
 * `url`.
 *
 * @param vfs the session's files
 * @param location the repository it is in
 * @param name its name
 * @param path where it is, repository-relative
 */
async function inUse(
  vfs: Files,
  location: RepoLocation,
  name: string,
  path: string,
): Promise<boolean> {
  const own = await configValues(vfs, location, `${SECTION}.${name}.active`)
  if (own.length > 0) return gitBool(own, `${SECTION}.${name}.active`, false)
  const specs = await configValues(vfs, location, `${SECTION}.active`)
  if (specs.length > 0)
    return pathspecSelects(path, pathspecPatterns(location, location.worktree.virtual, specs))
  return (await configValues(vfs, location, `${SECTION}.${name}.url`)).length > 0
}

/**
 * Tie a submodule that has moved to its git directory again, and those inside it
 * to theirs. Where git goes no further it throws, with the folder already moved.
 *
 * @param vfs the session's files
 * @param folder where the submodule is now
 * @param moved what names it
 * @param warned what the verb says on stderr, added to
 */
export async function relink(
  vfs: Files,
  folder: PathSpec,
  moved: Links,
  warned: string[],
): Promise<void> {
  warned.push(...moved.warned)
  for (const [below, gitdir] of moved.places) {
    const at = below === '' ? folder : folder.join(below)
    if (below !== '') {
      const own = at.join(GIT_DIR)
      if ((await statOf(vfs, own))?.type === FileType.DIRECTORY)
        throw new GitError(`could not open '${own.virtual}' for writing: ${posixPhrase('EISDIR')}`)
      await ensureDir(vfs, at)
      await ensureDir(vfs, gitdir)
    }
    await tie(vfs, at, gitdir, warned)
  }
  if (moved.fault !== null) throw moved.fault
}

/**
 * Take the history of submodules out of their folders, before those go.
 *
 * One that keeps a `.git` folder of its own has it moved to
 * `.git/modules/<name>`, as git does, and is refused when `.gitmodules` has no
 * name for it: its history would go with the folder. The submodules inside it are
 * next, and one whose `.git` file then leads nowhere is linked again by its name.
 * What has moved stays moved when the line is refused later. Pinned against git
 * 2.50.1.
 *
 * @param vfs the session's files
 * @param repo the opened repository
 * @param state its index
 * @param paths the submodules, in index order
 * @param warned what the verb says on stderr, added to
 */
export async function absorb(
  vfs: Files,
  repo: Repo,
  state: IndexState,
  paths: readonly string[],
  warned: string[],
): Promise<void> {
  const { gitdir } = repo.location
  if (getAdmission() !== null)
    // The rules are asked about every place before anything moves. What stops git
    // on the way is told once it gets there.
    try {
      await absorbInto(vfs, repo, state, paths, [], gitdir, [])
    } catch (err) {
      if (!(err instanceof GitError)) throw err
    }
  await absorbInto(vfs, repo, state, paths, warned, gitdir)
}

/**
 * `absorb` for the submodules of one repository.
 *
 * @param vfs the session's files
 * @param repo the opened repository
 * @param state its index
 * @param paths the submodules, in index order
 * @param warned what the verb says on stderr, added to
 * @param gitdir where its git directory is by then, which only differs from the
 *   repository's while asking
 * @param gone only ask the rules; the `.git` folders that have moved by then, added to
 * @param above the way to this repository from the one the line is about, ending
 *   in a slash unless it is empty
 */
async function absorbInto(
  vfs: Files,
  repo: Repo,
  state: IndexState,
  paths: readonly string[],
  warned: string[],
  gitdir: PathSpec,
  gone: PathSpec[] | null = null,
  above = '',
): Promise<void> {
  let names: Map<string, string> | null = null
  for (const path of paths) {
    const folder = repo.location.worktree.join(path)
    const own = folder.join(GIT_DIR)
    const info = await statOf(vfs, own)
    if (info === null) continue
    let home: PathSpec | null = null
    const embedded = info.type === FileType.DIRECTORY
    const lost = gone !== null && !embedded && (await leadsInto(vfs, own, gone))
    let inner = await inside(path, warned, async () =>
      lost ? null : embeddedLocation(vfs, folder),
    )
    if (embedded || lost || (inner === null && (await astray(vfs, own, path)))) {
      names ??= await recordedNames(vfs, repo, state, warned)
      const name = names.get(path)
      if (name === undefined) throw new GitError(`could not lookup name for submodule '${path}'`)
      home = gitdir.join(`modules/${name}`)
      checkPlace(vfs, home.join('config'))
      if (embedded && inner === null)
        throw new GitError(
          `could not open '${path}/${GIT_DIR}' for writing: ${posixPhrase('EISDIR')}`,
        )
      const store = followed(vfs, own)
      if (embedded) await refuseEscapes(vfs, store, home)
      if (gone !== null) {
        if (embedded) gone.push(store)
        else {
          // Where a history of that name is now, if there is one.
          const here = repo.location.gitdir.join(`modules/${name}`)
          inner = { ...repo.location, gitdir: here, commondir: here, worktree: folder }
        }
      } else {
        if (embedded) await migrate(vfs, store, home, `${above}${path}`, warned)
        await ensureDir(vfs, home)
        await tie(vfs, folder, home, warned)
        inner = await inside(path, warned, async () => {
          const found = await embeddedLocation(vfs, folder)
          if (found === null) throw new NotARepositoryError(GIT_DIR, true)
          return found
        })
      }
    }
    if (inner === null) continue
    const location = inner
    const then = home ?? location.gitdir
    await inside(path, warned, async () => {
      const held = await readIndex({ location }, vfs)
      const below = seenInside(location, held)
      if (below.length === 0) return
      const within = await openRepo(vfs, location)
      await absorbInto(vfs, within, held, below, warned, then, gone, `${above}${path}/`)
    })
  }
}

/**
 * Whether git can tell what is in the submodules inside one: each has a name in
 * `.gitmodules`, and none has its work tree elsewhere.
 *
 * @param vfs the session's files
 * @param location the submodule's own repository
 */
export async function accounted(vfs: Files, location: RepoLocation): Promise<boolean> {
  const state = await readIndex({ location }, vfs)
  const held = seenInside(location, state)
  if (held.length === 0) return true
  const names = await recordedNames(vfs, await openRepo(vfs, location), state, [])
  for (const path of held) {
    if (!names.has(path)) return false
    const folder = location.worktree.join(path)
    if ((await statOf(vfs, folder.join(GIT_DIR))) === null) continue
    const inner = await embeddedLocation(vfs, folder)
    if (inner === null || !(await accounted(vfs, inner))) return false
  }
  return true
}

/**
 * Whether a `.git` file leads to no repository, as that of a submodule does once
 * the one around it has had its history moved.
 *
 * @param vfs the session's files
 * @param gitfile the `.git` file
 * @param shown the file as a refusal names it
 */
async function astray(vfs: Files, gitfile: PathSpec, shown: string): Promise<boolean> {
  try {
    await followGitfile(vfs, gitfile, shown, true)
  } catch (err) {
    if (err instanceof NotARepositoryError) return true
    throw err
  }
  return false
}

/** Where a path leads, every link on the way followed. */
function followed(vfs: Files, path: PathSpec): PathSpec {
  return PathSpec.fromStrPath(readerOf(vfs).follow(path.virtual))
}

/** Whether a `.git` file leads to one of some folders or into it, or has its objects there. */
async function leadsInto(
  vfs: Files,
  gitfile: PathSpec,
  folders: readonly PathSpec[],
): Promise<boolean> {
  if (folders.length === 0) return false
  try {
    const found = await followGitfile(vfs, gitfile)
    const places = [found, await commonDir(vfs, found)].map((at) => followed(vfs, at).virtual)
    return folders.some((folder) => places.some((at) => underPath(at, folder.virtual)))
  } catch (err) {
    if (err instanceof InvalidGitFileError || err instanceof NotARepositoryError) return false
    throw err
  }
}

/**
 * Word a refusal met inside a submodule as git does, which goes there with a
 * process of its own.
 *
 * @param path the submodule, as the repository around it names it
 * @param warned what the verb says on stderr, added to
 * @param work what is done there
 */
async function inside<T>(path: string, warned: string[], work: () => Promise<T>): Promise<T> {
  try {
    return await work()
  } catch (err) {
    if (!(err instanceof GitError)) throw err
    warned.push(`fatal: ${err.message}\n`)
    throw new GitError(`could not recurse into submodule '${path}'`)
  }
}

/**
 * Move a submodule's `.git` folder to its place in `.git/modules`.
 *
 * @param vfs the session's files
 * @param own the `.git` folder, or the one a link leads to
 * @param home its place
 * @param shown the submodule, from the repository the line is about
 * @param warned what the verb says on stderr, added to
 */
async function migrate(
  vfs: Files,
  own: PathSpec,
  home: PathSpec,
  shown: string,
  warned: string[],
): Promise<void> {
  warned.push(
    `Migrating git directory of '${shown}' from\n'${own.virtual}' to\n'${home.virtual}'\n`,
  )
  let refusal: FsCondition | null = null
  if ((await readNames(vfs, home)).length > 0) refusal = 'ENOTEMPTY'
  else if (vfs.mountOf(own) !== vfs.mountOf(home)) refusal = 'EXDEV'
  if (refusal !== null)
    throw new GitError(
      `could not migrate git directory from '${own.virtual}' to '${home.virtual}': ${posixPhrase(refusal)}`,
    )
  await ensureDir(vfs, home.parent)
  await renamePath(vfs, own, home)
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

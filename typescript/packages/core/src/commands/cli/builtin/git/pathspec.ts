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

import { compareCodePoints } from '../../../../utils/sort.ts'
import { posixNormpath } from '../../../../utils/path.ts'
import { byteView } from '../../../../shell/bytes.ts'
import { fnmatch } from '../../../../utils/fnmatch.ts'
import { WILDCARD } from './constants.ts'
import { EmptyPathspecError, OutsideRepositoryError, UnsupportedPathspecError } from './errors.ts'
import type { RepoLocation } from './types.ts'
import { rstripSlash } from '../../../../utils/slash.ts'
import { readerOf } from '../../../../workspace/files.ts'

const MAGIC = ':'
const TOP = ':/'
const EXCLUDE = ['!', '^']
const SLASH = '/'

/**
 * The virtual path a path operand names.
 *
 * Resolved against the directory git was told to run in, not the session's,
 * because `-C` moves before anything else happens and a pathspec is read from
 * where git ended up. Resolving against the session cwd instead would make
 * `git -C /repo add letters.txt` reach for a file beside the shell rather than
 * inside the repository.
 *
 * @param start absolute virtual path git is running in
 * @param operand the operand as the user spelled it
 */
export function absoluteOperand(start: string, operand: string): string {
  if (operand.startsWith('/')) return posixNormpath(operand)
  return posixNormpath(`${start}/${operand}`)
}

/**
 * The root-relative path a top-magic operand names, null for any other operand.
 *
 * git's short magic `:/` reads the rest from the work tree root; a `:` ends the
 * magic and keeps what follows as typed. `:/!` and `:/^` add exclusion, which
 * this build lacks. Pinned against git 2.51.2.
 *
 * @param operand the operand as the user spelled it
 */
export function topPath(operand: string): string | null {
  if (!operand.startsWith(TOP)) return null
  const rest = operand.slice(TOP.length).replace(/^\/+/, '')
  if (EXCLUDE.some((mark) => rest.startsWith(mark))) return null
  return rest.startsWith(MAGIC) ? rest.slice(MAGIC.length) : rest
}

/** Whether an operand is a pattern, which git takes as a path without looking for it. */
export function wildcard(text: string): boolean {
  return WILDCARD.test(text)
}

/**
 * The folder a path on the line is read from: the one it runs in, or the top of
 * the repository outside the work tree (git 2.50.1).
 *
 * @param location the discovered repository
 */
export function pathBase(location: RepoLocation): string {
  return location.worktree.join(location.prefix ?? '').virtual
}

/**
 * A path operand as a repository-relative path.
 *
 * Empty string for the working tree root itself, which is what `git add .` from
 * the top resolves to and means "everything". Git uses the work tree as the
 * base when invoked from outside it, as with --git-dir and --work-tree. A
 * pathspec's top magic (`:/`) names a path from the root; `mv` reads its
 * operands as plain paths, so it turns magic off. A path after the magic's `:`
 * that still starts with `/` is refused as outside the tree, where git matches
 * nothing, so no caller reads it.
 *
 * @param location the discovered repository
 * @param start absolute virtual path git is running in
 * @param operand the operand as the user spelled it
 * @param magic whether a `:/` prefix is top magic
 */
export function repoRelative(
  location: RepoLocation,
  start: string,
  operand: string,
  magic = true,
): string {
  const root = rstripSlash(location.worktree.virtual) || '/'
  const prefix = root.endsWith('/') ? root : `${root}/`
  const top = magic ? topPath(operand) : null
  if (top?.startsWith(SLASH)) throw new OutsideRepositoryError(operand, root)
  const base = start === root || start.startsWith(prefix) ? start : root
  const absolute =
    top === null ? absoluteOperand(base, operand) : absoluteOperand(root, top === '' ? '.' : top)
  if (absolute === root) return ''
  if (!absolute.startsWith(prefix)) throw new OutsideRepositoryError(operand, root)
  return absolute.slice(prefix.length)
}

/**
 * Whether a repository-relative path sits inside a directory. An empty
 * directory is the working tree root, which everything is under.
 *
 * @param path repository-relative path
 * @param directory repository-relative directory
 */
export function under(path: string, directory: string): boolean {
  return directory === '' || path.startsWith(`${directory}/`)
}

/**
 * Every path a single operand selects: itself and its whole subtree.
 *
 * Both, not one or the other. A pathspec matches a path that equals it
 * and a path it is a leading directory of, and the two are not exclusive
 * as soon as the candidates come from more than one tree: restoring
 * `slot` where the index holds the file `slot` and the source holds
 * `slot/child` has to select both, or the file is deleted and the
 * directory never written. git 2.50.1 replaces one with the other in
 * either direction.
 *
 * @param paths the candidate paths, repository-relative
 * @param target the operand, repository-relative
 */
export function matched(paths: Iterable<string>, target: string): Set<string> {
  return new Set([...paths].filter((path) => path === target || under(path, target)))
}

/**
 * Pathspec operands as the repository-relative patterns they name.
 *
 * A trailing slash survives, because `docs/` names only what lies under a
 * directory where `docs` also names a file of that name. An empty operand is
 * git's own refusal, and magic other than `:/` (`:(top)`, `:!`) is refused as
 * unsupported rather than matched as a path.
 *
 * @param location the discovered repository
 * @param start absolute virtual path git is running in
 * @param operands the pathspecs as typed
 */
export function pathspecPatterns(
  location: RepoLocation,
  start: string,
  operands: readonly string[],
): string[] {
  return operands.map((operand) => {
    if (operand === '') throw new EmptyPathspecError()
    if (operand.startsWith(MAGIC) && topPath(operand) === null) {
      throw new UnsupportedPathspecError(operand)
    }
    const pattern = repoRelative(location, start, operand)
    return pattern !== '' && operand.endsWith(SLASH) ? pattern + SLASH : pattern
  })
}

/**
 * Whether a repository-relative path is one a pathspec names.
 *
 * git's default pathspec: a path it spells, a directory the path lies under
 * (`docs` and `docs/` both name `docs/a.md`, only `docs` names a file `docs`),
 * or a wildcard pattern matching the whole path. A wildcard crosses `/`, so
 * `*.c` finds `sub/x.c`, and matches bytes, so `??.txt` is what names `é.txt`
 * (pinned against git 2.54). A tree a diff does not descend into is also named
 * by a pathspec inside it, which is how `diff-tree A -- dir/x` prints `dir`.
 *
 * @param path repository-relative path, surrogate-escaped
 * @param patterns patterns from `pathspecPatterns`
 * @param directory whether the path is a tree left undescended
 */
export function pathspecSelects(
  path: string,
  patterns: readonly string[],
  directory = false,
): boolean {
  return patterns.some((pattern) => selects(path, pattern, directory))
}

/**
 * Where a walk has to go to see every path some patterns name: each
 * pattern's leading literal part, the path it spells or the directory above
 * its first wildcard. Null when one of them names the whole tree (`.`,
 * `*.c`), or when there are none. `literal` says the operands are paths, as
 * `git add` and `git rm` take them, so a wildcard is part of a name. Mirrors
 * Python's `pattern_roots`.
 */
export function patternRoots(patterns: Iterable<string>, literal = false): string[] | null {
  const roots: string[] = []
  for (const pattern of patterns) {
    let stem = pattern.endsWith(SLASH) ? pattern.slice(0, -1) : pattern
    const wild = literal
      ? []
      : ['*', '?', '[', '\\'].map((mark) => stem.indexOf(mark)).filter((at) => at >= 0)
    if (wild.length > 0) {
      const head = stem.slice(0, Math.min(...wild))
      stem = head.slice(0, Math.max(head.lastIndexOf(SLASH), 0))
    }
    if (stem === '') return null
    roots.push(stem)
  }
  return roots.length > 0 ? roots : null
}

/** Whether one pattern names a path; see `pathspecSelects`. */
function selects(path: string, pattern: string, directory: boolean): boolean {
  const stem = pattern.endsWith(SLASH) ? pattern.slice(0, -1) : pattern
  if (under(path, stem) || path === pattern) return true
  if (directory && (path === stem || under(stem, path))) return true
  return fnmatch(byteView(path), byteView(pattern))
}

/** Whether a pathspec names a directory as a whole. */
export function namedWhole(directory: string, patterns: readonly string[]): boolean {
  return pathspecSelects(directory, patterns) || pathspecSelects(`${directory}/`, patterns)
}

/** The first directory below `directory` a pathspec names whole on the way to a file, else the file. */
function deepestNamed(directory: string, path: string, patterns: readonly string[]): string {
  let at = directory
  for (const piece of path
    .slice(directory.length + 1)
    .split('/')
    .slice(0, -1)) {
    at = `${at}/${piece}`
    if (namedWhole(at, patterns)) return `${at}/`
  }
  return path
}

/** The untracked names a pathspec keeps, a directory collapsing only where the pathspec names it whole. */
export function narrowedUntracked(
  names: Iterable<string>,
  files: readonly string[],
  patterns: readonly string[],
): string[] {
  const kept = new Set<string>()
  for (const name of names) {
    if (!name.endsWith('/')) {
      if (pathspecSelects(name, patterns)) kept.add(name)
      continue
    }
    const directory = name.slice(0, -1)
    if (namedWhole(directory, patterns)) {
      kept.add(name)
      continue
    }
    for (const path of files) {
      if (path.startsWith(name) && pathspecSelects(path, patterns))
        kept.add(deepestNamed(directory, path, patterns))
    }
  }
  return [...kept].sort(compareCodePoints)
}

/**
 * Whether a repository entry belongs to the session's visible tree.
 *
 * For what git does to the index, never what it prints: a verb that
 * stages, removes or resets acts only on the entries the session sees, and
 * a hidden tracked file (absent from a worktree scan) is not taken for a
 * deletion. What git prints it hands over as rows, which the command
 * boundary filters.
 */
export function visiblePath(location: RepoLocation, relative: string): boolean {
  const vfs = location.vfs
  return (
    vfs === undefined || vfs === null || readerOf(vfs).visible(location.worktree.join(relative))
  )
}

/** A session view of Git entries; the persistent mapping stays intact. */
export function visibleEntries<T>(
  location: RepoLocation,
  entries: ReadonlyMap<string, T>,
): Map<string, T> {
  return new Map([...entries].filter(([path]) => visiblePath(location, path)))
}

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
import { PathSpec } from '../../../../types.ts'
import { fnmatch } from '../../../../utils/fnmatch.ts'
import { markGlobs } from '../../../../utils/glob_walk.ts'
import { WILDCARD } from './constants.ts'
import {
  EmptyPathspecError,
  GitError,
  OutsideRepositoryError,
  RefusedMagicError,
  UnsupportedPathspecError,
} from './errors.ts'
import type { PathPattern, RepoLocation } from './types.ts'
import { rstripSlash } from '../../../../utils/slash.ts'
import { readerOf } from '../../../../workspace/files.ts'

const SLASH = '/'
// A pathspec's magic is letters after a colon, ended by another colon where the
// path starts like one, or words between `:(` and `)`.
const MAGIC = ':'
const MAGIC_WORDS = ':('
export const TOP = 'top'
const EXCLUDE = 'exclude'
const GLOB = 'glob'
export const LITERAL = 'literal'
const ICASE = 'icase'
const LETTERS: Readonly<Record<string, string>> = { '/': TOP, '!': EXCLUDE, '^': EXCLUDE }
// The rest of what git reads as a magic letter, and has no meaning for.
const SPARE_LETTERS = '"#%&\',-;<=>@_`~'
// In the order git lists what a verb does not take.
const WORDS = [TOP, LITERAL, GLOB, ICASE, EXCLUDE]
const UNREAD_WORDS = ['attr:', 'prefix:']
const STARS = /^\*\*+$/
const ESCAPED = /\\(.)/gs
// A step of a plain pattern with nothing in it a slash could answer to.
const ONE_STEP = /^(?:[^*?[]|\[[^\]!^-]+\])*$/s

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
 * Whether an operand is a pattern, which git takes as a path without looking for
 * it in the working tree: it holds a wildcard, or its magic is spelled in words.
 */
export function wildcard(text: string): boolean {
  return text.startsWith(MAGIC_WORDS) || WILDCARD.test(text)
}

/**
 * Whether a word opens as magic does, with a colon and no ASCII letter or digit
 * after it: git then never takes it for a path in the index, whether or not that
 * magic exists (git 2.50.1).
 */
export function opensMagic(text: string): boolean {
  return text.startsWith(MAGIC) && !/^[a-z\d]/i.test(text.slice(MAGIC.length))
}

/**
 * The file whose being there makes a word a path, where no `--` says so: the one
 * it spells, the one `:!` or `:^` leaves out, or the one `:/` names from the top
 * (git 2.50.1).
 *
 * @param location the discovered repository
 * @param start absolute virtual path git is running in
 * @param word the word as typed
 */
export function namedFile(location: RepoLocation, start: string, word: string): PathSpec {
  const magic = word.startsWith(MAGIC) ? LETTERS[word.charAt(1)] : undefined
  if (magic === TOP) return location.worktree.join(word.slice(2))
  return PathSpec.fromStrPath(magic === EXCLUDE ? word.slice(2) : word, undefined, start)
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
 * base when invoked from outside it, as with --git-dir and --work-tree.
 *
 * @param location the discovered repository
 * @param start absolute virtual path git is running in
 * @param operand the operand as the user spelled it
 */
export function repoRelative(location: RepoLocation, start: string, operand: string): string {
  const root = rstripSlash(location.worktree.virtual) || '/'
  const prefix = root.endsWith('/') ? root : `${root}/`
  const base = start === root || start.startsWith(prefix) ? start : root
  const absolute = absoluteOperand(base, operand)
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

/** The magic a pathspec opens with, and the path after it. */
function magicOf(operand: string): [ReadonlySet<string>, string] {
  if (!operand.startsWith(MAGIC)) return [new Set(), operand]
  if (operand.startsWith(MAGIC_WORDS)) {
    const end = operand.indexOf(')')
    if (end < 0) {
      throw new GitError(`Missing ')' at the end of pathspec magic in '${operand}'`)
    }
    const found = operand
      .slice(MAGIC_WORDS.length, end)
      .split(',')
      .filter((word) => word !== '')
    for (const word of found) {
      if (UNREAD_WORDS.some((unread) => word.startsWith(unread))) {
        throw new UnsupportedPathspecError(operand)
      }
      if (!WORDS.includes(word)) {
        throw new GitError(`Invalid pathspec magic '${word}' in '${operand}'`)
      }
    }
    if (found.includes(GLOB) && found.includes(LITERAL)) {
      throw new GitError(`${operand}: 'literal' and 'glob' are incompatible`)
    }
    return [new Set(found), operand.slice(end + 1)]
  }
  let at = MAGIC.length
  const letters = new Set<string>()
  for (;;) {
    const letter = LETTERS[operand.charAt(at)]
    if (letter === undefined) break
    letters.add(letter)
    at += 1
  }
  const spare = operand.charAt(at)
  if (spare !== '' && SPARE_LETTERS.includes(spare)) {
    throw new GitError(`Unimplemented pathspec magic '${spare}' in '${operand}'`)
  }
  return [letters, operand.slice(spare === MAGIC ? at + 1 : at)]
}

/**
 * How much of a folder's path a relative one still goes through.
 *
 * @param prefix the folder the line runs in, repository-relative, ending in a
 *   slash unless it is empty
 * @param path the path as typed
 */
function entered(prefix: string, path: string): number {
  if (path.startsWith(SLASH)) return 0
  const climbed = posixNormpath(path)
    .split(SLASH)
    .filter((step) => step === '..').length
  const held = prefix.split(SLASH).slice(0, -1)
  return held
    .slice(0, Math.max(0, held.length - climbed))
    .reduce((total, name) => total + name.length + 1, 0)
}

/** The pathspec for everything in one folder, named repository-relative. */
export function folderPattern(folder: string): PathPattern {
  return { typed: '.', path: folder, literal: true }
}

/**
 * Pathspec operands as git reads them.
 *
 * A trailing slash survives, because `docs/` names only what lies under a
 * directory where `docs` also names a file of that name. A path from the top is
 * taken as it is typed, and a lone colon is the folder the line runs in. An
 * empty operand is git's own refusal.
 *
 * @param location the discovered repository
 * @param start absolute virtual path git is running in
 * @param operands the pathspecs as typed
 * @param alone the folder exclusions leave out of when nothing else is named:
 *   the whole repository, or for `grep`, `ls-files` and `rm` the one the line
 *   runs in
 */
export function pathspecPatterns(
  location: RepoLocation,
  start: string,
  operands: readonly string[],
  alone = '',
): PathPattern[] {
  const patterns = operands.map((operand): PathPattern => {
    if (operand === '') throw new EmptyPathspecError()
    const [magic, typed] = magicOf(operand)
    let path = typed
    let exact = 0
    if (!magic.has(TOP)) {
      try {
        path = repoRelative(location, start, typed === '' ? '.' : typed)
      } catch (err) {
        if (!(err instanceof OutsideRepositoryError)) throw err
        throw new OutsideRepositoryError(operand, location.worktree.virtual, typed)
      }
      if (path !== '' && (typed.endsWith(SLASH) || typed.endsWith('/.'))) path += SLASH
      exact = entered(location.prefix ?? '', typed)
    }
    return {
      typed: operand,
      path,
      exclude: magic.has(EXCLUDE),
      literal: magic.has(LITERAL),
      glob: magic.has(GLOB),
      icase: magic.has(ICASE),
      exact,
    }
  })
  if (patterns.length > 0 && patterns.every((pattern) => pattern.exclude)) {
    patterns.push(folderPattern(alone))
  }
  return patterns
}

/**
 * Pathspecs of a verb that takes paths and no patterns, as `ls-tree` and
 * `check-ignore` do: any other magic than it takes is refused.
 *
 * @param location the discovered repository
 * @param start absolute virtual path git is running in
 * @param operands the pathspecs as typed
 * @param taken the magic the verb takes
 */
export function plainPatterns(
  location: RepoLocation,
  start: string,
  operands: readonly string[],
  taken: readonly string[],
): PathPattern[] {
  for (const operand of operands) {
    const [magic] = magicOf(operand)
    const refused = WORDS.filter((word) => magic.has(word) && !taken.includes(word))
    if (refused.length > 0) throw new RefusedMagicError(operand, refused)
  }
  return pathspecPatterns(location, start, operands)
}

/**
 * Whether a repository-relative path is one a pathspec names, and none leaves
 * out.
 *
 * git's default pathspec: a path it spells, a directory the path lies under
 * (`docs` and `docs/` both name `docs/a.md`, only `docs` names a file `docs`),
 * or a wildcard pattern matching the whole path. A wildcard crosses `/`, so
 * `*.c` finds `sub/x.c`, and matches bytes, so `??.txt` is what names `é.txt`
 * (pinned against git 2.54). A tree a diff does not descend into is also named
 * by a pathspec inside it, which is how `diff-tree A -- dir/x` prints `dir`, and
 * no exclusion leaves it out (git 2.50.1).
 *
 * @param path repository-relative path, surrogate-escaped
 * @param patterns the pathspecs
 * @param directory whether the path is a tree left undescended
 */
export function pathspecSelects(
  path: string,
  patterns: readonly PathPattern[],
  directory = false,
): boolean {
  if (!patterns.some((item) => item.exclude !== true && matches(path, item, directory))) {
    return false
  }
  return directory || !leftOut(path, patterns)
}

/** Whether an exclusion among the pathspecs leaves a path out. */
export function leftOut(path: string, patterns: readonly PathPattern[]): boolean {
  return patterns.some((item) => item.exclude === true && matches(path, item))
}

/**
 * Whether a pathspec names an untracked directory itself: spells it or one above
 * it, or matches its path with the slash git lists it by, as `*` and `u/*` match
 * `u/` and `?` does not (git 2.50.1).
 */
export function namedWhole(directory: string, patterns: readonly PathPattern[]): boolean {
  return patterns.some((item) => item.exclude !== true && matches(`${directory}/`, item))
}

/**
 * Whether telling what the pathspecs keep takes the files of an untracked
 * directory a walk listed by its name alone, which ends in `/`.
 */
export function opensDirectories(
  untracked: Iterable<string>,
  patterns: readonly PathPattern[],
): boolean {
  for (const name of untracked) {
    if (name.endsWith(SLASH) && !takenWhole(name.slice(0, -1), patterns)) return true
  }
  return false
}

/** Whether every file a directory may hold is one the pathspecs keep. */
function takenWhole(directory: string, patterns: readonly PathPattern[]): boolean {
  return (
    covers(directory, patterns) &&
    !patterns.some((item) => item.exclude === true && reaches(directory, item))
  )
}

/**
 * The untracked names a pathspec keeps, a directory collapsing only where the
 * pathspec names it, and staying only while one of its files is kept
 * (git 2.50.1).
 *
 * @param listed the names a walk listed, a collapsed directory ending in `/`
 * @param files every untracked file under the collapsed directories, where
 *   `opensDirectories` asks for them
 * @param patterns the pathspecs
 * @param keepEmpty keep a directory that is named with none of its files kept, as
 *   `ls-files --directory` does
 */
export function narrowedUntracked(
  listed: Iterable<string>,
  files: readonly string[],
  patterns: readonly PathPattern[],
  keepEmpty = false,
): string[] {
  const every = files.filter((path) => pathspecSelects(path, patterns))
  const kept = new Set<string>()
  for (const name of listed) {
    const directory = stemOf(name)
    if (name === directory) {
      if (pathspecSelects(name, patterns)) kept.add(name)
      continue
    }
    const inside = every.filter((path) => path.startsWith(name))
    if (!namedWhole(directory, patterns)) {
      for (const path of inside) kept.add(deepestNamed(directory, path, patterns))
    } else if (keepEmpty || inside.length > 0 || takenWhole(directory, patterns)) {
      kept.add(name)
    }
  }
  return [...kept].sort(compareCodePoints)
}

/** The first directory below `directory` a pathspec names whole on the way to a file, else the file. */
function deepestNamed(directory: string, path: string, patterns: readonly PathPattern[]): string {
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

/**
 * Where every path some pathspecs name lies: what a search is asked about. Null
 * when one of them names the whole tree (`.`, `*.c`), or when there are none.
 */
export function patternRoots(patterns: readonly PathPattern[]): string[] | null {
  const roots = patterns.filter((item) => item.exclude !== true).map(rootOf)
  return roots.length > 0 && !roots.includes('') ? roots : null
}

/**
 * The path a pathspec spells, or the directory above its first wildcard; empty
 * for the whole tree.
 */
function rootOf(pattern: PathPattern): string {
  let stem = stemOf(pattern.path)
  if (pattern.icase === true) stem = stemOf(stem.slice(0, pattern.exact ?? 0))
  const fixed = pattern.literal === true ? stem.length : literalLength(stem, pattern.exact ?? 0)
  if (fixed === stem.length) return stem
  return stem.slice(0, Math.max(stem.slice(0, fixed).lastIndexOf(SLASH), 0))
}

/** Whether a pathspec names everything a directory may hold. */
export function covers(directory: string, patterns: readonly PathPattern[]): boolean {
  return patterns.some((item) => item.exclude !== true && holds(directory, item))
}

/**
 * Whether a walk goes to a path for some pathspecs: one names it, or may name
 * something below it if it is a directory.
 */
export function mayHold(path: string, patterns: readonly PathPattern[]): boolean {
  return patterns.some((item) => item.exclude !== true && reaches(path, item))
}

/** Whether an exclusion leaves out all a directory may hold, which a walk then never reads. */
export function leftWhole(directory: string, patterns: readonly PathPattern[]): boolean {
  return patterns.some((item) => item.exclude === true && holds(directory, item))
}

/**
 * Whether an exclusion may leave out a folder below a directory whole, so that a
 * walk lists it a folder at a time. One that ends in a wildcard other than `*`, as
 * `*.md` does, is taken to name files.
 */
export function maySkip(directory: string, patterns: readonly PathPattern[]): boolean {
  return patterns.some((item) => {
    if (item.exclude !== true || !reaches(directory, item)) return false
    const last = stemOf(item.path).split(SLASH).pop() ?? ''
    return item.literal === true || last.endsWith('*') || !WILDCARD.test(last)
  })
}

/** Whether a pathspec names a path, or may name something below it. */
function reaches(path: string, pattern: PathPattern): boolean {
  return matches(path, pattern, true) || leadsTo(path, pattern)
}

/**
 * Whether a pathspec names everything a directory may hold: it spells the
 * directory or one above it, or ends in a wildcard that goes through folders and
 * matches from there.
 */
function holds(directory: string, pattern: PathPattern): boolean {
  const [name, spelled] = folded(directory, pattern)
  const stem = stemOf(spelled)
  if (name === stem || under(name, stem)) return true
  return (
    pattern.literal !== true &&
    spelled.length > (pattern.exact ?? 0) &&
    spelled.endsWith(pattern.glob === true ? '/**' : '*') &&
    matches(directory === '' ? '' : `${directory}/`, pattern)
  )
}

/**
 * Whether a wildcard pathspec may match below a directory, told one step at a
 * time up to the first wildcard that goes through folders.
 */
function leadsTo(directory: string, pattern: PathPattern): boolean {
  if (pattern.literal === true) return false
  const [name, spelled] = folded(directory, pattern)
  const wanted = marked(spelled, pattern.exact).split(SLASH)
  const steps = byteView(name).split(SLASH)
  for (const [at, step] of steps.entries()) {
    const want = wanted[at]
    if (want === undefined) return false
    if (pattern.glob === true ? want.includes('**') : !ONE_STEP.test(want)) return true
    if (!fnmatch(step, want)) return false
  }
  return wanted.length > steps.length
}

/**
 * Whether a pathspec is one path as spelled, with nothing in it to match by:
 * what `add` asks before it says a path is ignored.
 */
export function spelledOut(pattern: PathPattern): boolean {
  return (
    pattern.literal === true ||
    !(
      pattern.glob === true ||
      pattern.icase === true ||
      WILDCARD.test(pattern.path.slice(pattern.exact ?? 0))
    )
  )
}

/**
 * Every path a single pathspec selects: itself and its whole subtree.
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
 * @param pattern the pathspec
 */
export function matched(paths: Iterable<string>, pattern: PathPattern): Set<string> {
  return new Set([...paths].filter((path) => matches(path, pattern)))
}

/**
 * The pathspecs git says it does not know, as typed: the ones no path answered
 * to, and with none answered to, the exclusions it never came to as well
 * (git 2.50.1).
 *
 * @param patterns the pathspecs
 * @param met the ones a path answered to
 */
export function unmet(patterns: readonly PathPattern[], met: readonly PathPattern[]): string[] {
  return patterns
    .filter((item) => met.length === 0 || !(item.exclude === true || met.includes(item)))
    .map((item) => item.typed)
}

/** Whether a pathspec names a path by a directory above it. */
export function goesInto(path: string, pattern: PathPattern): boolean {
  const [name, spelled] = folded(path, pattern)
  const stem = stemOf(spelled)
  return name !== stem && under(name, stem)
}

/**
 * Whether one pathspec names a path, itself an exclusion or not; see
 * `pathspecSelects`.
 */
export function matches(path: string, pattern: PathPattern, directory = false): boolean {
  const [name, spelled] = folded(path, pattern)
  const stem = stemOf(spelled)
  if (under(name, stem) || name === spelled) return true
  if (directory && (name === stem || under(stem, name))) return true
  if (pattern.literal === true) return false
  if (pattern.glob === true) return globMatches(name, spelled, pattern.exact ?? 0)
  return fnmatch(byteView(name), marked(spelled, pattern.exact))
}

/**
 * A path without its trailing slash, but for one that is only a slash: what a
 * rooted path after the top magic leaves, which names nothing.
 */
export function stemOf(path: string): string {
  return path.length > 1 && path.endsWith(SLASH) ? path.slice(0, -1) : path
}

/**
 * A path and a pathspec's own, as they are to be compared: `icase` lowers ASCII
 * letters past the folder the line runs in.
 */
function folded(path: string, pattern: PathPattern): [string, string] {
  if (pattern.icase !== true) return [path, pattern.path]
  const at = pattern.exact ?? 0
  const lowered = (text: string): string =>
    text.slice(0, at) + text.slice(at).replace(/[A-Z]/g, (letter) => letter.toLowerCase())
  return [lowered(path), lowered(pattern.path)]
}

/** How much of a pattern's start stands for itself, the folder the line runs in included. */
function literalLength(pattern: string, exact: number): number {
  const at = pattern.slice(exact).search(/[*?[\\]/)
  return at < 0 ? pattern.length : exact + at
}

/**
 * A pattern as the matcher reads one, byte for byte, with its own mark for each
 * character that stands for itself: one a backslash quotes, or one in the name of
 * the folder the line runs in, which is the first `exact` of them.
 */
function marked(pattern: string, exact = 0): string {
  const typed = byteView(pattern.slice(exact))
  return (
    markGlobs(byteView(pattern.slice(0, exact))) +
    typed.replace(ESCAPED, (_, kept: string) => markGlobs(kept))
  )
}

/**
 * Whether a `:(glob)` pattern matches a whole path.
 *
 * git drops the literal start of both first, so `**` right after it stands at a
 * start too. A `**` that is a whole step goes through any number of folders, none
 * among them unless it ends the pattern, and any other wildcard stays inside one
 * step (git 2.50.1, on 1,500 generated patterns).
 */
function globMatches(path: string, pattern: string, exact: number): boolean {
  const fixed = literalLength(pattern, exact)
  if (path.slice(0, fixed) !== pattern.slice(0, fixed)) return false
  const wanted = marked(pattern.slice(fixed)).split(SLASH)
  const steps = byteView(path.slice(fixed)).split(SLASH)
  // The steps of the path each part of the pattern may start at.
  let starts = new Set([0])
  for (const [index, part] of wanted.entries()) {
    const next = new Set<number>()
    if (STARS.test(part)) {
      const last = index === wanted.length - 1 ? 1 : 0
      for (let at = Math.min(...starts) + last; at <= steps.length; at++) next.add(at)
    } else {
      for (const at of starts) {
        const step = steps[at]
        if (step !== undefined && fnmatch(step, part)) next.add(at + 1)
      }
    }
    if (next.size === 0) return false
    starts = next
  }
  return starts.has(steps.length)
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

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

import { ConcurrencyLimiter } from '../concurrency/limiter.ts'
import { callerSignal } from '../context/session_context.ts'
import { dotglobActive, extglobActive, sessionVisibility } from '../context/session_context.ts'
import { pathVisible } from './hidden.ts'
import type { FollowOperands, LinkTargetStat, SessionAccess } from '../view/types.ts'
import { FileStat, FileType, PathSpec, type StatFn } from '../types.ts'
import { isEnoent, isEnotdir, isFsError, isRefusal } from '../errors/fs.ts'
import { GlobLimitError } from '../errors/types.ts'
import { fnmatch, patternParts } from './fnmatch.ts'
import { Glob } from '../rs/glob.ts'
import { rekey } from './key_prefix.ts'
import { rstripSlash, rstripChars, compareCodePoints } from '../stdlib/str.ts'
import { getLogger } from '../utils/log.ts'
import { GLOB_CHARS, EXTGLOB_RE, QUOTED_CHARS } from './constants.ts'

const logger = getLogger('mirage.utils.glob_walk')

/**
 * A glob resolver, bound to the readdir and stat it walks with: the
 * expansion of each operand, in order. `below` says how many levels under
 * each match the command then lists itself. Mirrors Python's `ResolveGlobFn`.
 */
export type ResolveGlobFn = (paths: readonly PathSpec[], below?: number) => Promise<PathSpec[]>

/**
 * One folder's listing for a glob, told how many levels of names the walk
 * takes from there on, this folder's own first.
 */
export type GlobReaddir = (path: PathSpec, remainingDepth: number) => Promise<string[]>

/**
 * Whether a glob names a date range a windowed lister can move to.
 *
 * The kit's `patternKinds` table holds one of these per kind: a glob it
 * answers true for reaches the lister and bypasses the index, and any other
 * glob is filtered out of the ordinary cached listing.
 */
export function hasGlobSpan(pattern: string): boolean {
  return globSpan(pattern) !== null
}

/**
 * The literal text a glob starts with, before its first metacharacter.
 *
 * A quoted glob character travels under a private mark and stands for that
 * character literally, so the marks are restored here: `'*'ab*` asks for
 * names starting with a real star.
 */
export function globPrefix(pattern: string | null | undefined): string {
  if (!pattern) return ''
  let metaIndex = -1
  for (const ch of GLOB_CHARS) {
    const idx = pattern.indexOf(ch)
    if (idx !== -1 && (metaIndex === -1 || idx < metaIndex)) metaIndex = idx
  }
  const opener = extglobActive() ? pattern.search(EXTGLOB_RE) : -1
  if (opener !== -1 && (metaIndex === -1 || opener < metaIndex)) metaIndex = opener
  if (metaIndex === -1) return ''
  return unmarkGlobs(pattern.slice(0, metaIndex))
}

/**
 * The half-open range of dates a date-prefixed glob asks for.
 *
 * The literal prefix before the first metacharacter is read as a year, a
 * month or a day, so `2026-*` spans a year and `2026-01-05*` one day. This is
 * what lets a windowed listing honour a glob instead of filtering its own
 * window: the backend moves the window to the span the line named. Dates are
 * floating `YYYY-MM-DD`, since a caller bucketing in a named time zone has to
 * build its own instants from them; UTC instants would shift the window by
 * the offset.
 */
export function globSpan(pattern: string | null | undefined): [string, string] | null {
  const prefix = rstripChars(globPrefix(pattern), '_-')
  const fields = /^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?$/.exec(prefix)
  if (fields === null) return null
  const [, y, m, d] = fields
  const year = Number(y)
  const month = Number(m ?? 1)
  const day = Number(d ?? 1)
  // Date.UTC interprets years 0 through 99 as 1900 through 1999.
  const date = new Date(0)
  date.setUTCFullYear(year, month - 1, day)
  if (
    year === 0 ||
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  )
    return null
  const start = date.toISOString().slice(0, 10)
  if (d !== undefined) date.setUTCDate(day + 1)
  else if (m !== undefined) date.setUTCMonth(month)
  else date.setUTCFullYear(year + 1)
  if (date.getUTCFullYear() > 9999) return null
  return [start, date.toISOString().slice(0, 10)]
}

// A quoted glob character keeps travelling as a character, under a
// private mark, because bash tracks quoting per character and not per
// word: `'*'?.txt` still globs, on the `?` alone, and matches only a
// name starting with a literal star. A mark is one character wide, so
// every length relation between a spec's virtual, directory,
// vfsPath and rawPath keeps holding, and no mark is a glob
// character, so `hasGlob` already answers "does this word still glob".
// The marks are Unicode noncharacters, permanently unassigned and never
// valid interchange text -- the same impossible input `brace.ts` assumes
// away when it delimits its inert atoms with NUL.
const GLOB_MARKS: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(QUOTED_CHARS).map(([mark, ch]) => [ch, mark]),
)

// One native pass, not a per-character rebuild: every expanded word is
// marked and unmarked, so a JS-level loop made the cost quadratic in a
// loop that grows one word (`while true; do export X=$X.; done`).
export function hasGlob(segment: string, access?: SessionAccess): boolean {
  return (
    GLOB_CHARS.some((ch) => segment.includes(ch)) ||
    (extglobActive(access) && EXTGLOB_RE.test(segment))
  )
}

// Quote every glob character, the way enclosing quotes would. No live `[` is
// left for a `]`, `-` or `^` to be read by.
//
// One native pass, not a per-character rebuild, as unmarkGlobs is: every
// expanded word is marked and unmarked, so a JS-level loop made the cost
// quadratic in a loop that grows one word (`while true; do export X=$X.; done`).
export function markGlobs(text: string): string {
  return text.replace(/[*?[@+!()|]/g, (ch) => GLOB_MARKS[ch] ?? ch)
}

// The literal spelling: every quoted glob character as itself.
export function unmarkGlobs(text: string): string {
  return text.replace(/[\uFDD0-\uFDDB]/g, (mark) => QUOTED_CHARS[mark] ?? mark)
}

// Whether text still carries a glob character quoting made literal.
function hasGlobMarks(text: string): boolean {
  return Object.keys(QUOTED_CHARS).some((mark) => text.includes(mark))
}

/**
 * Mark the glob characters a backslash quotes in raw word text.
 *
 * Read the way bash reads an unquoted word: `\*` is a quoted star and
 * `\\*` is a literal backslash followed by a live star. The backslash is
 * left in place for the quote-removal pass that follows, which drops it
 * and leaves the mark behind.
 */
export function markEscapedGlobs(text: string): string {
  if (!text.includes('\\')) return text
  let out = ''
  let i = 0
  while (i < text.length) {
    const ch = text[i] ?? ''
    if (ch === '\\' && i + 1 < text.length) {
      const next = text[i + 1] ?? ''
      out += ch + (GLOB_MARKS[next] ?? next)
      i += 2
      continue
    }
    out += ch
    i += 1
  }
  return out
}

// Drop the marks from a spec, leaving the literal path it names.
function unmarkSpec(spec: PathSpec): PathSpec {
  return new PathSpec({
    virtual: unmarkGlobs(spec.virtual),
    directory: unmarkGlobs(spec.directory),
    vfsPath: unmarkGlobs(spec.vfsPath),
    rawPath: unmarkGlobs(spec.rawPath),
    pattern: spec.pattern === null ? null : unmarkGlobs(spec.pattern),
    resolved: spec.resolved,
  })
}

/**
 * The word after quote removal, once glob resolution is over.
 *
 * The marks come off here, and a word still carrying a pattern is frozen
 * as its literal: that pattern outlived its marks (an unmatched glob,
 * `set -f`, a backend that could not resolve it), and reading the
 * unmarked text as a pattern again would let a quoted metacharacter
 * match -- `rm '/data/*'?.txt` would be back to reaching every name the
 * live `?` alone would. A word that carried no marks is returned
 * untouched.
 */
export function literalWord(item: string | PathSpec): string | PathSpec {
  if (typeof item === 'string') return unmarkGlobs(item)
  if (!hasGlobMarks(item.virtual) && !hasGlobMarks(item.pattern ?? '')) return item
  const spec = unmarkSpec(item)
  if (spec.pattern === null) return spec
  return new PathSpec({
    virtual: spec.virtual,
    directory: spec.directory,
    vfsPath: spec.vfsPath,
    rawPath: spec.rawPath,
    pattern: null,
    resolved: true,
  })
}

/**
 * Quote text for the matcher, wherever in a pattern it goes: inside a bracket
 * expression a quoted `]` ends nothing, a `-` makes no range and a `^` negates
 * nothing.
 */
export function escapeGlob(text: string): string {
  return text.replace(/[*?[@+!()|\]\-^]/g, (ch) => GLOB_MARKS[ch] ?? ch)
}

// Whether a pattern spec is a typed word (not a directory listing). A
// classify-shaped word puts the pattern inside `virtual` (`/data/s*/x.txt`
// with directory `/data/s*/`); a dir-shaped spec (`PathSpec.dir`) sets
// `virtual` to the directory itself.
export function isWordShaped(p: PathSpec): boolean {
  return rstripSlash(p.virtual) !== rstripSlash(p.directory)
}

/** Path components under the active shell's pattern grammar. */
export function globParts(pattern: string, access?: SessionAccess): string[] {
  return extglobActive(access) ? patternParts(pattern) : pattern.split('/')
}

// Spell a match the way bash expansion would. Bash rewrites only the glob
// segments of the typed word; everything before the first glob segment keeps
// its typed spelling, so `../s*/x.txt` expands to `../sub/x.txt`. The walked
// tail has the same segment count in the typed word and in the match's
// virtual path, so the spelling is the typed head plus the match's last
// `walked` segments.
export function spellMatch(
  raw: string,
  virtual: string,
  walked: number,
  access?: SessionAccess,
): string {
  const head = globParts(rstripSlash(raw), access).slice(0, -walked)
  const tail = rstripSlash(virtual).split('/').slice(-walked)
  return [...head.map(unmarkGlobs), ...tail].join('/')
}

// Whether a match is a directory, the way a trailing slash asks. One stat
// per match, served from the index the readdir just filled. A link's own
// row is followed through `targetStat`, which stats what the link reaches,
// so a link to a directory is kept and a link to a file or to nothing is
// dropped, bash's own rule for `*/`. Without a stat function every match is
// kept, since nothing can tell them apart.
async function isDirectory<A, I>(
  stat: ((client: A, path: PathSpec, index?: I) => Promise<FileStat>) | undefined,
  client: A,
  match: PathSpec,
  index: I | undefined,
  targetStat: LinkTargetStat | undefined,
): Promise<boolean> {
  if (stat === undefined) return true
  let row: FileStat
  try {
    row = await stat(client, match, index)
  } catch (err) {
    if (isFsError(err)) return false
    throw err
  }
  if (row.type === FileType.SYMLINK && targetStat !== undefined) {
    const target = await targetStat(rstripSlash(match.virtual))
    return target?.type === FileType.DIRECTORY
  }
  return row.type === FileType.DIRECTORY
}

// Shared resolve_glob loop: resolved specs pass through, pattern specs
// expand segment-by-segment (mid-path aware, spelled as typed), an
// unmatched glob word stays the literal (bash nullglob off: the command
// then errors on it like GNU), and a pattern matching more than `limit`
// paths is refused (`GlobLimitError`), not cut short; -1 for no limit.
// Per-backend glob modules bind their own readdir.
//
// The spec shape is how a caller chooses between the two answers, and the
// choice matters because the literal is not distinguishable from a match by
// looking at it: a file may be named exactly like the word that globbed for
// it. A word-shaped spec asks for bash's own answer, literal included. A
// directory-shaped spec (`PathSpec.dir`) asks for matches alone, so an empty
// list means nothing matched -- what a caller merging these matches with
// another source needs, since only it can tell whether the union is empty.
export async function resolveGlobWith<A, I>(
  readdir: (client: A, path: PathSpec, index?: I, remainingDepth?: number) => Promise<string[]>,
  client: A,
  paths: readonly PathSpec[],
  index: I | undefined,
  limit = -1,
  stat?: (client: A, path: PathSpec, index?: I) => Promise<FileStat>,
  targetStat?: LinkTargetStat,
  access?: SessionAccess,
  follow?: FollowOperands,
  signal: AbortSignal | null = callerSignal() ?? null,
  exactStat?: (client: A, path: PathSpec, index?: I) => Promise<FileStat>,
  concurrentReads?: (directory: string) => number,
  statMany?: (paths: PathSpec[]) => Promise<Map<string, FileStat>>,
  below = 0,
): Promise<PathSpec[]> {
  const vis = sessionVisibility(access)
  const isGlob = (p: PathSpec): boolean => !p.resolved && p.pattern !== null && p.pattern !== ''
  // Several words are expanded side by side, their calls together no more than
  // the mount takes at once.
  const globs = concurrentReads === undefined ? [] : paths.filter(isGlob)
  const width =
    globs.length < 2
      ? 1
      : Math.max(1, Math.floor(Math.min(...globs.map((p) => concurrentReads?.(p.virtual) ?? 1))))
  if (width > 1) {
    const calls = new ConcurrencyLimiter(width)
    readdir = within(calls, signal, readdir)
    stat &&= within(calls, signal, stat)
    targetStat &&= within(calls, signal, targetStat)
    exactStat &&= within(calls, signal, exactStat)
    statMany &&= within(calls, signal, statMany)
  }
  const expand = async (p: PathSpec): Promise<PathSpec[]> => {
    if (isGlob(p)) {
      // A trailing slash asks for directories only, and every match keeps
      // one (`*/` -> `sub/`), the same rule the shell tier applies in
      // workspace/expand/globs.ts. The slash is not part of the spelling
      // to rebuild, so it comes off the word here and goes back on each
      // match; the literal answer to a zero-match glob is still the word
      // as typed (#1065).
      const dirsOnly = p.rawPath.endsWith('/') && p.rawPath !== p.virtual
      const word = dirsOnly
        ? new PathSpec({
            virtual: p.virtual,
            directory: p.directory,
            vfsPath: p.vfsPath,
            pattern: p.pattern,
            resolved: p.resolved,
            rawPath: rstripSlash(p.rawPath),
          })
        : p
      // The hidden filter sits here, in the one loop every backend's
      // resolveGlob runs through, because per-backend glob modules bind
      // raw readdirs that never pass the command guards. It runs
      // before the empty-match test so an all-hidden match set reads as
      // no matches and falls back to the literal word, exactly what bash
      // prints when nothing matched.
      let matched = (
        await expandPattern(
          readdir,
          client,
          word,
          index,
          access,
          signal,
          exactStat,
          concurrentReads,
          statMany,
          below,
        )
      ).filter((m) => pathVisible(vis, m.virtual))
      if (dirsOnly) {
        const kept: PathSpec[] = []
        for (const m of matched) {
          if (await isDirectory(stat, client, m, index, targetStat)) {
            kept.push(
              new PathSpec({
                virtual: m.virtual,
                directory: m.directory,
                vfsPath: m.vfsPath,
                pattern: m.pattern,
                resolved: m.resolved,
                rawPath: `${m.rawPath}/`,
              }),
            )
          }
        }
        matched = kept
      }
      // Dir-shaped specs keep the empty result, which is what a caller
      // that has to merge these matches with another source asks for.
      if (matched.length === 0 && isWordShaped(p)) {
        // The literal is the word after quote removal, so the marks come
        // off here.
        return [
          unmarkSpec(
            new PathSpec({
              virtual: p.virtual,
              directory: p.directory,
              vfsPath: p.vfsPath,
              pattern: null,
              resolved: true,
              rawPath: p.rawPath,
            }),
          ),
        ]
      }
      if (limit >= 0 && matched.length > limit) {
        throw new GlobLimitError(unmarkGlobs(p.rawPath), limit)
      }
      // A typed word's matches are the words bash would have put on the
      // line, so a link one names resolves as the name typed would; an
      // internal expansion's matches are left as listed.
      return follow !== undefined && isWordShaped(p) ? followMatches(follow, matched) : matched
    }
    return [p]
  }
  const result: PathSpec[] = []
  for await (const found of globLevel(paths, expand, () => width)) {
    for (const match of found) result.push(match)
  }
  return result
}

/** `call`, started once `calls` has room for it. */
function within<Args extends unknown[], R>(
  calls: ConcurrencyLimiter,
  signal: AbortSignal | null,
  call: (...args: Args) => Promise<R>,
): (...args: Args) => Promise<R> {
  return async (...args) => {
    const release = await calls.acquire(signal ?? undefined)
    try {
      return await call(...args)
    } finally {
      release()
    }
  }
}

/**
 * Whether one directory entry answers a pathname-expansion segment.
 * `fnmatch` plus bash's leading-dot rule: a name starting with `.` is
 * matched only by a pattern that also starts with `.` (so `*`, `?h` and
 * `[.]h` pass over `.h`), unless the session has `shopt -s dotglob`.
 * Pathname expansion's rule alone; `find -name` and `case` match through
 * `fnmatch` directly.
 */
export function globNameMatches(name: string, pattern: string, access?: SessionAccess): boolean {
  return fnmatch(name, pattern, extglobActive(access), !dotglobActive(access))
}

/** Read one level in order, keeping only a batch of parent results in flight. */
export async function* globLevel<T, R>(
  level: readonly T[],
  step: (parent: T) => Promise<R>,
  concurrentReads?: (parent: T) => number,
): AsyncGenerator<R> {
  const width =
    concurrentReads === undefined
      ? 1
      : Math.max(
          1,
          Math.floor(
            level.reduce((min, parent) => Math.min(min, concurrentReads(parent)), level.length),
          ),
        )
  for (let start = 0; start < level.length; start += width) {
    const batch = level.slice(start, start + width)
    if (batch.length === 1) {
      for (const parent of batch) yield await step(parent)
    } else {
      // A later parent can fail faster than the first failing one.
      for (const result of await Promise.allSettled(batch.map(step))) {
        if (result.status === 'rejected') throw result.reason
        yield result.value
      }
    }
  }
}

/**
 * The stats `statMany` answers for `paths`, by virtual path; none when it
 * cannot ask, so each path is stat'ed on its own. Mirrors Python's
 * `_stats_together`.
 */
async function statsTogether(
  statMany: (paths: PathSpec[]) => Promise<Map<string, FileStat>>,
  paths: PathSpec[],
): Promise<Map<string, FileStat>> {
  try {
    return await statMany(paths)
  } catch (err) {
    if (!isEnoent(err) && !isEnotdir(err) && !isRefusal(err)) throw err
    logger.debug?.(`glob: stats together failed: ${String(err)}`)
    return new Map()
  }
}

/**
 * Expand a glob PathSpec segment-by-segment via readdir.
 *
 * Mirrors bash globbing: every path component containing a glob character is
 * matched against the entries of its (already expanded) parent directory, so
 * a mid-path pattern (a `Demo_*` directory segment followed by `page.md`)
 * never reaches the backend as a literal `*` path segment. An intermediate
 * match that cannot be listed (a file, or a vanished entry) is skipped,
 * matching bash's directories-only descent for non-final components. Fixed
 * names in a row are one path: a last one is checked whole, by one stat in
 * place of a listing per folder, and one a pattern follows is only listed.
 * `statMany` asks the stats of several files together: a fixed last name is
 * checked under every folder of its level in one such call, and a file it
 * leaves out by its own stat. Each listing is told how many levels the walk
 * still takes from there, `below` of them under the matches, so a mount that
 * can answers the later ones with it.
 */
export async function expandPattern<A, I>(
  readdir: (client: A, path: PathSpec, index?: I, remainingDepth?: number) => Promise<string[]>,
  client: A,
  path: PathSpec,
  index?: I,
  access?: SessionAccess,
  signal: AbortSignal | null = callerSignal() ?? null,
  exactStat?: (client: A, path: PathSpec, index?: I) => Promise<FileStat>,
  concurrentReads?: (directory: string) => number,
  statMany?: (paths: PathSpec[]) => Promise<Map<string, FileStat>>,
  below = 0,
): Promise<PathSpec[]> {
  const prefix = path.virtual.slice(0, rstripSlash(path.virtual).length - path.vfsPath.length)
  const segments = path.vfsPath === '' ? [] : globParts(path.vfsPath, access)
  // Two spec shapes reach resolvers: a full pattern path (classify), where
  // the pattern is already the last segment, and a directory-shaped spec
  // (PathSpec.dir), where the pattern applies to the directory's entries.
  if (path.pattern !== null && path.pattern !== '' && segments.at(-1) !== path.pattern) {
    segments.push(path.pattern)
  }
  let first = segments.findIndex((seg) => hasGlob(seg, access))
  if (first < 0) first = segments.length - 1
  // The head above the first glob segment is a real directory, so a glob
  // character quoted inside it is part of the name to list.
  const base = unmarkGlobs(rstripSlash(prefix + segments.slice(0, first).join('/')) || '/')
  let level = [base]
  let names: string[] = []
  for (const [offset, seg] of segments.slice(first).entries()) {
    const nextLevel: string[] = []
    const hasPattern = hasGlob(seg, access)
    let literal = unmarkGlobs(seg)
    const fixed =
      exactStat !== undefined &&
      !hasPattern &&
      literal !== '' &&
      literal !== '.' &&
      literal !== '..'
    if (fixed) {
      names.push(literal)
      if (first + offset < segments.length - 1) continue
      literal = names.join('/')
    } else if (names.length > 0) {
      const run = names.join('/')
      level = level.map((parent) => `${rstripSlash(parent)}/${run}`)
      names = []
    }
    const known =
      fixed && statMany !== undefined && level.length > 1
        ? // A fixed last name names files: their stats are asked together.
          await statsTogether(
            statMany,
            level.map((parent) => {
              const child = `${rstripSlash(parent)}/${literal}`
              return PathSpec.fromStrPath(child, rekey(path.virtual, path.vfsPath, child))
            }),
          )
        : new Map<string, FileStat>()
    // Made after the stats are asked, so a batch that fails leaves no matcher
    // to close.
    const matcher = new Glob(
      seg,
      extglobActive(access),
      !dotglobActive(access),
      'shell',
      signal ?? undefined,
    )
    const children = async (parent: string): Promise<string[]> => {
      signal?.throwIfAborted()
      try {
        if (fixed) {
          const child = `${rstripSlash(parent)}/${literal}`
          if (known.has(child)) return [child]
          const spec = PathSpec.fromStrPath(child, rekey(path.virtual, path.vfsPath, child))
          try {
            return (await exactStat(client, spec, index)) instanceof FileStat ? [child] : []
          } catch (error) {
            // A directory can be listable without access to a child's metadata.
            if (!isRefusal(error)) throw error
            logger.debug?.(`glob: stat denied for ${child}, listing parent`)
            signal?.throwIfAborted()
            parent = child.slice(0, child.lastIndexOf('/')) || '/'
          }
        }
        // Directory-shaped, carrying the segment as the pattern: a backend
        // whose listing for this level is a bounded window moves the window to
        // what the glob asks for instead of filtering its own (the
        // dated-message channels). Every other readdir reads the directory
        // off the same spec and ignores the field. A literal segment carries
        // none, so it keeps its warm listing.
        return await readdir(
          client,
          new PathSpec({
            virtual: parent,
            directory: parent,
            vfsPath: rekey(path.virtual, path.vfsPath, parent),
            pattern: hasPattern ? seg : null,
          }),
          index,
          segments.length - first - offset + below,
        )
      } catch (err) {
        // bash skips a directory it cannot open, so a pattern under one
        // matches nothing there and the word stays as typed.
        if (!isEnoent(err) && !isEnotdir(err) && !isRefusal(err)) throw err
        logger.debug?.(`glob: ${parent} yields nothing: ${String(err)}`)
        return []
      }
    }
    try {
      for await (const entries of globLevel(level, children, concurrentReads)) {
        // A cold listing marks a folder with a trailing slash (box, gdrive,
        // dropbox); the marker is not part of the name.
        for (const e of entries) {
          const entry = rstripSlash(e)
          if (await matcher.matchesAsync(entry.split('/').pop() ?? '')) nextLevel.push(entry)
        }
      }
    } finally {
      matcher.close()
    }
    // bash sorts a pathname expansion.
    level = [...new Set(nextLevel)].sort(compareCodePoints)
    if (level.length === 0) return []
  }
  const matches = level.map((e) => PathSpec.fromStrPath(e, rekey(path.virtual, path.vfsPath, e)))
  // A typed word (raw differs from virtual) spells its matches; the
  // dir-shaped specs internal expansions build (PathSpec.dir) have no typed
  // form and keep the resolved virtual.
  if (path.rawPath === path.virtual) return matches
  const walked = segments.length - first
  const raw = path.rawPath
  return matches.map(
    (m) =>
      new PathSpec({
        virtual: m.virtual,
        directory: m.directory,
        vfsPath: m.vfsPath,
        pattern: m.pattern,
        resolved: m.resolved,
        rawPath: spellMatch(raw, m.virtual, walked, access),
      }),
  )
}

/**
 * A resolver of glob operands over `readdir`, path-first: `stat` is what lets
 * a trailing slash keep directories only, `targetStat` what a link it matched
 * points at, `follow` the line's operand resolution a typed word's matches
 * take, and `resolved` is told what each resolution answers, in order: the
 * operands a command's reads are warmed ahead of. `exactStat` answers an
 * entry's own row directly when a segment names it literally, and `statMany`
 * the rows of several files together, for a fixed last name. Mirrors Python's
 * `make_resolve_glob`.
 */
export function makeResolveGlob(
  readdir: GlobReaddir,
  limit = -1,
  stat?: StatFn,
  targetStat?: LinkTargetStat,
  access?: SessionAccess,
  follow?: FollowOperands,
  resolved?: (found: PathSpec[]) => void,
  exactStat?: StatFn,
  concurrentReads?: (directory: string) => number,
  statMany?: (paths: PathSpec[]) => Promise<Map<string, FileStat>>,
): ResolveGlobFn {
  return async (paths, below = 0) => {
    const found = await resolveGlobWith(
      (_client: null, path: PathSpec, _index?: undefined, remainingDepth = 1) =>
        readdir(path, remainingDepth),
      null,
      paths,
      undefined,
      limit,
      stat === undefined ? undefined : (_client: null, path: PathSpec) => stat(path),
      targetStat,
      access,
      follow,
      undefined,
      exactStat === undefined ? undefined : (_client: null, path: PathSpec) => exactStat(path),
      concurrentReads,
      statMany,
      below,
    )
    resolved?.(found)
    return found
  }
}

// The line's operand resolution over a word's matches. A followed name keeps
// its spelling but takes the target's key, which the walk leaves for the
// mount to stamp.
async function followMatches(follow: FollowOperands, matched: PathSpec[]): Promise<PathSpec[]> {
  const followed = await follow(matched)
  return matched.flatMap((m, i) => {
    const f = followed[i]
    if (!(f instanceof PathSpec)) return []
    return f.virtual === m.virtual
      ? [f]
      : [PathSpec.fromStrPath(f, rekey(m.virtual, m.vfsPath, f.virtual))]
  })
}

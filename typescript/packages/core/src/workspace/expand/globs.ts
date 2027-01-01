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

import { fnmatch } from '../../utils/fnmatch.ts'
import { visibleEnv } from '../session/state.ts'
import { shellVoice } from '../../shell/voice.ts'
import { childMountNames, namespaceNames } from '../../view/namespace_view.ts'
import {
  callerSignal,
  currentCaller,
  sessionAccess,
  sessionVisibility,
} from '../../context/session_context.ts'
import { YieldBudget } from '../../io/yield_budget.ts'
import { listingOptions } from '../planner/walk.ts'
import { walkBound } from '../../policy/builtin/output_cap.ts'
import type { NamespaceLinks, SessionAccess } from '../../view/types.ts'
import type { DispatchFn } from '../../runtime/types.ts'
import { mountKey } from '../../utils/key_prefix.ts'
import { FileStat, FileType, PathSpec } from '../../types.ts'
import { isFsError } from '../../errors/fs.ts'
import { GlobLimitError } from '../../errors/types.ts'
import type { MountEntry } from '../mount/mount.ts'
import type { MountRegistry } from '../mount/registry.ts'
import {
  globLevel,
  globNameMatches,
  globParts,
  hasGlob as hasGlobChars,
  literalWord,
  makeResolveGlob,
  markGlobs,
  spellMatch,
  unmarkGlobs,
} from '../../utils/glob_walk.ts'
import { parent } from '../../utils/path.ts'
import { rstripSlash, stripSlash, compareCodePoints } from '../../stdlib/str.ts'
import { DiscardSignal, ExitSignal, TooManyMatches } from '../../shell/errors.ts'
import { SHOPT_DEFAULTS } from '../../shell/constants.ts'
import type { SessionState } from '../session/session.ts'
import { encodeText } from '../../shell/bytes.ts'
import { CycleError } from '../../utils/errors.ts'

// How deep a `**` descends. bash has no cap, but every level here is
// one listing per directory, so an accidental `**` over a large tree is
// bounded rather than open-ended.
const GLOBSTAR_MAX_DEPTH = 32

// The `shopt` options pathname expansion reads. `dotglob` is applied
// inside the backend glob (`globNameMatches`), so it does not travel
// here.
export interface GlobOptions {
  access?: SessionAccess
  nullglob: boolean
  failglob: boolean
  globstar: boolean
  extglob: boolean
  // The GLOBIGNORE patterns, each matched against a whole spelled match.
  ignore?: readonly string[]
}

/**
 * Whether a GLOBIGNORE pattern matches a spelled match. A pattern matches
 * component by component, as a pathname does, but one ending in `*` takes any
 * components left too: bash hides `d/a` under `*` and `d*`, not under `*a`
 * or `d`. Mirrors Python's `_ignored`.
 */
function ignored(spelling: string, options: GlobOptions): boolean {
  const parts = spelling.split('/')
  return (
    options.ignore?.some((pattern) => {
      const pats = globParts(pattern, options.access)
      const openEnd = pattern.endsWith('*') && !pattern.endsWith('\\*')
      return (
        (pats.length === parts.length || (openEnd && pats.length < parts.length)) &&
        pats.every((pat, i) => fnmatch(parts[i] ?? '', pat, options.extglob))
      )
    }) ?? false
  )
}

export function globOptions(session: SessionState): GlobOptions {
  session.syncShopts()
  return {
    access: sessionAccess(session),
    nullglob: session.shopts.nullglob ?? SHOPT_DEFAULTS.get('nullglob') ?? false,
    failglob: session.shopts.failglob ?? SHOPT_DEFAULTS.get('failglob') ?? false,
    globstar: session.shopts.globstar ?? SHOPT_DEFAULTS.get('globstar') ?? false,
    extglob: session.shopts.extglob ?? SHOPT_DEFAULTS.get('extglob') ?? false,
    ignore: (visibleEnv(session).GLOBIGNORE ?? '').split(':').filter(Boolean),
  }
}

// A directory's entries as the dispatcher lists them, the listing a glob
// walks: the session's hides, the links and the nested mount roots are the
// dispatcher's to apply. Mirrors Python's _listing.
async function listing(
  dispatch: DispatchFn,
  path: PathSpec,
  remainingDepth: number,
): Promise<string[]> {
  const [entries] = await dispatch(
    'readdir',
    path,
    [],
    listingOptions(path, undefined, remainingDepth),
  )
  return [...(entries as string[])]
}

// A path's row as the dispatcher answers it. Mirrors Python's _stat_of.
async function statOf(dispatch: DispatchFn, path: PathSpec, nofollow = false): Promise<FileStat> {
  const [row] = await dispatch('stat', path, [], nofollow ? { nofollow } : undefined)
  return row as FileStat
}

/**
 * Expand pattern specs on one mount, one at a time, through the dispatcher's
 * listing and stat, refused past `limit` matches (-1 for any). A mount that
 * lists nothing, or no dispatcher (a registry no workspace wired one into),
 * leaves every word as typed. Each word is keyed below the mount before the
 * walk reads it. `below` is how many levels under the matches the caller goes
 * on to. Mirrors Python's expand_glob.
 */
export async function expandGlob(
  dispatch: DispatchFn | null,
  mount: MountEntry,
  paths: readonly PathSpec[],
  limit: number,
  access?: SessionAccess,
  below = 0,
): Promise<PathSpec[]> {
  if (dispatch === null || !mount.answers('readdir')) return [...paths]
  const prefix = rstripSlash(mount.prefix)
  const resolve = makeResolveGlob(
    (p, remainingDepth) => listing(dispatch, p, remainingDepth),
    limit,
    (p) => statOf(dispatch, p),
    undefined,
    access,
    undefined,
    undefined,
    mount.answers('stat') ? (p) => statOf(dispatch, p, true) : undefined,
    () => mount.vfs.concurrentReads,
  )
  const out: PathSpec[] = []
  for (const p of paths) {
    const spec = new PathSpec({
      virtual: p.virtual,
      directory: p.directory,
      ...(p.pattern !== null ? { pattern: p.pattern } : {}),
      resolved: p.resolved,
      vfsPath: mountKey(p.virtual, prefix),
      rawPath: p.rawPath,
    })
    for (const item of await resolve([spec], below)) out.push(item)
  }
  return out
}

// Virtual paths a directory owes the namespace, matching a segment.
// Child mounts and symlinks are namespace state no backend can see, so a
// glob that stops at one backend misses both: a nested mount's keys live
// in another VFS, and no VFS stores a link. This is the union
// mergeReaddir already applies to a listing, filtered by the glob segment
// with the same matcher backends use, and filtered by the bound session's
// visibility, as the backend's own matches are, so a scoped session never
// learns an ungranted mount's name from an expansion.
function namespaceChildren(
  registry: MountRegistry,
  links: NamespaceLinks | null,
  directory: string,
  pattern: string,
  access?: SessionAccess,
): string[] {
  const base = rstripSlash(directory)
  return namespaceNames(sessionVisibility(access), registry.mountPrefixes(), links, directory)
    .filter((name) => globNameMatches(name, pattern, access))
    .map((name) => `${base}/${name}`)
}

// The mount owning a path, falling back to the word's own.
function mountOf(registry: MountRegistry, virtual: string, fallback: MountEntry): MountEntry {
  return registry.tryMountFor(virtual) ?? fallback
}

// The directory a backend must list to answer a glob's parent. bash
// descends through a symlinked directory during pathname expansion
// (`base/dlink/*` and `base/*/f2` both reach the target's entries), but a
// link is namespace state no backend can see, so the parent has to be
// resolved here or the listing comes back empty and the word stays
// literal. The match keeps the typed spelling, exactly as bash reports
// `base/dlink/f2` rather than the target's path.
function listingDir(links: NamespaceLinks | null, directory: string): string {
  if (links === null) return directory
  const base = rstripSlash(directory) || '/'
  let real: string
  try {
    real = links.follow(base)
  } catch (err) {
    // A loop resolves to nothing, which is bash's own answer: the word
    // matches no file and stays literal.
    if (err instanceof CycleError) return directory
    throw err
  }
  return real === base ? directory : `${rstripSlash(real)}/`
}

// Move matches found under a resolved directory back to the typed one.
function respell(virtuals: readonly string[], directory: string): string[] {
  const base = rstripSlash(directory)
  return virtuals.map((v) => `${base}/${v.slice(v.lastIndexOf('/') + 1)}`)
}

// Key matched virtual paths to their mounts and spell them as typed.
function toSpecs(
  virtuals: readonly string[],
  item: PathSpec,
  registry: MountRegistry,
  mount: MountEntry,
  walked: number,
  access?: SessionAccess,
): PathSpec[] {
  return virtuals.map((v) => {
    const prefix = rstripSlash(mountOf(registry, v, mount).prefix)
    const base = PathSpec.fromStrPath(v, mountKey(v, prefix))
    return new PathSpec({
      virtual: base.virtual,
      directory: base.directory,
      vfsPath: base.vfsPath,
      rawPath: spellMatch(item.rawPath, v, walked, access),
    })
  })
}

// Union a backend's matches with the namespace-owed ones. Sorted, because
// bash sorts a pathname expansion and the two sources are enumerated
// separately. The backend is asked with a directory-shaped spec, which
// answers with matches alone, so "nothing matched" arrives as an empty list
// and the caller reinstates the literal only when the union is empty too.
//
// A match is a child of the directory it was globbed in, so a spec that is
// the directory itself is not one. The shared resolver never answers a
// dir-shaped ask that way, but `glob` is a public hook and a VFS
// reinstating the literal on its own would hand back the spec it was given.
// Unlike the word comparison this replaces, the test cannot discard a real
// match: a match is strictly longer than the directory holding it, while a
// word can be spelled exactly like one. `directory` arrives with its marks
// off, because a match is a real path a backend listed: a glob character
// quoted in the directory's name is a character of it, and the marked
// spelling would match no match at all.
function mergeNamespace(
  matches: readonly PathSpec[],
  extra: readonly string[],
  directory: string,
  registry: MountRegistry,
  mount: MountEntry,
): PathSpec[] {
  const specs = matches.filter((m) => m.virtual.startsWith(directory) && m.virtual !== directory)
  const seen = new Set(specs.map((m) => m.virtual))
  for (const virtual of extra) {
    if (seen.has(virtual)) continue
    seen.add(virtual)
    // A nested mount root belongs to the mount it opens, not to the one
    // being listed, so it is keyed against its own backend.
    const owner = rstripSlash(mountOf(registry, virtual, mount).prefix)
    specs.push(PathSpec.fromStrPath(virtual, mountKey(virtual, owner)))
  }
  return specs.sort((a, b) => compareCodePoints(a.virtual, b.virtual))
}

// One descent step: the dispatcher's listing of the parent's mount, matched,
// plus the namespace's. The walk can cross into a nested mount, because a
// mid-path segment may match a mount root, so the mount listed is the one
// owning that parent rather than the one owning the typed word. It can
// equally descend through a symlinked directory, so the parent is resolved
// through the namespace first and the matches are spelled back under the
// name that was typed. `below` is how many levels the walk takes after it.
async function levelMatches(
  registry: MountRegistry,
  mount: MountEntry,
  links: NamespaceLinks | null,
  dirVirtual: string,
  seg: string,
  access?: SessionAccess,
  below = 0,
): Promise<string[]> {
  const real = listingDir(links, dirVirtual)
  const owner = mountOf(registry, real, mount)
  await owner.ensureReady()
  const prefix = rstripSlash(owner.prefix)
  const out: string[] = []
  if (owner.answers('readdir')) {
    const patternDir = prefix + markGlobs(real.slice(prefix.length))
    const spec = new PathSpec({
      virtual: patternDir,
      directory: patternDir,
      vfsPath: markGlobs(mountKey(real, prefix)),
      pattern: seg,
      resolved: false,
    })
    try {
      // One step of a walk is not the word's expansion, which
      // resolveGlobs limits once the walk is done.
      const matches = await expandGlob(
        registry.dispatchFor(access),
        owner,
        [spec],
        -1,
        access,
        below,
      )
      // A descent step yields children, so a match that is the parent
      // itself is not one. A backend asked to list a path that is really
      // a file answers with that file, which walked back out as a
      // doubled segment (`/base/f*/f1` -> `/base/base/f1`); bash keeps
      // the literal because a file is not a directory to descend into.
      const base = `${rstripSlash(real)}/`
      for (const m of matches) {
        if (m.virtual.startsWith(base)) out.push(m.virtual)
      }
    } catch (err) {
      // fs-coded failures mean this parent is not a listable directory
      // (bash skips it); anything else is a real bug and propagates. A
      // nested mount root or a link under it is still real.
      if ((err as { code?: string }).code === undefined) throw err
    }
  }
  for (const item of namespaceChildren(registry, links, real, seg, access)) out.push(item)
  return real === dirVirtual ? out : respell(out, dirVirtual)
}

// Stamp a glob match with the spelling the user's word implies.
// Bash expands `sub/*.txt` to relative matches (`sub/a.txt`), keeping
// the typed prefix. The glob item's rawPath records the word as typed;
// matches rebuild it by swapping the resolved directory prefix for the
// typed one. Words with no distinct spelling (absolute: rawPath ===
// virtual) keep the resolved virtual, as do matches that already carry
// one.
function matchRaw(item: PathSpec, match: PathSpec): PathSpec {
  if (item.rawPath === item.virtual || match.rawPath !== match.virtual) return match
  // A mark is one character wide, so the directory's marked and literal
  // spellings are the same length and this cut holds either way; only the
  // head that is carried over has to lose its marks.
  if (!match.virtual.startsWith(unmarkGlobs(item.directory))) return match
  const rawDir = unmarkGlobs(item.rawPath.slice(0, item.rawPath.lastIndexOf('/') + 1))
  const spelled = rawDir + match.virtual.slice(item.directory.length)
  return new PathSpec({
    virtual: match.virtual,
    directory: match.directory,
    pattern: match.pattern,
    resolved: match.resolved,
    vfsPath: match.vfsPath,
    rawPath: spelled,
  })
}

function joinSpelling(head: string, name: string): string {
  if (head === '') return name
  return `${rstripSlash(head)}/${name}`
}

// Every entry under a directory, at any depth, with its spelling and whether
// it is a link. A link is listed and never entered, wherever it leads, so a
// loop ends where it starts; the directory descended from may be one itself,
// as the head of a word is followed. Mirrors Python's _descend.
async function descend(
  registry: MountRegistry,
  mount: MountEntry,
  links: NamespaceLinks | null,
  parent: string,
  spelled: string,
  depth: number,
  access?: SessionAccess,
): Promise<[string, string, boolean][]> {
  if (depth >= GLOBSTAR_MAX_DEPTH) return []
  // The table keys a link by its real parent.
  const real = rstripSlash(listingDir(links, `${parent}/`))
  const out: [string, string, boolean][] = []
  const children = [
    ...new Set(await levelMatches(registry, mount, links, `${parent}/`, '*', access)),
  ].sort(compareCodePoints)
  for (const child of children) {
    const name = child.split('/').pop() ?? ''
    const childSpelled = joinSpelling(spelled, name)
    const linked = links?.isLink(`${real}/${name}`) === true
    out.push([child, childSpelled, linked])
    if (linked) continue
    for (const item of await descend(
      registry,
      mount,
      links,
      child,
      childSpelled,
      depth + 1,
      access,
    ))
      out.push(item)
  }
  return out
}

// Expand a word level by level, one segment at a time. A glob in a
// non-final segment (`s*/x.txt`) cannot resolve in one listing, so each
// segment is matched against its (already expanded) parents with the owning
// backend's own single-level glob, and an intermediate match that cannot be
// listed is skipped, as in bash's directories-only descent. The walk starts
// at the first glob or dot segment: a `.` or `..` applies to each parent
// that is a directory, `..` climbing from where a link leads, which is the
// kernel's walk of `name/..` that bash's opendir makes, so a missing or
// plain-file name in front of one matches nothing. Under `globstar` a `**` segment matches
// zero or more directory levels: the parent itself where it is a directory
// (spelled with a trailing slash when no glob stands before the `**`,
// `d/**` -> `d/` but `d*/**` -> `d`, and left out for a bare `**`) plus every
// descendant. A run of them reads as one. The rest of a word is looked for in
// the links it listed too, except where the word starts with it: `d/**/f`
// finds `d/link/f` and `**/f` does not. The spelling is carried level by level,
// the typed head plus each segment as matched. Mirrors Python's _walk.
async function walk(
  item: PathSpec,
  mount: MountEntry,
  registry: MountRegistry,
  links: NamespaceLinks | null,
  globstar: boolean,
  access?: SessionAccess,
): Promise<PathSpec[]> {
  const typed = globParts(stripSlash(item.dotted ?? item.virtual), access)
  const first = typed.findIndex((seg) => hasGlobChars(seg, access) || seg === '.' || seg === '..')
  const raw = globParts(rstripSlash(item.rawPath), access).map(unmarkGlobs)
  let spelledHead = raw.slice(0, raw.length - (typed.length - first)).join('/')
  if (item.rawPath.startsWith('/') && spelledHead === '') spelledHead = '/'
  // The head above the first glob or dot segment is a real directory, so a
  // glob character quoted inside it is part of the name to list.
  const head = unmarkGlobs('/' + typed.slice(0, first).join('/'))
  type Match = [string, string, boolean]
  let level: Match[] = [[head, spelledHead, false]]
  const signal = callerSignal()
  // The levels the walk surely takes after segment `i`: a `.`, a `..` and a
  // `**` end what is known of them.
  const levelsAfter = (i: number): number => {
    const rest = typed.slice(i + 1)
    const open = rest.findIndex((seg) => seg === '.' || seg === '..' || (globstar && seg === '**'))
    return open < 0 ? rest.length : open
  }
  for (const [i, seg] of typed.entries()) {
    if (i < first || (globstar && seg === '**' && i > first && typed[i - 1] === '**')) continue
    const gathered: Match[] = []
    const step = async ([dir, spelled]: Match): Promise<Match[]> => {
      signal?.throwIfAborted()
      if (seg === '.' || seg === '..') {
        if (await isDirectory(registry, mount, links, dir, access)) {
          const real = links !== null ? links.follow(dir) : dir
          return [[seg === '..' ? parent(real) : dir, joinSpelling(spelled, seg), false]]
        }
        return []
      }
      if (globstar && seg === '**') {
        const below = await descend(registry, mount, links, dir, spelled, 0, access)
        const own: Match[] =
          below.length > 0 || (await isDirectory(registry, mount, links, dir, access))
            ? [[dir, spelled, true]]
            : []
        const realOnly = spelled === '' && typed.slice(i + 1).some((rest) => rest !== '**')
        return own.concat(
          below
            .filter(([, , linked]) => !(linked && realOnly))
            .map(([v, sp]): Match => [v, sp, false]),
        )
      }
      const children = await levelMatches(
        registry,
        mount,
        links,
        `${rstripSlash(dir)}/`,
        seg,
        access,
        levelsAfter(i),
      )
      return children.map((child) => [
        child,
        joinSpelling(spelled, child.split('/').pop() ?? ''),
        false,
      ])
    }
    const concurrentReads =
      seg === '.' || seg === '..' || (globstar && seg === '**')
        ? undefined
        : ([dir]: Match) => mountOf(registry, listingDir(links, dir), mount).vfs.concurrentReads
    for await (const matches of globLevel(level, step, concurrentReads)) {
      for (const match of matches) gathered.push(match)
    }
    // bash sorts a pathname expansion, and the backend and the namespace
    // are enumerated separately, so the union is ordered here, one entry
    // per spelling.
    const seen = new Map<string, Match>()
    for (const entry of gathered) if (!seen.has(entry[1])) seen.set(entry[1], entry)
    level = [...seen.values()].sort((a, b) => compareCodePoints(a[1], b[1]))
    if (level.length === 0) return []
  }
  const fixed = !typed.slice(first, -1).some((seg) => hasGlobChars(seg, access))
  return level
    .filter(([, sp]) => sp !== '')
    .map(([v, sp, isSelf]) => {
      const base = PathSpec.fromStrPath(
        v,
        mountKey(v, rstripSlash(mountOf(registry, v, mount).prefix)),
      )
      return new PathSpec({
        virtual: base.virtual,
        directory: base.directory,
        vfsPath: base.vfsPath,
        rawPath: isSelf && fixed ? `${rstripSlash(sp)}/` : sp,
      })
    })
}

// Whether a match is a directory, the way a trailing slash asks. bash keeps
// a directory or a symlink to one and drops a regular file or a broken link
// (bash 5.2, `*/`). A nested mount root is a directory by construction;
// anything else is the dispatcher's stat of the link-resolved path, one per
// match. The mount it lands on is readied first, as levelMatches readies one
// before listing it, because a link can point into a mount nothing has
// touched yet. An unclassified match is dropped.
async function isDirectory(
  registry: MountRegistry,
  mount: MountEntry,
  links: NamespaceLinks | null,
  virtual: string,
  access?: SessionAccess,
): Promise<boolean> {
  let real = virtual
  if (links !== null) {
    try {
      real = links.follow(virtual)
    } catch (err) {
      if (err instanceof CycleError) return false
      throw err
    }
  }
  const owner = mountOf(registry, real, mount)
  const prefix = rstripSlash(owner.prefix)
  if (rstripSlash(real) === prefix) return true
  const dispatch = registry.dispatchFor(access)
  if (dispatch === null) return false
  let row: unknown
  try {
    await owner.ensureReady()
    row = await statOf(dispatch, PathSpec.fromStrPath(real))
  } catch (err) {
    if (isFsError(err)) return false
    throw err
  }
  return row instanceof FileStat && row.type === FileType.DIRECTORY
}

function hasGlobstarSegment(item: PathSpec, access?: SessionAccess): boolean {
  return globParts(item.virtual, access).includes('**')
}

export async function resolveGlobs(
  classified: readonly (string | PathSpec)[],
  registry: MountRegistry,
  noglob = false,
  links: NamespaceLinks | null = null,
  options: GlobOptions | null = null,
): Promise<(string | PathSpec)[]> {
  // set -f: skip resolution entirely, so every glob word keeps its
  // literal spelling like a zero-match glob.
  if (noglob) return classified.map((item) => literalWord(item))
  const opts: GlobOptions = options ?? {
    nullglob: false,
    failglob: false,
    globstar: false,
    extglob: false,
  }
  const access = opts.access
  const result: (string | PathSpec)[] = []
  const budget = new YieldBudget(callerSignal())
  for (const item of classified) {
    await budget.run()
    if (item instanceof PathSpec && item.pattern !== null) {
      // A pattern word no mount owns stays the literal word like a
      // zero-match glob.
      const mount = registry.tryMountFor(unmarkGlobs(item.virtual))
      if (mount === null) {
        result.push(item)
        continue
      }
      const prefix = rstripSlash(mount.prefix)
      // A VFS that lists nothing can still hold a nested mount
      // root or a link under the globbed directory; with nothing for the
      // namespace to add it keeps the untouched pass-through it had.
      const midPath = item.dotted !== null || hasGlobChars(item.directory, access)
      // The parent directory is a real directory to list, so a glob
      // character quoted inside it is part of its name.
      const directory = unmarkGlobs(item.directory)
      // The parent is a symlink, so the backend holding the typed path
      // has nothing to list and levelMatches has to follow it first.
      const linked = !midPath && listingDir(links, directory) !== directory
      const extra =
        midPath || linked ? [] : namespaceChildren(registry, links, directory, item.pattern, access)
      if (!linked && !mount.answers('readdir') && extra.length === 0) {
        result.push(item)
        continue
      }
      // A trailing slash asks for directories only, and every match keeps
      // one (`*/` -> `sub/`, and so does `*//`). The slash is not part of
      // the spelling to rebuild, so it comes off the word here and goes
      // back on each match; the literal answer to a zero-match glob is
      // still the word as typed. normpath already dropped it from
      // `virtual`, which is what tells a typed word from a
      // directory-shaped spec (#1065).
      const dirsOnly = item.rawPath.endsWith('/') && item.rawPath !== item.virtual
      const withPrefix = new PathSpec({
        virtual: item.virtual,
        directory: item.directory,
        pattern: item.pattern,
        resolved: item.resolved,
        vfsPath: mountKey(item.virtual, prefix),
        rawPath: dirsOnly ? rstripSlash(item.rawPath) : item.rawPath,
        dotted: item.dotted,
      })
      const typed = dirsOnly
        ? new PathSpec({
            virtual: withPrefix.virtual,
            directory: withPrefix.directory,
            pattern: withPrefix.pattern,
            resolved: withPrefix.resolved,
            vfsPath: withPrefix.vfsPath,
            rawPath: item.rawPath,
          })
        : withPrefix
      await mount.ensureReady()
      try {
        let resolved: PathSpec[]
        if (midPath || (opts.globstar && hasGlobstarSegment(withPrefix, access))) {
          resolved = await walk(withPrefix, mount, registry, links, opts.globstar, access)
        } else if (linked) {
          const found = await levelMatches(registry, mount, links, directory, item.pattern, access)
          resolved = toSpecs(
            [...new Set(found)].sort(compareCodePoints),
            withPrefix,
            registry,
            mount,
            1,
            access,
          )
        } else {
          // Asked with the word, a backend that matched nothing answers
          // with the word (nullglob off), which is byte-identical to a
          // real match on a file named like the pattern -- `*a.txt` next
          // to `xa.txt` lost its first match to that ambiguity. The
          // directory-shaped spec has no literal to reinstate, so an
          // empty list means no match and every spec returned is one.
          const own = await expandGlob(
            registry.dispatchFor(access),
            mount,
            [withPrefix.dir],
            -1,
            access,
          )
          resolved = mergeNamespace(own, extra, directory, registry, mount)
        }
        if (dirsOnly) {
          const kept: PathSpec[] = []
          for (const p of resolved) {
            if (await isDirectory(registry, mount, links, p.virtual, access)) kept.push(p)
          }
          resolved = kept
        }
        // Each match counts against the mount serving it, as a word can
        // reach into a mount below its own or follow a link into another,
        // and against the walkLimit every command shares there: a word
        // expands before its command runs.
        const counts = new Map<string, number>()
        const bounds = new Map<string, number>()
        const profile = currentCaller().session?.commandLimits ?? {}
        for (const match of resolved) {
          const served = links !== null ? links.followParent(match.virtual) : match.virtual
          const owner = mountOf(registry, served, mount)
          const count = (counts.get(owner.prefix) ?? 0) + 1
          counts.set(owner.prefix, count)
          let limit = bounds.get(owner.prefix)
          if (limit === undefined) {
            limit = walkBound(owner, null, null, registry.commandLimits, profile)
            bounds.set(owner.prefix, limit)
          }
          if (limit >= 0 && count > limit) {
            throw new TooManyMatches(new GlobLimitError(unmarkGlobs(typed.rawPath), limit).message)
          }
        }
        if (opts.ignore?.length) {
          resolved = resolved.filter((p) => !ignored(matchRaw(withPrefix, p).rawPath, opts))
        }
        if (resolved.length === 0) {
          // bash's three answers to a zero-match glob: the literal word
          // (default), nothing at all under nullglob, and a fatal
          // expansion error under failglob. The literal is resolved, or the
          // command's backend would glob it again over the simplified path
          // (`missing/../*` as `*`); the pattern stays, so a push-down still
          // reads it as no entity name.
          if (opts.failglob) {
            const word = unmarkGlobs(typed.rawPath)
            throw new DiscardSignal(encodeText(`${shellVoice()}no match: ${word}\n`))
          }
          if (!opts.nullglob) {
            result.push(
              new PathSpec({
                virtual: item.virtual,
                directory: item.directory,
                vfsPath: item.vfsPath,
                rawPath: item.rawPath,
                dotted: item.dotted,
                walkError: item.walkError,
                pattern: item.pattern,
                resolved: true,
              }),
            )
          }
        } else {
          for (const p of resolved) {
            let spelled = matchRaw(withPrefix, p)
            if (dirsOnly) {
              spelled = new PathSpec({
                virtual: spelled.virtual,
                directory: spelled.directory,
                pattern: spelled.pattern,
                resolved: spelled.resolved,
                vfsPath: spelled.vfsPath,
                rawPath: `${rstripSlash(spelled.rawPath)}/`,
              })
            }
            result.push(spelled)
          }
        }
      } catch (err) {
        // A failglob refusal is fatal and propagates, as does a glob past
        // the mount's limit; an ordinary resolution failure keeps the
        // literal word.
        if (err instanceof ExitSignal) throw err
        result.push(typed)
      }
    } else {
      result.push(item)
    }
  }
  // Resolution is over, so the quoting the marks carried has done its
  // work: what leaves is the word after quote removal, matched or not.
  return result.map((item) => literalWord(item))
}

// The fixed directory above a word's first glob segment.
function globHead(spec: PathSpec, access?: SessionAccess): string {
  const fixed: string[] = []
  for (const seg of globParts(spec.virtual, access)) {
    if (hasGlobChars(seg, access)) break
    fixed.push(seg)
  }
  return fixed.join('/') + '/'
}

/**
 * Expand glob words that could match across a mount boundary.
 *
 * A glob operand is normally left for the owning backend to resolve,
 * which is how a prefix store pushes the listing down. That only holds
 * while every match belongs to that backend: a nested mount's root is a
 * child of the directory but its keys live in another VFS, so the
 * backend answers "no such file" for a name its own listing shows. When
 * the glob's fixed head holds a child mount, the word is expanded here
 * instead, before routing, so the matches route per mount exactly as the
 * same paths typed by hand already do. Every other glob is left
 * untouched, so pushdown is unaffected, and so is a word the shell already
 * resolved: a glob that matched nothing stays as typed.
 */
export async function expandBoundaryGlobs(
  parts: readonly (string | PathSpec)[],
  registry: MountRegistry,
  links: NamespaceLinks | null,
  access?: SessionAccess,
): Promise<(string | PathSpec)[]> {
  const prefixes = registry.mountPrefixes()
  const vis = sessionVisibility(access)
  const spans = (p: string | PathSpec): boolean =>
    p instanceof PathSpec &&
    p.pattern !== null &&
    !p.resolved &&
    childMountNames(vis, prefixes, globHead(p, access)).length > 0
  if (!parts.some(spans)) return [...parts]
  const out: (string | PathSpec)[] = []
  for (const item of parts) {
    if (spans(item)) {
      out.push(
        ...(await resolveGlobs([item], registry, false, links, {
          nullglob: false,
          failglob: false,
          globstar: false,
          extglob: access?.shopts.extglob === true,
          ...(access === undefined ? {} : { access }),
        })),
      )
    } else {
      out.push(item)
    }
  }
  return out
}

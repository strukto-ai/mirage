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

import type { FileStat, PathSpec, StatFn } from '../../types.ts'
import { FileType } from '../../types.ts'
import { fsStrerror, isWalkError } from '../../errors/fs.ts'
import { classify } from '../../errors/classify.ts'
import { posixErrno } from '../../errors/posix.ts'
import { gnuBasename, respellOne } from '../../utils/path.ts'
import { BINARY_EXTENSIONS, getExtension } from '../../utils/filetype.ts'
import type { FileTypes } from './rg_filetypes.ts'
import {
  type DirRules,
  type IgnoreSources,
  IgnoreRules,
  IgnoreStack,
  ignoreLines,
  type Overrides,
  Verdict,
  walkCandidate,
} from './rg_glob.ts'
import type { LinkResolver } from './utils/links.ts'
import type { AsyncReaddirFn } from './utils/types.ts'
import type { MountRoot } from '../../view/types.ts'
import { rstripSlash } from '../../utils/slash.ts'

/**
 * What ripgrep's walker keeps below a directory operand. The ignore crate's
 * order: a `-g` glob decides first and outranks everything after it, then
 * `-t`/`-T`, and a dot entry is left out unless a glob or a `-t` type kept
 * it or `--hidden` is on. A file is also left out past `--max-filesize`,
 * and for a binary extension unless `-a`/`--binary` asked for it. A name on
 * the line is never filtered: only walked entries are. `maxDepth` is the
 * deepest entry kept (1 is the operand's own children).
 */
export class WalkFilter {
  constructor(
    readonly overrides: Overrides,
    readonly types: FileTypes,
    readonly hidden: boolean,
    readonly maxDepth: number | null,
    readonly maxFilesize: number | null,
    readonly binary: boolean,
    // --ignore-file's rules, applied after the -g globs and before -t types.
    readonly ignores: IgnoreRules = new IgnoreRules(),
  ) {}

  // Whether a walked entry is kept (a directory: descended). `candidate`
  // is its path as the globs match it, `name` its file name.
  // `files` is what the walked directory's ignore files said, which
  // outranks --ignore-file's rules.
  admits(candidate: string, name: string, isDir: boolean, files = Verdict.NONE): boolean {
    const verdict = this.overrides.verdict(candidate, isDir)
    if (verdict === Verdict.IGNORE) return false
    if (verdict === Verdict.WHITELIST) return true
    const ruled = files !== Verdict.NONE ? files : this.ignores.verdict(candidate, isDir)
    if (ruled === Verdict.IGNORE) return false
    const typed = this.types.verdict(name, isDir)
    if (typed === Verdict.IGNORE) return false
    return (
      typed === Verdict.WHITELIST ||
      ruled === Verdict.WHITELIST ||
      this.hidden ||
      !name.startsWith('.')
    )
  }

  // Whether a walked file is searched, its stat read when the walk has one.
  admitsFile(
    candidate: string,
    name: string,
    stat: FileStat | null,
    files = Verdict.NONE,
  ): boolean {
    if (!this.admits(candidate, name, false, files)) return false
    const size = stat?.size ?? null
    if (this.maxFilesize !== null && size !== null && size > this.maxFilesize) return false
    return this.binary || !BINARY_EXTENSIONS.has(getExtension(name) ?? '')
  }
}

/**
 * One input rg searches: its virtual path (`-` for stdin), the path rg
 * prints for it, its stat when the walk read one (the time sorts read it),
 * the operand itself when it was named on the line, which a stream read
 * takes, and the dispatcher a file the walk reached through a link is read
 * through, since the link may lead onto a mount the operand's backend
 * cannot read.
 */
export interface Haystack {
  virtual: string
  shown: string
  stat: FileStat | null
  spec: PathSpec | null
  resolver: LinkResolver | null
}

/**
 * An OS error the way ripgrep's Rust `io::Error` displays it: the strerror,
 * then the Linux errno it came from (`No such file or directory (os error
 * 2)`). A failure the vocabulary cannot number keeps its words alone.
 * Mirrors Python's os_error_text.
 */
export function osErrorText(err: unknown): string {
  const text = fsStrerror(err) ?? (err instanceof Error ? err.message : String(err))
  const condition = classify(err)
  return condition === null ? text : `${text} (os error ${String(posixErrno(condition))})`
}

// ripgrep's line for a path its walker could not stat or list, worded by the
// walker it ran. The sequential one names the path a second time; the
// parallel one, which it runs for more than one path or a directory unless
// -j1 or a sort holds it to one thread, names it once (ripgrep 14.1.1).
// Mirrors Python's walk_error_line.
export function walkErrorLine(shown: string, err: unknown, parallel = false): string {
  if (parallel) return `rg: ${shown}: ${osErrorText(err)}`
  return `rg: ${shown}: IO error for operation on ${shown}: ${osErrorText(err)}`
}

// ripgrep's line for a link -L found leading back into the walk: the link,
// then the directory above it that it names, nearest first, each as the
// walker spells it (ripgrep 14.1.1). Mirrors Python's loop_error_line.
export function loopErrorLine(shown: string, ancestor: string): string {
  return `rg: File system loop found: ${shown} points to an ancestor ${ancestor}`
}

// ripgrep's line for a file its searcher could not open or read: the bare
// I/O error, without the walker's preamble (ripgrep 14.1.1). Mirrors
// Python's open_error_line.
export function openErrorLine(shown: string, err: unknown): string {
  return `rg: ${shown}: ${osErrorText(err)}`
}

// An entry's path without the folder mark some backends append.
function entryName(entry: string): string {
  return rstripSlash(entry)
}

function byName(a: string, b: string): number {
  const x = entryName(a)
  const y = entryName(b)
  return x < y ? -1 : x > y ? 1 : 0
}

/** How a walk reads ignore files. */
export interface IgnoreReader {
  /**
   * The root of the ignore scope containing the path's target. A walk reads
   * ancestor rules up to this root and starts a fresh stack when it enters
   * another scope. Ignore files and repository markers count only in the
   * scope of the directory naming them.
   */
  scopeRoot(path: string): string | null
  read(path: string): Promise<Uint8Array | null>
  names(dir: string): Promise<ReadonlySet<string> | null>
}

const GIT_DIR = '.git'

function joined(dir: string, name: string): string {
  return dir === '/' ? `/${name}` : `${dir}/${name}`
}

// Whether the listing names metadata owned by the walk's scope.
function localMetadata(
  dir: string,
  names: ReadonlySet<string>,
  name: string,
  reader: IgnoreReader,
): boolean {
  if (!names.has(name.split('/')[0] ?? name)) return false
  const scope = reader.scopeRoot(dir)
  return scope !== null && reader.scopeRoot(joined(dir, name)) === scope
}

/**
 * One directory's ignore files, or null when it has none and holds no
 * repository. Only a file its listing (`names`) names is read. Mirrors
 * Python's dir_rules.
 */
export async function dirRules(
  dir: string,
  names: ReadonlySet<string>,
  sources: IgnoreSources,
  reader: IgnoreReader,
): Promise<DirRules | null> {
  const load = async (on: boolean, name: string): Promise<IgnoreRules | null> => {
    if (!on || !localMetadata(dir, names, name, reader)) return null
    const data = await reader.read(joined(dir, name))
    return data === null ? null : new IgnoreRules(ignoreLines(data, sources.bom))
  }
  const hasGit = localMetadata(dir, names, GIT_DIR, reader)
  const rules: DirRules = {
    dir,
    hasGit,
    custom: sources.custom === null ? null : await load(sources.dot, sources.custom),
    dot: await load(sources.dot, '.ignore'),
    git: await load(sources.vcs, '.gitignore'),
    exclude: hasGit ? await load(sources.exclude, `${GIT_DIR}/info/exclude`) : null,
  }
  if (!hasGit && !rules.custom && !rules.dot && !rules.git) return null
  return rules
}

/**
 * The stack a walk of `root` starts from, nearest parents first.
 *
 * A repository still counts with parents off, as the ignore crate keeps
 * `.git` while dropping its rules. Each ancestor is listed once.
 * Mirrors Python's root_stack.
 */
export async function rootStack(
  root: string,
  sources: IgnoreSources,
  reader: IgnoreReader,
): Promise<IgnoreStack> {
  let stack = new IgnoreStack(sources)
  const repos = sources.vcs && sources.requireGit
  if (root === '/' || !(sources.parents || repos)) return stack
  const above: string[] = []
  const boundary = reader.scopeRoot(root) ?? root
  for (let dir = root; dir !== '/' && dir !== boundary;) {
    dir = dir.slice(0, dir.lastIndexOf('/')) || '/'
    above.push(dir)
  }
  for (const dir of above.reverse()) {
    const names = await reader.names(dir)
    if (names === null) continue
    if (!sources.parents) {
      if (localMetadata(dir, names, GIT_DIR, reader))
        stack = stack.within({
          dir,
          hasGit: true,
          custom: null,
          dot: null,
          git: null,
          exclude: null,
        })
      continue
    }
    const rules = await dirRules(dir, names, sources, reader)
    if (rules !== null) stack = stack.within(rules)
  }
  if (!sources.parentsByName) return stack
  return new IgnoreStack(sources, stack.layers, stack.layers.length, root)
}

/**
 * One directory's ignore-file lines that do not compile, as ripgrep prints
 * them under one `rg:`: the tool's own file, then `.ignore`, `.gitignore`
 * and the exclude file, each line as `<file>: line N: ...`, named from
 * `shown`, the directory as the walker names it. Empty when every line
 * compiled. Mirrors Python's ignore_errors.
 */
function ignoreErrors(rules: DirRules, shown: string, custom: string | null): string {
  const files: [string | null, IgnoreRules | null][] = [
    [custom, rules.custom],
    ['.ignore', rules.dot],
    ['.gitignore', rules.git],
    [`${GIT_DIR}/info/exclude`, rules.exclude],
  ]
  const lines: string[] = []
  for (const [name, kept] of files) {
    if (name === null || kept === null) continue
    const path = shown === '' ? name : shown.endsWith('/') ? shown + name : `${shown}/${name}`
    for (const error of kept.errors) lines.push(`${path}: ${error}`)
  }
  return lines.join('\n')
}

/**
 * --one-file-system's test: whether a directory lies on another mount than
 * the operand's. A mount is mirage's filesystem boundary, which a directory
 * crosses by being a mount root and a link by leading onto another mount.
 * `path` has every link resolved. Mirrors Python's on_other_mount.
 */
export function onOtherMount(rootOf: MountRoot, home: string, path: string): boolean {
  return rootOf(path) !== home
}

/**
 * The files a walk of one directory operand searches, in walk order. `root`
 * is the operand's virtual path and `shownRoot` the operand as typed, which
 * every printed path below it starts with (empty for the implicit cwd, whose
 * matches print bare while the walker names `./x`); `cwd` is the root the
 * globs are matched from. `sortByName` is --sort path, each directory's
 * entries in name order rather than the backend's. `boundary` is
 * --one-file-system's test for a directory on another mount than the
 * operand's, which the walk does not enter, or null to enter everything.
 * `resolver` is the namespace's links and the dispatcher past them, null outside a
 * workspace, where no link can stand.
 *
 * A link the walk meets is skipped, as ripgrep skips one, unless `follow`
 * (-L) says to walk through it: then it stands for what it leads to, a
 * directory descended and a file searched under the link's own name, and
 * one that dangles, loops or leads back to a directory above it is reported
 * in ripgrep's words and skipped. `notes` collects ripgrep's word on a
 * walked directory's ignore-file line that does not compile, which leaves the
 * exit status alone (null logs it); a directory above the operand reports its
 * own into `warnings`, an error. Mirrors Python's walk_haystacks.
 */
export async function* walkHaystacks(
  readdirFn: AsyncReaddirFn,
  statFn: StatFn<[path: string]>,
  root: string,
  shownRoot: string,
  cwd: string,
  walk: WalkFilter,
  sortByName: boolean,
  warnings: string[] | null,
  boundary: ((path: string) => boolean) | null = null,
  resolver: LinkResolver | null = null,
  follow = false,
  parallel = false,
  ignore: { readonly sources: IgnoreSources; readonly reader: IgnoreReader } | null = null,
  notes: string[] | null = null,
): AsyncGenerator<Haystack> {
  const walker = new Walker(
    readdirFn,
    statFn,
    cwd,
    walk,
    sortByName,
    warnings,
    boundary,
    resolver,
    follow,
    shownRoot === '',
    parallel,
    ignore?.reader ?? null,
    notes,
  )
  const stack = ignore === null ? null : await walker.startingStack(root, ignore.sources)
  yield* walker.below(root, root, shownRoot, 0, [[root, walker.named(shownRoot)]], false, stack)
}

// What one operand's walk reads with and keeps, for every level. Mirrors
// Python's _Walker.
class Walker {
  constructor(
    readonly readdirFn: AsyncReaddirFn,
    readonly statFn: StatFn<[path: string]>,
    readonly cwd: string,
    readonly walk: WalkFilter,
    readonly sortByName: boolean,
    readonly warnings: string[] | null,
    readonly boundary: ((path: string) => boolean) | null,
    readonly resolver: LinkResolver | null,
    readonly follow: boolean,
    readonly implicit: boolean,
    readonly parallel: boolean,
    readonly reader: IgnoreReader | null = null,
    // Collects a walked directory's ignore-file lines that do not compile.
    readonly notes: string[] | null = null,
  ) {}

  // `stack` with `here`'s own ignore files on top, read when its listing
  // names them; `here` is the directory's path as walked, through any link,
  // and `named` how the walker names it. A line that does not compile is
  // noted.
  async rules(
    here: string,
    entries: readonly string[],
    stack: IgnoreStack | null,
    named: string,
  ): Promise<IgnoreStack | null> {
    if (stack === null || this.reader === null) return stack
    const names = new Set(entries.map((entry) => gnuBasename(entryName(entry) || entry)))
    const own = await dirRules(here, names, stack.sources, this.reader)
    if (own === null) return stack
    const said = ignoreErrors(own, named, stack.sources.custom)
    if (said !== '' && this.notes !== null) this.notes.push(`rg: ${said}`)
    else if (said !== '') console.debug(`ignore file lines left out: ${said}`)
    return stack.within(own)
  }

  // A path as the walker names it in a warning. Matches print the implicit
  // cwd's paths bare, but the walker's own errors name the path it walked,
  // which starts `./` (ripgrep 14.1.1).
  named(shown: string): string {
    if (!this.implicit) return shown
    return shown !== '' ? `./${shown}` : './'
  }

  warn(line: string): void {
    this.warnings?.push(line)
  }

  // Whether a link stands at a walked entry.
  isLink(virtual: string): boolean {
    return this.resolver !== null && this.resolver.links.statAt(virtual) !== null
  }

  // Read ancestor rules for a walk starting at `root` and report errors.
  async startingStack(root: string, sources: IgnoreSources): Promise<IgnoreStack | null> {
    if (this.reader === null) return null
    const stack = await rootStack(root, sources, this.reader)
    for (const layer of [...stack.layers].reverse()) {
      const said = ignoreErrors(layer, layer.dir, sources.custom)
      if (said !== '' && !(this.warnings ?? []).includes(`rg: ${said}`)) this.warn(`rg: ${said}`)
    }
    return stack
  }

  // Whether `path` belongs to a different ignore scope.
  otherScope(scope: string | null, path: string): boolean {
    return this.reader !== null && this.reader.scopeRoot(path) !== scope
  }

  // The rules and repository state a visited entry inherits.
  entryStack(stack: IgnoreStack | null, scope: string | null, path: string): IgnoreStack | null {
    if (stack !== null && stack.layers.length > 0 && this.otherScope(scope, path))
      return new IgnoreStack(stack.sources)
    return stack
  }

  /**
   * The files under one directory the walk lists. `here` has every link
   * resolved; `base` is the path its entries are spelled from (the operand,
   * or the link-resolved directory the walk last reached through a link)
   * and `shownBase` that path as printed. `chain` is `here` and every
   * directory above it to the operand, nearest first: what a link leading
   * back into the walk is caught against. `linked` says the walk reached
   * `here` through a link, so it reads through the dispatcher rather than the
   * operand's backend. `logical` is `base` as walked, through the links that
   * led to it within the same scope, which the ignore files match (null to
   * match against `base`).
   */
  async *below(
    here: string,
    base: string,
    shownBase: string,
    depth: number,
    chain: readonly (readonly [real: string, named: string])[],
    linked: boolean,
    stack: IgnoreStack | null = null,
    logical: string | null = null,
  ): AsyncGenerator<Haystack> {
    const walked = logical ?? base
    if (this.walk.maxDepth !== null && depth >= this.walk.maxDepth) return
    const resolver = linked ? this.resolver : null
    let entries: string[]
    try {
      entries = resolver !== null ? await resolver.readdir(here) : await this.readdirFn(here)
    } catch (err) {
      if (!isWalkError(err)) throw err
      this.warn(walkErrorLine(chain[0]?.[1] ?? here, err, this.parallel))
      return
    }
    if (this.sortByName) entries = [...entries].sort(byName)
    const rules = await this.rules(
      respellOne(here, base, walked),
      entries,
      stack,
      chain[0]?.[1] ?? here,
    )
    const scope =
      rules !== null && (rules.layers.length > 0 || this.follow)
        ? (this.reader?.scopeRoot(here) ?? null)
        : null
    for (const entry of entries) {
      // box/dropbox readdir marks folders with a trailing slash.
      const child = entryName(entry) || entry
      const shown = respellOne(child, base, shownBase)
      const ruled = respellOne(child, base, walked)
      if (this.isLink(child)) {
        if (this.follow) yield* this.through(child, shown, depth, chain, rules, ruled, scope)
        continue
      }
      let s: FileStat
      try {
        s = resolver !== null ? await resolver.stat(entry) : await this.statFn(entry)
      } catch (err) {
        if (!isWalkError(err)) throw err
        this.warn(walkErrorLine(this.named(shown), err, this.parallel))
        continue
      }
      const name = gnuBasename(child)
      const candidate = walkCandidate(shown, this.cwd)
      const isDir = s.type === FileType.DIRECTORY
      const childRules = this.entryStack(rules, scope, child)
      const files = childRules?.verdict(ruled, isDir) ?? Verdict.NONE
      if (isDir) {
        if (this.boundary?.(child) === true) continue
        if (this.walk.admits(candidate, name, true, files)) {
          yield* this.below(
            child,
            base,
            shownBase,
            depth + 1,
            [[child, this.named(shown)], ...chain],
            linked,
            childRules,
            logical,
          )
        }
      } else if (s.type === FileType.FILE && this.walk.admitsFile(candidate, name, s, files)) {
        yield { virtual: child, shown, stat: s, spec: null, resolver }
      }
    }
  }

  /**
   * What -L walks in place of one link. The ignore crate's order: the link
   * is followed first, so one that dangles or loops is reported whatever the
   * filters would have said of its name, then a directory it leads to is
   * checked against the chain above it, and only then do the filters decide.
   * `ruled` is the link's path as walked, which the ignore files match.
   */
  async *through(
    link: string,
    shown: string,
    depth: number,
    chain: readonly (readonly [real: string, named: string])[],
    rules: IgnoreStack | null,
    ruled: string,
    scope: string | null,
  ): AsyncGenerator<Haystack> {
    const resolver = this.resolver
    if (resolver === null) return
    const named = this.named(shown)
    let target: string
    let s: FileStat
    try {
      target = resolver.target(link)
      s = await resolver.stat(target)
    } catch (err) {
      if (!isWalkError(err)) throw err
      this.warn(walkErrorLine(named, err, this.parallel))
      return
    }
    const name = gnuBasename(link)
    const candidate = walkCandidate(shown, this.cwd)
    const isDir = s.type === FileType.DIRECTORY
    const entersScope =
      rules !== null && (isDir || rules.layers.length > 0) && this.otherScope(scope, target)
    const files = entersScope ? Verdict.NONE : (rules?.verdict(ruled, isDir) ?? Verdict.NONE)
    if (isDir) {
      const above = chain.find(([real]) => real === target)
      if (above !== undefined) {
        this.warn(loopErrorLine(named, above[1]))
        return
      }
      if (this.boundary?.(target) === true) return
      if (this.walk.admits(candidate, name, true, files)) {
        if (this.walk.maxDepth !== null && depth + 1 >= this.walk.maxDepth) return
        const childRules = entersScope ? await this.startingStack(target, rules.sources) : rules
        yield* this.below(
          target,
          target,
          shown,
          depth + 1,
          [[target, named], ...chain],
          true,
          childRules,
          entersScope ? null : ruled,
        )
      }
    } else if (s.type === FileType.FILE && this.walk.admitsFile(candidate, name, s, files)) {
      yield { virtual: target, shown, stat: s, spec: null, resolver }
    }
  }
}

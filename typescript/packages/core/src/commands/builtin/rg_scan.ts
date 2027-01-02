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

import type { FolderListing } from './types.ts'
import type { FileStat, PathSpec, StatFn } from '../../types.ts'
import { FileType } from '../../types.ts'
import { fsStrerror, isWalkError } from '../../errors/fs.ts'
import { classify } from '../../errors/classify.ts'
import { posixErrno } from '../../errors/posix.ts'
import { StoreError } from '../../errors/types.ts'
import { YieldBudget } from '../../io/yield_budget.ts'
import { gnuBasename, respellOne } from '../../utils/path.ts'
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
import { depthFirst } from './utils/tree.ts'
import type { AsyncReaddirFn, Nested } from './utils/types.ts'
import type { MountRoot } from '../../view/types.ts'
import { rstripSlash, compareCodePoints } from '../../stdlib/str.ts'
import { getLogger } from '../../utils/log.ts'

const logger = getLogger('mirage.commands.builtin.rg_scan')

/**
 * What ripgrep's walker keeps below a directory operand. The ignore crate's
 * order: a `-g` glob decides first and outranks everything after it, then
 * `-t`/`-T`, and a dot entry is left out unless a glob or a `-t` type kept
 * it or `--hidden` is on. A file is also left out past `--max-filesize`,
 * and when its mount's `exclude` names it. A name on the line is never
 * filtered: only walked entries are. `maxDepth` is the deepest entry kept
 * (1 is the operand's own children).
 */
export class WalkFilter {
  constructor(
    readonly overrides: Overrides,
    readonly types: FileTypes,
    readonly hidden: boolean,
    readonly maxDepth: number | null,
    readonly maxFilesize: number | null,
    // --ignore-file's rules, applied after the -g globs and before -t types.
    readonly ignores: IgnoreRules = new IgnoreRules(),
    // Whether a walked file's mount leaves it unread, by its virtual path.
    readonly excluded: ((path: string) => boolean) | null = null,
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

  // Whether the walk can keep an entry, whatever the ignore files,
  // --ignore-file's rules, the dot rule and --max-filesize say of it: false
  // only for an entry a `-g` glob drops, a file whose types leave it out, or
  // a file its mount's `exclude` names (`path`, its virtual path).
  mayAdmit(candidate: string, name: string, isDir: boolean, path?: string): boolean {
    const verdict = this.overrides.verdict(candidate, isDir)
    if (verdict === Verdict.IGNORE) return false
    if (isDir) return true
    if (verdict === Verdict.NONE && this.types.verdict(name, false) === Verdict.IGNORE) return false
    return !this.excludes(path)
  }

  // Whether a walked file is searched, its stat read when the walk has one;
  // `path` is its virtual path, which `excluded` reads.
  admitsFile(
    candidate: string,
    name: string,
    stat: FileStat | null,
    files = Verdict.NONE,
    path?: string,
  ): boolean {
    if (!this.admits(candidate, name, false, files)) return false
    const size = stat?.size ?? null
    if (this.maxFilesize !== null && size !== null && size > this.maxFilesize) return false
    return !this.excludes(path)
  }

  private excludes(path: string | undefined): boolean {
    return path !== undefined && this.excluded?.(path) === true
  }
}

/**
 * One input rg searches, a file or a directory a walk hands over whole: its
 * virtual path (`-` for stdin), the path rg prints for it, its stat when the
 * walk read one (the time sorts read it), the operand itself when it was named
 * on the line, which a stream read takes, and the dispatcher a file the walk
 * reached through a link is read through, since the link may lead onto a mount
 * the operand's backend cannot read.
 */
export interface Haystack {
  operandIndex?: number | undefined
  /** The absolute name reached through namespace links. */
  logical?: string | undefined
  virtual: string
  shown: string
  stat: FileStat | null
  spec: PathSpec | null
  resolver: LinkResolver | null
  /** ripgrep maps the file rather than reads it. */
  mapped?: boolean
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

function byName(a: string, b: string): number {
  const x = rstripSlash(a)
  const y = rstripSlash(b)
  return x < y ? -1 : x > y ? 1 : 0
}

/**
 * How a walk reads ignore files: a file's bytes (null when it is not there) and
 * a directory's entry names (null when it cannot be listed). A store that fails
 * throws (`StoreError`).
 */
export interface IgnoreReader {
  /** The highest directory to check for parent ignores. */
  scopeRoot(path: string): string
  /**
   * The operand whose walk reached `path`: the directory itself for a walk that
   * starts there, one above it for a run that carries on another walk.
   */
  walkRoot(path: string): string
  read(path: string): Promise<Uint8Array | null>
  names(dir: string): Promise<ReadonlySet<string> | null>
}

const GIT_DIR = '.git'

// The last name, in walk order, that can hold a folder's rules (`dirRules`).
export function lastRuleName(sources: IgnoreSources): string {
  const custom = sources.custom?.split('/')[0] ?? GIT_DIR
  return [GIT_DIR, '.gitignore', '.ignore', custom].sort(compareCodePoints).at(-1) ?? GIT_DIR
}

function joined(dir: string, name: string): string {
  return dir === '' || dir.endsWith('/') ? dir + name : `${dir}/${name}`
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
  const failed: [string, string][] = []
  const load = async (on: boolean, name: string): Promise<IgnoreRules | null> => {
    if (!on || !names.has(name.split('/')[0] ?? name)) return null
    try {
      const data = await reader.read(joined(dir, name))
      return data === null ? null : new IgnoreRules(ignoreLines(data, sources.bom))
    } catch (err) {
      if (!(err instanceof StoreError)) throw err
      failed.push([name, osErrorText(err)])
      return null
    }
  }
  const hasGit = names.has(GIT_DIR)
  const rules: DirRules = {
    dir,
    hasGit,
    custom: sources.custom === null ? null : await load(sources.dot, sources.custom),
    dot: await load(sources.dot, '.ignore'),
    git: await load(sources.vcs, '.gitignore'),
    exclude: hasGit ? await load(sources.exclude, `${GIT_DIR}/info/exclude`) : null,
    failed,
  }
  if (!hasGit && !rules.custom && !rules.dot && !rules.git && failed.length === 0) return null
  return rules
}

/**
 * The rules of one directory a walk came through before the run that carries it
 * on, or of one above it, null when it holds none or cannot be listed.
 * `repoOnly` counts only whether a repository stands there, as above a walk's
 * root with parents off. Mirrors Python's listed_rules.
 */
export async function listedRules(
  dir: string,
  sources: IgnoreSources,
  reader: IgnoreReader,
  repoOnly = false,
): Promise<DirRules | null> {
  const bare = { dir, custom: null, dot: null, git: null, exclude: null }
  let names: ReadonlySet<string> | null
  try {
    names = await reader.names(dir)
  } catch (err) {
    if (!(err instanceof StoreError)) throw err
    return { ...bare, hasGit: false, failed: [['', osErrorText(err)]] }
  }
  if (names === null) return null
  if (!repoOnly) return dirRules(dir, names, sources, reader)
  return names.has(GIT_DIR) ? { ...bare, hasGit: true } : null
}

// The directories above `dir`, from `top` down to its parent.
function dirsAbove(dir: string, top: string): string[] {
  const above: string[] = []
  while (dir !== '/' && dir !== top) {
    dir = dir.slice(0, dir.lastIndexOf('/')) || '/'
    above.push(dir)
  }
  return above.reverse()
}

/**
 * The directories above the walk `root` is in whose listing its ignore stack
 * reads (`rootStack`), from its mount root down. Mirrors Python's
 * `root_parents`.
 */
export function rootParents(root: string, sources: IgnoreSources, reader: IgnoreReader): string[] {
  const repos = sources.vcs && sources.requireGit
  return sources.parents || repos ? dirsAbove(reader.walkRoot(root), reader.scopeRoot(root)) : []
}

/**
 * The ignore stack above `root`, up to its mount root. With
 * parents off a repository above still counts, so a `.gitignore` below it
 * applies, as the ignore crate keeps its parents' `.git` while it drops
 * their rules. Each is listed once, all of them together, so a file no
 * listing names costs no read. `held` keeps the directories read for the
 * line's other operands, so one above several of them is read once.
 *
 * Where `root` carries on a walk that began above it, the directories that
 * walk came through are not its parents: their rules count whatever the
 * parents' setting, and only those above the walk's own root match an entry
 * by its name. Mirrors Python's root_stack.
 */
export async function rootStack(
  root: string,
  sources: IgnoreSources,
  reader: IgnoreReader,
  held = new Map<string, Promise<DirRules | null>>(),
): Promise<IgnoreStack> {
  const start = reader.walkRoot(root)
  const above = rootParents(root, sources, reader)
  const walked = sources.vcs || sources.dot ? dirsAbove(root, start) : []
  const [parents, passed] = await Promise.all([
    Promise.all(
      above.map((dir) => {
        const rules = held.get(dir) ?? listedRules(dir, sources, reader, !sources.parents)
        held.set(dir, rules)
        return rules
      }),
    ),
    Promise.all(walked.map((dir) => listedRules(dir, sources, reader))),
  ])
  let stack = new IgnoreStack(sources)
  for (const rules of parents) if (rules !== null) stack = stack.within(rules)
  if (sources.parentsByName)
    stack = new IgnoreStack(sources, stack.layers, stack.layers.length, start)
  for (const rules of passed) if (rules !== null) stack = stack.within(rules)
  return stack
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
    for (const error of kept.errors) lines.push(`${joined(shown, name)}: ${error}`)
  }
  return lines.join('\n')
}

/**
 * What the store said of each of one directory's ignore files it failed to
 * read, named from `shown`, the directory as the walker names it. The walk goes
 * on without it, so what it hides may be searched. Mirrors Python's
 * _failure_lines.
 */
function failureLines(rules: DirRules, shown: string): string[] {
  return (rules.failed ?? []).map(
    ([name, said]) => `rg: ${name === '' ? shown : joined(shown, name)}: ${said}`,
  )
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
 * own into `warnings`, an error, unless the walk carries on one that has
 * reported them. `stack` holds the ignore files above the root, when they are
 * read already. `whole` is whether a directory the walk keeps is one entry,
 * handed over instead of entered. Mirrors Python's walk_haystacks.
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
  operandIndex?: number,
  visit?: (path: string) => boolean,
  logicalRoot?: string,
  stack: IgnoreStack | null = null,
  whole?: (path: string) => boolean,
  paged: FolderListing | null = null,
): AsyncGenerator<Haystack> {
  if (visit?.(root) === false) return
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
    operandIndex,
    visit,
    whole,
    paged,
  )
  if (stack === null && ignore !== null)
    stack = await rootStack(root, ignore.sources, ignore.reader)
  const starts = ignore === null || ignore.reader.walkRoot(root) === root
  if (stack !== null && starts) {
    for (const layer of [...stack.layers].reverse()) {
      const lines = failureLines(layer, layer.dir)
      const said = ignoreErrors(layer, layer.dir, stack.sources.custom)
      if (said !== '') lines.push(`rg: ${said}`)
      for (const line of lines) if (!(warnings ?? []).includes(line)) walker.warn(line)
    }
  }
  yield* depthFirst(
    walker.below(
      root,
      root,
      shownRoot,
      0,
      [[root, walker.named(shownRoot)]],
      false,
      stack,
      logicalRoot,
    ),
  )
}

// What one operand's walk reads with and keeps, for every level. Mirrors
// Python's _Walker.
class Walker {
  // When a walk over many rows gives the loop a turn.
  private readonly budget = new YieldBudget()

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
    readonly operandIndex?: number,
    readonly visit?: (path: string) => boolean,
    readonly whole?: (path: string) => boolean,
    readonly paged: FolderListing | null = null,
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
    const names = new Set(entries.map((entry) => gnuBasename(rstripSlash(entry) || entry)))
    const own = await dirRules(here, names, stack.sources, this.reader)
    if (own === null) return stack
    for (const line of failureLines(own, named)) this.warn(line)
    const said = ignoreErrors(own, named, stack.sources.custom)
    if (said !== '' && this.notes !== null) this.notes.push(`rg: ${said}`)
    else if (said !== '') logger.debug?.(`ignore file lines left out: ${said}`)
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

  /**
   * The files under one directory the walk lists. `here` has every link
   * resolved; `base` is the path its entries are spelled from (the operand,
   * or the link-resolved directory the walk last reached through a link)
   * and `shownBase` that path as printed. `chain` is `here` and every
   * directory above it to the operand, nearest first: what a link leading
   * back into the walk is caught against. `linked` says the walk reached
   * `here` through a link, so it reads through the dispatcher rather than the
   * operand's backend. `logical` is `base` as walked, through the links that
   * led to it, which the ignore files match: the ignore crate matches the
   * walked path, not where a link leads (null when `base` is).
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
  ): Nested<Haystack> {
    const walked = logical ?? base
    if (this.walk.maxDepth !== null && depth >= this.walk.maxDepth) return
    const resolver = linked ? this.resolver : null
    const paged = linked ? null : this.paged
    let entries: readonly string[] = []
    try {
      if (resolver !== null) entries = await resolver.readdir(here)
      else if (paged === null) entries = await this.readdirFn(here)
      else if (stack !== null) entries = await paged.namesUpTo(here, lastRuleName(stack.sources))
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
    const named = paged === null ? entries : paged.children(here)
    for await (const entry of named) {
      const pause = this.budget.run()
      if (pause !== undefined) await pause
      // box/dropbox readdir marks folders with a trailing slash.
      const child = rstripSlash(entry) || entry
      const shown = respellOne(child, base, shownBase)
      const ruled = respellOne(child, base, walked)
      if (this.isLink(child)) {
        if (this.follow) yield this.through(child, shown, depth, chain, rules, ruled)
        continue
      }
      if (this.visit?.(child) === false) continue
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
      const files = rules?.verdict(ruled, isDir) ?? Verdict.NONE
      if (isDir) {
        if (this.boundary?.(child) === true) continue
        if (!this.walk.admits(candidate, name, true, files)) continue
        if (this.whole?.(child) !== true) {
          yield this.below(
            child,
            base,
            shownBase,
            depth + 1,
            [[child, this.named(shown)], ...chain],
            linked,
            rules,
            logical,
          )
          continue
        }
      } else if (
        s.type !== FileType.FILE ||
        !this.walk.admitsFile(candidate, name, s, files, child)
      ) {
        continue
      }
      yield {
        virtual: child,
        shown,
        stat: s,
        spec: null,
        resolver,
        operandIndex: this.operandIndex,
        logical: logical === null ? undefined : ruled,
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
  ): Nested<Haystack> {
    const resolver = this.resolver
    if (resolver === null) return
    const named = this.named(shown)
    let target: string
    let s: FileStat
    try {
      target = resolver.target(link)
      if (this.visit?.(target) === false) return
      s = await resolver.stat(target)
    } catch (err) {
      if (!isWalkError(err)) throw err
      this.warn(walkErrorLine(named, err, this.parallel))
      return
    }
    const name = gnuBasename(link)
    const candidate = walkCandidate(shown, this.cwd)
    const isDir = s.type === FileType.DIRECTORY
    const files = rules?.verdict(ruled, isDir) ?? Verdict.NONE
    if (isDir) {
      const above = chain.find(([real]) => real === target)
      if (above !== undefined) {
        this.warn(loopErrorLine(named, above[1]))
        return
      }
      if (this.boundary?.(target) === true) return
      if (this.walk.admits(candidate, name, true, files)) {
        yield this.below(
          target,
          target,
          shown,
          depth + 1,
          [[target, named], ...chain],
          true,
          rules,
          ruled,
        )
      }
    } else if (s.type === FileType.FILE && this.walk.admitsFile(candidate, name, s, files, link)) {
      yield {
        virtual: target,
        shown,
        stat: s,
        spec: null,
        resolver,
        operandIndex: this.operandIndex,
        logical: ruled,
      }
    }
  }
}

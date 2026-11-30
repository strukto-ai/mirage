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

import { UsageError } from '../errors.ts'
import { rstripSlash } from '../../utils/slash.ts'

// globset's own words for a glob it cannot compile (ripgrep 14.1.1).
export const UNCLOSED_CLASS = "unclosed character class; missing ']'"
export const UNCLOSED_ALTERNATES =
  "unclosed alternate group; missing '}' (maybe escape '{' with '[{]'?)"
export const UNOPENED_ALTERNATES =
  "unopened alternate group; missing '{' (maybe escape '}' with '[}]'?)"
export const NESTED_ALTERNATES = 'nested alternate groups are not allowed'
export const DANGLING_ESCAPE = "dangling '\\'"

/**
 * What one of ripgrep's path matchers says about a path: nothing, leave it
 * out, or keep it whatever the later filters would say (the ignore crate's
 * `Match`).
 */
export enum Verdict {
  NONE = 'none',
  IGNORE = 'ignore',
  WHITELIST = 'whitelist',
}

function escapeChar(ch: string): string {
  return /[\\^$.|?*+()[\]{}\-/]/.test(ch) ? `\\${ch}` : ch
}

// What a class gives `lo`-`hi`, one character when the two are the same and,
// folded, the other case of each ASCII letter in it: globset folds ASCII
// letters only, so `--iglob é` never matches `É`, where a RegExp's `i` flag
// would.
function classPart(lo: string, hi: string, fold: boolean): string {
  const out = [lo === hi ? escapeChar(lo) : escapeChar(lo) + '-' + escapeChar(hi)]
  const [from, to] = [lo.charCodeAt(0), hi.charCodeAt(0)]
  for (const [start, end, shift] of [
    [0x41, 0x5a, 0x20],
    [0x61, 0x7a, -0x20],
  ] as const) {
    const [a, b] = [Math.max(from, start), Math.min(to, end)]
    if (fold && a <= b) {
      const other = String.fromCharCode(a + shift)
      out.push(a === b ? other : other + '-' + String.fromCharCode(b + shift))
    }
  }
  return out.join('')
}

export function globError(glob: string, reason: string): UsageError {
  return new UsageError(`rg: error parsing glob '${glob}': ${reason}`)
}

// One `[...]` class as regex source, and where the text resumes. `shown` is
// the glob as typed, for the refusal wording; `i` is just past the `[`.
function classSource(shown: string, text: string, i: number, fold = false): [string, number] {
  const negated = i < text.length && (text[i] === '!' || text[i] === '^')
  if (negated) i += 1
  const members: string[] = []
  let first = true
  while (i < text.length) {
    const ch = text[i] ?? ''
    if (ch === ']' && !first) {
      return [(negated ? '[^' : '[') + members.join('') + ']', i + 1]
    }
    first = false
    if (i + 2 < text.length && text[i + 1] === '-' && text[i + 2] !== ']') {
      const end = text[i + 2] ?? ''
      if ((ch.codePointAt(0) ?? 0) > (end.codePointAt(0) ?? 0))
        throw globError(shown, `invalid range; '${ch}' > '${end}'`)
      members.push(classPart(ch, end, fold))
      i += 3
      continue
    }
    members.push(classPart(ch, ch, fold))
    i += 1
  }
  throw globError(shown, UNCLOSED_CLASS)
}

// A run of `*` as regex source, and where the glob resumes. `**` recurses
// only as a whole path component (at the start or after `/`, and at the end
// or before `/`); anywhere else it is two plain stars, which never cross `/`
// (globset with literal separators).
function starSource(glob: string, i: number, stars: number): [string, number] {
  const start = i - stars
  if (stars < 2) return ['[^/]*', i]
  const atStart = start === 0 || glob[start - 1] === '/'
  const atEnd = i === glob.length || glob[i] === '/'
  if (!(atStart && atEnd)) return ['[^/]*', i]
  if (i === glob.length) return ['.*', i]
  // `**/` (leading or between components) is zero or more whole
  // components; the `/` it ends with is part of it.
  return ['(?:.*/)?', i + 1]
}

// Regex source for `text`, one alternative of `glob` or all of it; `nested`
// says whether `text` already sits inside `{...}`.
function globBody(glob: string, text: string, nested: boolean, fold = false): string {
  const literal = (ch: string): string =>
    fold && /^[A-Za-z]$/.test(ch) ? `[${classPart(ch, ch, fold)}]` : escapeChar(ch)
  const out: string[] = []
  let i = 0
  while (i < text.length) {
    const ch = text[i] ?? ''
    if (ch === '\\') {
      if (i + 1 >= text.length) throw globError(glob, DANGLING_ESCAPE)
      out.push(literal(text[i + 1] ?? ''))
      i += 2
    } else if (ch === '*') {
      let j = i
      while (j < text.length && text[j] === '*') j += 1
      const [source, next] = starSource(text, j, j - i)
      out.push(source)
      i = next
    } else if (ch === '?') {
      out.push('[^/]')
      i += 1
    } else if (ch === '[') {
      const [source, next] = classSource(glob, text, i + 1, fold)
      out.push(source)
      i = next
    } else if (ch === '{') {
      if (nested) throw globError(glob, NESTED_ALTERNATES)
      const [close, parts] = alternates(glob, text, i + 1)
      out.push('(?:' + parts.map((part) => globBody(glob, part, true, fold)).join('|') + ')')
      i = close + 1
    } else if (ch === '}' && !nested) {
      throw globError(glob, UNOPENED_ALTERNATES)
    } else {
      out.push(literal(ch))
      i += 1
    }
  }
  return out.join('')
}

// The alternatives of one `{...}` group and the index of its `}`; `i` is
// just past the `{`.
function alternates(glob: string, text: string, i: number): [number, string[]] {
  const parts: string[] = []
  let current: string[] = []
  while (i < text.length) {
    const ch = text[i] ?? ''
    if (ch === '\\' && i + 1 < text.length) {
      current.push(text.slice(i, i + 2))
      i += 2
      continue
    }
    if (ch === '[') {
      const [, end] = classSource(glob, text, i + 1)
      current.push(text.slice(i, end))
      i = end
      continue
    }
    if (ch === '{') throw globError(glob, NESTED_ALTERNATES)
    if (ch === '}') {
      parts.push(current.join(''))
      return [i, parts]
    }
    if (ch === ',') {
      parts.push(current.join(''))
      current = []
    } else {
      current.push(ch)
    }
    i += 1
  }
  throw globError(glob, UNCLOSED_ALTERNATES)
}

/**
 * ripgrep's glob syntax as one anchored matcher: globset with literal
 * separators and backslash escapes, which is what ripgrep builds every `-g`
 * and `--type` glob with. `*` and `?` stay inside one path component, `**`
 * spans components, `[...]` and `{a,b}` are classes and alternatives.
 * `shown` is the glob as the line typed it, when that is not `glob` itself
 * (a `-g` line after ignore-rule rewriting), for the refusal wording.
 */
export function compileGlob(glob: string, caseInsensitive = false, shown?: string): RegExp {
  return new RegExp(`^(?:${globBody(shown ?? glob, glob, false, caseInsensitive)})$`)
}

/**
 * One `-g` glob read as ripgrep reads it: a gitignore line whose sense is
 * inverted, so a plain glob keeps a path and `!glob` drops it. `dirOnly`:
 * the glob ended in `/`, so it speaks only for directories.
 */
export interface OverrideGlob {
  matcher: RegExp
  keep: boolean
  dirOnly: boolean
}

/**
 * Parse one `-g` value the way the ignore crate parses a gitignore line, or
 * null for a line that says nothing (empty, or a `#` comment). A glob with
 * no `/` in it matches at any depth; one with a `/`, or a leading `/`, is
 * anchored to the path as walked. A trailing `/` limits it to directories,
 * and `dir/**` keeps everything below the directory but not the directory
 * itself.
 */
export function overrideGlob(line: string, caseInsensitive: boolean): OverrideGlob | null {
  if (line.startsWith('#')) return null
  if (!line.endsWith('\\ ')) line = line.trimEnd()
  if (line === '') return null
  const shown = line
  let keep = true
  let absolute = false
  if (line.startsWith('\\!') || line.startsWith('\\#')) {
    line = line.slice(1)
    absolute = line.startsWith('/')
  } else {
    if (line.startsWith('!')) {
      keep = false
      line = line.slice(1)
    }
    if (line.startsWith('/')) {
      line = line.slice(1)
      absolute = true
    }
  }
  let dirOnly = false
  if (line.endsWith('/')) {
    dirOnly = true
    line = line.slice(0, -1)
    if (line.endsWith('\\')) line = line.slice(0, -1)
  }
  let actual = line
  if (!absolute && !line.includes('/') && !(actual.startsWith('**/') || actual === '**')) {
    actual = '**/' + actual
  }
  if (actual.endsWith('/**')) actual += '/*'
  return { matcher: compileGlob(actual, caseInsensitive, shown), keep, dirOnly }
}

/**
 * ripgrep's `-g`/`--iglob` matcher (the ignore crate's `Override`). The last
 * glob that matches a path decides it, a `!` one dropping it and a plain one
 * keeping it whatever the type and hidden filters would say. Once any plain
 * glob exists, a file no glob matches is dropped, while a directory no glob
 * matches is still walked. `iglobs` come after every `-g`, whatever order
 * the line gave them. `root` is where an anchored glob starts, cut off each
 * path as the ignore crate cuts a matcher's root: fd roots `-E` at its first
 * search path; empty for ripgrep, whose paths already start at the cwd.
 */
export class Overrides {
  private readonly globs: readonly OverrideGlob[]
  private readonly keeps: boolean

  constructor(
    globs: readonly string[],
    iglobs: readonly string[],
    caseInsensitive: boolean,
    private readonly root = '',
  ) {
    const parsed = [
      ...globs.map((g) => overrideGlob(g, caseInsensitive)),
      ...iglobs.map((g) => overrideGlob(g, true)),
    ]
    this.globs = parsed.filter((g): g is OverrideGlob => g !== null)
    this.keeps = this.globs.some((g) => g.keep)
  }

  // What the globs say about one walked path (`walkCandidate`'s form).
  verdict(path: string, isDir: boolean): Verdict {
    if (this.globs.length === 0) return Verdict.NONE
    const candidate = stripped(path, this.root)
    for (let i = this.globs.length - 1; i >= 0; i--) {
      const glob = this.globs[i]
      if (glob === undefined || (glob.dirOnly && !isDir)) continue
      if (glob.matcher.test(candidate)) return glob.keep ? Verdict.WHITELIST : Verdict.IGNORE
    }
    if (this.keeps && !isDir) return Verdict.IGNORE
    return Verdict.NONE
  }
}

// `path` with `root` cut off its front as the ignore crate's `strip` cuts
// it: byte for byte, never off a bare file name, and not at all for an
// empty or `.` root. Mirrors Python's _stripped.
function stripped(path: string, root: string): string {
  if (root === '' || root === '.' || !path.includes('/') || !path.startsWith(root)) return path
  const rest = path.slice(root.length)
  return rest.startsWith('/') ? rest.slice(1) : rest
}

/**
 * --ignore-file's rules: gitignore lines rooted at the working directory, the
 * last one that matches a walked path deciding it, a plain one ignoring it and
 * a `!` one keeping it. A line whose glob does not compile is left out and
 * kept in `errors`, as the ignore crate keeps the rest of the file. Mirrors
 * Python's IgnoreRules.
 */
export class IgnoreRules {
  private readonly globs: readonly OverrideGlob[]
  readonly errors: readonly string[]

  constructor(lines: readonly string[] = []) {
    const globs: OverrideGlob[] = []
    const errors: string[] = []
    lines.forEach((line, index) => {
      let glob: OverrideGlob | null
      try {
        glob = overrideGlob(line, false)
      } catch (error) {
        if (!(error instanceof UsageError)) throw error
        errors.push(`line ${String(index + 1)}: ${error.message.replace(/^rg: /, '')}`)
        return
      }
      if (glob !== null) globs.push(glob)
    })
    this.globs = globs
    this.errors = errors
  }

  /** Whether the files held no rule. */
  get empty(): boolean {
    return this.globs.length === 0
  }

  /** What the rules say about one walked path (`walkCandidate`). */
  verdict(path: string, isDir: boolean): Verdict {
    for (let i = this.globs.length - 1; i >= 0; i--) {
      const glob = this.globs[i]
      if (glob === undefined || (glob.dirOnly && !isDir)) continue
      if (glob.matcher.test(path)) return glob.keep ? Verdict.IGNORE : Verdict.WHITELIST
    }
    return Verdict.NONE
  }
}

/**
 * Which ignore files a walk reads, as the ignore crate's builder sets them:
 * `vcs` the `.gitignore` files and `exclude` the repository's
 * `.git/info/exclude`, both only inside a git repository unless `requireGit`
 * is off; `dot` the `.ignore` files and `custom` the tool's own file
 * (`.rgignore`, `.fdignore`); `parents` the files in the directories above
 * the walk's root. `bom` drops a byte order mark opening a file, as the
 * ignore crate has since ripgrep 14.1.1 shipped (ast-grep 0.51.3 does).
 * `parentsByName` matches an entry against the files above the walk's root
 * by its name joined to the root, wherever in the walk it sits, as the
 * ignore crate did when ripgrep 14.1.1 and fd 10.2.0 shipped (0.4.23); the
 * one ast-grep 0.51.3 ships matches the entry's whole path.
 */
export interface IgnoreSources {
  readonly vcs: boolean
  readonly exclude: boolean
  readonly dot: boolean
  readonly custom: string | null
  readonly parents: boolean
  readonly requireGit: boolean
  readonly bom: boolean
  readonly parentsByName: boolean
}

/**
 * An ignore file's lines as the ignore crate reads them: split at LF, a CR
 * before it dropped, the file ending at its first line that is not UTF-8.
 * `bom` drops a byte order mark opening the first line. Mirrors Python's
 * ignore_lines.
 */
export function ignoreLines(data: Uint8Array, bom: boolean): string[] {
  const strict = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  const lines: string[] = []
  for (let start = 0; start < data.length;) {
    const newline = data.indexOf(10, start)
    let end = newline === -1 ? data.length : newline
    if (newline !== -1 && end > start && data[end - 1] === 13) end--
    let line: string
    try {
      line = strict.decode(data.subarray(start, end))
    } catch (error) {
      if (error instanceof TypeError) break
      throw error
    }
    lines.push(lines.length === 0 && bom ? line.replace(/^\uFEFF+/, '') : line)
    start = newline === -1 ? data.length : newline + 1
  }
  return lines
}

/** One walked directory's ignore files, each null when absent or off. */
export interface DirRules {
  readonly dir: string
  readonly hasGit: boolean
  readonly custom: IgnoreRules | null
  readonly dot: IgnoreRules | null
  readonly git: IgnoreRules | null
  readonly exclude: IgnoreRules | null
}

/**
 * The ignore files governing one directory of a walk, nearest directory
 * first. The ignore crate's precedence: the tool's own file outranks
 * `.ignore`, which outranks `.gitignore`, which outranks the repository's
 * exclude file; within each kind the nearest directory with a matching line
 * decides. `.gitignore` and exclude lines count only up to the repository's
 * root, and only inside a repository unless `requireGit` is off.
 *
 * `root` is the walk's root when the last `above` layers, the directories
 * above it, match an entry by its name joined to it (`parentsByName`).
 */
export class IgnoreStack {
  constructor(
    readonly sources: IgnoreSources,
    readonly layers: readonly DirRules[] = [],
    readonly above = 0,
    readonly root: string | null = null,
  ) {}

  /** The stack with `rules` as the nearest directory's files. */
  within(rules: DirRules): IgnoreStack {
    return new IgnoreStack(this.sources, [rules, ...this.layers], this.above, this.root)
  }

  /** What the ignore files say about a walked entry's virtual path. */
  verdict(path: string, isDir: boolean): Verdict {
    const anyGit = !this.sources.requireGit || this.layers.some((layer) => layer.hasGit)
    let custom = Verdict.NONE
    let dot = Verdict.NONE
    let git = Verdict.NONE
    let exclude = Verdict.NONE
    let sawGit = false
    const first = this.layers.length - this.above
    const named =
      this.root === null
        ? path
        : `${rstripSlash(this.root)}/${path.slice(path.lastIndexOf('/') + 1)}`
    for (const [index, layer] of this.layers.entries()) {
      const seen = index >= first ? named : path
      const base = layer.dir === '/' ? '/' : `${layer.dir}/`
      if (!seen.startsWith(base)) continue
      const rel = seen.slice(base.length)
      if (custom === Verdict.NONE && layer.custom) custom = layer.custom.verdict(rel, isDir)
      if (dot === Verdict.NONE && layer.dot) dot = layer.dot.verdict(rel, isDir)
      if (anyGit && !sawGit) {
        if (git === Verdict.NONE && layer.git) git = layer.git.verdict(rel, isDir)
        if (exclude === Verdict.NONE && layer.exclude) exclude = layer.exclude.verdict(rel, isDir)
      }
      sawGit ||= layer.hasGit
    }
    for (const said of [custom, dot, git, exclude]) if (said !== Verdict.NONE) return said
    return Verdict.NONE
  }
}

/**
 * The path ripgrep matches a walked entry's globs against: the walked path
 * as printed, with a leading `./` dropped and the working directory stripped
 * off an absolute one, which is what the ignore crate's `strip` does with
 * the override root (the cwd).
 */
export function walkCandidate(shown: string, cwd: string): string {
  const path = shown.startsWith('./') ? shown.slice(2) : shown
  if (!path.startsWith('/')) return path
  const root = rstripSlash(cwd)
  if (root === '') return path.replace(/^\/+/, '')
  if (path.startsWith(root + '/')) return path.slice(root.length + 1)
  return path
}

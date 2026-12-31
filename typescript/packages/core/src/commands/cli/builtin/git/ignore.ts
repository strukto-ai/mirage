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

import type { PathSpec } from '../../../../types.ts'
import { readOptional } from './io.ts'

import type { Files } from '../../../../workspace/files.ts'
import type { RepoLocation, IgnoreRule, IgnoreFile } from './types.ts'
import { decodeText } from '../../../../shell/bytes.ts'
import { GITIGNORE, INFO_EXCLUDE } from './constants.ts'
import { rstripChars } from '../../../../stdlib/str.ts'
import { SLASH, Wildmatch } from './wildmatch.ts'

/** A line without the spaces that end it, but for one a backslash keeps. */
function withoutBlanks(line: string): string {
  const kept = rstripChars(line, ' ')
  const quoted = (kept.length - rstripChars(kept, '\\').length) % 2
  return line.slice(0, kept.length + quoted)
}

/**
 * Parse one ignore file into rules, in file order, past a byte order mark, blank
 * lines and comments.
 */
export function parseRules(text: string): IgnoreRule[] {
  const rules: IgnoreRule[] = []
  for (const [index, raw] of text
    .replace(/^\uFEFF/, '')
    .split('\n')
    .entries()) {
    const line = withoutBlanks(raw.replace(/\r$/, ''))
    if (line === '' || line.startsWith('#')) continue
    const negated = line.startsWith('!')
    let pattern = negated ? line.slice(1) : line
    const dirOnly = pattern.endsWith(SLASH)
    if (dirOnly) pattern = pattern.slice(0, -1)
    rules.push({
      line: index + 1,
      text: line,
      pattern: new Wildmatch(pattern.startsWith(SLASH) ? pattern.slice(1) : pattern),
      negated,
      dirOnly,
      anchored: pattern.includes(SLASH),
    })
  }
  return rules
}

/**
 * Spell a repository-relative path relative to a filter's directory.
 *
 * A `.gitignore` names paths from its own directory down, so the same path is
 * a different string to each filter on the stack.
 *
 * @param prefix the filter's directory, repository-relative, empty at the root
 * @param path repository-relative path being tested
 */
function relative(prefix: string, path: string): string {
  return prefix === '' ? path : path.slice(prefix.length + 1)
}

/**
 * The last rule of one file that matches an entry, undefined for none.
 *
 * The entry's own path decides, not the directories above it: git stops at the
 * first one a rule covers, so `u/*` says nothing of `u` itself (git 2.50.1).
 *
 * @param rules the file's rules, in file order
 * @param prefix the file's directory, repository-relative
 * @param path repository-relative path
 * @param isDir whether the path names a directory, which decides whether a
 *   `build/` pattern can match it
 */
function deciding(
  rules: readonly IgnoreRule[],
  prefix: string,
  path: string,
  isDir: boolean,
): IgnoreRule | undefined {
  const own = relative(prefix, path)
  const name = own.slice(own.lastIndexOf(SLASH) + 1)
  for (let at = rules.length - 1; at >= 0; at--) {
    const rule = rules[at]
    if (rule === undefined || (rule.dirOnly && !isDir)) continue
    if (rule.pattern.matches(rule.anchored ? own : name)) return rule
  }
  return undefined
}

/**
 * The rule that decides a path: the deepest file's last matching line.
 *
 * @param files the files governing the path's directory, innermost last
 * @param path repository-relative path
 * @param isDir whether the path names a directory
 */
export function lastMatch(
  files: readonly IgnoreFile[],
  path: string,
  isDir: boolean,
): [IgnoreFile, IgnoreRule] | null {
  for (const found of [...files].reverse()) {
    const rule = deciding(found.rules, found.prefix, path, isDir)
    if (rule !== undefined) return [found, rule]
  }
  return null
}

/**
 * The `.gitignore` files governing one directory, innermost last.
 *
 * Immutable, and pushed rather than mutated, so a walk hands each subdirectory
 * its own stack and cannot forget to pop one on the way back up.
 *
 * Precedence runs the opposite way to the list: a deeper file wins over a
 * shallower one, so the search runs from the end.
 */
export class IgnoreStack {
  private readonly filters: readonly [string, IgnoreRule[]][]

  private readonly commandLine: IgnoreRule[]

  constructor(filters: readonly [string, IgnoreRule[]][] = [], commandLine: IgnoreRule[] = []) {
    this.filters = filters
    this.commandLine = commandLine
  }

  /**
   * A new stack with one more `.gitignore` on top.
   *
   * @param prefix the directory the file was found in, repository-relative
   * @param patterns the file's contents
   */
  push(prefix: string, patterns: Uint8Array): IgnoreStack {
    return new IgnoreStack(
      [...this.filters, [prefix, parseRules(decodeText(patterns))]],
      this.commandLine,
    )
  }

  /**
   * A new stack whose command-line rules outrank every file's.
   *
   * @param patterns the rules, one per line
   */
  commanded(patterns: Uint8Array): IgnoreStack {
    return new IgnoreStack(this.filters, parseRules(decodeText(patterns)))
  }

  /**
   * Whether an ignore rule covers one entry, whose directories the caller has
   * already asked about on the way down.
   *
   * @param path repository-relative path
   * @param isDir whether the path names a directory
   */
  isIgnored(path: string, isDir = false): boolean {
    const filters: readonly [string, IgnoreRule[]][] = [...this.filters, ['', this.commandLine]]
    for (const [prefix, rules] of [...filters].reverse()) {
      const rule = deciding(rules, prefix, path, isDir)
      if (rule !== undefined) return !rule.negated
    }
    return false
  }
}

/**
 * The root of the ignore stack: the repository's own two files.
 *
 * `.git/info/exclude` sits below the root `.gitignore` because it is the
 * repository's private list and a tracked `.gitignore` should be able to
 * override it.
 *
 * `core.excludesFile`, the per-user global list, is deliberately not read. It
 * names a path on whichever machine git ran on, and a mount has no way to reach
 * that machine's home directory; honoring it would mean reading the operator's
 * own file and applying it to somebody else's repository.
 *
 * @param vfs the session's files
 * @param commondir the shared git directory, whose `info` a linked worktree
 *   reads too
 * @param worktree the working tree root
 */
export async function loadIgnores(
  vfs: Files,
  commondir: PathSpec,
  worktree: PathSpec,
): Promise<IgnoreStack> {
  let stack = new IgnoreStack()
  const private_ = await readOptional(vfs, commondir.join(INFO_EXCLUDE))
  if (private_ !== null) stack = stack.push('', private_)
  const root = await readOptional(vfs, worktree.join(GITIGNORE))
  if (root !== null) stack = stack.push('', root)
  return stack
}

/** The repository's two rule files, as `check-ignore` reports them. */
export async function loadIgnoreFiles(vfs: Files, location: RepoLocation): Promise<IgnoreFile[]> {
  const files: IgnoreFile[] = []
  const exclude = location.commondir.join(INFO_EXCLUDE)
  const privateRules = await readOptional(vfs, exclude)
  if (privateRules !== null) {
    const top = `${location.worktree.virtual.replace(/\/$/, '')}/`
    const source = exclude.virtual.startsWith(top)
      ? exclude.virtual.slice(top.length)
      : exclude.virtual
    files.push({ prefix: '', source, rules: parseRules(decodeText(privateRules)) })
  }
  const root = await readOptional(vfs, location.worktree.join(GITIGNORE))
  if (root !== null)
    files.push({ prefix: '', source: GITIGNORE, rules: parseRules(decodeText(root)) })
  return files
}

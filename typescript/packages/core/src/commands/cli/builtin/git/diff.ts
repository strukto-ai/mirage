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

import { pathChanges } from './no_index.ts'
import type { ConfigClient } from '../../../../core/api/base.ts'
import { headEntries, indexEntries, stagedEntries, workEntries } from './changes.ts'
import { readIndex, refuseUnresolved } from './index_file.ts'
import { commitEntries, treeEntries, type TreeEntry } from './tree.ts'
import {
  type Change,
  changedEntries,
  compare,
  differs,
  type DiffFlags,
  filtered,
  limited,
  narrowed,
  readDiffFlags,
  renderChanges,
  withUnmerged,
} from './diff_output.ts'
import { HEAD } from './constants.ts'

import { IOResult, type ByteSource } from '../../../../io/types.ts'
import type { PathSpec } from '../../../../types.ts'
import type { Files } from '../../../../workspace/files.ts'
import type { CommandFnResult, Context } from '../../../config.ts'
import { FlagView } from '../../../spec/flag_view.ts'
import {
  GitError,
  InvalidOptionError,
  NoMergeBaseError,
  NotARepositoryError,
  OutsideRepositoryError,
  UsageError,
} from './errors.ts'
import { walkOperands } from './history.ts'
import { exists } from './io.ts'
import {
  folderPattern,
  namedFile,
  pathBase,
  pathspecPatterns,
  pathspecSelects,
  repoRelative,
  visiblePath,
  wildcard,
} from './pathspec.ts'
import { Abbreviator, configValues, readCommit, type Repo } from './repo.ts'
import { type Delta, deltas, shownSides, type Side } from './rows.ts'
import { shownEntries } from './seen.ts'
import { opened, requireWorkTree, withoutRepository } from './session.ts'
import { mergeBases, rangeCommits, resolveCommit, resolveObject, treeId } from './revparse.ts'
import {
  loneHelp,
  optionOperand,
  splitMarked,
  startPoint,
  STDERR,
  verbUsage,
  requireVfs,
} from './util.ts'
import { encodeText } from '../../../../shell/bytes.ts'
import type { IndexEntry, IndexState, PathPattern, RepoLocation } from './types.ts'
import { checkChanges, parseRules, type WhitespaceRules } from './whitespace.ts'

type Tree = Map<string, TreeEntry>

// What --check adds to the exit status when it finds an error.
const CHECK_FAILED = 2

const NO_INDEX_USAGE = 'usage: git diff --no-index [<options>] <path> <path>\n'
const NO_REPOSITORY =
  'warning: Not a git repository. Use --no-index to compare two paths outside a working tree\n'

/**
 * The two sides a diff compares, and any warning.
 *
 * No revision compares the index with the working tree, one compares that
 * revision with it, and two compare them with each other: the old side is null
 * for the index, the new one for the working tree. `A..B` is the two-revision
 * form written as one operand, and `A...B` compares B with the merge base of
 * the two, which is what a branch changed since it forked; with several bases
 * git warns and takes the first (pinned against git 2.50).
 */
async function sides(
  repo: Repo,
  texts: readonly string[],
): Promise<[Tree | null, Tree | null, string]> {
  const first = texts[0]
  if (first === undefined) return [null, null, '']
  const ends = texts.length === 1 ? await rangeCommits(repo, first) : null
  if (ends === null) {
    const second = texts[1]
    const left = await resolveCommit(repo, first)
    if (second === undefined) return [shownEntries(repo, await commitEntries(repo, left)), null, '']
    const right = await resolveCommit(repo, second)
    const tree = async (oid: string): Promise<string> => (await readCommit(repo, oid)).tree
    return [...(await changedEntries(repo, await tree(left), await tree(right))), '']
  }
  const [left, right, symmetric] = ends
  if (!symmetric) return [...(await changedEntries(repo, left.tree, right.tree)), '']
  const bases = await mergeBases(repo, left, right)
  const base = bases[0]
  if (base === undefined) throw new NoMergeBaseError(first)
  const warning =
    bases.length > 1 ? `warning: ${first}: multiple merge bases, using ${base.oid}\n` : ''
  return [...(await changedEntries(repo, base.tree, right.tree)), warning]
}

/**
 * Diff the working tree, staged content or commits.
 *
 * No revision compares the index with the working tree, and one compares that
 * revision with it, as git does; two diff against each other. The index is
 * compared with the named revision under --cached or --staged, defaulting to
 * HEAD or the empty tree on an unborn branch. Operands after `--` are
 * pathspecs, read once the revisions have resolved, as git reads them, and
 * every format shows only the paths they name. --check prints the whitespace
 * errors and conflict markers the change adds in place of every format, and
 * exits 2 for any; after it, -s leaves nothing to print or fail on, as in git.
 */
export async function diff(
  _client: ConfigClient,
  paths: PathSpec[],
  texts: string[],
  ctx: Context,
): Promise<CommandFnResult> {
  const fl = new FlagView(ctx.flags)
  const cached = fl.asBool('cached') || fl.asBool('staged')
  const vfs = requireVfs(ctx)
  const word = optionOperand(ctx, texts, STDERR)
  if (word !== null) {
    const [leading] = splitMarked(texts, ctx.argv ?? [])
    let usage = cached
    for (const text of leading) usage ||= !text.startsWith('-')
    if (usage) throw new UsageError('', verbUsage(ctx))
    throw new InvalidOptionError(word, verbUsage(ctx))
  }
  let standing = fl.asBool('no_index')
  let note = ''
  let repo: Repo
  try {
    repo = await opened(ctx, fl)
  } catch (err) {
    if (!(err instanceof NotARepositoryError) || err.gitdir !== null) throw err
    repo = await withoutRepository(ctx, fl)
    note = standing ? '' : NO_REPOSITORY
    standing = true
  }
  const parsed = await readDiffFlags(repo, fl)
  let rules: WhitespaceRules | null = null
  if (parsed.check) {
    rules = parseRules((await configValues(repo.vfs, repo.location, 'core.whitespace')).at(-1))
  }
  const start = startPoint(fl).virtual
  if (standing || leaves(repo.location, start, splitMarked(texts, ctx.argv ?? [])))
    return pathDiff(vfs, repo, start, texts, parsed, rules, fl, note)
  let before: Tree, after: Tree
  let indexSide: Tree = new Map()
  let workTree = false
  let warning = ''
  const [revisions, pathspecs] = await walkOperands(ctx, fl, repo, texts)
  if (cached) {
    if (revisions.length > 1) throw new GitError('--cached accepts at most one revision')
    const state = await readIndex(repo, repo.vfs)
    refuseUnresolved(state)
    before = shownEntries(
      repo,
      revisions.length
        ? await commitEntries(repo, await resolveCommit(repo, revisions[0] ?? HEAD))
        : ((await headEntries(repo)) ?? new Map<string, TreeEntry>()),
    )
    after = shownEntries(repo, stagedEntries(state))
  } else {
    const [old, fresh, note] = await sides(repo, revisions)
    warning = note
    if (fresh === null) {
      await requireWorkTree(vfs, repo.location)
      const state = await readIndex(repo, repo.vfs)
      after = await workSide(repo, vfs, state, { ...parsed, pathspecs })
      indexSide = shownEntries(repo, indexEntries(state, after))
      before = old ?? indexSide
      if (old === null && state.conflicts.size > 0) {
        parsed.unmerged = unmergedSides(repo, state, pathspecs, before, after)
      }
      workTree = true
    } else {
      before = old ?? new Map<string, TreeEntry>()
      after = fresh
    }
  }
  return compared(
    repo,
    { ...parsed, pathspecs, workTree, sameAsIndex: sameAsIndex(indexSide, after) },
    [before, after],
    fl,
    warning,
    rules,
  )
}

/**
 * Whether a line names two paths of which one is outside the repository, which
 * git compares as they stand (git 2.50.1).
 *
 * @param location the discovered repository
 * @param start absolute virtual path git is running in
 * @param operands the words before any `--` and the ones after it
 */
function leaves(
  location: RepoLocation,
  start: string,
  [before, after]: readonly [readonly string[], readonly string[]],
): boolean {
  if (before.length + after.length !== 2 || before.length === 1) return false
  try {
    for (const word of [...before, ...after]) repoRelative(location, start, word)
  } catch (err) {
    if (err instanceof OutsideRepositoryError) return true
    throw err
  }
  return false
}

/**
 * `git diff --no-index`: two paths compared as they stand, exit 1 when they
 * differ. `note` is what a refusal of the operands says first.
 */
async function pathDiff(
  vfs: Files,
  repo: Repo,
  start: string,
  texts: readonly string[],
  parsed: DiffFlags,
  rules: WhitespaceRules | null,
  fl: FlagView,
  note: string,
): Promise<CommandFnResult> {
  for (const name of ['cached', 'staged'])
    if (fl.asBool(name))
      throw new UsageError('', `error: unknown option \`${name}'\n${NO_INDEX_USAGE}`)
  const [old, fresh] = parsed.reversedSides === true ? [...texts].reverse() : texts
  if (old === undefined || fresh === undefined || texts.length !== 2)
    throw new UsageError('', note + NO_INDEX_USAGE)
  const rows = await pathChanges(vfs, repo, start, [old, fresh], parsed.renames)
  const flags = { ...parsed, relative: '' }
  const [body, status] = await answered(repo, rows, flags, fl.asBool('quiet'), true, rules)
  return [body === '' ? null : encodeText(body), new IOResult({ exitCode: status })]
}

function sameAsIndex(index: Tree, work: Tree): ReadonlySet<string> {
  const same = new Set<string>()
  for (const [path, side] of work) {
    const held = index.get(path)
    if (held?.oid === side.oid && held.mode === side.mode) same.add(path)
  }
  return same
}

/**
 * What a comparison prints, and its exit status: `report` answers 1 when anything
 * differs, and `quiet` prints nothing.
 */
async function answered(
  repo: Repo,
  rows: Change[],
  flags: DiffFlags,
  quiet: boolean,
  report: boolean,
  rules: WhitespaceRules | null,
): Promise<[string, number]> {
  const kept = filtered(withUnmerged(rows, flags), flags)
  const changed = report && (await differs(repo, kept, flags, quiet)) ? 1 : 0
  if (quiet) return ['', changed]
  if (rules === null || flags.noPatch)
    return [await renderChanges(repo, new Abbreviator(repo), rows, flags), changed]
  const body = await checkChanges(repo, kept, rules, flags.relative)
  return [body, changed | (body === '' ? 0 : CHECK_FAILED)]
}

/** Answer one comparison: its rows, and exit 1 when asked whether anything differs. */
export function compared(
  repo: Repo,
  flags: DiffFlags,
  sides: readonly [Tree, Tree],
  fl: FlagView,
  warning = '',
  rules: WhitespaceRules | null = null,
): CommandFnResult {
  const quiet = fl.asBool('quiet')
  const report = quiet || fl.asBool('exit_code')
  if (flags.reversedSides) sides = [sides[1], sides[0]]
  const limits: Side = [limited(sides[0], flags.pathspecs), limited(sides[1], flags.pathspecs)]
  const rows = deltas(repo.location, [narrowed(limits, flags)])
  const render = async (shown: Delta[]): Promise<ByteSource | null> => {
    const [oldSide, newSide] = shownSides(shown, 1)[0] ?? [new Map(), new Map()]
    const changes = await compare(repo, oldSide, newSide, flags.renames)
    const [body, status] = await answered(repo, changes, flags, quiet, report, rules)
    io.exitCode = status
    return body === '' ? null : encodeText(body)
  }
  const io = new IOResult({
    ...(warning ? { stderr: encodeText(warning) } : {}),
    rows: { items: rows, render },
  })
  return [null, io]
}

/**
 * Refuse a bare word a plumbing diff cannot read as a path. With no `--` a word
 * that exists, or a pattern, is a path; one that names a revision is a misuse,
 * and anything else is unknown.
 */
async function pathOperands(
  ctx: Context,
  fl: FlagView,
  repo: Repo,
  words: readonly string[],
): Promise<void> {
  const start = startPoint(fl).virtual
  for (const word of words) {
    if (wildcard(word)) continue
    if (await exists(repo.vfs, namedFile(repo.location, start, word))) continue
    await resolveObject(repo, word)
    throw new UsageError('', verbUsage(ctx))
  }
}

/**
 * The working tree as a diff's side, reading only what the pathspecs name or,
 * with none, the folder `--relative` shows.
 */
async function workSide(
  repo: Repo,
  vfs: Files,
  state: IndexState,
  flags: DiffFlags,
): Promise<Tree> {
  const relative = flags.relative ?? ''
  const patterns =
    relative !== '' && flags.pathspecs.length === 0
      ? [folderPattern(relative.slice(0, Math.max(relative.lastIndexOf('/'), 0)))]
      : flags.pathspecs
  return workEntries(repo, vfs, state, patterns, flags.submodules)
}

/** One conflict stage as a side, its blob guarded by the path's rules. */
function stageOf(repo: Repo, path: string, entry: IndexEntry | null): TreeEntry | null {
  if (entry === null) return null
  const stage = { oid: entry.oid, mode: entry.mode.toString(8).padStart(6, '0') }
  shownEntries(repo, new Map([[path, stage]]))
  return stage
}

/**
 * Each conflicted path's stages and work file, and the sides fitted. The index
 * side of a conflict is its stage 2, which is what the ordinary row beside the
 * `U` compares the file with; a path with no stage 2 has no such row.
 */
function unmergedSides(
  repo: Repo,
  state: IndexState,
  patterns: readonly PathPattern[],
  before: Tree,
  after: Tree,
): Map<string, readonly [TreeEntry | null, TreeEntry | null, TreeEntry | null]> {
  const sides = new Map<string, readonly [TreeEntry | null, TreeEntry | null, TreeEntry | null]>()
  for (const [path, conflict] of state.conflicts) {
    if (!visiblePath(repo.location, path)) {
      after.delete(path)
      continue
    }
    const ours = stageOf(repo, path, conflict.this)
    const work = after.get(path) ?? null
    if (patterns.length === 0 || pathspecSelects(path, patterns))
      sides.set(path, [ours, stageOf(repo, path, conflict.other), work])
    if (ours === null) after.delete(path)
    else before.set(path, ours)
  }
  return sides
}

/** `git diff-files`: compare the index with the working tree, in plumbing's defaults. */
export async function diffFiles(
  _client: ConfigClient,
  _paths: PathSpec[],
  texts: string[],
  ctx: Context,
): Promise<CommandFnResult> {
  const vfs = requireVfs(ctx)
  const fl = new FlagView(ctx.flags)
  if (optionOperand(ctx, texts, loneHelp(ctx, texts)) !== null) {
    throw new UsageError('', verbUsage(ctx))
  }
  const [words, marked] = splitMarked(texts, ctx.argv ?? [])
  const repo = await opened(ctx, fl, true)
  await pathOperands(ctx, fl, repo, words)
  const pathspecs = pathspecPatterns(repo.location, startPoint(fl).virtual, [...words, ...marked])
  const parsed = { ...(await readDiffFlags(repo, fl, false, 'off', false)), pathspecs }
  const state = await readIndex(repo, repo.vfs)
  const after = await workSide(repo, vfs, state, parsed)
  const before = new Map(shownEntries(repo, indexEntries(state, after)))
  const unmerged = unmergedSides(repo, state, pathspecs, before, after)
  return compared(repo, { ...parsed, workTree: true, unmerged }, [before, after], fl)
}

/**
 * `git diff-index`: compare a tree with the working tree, or with the index. A
 * file staged and left alone reports the staged id; only one that differs from
 * the index reports the all-zero id. With `--cached` a path `add -N` put there
 * shows too, as an added empty file, where `git diff` leaves it out (git 2.50.1).
 */
export async function diffIndex(
  _client: ConfigClient,
  _paths: PathSpec[],
  texts: string[],
  ctx: Context,
): Promise<CommandFnResult> {
  const vfs = requireVfs(ctx)
  const fl = new FlagView(ctx.flags)
  if (optionOperand(ctx, texts, loneHelp(ctx, texts)) !== null) {
    throw new UsageError('', verbUsage(ctx))
  }
  const [words, marked] = splitMarked(texts, ctx.argv ?? [])
  const first = words[0]
  if (first === undefined) throw new UsageError('', verbUsage(ctx))
  const cached = fl.asBool('cached')
  const repo = await opened(ctx, fl, !cached)
  const tree = await treeId(repo, first)
  await pathOperands(ctx, fl, repo, words.slice(1))
  const base = pathBase(repo.location)
  const pathspecs = pathspecPatterns(repo.location, base, [...words.slice(1), ...marked])
  const parsed = { ...(await readDiffFlags(repo, fl, false, 'off', false)), pathspecs }
  const before = shownEntries(repo, await treeEntries(repo, tree))
  const state = await readIndex(repo, repo.vfs)
  if (cached) return compared(repo, parsed, [before, shownEntries(repo, indexEntries(state))], fl)
  const worked = await workSide(repo, vfs, state, parsed)
  const staged = shownEntries(repo, indexEntries(state, worked))
  const after = fl.asBool('m') ? new Map([...staged, ...worked]) : worked
  return compared(
    repo,
    { ...parsed, workTree: true, sameAsIndex: sameAsIndex(staged, after) },
    [before, after],
    fl,
  )
}

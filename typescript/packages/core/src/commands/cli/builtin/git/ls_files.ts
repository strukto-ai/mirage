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

import type { PathPattern, DiffLine } from './types.ts'
import type { ConfigClient } from '../../../../core/api/base.ts'
import { IOResult } from '../../../../io/types.ts'
import { compareCodePoints } from '../../../../utils/sort.ts'
import type { PathSpec } from '../../../../types.ts'
import type { CommandFnResult, Context } from '../../../types.ts'
import { FlagView } from '../../../spec/flag_view.ts'
import {
  ConfigUsageError,
  GitError,
  UnknownPathspecError,
  UnresolvedRevisionError,
  UsageError,
} from './errors.ts'
import { ASSUME_UNCHANGED } from './index_codec.ts'
import { readIndex, skipWorktree } from './index_file.ts'
import { IgnoreStack } from './ignore.ts'
import { abbrevWidth } from './format.ts'
import { lstat, readOptional } from './io.ts'
import {
  visiblePath,
  stemOf,
  folderPattern,
  leftOut,
  matches,
  narrowedUntracked,
  opensDirectories,
  pathBase,
  pathspecPatterns,
  pathspecSelects,
  plainPatterns,
  repoRelative,
  visibleEntries,
  unmet,
} from './pathspec.ts'
import { uniqueAbbreviations } from './ref_list.ts'
import { quotePath, relativePath } from './render.ts'
import { configBool, readBlobBytes, type Repo } from './repo.ts'
import { entryPath, printed } from './rows.ts'
import { placeNamed } from './seen.ts'
import { opened } from './session.ts'
import {
  GITLINK,
  GITLINK_MODE,
  TREE_MODE,
  GITIGNORE,
  INFO_EXCLUDE,
  TOP,
  LITERAL,
  DELETED,
  UNTRACKED_ALL,
  UNTRACKED_NO,
  UNTRACKED_NORMAL,
} from './constants.ts'
import { workChanges } from './changes.ts'
import { listedTree, resolveTree } from './tree.ts'
import { checkSwitches, renderFormat, requireVfs, startPoint, verbUsage } from './util.ts'
import { scan } from './worktree.ts'
import { encodeText } from '../../../../shell/bytes.ts'

const TAG_CACHED = 'H'
const TAG_SKIPPED = 'S'
const TAG_UNMERGED = 'M'
const TAG_REMOVED = 'R'
const TAG_MODIFIED = 'C'
const TAG_OTHER = '?'
const LONG_SIZE_WIDTH = 7

/** The exclude rules the line asks for: none unless it names some. */
async function excludes(
  ctx: Context,
  fl: FlagView,
  repo: Repo,
): Promise<[IgnoreStack, string | null]> {
  const vfs = requireVfs(ctx)
  let stack = new IgnoreStack()
  for (const [option, value] of fl.occurrences('exclude_from', 'exclude_standard')) {
    if (option === 'exclude_standard') {
      const shared = await readOptional(vfs, repo.location.commondir.join(INFO_EXCLUDE))
      if (shared !== null) stack = stack.push('', shared)
      continue
    }
    for (const name of Array.isArray(value) ? value : [value]) {
      const data = await readOptional(vfs, startPoint(fl).join(String(name)))
      if (data === null) throw new GitError(`cannot use ${String(name)} as an exclude file`)
      stack = stack.push('', data)
    }
  }
  const perDirectory = fl.asBool('exclude_standard')
    ? GITIGNORE
    : (fl.asStr('exclude_per_directory') ?? null)
  if (perDirectory !== null) {
    const root = await readOptional(vfs, repo.location.worktree.join(perDirectory))
    if (root !== null) stack = stack.push('', root)
  }
  const typed = fl.asList('exclude')
  if (typed.length) stack = stack.commanded(encodeText(typed.map((p) => `${p}\n`).join('')))
  return [stack, perDirectory]
}

/** Which index paths the exclude rules cover, for `-i -c`. */
async function trackedIgnored(
  ctx: Context,
  repo: Repo,
  stack: IgnoreStack,
  perDirectory: string | null,
  names: readonly string[],
): Promise<Set<string>> {
  const vfs = requireVfs(ctx)
  const stacks = new Map<string, [IgnoreStack, boolean]>([['', [stack, false]]])
  const rulesOf = async (directory: string): Promise<[IgnoreStack, boolean]> => {
    const known = stacks.get(directory)
    if (known !== undefined) return known
    let [rules, covered] = await rulesOf(parentOf(directory))
    // git reads no rule below a directory one already covers.
    covered ||= rules.isIgnored(directory, true)
    if (perDirectory !== null && !covered) {
      const local = await readOptional(
        vfs,
        repo.location.worktree.join(directory).join(perDirectory),
      )
      if (local !== null) rules = rules.push(directory, local)
    }
    stacks.set(directory, [rules, covered])
    return [rules, covered]
  }
  const ignored = new Set<string>()
  for (const name of names) {
    const [rules, covered] = await rulesOf(parentOf(name))
    if (covered || rules.isIgnored(name)) ignored.add(name)
  }
  return ignored
}

/** Each blob's size in bytes; a tree or a submodule has none. */
async function blobSizes(
  repo: Repo,
  rows: readonly (readonly [string, string, string])[],
): Promise<Map<string, string>> {
  const sizes = new Map<string, string>()
  for (const [, mode, oid] of rows)
    if (mode !== TREE_MODE && mode !== GITLINK_MODE && !sizes.has(oid))
      sizes.set(oid, String((await readBlobBytes(repo, oid)).length))
  return sizes
}

export function parentOf(path: string): string {
  const at = path.lastIndexOf('/')
  return at === -1 ? '' : path.slice(0, at)
}

/**
 * List index paths, and what the work tree holds beside them.
 *
 * Without a pathspec the listing is the start directory's subtree; with one
 * it is whatever the pathspec names, anywhere in the tree, spelled relative to
 * the start directory (`ls-files ..` from a subdirectory prints
 * `../README.md`). Untracked files come first, then each index entry once for
 * every selection it answers to.
 */
export async function lsFiles(
  _client: ConfigClient,
  _paths: PathSpec[],
  texts: string[],
  ctx: Context,
): Promise<CommandFnResult> {
  const fl = new FlagView(ctx.flags)
  checkSwitches(ctx, texts)
  const others = fl.asBool('others')
  const modified = fl.asBool('modified')
  const deleted = fl.asBool('deleted')
  const ignored = fl.asBool('ignored')
  const unmerged = fl.asBool('unmerged')
  const stage = fl.asBool('stage') || unmerged
  const template = fl.asStr('format')
  const tags = fl.asBool('t') || fl.asBool('v') || fl.asBool('f')
  const deduplicate = fl.asBool('deduplicate')
  if (template !== undefined && (stage || others || tags || deduplicate))
    throw new UsageError(
      '',
      `fatal: --format cannot be used with -s, -o, -k, -t, --resolve-undo, --deduplicate, --eol\n\n${verbUsage(ctx)}`,
    )
  const cached =
    fl.asBool('cached') || fl.asBool('stage') || !(others || modified || deleted || unmerged)
  if (ignored && !(others || fl.asBool('cached')))
    throw new GitError('ls-files -i must be used with either -o or -c')
  const repo = await opened(ctx, fl, others || modified || deleted || ignored)
  const vfs = requireVfs(ctx)
  const fully = await configBool(repo, 'core.quotepath', true)
  const state = await readIndex(repo, repo.vfs)
  const start = pathBase(repo.location)
  const prefix = repoRelative(repo.location, start, '.')
  const patterns = pathspecPatterns(repo.location, start, texts, prefix)
  const scope = patterns.length ? patterns : [folderPattern(prefix)]
  const fullName = fl.asBool('full_name')
  const nul = fl.asBool('z')
  const end = nul ? '\0' : '\n'
  const [stack, perDirectory] = await excludes(ctx, fl, repo)
  const labelOf = (name: string): string => {
    const shown = fullName ? name : relativePath(name, prefix)
    return nul ? shown : quotePath(shown, false, fully)
  }
  const out: DiffLine[] = []
  const seen = new Set<PathPattern>()
  let changes = new Map<string, string>()
  const chosen = (name: string): boolean => {
    // A pathspec that names a listed path is met, whether or not an exclusion
    // then leaves the path out, and a hidden path is not listed.
    const met = scope.filter((spec) => spec.exclude !== true && matches(name, spec))
    if (met.some((spec) => !seen.has(spec)) && visiblePath(repo.location, stemOf(name))) {
      for (const spec of met) seen.add(spec)
    }
    return met.length > 0 && !leftOut(name, scope)
  }
  const keepEmpty = fl.asBool('directory') && !fl.asBool('no_empty_directory')
  if (others || modified || deleted) {
    const tracked = new Set([
      ...visibleEntries(repo.location, state.entries).keys(),
      ...visibleEntries(repo.location, state.conflicts).keys(),
    ])
    const found = await scan(
      vfs,
      repo.location,
      tracked,
      others ? (fl.asBool('directory') ? UNTRACKED_NORMAL : UNTRACKED_ALL) : UNTRACKED_NO,
      ignored,
      scope,
      stack,
      perDirectory,
      keepEmpty,
    )
    changes = await workChanges(repo, vfs, repo.location.worktree, state.entries, found)
    for (const [path, entry] of visibleEntries(repo.location, state.entries)) {
      // Only what stands there goes unread for an assume-unchanged entry:
      // whether anything does is still looked at.
      if (
        (deleted || modified) &&
        ((entry.marks ?? 0) & ASSUME_UNCHANGED) !== 0 &&
        !skipWorktree(entry) &&
        pathspecSelects(path, scope) &&
        (await lstat(vfs, repo.location.worktree.join(path))) === null
      )
        changes.set(path, DELETED)
    }
    if (others) {
      let untracked = found.untracked
      if (!ignored) {
        let files: string[] = []
        if (opensDirectories(untracked, scope)) {
          const every = await scan(
            vfs,
            repo.location,
            tracked,
            UNTRACKED_ALL,
            false,
            scope,
            stack,
            perDirectory,
          )
          files = every.untracked
        }
        untracked = narrowedUntracked(untracked, files, scope, keepEmpty)
      }
      for (const name of [...(ignored ? found.ignored : untracked)].sort(compareCodePoints)) {
        // The walk lists an ignored directory for what it holds.
        if (!chosen(name) && ignored && !name.endsWith('/')) continue
        out.push({
          path: repo.location.worktree.join(name.replace(/\/$/, '')),
          text: `${tags ? `${TAG_OTHER} ` : ''}${labelOf(name)}${end}`,
        })
      }
    }
  }
  const rows = [...state.entries.values()]
  for (const conflict of state.conflicts.values()) {
    for (const entry of [conflict.ancestor, conflict.this, conflict.other])
      if (entry) rows.push(entry)
  }
  rows.sort((a, b) => compareCodePoints(a.path, b.path) || a.stage - b.stage)
  const excluded =
    ignored && cached
      ? await trackedIgnored(
          ctx,
          repo,
          stack,
          perDirectory,
          rows.map((entry) => entry.path),
        )
      : new Set<string>()
  const wanted = fl.raw('abbrev')
  const width = wanted === undefined ? null : abbrevWidth(wanted, repo.abbrev)
  const lengths =
    width !== null && stage
      ? await uniqueAbbreviations(repo, new Map(rows.map((entry) => [entry.oid, width])))
      : new Map<string, number>()
  const printedPaths = new Set<string>()
  for (const entry of rows) {
    if (unmerged && entry.stage === 0) continue
    if (ignored && cached && !excluded.has(entry.path)) continue
    const code = changes.get(entry.path)
    const short = entry.oid.slice(0, lengths.get(entry.oid) ?? entry.oid.length)
    const listed = skipWorktree(entry) ? TAG_SKIPPED : TAG_CACHED
    const lowered = fl.asBool('v') && ((entry.marks ?? 0) & ASSUME_UNCHANGED) !== 0
    const selections: [boolean, string][] = [
      [cached || unmerged, entry.stage > 0 ? TAG_UNMERGED : listed],
      [deleted && code === DELETED, TAG_REMOVED],
      [modified && code !== undefined, TAG_MODIFIED],
    ]
    for (const [selected, tag] of selections) {
      if (!selected || (deduplicate && printedPaths.has(entry.path))) continue
      const letter = lowered ? tag.toLowerCase() : tag
      if (!chosen(entry.path)) break
      printedPaths.add(entry.path)
      const label = labelOf(entry.path)
      const mode = entry.mode.toString(8).padStart(6, '0')
      const text =
        template !== undefined
          ? renderFormat(
              template,
              {
                objectmode: mode,
                objecttype: entry.mode === GITLINK ? 'commit' : 'blob',
                objectname: entry.oid,
                stage: String(entry.stage),
                path: label,
              },
              'ls-files',
            )
          : `${tags ? `${letter} ` : ''}${stage ? `${mode} ${short} ${String(entry.stage)}\t` : ''}${label}`
      out.push({ path: entryPath(repo.location, entry.path), text: text + end })
    }
  }
  const io = new IOResult({ rows: { items: out, render: printed } })
  if (fl.asBool('error_unmatch')) {
    const missing = unmet(patterns, [...seen])
    if (missing.length) {
      const told = missing
        .map((typed) => `error: ${new UnknownPathspecError([typed]).message}\n`)
        .join('')
      io.exitCode = 1
      io.stderr = encodeText(`${told}Did you forget to 'git add'?\n`)
    }
  }
  return [null, io]
}

/** List tree metadata without reading file contents. */
export async function lsTree(
  _client: ConfigClient,
  _paths: PathSpec[],
  texts: string[],
  ctx: Context,
): Promise<CommandFnResult> {
  const fl = new FlagView(ctx.flags)
  checkSwitches(ctx, texts)
  const [name, ...paths] = texts
  if (name === undefined) throw new UsageError('', verbUsage(ctx))
  const repo = await opened(ctx, fl)
  let tree: string
  try {
    tree = await resolveTree(repo, name)
  } catch (err) {
    if (err instanceof UnresolvedRevisionError)
      throw new GitError(`Not a valid object name ${name}`)
    throw err
  }
  // Each row stands where the tree does, so the hides it is filtered by are
  // the ones at that place, not at the root.
  const base = await placeNamed(repo, name, tree)
  const fullTree = fl.asBool('full_tree')
  const start = fullTree ? repo.location.worktree.virtual : pathBase(repo.location)
  const prefix = repoRelative(repo.location, start, '.')
  const typed = plainPatterns(repo.location, start, paths, [TOP, LITERAL])
  let patterns = typed.map(({ path, typed }) => {
    // A path that climbs, or is the folder itself, names a directory.
    const directory = /(?:^|\/)(?:\.\.?|)$/.test(typed)
    return path !== '' && !path.endsWith('/') && directory ? `${path}/` : path
  })
  if (!patterns.length && prefix) patterns = [prefix + '/']
  const rows = await listedTree(
    repo,
    tree,
    patterns,
    fl.asBool('r'),
    fl.asBool('t'),
    fl.asBool('d'),
  )
  const fully = await configBool(repo, 'core.quotepath', true)
  const nul = fl.asBool('z')
  const names = fl.asBool('name_only') || fl.asBool('name_status')
  const long = fl.asBool('long')
  const objectOnly = fl.asBool('object_only')
  const template = fl.asStr('format')
  if (names && long)
    throw new ConfigUsageError("options '--name-only' and '-l' cannot be used together")
  if (names && objectOnly)
    throw new ConfigUsageError("options '--name-only' and '--object-only' cannot be used together")
  if (template !== undefined && (names || long || objectOnly))
    throw new UsageError(
      '',
      `fatal: --format can't be combined with other format-altering options\n\n${verbUsage(ctx)}`,
    )
  const fullName = fullTree || fl.asBool('full_name')
  const terminator = nul ? '\0' : '\n'
  const wanted = fl.raw('abbrev')
  const width = wanted === undefined ? null : abbrevWidth(wanted, repo.abbrev)
  const lengths =
    width === null
      ? new Map<string, number>()
      : await uniqueAbbreviations(repo, new Map(rows.map((row) => [row[2], width])))
  const sizes =
    long || template?.includes('%(objectsize') === true
      ? await blobSizes(repo, rows)
      : new Map<string, string>()
  const out: DiffLine[] = []
  for (const [path, mode, oid] of rows) {
    const relative = fullName ? path : relativePath(path, prefix)
    const label = nul ? relative : quotePath(relative, false, fully)
    const kind = mode === TREE_MODE ? 'tree' : mode === GITLINK_MODE ? 'commit' : 'blob'
    const shown = oid.slice(0, lengths.get(oid) ?? oid.length)
    const size = sizes.get(oid) ?? '-'
    const padded = size.padStart(LONG_SIZE_WIDTH)
    const text =
      template !== undefined
        ? renderFormat(
            template,
            {
              objectmode: mode,
              objecttype: kind,
              objectname: shown,
              objectsize: size,
              'objectsize:padded': padded,
              path: label,
            },
            'ls-tree',
          ) + terminator
        : objectOnly
          ? shown + terminator
          : long
            ? `${mode} ${kind} ${shown} ${padded}\t${label}${terminator}`
            : (names ? '' : `${mode} ${kind} ${shown}\t`) + label + terminator
    out.push({ path: entryPath(repo.location, base ? `${base}/${path}` : path), text })
  }
  return [null, new IOResult({ rows: { items: out, render: printed } })]
}

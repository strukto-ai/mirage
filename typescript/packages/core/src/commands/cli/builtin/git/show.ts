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

import type { ConfigClient } from '../../../../core/api/base.ts'
import { HEAD, TERMINATED_KINDS } from './constants.ts'
import { showDate } from './dates.ts'
import type { PathPattern, GitObject } from './types.ts'
import git from 'isomorphic-git'

import { IOResult, type ByteSource } from '../../../../io/types.ts'
import { concat } from '../../../../utils/bytes.ts'
import type { PathSpec } from '../../../../types.ts'
import type { CommandFnResult, Context } from '../../../config.ts'
import { FlagView } from '../../../spec/flag_view.ts'
import { AmbiguousArgumentError, GitError, UsageError } from './errors.ts'
import type { Decorations } from './format.ts'
import {
  decorations,
  displayed,
  parseFlags,
  select,
  unwarned,
  UNSORTED,
  walkEnds,
  walkOperands,
  type LogFlags,
} from './history.ts'
import { logged } from './log.ts'
import { compared } from './diff.ts'
import {
  commitDeltas,
  commitEntry,
  commitResult,
  commitShown,
  changedEntries,
  commitSides,
  entries,
  parseDiffFlags,
  renamesEnabled,
  type DiffFlags,
} from './diff_output.ts'
import { exists } from './io.ts'
import { namedFile, pathBase, pathspecPatterns, wildcard } from './pathspec.ts'
import { identDate } from './ref_fields.ts'
import {
  Abbreviator,
  commitFacts,
  configBool,
  rawObject,
  repoArgs,
  storedItems,
  type Repo,
} from './repo.ts'
import { opened } from './session.ts'
import { parentRows, rangeEnds, resolveCommit, resolveObject, treeId } from './revparse.ts'
import { deltas, shownSides, type Delta, type Side } from './rows.ts'
import { decoded, located, placeNamed, shownItems } from './seen.ts'
import {
  checkOperands,
  loneHelp,
  optionOperand,
  splitMarked,
  startPoint,
  verbUsage,
} from './util.ts'
import { decodeText, encodeText } from '../../../../shell/bytes.ts'

/**
 * The tagger as the format shows a person: nothing for oneline, the date under
 * medium, `TaggerDate` under fuller, and the name alone otherwise.
 */
function taggerLines(ident: string, flags: LogFlags): string {
  const kind = flags.pretty.kind
  const close = ident.indexOf('>', ident.indexOf(' <'))
  const date = identDate(ident)
  if (kind === 'oneline' || !ident.includes(' <') || close === -1 || date === null) return ''
  const who = ident.slice(0, close + 1)
  const when = showDate(date[0], date[1], flags.date)
  if (kind === 'medium') return `Tagger: ${who}\nDate:   ${when}\n`
  if (kind === 'fuller') return `Tagger:     ${who}\nTaggerDate: ${when}\n`
  return `Tagger: ${who}\n`
}

/**
 * What `git show` prints for an annotated tag ahead of the object it points
 * at, and that object: `tag <name>`, the tagger, then the rest of the tag from
 * its blank line on, which is its message as written. Pinned against git
 * 2.50.1.
 */
async function tagBlock(repo: Repo, oid: string, flags: LogFlags): Promise<[string, GitObject]> {
  // The raw content is what git prints from, signature and all.
  const text = decodeText((await rawObject(repo, oid)).raw)
  const end = text.indexOf('\n\n')
  const fields = (end === -1 ? text : text.slice(0, end)).split('\n')
  const value = (key: string): string =>
    fields.find((line) => line.startsWith(`${key} `))?.slice(key.length + 1) ?? ''
  const block = `tag ${value('tag')}\n${taggerLines(value('tagger'), flags)}`
  return [
    block + (end === -1 ? '' : text.slice(end + 1)),
    { oid: value('object'), type: value('type') },
  ]
}

/**
 * Each object a line shows, under its name, HEAD when it names none. A tree it
 * lists is read here, so an entry git refuses refuses the line before anything
 * prints; a tag's tree the session cannot see is left to `render` to skip.
 * Mirrors Python's `_named_objects`.
 *
 * @param repo repository to read
 * @param words the revisions as typed, none of which hides anything
 */
async function namedObjects(repo: Repo, words: readonly string[]): Promise<[string, GitObject][]> {
  const objects: [string, GitObject][] = []
  for (const word of words.length ? words : [HEAD]) {
    const parents = await parentRows(repo, word)
    // An `A...B` with no merge base is both its ends.
    const names = rangeEnds(word)?.slice(0, 2) ?? parents?.map(([name]) => name) ?? [word]
    for (const name of names as string[]) objects.push([name, await resolveObject(repo, name)])
  }
  for (const [, obj] of objects) {
    let target = obj
    while (target.type === 'tag') {
      const { tag } = await git.readTag({ ...repoArgs(repo), oid: target.oid })
      target = { oid: tag.object, type: tag.type }
    }
    if (target.type === 'tree' && (target === obj || (await located(repo, target)) !== null))
      decoded(await storedItems(repo, target.oid))
  }
  return objects
}

/** Render resolved objects with the comparisons visible to this session. */
async function render(
  repo: Repo,
  objects: readonly [string, GitObject][],
  parsed: LogFlags,
  diff: DiffFlags,
  sides: ReadonlyMap<string, readonly Side[]>,
  decor: Decorations | null,
): Promise<Uint8Array> {
  const terminated = TERMINATED_KINDS.includes(parsed.pretty.kind)
  const parts: Uint8Array[] = []
  const shownCommits = new Set<string>()
  const ids = new Abbreviator(repo)
  let shownOne = false
  for (const [name, obj] of objects) {
    let target = obj
    const tagged = target.type === 'tag'
    while (target.type === 'tag') {
      const [block, next] = await tagBlock(repo, target.oid, parsed)
      parts.push(encodeText(`${shownOne ? '\n' : ''}${block}`))
      shownOne = true
      target = next
    }
    // A tag can point past every commit at a tree or a blob, which is
    // shown only where the session sees it.
    if (tagged && (await located(repo, target)) === null) continue
    if (target.type === 'blob') {
      parts.push((await git.readBlob({ ...repoArgs(repo), oid: target.oid })).blob)
      continue
    }
    if (target.type === 'tree') {
      const base = await placeNamed(repo, name, target.oid)
      const body = (await shownItems(repo, target.oid, base))
        .map((entry) => entry.path + (entry.type === 'tree' ? '/' : '') + '\n')
        .join('')
      parts.push(encodeText(`${shownOne ? '\n' : ''}tree ${name}\n\n${body}`))
      shownOne = true
      continue
    }
    const against = sides.get(target.oid)
    if (against === undefined || shownCommits.has(target.oid)) continue
    shownCommits.add(target.oid)
    const entry = await commitEntry(
      repo,
      ids,
      await commitFacts(repo, target.oid),
      parsed,
      diff,
      against,
      decor,
      diff.summary && !diff.noPatch && parsed.pretty.kind !== 'oneline',
    )
    parts.push(encodeText(`${shownOne && !terminated ? diff.terminator : ''}${entry}`))
    shownOne = true
  }
  return concat(parts)
}

/**
 * Show each object a line names, in order: a commit as its log entry and its
 * diff against its parent, an annotated tag as its own block ahead of what it
 * points at, a tree as its listing and a blob as its bytes.
 *
 * Every name resolves before anything prints, and a commit named twice prints
 * once. A blank line goes ahead of every tag and tree but the first thing shown,
 * and ahead of every later commit unless the format ends each entry itself
 * (oneline, tformat); a blob takes none and counts for none. Pinned against git
 * 2.50.1.
 *
 * The operands are read as `log` reads its own: paths limit the diff and leave
 * out a commit that changes none of them, and a range, or anything else that
 * hides a commit, makes the whole line a walk that prints as `log` would, trees,
 * blobs and tags left out (git 2.50.1).
 */
export async function show(
  _client: ConfigClient,
  _paths: PathSpec[],
  texts: string[],
  ctx: Context,
): Promise<CommandFnResult> {
  const fl = new FlagView(ctx.flags)
  checkOperands(ctx, texts)
  const flags = parseFlags(fl, ctx.env, ctx.signal)
  const repo = await opened(ctx, fl)
  const base = parseDiffFlags(
    fl,
    true,
    'dense-combined',
    true,
    await renamesEnabled(repo),
    await configBool(repo, 'core.quotepath', true),
  )
  const [words, pathspecs] = await walkOperands(ctx, fl, repo, texts)
  const [mailmap, mapped, decorate] = await displayed(repo, fl, flags.pretty)
  const parsed = { ...flags, mailmap, useMailmap: mapped, decorate, pathspecs }
  const diff = { ...base, pathspecs }
  const ends = await walkEnds(repo, words, UNSORTED)
  if (ends.noWalk === null) return logged(repo, ends, parsed, diff)
  const objects = await unwarned(repo, () => namedObjects(repo, words))
  const decor = await decorations(repo, parsed.decorate)
  const [rows, spans] = await commitDeltas(repo, await select(repo, ends, parsed, diff), diff)
  const draw = (shown: Delta[]): Promise<ByteSource> =>
    render(repo, objects, parsed, diff, commitShown(shown, spans), decor)
  return [null, new IOResult({ rows: { items: rows, render: draw } })]
}

async function twoTrees(
  repo: Repo,
  first: string,
  second: string,
  recursive: boolean,
  pathspecs: readonly PathPattern[],
): Promise<Side> {
  const [left, right] = [await treeId(repo, first), await treeId(repo, second)]
  if (recursive) return changedEntries(repo, left, right, pathspecs)
  return [
    await entries(repo, left, recursive, pathspecs),
    await entries(repo, right, recursive, pathspecs),
  ]
}

/**
 * The other tree-ish a line names, and the paths that follow it: the word after
 * the first is a tree-ish if it resolves, and a path when it does not but
 * exists; anything else names nothing.
 */
async function secondTree(
  fl: FlagView,
  repo: Repo,
  words: readonly string[],
): Promise<[string | null, readonly string[]]> {
  const word = words[0]
  if (word === undefined) return [null, []]
  try {
    await resolveObject(repo, word)
  } catch (err) {
    if (!(err instanceof GitError)) throw err
    const where = namedFile(repo.location, startPoint(fl).virtual, word)
    if (wildcard(word) || (await exists(repo.vfs, where))) return [null, words]
    throw new AmbiguousArgumentError(word)
  }
  return [word, words.slice(1)]
}

/** Compare a commit with its parents, or two trees. */
export async function diffTree(
  _client: ConfigClient,
  _paths: PathSpec[],
  texts: string[],
  ctx: Context,
): Promise<CommandFnResult> {
  const fl = new FlagView(ctx.flags)
  const [revisions, paths] = splitMarked(texts, ctx.argv ?? [])
  const first = revisions[0]
  if (optionOperand(ctx, texts, loneHelp(ctx, texts)) !== null || first === undefined) {
    throw new UsageError('', verbUsage(ctx))
  }
  const repo = await opened(ctx, fl)
  const parsed = parseDiffFlags(
    fl,
    false,
    'off',
    false,
    false,
    await configBool(repo, 'core.quotepath', true),
  )
  const [second, spare] = await secondTree(fl, repo, revisions.slice(1))
  const folder = pathBase(repo.location)
  const pathspecs = pathspecPatterns(repo.location, folder, [...spare, ...paths])
  const recursive = fl.asBool('r') || parsed.patch
  if (second !== null) {
    const pair = await twoTrees(repo, first, second, recursive, pathspecs)
    return compared(repo, parsed, pair, fl)
  }
  const found = await resolveObject(repo, first)
  if (found.type === 'tree') {
    return [
      null,
      new IOResult({
        stderr: encodeText(`error: object ${found.oid} is a tree, not a commit\n`),
      }),
    ]
  }
  const commit = await commitFacts(repo, await resolveCommit(repo, first))
  const flags = { ...parsed, pathspecs }
  const sides = await commitSides(repo, commit, flags, recursive, fl.asBool('root'))
  const quiet = fl.asBool('quiet')
  const report = quiet || fl.asBool('exit_code')
  const header = fl.asBool('no_commit_id') ? '' : commit.oid + '\n'
  const render = async (shown: Delta[]): Promise<ByteSource> => {
    const [bodies, changed] = await commitResult(
      repo,
      new Abbreviator(repo),
      commit,
      flags,
      shownSides(shown, sides.length),
      report,
      quiet,
    )
    let out = ''
    for (const body of bodies) if (body !== null) out += header + body
    if (changed) io.exitCode = 1
    return encodeText(out)
  }
  const io = new IOResult({ rows: { items: deltas(repo.location, sides), render } })
  return [null, io]
}

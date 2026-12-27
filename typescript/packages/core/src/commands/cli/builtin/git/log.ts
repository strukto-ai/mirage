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
import { IOResult, type ByteSource } from '../../../../io/types.ts'
import type { PathSpec } from '../../../../types.ts'
import type { CommandFnResult, Context } from '../../../config.ts'
import { FlagView } from '../../../spec/flag_view.ts'
import {
  COMBINED_MODE,
  commitDeltas,
  commitEntry,
  commitOutput,
  commitShown,
  type DiffFlags,
  isCombined,
  parseDiffFlags,
  readDiffFlags,
  separatorLine,
} from './diff_output.ts'
import {
  abbreviatedIds,
  type CommitFacts,
  commitHeader,
  type Cut,
  type Decorations,
  FULL_SHA,
  presetBlock,
  type ReflogEntry,
  renderTemplate,
} from './format.ts'
import { CommitGraph } from './graph.ts'
import { UnrecognizedArgumentError } from './errors.ts'
import {
  bareOption,
  displayed,
  decorations,
  inPrintOrder,
  parseFlags,
  walkEnds,
  walkOperands,
  walked,
  type LogFlags,
  type Walk,
  type WalkEnds,
} from './history.ts'
import { Abbreviator, type Repo } from './repo.ts'
import { opened } from './session.ts'
import type { Delta, Side } from './rows.ts'
import { checkOperands } from './util.ts'
import { RIGHT_MARK, TEMPLATE_KINDS, TERMINATED_KINDS } from './constants.ts'
import { Decoration } from './types.ts'
import { encodeText } from '../../../../shell/bytes.ts'

/**
 * The text a log invocation prints for its selected commits.
 *
 * `format:` separates entries with a newline and ends without one, and an
 * entry that renders empty still claims its separator, so `--pretty=format:`
 * prints one newline per commit past the first; a block preset separates its
 * entries the same way. `tformat:` (and any bare `%` string) and oneline
 * terminate every entry instead. Pinned against git 2.37 and 2.54.
 */
function rendered(
  commits: readonly CommitFacts[],
  flags: LogFlags,
  width: number,
  cut: Cut,
  decor: Decorations | null,
  walk: Walk,
  terminator: string,
  moves: readonly ReflogEntry[],
): string {
  const terminated = TERMINATED_KINDS.includes(flags.pretty.kind)
  return commits
    .map((commit, at) =>
      commitHeader(
        commit,
        flags,
        width,
        cut,
        decor,
        walk.parents.get(commit.oid) ?? null,
        terminator,
        walk.marks.get(commit.oid) ?? RIGHT_MARK,
        moves[at],
      ),
    )
    .join(terminated ? '' : terminator)
}

/** Keep each NUL-delimited record together, even on renames. */
function* graphRows(body: string, diff: DiffFlags): Generator<string> {
  let start = 0
  let listing = diff.terminator === '\0'
  while (start < body.length) {
    if (listing && !diff.nameOnly && body.startsWith('diff ', start)) listing = false
    let end: number
    if (
      listing &&
      (diff.nameOnly ||
        diff.nameStatus ||
        (diff.raw && body[start] === ':') ||
        (diff.numstat && /[\d-]/.test(body.charAt(start))))
    ) {
      end = body.indexOf('\0', start)
      let paths = 0
      if (!diff.nameOnly) {
        const field = body.slice(start, end)
        if (diff.nameStatus || body[start] === ':') paths = /(?:^| )[RC]\d+$/.test(field) ? 2 : 1
        else if (/^[^\t]+\t[^\t]+\t$/.test(field)) paths = 2
      }
      for (let n = 0; n < paths && end >= 0; n++) end = body.indexOf('\0', end + 1)
    } else end = body[start] === '\0' ? start : body.indexOf('\n', start)
    if (end < 0) {
      yield body.slice(start)
      break
    }
    yield body.slice(start, end + 1)
    start = end + 1
  }
}

/**
 * The text a `--graph` log prints, commit by commit.
 *
 * Every walked commit moves the graph on, printed or not, so a commit the
 * pickaxe passed by leaves a `...` row. A printed commit gets the graph's lines
 * up to its own, then its header, then its text with the next graph line in
 * front of each further line, then whatever lines the graph still owes. The
 * formats that separate entries (medium and its kin, `format:`) put the
 * separator behind a padding line, so the graph never shows a gap; the ones
 * that terminate entries (oneline, `tformat:`) do the same after each entry.
 * A padding line is skipped wherever the text before it ended without a
 * newline, since it would then land on that text's own line.
 *
 * With a diff each block (one per parent under `-m`) is an entry of its own,
 * each naming its parent, and every diff line sits behind a padding line,
 * the one between the message and the diff included. That line is `---` when
 * both a diffstat and a patch follow, and is left out for oneline, except
 * before a combined diff, which git prints from its own path: a merge's
 * combined diff gets the line even when nothing follows it, as does an empty
 * `--summary` outside oneline, and the combined diff's `mode` lines and its
 * `--name-only` or `--name-status` rows go out with no graph in front of them
 * at all (git 2.47.3).
 *
 * @param repo the opened repository
 * @param walk the walked commits and the ones an edge may lead to
 * @param flags the parsed invocation
 * @param decor ref labels per commit, when the format prints any
 * @param diff output options, including the log terminator
 * @param sides each shown commit's comparisons, as the session sees them,
 *   when a diff was asked for
 */
async function graphed(
  repo: Repo,
  walk: Walk,
  flags: LogFlags,
  decor: Decorations | null,
  diff: DiffFlags,
  sides: ReadonlyMap<string, readonly Side[]> | null,
): Promise<string> {
  const width = diff.rawWidth ?? repo.abbrev
  const steps = [...walk.steps, ...walk.boundary.map((commit) => ({ commit, shown: true }))]
  const graph = new CommitGraph(
    (oid) => walk.interesting.has(oid),
    flags.firstParent,
    steps.map((step) => step.commit),
    walk.marks,
    walk.parents.size ? walk.parents : null,
    flags.leftRight,
  )
  const mailmap = flags.useMailmap ? flags.mailmap : []
  const fmt = flags.pretty
  const user = TEMPLATE_KINDS.includes(fmt.kind)
  const terminated = TERMINATED_KINDS.includes(fmt.kind)
  const empty = user && (fmt.template ?? '') === ''
  const length = flags.abbrevCommit ? width : FULL_SHA
  const ids = new Abbreviator(repo)
  const abbreviate = (oid: string) => ids.cut(oid, width)
  const shortened = (oid: string) => ids.cut(oid, length)
  let out = ''
  let shownOne = false
  let missingNewline = false
  for (const { commit, shown } of steps) {
    graph.walk(commit)
    if (!shown) continue
    const merged = flags.abbrevCommit && commit.parents.length > 1
    await ids.learn(
      width < FULL_SHA
        ? [
            ...abbreviatedIds(
              commit,
              fmt,
              flags.abbrevCommit,
              walk.parents.get(commit.oid) ?? null,
            ),
            ...(merged ? commit.parents : []),
          ]
        : [],
    )
    const bodies =
      sides === null ? [] : await commitOutput(repo, ids, commit, diff, sides.get(commit.oid) ?? [])
    const blocks: [string | null, string][] = []
    bodies.forEach((body, index) => {
      if (body !== null)
        blocks.push([bodies.length > 1 ? (commit.parents[index] ?? null) : null, body])
    })
    const differs = blocks.length > 0
    if (!differs) blocks.push([null, ''])
    for (const [parent, body] of blocks) {
      if (shownOne && !terminated) {
        if (!missingNewline && diff.terminator === '\n') out += graph.filler()
        out += diff.terminator
      }
      shownOne = true
      out += graph.leadIn()
      const from = !user && parent !== null ? ` (from ${shortened(parent)})` : ''
      const labels =
        flags.decorate !== Decoration.NONE ? renderTemplate('%d', commit, abbreviate, decor) : ''
      let text: string
      if (fmt.kind === 'oneline') {
        out += `${renderTemplate('%h', commit, shortened, decor)}${from}${labels} `
        text = renderTemplate('%s', commit, shortened, decor)
      } else if (user) {
        text = renderTemplate(
          fmt.template ?? '',
          commit,
          abbreviate,
          decor,
          flags.date,
          flags.mailmap,
          walk.parents.get(commit.oid) ?? null,
          '',
          walk.marks.get(commit.oid) ?? RIGHT_MARK,
        )
      } else {
        const block = presetBlock(
          commit,
          fmt.kind,
          abbreviate,
          flags.date,
          mailmap,
          walk.parents.get(commit.oid) ?? null,
        )
        out += `commit ${shortened(commit.oid)}${from}${labels}\n${graph.nextRow()}`
        text = block.map((line) => `${line}\n`).join('')
      }
      missingNewline = !text.endsWith('\n')
      out += graph.around(text)
      if (terminated && !empty) {
        if (!missingNewline) out += graph.filler()
        out += diff.terminator
      }
      if (!differs) continue
      const combined = isCombined(commit, diff)
      if (body === '' && !(combined || (diff.summary && fmt.kind !== 'oneline'))) continue
      const separator = empty ? '' : separatorLine(commit, fmt.kind, diff)
      if (separator) out += graph.filler() + separator
      const names = combined && (diff.nameOnly || diff.nameStatus)
      for (const line of graphRows(body, diff)) {
        const bare = names || (combined && line.startsWith(COMBINED_MODE))
        out += bare ? line : graph.filler() + line
      }
    }
  }
  return out
}

/** Show commit logs. */
export async function log(
  _client: ConfigClient,
  paths: PathSpec[],
  texts: string[],
  ctx: Context,
): Promise<CommandFnResult> {
  const fl = new FlagView(ctx.flags)
  checkOperands(ctx, texts)
  const flags = parseFlags(fl, ctx.env, ctx.signal)
  const repo = await opened(ctx, fl)
  const [words, pathspecs] = await walkOperands(ctx, fl, repo, texts)
  const bare = bareOption(fl)
  if (bare !== null) throw new UnrecognizedArgumentError(bare)
  const [mailmap, mapped, decorate] = await displayed(repo, fl, flags.pretty)
  const parsed = { ...flags, mailmap, useMailmap: mapped, decorate, pathspecs }
  const diffFlags = await logDiffFlags(repo, fl, parsed)
  return logged(repo, await walkEnds(repo, words), parsed, diffFlags)
}

/** The diff options of a log, which reads the config only for a diff. */
export async function logDiffFlags(repo: Repo, fl: FlagView, parsed: LogFlags): Promise<DiffFlags> {
  let diffFlags = parseDiffFlags(fl, false)
  // The pickaxe searches the diff, renames paired, whether or not any of it is
  // printed, which is how `-S -m` comes to name the parent each printed entry
  // matched against.
  const compares = parsed.pickaxe !== null || printsDiff(diffFlags)
  if (compares || (diffFlags.diffFilter ?? null) !== null)
    diffFlags = await readDiffFlags(repo, fl, false, parsed.firstParent ? 'first-parent' : 'off')
  if (!compares && /^[a-z*]*[a-z][a-z*]*$/.test(fl.asStr('diff_filter', ''))) {
    // Git 2.50 only expands an exclusion-only filter when producing diffs.
    diffFlags = { ...diffFlags, diffFilter: [new Set<string>(), false] }
  }
  return { ...diffFlags, pickaxe: parsed.pickaxe, pathspecs: parsed.pathspecs }
}

/** Whether a log prints anything of a commit's diff. */
export function printsDiff(flags: DiffFlags): boolean {
  return (
    flags.patch ||
    flags.stat ||
    flags.nameOnly ||
    flags.nameStatus ||
    flags.numstat ||
    flags.shortstat ||
    flags.summary ||
    flags.raw
  )
}

/**
 * Walk from where a line says and print the commits, as `log` does and as `show`
 * does with a range.
 *
 * @param repo the opened repository
 * @param ends where the walk starts and stops
 * @param parsed the parsed invocation
 * @param diffFlags the diff options
 */
export async function logged(
  repo: Repo,
  ends: WalkEnds,
  parsed: LogFlags,
  diffFlags: DiffFlags,
): Promise<CommandFnResult> {
  const decor = await decorations(repo, parsed.decorate)
  const walk = await walked(repo, ends, parsed, diffFlags)
  return printed(repo, inPrintOrder(walk, parsed), walk, parsed, diffFlags, decor)
}

/**
 * Print the commits a log settled on, with the diffs it asks for.
 *
 * @param repo the opened repository
 * @param commits the commits, in print order
 * @param walk the walk they come from
 * @param parsed the parsed invocation
 * @param diffFlags the diff options
 * @param decor ref labels when the format asked
 * @param moves the ref's move that named each commit, none for a log of the
 *   history
 */
export async function printed(
  repo: Repo,
  commits: readonly CommitFacts[],
  walk: Walk,
  parsed: LogFlags,
  diffFlags: DiffFlags,
  decor: Decorations | null,
  moves: readonly ReflogEntry[] = [],
): Promise<CommandFnResult> {
  if (parsed.pickaxe === null && !printsDiff(diffFlags)) {
    const width = diffFlags.rawWidth ?? repo.abbrev
    const out = parsed.graph
      ? await graphed(repo, walk, parsed, decor, diffFlags, null)
      : rendered(
          commits,
          parsed,
          width,
          (
            await new Abbreviator(repo).learn(
              (width < FULL_SHA ? commits : []).flatMap((commit) =>
                abbreviatedIds(
                  commit,
                  parsed.pretty,
                  parsed.abbrevCommit,
                  walk.parents.get(commit.oid) ?? null,
                ),
              ),
            )
          ).cut,
          decor,
          walk,
          diffFlags.terminator,
          moves,
        )
    return [out === '' ? null : encodeText(out), new IOResult()]
  }
  const shownCommits = parsed.graph
    ? [...walk.steps.filter((step) => step.shown).map((step) => step.commit), ...walk.boundary]
    : commits
  const [rows, spans] = await commitDeltas(repo, shownCommits, diffFlags)
  // A commit whose summary is empty still gets the blank line under its
  // header, as `show` gives one, though not under oneline (git 2.47.3).
  const summary = diffFlags.summary && !diffFlags.noPatch && parsed.pretty.kind !== 'oneline'
  const render = async (shown: Delta[]): Promise<ByteSource | null> => {
    const sides = commitShown(shown, spans)
    let out: string
    if (parsed.graph) out = await graphed(repo, walk, parsed, decor, diffFlags, sides)
    else {
      const blocks: string[] = []
      const ids = new Abbreviator(repo)
      for (const [at, commit] of commits.entries()) {
        const block = await commitEntry(
          repo,
          ids,
          commit,
          parsed,
          diffFlags,
          sides.get(commit.oid) ?? [],
          decor,
          summary,
          walk.parents.get(commit.oid) ?? null,
          walk.marks.get(commit.oid) ?? RIGHT_MARK,
          moves[at],
        )
        blocks.push(block)
      }
      out = blocks.join(TERMINATED_KINDS.includes(parsed.pretty.kind) ? '' : diffFlags.terminator)
    }
    return out === '' ? null : encodeText(out)
  }
  return [null, new IOResult({ rows: { items: rows, render } })]
}

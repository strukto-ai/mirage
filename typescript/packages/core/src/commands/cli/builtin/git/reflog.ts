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

import { showDate } from './dates.ts'
import { shortenRef } from './ref_fields.ts'
import { readsCommit, type ReflogEntry } from './format.ts'
import { logDiffFlags, printed, printsDiff } from './log.ts'
import { ALL_REFS, loadRefs, otherHeads, readHead, REFS_DIR, validRefName } from './refs.ts'
import { compareCodePoints } from '../../../../utils/sort.ts'
import { entryName } from '../../../../utils/remnants.ts'
import {
  bareOption,
  DO_WALK,
  decorations,
  displayed,
  type LogFlags,
  parseFlags,
  reflogSteps,
  walkOperands,
} from './history.ts'
import { BadRevisionError, UnrecognizedArgumentError, UnresolvedRevisionError } from './errors.ts'
import type { ConfigClient } from '../../../../core/api/base.ts'
import { configValues, type Repo } from './repo.ts'
import type { PathSpec } from '../../../../types.ts'
import type { CommandFnResult, Context } from '../../../config.ts'
import { FlagView } from '../../../spec/flag_view.ts'
import { COMMIT, expandSelector, resolveObject, unwrapped } from './revparse.ts'
import { opened } from './session.ts'
import { checkOperands, maybeBool } from './util.ts'
import { readNames, readOptional, writeFile } from './io.ts'

import { HEAD, LOGS_DIR } from './constants.ts'
import type { DateMode, RepoLocation } from './types.ts'
import type { Files } from '../../../../workspace/files.ts'
import { decodeText, encodeText } from '../../../../shell/bytes.ts'

const HEAD_LOG = 'logs/HEAD'
// A revision that starts a ref's log at one of its entries, and a line of a log
// up to its message: the id before and after, who, and when.
const STARTED = /^([^~^]*)@\{([0-9]+)\}(?:[~^].*)?$/
const RECORD = /^\S+ (\S+) (.*?) ?([0-9]+) ([+-])([0-9]{2})([0-9]{2})$/
export const ZERO = '0'.repeat(40)
// What a move of HEAD or a new branch records in the reflog. There is no
// committer there, only a ref moving, so the stated identity commit uses is
// reused.
export const IDENTITY = 'mirage <mirage@localhost>'

/**
 * One reflog line, in git's own format.
 *
 * `<old> <new> <identity> <epoch> <offset>\t<message>`, with the old id all
 * zeroes when there was nothing there before. The tab is load-bearing: it is
 * what separates the fixed fields from a message that may itself contain spaces.
 * An empty message leaves the tab out, as git does.
 *
 * @param before the id the ref held, zeroes when it held none
 * @param after the id it now holds
 * @param who the identity, `Name <email>`
 * @param when epoch seconds
 * @param message what happened, e.g. `commit: add delta`
 */
export function entry(
  before: string,
  after: string,
  who: string,
  when: number,
  message: string,
): Uint8Array {
  const tail = message === '' ? '' : `\t${message}`
  return encodeText(`${before} ${after} ${who} ${String(when)} +0000${tail}\n`)
}

/**
 * Add one line to a reflog, creating it if it is not there.
 *
 * Read-modify-write rather than an append op, because not every backend offers
 * one and a reflog is small. Losing the history here would only cost the `@{n}`
 * syntax, but `git branch` reads it to say where a detached HEAD detached from,
 * so an absent log makes a perfectly good checkout read as `(no branch)`.
 */
export async function append(
  vfs: Files,
  gitdir: PathSpec,
  path: string,
  line: Uint8Array,
): Promise<void> {
  const target = gitdir.join(path)
  const existing = (await readOptional(vfs, target)) ?? new Uint8Array(0)
  const merged = new Uint8Array(existing.length + line.length)
  merged.set(existing)
  merged.set(line, existing.length)
  await writeFile(vfs, target, merged)
}

const LOGGED_PREFIXES = ['refs/heads/', 'refs/remotes/', 'refs/notes/']

/**
 * Whether an update to a ref is logged: always where its log already exists,
 * and otherwise as `core.logAllRefUpdates` says, which defaults to HEAD and the
 * branch, remote and notes refs outside a bare repository, and to nothing in
 * one.
 *
 * @param vfs the session's files
 * @param location the discovered repository
 * @param name the full ref name
 * @param log the path of its log
 */
export async function logged(
  vfs: Files,
  location: RepoLocation,
  name: string,
  log: PathSpec,
): Promise<boolean> {
  if ((await readOptional(vfs, log)) !== null) return true
  const value = (await configValues(vfs, location, 'core.logAllRefUpdates')).at(-1)
  if (value?.toLowerCase() === 'always') return true
  const normal = value === undefined ? location.bare !== true : (maybeBool(value) ?? false)
  return normal && (name === HEAD || LOGGED_PREFIXES.some((prefix) => name.startsWith(prefix)))
}

/**
 * Record one move of HEAD, and of the branch it is on.
 *
 * git writes both logs on every update: `logs/HEAD` always, and the branch's own
 * log when HEAD is attached to one. Both carry the same line. HEAD's log belongs
 * to the checkout and a branch's to the repository, so a linked worktree splits
 * them the way git does.
 *
 * @param vfs the session's files
 * @param gitdir this checkout's git directory, which owns HEAD's log
 * @param commondir the shared git directory, which owns the branches' logs
 * @param ref the branch ref that also moved, null when HEAD is detached
 * @param before the id HEAD held, null when it held none
 * @param after the id it now holds
 * @param who the identity to record
 * @param when epoch seconds
 * @param message what happened
 */
export async function record(
  vfs: Files,
  gitdir: PathSpec,
  commondir: PathSpec,
  ref: string | null,
  before: string | null,
  after: string,
  who: string,
  when: number,
  message: string,
): Promise<void> {
  const line = entry(before ?? ZERO, after, who, when, message)
  await append(vfs, gitdir, HEAD_LOG, line)
  if (ref !== null) await append(vfs, commondir, `${LOGS_DIR}/${ref}`, line)
}

/** A ref's reflog, from the git directory that owns it. */
async function logOf(vfs: Files, location: RepoLocation, ref: string): Promise<Uint8Array | null> {
  const root = ref === HEAD ? location.gitdir : location.commondir
  return readOptional(vfs, root.join(LOGS_DIR, ref))
}

/**
 * The log a reflog walk reads, and the name its rows print.
 *
 * As git looks a reflog up: the name as typed, then under `refs/` and
 * `refs/heads/`, keep the spelling; only a log found by the
 * full rev-parse rules (a tag, a remote) is printed by its full name (git
 * 2.47.3 and 2.50.1).
 */
export async function namedLog(
  vfs: Files,
  location: RepoLocation,
  revision: string,
): Promise<[string, Uint8Array | null]> {
  for (const ref of [revision, `refs/${revision}`, `refs/heads/${revision}`]) {
    const data = await logOf(vfs, location, ref)
    if (data?.length) return [revision, data]
  }
  for (const ref of [
    `refs/tags/${revision}`,
    `refs/remotes/${revision}`,
    `refs/remotes/${revision}/HEAD`,
  ]) {
    const data = await logOf(vfs, location, ref)
    if (data?.length) return [ref, data]
  }
  return [revision, null]
}

/**
 * The ref whose log a revision names, empty for the current branch, and the entry
 * `@{n}` starts it at; null for one that names no commit.
 *
 * @throws BadRevisionError when it names nothing
 */
async function logStart(repo: Repo, revision: string): Promise<[string, number | null] | null> {
  try {
    const obj = await resolveObject(repo, revision)
    if (revision.includes(':') || (await unwrapped(repo, obj, revision)).type !== COMMIT)
      return null
    const selector = STARTED.exec(revision)
    const ref = await expandSelector(repo, selector?.[1] ?? revision, revision)
    return [ref, selector === null ? null : Number(selector[2])]
  } catch (err) {
    if (err instanceof UnresolvedRevisionError) throw new BadRevisionError(revision)
    throw err
  }
}

/**
 * A log's moves, newest first.
 *
 * @param name the ref as the line names it
 * @param short its name shortened
 * @param data the log, oldest move first
 * @param start the first move to give, counting from the newest
 * @param date how a move is told by its date, null to tell it by its number
 */
function entries(
  name: string,
  short: string,
  data: Uint8Array | null,
  start: number,
  date: DateMode | null,
): ReflogEntry[] {
  const rows = decodeText(data ?? new Uint8Array())
    .split('\n')
    .filter(Boolean)
    .reverse()
  const found: ReflogEntry[] = []
  for (const [index, row] of rows.entries()) {
    const tab = row.indexOf('\t')
    const record = RECORD.exec(tab === -1 ? row : row.slice(0, tab))
    if (index < start || record === null) continue
    const [, oid = '', who = '', seconds, sign, hours, minutes] = record
    const offset = (Number(hours) * 60 + Number(minutes)) * (sign === '-' ? -1 : 1)
    const when = Number(seconds)
    const at = date === null ? String(index) : showDate(when, offset, date)
    found.push({
      oid,
      when,
      who,
      message: tab === -1 ? '' : row.slice(tab + 1),
      selector: `${name}@{${at}}`,
      short: `${short}@{${at}}`,
    })
  }
  return found
}

/** Every log under a folder, by the full name of its ref. */
async function everyLog(
  vfs: Files,
  folder: PathSpec,
  prefix: string,
): Promise<[string, Uint8Array][]> {
  const logs: [string, Uint8Array][] = []
  for (const found of await readNames(vfs, folder)) {
    const name = entryName(found)
    const data = await readOptional(vfs, folder.join(name))
    if (data !== null) logs.push([`${prefix}/${name}`, data])
    else
      for (const log of await everyLog(vfs, folder.join(name), `${prefix}/${name}`)) logs.push(log)
  }
  return logs
}

/** Several refs' moves as one list, the newest first, whichever ref it is of. */
function merged(logs: ReflogEntry[][]): ReflogEntry[] {
  const out: ReflogEntry[] = []
  const at = logs.map(() => 0)
  for (;;) {
    let next: ReflogEntry | undefined
    let from = -1
    for (const [i, log] of logs.entries()) {
      const head = log[at[i] ?? 0]
      if (head !== undefined && (next === undefined || head.when > next.when)) {
        next = head
        from = i
      }
    }
    if (next === undefined) return out
    out.push(next)
    at[from] = (at[from] ?? 0) + 1
  }
}

/**
 * Print where refs have pointed, as `log` prints history: the newest move first,
 * whichever ref it is of. `--date` tells a move by its date, unless the line
 * starts the log at `@{n}` (git 2.50.1). Mirrors Python's `shown_reflogs`.
 *
 * @param fl parsed flags
 * @param repo the opened repository
 * @param words the refs, `--all` for every one
 * @param parsed the parsed invocation
 */
export async function shownReflogs(
  fl: FlagView,
  repo: Repo,
  words: readonly string[],
  parsed: LogFlags,
): Promise<CommandFnResult> {
  const { vfs, location } = repo
  const dated = fl.raw('date') === undefined ? null : parsed.date
  const refs = await loadRefs(vfs, location.gitdir, location.commondir)
  const known = new Set(refs.keys())
  const logs: ReflogEntry[][] = []
  for (const word of words) {
    const found: [string, Uint8Array | null][] = []
    let start: number | null = null
    if (word === ALL_REFS) {
      const folder = location.commondir.join(LOGS_DIR, REFS_DIR)
      const every = await everyLog(vfs, folder, REFS_DIR)
      found.push(...every.sort(([a], [b]) => compareCodePoints(a, b)))
      found.push([HEAD, await logOf(vfs, location, HEAD)])
      for (const [name, gitdir] of await otherHeads(vfs, location, refs))
        found.push([name, await readOptional(vfs, gitdir.join(LOGS_DIR, HEAD))])
    } else {
      const named = await logStart(repo, word)
      if (named === null) continue
      start = named[1]
      const ref = named[0] || ((await readHead(vfs, location.gitdir)).ref ?? HEAD)
      if (validRefName(ref)) found.push(await namedLog(vfs, location, ref))
    }
    for (const [name, data] of found) {
      const short = name.startsWith('refs/') ? shortenRef(name, known) : name
      logs.push(entries(name, short, data, start ?? 0, start === null ? dated : null))
    }
  }
  const diff = await logDiffFlags(repo, fl, parsed)
  const whole = readsCommit(parsed.pretty) || printsDiff(diff)
  const steps = await reflogSteps(repo, merged(logs), parsed, diff, whole)
  return printed(
    repo,
    steps.map(([commit]) => commit),
    {
      steps: [],
      interesting: new Set(),
      boundary: [],
      parents: new Map(),
      marks: new Map(),
      left: new Set(),
    },
    parsed,
    diff,
    await decorations(repo, parsed.decorate),
    steps.map(([, move]) => move),
  )
}

/**
 * Show where HEAD or other refs have pointed, newest first: `log` over a ref's own
 * history, one abbreviated line a move by default.
 */
export async function reflog(
  _client: ConfigClient,
  paths: PathSpec[],
  texts: string[],
  ctx: Context,
): Promise<CommandFnResult> {
  const fl = new FlagView(ctx.flags)
  texts = texts[0] === 'show' ? texts.slice(1) : texts
  checkOperands(ctx, texts)
  const flags = parseFlags(fl, ctx.env, ctx.signal)
  const repo = await opened(ctx, fl)
  const [words, pathspecs] = await walkOperands(ctx, fl, repo, texts)
  const bare = bareOption(fl)
  if (bare !== null) throw new UnrecognizedArgumentError(bare)
  const [mailmap, useMailmap, decorate] = await displayed(repo, fl, flags.pretty)
  const widths = fl.occurrences('abbrev_commit', 'no_abbrev_commit', 'oneline')
  const formats = fl.occurrences('oneline', 'pretty', 'format')
  // A log is no walk, whatever its count says.
  const names = words.filter((word) => word !== DO_WALK)
  return shownReflogs(fl, repo, names.length ? names : [HEAD], {
    ...flags,
    pathspecs,
    mailmap,
    useMailmap,
    decorate,
    abbrevCommit: flags.abbrevCommit || !(widths.length || flags.pretty.kind === 'raw'),
    pretty: formats.length ? flags.pretty : { kind: 'oneline', template: null },
  })
}

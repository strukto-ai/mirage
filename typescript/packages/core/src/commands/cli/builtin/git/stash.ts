import type { NOOPAccessor } from '../../../../accessor/base.ts'
import { IOResult } from '../../../../io/types.ts'
import type { PathSpec } from '../../../../types.ts'
import type { CommandFnResult, Context } from '../../../config.ts'
import { FlagView } from '../../../spec/flag_view.ts'
import { CommandSpec } from '../../../spec/types.ts'
import { HELP_SWITCH, gitUsage } from '../../refusal.ts'
import { HEAD } from './constants.ts'
import { diff } from './diff.ts'
import {
  FATAL_EXIT,
  AmbiguousArgumentError,
  BadRevisionError,
  GitError,
  InvalidRevisionNameError,
  PathNotAtStageError,
  PathNotInIndexError,
  PathNotInRevisionError,
  UnrecognizedArgumentError,
  UsageError,
} from './errors.ts'
import { readOptional } from './io.ts'
import { shortenRef } from './ref_fields.ts'
import { namedLog } from './reflog.ts'
import { loadRefs, readHead, validRefName } from './refs.ts'
import { readCommit, type Repo } from './repo.ts'
import { opened } from './session.ts'
import { COMMIT, expandSelector, resolveCommit, resolveObject, unwrapped } from './revparse.ts'
import { splitMarked } from './util.ts'

function stashError(message: string): CommandFnResult {
  return [
    null,
    new IOResult({ exitCode: FATAL_EXIT, stderr: new TextEncoder().encode(message + '\n') }),
  ]
}

/** Handle short help before stash passes options to log or diff. */
function stashWords(ctx: Context, texts: string[]): [string[], string[]] {
  const [leading, paths] = splitMarked(texts, ctx.argv ?? [])
  if (leading.includes(HELP_SWITCH)) {
    const spec = ctx.spec ?? new CommandSpec()
    throw new UsageError(gitUsage(`stash ${spec.name}`, spec), '')
  }
  return [leading, paths]
}

/** Pair each displayed selector with the time of its reflog update. */
function listing(name: string, data: Uint8Array | null, start = 0): [number, string][] {
  const rows = new TextDecoder()
    .decode(data ?? new Uint8Array())
    .split('\n')
    .filter(Boolean)
  const entries: [number, string][] = []
  for (const [i, row] of rows.entries()) {
    const index = rows.length - 1 - i
    if (index < start) break
    const tab = row.indexOf('\t')
    const match = / ([0-9]+) [+-][0-9]{4}$/.exec(tab < 0 ? row : row.slice(0, tab))
    const message = tab < 0 ? '' : row.slice(tab + 1)
    entries.push([Number(match?.[1] ?? 0), `${name}@{${String(index)}}: ${message}\n`])
  }
  return entries
}

/** Validate the object, then keep the ref and offset for a reflog walk. */
async function listingRef(repo: Repo, revision: string): Promise<[string, number] | null> {
  try {
    const obj = await resolveObject(repo, revision)
    if (revision.includes(':') || (await unwrapped(repo, obj, revision)).type !== COMMIT)
      return null
    const selector = /^([^~^]*)@\{([0-9]+)\}(?:[~^].*)?$/.exec(revision)
    const stem = selector?.[1] ?? revision
    const ref = await expandSelector(repo, stem, revision)
    return [ref, Number(selector?.[2] ?? 0)]
  } catch (error) {
    if (
      error instanceof AmbiguousArgumentError ||
      error instanceof InvalidRevisionNameError ||
      error instanceof PathNotAtStageError ||
      error instanceof PathNotInIndexError ||
      error instanceof PathNotInRevisionError
    )
      throw new BadRevisionError(revision)
    throw error
  }
}

/** Read the same newest-first stash reflog that real Git writes. */
export async function stashList(
  _accessor: NOOPAccessor,
  paths: PathSpec[],
  texts: string[],
  ctx: Context,
): Promise<CommandFnResult> {
  const repo = await opened(ctx, new FlagView(ctx.flags))
  stashWords(ctx, texts)
  const data = await readOptional(repo.vfs, repo.location.commondir.join('logs/refs/stash'))
  const stash = listing('stash', data)
  if (!stash.length) return [new Uint8Array(), new IOResult()]
  const logs: [number, string][][] = []
  for (const revision of texts) {
    if (revision.startsWith('-')) throw new UnrecognizedArgumentError(revision)
    const selected = await listingRef(repo, revision)
    if (selected === null) continue
    const [stem, start] = selected
    const ref = stem || ((await readHead(repo.vfs, repo.location.gitdir)).ref ?? HEAD)
    if (!validRefName(ref)) continue
    const [name, log] = await namedLog(repo.vfs, repo.location, ref)
    if (log?.length) {
      let shown = name
      if (name.startsWith('refs/')) {
        const table = await loadRefs(repo.vfs, repo.location.gitdir, repo.location.commondir)
        shown = shortenRef(name, new Set(table.keys()))
      }
      logs.push(listing(shown, log, start))
    }
  }
  logs.push(stash)
  const lines: string[] = []
  for (;;) {
    let newest: [number, string][] | undefined
    let when = -1
    for (const log of logs) {
      const next = log.at(-1)
      if (next && next[0] > when) {
        when = next[0]
        newest = log
      }
    }
    const row = newest?.pop()
    if (!row) break
    lines.push(row[1])
  }
  return [new TextEncoder().encode(lines.join('')), new IOResult()]
}

/** Compare the saved working tree with the stash's first parent, never current HEAD. */
export async function stashShow(
  accessor: NOOPAccessor,
  paths: PathSpec[],
  texts: string[],
  ctx: Context,
): Promise<CommandFnResult> {
  const repo = await opened(ctx, new FlagView(ctx.flags))
  const [leading, marked] = stashWords(ctx, texts)
  const revisions = texts.filter((word) => !word.startsWith('-'))
  if (revisions.length > 1) {
    const names = revisions.map((word) => `'${word}'`).join(' ')
    return stashError(`Too many revisions specified: ${names}`)
  }
  let selector = revisions[0] ?? 'stash@{0}'
  if (/^[0-9]+$/.test(selector)) selector = `refs/stash@{${selector}}`
  const match = /^((?:refs\/)?stash)@\{([0-9]+)\}$/.exec(selector)
  if (match !== null) {
    const data = await readOptional(repo.vfs, repo.location.commondir.join('logs/refs/stash'))
    const rows = new TextDecoder()
      .decode(data ?? new Uint8Array())
      .split('\n')
      .filter(Boolean)
      .reverse()
    const index = Number(match[2])
    if (rows.length === 0) {
      return stashError(
        revisions.length
          ? `error: ${selector} is not a valid reference`
          : 'No stash entries found.',
      )
    }
    if (index >= rows.length)
      throw new GitError(`log for '${String(match[1])}' only has ${String(rows.length)} entries`)
    const selected = rows[index]?.split(' ')[1]
    if (selected === undefined) throw new GitError('invalid stash reflog')
    selector = selected
  }
  let oid: string
  try {
    oid = await resolveCommit(repo, selector)
  } catch (error) {
    if (!(error instanceof AmbiguousArgumentError)) throw error
    return stashError(`error: ${selector} is not a valid reference`)
  }
  const commit = await readCommit(repo, oid)
  const parent = commit.parent[0]
  if (parent === undefined || commit.parent.length < 2)
    throw new GitError(`'${selector}' is not a stash-like commit`)
  if (leading.some((word) => word.startsWith('-')))
    throw new UsageError('', gitUsage('stash show', ctx.spec ?? new CommandSpec()))
  const flags = { ...ctx.flags }
  const view = new FlagView(flags)
  if (
    !['patch', 'name_only', 'name_status', 'stat', 'numstat', 'shortstat', 'summary', 'raw'].some(
      (name) => view.asBool(name),
    )
  )
    flags.stat = true
  const patterns = marked.filter((word) => word.startsWith('-'))
  const argv = ctx.argv ?? []
  return await diff(accessor, paths, [parent, oid, ...patterns], {
    ...ctx,
    flags,
    argv: marked.length ? [...argv.slice(0, -marked.length), ...patterns] : argv,
  })
}

import type { NOOPAccessor } from '../../../../accessor/base.ts'
import { IOResult } from '../../../../io/types.ts'
import type { PathSpec } from '../../../../types.ts'
import type { CommandFnResult, Context } from '../../../config.ts'
import { FlagView } from '../../../spec/flag_view.ts'
import { CommandSpec } from '../../../spec/types.ts'
import { HELP_SWITCH, gitUsage } from '../../refusal.ts'
import { diff } from './diff.ts'
import {
  FATAL_EXIT,
  AmbiguousArgumentError,
  BadRevisionError,
  GitError,
  UnrecognizedArgumentError,
  UsageError,
} from './errors.ts'
import { readOptional } from './io.ts'
import { readCommit } from './repo.ts'
import { opened } from './session.ts'
import { resolveCommit } from './revparse.ts'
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
  const rows = new TextDecoder()
    .decode(data ?? new Uint8Array())
    .split('\n')
    .filter(Boolean)
    .reverse()
  if (rows.length && texts[0] !== undefined) {
    if (texts[0].startsWith('-')) throw new UnrecognizedArgumentError(texts[0])
    throw new BadRevisionError(texts[0])
  }
  const text = rows
    .map((row, index) => `stash@{${String(index)}}: ${row.slice(row.indexOf('\t') + 1)}\n`)
    .join('')
  return [new TextEncoder().encode(text), new IOResult()]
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

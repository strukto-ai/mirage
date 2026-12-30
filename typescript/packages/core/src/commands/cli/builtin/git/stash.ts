import { bareOption, displayed, parseFlags } from './history.ts'
import type { LogFormat } from './types.ts'
import type { ConfigClient } from '../../../../core/api/base.ts'
import { IOResult } from '../../../../io/types.ts'
import type { PathSpec } from '../../../../types.ts'
import type { CommandFnResult, Context } from '../../../types.ts'
import { FlagView, specFlagNames } from '../../../spec/flag_view.ts'
import { CommandSpec } from '../../../spec/types.ts'
import { gitUsage } from '../../refusal.ts'
import { diff } from './diff.ts'
import {
  AmbiguousArgumentError,
  FATAL_EXIT,
  GitError,
  UnrecognizedArgumentError,
  UsageError,
} from './errors.ts'
import { readOptional } from './io.ts'
import { shownReflogs } from './reflog.ts'

import { readCommit } from './repo.ts'
import { opened } from './session.ts'
import { resolveCommit } from './revparse.ts'
import { splitMarked } from './util.ts'
import { decodeText, encodeText } from '../../../../shell/bytes.ts'
import { HELP_SWITCH } from '../../constants.ts'

const STASH_REF = 'refs/stash'
const STASH_LOG = 'logs/refs/stash'
const LISTED: LogFormat = { kind: 'tformat', template: '%gd: %gs' }

function stashError(message: string): CommandFnResult {
  return [null, new IOResult({ exitCode: FATAL_EXIT, stderr: encodeText(message + '\n') })]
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
  _client: ConfigClient,
  paths: PathSpec[],
  texts: string[],
  ctx: Context,
): Promise<CommandFnResult> {
  const fl = new FlagView(ctx.flags)
  const repo = await opened(ctx, fl, true)
  stashWords(ctx, texts)
  const flags = parseFlags(fl, ctx.env, ctx.signal)
  const data = await readOptional(repo.vfs, repo.location.commondir.join(STASH_LOG))
  if (!data?.length) return [new Uint8Array(), new IOResult()]
  for (const revision of texts)
    if (revision.startsWith('-')) throw new UnrecognizedArgumentError(revision)
  const bare = bareOption(fl)
  if (bare !== null) throw new UnrecognizedArgumentError(bare)
  const [mailmap, useMailmap, decorate] = await displayed(repo, fl, flags.pretty)
  const formats = fl.occurrences('oneline', 'pretty', 'format')
  // git runs this log from the top of the work tree.
  const top = { ...repo, location: { ...repo.location, prefix: '' } }
  return shownReflogs(fl, top, [...texts, STASH_REF], {
    ...flags,
    mailmap,
    useMailmap,
    decorate,
    firstParent: true,
    pretty: formats.length ? flags.pretty : LISTED,
  })
}

/** Compare the saved working tree with the stash's first parent, never current HEAD. */
export async function stashShow(
  client: ConfigClient,
  paths: PathSpec[],
  texts: string[],
  ctx: Context,
): Promise<CommandFnResult> {
  const repo = await opened(ctx, new FlagView(ctx.flags), true)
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
    const data = await readOptional(repo.vfs, repo.location.commondir.join(STASH_LOG))
    const rows = decodeText(data ?? new Uint8Array())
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
  // Any option asks for a patch, unless it asks for another format.
  const options = specFlagNames(ctx.spec ?? new CommandSpec())
  const plain = new FlagView(ctx.flags).occurrences(...options).length === 0
  const flags = plain ? { ...ctx.flags, stat: true } : ctx.flags
  const patterns = marked.filter((word) => word.startsWith('-'))
  const argv = ctx.argv ?? []
  return await diff(client, paths, [parent, oid, ...patterns], {
    ...ctx,
    flags,
    argv: marked.length ? [...argv.slice(0, -marked.length), ...patterns] : argv,
  })
}

import type { ConfigClient } from '../../../../core/api/base.ts'
import { loadMailmap, mappedIdentity } from './mailmap.ts'
import { IOResult } from '../../../../io/types.ts'
import { compareCodePoints } from '../../../../utils/sort.ts'
import type { PathSpec } from '../../../../types.ts'
import type { CommandFnResult, Context } from '../../../config.ts'
import { FlagView } from '../../../spec/flag_view.ts'
import { ShortlogOptionError } from './errors.ts'
import { subject } from './format.ts'
import { parseFlags, select, walkEnds, walkOperands } from './history.ts'
import { opened } from './session.ts'
import { optionOperand, verbUsage } from './util.ts'
import { encodeText } from '../../../../shell/bytes.ts'

/** Summarize repository history by author. */
export async function shortlog(
  _client: ConfigClient,
  paths: PathSpec[],
  texts: string[],
  ctx: Context,
): Promise<CommandFnResult> {
  const fl = new FlagView(ctx.flags)
  const word = optionOperand(ctx, texts)
  if (word !== null) throw new ShortlogOptionError(word, verbUsage(ctx))
  const repo = await opened(ctx, fl)
  const mailmap = await loadMailmap(repo.vfs, repo.location)
  const [revisions, pathspecs, dashed] = await walkOperands(ctx, fl, repo, texts)
  const flags = { ...parseFlags(fl, null, ctx.signal), pathspecs }
  const ends = await walkEnds(repo, revisions.length ? revisions : ['HEAD'], dashed)
  const [starts, hidden, left] = ends
  const groups = new Map<string, string[]>()
  const selected = await select(repo, starts, flags, hidden, undefined, left)
  for (const commit of selected.reverse()) {
    const identity = mappedIdentity(`${commit.authorName} <${commit.authorEmail}>`, mailmap)
    const name = fl.asBool('email') ? identity : identity.slice(0, identity.lastIndexOf(' <'))
    const messages = groups.get(name) ?? []
    messages.push(subject(commit))
    groups.set(name, messages)
  }
  const entries = [...groups].sort(
    ([a, x], [b, y]) =>
      (fl.asBool('numbered') ? y.length - x.length : 0) || compareCodePoints(a, b),
  )
  const text = entries
    .map(([name, messages]) =>
      fl.asBool('summary')
        ? `${String(messages.length).padStart(6)}\t${name}\n`
        : `${name} (${String(messages.length)}):\n` +
          messages.map((message) => `      ${message}\n`).join('') +
          '\n',
    )
    .join('')
  return [encodeText(text), new IOResult()]
}

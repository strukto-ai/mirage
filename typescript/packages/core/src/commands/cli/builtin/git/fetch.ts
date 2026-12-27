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
import { IOResult } from '../../../../io/types.ts'
import type { PathSpec } from '../../../../types.ts'
import { systemNow } from '../../../../utils/clock.ts'
import { SYSTEM_IDS, type IdSource } from '../../../../utils/ids.ts'
import { compareCodePoints } from '../../../../utils/sort.ts'
import type { CommandFnResult, Context } from '../../../config.ts'
import { FlagView } from '../../../spec/flag_view.ts'
import { FetchHeadReadOnlyError, GitError, MissingRepositoryError } from './errors.ts'
import { configLines } from './fs.ts'
import { peelToCommit, resolvedRefs } from './history.ts'
import { globalSources } from './config.ts'
import { writeFile } from './io.ts'
import { append, entry, IDENTITY, ZERO } from './reflog.ts'
import {
  BRANCH_PREFIX,
  deleteRef,
  loadRefs,
  mapped,
  parseRefspec,
  readHead,
  REMOTE_PREFIX,
  SYMREF_PREFIX,
  TAG_PREFIX,
  validRefName,
  writeRef,
} from './refs.ts'
import { storePack } from './pack.ts'
import {
  configValues,
  Abbreviator,
  addShallow,
  readCommit,
  objectType,
  openRepo,
  type Repo,
  configBool,
} from './repo.ts'
import { refsNamed } from './revparse.ts'
import { opened } from './session.ts'
import {
  checkDepth,
  displayUrl,
  extraHeaders,
  openTransport,
  transportDepth,
  type Advertisement,
  type Transport,
} from './transport.ts'
import type { ReadOnlyRefusal, Refspec } from './types.ts'
import { checkSwitches, columns, startPoint } from './util.ts'
import { decodeText, encodeText } from '../../../../shell/bytes.ts'

const FETCH_HEAD = 'FETCH_HEAD'
const ALL_TAGS = 'refs/tags/*:refs/tags/*'
const TERM_COLUMNS = 80
const REFCOL_MIN = 10
// What a summary row spends beside its two ref names when the ref column
// is sized, counted off the row summaryLines writes: ` * ` (3), the
// summary column at the default abbrev of 7 (2 * 7 + 3) and the space
// after it make the 21 columns before the remote, and ` -> ` the 4 before
// the local. The sizing keeps that default whatever the repository's
// abbrev is: measured on git 2.47.3, a 23-character branch widens the
// column at core.abbrev=12 as well, and a 24-character one at neither.
const ROW_LEAD = ' * '.length + 2 * 7 + 3 + ' '.length
const ROW_ARROW = ' -> '.length
export const UNREACHABLE =
  'fatal: Could not read from remote repository.\n\n' +
  'Please make sure you have the correct access rights\n' +
  'and the repository exists.'
const NO_REMOTE =
  'No remote repository specified.  Please, specify either a URL or a\n' +
  'remote name from which new revisions should be fetched.'

/** One remote ref a fetch takes, and where it lands. */
export function wanted(
  remote: string,
  oid: string,
  local: string | null,
  force = false,
  merge = false,
  listed = true,
) {
  return { remote, oid, local, force, merge, listed }
}

/** One line of git's fetch summary. */
export function row(
  code: string,
  summary: string,
  remote: string,
  local: string,
  error = '',
  counted = false,
) {
  return { code, summary, remote, local, error, counted }
}

/** A ref name the way git's fetch summary shortens it. */
export function prettify(ref: string): string {
  for (const prefix of [BRANCH_PREFIX, TAG_PREFIX, REMOTE_PREFIX])
    if (ref.startsWith(prefix)) return ref.slice(prefix.length)
  return ref
}

/**
 * The `From <url>` block git prints to stderr after a fetch.
 *
 * Pinned against git 2.47.3 and 2.50.1: the summary column is `2 * abbrev + 3`
 * wide and the ref column at least ten, widened by each changed ref whose line
 * still fits 80 columns. A ref is padded by its bytes, so one outside ASCII
 * ends short of the column.
 */
export function summaryLines(
  url: string,
  rows: readonly ReturnType<typeof row>[],
  abbrev: number,
): string {
  if (!rows.length) return ''
  const width = 2 * abbrev + 3
  let refcol = REFCOL_MIN
  for (const line of rows) {
    const remote = columns(line.remote)
    if (line.counted && ROW_LEAD + remote + ROW_ARROW + columns(line.local) < TERM_COLUMNS)
      refcol = Math.max(refcol, remote)
  }
  const lines = [`From ${displayUrl(url)}\n`]
  for (const line of rows) {
    const note = line.error ? `  (${line.error})` : ''
    const gap = ' '.repeat(Math.max(0, refcol - encodeText(line.remote).length))
    lines.push(
      ` ${line.code} ${line.summary.padEnd(width)} ${line.remote}${gap} -> ${line.local}${note}\n`,
    )
  }
  return lines.join('')
}

/** Whether `old` is reachable from `fresh`, a fast-forward. */
async function isAncestor(repo: Repo, old: string, fresh: string): Promise<boolean> {
  const seen = new Set<string>()
  const stack = [fresh]
  for (let oid = stack.pop(); oid !== undefined; oid = stack.pop()) {
    if (oid === old) return true
    if (seen.has(oid)) continue
    seen.add(oid)
    if ((await objectType(repo, oid)) === 'commit')
      for (const item of (await readCommit(repo, oid)).parent) stack.push(item)
  }
  return false
}

/** Whether a repository holds an object. */
async function holds(repo: Repo, oid: string): Promise<boolean> {
  return (await objectType(repo, oid)) !== null
}

/**
 * Fetch what `wants` reaches that is missing, then reopen. The receiver's
 * shallow commits go with the request, so the remote sends what lies past them,
 * and the commits a depth cut are listed in `.git/shallow` before the
 * repository is reopened, so every walk after it stops there. `held` are
 * commits already here that no ref names yet, offered as haves too.
 */
async function receive(
  repo: Repo,
  transport: Transport,
  wants: readonly string[],
  ids: IdSource,
  depth: number | null = null,
  held: readonly string[] = [],
): Promise<Repo> {
  const missing: string[] = []
  for (const want of new Set(wants))
    if (depth !== null || !(await holds(repo, want))) missing.push(want)
  if (!missing.length) return repo
  const refs = await resolvedRefs(repo)
  const tips = new Set([...refs.values(), ...held])
  const fetched = await transport.fetchPack(
    missing,
    [...tips].sort(compareCodePoints),
    tips.size ? (oid) => holds(repo, oid) : () => Promise.resolve(false),
    depth,
    [...repo.shallow].sort(compareCodePoints),
  )
  await storePack(repo.vfs, repo.location.commondir, fetched.pack, ids)
  await addShallow(repo, fetched.shallow, fetched.unshallow)
  return openRepo(repo.vfs, repo.location, repo.ambiguous)
}

/**
 * Drop the refs whose local name git refuses to write.
 *
 * The remote names its refs, so one it advertises as `refs/tags/../../x` would
 * land outside `.git`. git skips such a ref with an error and takes the rest
 * (pinned against git 2.50.1). Returns the refs kept and the errors git prints
 * for the others.
 */
export function ignoreFunny(
  wants: readonly ReturnType<typeof wanted>[],
): [ReturnType<typeof wanted>[], string] {
  const kept: ReturnType<typeof wanted>[] = []
  let notes = ''
  for (const want of wants) {
    if (want.local === null || (want.local.startsWith('refs/') && validRefName(want.local)))
      kept.push(want)
    else notes += `error: * Ignoring funny ref '${want.local}' locally\n`
  }
  return [kept, notes]
}

/**
 * The remote tags git follows: new here, pointing at what is here.
 *
 * A tag whose name git refuses is left out. git asks for it by name and dies
 * on the answer; mirage takes the rest instead.
 */
async function followedTags(
  repo: Repo,
  adv: Advertisement,
  taken: ReadonlySet<string>,
): Promise<ReturnType<typeof wanted>[]> {
  let local: Map<string, string> | undefined
  const follow: ReturnType<typeof wanted>[] = []
  for (const [name, oid] of adv.refs) {
    if (!name.startsWith(TAG_PREFIX) || taken.has(name) || !validRefName(name)) continue
    local ??= await resolvedRefs(repo)
    if (local.has(name)) continue
    if (await holds(repo, adv.peeled.get(name) ?? oid)) follow.push(wanted(name, oid, name))
  }
  return follow
}

/**
 * Bring in every wanted object, then the tags that follow them. Two rounds, as
 * git does: the refs first, then any annotated tag whose target is now here but
 * whose tag object is not. Following a tag must stop at its target, even at
 * the new shallow boundary.
 */
export async function fetchObjects(
  repo: Repo,
  transport: Transport,
  adv: Advertisement,
  wants: readonly ReturnType<typeof wanted>[],
  follow: boolean,
  ids: IdSource,
  depth: number | null = null,
): Promise<[Repo, ReturnType<typeof wanted>[]]> {
  let current = await receive(
    repo,
    transport,
    wants.map((want) => want.oid),
    ids,
    depth,
  )
  if (!follow) return [current, [...wants]]
  const tags = await followedTags(current, adv, new Set(wants.map((want) => want.remote)))
  // A lightweight tag's id is the very object followedTags found locally.
  const annotated: string[] = []
  for (const tag of tags) if (adv.peeled.has(tag.remote)) annotated.push(tag.oid)
  if (annotated.length)
    current = await receive(
      current,
      transport,
      annotated,
      ids,
      null,
      wants.map((want) => want.oid),
    )
  return [current, [...wants, ...tags]]
}

/** The summary row for one ref update, and its reflog reason (null: not written). */
async function classify(
  repo: Repo,
  want: ReturnType<typeof wanted>,
  old: string | undefined,
): Promise<[ReturnType<typeof row>, string | null]> {
  const local = want.local ?? ''
  const remote = prettify(want.remote)
  const shown = prettify(local)
  if (old === want.oid) return [row('=', '[up to date]', remote, shown), null]
  // Outside heads and tags, git reports a new ref if either end
  // doesn't peel to a commit. Only two commits need an ancestry check.
  let base = old
  let tip: string | undefined = want.oid
  if (old !== undefined && !local.startsWith(BRANCH_PREFIX) && !local.startsWith(TAG_PREFIX)) {
    base = (await peelToCommit(repo, old))?.oid
    tip = (await peelToCommit(repo, want.oid))?.oid
  }
  if (base === undefined || tip === undefined) {
    if (local.startsWith(TAG_PREFIX))
      return [row('*', '[new tag]', remote, shown, '', true), 'storing tag']
    const kind = want.remote.startsWith(BRANCH_PREFIX) ? '[new branch]' : '[new ref]'
    return [row('*', kind, remote, shown, '', true), 'storing head']
  }
  if (local.startsWith(TAG_PREFIX) && !want.force)
    return [row('!', '[rejected]', remote, shown, 'would clobber existing tag', true), null]
  const ids = await new Abbreviator(repo).learn([base, want.oid])
  const ends = [ids.cut(base, repo.abbrev), ids.cut(want.oid, repo.abbrev)]
  if (await isAncestor(repo, base, tip))
    return [row(' ', ends.join('..'), remote, shown, '', true), 'fast-forward']
  if (want.force)
    return [row('+', ends.join('...'), remote, shown, 'forced update', true), 'forced-update']
  return [row('!', '[rejected]', remote, shown, 'non-fast-forward', true), null]
}

/** Move each local ref, returning the summary rows and any rejection. */
export async function updateRefs(
  repo: Repo,
  wants: readonly ReturnType<typeof wanted>[],
  reason: string,
  logged: boolean,
  blocked: ReadonlyMap<ReturnType<typeof wanted>, ReturnType<typeof row>>,
): Promise<[ReturnType<typeof row>[], boolean]> {
  const local = await resolvedRefs(repo)
  const rows: ReturnType<typeof row>[] = []
  let rejected = false
  const now = Math.floor(systemNow())
  for (const want of wants) {
    const failure = blocked.get(want)
    if (failure !== undefined) {
      rows.push(failure)
      rejected = true
      continue
    }
    if (want.local === null) {
      const kind = want.remote.startsWith(TAG_PREFIX)
        ? 'tag'
        : want.remote.startsWith(REMOTE_PREFIX)
          ? 'remote-tracking branch'
          : 'branch'
      rows.push(row('*', kind, prettify(want.remote), FETCH_HEAD))
      continue
    }
    const old = local.get(want.local)
    const [line, why] = await classify(repo, want, old)
    rows.push(line)
    rejected ||= line.code === '!'
    if (why === null) continue
    await writeRef(repo.vfs, repo.location.commondir, want.local, want.oid)
    if (logged && !want.local.startsWith(TAG_PREFIX))
      await append(
        repo.vfs,
        repo.location.commondir,
        `logs/${want.local}`,
        entry(old ?? ZERO, want.oid, IDENTITY, now, `${reason}: ${why}`),
      )
  }
  return [rows, rejected]
}

/** FETCH_HEAD: every listed ref, the ones marked for merge first. */
export function fetchHead(url: string, wants: readonly ReturnType<typeof wanted>[]): string {
  const lines: string[] = []
  for (const merge of [true, false]) {
    for (const want of wants) {
      if (!want.listed || want.merge !== merge) continue
      const short = prettify(want.remote)
      const what = want.remote.startsWith(BRANCH_PREFIX)
        ? `branch '${short}' of `
        : want.remote.startsWith(TAG_PREFIX)
          ? `tag '${short}' of `
          : want.remote.startsWith(REMOTE_PREFIX)
            ? `remote-tracking branch '${short}' of `
            : want.remote === 'HEAD'
              ? ''
              : `'${want.remote}' of `
      lines.push(`${want.oid}\t${merge ? '' : 'not-for-merge'}\t${what}${displayUrl(url)}\n`)
    }
  }
  return lines.join('')
}

/**
 * A short refspec destination, spelled out as git does: `main:copy` lands in
 * `refs/heads/copy` because `main` is a branch; a tag's lands under `refs/tags/`.
 */
function localName(dst: string | null, remote: string): string | null {
  if (dst === null || dst.startsWith('refs/') || dst === 'HEAD') return dst
  return `${remote.startsWith(TAG_PREFIX) ? TAG_PREFIX : BRANCH_PREFIX}${dst}`
}

/**
 * The refs a fetch takes, in the order git lists them.
 *
 * Refspecs on the line are taken for FETCH_HEAD and marked for merge, and the
 * configured ones then update their remote-tracking refs opportunistically;
 * without any on the line the configured ones are the whole fetch, and without
 * those it is the remote's HEAD.
 */
function plan(
  adv: Advertisement,
  typed: readonly Refspec[],
  configured: readonly Refspec[],
  merge: string | null,
  allTags: boolean,
): ReturnType<typeof wanted>[] {
  const names = [...adv.refs.keys()].filter((name) => name !== 'HEAD')
  const out: ReturnType<typeof wanted>[] = []
  const specs = typed.length ? typed : configured
  for (const spec of specs) {
    if (spec.src.includes('*')) {
      for (const name of names) {
        const dst = mapped(spec, name)
        if (dst !== null)
          out.push(
            wanted(
              name,
              adv.refs.get(name) ?? '',
              dst || null,
              spec.force,
              (!typed.length && name === merge) || typed.length > 0,
            ),
          )
      }
      continue
    }
    // An exact object ID names the want directly. The server decides
    // whether to serve an object outside its advertised tips.
    if (typed.length && /^[0-9a-fA-F]{40}$/.test(spec.src)) {
      out.push(
        wanted(spec.src, spec.src.toLowerCase(), localName(spec.dst, spec.src), spec.force, true),
      )
      continue
    }
    const [name] = refsNamed(adv.refs, spec.src)
    if (name === undefined) throw new GitError(`couldn't find remote ref ${spec.src}`)
    out.push(
      wanted(
        name,
        adv.refs.get(name) ?? '',
        localName(spec.dst, name),
        spec.force,
        typed.length > 0 || name === merge,
      ),
    )
  }
  const head = adv.refs.get('HEAD')
  if (!specs.length && head !== undefined) out.push(wanted('HEAD', head, null, false, true))
  if (typed.length) {
    const taken = new Set(out.map((want) => want.local))
    for (const spec of configured) {
      for (const want of [...out]) {
        const dst = mapped(spec, want.remote)
        if (dst && !taken.has(dst)) {
          taken.add(dst)
          out.push({ ...want, local: dst, force: spec.force, merge: false, listed: false })
        }
      }
    }
  }
  if (allTags) {
    const spec = parseRefspec(ALL_TAGS)
    const taken = new Set(out.map((want) => want.remote))
    for (const name of names)
      if (mapped(spec, name) && !taken.has(name))
        out.push(wanted(name, adv.refs.get(name) ?? '', name))
  }
  return out
}

/** `http.extraHeader` from the user's config, then the repository's. */
export async function configuredHeaders(
  ctx: Context,
  repo: Repo | null,
): Promise<Record<string, string>> {
  const values: string[] = []
  if (ctx.env?.HOME || ctx.env?.GIT_CONFIG_GLOBAL !== undefined) {
    for (const { data } of await globalSources(ctx, false))
      for (const line of await configLines(decodeText(data)))
        if (line.path === 'http.extraheader') values.push(line.value ?? '')
  }
  if (repo !== null)
    for (const item of await configValues(repo.vfs, repo.location, 'http.extraheader'))
      values.push(item)
  return extraHeaders(values)
}

/** The words after the verb, which git's reflog reason repeats. */
export function leafArgs(argv: readonly string[], verb: string): readonly string[] {
  const at = argv.indexOf(verb)
  return at < 0 ? [] : argv.slice(at + 1)
}

/** Delete the remote-tracking refs whose remote ref is gone. */
async function prune(
  repo: Repo,
  adv: Advertisement,
  specs: readonly Refspec[],
): Promise<ReturnType<typeof row>[]> {
  const rows: ReturnType<typeof row>[] = []
  const refs = await loadRefs(repo.vfs, repo.location.gitdir, repo.location.commondir)
  const names = [...refs.entries()]
    .filter(([, value]) => !value.startsWith(SYMREF_PREFIX))
    .map(([name]) => name)
    .sort(compareCodePoints)
  for (const name of names) {
    for (const spec of specs) {
      if (!spec.dst?.includes('*')) continue
      const source = mapped({ src: spec.dst, dst: spec.src, force: false }, name)
      if (source && !adv.refs.has(source)) {
        await deleteRef(repo.vfs, repo.location.commondir, name)
        rows.push(row('-', '[deleted]', '(none)', prettify(name)))
        break
      }
    }
  }
  return rows
}

/**
 * Download objects and refs from another repository.
 *
 * Reaches a repository in the workspace through the dispatcher and an
 * `https://` remote over smart HTTP. Updates the remote-tracking refs a
 * remote's refspecs name, follows the tags that point into what arrived, writes
 * FETCH_HEAD, and prints git's summary to stderr.
 */
export async function fetch(
  _client: ConfigClient,
  paths: PathSpec[],
  texts: string[],
  ctx: Context,
): Promise<CommandFnResult> {
  const fl = new FlagView(ctx.flags)
  checkSwitches(ctx, texts)
  // Checked before anything is read, as git refuses the value up front.
  const depth = fl.asStr('depth') ?? null
  if (depth !== null) checkDepth(depth)
  const repo = await opened(ctx, fl)
  const { location } = repo
  const values = (path: string): Promise<string[]> => configValues(repo.vfs, location, path)
  const head = await readHead(repo.vfs, location.gitdir)
  let name = texts[0] ?? null
  if (name === null) {
    name =
      head.branch === null
        ? 'origin'
        : ((await values(`branch.${head.branch}.remote`))[0] ?? 'origin')
    if (!(await values(`remote.${name}.url`)).length && name === 'origin')
      throw new GitError(NO_REMOTE)
  }
  const urls = await values(`remote.${name}.url`)
  const url = urls.at(-1) ?? name
  const configured = urls.length ? (await values(`remote.${name}.fetch`)).map(parseRefspec) : []
  let merge: string | null = null
  if (head.branch !== null && urls.length) {
    const remotes = await values(`branch.${head.branch}.remote`)
    if (remotes.at(-1) === name)
      merge = (await values(`branch.${head.branch}.merge`)).at(-1) ?? null
  }
  // Outside a work tree a relative remote is read from the folder the line runs in
  // (git 2.50.1).
  const start = location.noWorkTree === true ? startPoint(fl) : location.worktree
  let transport: Transport
  try {
    transport = await openTransport(ctx, url, start, await configuredHeaders(ctx, repo))
  } catch (err) {
    if (err instanceof MissingRepositoryError)
      throw new GitError(`'${url}' does not appear to be a git repository\n${UNREACHABLE}`)
    throw err
  }
  const adv = await transport.advertise()
  const typed = texts.slice(1).map(parseRefspec)
  const [wants, notes] = ignoreFunny(plan(adv, typed, configured, merge, fl.asBool('tags')))
  // What `-c` says of core.bare counts here, and only here.
  const linked = location.gitdir.virtual !== location.commondir.virtual
  const unchecked = !linked && (await configBool(repo, 'core.bare', false))
  const checked = unchecked ? null : head.ref
  for (const want of wants)
    if (want.local !== null && want.local === checked)
      throw new GitError(
        `refusing to fetch into branch '${checked}' checked out at '${location.worktree.virtual}'`,
      )
  const tagOpt = await values(`remote.${name}.tagopt`)
  const follow = !fl.asBool('no_tags') && tagOpt.at(-1) !== '--no-tags'
  const [fetched, taken] = await fetchObjects(
    repo,
    transport,
    adv,
    wants,
    follow,
    ctx.ids ?? SYSTEM_IDS,
    depth === null ? null : transportDepth(depth),
  )
  // FETCH_HEAD can merge a tag that peels to a commit. A branch can
  // only store a commit directly, even when the update is forced.
  const blocked = new Map<ReturnType<typeof wanted>, ReturnType<typeof row>>()
  let errors = notes
  for (const want of taken) {
    if (
      want.remote.toLowerCase() !== want.oid &&
      (!want.merge || want.remote === 'HEAD' || want.remote.startsWith(BRANCH_PREFIX))
    )
      continue
    const type = await objectType(fetched, want.oid)
    if (type === null) throw new GitError(`remote error: upload-pack: not our ref ${want.oid}`)
    if (type === 'commit') continue
    if (want.merge && (type !== 'tag' || (await peelToCommit(fetched, want.oid)) === null))
      want.merge = false
    if (want.local?.startsWith(BRANCH_PREFIX)) {
      errors += `error: cannot update ref '${want.local}': trying to write non-commit object ${want.oid} to branch '${want.local}'\n`
      blocked.set(
        want,
        row(
          '!',
          '[new ref]',
          want.remote,
          prettify(want.local),
          'unable to update local ref',
          true,
        ),
      )
    }
  }
  const pruned = fl.asBool('prune') && !typed.length ? await prune(fetched, adv, configured) : []
  const reason = ['fetch', ...leafArgs(ctx.argv ?? [], 'fetch')].join(' ')
  taken.sort((a, b) => Number(b.merge) - Number(a.merge))
  const [rows, rejected] = await updateRefs(fetched, taken, reason, location.bare !== true, blocked)
  await writeFile(repo.vfs, location.gitdir.join(FETCH_HEAD), encodeText(fetchHead(url, taken)))
  const shown = [...pruned, ...rows.filter((line) => line.code !== '=' || fl.asBool('verbose'))]
  const err = errors + (fl.asBool('quiet') ? '' : summaryLines(url, shown, fetched.abbrev))
  return [null, new IOResult({ exitCode: rejected ? 1 : 0, stderr: encodeText(err) })]
}

/**
 * fetch's refusal by a read-only mount, at FETCH_HEAD, named the way git names
 * it from the top of the work tree.
 */
export const fetchReadOnly: ReadOnlyRefusal = (_texts, _ctx, location) =>
  new FetchHeadReadOnlyError(
    location === null || location.gitdir.virtual === location.worktree.join('.git').virtual
      ? `.git/${FETCH_HEAD}`
      : location.gitdir.join(FETCH_HEAD).virtual,
  )

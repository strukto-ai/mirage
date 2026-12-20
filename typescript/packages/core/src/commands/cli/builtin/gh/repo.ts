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

// Repository arguments are read as go-gh v2.13.0 reads them (MIT; see
// licenses/third_party/go-gh.txt).

import { NOOPAccessor } from '../../../../accessor/base.ts'
import type { GitHubAccount } from '../../../../accessor/github.ts'
import { login } from '../../../../core/github/repo.ts'
import { IOResult } from '../../../../io/types.ts'
import { encodeText } from '../../../../shell/bytes.ts'
import type { PathSpec } from '../../../../types.ts'
import type { CommandFnResult, Context } from '../../../config.ts'
import { parseCommand, parseToKwargs } from '../../../spec/parser.ts'
import { COBRA_EXIT, cobraRefusal } from '../../cobra.ts'
import { findNode } from '../../walk.ts'
import { clone as gitClone } from '../git/clone.ts'
import { GIT } from '../git/index.ts'
import { splitMarked } from '../git/util.ts'
import { GIST_ORIGIN, GITHUB_HOST } from './constants.ts'
import { checkHost, webOrigin } from './host.ts'
import { rstripSlash, stripSlash } from '../../../../utils/slash.ts'

interface RepoRef {
  owner: string
  repo: string
}

// go-gh's IsURL: a word that starts `git@` or with a scheme a git remote uses
// names a repository by URL rather than as `[HOST/]OWNER/REPO`.
const URL_PREFIXES = ['git@', 'ssh:', 'git+ssh:', 'git:', 'http:', 'git+https:', 'https:']
// The schemes go-gh leaves alone before it reads an scp-style `host:path`.
const PROTOCOLS = [...URL_PREFIXES.slice(1), 'ftp:', 'ftps:', 'file:']

/**
 * A repository URL as go-gh's ParseURL reads it: `git@HOST:OWNER/REPO.git` is
 * scp syntax for `ssh://`, and a URL with no host is refused.
 */
function urlOf(spec: string): URL {
  let raw = spec
  if (
    !PROTOCOLS.some((prefix) => raw.startsWith(prefix)) &&
    raw.includes(':') &&
    !raw.includes('\\')
  )
    raw = `ssh://${raw.replace(':', '/')}`
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new Error('no hostname detected')
  }
  if (url.hostname === '') throw new Error('no hostname detected')
  return url
}

/** The host a repository argument names, null for `OWNER/REPO`. */
function repoHost(spec: string): string | null {
  if (URL_PREFIXES.some((prefix) => spec.startsWith(prefix))) return urlOf(spec).hostname
  const parts = spec.split('/')
  return parts.length === 3 ? (parts[0] ?? '').toLowerCase() : null
}

/**
 * A repository named by URL, read as go-gh's ParseURL and RepoInfoFromURL
 * read it: the path must be exactly two segments once its slashes are
 * trimmed, and `.git` comes off the name.
 */
function repoFromUrl(spec: string): RepoRef {
  const url = urlOf(spec)
  let path = url.pathname
  if (url.protocol === 'ssh:' && path.startsWith('//')) path = path.slice(1)
  const parts = stripSlash(path).split('/')
  const [owner, name] = parts
  if (parts.length !== 2 || owner === undefined || name === undefined) {
    throw new Error(`invalid path: ${path}`)
  }
  return { owner, repo: name.replace(/\.git$/, '') }
}

/**
 * The repository a word names, as gh reads it: a URL (`https://HOST/OWNER/REPO`,
 * `git@HOST:OWNER/REPO.git`) or `[HOST/]OWNER/REPO`. The host is optional and
 * leading, so the owner and the repository are always the last two segments.
 * Taking the first two instead read `github.com/acme/tools` as owner
 * `github.com`, repo `acme` -- a different repository, reported as success.
 *
 * Args:
 *   spec (string): the repository as the line spelled it.
 *
 * Returns:
 *   RepoRef: the owner and repository names.
 */
function parseRepo(spec: string): RepoRef {
  if (URL_PREFIXES.some((prefix) => spec.startsWith(prefix))) return repoFromUrl(spec)
  const parts = spec.split('/')
  const owner = parts[parts.length - 2]
  const repo = parts[parts.length - 1]
  // One more segment is a host; two is not a repository any spelling reaches.
  if (
    (parts.length !== 2 && parts.length !== 3) ||
    parts.some((part) => part === '') ||
    owner === undefined ||
    repo === undefined
  ) {
    throw new Error(`expected the "[HOST/]OWNER/REPO" format, got "${spec}"`)
  }
  return { owner, repo }
}

/**
 * The Authorization git sends GitHub for the install's token: Basic with the
 * token as the password, what gh's credential helper hands git. An App's is
 * its installation's current token.
 */
export async function tokenHeader(accessor: GitHubAccount): Promise<Record<string, string>> {
  const token =
    accessor.transport.token === undefined
      ? (accessor.config.token ?? '')
      : ((await accessor.transport.token()) ?? '')
  return { Authorization: `Basic ${btoa(`x-access-token:${token}`)}` }
}

/**
 * `gh repo clone`: mirage's `git clone` of the repository. As gh does, the
 * words after the repository that are not gh's own flags go to git: the first
 * one, when it has no leading dash, is the directory, put after the URL unless
 * it is empty, and the rest go before the URL. The token rides only as the
 * request's Authorization, never on the line, in the config or in the output,
 * and only when git clones from the install's origin, as gh's credential
 * helper is scoped to it; a fork's `upstream` remote is not added.
 */
export async function cloneCmd(
  accessor: GitHubAccount,
  _paths: PathSpec[],
  texts: string[],
  ctx: Context,
): Promise<CommandFnResult> {
  const [names, gitflags] = splitMarked(texts, ctx.argv ?? [])
  const spec = names[0]
  if (spec === undefined) {
    return usageRefusal('cannot clone: repository argument required', 'repo clone', ctx)
  }
  let ref: RepoRef
  try {
    checkHost(accessor, repoHost(spec))
    ref =
      !spec.includes('/') && !spec.includes(':')
        ? { owner: await login(accessor.transport, accessor.config.app !== undefined), repo: spec }
        : parseRepo(spec)
  } catch (err) {
    if (!(err instanceof Error)) throw err
    return [null, new IOResult({ exitCode: COBRA_EXIT, stderr: encodeText(`${err.message}\n`) })]
  }
  const origin = webOrigin(accessor)
  const url = `${origin}/${ref.owner}/${ref.repo}.git`
  return clone(accessor, url, [...names.slice(1), ...gitflags], ctx, origin)
}

/** `gh gist clone`: mirage's `git clone` of a gist, its id or URL first. */
export async function gistCloneCmd(
  accessor: GitHubAccount,
  _paths: PathSpec[],
  texts: string[],
  ctx: Context,
): Promise<CommandFnResult> {
  const [names, gitflags] = splitMarked(texts, ctx.argv ?? [])
  const spec = names[0]
  if (spec === undefined) {
    return usageRefusal('cannot clone: gist argument required', 'gist clone', ctx)
  }
  const gist = (rstripSlash(spec).split('/').at(-1) ?? '').replace(/\.git$/, '')
  const origin = webOrigin(accessor)
  const host = origin === `https://${GITHUB_HOST}` ? GIST_ORIGIN : `${origin}/gist`
  return clone(accessor, `${host}/${gist}.git`, [...names.slice(1), ...gitflags], ctx, host)
}

function usageRefusal(message: string, leaf: string, ctx: Context): CommandFnResult {
  const text =
    ctx.spec === undefined ? `${message}\n` : cobraRefusal(message, `gh ${leaf}`, ctx.spec)
  return [null, new IOResult({ exitCode: COBRA_EXIT, stderr: encodeText(text) })]
}

async function clone(
  accessor: GitHubAccount,
  url: string,
  rest: string[],
  ctx: Context,
  origin: string,
): Promise<CommandFnResult> {
  const target = rest[0] !== undefined && !rest[0].startsWith('-') ? rest.slice(0, 1) : []
  const leaf = findNode(GIT.spec, ['clone'])?.node ?? GIT.spec
  const words = [...rest.slice(target.length), url, ...target.filter(Boolean)]
  const parsed = parseCommand(leaf, words, ctx.cwd.virtual, 'git clone', ctx.env, true)
  const git: Context = {
    argv: ['clone', ...words],
    cwd: ctx.cwd,
    flags: { ...parseToKwargs(parsed), C: ctx.cwd },
    stdin: ctx.stdin,
    ...(ctx.env !== undefined ? { env: ctx.env } : {}),
    ...(ctx.vfs !== undefined ? { vfs: ctx.vfs } : {}),
    ...(ctx.session !== undefined ? { session: ctx.session } : {}),
    ...(ctx.processes !== undefined ? { processes: ctx.processes } : {}),
    spec: leaf,
  }
  const operands = parsed.args.map(([word]) => word)
  const sameOrigin = operands[0]?.startsWith(`${origin}/`) ?? false
  return gitClone(
    new NOOPAccessor(),
    [],
    operands,
    git,
    sameOrigin ? await tokenHeader(accessor) : {},
  )
}

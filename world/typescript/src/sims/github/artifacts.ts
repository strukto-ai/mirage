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

import { create, matched, one, select, update } from '../../engine/index.ts'
import type { Ctx, JsonValue, Reply, Route } from '../../engine/index.ts'
import { API_PREFIXES, DEFAULT_LOGIN } from './config.ts'
import {
  authedRoute,
  everywhere,
  fail,
  jsonBodyOf,
  notFound,
  numberParam,
  paged,
  pagedReply,
  param,
  route,
  withRepo,
} from './http.ts'
import { pullHead, pullRow } from './pulls.ts'
import type { PullRow } from './pulls.ts'
import { accountId } from './repos.ts'
import type { GithubPullArtifact } from './rows.ts'
import type { RepoRow } from './store.ts'

interface Version {
  version: number
  body: string
  commitOid: string | null
  actor: string
  createdAt: string
}

const NUMBER = /^[0-9]+$/
const NAME = /^[\p{L}\p{N}](?:[\p{L}\p{N}\p{M} ._-]{0,229}[\p{L}\p{N}\p{M}])?$/u
const OID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/

function actor(login: string): JsonValue {
  return { login, id: accountId(login) }
}

function artifactJson(row: GithubPullArtifact, version: Version, createdAt: string): JsonValue {
  return {
    id: row.id,
    number: row.number,
    type: row.type,
    name: row.name,
    body: version.body,
    commit_oid: version.commitOid,
    creator: actor(row.creator),
    updated_by_actor: actor(version.actor),
    created_at: createdAt,
    updated_at: version.createdAt,
  }
}

function versionsOf(row: GithubPullArtifact): Version[] {
  return JSON.parse(row.versionsJson) as Version[]
}

async function listArtifacts(ctx: Ctx, repo: RepoRow, pull: PullRow): Promise<Reply> {
  let commit = ctx.query.get('commit_oid') ?? 'current'
  if (commit === 'current') {
    commit = (await pullHead(ctx, repo, pull))?.history[0]?.sha ?? pull.headSha
  } else if (commit !== 'all' && !OID.test(commit)) {
    return fail(422, 'Invalid commit_oid')
  }

  const rows = select<GithubPullArtifact>(
    ctx.sql,
    'GithubPullArtifact',
    '"tenant" = ? AND "repo" = ? AND "pullNumber" = ? ORDER BY "number"',
    ctx.tenant,
    repo.fullName,
    pull.number,
  )
  const items: JsonValue[] = []
  for (const row of rows) {
    const versions = versionsOf(row)
    // A matching revision takes priority even over a newer unassociated one.
    const version =
      commit === 'all'
        ? versions[0]
        : (versions.find((v) => v.commitOid === commit) ??
          versions.find((v) => v.commitOid === null))
    if (version !== undefined) items.push(artifactJson(row, version, version.createdAt))
  }
  return pagedReply(ctx, items)
}

function getArtifact(ctx: Ctx, row: GithubPullArtifact, versions: Version[]): Reply {
  const page = paged(ctx, versions)
  if (page === null) return fail(422, 'Validation Failed')
  return {
    status: 200,
    headers: page.headers,
    body: {
      artifact: artifactJson(row, versions[0]!, versions[versions.length - 1]!.createdAt),
      versions: page.items.map((v) => ({
        version: v.version,
        name: row.name,
        body: v.body,
        commit_oid: v.commitOid,
        actor: actor(v.actor),
        created_at: v.createdAt,
      })),
      has_next_page: page.headers.Link !== undefined,
    },
  }
}

function saveArtifact(
  ctx: Ctx,
  repo: RepoRow,
  pull: PullRow,
  row: GithubPullArtifact | undefined,
  replace: boolean,
): Reply {
  const input = jsonBodyOf(ctx)
  const versions = row === undefined ? [] : versionsOf(row)
  const previous = versions[0]
  if (!replace && input.body === undefined && input.commit_oid === undefined) {
    return fail(422, 'Expected body or commit_oid')
  }
  const body = !replace && input.body === undefined ? previous?.body : input.body
  if (typeof body !== 'string' || body.trim() === '') return fail(422, 'Body cannot be blank')
  const type = input.type === undefined ? (replace ? 'generic' : row?.type) : input.type
  if (type !== 'generic' && type !== 'embedded_html') return fail(422, 'Invalid artifact type')
  if (row !== undefined && type !== row.type) return fail(409, 'Artifact type cannot be changed')
  if (input.name !== undefined) return fail(422, 'Artifact name cannot be changed')
  const oid = input.commit_oid
  if (oid !== undefined && (typeof oid !== 'string' || !OID.test(oid))) {
    return fail(422, 'Invalid commit_oid')
  }
  const version: Version = {
    version: (previous?.version ?? 0) + 1,
    body,
    commitOid: oid ?? (replace ? null : (previous?.commitOid ?? null)),
    actor: DEFAULT_LOGIN,
    createdAt: ctx.clock.nowIso(false),
  }
  const versionsJson = JSON.stringify([version, ...versions])
  if (row !== undefined) {
    matched(update(ctx.sql, 'GithubPullArtifact', { versionsJson }, { pk: row.pk }))
    return {
      status: 200,
      body: artifactJson(row, version, versions[versions.length - 1]!.createdAt),
    }
  }
  const last = one<{ id: number | null; number: number | null }>(
    ctx.sql,
    'SELECT MAX("id") AS id, MAX("number") FILTER (WHERE "repo" = ? AND "pullNumber" = ?) AS number FROM "GithubPullArtifact" WHERE "tenant" = ?',
    repo.fullName,
    pull.number,
    ctx.tenant,
  )
  const created = create<GithubPullArtifact>(ctx.sql, 'GithubPullArtifact', {
    tenant: ctx.tenant,
    repo: repo.fullName,
    pullNumber: pull.number,
    id: (last?.id ?? 0) + 1,
    number: (last?.number ?? 0) + 1,
    name: param(ctx, 'identifier'),
    type,
    creator: DEFAULT_LOGIN,
    versionsJson,
  })
  return { status: 201, body: artifactJson(created, version, version.createdAt) }
}

function artifactRoute(method: 'GET' | 'PUT' | 'PATCH' | 'DELETE', path: string): Route {
  const handler = withRepo(async (ctx, repo) => {
    const number = numberParam(ctx)
    if (number === null) return notFound()
    const pull = await pullRow(ctx.sql, ctx.tenant, repo, number)
    if (pull === null) return notFound()
    const identifier = param(ctx, 'identifier')
    if (identifier === '') return await listArtifacts(ctx, repo, pull)
    const byNumber = NUMBER.test(identifier)
    if (method === 'GET' && !byNumber) return notFound()
    if ((byNumber && method === 'PUT') || !NAME.test(identifier)) {
      return fail(422, 'Invalid artifact name')
    }
    const matches = select<GithubPullArtifact>(
      ctx.sql,
      'GithubPullArtifact',
      '"tenant" = ? AND "repo" = ? AND "pullNumber" = ? AND "versionsJson" != ? AND ' +
        (byNumber ? '"number" = ?' : '"creator" = ? AND "name" = ?'),
      ctx.tenant,
      repo.fullName,
      number,
      '[]',
      ...(byNumber ? [Number(identifier)] : [DEFAULT_LOGIN, identifier]),
    )
    if (matches.length > 1) return fail(409, 'Ambiguous artifact name')
    const row = matches[0]
    if (method === 'PUT') return saveArtifact(ctx, repo, pull, row, true)
    if (row === undefined) return notFound()
    if (method === 'GET') return getArtifact(ctx, row, versionsOf(row))
    if (method === 'PATCH') return saveArtifact(ctx, repo, pull, row, false)
    matched(update(ctx.sql, 'GithubPullArtifact', { versionsJson: '[]' }, { pk: row.pk }))
    return { status: 204 }
  })
  return route(method, path, authedRoute(handler), { write: method !== 'GET' })
}

export function artifactRoutes(): Route[] {
  return everywhere(API_PREFIXES, (prefix) => {
    const collection = `${prefix}/repos/:owner/:repo/pulls/:number/artifacts`
    const item = `${collection}/:identifier`
    return [
      artifactRoute('GET', collection),
      artifactRoute('GET', item),
      artifactRoute('PUT', item),
      artifactRoute('PATCH', item),
      artifactRoute('DELETE', item),
    ]
  })
}

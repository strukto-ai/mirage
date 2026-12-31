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

// Relation behavior adapted from schpet/linear-cli v3.1.0,
// 02571d34be662e5487204841fb80bf23ed79b4f0, ISC.
// Copyright (c) Peter Schilling and contributors.
// See licenses/third_party/schpet-linear-cli.txt for the permission notice.

import type { LinearClient } from '../../../../../core/linear/client.ts'
import {
  checkIssueScope,
  filteredTeams,
  getRelationIssue,
  issueRelationCreate,
  issueRelationDelete,
  listIssueRelations,
  relationInput,
} from '../../../../../core/linear/transport.ts'
import { normalizeRelation } from '../../../../../core/linear/normalize.ts'
import { LinearApiError } from '../../../../../core/linear/errors.ts'
import { errorVirtualPath, isEnoent } from '../../../../../errors/fs.ts'
import type { CommandFnResult, Context } from '../../../../types.ts'
import { FlagView } from '../../../../spec/flag_view.ts'
import { IOResult } from '../../../../../io/types.ts'
import type { PathSpec } from '../../../../../types.ts'
import { UsageError } from '../../../../errors.ts'
import { RelationType } from '../../../../../core/linear/types.ts'

const ENC = new TextEncoder()

const ISSUE_KEY_RE = /^[A-Za-z0-9]+-[1-9][0-9]*$/
const RAW_ID_RE =
  /^(?:[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}|[A-Za-z][A-Za-z0-9]*_[A-Za-z0-9_-]+)$/

export function prepareReference(token: string): string {
  if (ISSUE_KEY_RE.test(token)) return token.toUpperCase()
  if (RAW_ID_RE.test(token)) return token
  let candidate = token.trim()
  if (/^(?:www\.)?linear\.app\//i.test(candidate)) candidate = `https://${candidate}`
  try {
    if (URL.canParse(candidate)) {
      const url = new URL(candidate)
      const parts = url.pathname
        .split('/')
        .filter((part) => part !== '')
        .map(decodeURIComponent)
      const key = parts[2]
      const host = url.hostname.toLowerCase().replace(/\.$/, '')
      const anchorOk = url.hash === '' || /^#comment-[0-9a-f]{8}$/.test(url.hash)
      if (
        ['http:', 'https:'].includes(url.protocol) &&
        ['linear.app', 'www.linear.app'].includes(host) &&
        url.port === '' &&
        url.username === '' &&
        url.password === '' &&
        parts[1] === 'issue' &&
        key !== undefined &&
        ISSUE_KEY_RE.test(key) &&
        anchorOk &&
        !parts.some((part) => part === '.' || part === '..')
      )
        return key.toUpperCase()
    }
  } catch (error) {
    throw new Error(`invalid issue reference: ${token}`, { cause: error })
  }
  throw new Error(`invalid issue reference: ${token}`)
}

function unexpected(verb: string, extra: string): UsageError {
  const args = verb === 'list' ? '[ISSUE]' : '<ISSUE> <RELATION> <RELATED>'
  return new UsageError(
    `error: unexpected argument '${extra}' found\n\n` +
      `Usage: linear issue relation ${verb} [OPTIONS] ${args}\n\n` +
      "For more information, try '--help'.",
  )
}

async function request<T>(
  operation: string,
  key: string,
  pending: Promise<T>,
  shape?: string,
): Promise<T> {
  try {
    return await pending
  } catch (error) {
    if (shape !== undefined && isEnoent(error) && errorVirtualPath(error) === key)
      throw new UsageError(
        `✗ Failed to ${operation}: response JSON did not match the ` +
          `expected operation shape: invalid type: null, expected struct ${shape}`,
        1,
        { cause: error },
      )
    if (!(error instanceof LinearApiError)) throw error
    const status = error.cause instanceof LinearApiError ? error.cause.status : error.status
    let code: number
    if (status === 401 || status === 403) code = 4
    else if (status !== null && status >= 500) code = 5
    else if (error.message === 'Entity not found: Issue') {
      if (shape === 'IssueId' || shape === 'ListedIssue')
        throw new UsageError(`✗ Failed to ${operation}: Issue not found: ${key}`, 3, {
          cause: error,
        })
      code = 3
    } else throw error
    throw new UsageError(`✗ Failed to ${operation}: ${error.message}`, code, { cause: error })
  }
}

function reference(token: string, operation: string): string {
  try {
    return prepareReference(token)
  } catch (error) {
    if (operation === 'list relations')
      throw new UsageError(
        '✗ Failed to list relations: Could not determine issue ID\n' +
          '  Pass an issue ID like ENG-123, or run from ' +
          'a git branch whose name contains one.',
        2,
        { cause: error },
      )
    throw new UsageError(
      `✗ Failed to ${operation}: Could not resolve issue identifier: ${token}`,
      1,
      { cause: error },
    )
  }
}

async function operands(client: LinearClient, texts: string[], verb: string) {
  const [first, kind, last, extra] = texts
  if (extra !== undefined) throw unexpected(verb, extra)
  if (first === undefined || kind === undefined || last === undefined)
    throw new UsageError('expected ISSUE RELATION RELATED')
  const relationType = Object.values(RelationType).find(
    (value) => value.toLowerCase() === kind.toLowerCase(),
  )
  if (relationType === undefined)
    throw new UsageError(
      `error: invalid value '${kind}' for '<RELATION>'\n` +
        '  [possible values: blocks, blocked-by, related, duplicate]\n\n' +
        "For more information, try '--help'.",
    )
  const operation = verb === 'add' ? 'create relation' : 'delete relation'
  const source = reference(first, operation)
  const target = reference(last, operation)
  await request(operation, source, checkIssueScope(client, source))
  await request(operation, target, checkIssueScope(client, target))
  const issue = await request(
    operation,
    source,
    getRelationIssue(client.transport, source),
    'IssueId',
  )
  const related = await request(
    operation,
    target,
    getRelationIssue(client.transport, target),
    'IssueId',
  )
  return [issue, relationType, related] as const
}

export async function add(
  client: LinearClient,
  _paths: PathSpec[],
  texts: string[],
  _ctx: Context,
): Promise<CommandFnResult> {
  const [issue, kind, related] = await operands(client, texts, 'add')
  const payload = relationInput(kind, issue.id, related.id)
  await request('create relation', issue.identifier, issueRelationCreate(client.transport, payload))
  const message = `✓ Created relation ${issue.identifier} ${kind} ${related.identifier}\n`
  return [ENC.encode(message), new IOResult()]
}

export async function listRelations(
  client: LinearClient,
  _paths: PathSpec[],
  texts: string[],
  _ctx: Context,
): Promise<CommandFnResult> {
  const [first, extra] = texts
  if (extra !== undefined) throw unexpected('list', extra)
  if (first === undefined)
    throw new UsageError(
      '✗ Failed to list relations: Not in a git repository\n' +
        '  Pass an issue ID like ENG-123, or run from inside the repository.',
    )
  const key = reference(first, 'list relations')
  await request('list relations', key, checkIssueScope(client, key))
  const issue = await request(
    'list relations',
    key,
    getRelationIssue(client.transport, key),
    'ListedIssue',
  )
  const keys = client.config.teamIds?.length
    ? new Set((await request('list relations', key, filteredTeams(client))).map((team) => team.key))
    : null
  const sections = [`Relations for ${issue.identifier}: ${issue.title}`]
  for (const [heading, incoming] of [
    ['Outgoing', false],
    ['Incoming', true],
  ] as const) {
    const rows = await request(
      'list relations',
      issue.id,
      listIssueRelations(client.transport, issue.id, incoming),
      `${heading}RelationsPage`,
    )
    const lines: string[] = []
    for (const row of rows) {
      if (
        keys !== null &&
        [row.issue, row.relatedIssue].some((item) => !keys.has(item.identifier.split('-')[0]))
      )
        continue
      const item = normalizeRelation(row, issue.id)
      lines.push(
        `  ${item.issue_key} ${item.type} ${item.related_issue_key}: ${item.related_issue_title}`,
      )
    }
    if (lines.length) sections.push(`${heading}:\n${lines.join('\n')}`)
  }
  if (sections.length === 1) sections.push('  No relations')
  return [ENC.encode(sections.join('\n\n') + '\n'), new IOResult()]
}

export async function deleteRelation(
  client: LinearClient,
  _paths: PathSpec[],
  texts: string[],
  ctx: Context,
): Promise<CommandFnResult> {
  const [issue, kind, related] = await operands(client, texts, 'delete')
  const payload = relationInput(kind, issue.id, related.id)
  const relations = await request(
    'delete relation',
    payload.issueId,
    listIssueRelations(client.transport, payload.issueId),
    'FindIssue',
  )
  const relation = relations.find(
    (row) => row.type === payload.type && row.relatedIssue.id === payload.relatedIssueId,
  )
  const label = `${issue.identifier} ${kind} ${related.identifier}`
  if (relation === undefined)
    throw new UsageError(`✗ Failed to delete relation: Relation not found: ${label}`, 3)
  if (!new FlagView(ctx.flags, ctx.spec).asBool('yes'))
    throw new UsageError(
      '✗ Failed to delete relation: This command needs to ask for ' +
        'confirmation, but it is not running in a terminal\n' +
        '  Pass --yes to proceed without a prompt.',
    )
  await request(
    'delete relation',
    issue.identifier,
    issueRelationDelete(client.transport, relation.id),
  )
  return [ENC.encode(`✓ Deleted relation ${label}\n`), new IOResult()]
}

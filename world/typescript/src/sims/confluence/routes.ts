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

import { first } from '../../engine/index.ts'
import type { Ctx, Reply, Route } from '../../engine/index.ts'
import {
  add,
  api,
  body,
  edit,
  fail,
  fields,
  get,
  integer,
  nextId,
  rows,
  text,
  url,
} from '../rest.ts'
import type { Fields } from '../rest.ts'
import { filterRows } from '../query.ts'

type Space = { id: string; key: string; name: string; description: string }
type Page = {
  id: string
  spaceId: string
  title: string
  body: string
  representation: string
  version: number
  versionMessage: string
  parentId: string | null
  status: string
  authorId: string
  createdAt: string
  updatedAt: string
}
type Comment = { id: string; pageId: string; body: string; authorId: string; createdAt: string }
const v2 = '/wiki/api/v2'
const v1 = '/wiki/rest/api'
export function error(status: number, message: string): Reply {
  return {
    status,
    body: { statusCode: status, message, errors: [{ status: String(status), title: message }] },
  }
}
const handle = api(error)
function legacy(ctx: Ctx): boolean {
  return ctx.url.pathname.startsWith(v1)
}
function space(ctx: Ctx, key: string): Space {
  return (
    first<Space>(
      ctx.sql,
      'ConfluenceSpace',
      'tenant = ? AND (id = ? OR key = ?)',
      ctx.tenant,
      key,
      key,
    ) ?? fail(404, 'Space not found')
  )
}
function spaceView(s: Space): Fields {
  return {
    id: s.id,
    key: s.key,
    name: s.name,
    type: 'global',
    status: 'current',
    description: { plain: { value: s.description, representation: 'plain' } },
  }
}
function page(ctx: Ctx, id = ctx.params.id ?? ''): Page {
  const p = get<Page>(ctx, 'ConfluencePage', id)
  if (p.status === 'trashed') fail(404, 'Page not found')
  return p
}
function view(ctx: Ctx, p: Page): Fields {
  const s = space(ctx, p.spaceId)
  const version = {
    number: p.version,
    message: p.versionMessage,
    createdAt: p.updatedAt,
    authorId: p.authorId,
    minorEdit: false,
  }
  const representation = p.representation
  const content = { [representation]: { representation, value: p.body } }
  const result: Fields = {
    id: p.id,
    status: p.status,
    title: p.title,
    version,
    body: content,
    _links: { webui: `/spaces/${s.key}/pages/${p.id}`, base: url(ctx, '/wiki') },
  }
  if (legacy(ctx))
    return {
      ...result,
      type: 'page',
      space: spaceView(s),
      ancestors: p.parentId ? [{ id: p.parentId }] : [],
    }
  return {
    ...result,
    spaceId: p.spaceId,
    parentId: p.parentId,
    parentType: p.parentId ? 'page' : null,
    createdAt: p.createdAt,
    authorId: p.authorId,
  }
}
function list(ctx: Ctx, all: Fields[]): Reply {
  const limit = integer(ctx.query.get('limit'), 25, 1, 250)
  const start = integer(ctx.query.get(legacy(ctx) ? 'start' : 'cursor'), 0)
  const results = all.slice(start, start + limit)
  const query = new URLSearchParams(ctx.query)
  query.set(legacy(ctx) ? 'start' : 'cursor', String(start + limit))
  const next = start + limit < all.length ? ctx.url.pathname + '?' + query.toString() : null
  return {
    status: 200,
    body: {
      results,
      _links: { base: url(ctx, '/wiki'), ...(next ? { next: ctx.runPrefix + next } : {}) },
      ...(legacy(ctx) ? { start, limit, size: results.length } : {}),
    },
    headers: next ? { Link: `<${url(ctx, next)}>; rel="next"` } : {},
  }
}
function listSpaces(ctx: Ctx): Reply {
  const keys = [...ctx.query.getAll('keys'), ...ctx.query.getAll('spaceKey')].flatMap((k) =>
    k.split(','),
  )
  return list(
    ctx,
    rows<Space>(ctx, 'ConfluenceSpace')
      .filter((s) => !keys.length || keys.includes(s.key))
      .map(spaceView),
  )
}
function createSpace(ctx: Ctx): Reply {
  const data = body(ctx)
  const key = text(data.key, 'key')
  if (rows<Space>(ctx, 'ConfluenceSpace').some((s) => s.key === key))
    fail(400, 'Duplicate space key')
  const name = text(data.name, 'name')
  const s = add<Space>(ctx, 'ConfluenceSpace', { id: nextId(ctx, 'ConfluenceSpace'), name, key })
  return { status: 200, body: spaceView(s) }
}
function pages(ctx: Ctx): Reply {
  const id = ctx.params.spaceId ?? ctx.query.get('space-id') ?? ctx.query.get('spaceKey')
  const spaceId = id ? space(ctx, id).id : null
  const title = ctx.query.get('title')
  const parent = ctx.params.id ? page(ctx).id : null
  const candidates = rows<Page>(ctx, 'ConfluencePage').filter(
    (p) =>
      p.status === (ctx.query.get('status') ?? 'current') &&
      (!spaceId || p.spaceId === spaceId) &&
      (!title || title === p.title) &&
      (!parent || p.parentId === parent),
  )
  const found = filterRows(
    candidates,
    ctx.query.get('cql') ?? '',
    (p) => ({
      type: 'page',
      id: p.id,
      space: space(ctx, p.spaceId).key,
      title: p.title,
      text: p.title + ' ' + p.body,
      lastmodified: p.updatedAt,
    }),
    ['=', '!=', '~', 'in'],
  )
  return list(
    ctx,
    found.map((p) => {
      const content = view(ctx, p)
      return ctx.url.pathname === v1 + '/search'
        ? { content, title: p.title, entityType: 'content', excerpt: p.body }
        : content
    }),
  )
}
function render(input: Fields) {
  const data = input.storage ? fields(input.storage) : input
  const representation = text(data.representation ?? 'storage', 'representation')
  if (
    !['storage', 'atlas_doc_format', 'wiki'].includes(representation) ||
    typeof data.value !== 'string'
  )
    fail(400, 'Invalid page body')
  return { representation, body: data.value }
}
function save(ctx: Ctx, old?: Page): Reply {
  const data = body(ctx)
  if (data.type !== undefined && data.type !== 'page') fail(400, 'Expected a page')
  const s = space(
    ctx,
    text(data.spaceId ?? (data.space ? fields(data.space).key : old?.spaceId), 'spaceId'),
  )
  if (old && old.spaceId !== s.id) fail(400, 'Cannot move to another space')
  const title = text(data.title ?? old?.title, 'title')
  const version = fields(data.version ?? {})
  if (old && version.number !== old.version + 1) fail(409, 'Expected the next page version')
  if (
    rows<Page>(ctx, 'ConfluencePage').some(
      (p) => p.spaceId === s.id && p.id !== old?.id && p.status !== 'trashed' && p.title === title,
    )
  )
    fail(400, 'Duplicate page title')
  let parentId = data.parentId === undefined ? (old?.parentId ?? null) : data.parentId
  if (Array.isArray(data.ancestors))
    parentId = data.ancestors.length ? (fields(data.ancestors.at(-1)).id ?? null) : null
  if (parentId !== null) {
    parentId = text(parentId, 'parentId')
    const seen = new Set([old?.id])
    let current: string | null = parentId
    while (current) {
      if (seen.has(current)) fail(400, 'Invalid page ancestry')
      seen.add(current)
      const ancestor = page(ctx, current)
      if (ancestor.spaceId !== s.id) fail(400, 'Parent belongs to another space')
      current = ancestor.parentId
    }
  }
  const status = text(data.status ?? old?.status ?? 'current', 'status')
  if (!['current', 'draft'].includes(status)) fail(400, 'Invalid page status')
  const values = {
    spaceId: s.id,
    title,
    parentId,
    status,
    version: (old?.version ?? 0) + 1,
    versionMessage: String(version.message ?? ''),
    ...(data.body !== undefined ? render(fields(data.body)) : {}),
    updatedAt: ctx.clock.nowIso(),
  }
  const result = old
    ? edit<Page>(ctx, 'ConfluencePage', old.id, values)
    : add<Page>(ctx, 'ConfluencePage', {
        ...values,
        id: nextId(ctx, 'ConfluencePage'),
        createdAt: values.updatedAt,
      })
  return { status: 200, body: view(ctx, result) }
}
function trash(ctx: Ctx): Reply {
  const p = page(ctx)
  edit(ctx, 'ConfluencePage', p.id, { status: 'trashed', updatedAt: ctx.clock.nowIso() })
  return { status: 204 }
}
function comment(c: Comment): Fields {
  return {
    id: c.id,
    pageId: c.pageId,
    status: 'current',
    createdAt: c.createdAt,
    authorId: c.authorId,
    body: { storage: { value: c.body, representation: 'storage' } },
  }
}
function comments(ctx: Ctx): Reply {
  const p = page(ctx)
  return list(
    ctx,
    rows<Comment>(ctx, 'ConfluenceComment')
      .filter((c) => c.pageId === p.id)
      .map(comment),
  )
}
function postComment(ctx: Ctx): Reply {
  const data = body(ctx)
  const p = page(ctx, text(data.pageId, 'pageId'))
  const value = render(fields(data.body))
  if (value.representation !== 'storage') fail(400, 'Expected storage format')
  const c = add<Comment>(ctx, 'ConfluenceComment', {
    pageId: p.id,
    id: nextId(ctx, 'ConfluenceComment'),
    body: value.body,
    createdAt: ctx.clock.nowIso(),
  })
  return { status: 200, body: comment(c) }
}
export function routes(): Route[] {
  return [
    ...[v2 + '/spaces', v1 + '/space'].flatMap((path) => [
      handle('GET', path, listSpaces),
      handle('POST', path, createSpace),
      handle('GET', path + '/:id', (ctx) => ({
        status: 200,
        body: spaceView(space(ctx, ctx.params.id ?? '')),
      })),
    ]),
    handle('GET', v1 + '/content/search', pages),
    handle('GET', v1 + '/search', pages),
    handle('GET', v2 + '/spaces/:spaceId/pages', pages),
    ...[v2 + '/pages', v1 + '/content'].flatMap((path) => [
      handle('GET', path, pages),
      handle('POST', path, (ctx) => save(ctx)),
      handle('GET', path + '/:id', (ctx) => ({ status: 200, body: view(ctx, page(ctx)) })),
      handle('PUT', path + '/:id', (ctx) => save(ctx, page(ctx))),
      handle('DELETE', path + '/:id', trash),
    ]),
    handle('GET', v2 + '/pages/:id/children', pages),
    handle('GET', v1 + '/content/:id/child/page', pages),
    handle('GET', v1 + '/content/:id/history', (ctx) => {
      const p = page(ctx)
      return {
        status: 200,
        body: {
          latest: true,
          createdDate: p.createdAt,
          createdBy: { accountId: p.authorId },
          lastUpdated: {
            number: p.version,
            when: p.updatedAt,
            message: p.versionMessage,
            by: { accountId: p.authorId },
          },
        },
      }
    }),
    handle('GET', v2 + '/pages/:id/footer-comments', comments),
    handle('POST', v2 + '/footer-comments', postComment),
    handle('GET', v2 + '/footer-comments/:id', (ctx) => {
      const c = get<Comment>(ctx, 'ConfluenceComment', ctx.params.id ?? '')
      page(ctx, c.pageId)
      return { status: 200, body: comment(c) }
    }),
  ]
}

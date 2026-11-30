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

import { route } from '../kit/typescript/index.ts'
import type { Ctx, KitHandler, KitRoute, Reply } from '../kit/typescript/index.ts'
import { PAGES_MAX_TOP, PAGES_TOP, type C } from './config.ts'
import {
  QueryError,
  badRequest,
  expanded,
  notFound,
  pageOrder,
  pageSize,
  pick,
  selected,
  skipped,
  type Json,
} from './odata.ts'
import { groupJson, notebookJson, pageHtml, pageJson, sectionJson } from './render.ts'
import {
  groupById,
  groupsIn,
  notebookById,
  notebooks,
  pageById,
  pagesIn,
  sectionById,
  sectionsIn,
  type GroupRow,
  type NotebookRow,
  type PageRow,
} from './store.ts'

const OWNERS = ['/me/onenote', '/users/:user/onenote']

// What a notebook or a section group can be answered with.
const CHILDREN = ['sections', 'sectionGroups'] as const

// The OneNote root the request came in under, `/me/onenote` or
// `/users/<user>/onenote` as the owner was spelled, run prefix included, so a
// self link the client follows comes back to the same run.
function base(ctx: Ctx<C>): string {
  const segments = ctx.url.pathname.split('/')
  const owner = segments.slice(0, segments[1] === 'users' ? 4 : 3).join('/')
  return `${ctx.url.origin}${ctx.runPrefix}${owner}`
}

// One page of a collection. Only a request that names no $top is answered
// with a next link, as Graph answers a section's pages.
function page(ctx: Ctx<C>, items: Json[], fallback: number | null, most: number | null): Reply {
  const top = pageSize(ctx.query.get('$top'), fallback, most)
  const skip = skipped(ctx.query.get('$skip'))
  const end = top === null ? items.length : skip + top
  const body: Json = { value: items.slice(skip, end) }
  if (end < items.length && ctx.query.get('$top') === null) {
    const next = new URL(ctx.url.href)
    next.pathname = `${ctx.runPrefix}${ctx.url.pathname}`
    next.searchParams.set('$skip', String(end))
    body['@odata.nextLink'] = next.toString()
  }
  return { status: 200, body }
}

function guarded(handler: KitHandler<C>): KitHandler<C> {
  return async (ctx) => {
    try {
      return await handler(ctx)
    } catch (err: unknown) {
      if (err instanceof QueryError) return badRequest(err)
      throw err
    }
  }
}

// A notebook's or section group's children, expanded when asked.
function withChildren(
  ctx: Ctx<C>,
  json: Json,
  notebookId: string,
  parentId: string,
  expand: Set<string>,
): Json {
  if (expand.has('sections')) {
    json.sections = sectionsIn(ctx.sql, ctx.tenant, notebookId, parentId).map((s) =>
      sectionJson(base(ctx), s),
    )
  }
  if (expand.has('sectionGroups')) {
    json.sectionGroups = groupsIn(ctx.sql, ctx.tenant, notebookId, parentId).map((g) =>
      groupJson(base(ctx), g),
    )
  }
  return json
}

function notebookOut(ctx: Ctx<C>, row: NotebookRow): Json {
  const expand = expanded(ctx.query.get('$expand'), CHILDREN)
  const json = withChildren(ctx, notebookJson(base(ctx), row), row.id, '', expand)
  return pick(json, selected(ctx.query.get('$select')), expand)
}

function groupOut(ctx: Ctx<C>, row: GroupRow): Json {
  const expand = expanded(ctx.query.get('$expand'), CHILDREN)
  const json = withChildren(ctx, groupJson(base(ctx), row), row.notebookId, row.id, expand)
  return pick(json, selected(ctx.query.get('$select')), expand)
}

function listNotebooks(ctx: Ctx<C>): Reply {
  const items = notebooks(ctx.sql, ctx.tenant).map((row) => notebookOut(ctx, row))
  return page(ctx, items, null, null)
}

function getNotebook(ctx: Ctx<C>): Reply {
  const row = notebookById(ctx.sql, ctx.tenant, ctx.params.notebook ?? '')
  if (row === null) return notFound()
  return { status: 200, body: notebookOut(ctx, row) }
}

function getGroup(ctx: Ctx<C>): Reply {
  const row = groupById(ctx.sql, ctx.tenant, ctx.params.group ?? '')
  if (row === null) return notFound()
  return { status: 200, body: groupOut(ctx, row) }
}

// The sections or section groups directly inside a notebook or a section
// group, named by the route's own param.
function childList(kind: (typeof CHILDREN)[number], under: 'notebook' | 'group'): KitHandler<C> {
  return (ctx) => {
    const id = ctx.params[under] ?? ''
    const holder =
      under === 'notebook'
        ? notebookById(ctx.sql, ctx.tenant, id)
        : groupById(ctx.sql, ctx.tenant, id)
    if (holder === null) return notFound()
    const notebookId = under === 'notebook' ? id : (holder as GroupRow).notebookId
    const parentId = under === 'notebook' ? '' : id
    const fields = selected(ctx.query.get('$select'))
    const none = new Set<string>()
    const items =
      kind === 'sections'
        ? sectionsIn(ctx.sql, ctx.tenant, notebookId, parentId).map((s) =>
            pick(sectionJson(base(ctx), s), fields, none),
          )
        : groupsIn(ctx.sql, ctx.tenant, notebookId, parentId).map((g) =>
            pick(groupJson(base(ctx), g), fields, none),
          )
    return page(ctx, items, null, null)
  }
}

function getSection(ctx: Ctx<C>): Reply {
  const row = sectionById(ctx.sql, ctx.tenant, ctx.params.section ?? '')
  if (row === null) return notFound()
  const fields = selected(ctx.query.get('$select'))
  return { status: 200, body: pick(sectionJson(base(ctx), row), fields, new Set()) }
}

function ordered(rows: PageRow[], raw: string | null): PageRow[] {
  const order = pageOrder(raw)
  const sorted = [...rows].sort((a, b) => {
    const x = a[order.field]
    const y = b[order.field]
    return x < y ? -1 : x > y ? 1 : a.seq - b.seq
  })
  return order.desc ? sorted.reverse() : sorted
}

function listPages(ctx: Ctx<C>): Reply {
  const sectionId = ctx.params.section ?? ''
  if (sectionById(ctx.sql, ctx.tenant, sectionId) === null) return notFound()
  const fields = selected(ctx.query.get('$select'))
  const levels = ctx.query.get('pagelevel') === 'true'
  const rows = pagesIn(ctx.sql, ctx.tenant, sectionId)
  const positions = new Map(rows.map((row, i) => [row.id, i]))
  // pagelevel=true answers the pages in their section's order.
  const listed = levels ? rows : ordered(rows, ctx.query.get('$orderby'))
  const items = listed.map((row) =>
    pick(pageJson(base(ctx), row, levels ? (positions.get(row.id) ?? 0) : null), fields, new Set()),
  )
  return page(ctx, items, PAGES_TOP, PAGES_MAX_TOP)
}

function getPage(ctx: Ctx<C>): Reply {
  const row = pageById(ctx.sql, ctx.tenant, ctx.params.page ?? '')
  if (row === null) return notFound()
  const fields = selected(ctx.query.get('$select'))
  return { status: 200, body: pick(pageJson(base(ctx), row, null), fields, new Set()) }
}

function pageContent(ctx: Ctx<C>): Reply {
  const row = pageById(ctx.sql, ctx.tenant, ctx.params.page ?? '')
  if (row === null) return notFound()
  return {
    status: 200,
    body: Buffer.from(pageHtml(row), 'utf8'),
    headers: { 'Content-Type': 'text/html' },
  }
}

export function onenoteRoutes(): KitRoute<C>[] {
  const shapes: [string, KitHandler<C>][] = [
    ['/notebooks', listNotebooks],
    ['/notebooks/:notebook', getNotebook],
    ['/notebooks/:notebook/sections', childList('sections', 'notebook')],
    ['/notebooks/:notebook/sectionGroups', childList('sectionGroups', 'notebook')],
    ['/sectionGroups/:group', getGroup],
    ['/sectionGroups/:group/sections', childList('sections', 'group')],
    ['/sectionGroups/:group/sectionGroups', childList('sectionGroups', 'group')],
    ['/sections/:section', getSection],
    ['/sections/:section/pages', listPages],
    ['/pages/:page', getPage],
    ['/pages/:page/content', pageContent],
  ]
  return OWNERS.flatMap((owner) =>
    shapes.map(([path, handler]) => route<C>('GET', `${owner}${path}`, guarded(handler))),
  )
}

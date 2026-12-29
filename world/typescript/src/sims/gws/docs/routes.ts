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

import { route } from '../wire/route.ts'
import type { RouteOpts } from '../wire/route.ts'
import type { Route } from '../../../engine/index.ts'
import { createDriveItem, isEditorMime } from '../drive/item.ts'
import { asStr } from '../wire/json.ts'
import { DOC_MIME } from '../wire/mime.ts'
import { NO_ENTITY, idVerbOf, invalidArgument, isReply, ok, unknownRoute } from '../wire/reply.ts'
import { bodyOf, method } from '../sheets/proto.ts'
import { docsBatchUpdate } from './batch.ts'
import { BATCH_REPLY, BATCH_UPDATE, DOCUMENT, GET } from './fields.ts'
import { fmtDocument } from './body.ts'

// A document id holds no colon.
const ID: RouteOpts = { classes: { id: 'id' } }

const createDocument = method([], DOCUMENT, (ctx) => {
  const body = bodyOf(ctx, DOCUMENT)
  if (isReply(body)) return body
  const title = asStr(body.title) ?? ''
  const item = createDriveItem(ctx.db, title === '' ? 'Untitled document' : title, DOC_MIME, [])
  const { commentsViewMode: _, ...made } = fmtDocument(ctx.db, item.id, false)
  return ok({ ...made, tabs: fmtDocument(ctx.db, item.id, true).tabs ?? [] })
})

const getDocument = method(GET, DOCUMENT, (ctx, asked, paths) => {
  const id = ctx.params.id ?? ''
  if (!ctx.db.docs.has(id)) {
    const other = ctx.db.files.get(id)
    return other === undefined || isEditorMime(other.mimeType)
      ? NO_ENTITY
      : invalidArgument('Request contains an invalid argument.')
  }
  // A mask that names the tabs asks for them.
  const tabs = asked.includeTabsContent === true || paths.some(([head]) => head === 'tabs')
  if (!tabs && asked.commentsViewMode !== undefined)
    return invalidArgument(
      'Comments view mode may only be specified if tabs content is also requested.',
    )
  return ok(fmtDocument(ctx.db, id, tabs))
})

const updateDocument = method([], BATCH_REPLY, (ctx) => {
  const id = idVerbOf(ctx.params.target ?? '', 'batchUpdate')
  if (id === null) return unknownRoute('POST', ctx.url.pathname)
  const body = bodyOf(ctx, BATCH_UPDATE)
  return isReply(body) ? body : docsBatchUpdate(ctx.db, id, body)
})

export function docsRoutes(): Route[] {
  return [
    route('POST', '/v1/documents', createDocument, { write: true }),
    route('GET', '/v1/documents/:id', getDocument, ID),
    route('POST', '/v1/documents/:target', updateDocument, { write: true }),
  ]
}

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
import { may } from '../drive/access.ts'
import { createDriveItem } from '../drive/item.ts'
import { asStr } from '../wire/json.ts'
import { DOC_MIME } from '../wire/mime.ts'
import {
  googleError,
  idVerbOf,
  NO_ENTITY,
  invalidArgument,
  isReply,
  ok,
  unknownRoute,
} from '../wire/reply.ts'
import { bodyOf, method } from '../sheets/proto.ts'
import { docsBatchUpdate, noDocument } from './batch.ts'
import { BATCH_REPLY, BATCH_UPDATE, DOCUMENT, DOCUMENT_TAB, GET } from './fields.ts'
import { fmtDocument } from './body.ts'

// A document id holds no colon.
const ID: RouteOpts = { classes: { id: 'id' } }

// What a document holds itself only when its tabs are not asked for.
const LEGACY = DOCUMENT_TAB.map(([key]) => key)
const UNSPECIFIED = 'COMMENTS_VIEW_MODE_UNSPECIFIED'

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
  const item = ctx.db.files.get(id)
  if (item === undefined) return NO_ENTITY
  if (!ctx.db.docs.has(id)) return noDocument(item)
  // A mask that names the tabs asks for them.
  const tabs = asked.includeTabsContent === true || paths.some(([head]) => head === 'tabs')
  if (tabs && paths.some(([head]) => LEGACY.includes(head ?? '')))
    return invalidArgument(
      'Field mask may not contain legacy text-level Document resource fields while requesting tabs content',
    )
  const { suggestionsViewMode: mode, commentsViewMode: comments = UNSPECIFIED } = asked
  if (!tabs && comments !== UNSPECIFIED)
    return invalidArgument(
      'Comments view mode may only be specified if tabs content is also requested.',
    )
  const view = mode === 'DEFAULT_FOR_CURRENT_ACCESS' ? undefined : asStr(mode)
  const includeComments =
    comments === 'COMMENTS_VIEW_MODE_INCLUDED' ||
    comments === 'COMMENTS_VIEW_MODE_DEFAULT_FOR_CURRENT_ACCESS'
  if (
    includeComments &&
    (view === 'PREVIEW_WITHOUT_SUGGESTIONS' || view === 'PREVIEW_SUGGESTIONS_ACCEPTED')
  )
    return invalidArgument('Comments may not be requested when previewing suggestions.')
  if (comments === 'COMMENTS_VIEW_MODE_INCLUDED' && view !== 'SUGGESTIONS_INLINE')
    return invalidArgument(
      'Comments may only be explicitly included if inline suggestions are also explicitly requested.',
    )
  if (
    !may(ctx.db, item, 'commenter') &&
    view !== undefined &&
    view !== 'PREVIEW_WITHOUT_SUGGESTIONS'
  )
    return googleError(
      403,
      'You do not have permission to access the document suggestions.',
      'PERMISSION_DENIED',
    )
  return ok(fmtDocument(ctx.db, id, tabs, view, includeComments))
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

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
import { createDriveItem } from '../drive/item.ts'
import { asArr, asObj } from '../wire/json.ts'
import { DOC_MIME } from '../wire/mime.ts'
import { NOT_FOUND, idVerbOf, isReply, ok, unknownRoute } from '../wire/reply.ts'
import { bodyOf } from '../sheets/proto.ts'
import { docsBatchUpdate } from './batch.ts'
import { BATCH_UPDATE } from './fields.ts'
import { fmtDocument } from './body.ts'

// Only the literal "true" turns it on, which is how a Discovery boolean
// query parameter is spelled on the wire; anything else reads as unset.
function wantsTabs(url: URL): boolean {
  return url.searchParams.get('includeTabsContent') === 'true'
}

// A document id holds no colon.
const ID: RouteOpts = { classes: { id: 'id' } }

export function docsRoutes(): Route[] {
  return [
    route(
      'POST',
      '/v1/documents',
      (ctx) => {
        const title = String(asObj(ctx.json()).title ?? 'Untitled document')
        const item = createDriveItem(ctx.db, title, DOC_MIME, [], Buffer.alloc(0))
        return ok(fmtDocument(ctx.db, item.id, wantsTabs(ctx.url)))
      },
      { write: true },
    ),
    route(
      'GET',
      '/v1/documents/:id',
      (ctx) => {
        const id = ctx.params.id ?? ''
        if (!ctx.db.docs.has(id)) return NOT_FOUND
        return ok(fmtDocument(ctx.db, id, wantsTabs(ctx.url)))
      },
      ID,
    ),
    route(
      'POST',
      '/v1/documents/:target',
      (ctx) => {
        const id = idVerbOf(ctx.params.target ?? '', 'batchUpdate')
        if (id === null) return unknownRoute('POST', ctx.url.pathname)
        const body = bodyOf(ctx, BATCH_UPDATE)
        if (isReply(body)) return body
        return docsBatchUpdate(ctx.db, id, asArr(body.requests), body.writeControl)
      },
      { write: true },
    ),
  ]
}

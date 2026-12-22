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
import { createDriveItem, isWellFormedId } from '../drive/item.ts'
import { asObj, asObjArr } from '../wire/json.ts'
import { SLIDE_MIME } from '../wire/mime.ts'
import {
  googleError,
  idVerbOf,
  invalidArgument,
  NOT_FOUND,
  ok,
  unknownRoute,
} from '../wire/reply.ts'
import { slidesBatchUpdate } from './batch.ts'
import { fmtPage, fmtPresentation } from './page.ts'

// The old sim spelled a presentation id and a page id `[^/:]+`.
const ID: RouteOpts = { classes: { id: 'id' } }
const PAGE: RouteOpts = { classes: { id: 'id', pageId: 'id' } }

export function slidesRoutes(): Route[] {
  return [
    route(
      'POST',
      '/v1/presentations',
      (ctx) => {
        const body = asObj(ctx.json())
        const title = String(body.title ?? 'Untitled presentation')
        // A presentationId in the body is the new presentation's id, as the
        // real API takes it, so a case can pin the shape of a real Drive id:
        // [A-Za-z0-9_-], which can hold the `__` a mount's filename uses.
        const given = typeof body.presentationId === 'string' ? body.presentationId : ''
        if (given !== '' && !isWellFormedId(given)) {
          return invalidArgument('Invalid presentation id.')
        }
        // A taken id is refused, as files.create refuses a pinned one, and a
        // minted id steps over one a caller pinned, so neither replaces a file.
        if (given !== '' && (ctx.db.files.has(given) || ctx.db.drives.has(given))) {
          return googleError(409, 'A presentation with that id already exists.', 'ALREADY_EXISTS')
        }
        const item = createDriveItem(
          ctx.db,
          title,
          SLIDE_MIME,
          [],
          Buffer.alloc(0),
          given === '' ? undefined : given,
        )
        const pres = ctx.db.presentations.get(item.id)
        if (pres === undefined) return NOT_FOUND
        return ok(fmtPresentation(pres, item.id))
      },
      { write: true },
    ),
    route(
      'GET',
      '/v1/presentations/:id/pages/:pageId',
      (ctx) => {
        const pres = ctx.db.presentations.get(ctx.params.id ?? '')
        const slide = pres?.slides.find((s) => s.objectId === ctx.params.pageId)
        if (slide === undefined) return NOT_FOUND
        return ok(fmtPage(slide))
      },
      PAGE,
    ),
    route(
      'GET',
      '/v1/presentations/:id',
      (ctx) => {
        const pres = ctx.db.presentations.get(ctx.params.id ?? '')
        if (pres === undefined) return NOT_FOUND
        return ok(fmtPresentation(pres, ctx.params.id ?? ''))
      },
      ID,
    ),
    route(
      'POST',
      '/v1/presentations/:target',
      (ctx) => {
        const id = idVerbOf(ctx.params.target ?? '', 'batchUpdate')
        if (id === null) return unknownRoute('POST', ctx.url.pathname)
        return slidesBatchUpdate(ctx.db, id, asObjArr(asObj(ctx.json()).requests))
      },
      { write: true },
    ),
  ]
}

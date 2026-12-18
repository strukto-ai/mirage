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

import { route } from '../../engine/index.ts'
import type { Ctx, Reply, Route } from '../../engine/index.ts'
import { authenticate, materializeFileSpace, normalizeDavPath, serverNowMs } from './store.ts'
import type { FileSpace } from './store.ts'
import { davError, encodeSegment, quotedEtag } from './xml.ts'

export const DAV_ROOT = '/remote.php/dav'
export const FILES = DAV_ROOT + '/files'
export const UPLOADS = DAV_ROOT + '/uploads'
export const WEBDAV = '/remote.php/webdav'

export interface DavRequest {
  ctx: Ctx
  space: FileSpace
  base: string
  path: string
}

export type DavHandler = (request: DavRequest) => Reply

export function destination(request: DavRequest, value: string | undefined): string | Reply {
  if (!value) return davError(400, 'Destination is required')
  let pathname: string
  try {
    const raw = value.startsWith('/') ? value : new URL(value).pathname
    pathname = decodePath(raw)
  } catch (error) {
    if (!(error instanceof URIError || error instanceof TypeError)) throw error
    return davError(400, 'Invalid Destination')
  }
  return addressedPath(request, pathname, false)
}

export function decodePath(raw: string): string {
  return raw
    .split('/')
    .map((part) => {
      const decoded = decodeURIComponent(part)
      if (decoded.includes('/')) throw new URIError('Encoded path separator')
      return decoded
    })
    .join('/')
}

export function addressedPath(
  request: DavRequest,
  pathname: string,
  searchScope: boolean,
): string | Reply {
  const normalized = normalizeDavPath(pathname)
  if (normalized === null) return davError(400, 'Invalid DAV path')
  const path =
    request.ctx.runPrefix && normalized.startsWith(request.ctx.runPrefix + '/')
      ? normalized.slice(request.ctx.runPrefix.length)
      : normalized
  if (!searchScope && (path === WEBDAV || path.startsWith(WEBDAV + '/'))) {
    return path.slice(WEBDAV.length) || '/'
  }
  const prefix = searchScope && path.startsWith('/files/') ? '/files' : FILES
  if (!path.startsWith(prefix + '/')) return davError(400, 'Expected a DAV files path')
  const [username, ...segments] = path.slice(prefix.length + 1).split('/')
  if (username !== request.space.username) return davError(403, 'Different DAV user')
  return '/' + segments.join('/')
}

export function etagHeaders(etag: string): Record<string, string> {
  return { ETag: quotedEtag(etag), 'OC-ETag': quotedEtag(etag) }
}

export function davRoute(
  method: string,
  path: string,
  base: string,
  fn: DavHandler,
  write = false,
): Route {
  return route(
    method,
    path,
    (ctx) => {
      const nowMs = serverNowMs(ctx.clock)
      const date = new Date(nowMs).toUTCString()
      const reply = dispatch(ctx, base, fn, Math.floor(nowMs / 1000), write)
      return { ...reply, headers: { ...reply.headers, Date: date } }
    },
    { write },
  )
}

function dispatch(ctx: Ctx, base: string, fn: DavHandler, now: number, write: boolean): Reply {
  const db = ctx.sql
  const username = authenticate(db, ctx.tenant, ctx.headers)
  if (username === null) {
    const reply = davError(401, 'Authentication required')
    return {
      ...reply,
      headers: { ...reply.headers, 'WWW-Authenticate': 'Basic realm="Nextcloud"' },
    }
  }
  if (ctx.params.user !== undefined && ctx.params.user !== username)
    return davError(403, 'Different DAV user')
  const path = normalizeDavPath(ctx.params.path ?? '/')
  if (path === null || /%2f/i.test(ctx.url.pathname)) return davError(400, 'Invalid DAV path')
  const space = { db, tenant: ctx.tenant, username, now }
  if (write) materializeFileSpace(space)
  const addressed = base === FILES || base === UPLOADS ? base + '/' + encodeSegment(username) : base
  return fn({ ctx, space, base: addressed, path })
}

export function missingParent(): Reply {
  return davError(409, 'Destination parent is missing or is not a collection')
}

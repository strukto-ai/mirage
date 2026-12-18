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

import { rangeReply, route, transaction } from '../../engine/index.ts'
import type { Ctx, Reply } from '../../engine/index.ts'
import { DEFAULT_CONTENT_TYPE } from './config.ts'
import {
  basename,
  bumpAncestors,
  childPrefix,
  deleteSubtree,
  descendants,
  fileWrite,
  header,
  makeDirectory,
  nodeAt,
  parentPath,
  patchModified,
  readContent,
  relocate,
  subtreeSize,
  writeFile,
} from './store.ts'
import type { DavNode } from './store.ts'
import {
  davError,
  encodeDavHref,
  encodeSegment,
  httpDate,
  patchedResponse,
  propertyResponse,
  quotedEtag,
  requestedMtime,
  requestedProperties,
  requestedSearch,
} from './xml.ts'
import { uploadMethods } from './uploads.ts'
import {
  addressedPath,
  DAV_ROOT,
  davRoute,
  decodePath,
  destination,
  etagHeaders,
  FILES,
  missingParent,
  UPLOADS,
  WEBDAV,
} from './dav.ts'
import type { DavHandler, DavRequest } from './dav.ts'

function missing(): Reply {
  return davError(404, 'Resource not found')
}

function matchesEtag(tags: string, etag: string, weak = false): boolean {
  return tags.split(',').some((tag) => {
    const value = tag.trim()
    return value === '*' || (weak ? value.replace(/^W\//, '') : value) === quotedEtag(etag)
  })
}

function preconditions(ctx: Ctx, node: DavNode | null): Reply | undefined {
  const since = Date.parse(header(ctx.headers, 'if-unmodified-since') ?? '') / 1000
  const match = header(ctx.headers, 'if-match')
  if (
    (node !== null && node.mtime > since) ||
    (match !== undefined && (node === null || !matchesEtag(match, node.etag)))
  ) {
    return davError(412, 'Precondition failed')
  }
  return undefined
}

function href(request: DavRequest, node: DavNode): string {
  return encodeDavHref(request.ctx.runPrefix, request.base, node.path, Boolean(node.isDir))
}

function options(): Reply {
  return {
    status: 200,
    headers: {
      DAV: '1, 3, extended-mkcol, access-control, sabredav-partialupdate',
      Allow: 'OPTIONS, GET, HEAD, PROPFIND, PROPPATCH, PUT, MKCOL, DELETE, COPY, MOVE, SEARCH',
      'MS-Author-Via': 'DAV',
    },
  }
}

function propfind(request: DavRequest): Reply {
  const { ctx, space, path } = request
  const depth = header(ctx.headers, 'depth') ?? '1'
  if (depth === 'infinity') return davError(403, 'Only Depth 0 and 1 are supported')
  if (depth !== '0' && depth !== '1') return davError(400, 'Invalid Depth header')
  const node = nodeAt(space, path)
  if (node === null) return missing()
  const properties = requestedProperties(ctx.body)
  if (properties === null) return davError(400, 'Invalid PROPFIND body')
  const children = node.isDir && depth === '1' ? descendants(space, path, 1) : []
  return propertyResponse(space, [node, ...children], (entry) => href(request, entry), properties)
}

function get({ ctx, space, path }: DavRequest): Reply {
  const node = nodeAt(space, path)
  if (node === null) return missing()
  const headers = { ...etagHeaders(node.etag), 'Last-Modified': httpDate(node.mtime) }
  const noneMatch = header(ctx.headers, 'if-none-match')
  if (noneMatch !== undefined && matchesEtag(noneMatch, node.etag, true)) {
    return { status: 304, headers }
  }
  if (node.isDir) return { status: 200, body: Buffer.alloc(0), headers }
  const reply = rangeReply(
    ctx.headers,
    readContent(space, path),
    node.contentType ?? DEFAULT_CONTENT_TYPE,
  )
  return { ...reply, headers: { ...reply.headers, ...headers, 'Accept-Ranges': 'bytes' } }
}

function put({ ctx, space, path }: DavRequest): Reply {
  const node = nodeAt(space, path)
  if (node?.isDir) return davError(409, 'Cannot write a collection')
  if (!nodeAt(space, parentPath(path))?.isDir) return davError(404, 'Parent collection not found')
  const refused = preconditions(ctx, node)
  if (refused !== undefined) return refused
  const etag = transaction(space.db, () =>
    writeFile(space, path, fileWrite(ctx, ctx.body, space.now), space.now),
  )
  return { status: node === null ? 201 : 204, headers: etagHeaders(etag) }
}

function mkcol({ space, path }: DavRequest): Reply {
  if (nodeAt(space, path) !== null) return davError(405, 'Resource already exists')
  if (!nodeAt(space, parentPath(path))?.isDir) return missingParent()
  transaction(space.db, () => makeDirectory(space, path, space.now))
  return { status: 201 }
}

function del({ ctx, space, path }: DavRequest): Reply {
  if (path === '/') return davError(403, 'Cannot delete the files root')
  const node = nodeAt(space, path)
  if (node === null) return missing()
  const refused = preconditions(ctx, node)
  if (refused !== undefined) return refused
  transaction(space.db, () => {
    deleteSubtree(space, path)
    bumpAncestors(space, path, space.now)
  })
  return { status: 204 }
}

function proppatch(request: DavRequest): Reply {
  const { ctx, path, space } = request
  const node = nodeAt(space, path)
  if (node === null) return missing()
  const refused = preconditions(ctx, node)
  if (refused !== undefined) return refused
  const mtime = requestedMtime(ctx.body)
  if (mtime === null) return davError(400, 'Expected DAV:lastmodified in PROPPATCH')
  patchModified(space, path, mtime)
  return patchedResponse(href(request, node))
}

function transfer(request: DavRequest, move: boolean): Reply {
  const { ctx, space, path } = request
  const source = nodeAt(space, path)
  if (source === null) return missing()
  const target = destination(request, header(ctx.headers, 'destination'))
  if (typeof target !== 'string') return target
  if (
    path === target ||
    target.startsWith(childPrefix(path)) ||
    path.startsWith(childPrefix(target))
  ) {
    return davError(403, 'Source and destination overlap')
  }
  if (!nodeAt(space, parentPath(target))?.isDir) return missingParent()
  const prior = nodeAt(space, target)
  if (prior !== null && header(ctx.headers, 'overwrite') === 'F')
    return davError(412, 'Destination already exists')
  const depth = header(ctx.headers, 'depth') ?? 'infinity'
  if (!move && depth !== '0' && depth !== 'infinity') return davError(400, 'Invalid Depth header')
  relocate(space, path, target, space.now, move, !move && depth === '0')
  return { status: prior === null ? 201 : 204 }
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function search(request: DavRequest): Reply {
  const { ctx, space } = request
  const query = requestedSearch(ctx.body)
  if (query === null) return davError(400, 'Invalid SEARCH body')
  // Mirage sends a decoded /files scope. A full DAV href uses URI segments.
  const path = searchScope(request, query.href)
  if (typeof path !== 'string') return path
  const scope = nodeAt(space, path)
  if (scope === null) return missing()
  if (!scope.isDir) return davError(500, 'Search is only supported on directories')
  const prefix = childPrefix(path)
  const nodes =
    query.depth === 0
      ? []
      : descendants(space, path, query.depth).filter(
          (node) => node.path.slice(prefix.length).split('/').length <= query.depth,
        )
  const ordered = nodes.map((node) => ({
    node,
    name: basename(node.path),
    size: node.isDir ? subtreeSize(space, node.path) : node.size,
  }))
  ordered.sort(
    (a, b) =>
      compare(a.name, b.name) ||
      a.node.mtime - b.node.mtime ||
      a.size - b.size ||
      compare(a.node.path, b.node.path),
  )
  const page = ordered.slice(query.offset, query.offset + query.limit).map(({ node }) => node)
  const base = FILES + '/' + encodeSegment(space.username)
  return propertyResponse(space, page, (node) => href({ ...request, base }, node), 'search')
}

function searchScope(request: DavRequest, raw: string): string | Reply {
  const short =
    raw.startsWith('/files/') ||
    (request.ctx.runPrefix !== '' && raw.startsWith(request.ctx.runPrefix + '/files/'))
  if (short) {
    const literal = addressedPath(request, raw, true)
    if (
      typeof literal !== 'string' ||
      nodeAt(request.space, literal) !== null ||
      !raw.includes('%')
    ) {
      return literal
    }
  }
  try {
    return addressedPath(
      request,
      decodePath(raw.startsWith('/') ? raw : new URL(raw).pathname),
      true,
    )
  } catch (error) {
    if (!(error instanceof URIError || error instanceof TypeError)) throw error
    return short ? davError(404, 'Search scope not found') : davError(400, 'Invalid search scope')
  }
}

function status(): Reply {
  return {
    status: 200,
    body: {
      installed: true,
      maintenance: false,
      needsDbUpgrade: false,
      version: '30.0.0.0',
      versionstring: '30.0.0',
      edition: '',
      productname: 'Nextcloud',
    },
  }
}

const filesMethods: [string, DavHandler, boolean][] = [
  ['OPTIONS', options, false],
  ['PROPFIND', propfind, false],
  ['GET', get, false],
  ['PUT', put, true],
  ['MKCOL', mkcol, true],
  ['DELETE', del, true],
  ['PROPPATCH', proppatch, true],
  ['COPY', (request) => transfer(request, false), true],
  ['MOVE', (request) => transfer(request, true), true],
]

export function nextcloudRoutes() {
  return [
    route('GET', '/status.php', status),
    ...[DAV_ROOT, DAV_ROOT + '/'].flatMap((path) => [
      davRoute('OPTIONS', path, DAV_ROOT, options),
      davRoute('SEARCH', path, DAV_ROOT, search),
    ]),
    ...[FILES, WEBDAV].flatMap((base) => {
      const root = base === FILES ? FILES + '/:user' : WEBDAV
      return [root, root + '/*path'].flatMap((path) =>
        filesMethods.map(([method, fn, write]) => davRoute(method, path, base, fn, write)),
      )
    }),
    ...[UPLOADS + '/:user', UPLOADS + '/:user/*path'].flatMap((path) =>
      [['OPTIONS', options, false] satisfies [string, DavHandler, boolean], ...uploadMethods].map(
        ([method, fn, write]) => davRoute(method, path, UPLOADS, fn, write),
      ),
    ),
  ]
}

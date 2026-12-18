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

import { transaction } from '../../engine/index.ts'
import type { Reply } from '../../engine/index.ts'
import {
  assemble,
  chunkList,
  deleteUpload,
  fileWrite,
  header,
  nodeAt,
  openUpload,
  parentPath,
  uploadAt,
  writeChunk,
  writeFile,
} from './store.ts'
import { destination, etagHeaders, missingParent } from './dav.ts'
import type { DavRequest } from './dav.ts'
import { davError, encodeDavHref, uploadResponse } from './xml.ts'

interface UploadRequest extends DavRequest {
  id: string
  chunk: string | undefined
}

type UploadHandler = (request: UploadRequest) => Reply

function uploadPath(request: DavRequest, handler: UploadHandler): Reply {
  const [id, chunk, extra] = request.path.slice(1).split('/')
  if (!id || extra !== undefined) return davError(404, 'Upload not found')
  return handler({ ...request, id, chunk })
}

function mkcol({ space, id, chunk, ctx }: UploadRequest): Reply {
  if (chunk !== undefined) return davError(409, 'Expected an upload collection')
  if (uploadAt(space, id) !== null) return davError(405, 'Upload already exists')
  openUpload(space, id, header(ctx.headers, 'destination') ?? null, space.now)
  return { status: 201 }
}

function put({ space, id, chunk, ctx }: UploadRequest): Reply {
  if (uploadAt(space, id) === null) return davError(404, 'Upload not found')
  if (chunk === undefined || chunk === '.file') return davError(405, 'Expected a chunk name')
  return { status: writeChunk(space, id, chunk, ctx.body) ? 204 : 201 }
}

function move(request: UploadRequest): Reply {
  const { space, id, chunk, ctx } = request
  if (chunk !== '.file' || uploadAt(space, id) === null) return davError(404, 'Upload not found')
  const target = destination(request, header(ctx.headers, 'destination'))
  if (typeof target !== 'string') return target
  const prior = nodeAt(space, target)
  if (prior?.isDir) return davError(400, 'Cannot write a collection')
  const parent = nodeAt(space, parentPath(target))
  if (parent === null) return missingParent()
  if (!parent.isDir) return davError(415, 'Destination parent is not a collection')
  if (prior !== null && header(ctx.headers, 'overwrite') === 'F')
    return davError(412, 'Destination already exists')
  const content = assemble(space, id)
  const length = header(ctx.headers, 'oc-total-length')
  if (length !== undefined && /^\d+$/.test(length) && content.length !== Number(length)) {
    return davError(400, 'Assembled size does not match OC-Total-Length')
  }
  const etag = transaction(space.db, () => {
    const etag = writeFile(space, target, fileWrite(ctx, content, space.now), space.now)
    deleteUpload(space, id)
    return etag
  })
  return { status: prior === null ? 201 : 204, headers: etagHeaders(etag) }
}

function del({ space, id, chunk }: UploadRequest): Reply {
  if (chunk !== undefined || uploadAt(space, id) === null) return davError(404, 'Upload not found')
  transaction(space.db, () => deleteUpload(space, id))
  return { status: 204 }
}

function propfind({ ctx, space, base, id, chunk }: UploadRequest): Reply {
  const upload = uploadAt(space, id)
  if (chunk !== undefined || upload === null) return davError(404, 'Upload not found')
  const chunks = header(ctx.headers, 'depth') === '0' ? [] : chunkList(space, id)
  return uploadResponse(
    encodeDavHref(ctx.runPrefix, base, '/' + id, true),
    upload.createdAt,
    chunks.map(({ name, size }) => ({
      href: encodeDavHref(ctx.runPrefix, base, '/' + id + '/' + name, false),
      size,
    })),
  )
}

const methods: [string, UploadHandler, boolean][] = [
  ['MKCOL', mkcol, true],
  ['PUT', put, true],
  ['MOVE', move, true],
  ['DELETE', del, true],
  ['PROPFIND', propfind, false],
]

export const uploadMethods = methods.map(
  ([method, handler, write]): [string, (request: DavRequest) => Reply, boolean] => [
    method,
    (request) => uploadPath(request, handler),
    write,
  ],
)

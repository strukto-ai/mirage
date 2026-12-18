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

import type { Headers } from '../../engine/index.ts'

function header(headers: Headers, name: string): string | undefined {
  const value = headers[name]
  return Array.isArray(value) ? value.join(',') : value
}

const CRLF = '\r\n'

export class ChunkedBodyError extends Error {}

export function decodeChunked(headers: Headers, body: Buffer): Buffer {
  const encoding = header(headers, 'content-encoding')
  const sha = header(headers, 'x-amz-content-sha256')
  const chunked = encoding?.split(',').some((value) => value.trim().toLowerCase() === 'aws-chunked')
  if (chunked !== true && sha?.startsWith('STREAMING-') !== true) return body

  const chunks: Buffer[] = []
  let offset = 0
  while (offset < body.length) {
    const lineEnd = body.indexOf(CRLF, offset)
    if (lineEnd < 0) break
    const line = body.toString('latin1', offset, lineEnd)
    const hex = /^([\da-f]+)(?:;.*)?$/i.exec(line)?.[1]
    if (hex === undefined) break
    const size = Number.parseInt(hex, 16)
    offset = lineEnd + CRLF.length
    if (size === 0) {
      // The final chunk's size line is followed by trailers and a blank line.
      while (offset < body.length) {
        const end = body.indexOf(CRLF, offset)
        if (end < 0) break
        if (end === offset && end + CRLF.length === body.length) return Buffer.concat(chunks)
        if (!body.toString('latin1', offset, end).includes(':')) break
        offset = end + CRLF.length
      }
      break
    }
    if (size > body.length - offset - CRLF.length) break
    const end = offset + size
    if (body.toString('latin1', end, end + CRLF.length) !== CRLF) break
    chunks.push(body.subarray(offset, end))
    offset = end + CRLF.length
  }

  throw new ChunkedBodyError('Invalid aws-chunked request body')
}

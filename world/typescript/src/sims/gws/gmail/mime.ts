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

import type { GmailHeader } from '../store/types.ts'

export function b64url(data: Buffer): string {
  return data.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

export function b64urlDecode(data: string): Buffer {
  return Buffer.from(data.replace(/-/g, '+').replace(/_/g, '/'), 'base64')
}

interface MimePart {
  headers: Map<string, string>
  /** Every header line, a repeated one's each, by lower-case name. */
  lines: [string, string][]
  body: Buffer
}

interface ParsedAttachment {
  filename: string
  mimeType: string
  data: Buffer
}

export interface ParsedMessage {
  headers: GmailHeader[]
  bodyText: string
  attachments: ParsedAttachment[]
}

function splitMime(raw: Buffer): MimePart {
  let sep = raw.indexOf('\r\n\r\n')
  let sepLen = 4
  if (sep === -1) {
    sep = raw.indexOf('\n\n')
    sepLen = 2
  }
  const lines: [string, string][] = []
  const head = sep === -1 ? raw.toString('utf-8') : raw.subarray(0, sep).toString('utf-8')
  for (const line of head.split(/\r?\n/)) {
    const last = lines.at(-1)
    if ((line.startsWith(' ') || line.startsWith('\t')) && last !== undefined) {
      last[1] = `${last[1]} ${line.trim()}`
      continue
    }
    const colon = line.indexOf(':')
    if (colon === -1) continue
    lines.push([line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim()])
  }
  return {
    headers: new Map(lines),
    lines,
    body: sep === -1 ? Buffer.alloc(0) : raw.subarray(sep + sepLen),
  }
}

function decodePartBody(part: MimePart): Buffer {
  const cte = (part.headers.get('content-transfer-encoding') ?? '').toLowerCase()
  if (cte === 'base64') {
    return Buffer.from(part.body.toString('ascii').replace(/\s+/g, ''), 'base64')
  }
  // 7bit/8bit: trim the trailing CRLF the MIME serialization appends.
  let body = part.body
  while (body.length > 0 && (body[body.length - 1] === 10 || body[body.length - 1] === 13)) {
    body = body.subarray(0, body.length - 1)
  }
  return body
}

function filenameOf(part: MimePart): string {
  const disposition = part.headers.get('content-disposition') ?? ''
  const m = /filename="?([^";]+)"?/.exec(disposition)
  if (m !== null) return m[1] as string
  const n = /name="?([^";]+)"?/.exec(part.headers.get('content-type') ?? '')
  return n === null ? '' : (n[1] as string)
}

const WANTED_HEADERS = [
  'From',
  'To',
  'Cc',
  'Bcc',
  'Reply-To',
  'Subject',
  'Date',
  'Message-ID',
  'In-Reply-To',
  'References',
]

// Parses the constrained MIME the adapters and mirage's send path emit:
// either a single text/plain message or multipart/mixed with one text part
// and base64 attachment parts.
export function parseRfc822(raw: Buffer): ParsedMessage {
  const top = splitMime(raw)
  const headers: GmailHeader[] = []
  for (const name of WANTED_HEADERS) {
    for (const [key, value] of top.lines) {
      if (key === name.toLowerCase()) headers.push({ name, value })
    }
  }
  const contentType = top.headers.get('content-type') ?? 'text/plain'
  if (!contentType.toLowerCase().startsWith('multipart/')) {
    return { headers, bodyText: decodePartBody(top).toString('utf-8'), attachments: [] }
  }
  const m = /boundary=(?:"([^"]+)"|([^;]+))/.exec(contentType)
  if (m === null) throw new Error('missing MIME boundary')
  const boundary = `--${((m[1] ?? m[2]) as string).trim()}`
  let bodyText = ''
  const attachments: ParsedAttachment[] = []
  const text = top.body
  let from = text.indexOf(boundary)
  while (from !== -1) {
    const start = from + boundary.length
    if (text.subarray(start, start + 2).toString() === '--') break
    const next = text.indexOf(boundary, start)
    if (next === -1) break
    let chunk = text.subarray(start, next)
    while (chunk.length > 0 && (chunk[0] === 10 || chunk[0] === 13)) chunk = chunk.subarray(1)
    const part = splitMime(chunk)
    const partType = (part.headers.get('content-type') ?? 'text/plain').split(';')[0]?.trim() ?? ''
    const filename = filenameOf(part)
    if (filename !== '') {
      attachments.push({ filename, mimeType: partType, data: decodePartBody(part) })
    } else if (partType === 'text/plain' || partType === '') {
      bodyText = decodePartBody(part).toString('utf-8')
    }
    from = next
  }
  return { headers, bodyText, attachments }
}

// Multipart/related upload: one JSON metadata part followed by the media.
export function parseMultipartRelated(
  body: Buffer,
  contentType: string,
): { metadata: string; media: Buffer; mediaType: string | null } {
  const m = /boundary=(?:"([^"]+)"|([^;]+))/.exec(contentType)
  if (m === null) throw new Error('missing multipart boundary')
  const boundary = Buffer.from('--' + ((m[1] ?? m[2]) as string).trim())
  const parts: Buffer[] = []
  let start = -1
  // Only a delimiter line separates parts. Keep the media as bytes throughout.
  for (
    let at = body.indexOf(boundary);
    at !== -1;
    at = body.indexOf(boundary, at + boundary.length)
  ) {
    if (at !== 0 && body[at - 1] !== 10) continue
    let end = at + boundary.length
    const closing = body[end] === 45 && body[end + 1] === 45
    if (closing) end += 2
    while (body[end] === 32 || body[end] === 9) end += 1
    const crlf = body[end] === 13 && body[end + 1] === 10
    if (!crlf && body[end] !== 10 && !(closing && end === body.length)) continue
    if (start !== -1) parts.push(body.subarray(start, at))
    if (closing) break
    if (parts.length === 2) throw new Error('expected closing multipart boundary')
    start = end
  }
  const [metadata, media] = parts
  if (metadata === undefined || media === undefined) throw new Error('expected two multipart parts')
  const payload = relatedPart(media)
  return {
    metadata: relatedPart(metadata).body.toString('utf-8'),
    media: payload.body,
    mediaType: payload.type,
  }
}

// The delimiter lines contribute one line break on each side of the part.
function relatedPart(part: Buffer): { body: Buffer; type: string | null } {
  const newline = part[0] === 13 ? '\r\n' : '\n'
  // The headers end at the first blank line, whichever break they use; latin1 keeps one unit a byte.
  const blank = /\r?\n\r?\n/.exec(part.toString('latin1'))
  if (blank === null || part.subarray(-newline.length).toString() !== newline) {
    throw new Error('invalid multipart framing')
  }
  const head = part.subarray(0, blank.index).toString('utf-8')
  const found = /^content-type:\s*([^;\r\n]+)/im.exec(head)
  return {
    body: part.subarray(blank.index + blank[0].length, -newline.length),
    type: found === null ? null : (found[1] as string).trim(),
  }
}

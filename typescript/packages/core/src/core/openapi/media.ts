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

import { FORM_MEDIA, JSON_MEDIA, MULTIPART_MEDIA, OCTET_MEDIA, TEXT_MEDIA } from './constants.ts'
import type { OpenAPIPart } from './types.ts'
import { getLogger } from '../../utils/log.ts'

const logger = getLogger('mirage.core.openapi.media')

export type BodyKind = 'json' | 'form' | 'multipart' | 'raw'

/** A media type without its parameters, lower case. */
export function baseOf(media: string): string {
  return (media.split(';')[0] ?? '').trim().toLowerCase()
}

/**
 * How a body of this media type is sent: as JSON, a URL-encoded form,
 * multipart parts, or any other type's bytes as given; null for an
 * operation without a body.
 */
export function bodyKind(media: string | null): BodyKind | null {
  if (media === null) return null
  const base = baseOf(media)
  if (base === JSON_MEDIA || base === 'text/json' || base.endsWith('+json')) return 'json'
  if (base === FORM_MEDIA) return 'form'
  if (base === MULTIPART_MEDIA) return 'multipart'
  return 'raw'
}

/** Media types of files, even one whose bytes read as text. */
const FILE = /^(?:audio|font|image|video)\/|^application\/pdf$/

/** An answer's text, less its last newline; null for a file: one its type says it is, or bytes that are not UTF-8 of a type that names no text. */
export function answerText(media: string, body: Uint8Array): string | null {
  const named = bodyKind(media) === 'json' || isText(media)
  if (!named && body.length > 0 && FILE.test(baseOf(media))) return null
  try {
    const text = new TextDecoder('utf-8', { fatal: !named }).decode(body)
    if (named || !text.includes('\0')) return text.endsWith('\n') ? text.slice(0, -1) : text
  } catch (error) {
    logger.debug?.(`an answer is no UTF-8 text: ${String(error)}`)
  }
  return null
}

/** What the files an answer may hold begin with. */
const HEADS: readonly (readonly [RegExp, string])[] = [
  [/^\x89PNG/, 'image/png'],
  [/^\xff\xd8\xff/, 'image/jpeg'],
  [/^GIF8/, 'image/gif'],
  [/^RIFF.{4}WEBP/s, 'image/webp'],
  [/^%PDF/, 'application/pdf'],
]

/** The media type of a file nothing names one for, by what it begins with. */
export function typeOfFile(data: Uint8Array): string {
  const head = new TextDecoder('latin1').decode(data.subarray(0, 12))
  return HEADS.find(([start]) => start.test(head))?.[1] ?? OCTET_MEDIA
}

/** Whether a body of any other type is text a caller writes, rather than a file. */
export function isText(media: string): boolean {
  const base = baseOf(media)
  return base.startsWith('text/') || TEXT_MEDIA.has(base) || /\+(?:xml|yaml)$/.test(base)
}

/**
 * The Content-Type a raw body is sent with: its media type, or
 * `application/octet-stream` for a range such as `*\/*`.
 */
export function sentType(media: string): string {
  return baseOf(media).includes('*') ? OCTET_MEDIA : media
}

/** A name or filename as a multipart header quotes it: `"`, CR and LF percent-encoded, as browsers send them. */
function quoted(text: string): string {
  return text.replaceAll('"', '%22').replaceAll('\r', '%0D').replaceAll('\n', '%0A')
}

/**
 * A `multipart/form-data` body: each part under its own
 * Content-Disposition, with its Content-Type when it has one; `boundary`
 * is the delimiter, which no part may hold.
 */
export function multipartBody(parts: readonly OpenAPIPart[], boundary: string): Uint8Array {
  const encoder = new TextEncoder()
  const chunks: Uint8Array[] = []
  for (const part of parts) {
    let disposition = `form-data; name="${quoted(part.name)}"`
    if (part.filename !== null) disposition += `; filename="${quoted(part.filename)}"`
    let head = `--${boundary}\r\nContent-Disposition: ${disposition}\r\n`
    if (part.contentType !== null) head += `Content-Type: ${part.contentType}\r\n`
    chunks.push(encoder.encode(`${head}\r\n`), part.data, encoder.encode('\r\n'))
  }
  chunks.push(encoder.encode(`--${boundary}--\r\n`))
  const out = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.byteLength, 0))
  let at = 0
  for (const chunk of chunks) {
    out.set(chunk, at)
    at += chunk.byteLength
  }
  return out
}

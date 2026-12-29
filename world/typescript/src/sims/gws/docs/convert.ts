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

// What Drive makes of a document's text and of bytes sent to be one, as live
// Drive did on 2026-12-28.

/** A document's text as Drive exports it to `text/plain`. */
export function plainExport(text: string): string {
  // Drive renders Unicode separators as spaces, except figure and narrow no-break spaces.
  const spaced = text.replaceAll('\t', ' '.repeat(8)).replace(/(?![\u2007\u202f])\p{Z}/gu, ' ')
  // An empty paragraph takes two lines, and none is left at either end.
  const lines = spaced.split(/[\n\v]/).map((line) => (line === '' ? '\r\n' : line))
  // Drive trims whitespace but keeps U+FEFF, counting an initial one as
  // the export's byte order mark. String.trim() would strip it at both ends.
  const body = lines.join('\r\n')
  const keep = /[^ \r\n]/
  const start = body.search(keep)
  if (start < 0) return '\ufeff'
  let end = body.length
  while (!keep.test(body.charAt(end - 1))) end -= 1
  const plain = body.slice(start, end)
  return plain.startsWith('\ufeff') ? plain : `\ufeff${plain}`
}

// Where Markdown would read a character as its own: some marks anywhere, the
// rest only where a list, a rule, an entity or a link would start.
const MARKS =
  /[!#$*<>[\\\]_`|~]|&(?=[a-z])|(?<!\S)[-+=]|(?<=^\d+)[.)](?= )|(?<=\bhttps?):(?=\/\/)|(?<=\bwww)\./gim

/** A document's text as Drive exports it to `text/markdown`. */
export function markdownExport(text: string): string {
  return text
    .replaceAll('\v', '\n')
    .replace(MARKS, '\\$&')
    .replace(/\n+/g, (breaks) => (breaks === '\n' ? '  \n' : '\n\n'))
}

/** The types a new document takes its text from; the last is no type at all. */
export const CREATED_TEXT = ['text/plain', 'application/octet-stream']
/** The types a document's text may be replaced from: created from these, a CSV
 * is a sheet and JSON is refused. */
export const UPLOADED_TEXT = [...CREATED_TEXT, 'text/csv', 'application/json']
const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

/** Bytes as the text of a document, or null where they are no text. */
export function textOfUpload(bytes: Buffer): string | null {
  if (bytes.subarray(0, 5).toString('latin1') === '%PDF-') return null
  try {
    return UTF8.decode(bytes)
      .replace(/\r\n?/g, '\n')
      .replace(/[\f\0]/g, ' ')
  } catch {
    return null
  }
}

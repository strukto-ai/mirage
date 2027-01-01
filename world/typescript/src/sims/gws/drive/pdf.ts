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

import { inflateSync } from 'node:zlib'

const LINES = 54
// The characters across a page: ordinary text at 10 points fits, capitals too.
const COLUMNS = 80
// WinAnsiEncoding's characters from 0x80 to 0x9f, a space where it has none;
// those after them are Latin-1's.
const WIN_ANSI = '€ ‚ƒ„…†‡ˆ‰Š‹Œ Ž  ‘’“”•–—˜™š›œ žŸ'
const STREAM = /<<((?:(?!<<)[^])*?)>>\s*stream\r?\n([^]*?)endstream/g
const SHOWN = /\(((?:\\[^]|[^\\()])*)\)\s*(?:Tj|')|\[((?:\\[^]|[^\]\\])*)\]\s*TJ/g

// A literal string's escapes: a character by its octal code or its letter, and
// any other character as itself.
const ESCAPE = /\\([0-7]{1,3}|[^])/g
const LETTERS: Record<string, string> = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f' }

function unescaped(_: string, code: string): string {
  if (/^[0-7]/.test(code)) return String.fromCharCode(Number.parseInt(code, 8))
  return LETTERS[code] ?? code
}

function ascii85(text: string): Buffer {
  const out: number[] = []
  let group: number[] = []
  const flush = (): void => {
    const short = 5 - group.length
    const filled = [...group, ...new Array<number>(short).fill(84)]
    const value = filled.reduce((sum, digit) => sum * 85 + digit, 0)
    out.push(
      ...[24, 16, 8, 0].map((bits) => Math.floor(value / 2 ** bits) % 256).slice(0, 4 - short),
    )
    group = []
  }
  for (const char of text.slice(0, text.indexOf('~>'))) {
    if (char === 'z') out.push(0, 0, 0, 0)
    else if (char > ' ') group.push(char.charCodeAt(0) - 33)
    if (group.length === 5) flush()
  }
  if (group.length > 0) flush()
  return Buffer.from(out)
}

const texts = new WeakMap<Buffer, string>()

// The text a PDF shows, which is what Drive's search knows of one: each string
// its plain or deflated page streams draw.
export function pdfText(pdf: Buffer): string {
  const held = texts.get(pdf)
  if (held !== undefined) return held
  const parts: string[] = []
  for (const [, dict = '', raw = ''] of pdf.toString('latin1').matchAll(STREAM)) {
    if (/\/(Subtype|Length1|Type)\b/.test(dict)) continue
    let data = dict.includes('ASCII85Decode') ? ascii85(raw) : Buffer.from(raw, 'latin1')
    if (dict.includes('FlateDecode')) {
      try {
        data = inflateSync(data)
      } catch {
        // A stream that does not inflate shows no text; the file's other
        // streams and its name are still searched.
        continue
      }
    }
    for (const [, one, many] of data.toString('latin1').matchAll(SHOWN)) {
      const strings =
        one === undefined ? [...(many ?? '').matchAll(/\(((?:\\[^]|[^\\()])*)\)/g)] : []
      parts.push((one ?? strings.map((s) => s[1]).join('')).replace(ESCAPE, unescaped))
    }
  }
  const text = parts
    .join(' ')
    .replace(/[\x80-\x9f]/g, (char) => WIN_ANSI.charAt(char.charCodeAt(0) - 0x80))
  texts.set(pdf, text)
  return text
}

function winAnsi(char: string): string {
  const at = WIN_ANSI.indexOf(char)
  return at < 0 ? '?' : String.fromCharCode(0x80 + at)
}

// A line broken at its spaces, and inside a word only where one fills a line.
const ROW = new RegExp(`.{0,${String(COLUMNS - 1)}}[^ ](?: +|$)|.{${String(COLUMNS)}}`, 'g')

function wrapped(line: string): string[] {
  return (line.match(ROW) ?? ['']).map((row) => row.trimEnd())
}

// A document exported as PDF: its lines, wrapped, a page at a time. The one
// font it names is WinAnsi, so a character past that is drawn as `?`.
export function pdfOf(text: string): Buffer {
  const shown = text
    .replaceAll('\t', '    ')
    .replaceAll('\v', '\n')
    .replace(/[^\n\x20-\x7e\xa0-\xff]/g, winAnsi)
  const lines = shown
    .split('\n')
    .flatMap(wrapped)
    .map((line) => line.replace(/[()\\]/g, '\\$&'))
  const pages = Array.from({ length: Math.ceil(lines.length / LINES) }, (_, page) =>
    lines.slice(page * LINES, (page + 1) * LINES),
  )
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Kids [${pages.map((_, i) => `${4 + i * 2} 0 R`).join(' ')}] /Count ${pages.length} >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
    ...pages.flatMap((page, i) => {
      const drawn = `BT /F1 10 Tf 13 TL 50 760 Td ${page.map((line) => `(${line}) Tj T*`).join(' ')} ET`
      return [
        '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] ' +
          `/Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + i * 2} 0 R >>`,
        `<< /Length ${Buffer.byteLength(drawn, 'latin1')} >>\nstream\n${drawn}\nendstream`,
      ]
    }),
  ]
  let out = '%PDF-1.4\n'
  const starts = objects.map((body, i) => {
    const start = out.length
    out += `${i + 1} 0 obj\n${body}\nendobj\n`
    return `${String(start).padStart(10, '0')} 00000 n \n`
  })
  const size = objects.length + 1
  out +=
    `xref\n0 ${size}\n0000000000 65535 f \n${starts.join('')}` +
    `trailer\n<< /Size ${size} /Root 1 0 R >>\nstartxref\n${out.length}\n%%EOF\n`
  return Buffer.from(out, 'latin1')
}

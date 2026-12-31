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

export function rstripSlash(s: string): string {
  let end = s.length
  while (end > 0 && s.charCodeAt(end - 1) === 47) end--
  return s.slice(0, end)
}

export function lstripSlash(s: string): string {
  let start = 0
  while (start < s.length && s.charCodeAt(start) === 47) start++
  return s.slice(start)
}

export function stripSlash(s: string): string {
  let start = 0
  let end = s.length
  while (start < end && s.charCodeAt(start) === 47) start++
  while (end > start && s.charCodeAt(end - 1) === 47) end--
  return s.slice(start, end)
}

export function rstripNewlines(s: string): string {
  let end = s.length
  while (end > 0 && s.charCodeAt(end - 1) === 10) end--
  return s.slice(0, end)
}

export function rstripChars(s: string, chars: string): string {
  let end = s.length
  while (end > 0) {
    const unit = s.charCodeAt(end - 1)
    const start = end > 1 && unit >= 0xdc00 && unit < 0xe000 ? end - 2 : end - 1
    if (!chars.includes(s.slice(start, end))) break
    end = start
  }
  return s.slice(0, end)
}

/**
 * Order two strings by Unicode code point, the way Python's `sorted` does.
 *
 * JavaScript's default comparator compares UTF-16 code *units*. Astral
 * characters (U+10000 and up) are stored as a surrogate pair in
 * 0xD800-0xDFFF, so they sort before every BMP character from U+E000 up —
 * while Python puts them after. A directory holding `\u{1F600}.txt` and a
 * U+E000 name therefore lists in opposite orders across the two trees, and
 * any listing compared against a shared integ truth file diverges. See
 * issue #370.
 *
 * There is no Python counterpart because `sorted()` is already code-point
 * ordered; this is the module that makes TypeScript agree with it. Use it
 * for anything a user can see the order of. eslint bans the zero-argument
 * default comparator outright so it cannot creep back.
 */
export function compareCodePoints(a: string, b: string): number {
  if (a === b) return 0
  let i = 0
  let j = 0
  while (i < a.length && j < b.length) {
    const aPoint = a.codePointAt(i) ?? 0
    const bPoint = b.codePointAt(j) ?? 0
    if (aPoint !== bPoint) return aPoint - bPoint
    i += aPoint > 0xffff ? 2 : 1
    j += bPoint > 0xffff ? 2 : 1
  }
  return a.length - i - (b.length - j)
}

/**
 * Order two `/`-separated paths component by component, each compared by
 * code point, so a path sorts right after its parent the way Python's
 * `sorted(key=lambda p: p.split("/"))` and a sorted readdir walk put it.
 */
export function compareComponents(a: string, b: string): number {
  const ca = a.split('/')
  const cb = b.split('/')
  const n = Math.min(ca.length, cb.length)
  for (let i = 0; i < n; i += 1) {
    const order = compareCodePoints(ca[i] ?? '', cb[i] ?? '')
    if (order !== 0) return order
  }
  return ca.length - cb.length
}

/** Whether Python's string methods count a character as white space, a set neither `\s` nor `trim` uses. */
function isSpace(unit: number): boolean {
  if (unit <= 0x20) return (unit >= 0x09 && unit <= 0x0d) || unit >= 0x1c
  if (unit < 0x1680) return unit === 0x85 || unit === 0xa0
  return (
    unit === 0x1680 ||
    (unit >= 0x2000 && unit <= 0x200a) ||
    unit === 0x2028 ||
    unit === 0x2029 ||
    unit === 0x202f ||
    unit === 0x205f ||
    unit === 0x3000
  )
}

/** `text` without the white space it starts with, as `str.lstrip()`. */
export function lstrip(text: string): string {
  let start = 0
  while (start < text.length && isSpace(text.charCodeAt(start))) start++
  return text.slice(start)
}

/** `text` without the white space at either end, as `str.strip()`. */
export function strip(text: string): string {
  let end = text.length
  while (end > 0 && isSpace(text.charCodeAt(end - 1))) end--
  return lstrip(text.slice(0, end))
}

/** The words of `text`, cut at runs of white space, as `str.split()`. */
export function splitWords(text: string): string[] {
  const words: string[] = []
  let start = -1
  for (let at = 0; at <= text.length; at++) {
    const inWord = at < text.length && !isSpace(text.charCodeAt(at))
    if (inWord && start === -1) start = at
    if (!inWord && start !== -1) {
      words.push(text.slice(start, at))
      start = -1
    }
  }
  return words
}

/** `text` with each tab as the spaces to the next column of eight, as `str.expandtabs()`. */
export function expandTabs(text: string): string {
  let out = ''
  let column = 0
  for (const char of text) {
    if (char === '\t') {
      const width = 8 - (column % 8)
      out += ' '.repeat(width)
      column += width
    } else {
      out += char
      column = char === '\n' || char === '\r' ? 0 : column + 1
    }
  }
  return out
}

/** The character at `at`, both halves of an astral one, empty past the end. */
export function charAt(text: string, at: number): string {
  const point = text.codePointAt(at)
  return point === undefined ? '' : String.fromCodePoint(point)
}

/** How many characters `text` holds, as `len()` counts them: a lone surrogate is one. */
export function codePointCount(text: string): number {
  let count = text.length
  for (let at = 0; at < text.length - 1; at++) {
    const unit = text.charCodeAt(at)
    const next = text.charCodeAt(at + 1)
    if (unit >= 0xd800 && unit <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
      count -= 1
      at += 1
    }
  }
  return count
}

/** Whether every character is ASCII, as `str.isascii()`. */
export function isAscii(text: string): boolean {
  for (let at = 0; at < text.length; at++) if (text.charCodeAt(at) > 0x7f) return false
  return true
}

/** Whether a character may start a Python name, as `str.isidentifier()` tells. */
export function startsIdentifier(char: string): boolean {
  return /[\p{XID_Start}_]/u.test(char)
}

/** Whether a character may go on a Python name. */
export function continuesIdentifier(char: string): boolean {
  return /\p{XID_Continue}/u.test(char)
}

/** Whether a character shows on a terminal, as `str.isprintable()` tells. */
export function isPrintable(char: string): boolean {
  return char === ' ' || !/[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}\p{Zs}]/u.test(char)
}

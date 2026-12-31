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

import { describe, expect, it } from 'vitest'
import { headerParameter, parsedate, textPart } from './email.ts'

// Each answer is what Python's email.utils.parsedate_to_datetime reads.
describe('parsedate', () => {
  it.each([
    ['Mon, 5 Jan 2026 23:30:09 -0500', [2026, 1, 5, 23, 30, 9, -300]],
    ['Mon, 5 Jan 2026 23:30:09 -0500 (EST)', [2026, 1, 5, 23, 30, 9, -300]],
    ['Mon, 5 Jan 2026 23:30:09 -0500 (Eastern (US) Time)', [2026, 1, 5, 23, 30, 9, -300]],
    ['5 Jan 2026 23:30 +0530', [2026, 1, 5, 23, 30, 0, 330]],
    ['5 Jan 2026 23:30:00-0500', [2026, 1, 5, 23, 30, 0, -300]],
    ['Monday, 05 January 26 9:05:07 GMT', [2026, 1, 5, 9, 5, 7, 0]],
    ['5 Jan 69 9:05:07 pdt', [1969, 1, 5, 9, 5, 7, -420]],
    ['Mon Jan  5 23:30:00 2026', [2026, 1, 5, 23, 30, 0, null]],
    ['05-Jan-2026 23.30.00 +0000', [2026, 1, 5, 23, 30, 0, 0]],
    ['Mon, 5 Jan 2026 23:30:00 -0000', [2026, 1, 5, 23, 30, 0, null]],
    ['Mon, 5 Jan 2026 23:30:00 XYZ', [2026, 1, 5, 23, 30, 0, null]],
    ['Sat, 29 Feb 2025 10:00:00 +0000', null],
    ['Mon, 5 Jan 2026 24:00:00 +0000', null],
    ['Mon, 5 Jan 2026 23:30:00 +9900', null],
    ['Mon, 5 Foo 2026 23:30:00 +0000', null],
    ['Mon, 5 Jan 2026', null],
    ['2026-01-05T23:30:00Z', null],
    ['', null],
  ])('reads %j', (value, expected) => {
    const date = parsedate(value)
    expect(date === null ? null : Object.values(date)).toEqual(expected)
  })
})

it('writes a header parameter plain, quoted or the RFC 2231 way', () => {
  expect(headerParameter('filename', 'a b.txt')).toBe('filename="a b.txt"')
  expect(headerParameter('filename', 'a"b\\c')).toBe('filename="a\\"b\\\\c"')
  expect(headerParameter('filename', "é'(1)*.txt")).toBe("filename*=utf-8''%C3%A9%27%281%29%2A.txt")
  expect(headerParameter('filename', 'a\r\nb')).toBe("filename*=utf-8''a%0D%0Ab")
})

it('writes a text body as it is, or in base64 when it holds more than ASCII', () => {
  expect(textPart('a\nb')).toEqual([
    'Content-Type: text/plain; charset="utf-8"',
    'Content-Transfer-Encoding: 7bit',
    '',
    'a\r\nb',
  ])
  expect(textPart('é').slice(1)).toEqual(['Content-Transfer-Encoding: base64', '', 'w6k='])
})

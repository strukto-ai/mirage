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
import { bodyKind, multipartBody, sentType } from './media.ts'

describe('bodyKind', () => {
  it.each([
    [null, null],
    ['application/json', 'json'],
    ['Application/JSON; charset=utf-8', 'json'],
    ['application/vnd.api+json', 'json'],
    ['text/json', 'json'],
    ['application/x-www-form-urlencoded', 'form'],
    ['multipart/form-data', 'multipart'],
    ['text/plain', 'raw'],
    ['*/*', 'raw'],
  ])('reads %s as %s', (media, kind) => {
    expect(bodyKind(media)).toBe(kind)
  })
})

describe('sentType', () => {
  it.each([
    ['image/png', 'image/png'],
    ['text/plain; charset=utf-8', 'text/plain; charset=utf-8'],
    ['image/*', 'application/octet-stream'],
    ['*/*', 'application/octet-stream'],
  ])('sends %s as %s', (media, sent) => {
    expect(sentType(media)).toBe(sent)
  })
})

describe('multipartBody', () => {
  it('quotes names and types each part', () => {
    const text = (value: string): Uint8Array => new TextEncoder().encode(value)
    const body = multipartBody(
      [
        { name: 'title', data: text('T'), filename: null, contentType: null },
        {
          name: 'fi"le',
          data: new Uint8Array([0, 1]),
          filename: 'a\r\n"b.bin',
          contentType: 'image/png',
        },
      ],
      'B',
    )
    expect([...body]).toEqual([
      ...text(
        '--B\r\nContent-Disposition: form-data; name="title"\r\n\r\nT\r\n' +
          '--B\r\nContent-Disposition: form-data; name="fi%22le"; ' +
          'filename="a%0D%0A%22b.bin"\r\nContent-Type: image/png\r\n\r\n',
      ),
      0,
      1,
      ...text('\r\n--B--\r\n'),
    ])
  })

  it('makes an empty body only its closing delimiter', () => {
    expect(new TextDecoder().decode(multipartBody([], 'B'))).toBe('--B--\r\n')
  })
})

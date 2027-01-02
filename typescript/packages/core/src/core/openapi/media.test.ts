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
import { answerText, bodyKind, multipartBody, sentType, typeOfFile } from './media.ts'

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

describe('answerText', () => {
  it.each([
    ['application/pdf', '%PDF-1.4\n', null],
    ['Image/PNG; q=1', 'text', null],
    ['font/woff2', 'text', null],
    ['image/png', '', ''],
    ['image/svg+xml', '<svg/>\n', '<svg/>'],
    ['text/csv', 'a,b\n', 'a,b'],
    ['application/octet-stream', 'text', 'text'],
    ['', '%PDF-1.4', '%PDF-1.4'],
  ])('reads %j holding %j as %j', (media, body, text) => {
    expect(answerText(media, new TextEncoder().encode(body))).toBe(text)
  })
})

describe('typeOfFile', () => {
  it.each([
    ['\x89PNG\r\n', 'image/png'],
    ['\xff\xd8\xff\xe0', 'image/jpeg'],
    ['GIF89a', 'image/gif'],
    ['RIFF\n\x00\xff\x00WEBPVP8 ', 'image/webp'],
    ['%PDF-1.7', 'application/pdf'],
    ['RIFF\n\x00\xff\x00WAVE', 'application/octet-stream'],
    [' %PDF-1.7', 'application/octet-stream'],
    ['', 'application/octet-stream'],
  ])('names a file that begins with %j %s', (head, media) => {
    const bytes = Uint8Array.from(head, (char) => char.charCodeAt(0))
    expect(typeOfFile(bytes)).toBe(media)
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

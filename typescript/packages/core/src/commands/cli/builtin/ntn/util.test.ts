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

import { expect, it } from 'vitest'
import { NotionClient } from '../../../../core/notion/client.ts'
import { HttpNotionTransport } from '../../../../core/notion/transport.ts'
import { API_VERSION } from '../../../../core/notion/constants.ts'
import {
  contentOrStdin,
  firstText,
  notionTransport,
  parseJsonText,
  propertyCell,
  rustDebug,
  uploadOutput,
  type NtnClient,
} from './util.ts'
import { NTN } from './index.ts'

const ENC = new TextEncoder()
const DEC = new TextDecoder()

it('takes Markdown from the flag, then the pipe', async () => {
  async function* streamed(): AsyncIterable<Uint8Array> {
    yield await Promise.resolve(ENC.encode('# str'))
    yield ENC.encode('eamed')
  }
  expect(await contentOrStdin('# inline', ENC.encode('piped'))).toBe('# inline')
  expect(await contentOrStdin(undefined, ENC.encode('# piped'))).toBe('# piped')
  expect(await contentOrStdin(undefined, streamed())).toBe('# streamed')
  await expect(contentOrStdin(undefined, null)).rejects.toThrow('--content or on stdin')
})

it('applies the line version to the install config, and refuses a client without one', () => {
  const client = NTN.client({ apiKey: 'k' }) as NtnClient
  expect(notionTransport(client, {})).toBe(client.transport)
  expect(notionTransport(client, { notion_version: '' })).toBe(client.transport)
  expect(notionTransport(client, { notion_version: API_VERSION })).toBe(client.transport)
  const pinned = NTN.client({ apiKey: 'k', apiVersion: '2022-06-28' }) as NtnClient
  expect(notionTransport(pinned, { notion_version: '2022-06-28' })).toBe(pinned.transport)
  expect(notionTransport(pinned, { notion_version: API_VERSION })).not.toBe(pinned.transport)
  expect(pinned.config?.apiVersion).toBe('2022-06-28')
  const bare = new NotionClient(new HttpNotionTransport({ apiKey: 'k' }))
  expect(() => notionTransport(bare, { notion_version: '2099-01-01' })).toThrow(
    'ntn: the client carries no account config',
  )
})

it('leaves an absent value of an upload row empty', () => {
  const upload = { id: 'u1', filename: 'a.txt', status: 'pending' }
  expect(DEC.decode(uploadOutput(upload, false))).toBe('u1\ta.txt\tpending\t\t\t\t\n')
  expect(DEC.decode(uploadOutput(upload, true))).toBe(
    '{\n  "filename": "a.txt",\n  "id": "u1",\n  "status": "pending"\n}\n',
  )
})

it.each([
  ['a quote', 'say "hi"', '"say \\"hi\\""'],
  ['a backslash', 'a\\b', '"a\\\\b"'],
  ['breaks and a tab', 'one\ntwo\r\tthree', '"one\\ntwo\\r\\tthree"'],
  ['controls', 'bell\x07del\x7f', '"bell\\u{7}del\\u{7f}"'],
  ['non-ASCII', 'café', '"café"'],
])('quotes %s as Rust does', (_name, text, quoted) => {
  expect(rustDebug(text)).toBe(quoted)
})

it('refuses a missing leading operand', () => {
  expect(firstText(['a', 'b'], 'page id')).toBe('a')
  expect(() => firstText([], 'page id')).toThrow('page id is required')
})

it.each([
  [{ type: 'title', title: [{ plain_text: 'Hi' }] }, 'Hi'],
  [{ type: 'checkbox', checkbox: true }, '✓'],
  [{ type: 'checkbox', checkbox: false }, ''],
  [{ type: 'number', number: 3.0 }, '3'],
  [{ type: 'number', number: 2.5 }, '2.5'],
  [{ type: 'number', number: null }, ''],
  [{ type: 'number', number: true }, ''],
  [{ type: 'select', select: { name: 'Done' } }, 'Done'],
  [{ type: 'status', status: null }, ''],
  [{ type: 'multi_select', multi_select: [{ name: 'a' }, { name: 'b' }] }, 'a, b'],
  [{ type: 'people', people: null }, ''],
  [{ type: 'date', date: { start: '2026-02-03' } }, '2026-02-03'],
  [{ type: 'date', date: null }, ''],
  [{ type: 'url', url: 'https://x.example' }, 'https://x.example'],
  [{ type: 'email', email: null }, ''],
  [{ type: 'formula', formula: false }, ''],
  [{ type: 'unique_id', unique_id: 7 }, '7'],
  ['not a property', ''],
])('renders %j as %j', (prop, cell) => {
  expect(propertyCell(prop)).toBe(cell)
})

it('wants a JSON object', () => {
  expect(parseJsonText('', '--properties')).toEqual({})
  expect(parseJsonText('{"a": 1}', '--properties')).toEqual({ a: 1 })
  expect(() => parseJsonText('{', '--properties')).toThrow('--properties must be valid JSON')
  expect(() => parseJsonText('[1]', '--properties')).toThrow('--properties must be a JSON object')
})

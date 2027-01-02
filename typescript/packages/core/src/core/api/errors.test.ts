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

import { expect, it, vi } from 'vitest'
import { onLog } from '../../test-utils.ts'
import { errorBody, headerSecrets, withoutSecrets } from './errors.ts'

it('reads a JSON object and nothing else', () => {
  expect(errorBody('{"error": "gone"}')).toEqual({ error: 'gone' })
  expect(errorBody('[1]')).toEqual({})
  const diagnostic = vi.fn()
  const stopLog = onLog('mirage.core.api.errors', 'debug', diagnostic)
  expect(errorBody('<html>s3cret</html>')).toEqual({})
  stopLog()
  expect(diagnostic.mock.calls).toEqual([['an error body is not JSON']])
})

it.each([
  ['as it is', 'no a/b+c="d" here'],
  ['percent-encoded', 'no a%2Fb%2Bc%3D%22d%22 here'],
  ['percent-encoded in lower case', 'no a%2fb%2bc%3d%22d%22 here'],
  ['as PHP escapes it', String.raw`no a\/b+c=\"d\" here`],
  ['as Java escapes it', String.raw`no a/b\u002bc\u003D\u0022d\u0022 here`],
])('masks a credential written %s', (_, text) => {
  expect(withoutSecrets(text, ['a/b+c="d"'])).toBe('no *** here')
})

it('masks each character JSON has a short escape for', () => {
  const said = String.raw`"a\b\f\n\r\t\"/\\z"`
  const secret = JSON.parse(said) as string
  expect(withoutSecrets(said, [secret])).toBe('"***"')
  expect(withoutSecrets(`no ${secret}`, [secret])).toBe('no ***')
})

it('masks one that holds another whole, and nothing for none', () => {
  expect(withoutSecrets('Bearer abc, abc, ab', ['abc', 'Bearer abc', ''])).toBe('***, ***, ab')
  expect(withoutSecrets('.* é', ['.*', 'é'])).toBe('*** ***')
  expect(withoutSecrets('as it was', [''])).toBe('as it was')
})

it('takes the value of a header for a credential by its name', () => {
  const headers = {
    authorization: 'Bearer one',
    'X-Service-Key': 'two',
    'x-auth-token': 'three four',
    Cookie: 'sid=five',
    'Notion-Version': '2026-03-11',
    Accept: 'text/plain',
  }
  expect(headerSecrets(headers)).toEqual(['Bearer one', 'one', 'two', 'three four', 'sid=five'])
})

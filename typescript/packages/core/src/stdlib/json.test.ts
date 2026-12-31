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
import { asciiJson, sortedJson } from './json.ts'

it('writes the keys of every object in code-point order', () => {
  const value = { '\u{1f600}': 1, '\ue000': 2, b: [{ z: 1, a: 2 }], '10': 0, '9': 0 }
  expect(sortedJson(value)).toBe('{"10":0,"9":0,"b":[{"a":2,"z":1}],"\ue000":2,"\u{1f600}":1}')
  expect(sortedJson({ b: 1, a: 2 }, 2)).toBe('{\n  "a": 2,\n  "b": 1\n}')
})

it('escapes every character past ASCII, as json.dumps does', () => {
  expect(asciiJson({ é: '\u{1f600}\x7f~' })).toBe('{"\\u00e9":"\\ud83d\\ude00\\u007f~"}')
})

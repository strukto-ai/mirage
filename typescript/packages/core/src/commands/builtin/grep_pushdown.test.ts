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

import { specOf } from '../spec/builtins.ts'
import { FlagView } from '../spec/flag_view.ts'
import { parseFlags } from './generic/grep.ts'
import { compiledHints, searchTerms } from './grep_pushdown.ts'
import { openGrep, streamConfig } from './grep_stream.ts'

it('rejects an incomplete query if any alternative is too short', () => {
  expect(searchTerms(['long', 'ab'])).toBeNull()
  expect(searchTerms(['long', 'abc'])).toEqual(['long', 'abc'])
})

describe('containing hints', () => {
  it.each<[string, string, boolean, boolean, [string[], boolean] | null]>([
    ['ada\nbob', 'u', true, false, [['ada', 'bob'], true]],
    ['conn.*refused', '', false, false, [['refused'], false]],
    ['Conn.*TOMORROW', 'iu', false, true, [['tomorrow'], false]],
    ['Conn.*REFUSED', 'iu', false, true, null],
    ['a.b', '', false, false, null],
    ['café', 'iu', true, true, null],
    ['ada', 'iu', true, true, [['ada'], true]],
    ['sun', 'iu', true, true, null],
    ['sun', 'i', true, true, [['sun'], true]],
    ['tie', 'iu', true, true, null],
    ['TIE', 'iu', true, true, null],
    ['ada\ntie', 'iu', true, true, null],
    ['tie', 'u', true, false, [['tie'], true]],
    ['tie', 'i', true, true, [['tie'], true]],
  ])('asks %j (flags %j)', async (pattern, flags, w, i, expected) => {
    const view = new FlagView(
      { extended_regexp: true, word_regexp: w, ignore_case: i },
      specOf('grep'),
    )
    const config = streamConfig(parseFlags(view), pattern, flags.includes('u'), 'containing')
    const [stream] = await openGrep(config)
    try {
      const hint = compiledHints(stream).containing
      expect(hint === null ? null : [hint.texts, hint.whole_word]).toEqual(expected)
    } finally {
      stream.close()
    }
  })
})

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
import { encodeText } from '../../../../shell/bytes.ts'
import { byteLines } from './patch.ts'
import { parseRules, whitespaceErrors } from './whitespace.ts'

describe('whitespaceErrors', () => {
  it.each<[string, string, string | undefined, string]>([
    // Each as git 2.50.1 prints it.
    [
      'a\nb\nc\n',
      'a \nb\n \tc\n        d\n\te \n',
      undefined,
      'f:1: trailing whitespace.\n+a \nf:3: space before tab in indent.\n+ \tc\nf:5: trailing whitespace.\n+\te \n',
    ],
    [
      'a\n',
      'a\n   \t x \t\n \t\n\t y\n',
      undefined,
      'f:2: trailing whitespace, space before tab in indent.\n+   \t x \t\nf:3: trailing whitespace.\n+ \t\n',
    ],
    [
      'a\n',
      'a\n======= foo\n>>>>>>> \n<<<<<<<\tz\n<<<<<<<< y\n<<<<<<<x\n|||||||\n',
      undefined,
      'f:2: leftover conflict marker\nf:3: leftover conflict marker\nf:3: trailing whitespace.\n+>>>>>>> \nf:4: leftover conflict marker\nf:7: leftover conflict marker\n',
    ],
    [
      'a\n',
      'a\n\n\t\n',
      undefined,
      'f:3: trailing whitespace.\n+\t\nf:2: new blank line at EOF.\n',
    ],
    ['a\n\nb\n', 'a\n\n', undefined, 'f:2: new blank line at EOF.\n'],
    ['a\n\n', 'a\n\nc\n\n', undefined, ''],
    ['a\n', '\n\n', undefined, ''],
    ['a\n', 'a\nz ', undefined, 'f:2: trailing whitespace.\n+z \n'],
    [
      'a\n',
      'a\r\n\r\n',
      undefined,
      'f:1: trailing whitespace.\n+a\r\nf:2: trailing whitespace.\n+\r\nf:2: new blank line at EOF.\n',
    ],
    ['a\n', 'x\r\ny \r\n', 'cr-at-eol', 'f:2: trailing whitespace.\n+y \r\n'],
    ['a\n', 'a \n \tb\n\n', '-trailing-space', 'f:2: space before tab in indent.\n+ \tb\n'],
    ['a\n', 'a \nb\n\n', '-blank-at-eol', 'f:3: new blank line at EOF.\n'],
    [
      'a\n',
      'a\n    b\n   c\n\t    d\n        e\n',
      'indent-with-non-tab,tabwidth=4',
      'f:2: indent with spaces.\n+    b\nf:4: indent with spaces.\n+\t    d\nf:5: indent with spaces.\n+        e\n',
    ],
    ['a\n', 'a\n\te \n', 'tab-in-indent', 'f:2: trailing whitespace, tab in indent.\n+\te \n'],
    [
      'a\n',
      'a\n \tb\n\t \tc\n',
      'tab-in-indent',
      'f:2: space before tab in indent.\n+ \tb\nf:3: space before tab in indent, tab in indent.\n+\t \tc\n',
    ],
    ['a\n', 'a\n\t\nb \n', '-blank-at-eol,tab-in-indent', 'f:2: tab in indent.\n+\t\n'],
    ['a\n', 'b \n', 'bogus', 'f:1: trailing whitespace.\n+b \n'],
  ])('prints what git prints: %j to %j under %s', (old, fresh, config, printed) => {
    const lines = [old, fresh].map((text) => byteLines(encodeText(text))) as [string[], string[]]
    expect(whitespaceErrors('f', ...lines, parseRules(config))).toBe(printed)
  })

  it('refuses both kinds of indent', () => {
    expect(() => parseRules('tab-in-indent indent-with-non-tab')).toThrow(
      'cannot enforce both tab-in-indent',
    )
  })
})

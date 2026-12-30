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
import { STDIN_OPERAND } from '../../commands/builtin/utils/constants.ts'
import { PathSpec } from '../../types.ts'
import { namedBy, stdinOperands } from './command_line.ts'

describe('what a command line names', () => {
  it.each([
    ['cat', 3],
    ['split', 1],
    ['ls', 0],
  ])('%s reads standard input at up to %i leading dashes', (name, leading) => {
    expect(stdinOperands(name, 3)).toBe(leading)
  })

  it('takes the files its options name but not standard input', () => {
    const named = PathSpec.fromStrPath('/data/patterns')
    expect(namedBy({ file: [named, STDIN_OPERAND], output: named, count: '3' })).toEqual([
      named,
      named,
    ])
  })
})

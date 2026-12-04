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
import { LineFacts, PathSpec } from '../../../../types.ts'
import { specOf } from '../../../spec/builtins.ts'
import { FlagView } from '../../../spec/flag_view.ts'
import type { FlagValue } from '../../../spec/types.ts'
import { BUILDERS } from './compressors.ts'

it('binds each program', () => {
  expect(BUILDERS.map((b) => b.name).sort()).toEqual([
    'bunzip2',
    'bzcat',
    'bzip2',
    'lzcat',
    'lzma',
    'unlzma',
    'unxz',
    'xz',
    'xzcat',
  ])
})

it.each([
  ['xz', { list: true }, false],
  ['xz', { compress: true, list: true }, false],
  ['xz', { list: true, compress: true }, true],
  ['unxz', { test: true }, false],
  ['xz', { list: true, stdout: true }, false],
  ['bzip2', { test: true }, false],
  ['bzip2', {}, true],
] as const)(
  'a %s line writes unless the mode typed last only reads: %o',
  (name, flags: Readonly<Record<string, FlagValue>>, writes) => {
    const builder = BUILDERS.find((b) => b.name === name)
    const facts = builder?.facts
    if (facts === undefined || facts instanceof LineFacts) throw new Error(`${name} has no facts`)
    const operands = [PathSpec.fromStrPath('/d/f.xz')]
    expect(facts(new FlagView(flags, specOf(name)), operands).writes).toBe(writes)
  },
)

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

import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { DiskAccessor } from '../../../accessor/disk.ts'
import { spec, tmpRoot } from '../../../../tests/test-utils.ts'
import { exists } from './exists.ts'

let root: string
let accessor: DiskAccessor
let cleanup: () => void

beforeEach(() => {
  ;({ root, accessor, cleanup } = tmpRoot('mirage-core-disk-exists-'))
})
afterEach(() => {
  cleanup()
})

describe('core/disk/fs/exists', () => {
  it('returns true for an existing file', async () => {
    await writeFile(join(root, 'x'), '')
    expect(await exists(accessor, spec('/x'))).toBe(true)
  })
  it('returns false for a missing file', async () => {
    expect(await exists(accessor, spec('/nope'))).toBe(false)
  })
})

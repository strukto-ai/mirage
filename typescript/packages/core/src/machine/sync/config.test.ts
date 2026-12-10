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

import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { checkMountSync, DEFAULT_EXCLUDE, dumpMountSync } from './config.ts'

interface GlobCase {
  pattern: string
  error: string | null
}

interface ConfigCase {
  sync: Record<string, unknown>
  exclude: string[] | null
  error: string | null
}

const SYNC_GLOBS = JSON.parse(
  readFileSync(new URL('../../../../../../integ/config/sync-globs.json', import.meta.url), 'utf8'),
) as { grammar: GlobCase[]; default_exclude: string[]; configs: ConfigCase[] }
const GLOB_CASES = SYNC_GLOBS.grammar

describe('checkMountSync', () => {
  it.each(['lifecycle', 'command'])('fills the glob defaults for %s', (mode) => {
    expect(checkMountSync(mode)).toEqual({ mode, exclude: [...DEFAULT_EXCLUDE], include: [] })
  })

  it('fills empty globs for never', () => {
    expect(checkMountSync('never')).toEqual({ mode: 'never', exclude: [], include: [] })
  })

  it('uses the shared default exclude list', () => {
    expect([...DEFAULT_EXCLUDE]).toEqual(SYNC_GLOBS.default_exclude)
  })

  it.each(SYNC_GLOBS.configs.map((c) => [JSON.stringify(c.sync), c] as const))(
    'follows the shared config case %s',
    (_, c) => {
      if (c.error === null) {
        expect(checkMountSync(c.sync).exclude).toEqual(c.exclude)
      } else {
        expect(() => checkMountSync(c.sync)).toThrow(/must not exclude \.git/)
      }
    },
  )

  it.each([
    [null, /must be lifecycle/],
    [false, /use sync: never/],
    [{ mode: 'never', exclude: ['data/**'] }, /never does not accept non-empty/],
    [{ mode: 'never', include: ['data/**'] }, /never does not accept non-empty/],
    ['live', /mode/],
    [{}, /mode/],
    [{ mode: 'command', unknown: true }, /unknown/],
    [{ mode: 'command', ignore: [] }, /ignore/],
    [{ mode: 'command', exclude: null }, /exclude/],
    [{ mode: 'command', exclude: '**' }, /exclude/],
    [{ mode: 'command', exclude: [1] }, /exclude\.0/],
    [{ mode: 'command', include: null }, /include/],
    [{ mode: 'command', include: [true] }, /include\.0/],
    [{ mode: 'command', include: ['!node_modules/**'] }, /include\.0.*start with !/],
    [{ mode: 'command', exclude: ['!node_modules/**'] }, /exclude\.0.*start with !/],
    [{ mode: 'command', exclude: [''] }, /exclude\.0.*must not be empty/],
    [{ mode: 'command', include: [''] }, /include\.0.*must not be empty/],
  ])('rejects invalid input %j', (value, message) => {
    expect(() => checkMountSync(value)).toThrow(message)
  })

  it('round-trips never with empty lists', () => {
    const empty = { mode: 'never', exclude: [], include: [] }
    expect(dumpMountSync(checkMountSync(empty))).toEqual(empty)
  })

  it('preserves glob order and keeps the normalized result independent of the input', () => {
    const include = ['vendor/node_modules/**', '.cache/**']
    const result = checkMountSync({ mode: 'lifecycle', include, exclude: ['*.tmp'] })
    include.reverse()
    expect(result).toEqual({
      mode: 'lifecycle',
      include: ['vendor/node_modules/**', '.cache/**'],
      exclude: ['*.tmp'],
    })
  })

  describe.each(['exclude', 'include'])('%s follows the guest glob grammar', (field) => {
    it.each(GLOB_CASES.map((c) => [JSON.stringify(c.pattern), c] as const))('%s', (_, c) => {
      // Keep .git so a glob that matches it tests the grammar alone.
      const value = {
        mode: 'command',
        ...(field === 'exclude' ? { include: ['.git'] } : {}),
        [field]: [c.pattern],
      }
      if (c.error === null) {
        expect(checkMountSync(value)[field as 'exclude' | 'include']).toEqual([c.pattern])
      } else {
        expect(() => checkMountSync(value)).toThrow(new RegExp(`${field}\\.0`))
      }
    })
  })
})

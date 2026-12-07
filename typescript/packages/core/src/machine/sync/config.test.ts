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
import { checkMountSync, dumpMountSync } from './config.ts'
import { SyncModeNotImplementedError } from './errors.ts'

describe('checkMountSync', () => {
  it.each(['lifecycle', 'command', 'never'])('fills the glob defaults for %s', (mode) => {
    expect(checkMountSync(mode)).toEqual({ mode, ignore: [], include: [] })
  })

  it.each([
    [null, /must be lifecycle/],
    [false, /use sync: never/],
    [{ mode: 'never', ignore: ['data/**'] }, /never does not accept non-empty/],
    [{ mode: 'never', include: ['data/**'] }, /never does not accept non-empty/],
    ['live', /mode/],
    [{}, /mode/],
    [{ mode: 'command', unknown: true }, /unknown/],
    [{ mode: 'command', ignore: null }, /ignore/],
    [{ mode: 'command', ignore: '**' }, /ignore/],
    [{ mode: 'command', ignore: [1] }, /ignore\.0/],
    [{ mode: 'command', include: null }, /include/],
    [{ mode: 'command', include: [true] }, /include\.0/],
    [{ mode: 'command', include: ['!node_modules/**'] }, /include\.0.*start with !/],
    [{ mode: 'command', ignore: ['!node_modules/**'] }, /ignore\.0.*start with !/],
    [{ mode: 'command', ignore: [''] }, /ignore\.0.*must not be empty/],
    [{ mode: 'command', include: [''] }, /include\.0.*must not be empty/],
  ])('rejects invalid input %j', (value, message) => {
    expect(() => checkMountSync(value)).toThrow(message)
  })

  it('round-trips never with empty lists', () => {
    const empty = { mode: 'never', ignore: [], include: [] }
    expect(dumpMountSync(checkMountSync(empty))).toEqual(empty)
  })

  it('preserves glob order and keeps the normalized result independent of the input', () => {
    const include = ['vendor/node_modules/**', '.cache/**']
    const result = checkMountSync({ mode: 'lifecycle', include, ignore: ['*.tmp'] })
    include.reverse()
    expect(result).toEqual({
      mode: 'lifecycle',
      include: ['vendor/node_modules/**', '.cache/**'],
      ignore: ['*.tmp'],
    })
    expect(Object.isFrozen(result)).toBe(true)
    expect(Object.isFrozen(result.include)).toBe(true)
  })
})

it('keeps machine sync refusals identifiable and preserves their details', () => {
  const unsupported = new SyncModeNotImplementedError('lifecycle', '/workspace')
  expect(unsupported).toMatchObject({
    name: 'SyncModeNotImplementedError',
    code: 'sync_mode_not_implemented',
    mode: 'lifecycle',
    prefix: '/workspace',
  })
})

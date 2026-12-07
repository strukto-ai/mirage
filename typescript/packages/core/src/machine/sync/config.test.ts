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

import { describe, expect, expectTypeOf, it } from 'vitest'
import { checkMountSync } from './config.ts'
import { SyncConflictError, SyncModeNotImplementedError } from './errors.ts'
import type {
  CapturedDelta,
  DurableSqlDriver,
  GuestChangeTracker,
  GuestHelperRequest,
  GuestHelperResponse,
  GuestSyncTransport,
  ScratchPolicy,
  SyncScheduler,
} from './types.ts'

describe('checkMountSync', () => {
  it.each(['lifecycle', 'command'])('fills the glob defaults for %s', (mode) => {
    expect(checkMountSync(mode)).toEqual({ mode, ignore: [], include: [] })
  })

  it.each([
    [null, /must be lifecycle/],
    ['live', /mode/],
    [{}, /mode/],
    [{ mode: 'command', unknown: true }, /unknown/],
    [{ mode: 'command', ignore: null }, /ignore/],
    [{ mode: 'command', ignore: '**' }, /ignore/],
    [{ mode: 'command', ignore: [1] }, /ignore\.0/],
    [{ mode: 'command', include: null }, /include/],
    [{ mode: 'command', include: [true] }, /include\.0/],
    [{ mode: 'command', include: ['!node_modules/**'] }, /include\.0.*start with !/],
  ])('rejects invalid input %j', (value, message) => {
    expect(() => checkMountSync(value)).toThrow(message)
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
  const paths = ['src/index.ts']
  const conflict = new SyncConflictError('/workspace', 3, paths)
  paths.push('README.md')
  expect(conflict).toMatchObject({
    name: 'SyncConflictError',
    code: 'sync_conflict',
    prefix: '/workspace',
    baseRev: 3,
    paths: ['src/index.ts'],
  })
})

it('types host scheduling, durable barriers, and guest I/O independently', () => {
  expectTypeOf<DurableSqlDriver['flush']>().toEqualTypeOf<(() => Promise<void>) | undefined>()
  expectTypeOf<DurableSqlDriver['sync']>().toEqualTypeOf<(() => Promise<void>) | undefined>()
  expectTypeOf<SyncScheduler['scheduleFlushAt']>().toEqualTypeOf<
    (epochMs: number) => Promise<void>
  >()
  expectTypeOf<SyncScheduler['cancelFlush']>().toEqualTypeOf<() => Promise<void>>()
  expectTypeOf<GuestSyncTransport['execHelper']>().toEqualTypeOf<
    (request: GuestHelperRequest) => Promise<GuestHelperResponse>
  >()
  expectTypeOf<GuestSyncTransport['streamFromGuest']>().toEqualTypeOf<
    (remotePath: string) => Promise<ReadableStream<Uint8Array>>
  >()
  expectTypeOf<GuestChangeTracker['captureDiff']>().toEqualTypeOf<
    (sinceRev: number, scratchPolicy: ScratchPolicy) => Promise<CapturedDelta>
  >()
})

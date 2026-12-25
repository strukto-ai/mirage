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

import { confirmMissing } from '../../../errors/fs.ts'
import { IOResult } from '../../../io/types.ts'
import { FileStat, FileType, PathSpec } from '../../../types.ts'
import type { DispatchFn } from '../../../runtime/types.ts'
import { CycleError } from '../../../utils/path.ts'
import {
  defaultPaths,
  dispatchStat,
  dotRefusal,
  followedTarget,
  linkFollow,
  linkTarget,
  readHitADir,
  resolvePathStat,
  walkSpelling,
} from './paths.ts'

/** Fake op dispatcher answering stat and readdir independently. */
function dispatcher(
  statAnswer: FileStat | Error,
  readdirAnswer: string[] | Error,
): { fn: DispatchFn; ops: string[] } {
  const ops: string[] = []
  const fn = ((op: string, _scope: PathSpec): Promise<[unknown, IOResult]> => {
    ops.push(op)
    const answer = op === 'stat' ? statAnswer : readdirAnswer
    if (answer instanceof Error) return Promise.reject(answer)
    return Promise.resolve([answer, new IOResult()])
  }) as unknown as DispatchFn
  return { fn, ops }
}

function spec(virtual: string): PathSpec {
  return new PathSpec({ virtual, directory: virtual, vfsPath: '' })
}

function enoent(path: string): Error {
  return Object.assign(new Error(`no such file: ${path}`), { code: 'ENOENT' })
}

describe('resolvePathStat', () => {
  it('answers from stat alone when the backend can see the path', async () => {
    const stat = new FileStat({ name: 'sub', type: FileType.DIRECTORY })
    const { fn, ops } = dispatcher(stat, new Error('readdir must not be reached'))
    expect(await resolvePathStat(fn, spec('/data/sub'))).toBe(stat)
    expect(ops).toEqual(['stat'])
  })

  // A stat's miss is final, as a lookup's ENOENT is: the store's stat
  // describes a directory deeper keys imply, so no listing is asked.
  it('reads a stat miss as absence without a listing', async () => {
    const { fn, ops } = dispatcher(enoent('/data/sub'), new Error('readdir must not be reached'))
    expect(await resolvePathStat(fn, spec('/data/sub'))).toBeNull()
    expect(ops).toEqual(['stat'])
  })

  // The store said the key holds no directory either, so the listing a plain
  // miss needs is not asked.
  it('reads a confirmed miss as absence without a listing', async () => {
    const path = spec('/data/nope')
    const missing = confirmMissing(path, () => true) as Error
    const { fn, ops } = dispatcher(missing, new Error('readdir must not be reached'))
    expect(await resolvePathStat(fn, path)).toBeNull()
    expect(ops).toEqual(['stat'])
  })

  // Mapping a permission or capability failure to "not there" would report a
  // path that exists as missing, so it propagates instead.
  it('does not read a permission error as absence', async () => {
    const denied = Object.assign(new Error('permission denied'), { code: 'EACCES' })
    const { fn } = dispatcher(denied, [])
    await expect(resolvePathStat(fn, spec('/data/locked'))).rejects.toThrow('permission denied')
  })
})

const MISSING = Object.assign(new Error('missing'), { code: 'ENOENT' })
const looping = (path: string): string => {
  throw new CycleError(path)
}

// A dispatcher answering nothing for a stat is a miss to a probe written
// against a stat that raises.
it('reads a stat that answers nothing as a miss', async () => {
  const fn = (() => Promise.resolve([null, new IOResult()])) as unknown as DispatchFn
  await expect(dispatchStat(fn)(spec('/data/f'))).rejects.toMatchObject({ code: 'ENOENT' })
})

// A failed read is a directory's only when its stat says so: a stat that
// finds nothing ends the probe, and one that answers decides.
it('asks only the stat after a failed read', async () => {
  const path = spec('/data/d/f')
  const missing = () => Promise.reject(MISSING)
  const directory = () => Promise.resolve(new FileStat({ name: 'f', type: FileType.DIRECTORY }))
  expect(await readHitADir(missing, path, MISSING)).toBe(false)
  expect(await readHitADir(directory, path, MISSING)).toBe(true)
})

// A denied key may name a directory of an object store, which keeps no modes.
// Any other store refuses the open itself.
it.each([
  [null, 'EACCES', true],
  [0o700, 'EACCES', false],
  [0o700, 'EPERM', false],
])('lets a refused open stand where the store keeps modes (%s, %s)', async (mode, code, hit) => {
  const directory = () =>
    Promise.resolve(new FileStat({ name: 'd', type: FileType.DIRECTORY, mode }))
  const denied = Object.assign(new Error('refused'), { code })
  expect(await readHitADir(directory, spec('/data/d'), denied)).toBe(hit)
})

// With no link in the workspace there is nothing to follow or read.
it('follows and reads no link without a link view', () => {
  expect([linkFollow(null), linkTarget(null), linkTarget(undefined)]).toEqual([null, null, null])
})

// The typed spelling names the path while its dots simplify to it; a path
// derived from it carries the spelling but is shown as itself, and a loop
// met while following its links spells nothing.
it('keeps the typed spelling only while it names the path', () => {
  const typed = PathSpec.fromStrPath('/data/a/../f', undefined, '/')
  expect(typed.dotted).toBe('/data/a/../f')
  expect(walkSpelling(typed, null)).toBe('/data/a/../f')
  const derived = new PathSpec({
    virtual: '/data/x/f',
    directory: '/data/x',
    vfsPath: 'x/f',
    dotted: '/data/a/../f',
  })
  expect(walkSpelling(derived, null)).toBe('/data/x/f')
  expect(walkSpelling(derived, looping)).toBe('/data/x/f')
})

// Read as typed, links before `..`, as the open walked it: `l/..` through a
// link to /data/d/e is /data/d, not /data; with no link view the target is
// itself, and a loop of links names itself. Mirrors test_paths.py.
it('names the file the links of a target lead to', () => {
  const typed = PathSpec.fromStrPath('/data/l/..', undefined, '/')
  const follow = (path: string): string => path.replace('/data/l', '/data/d/e')
  expect(followedTarget(typed, follow)).toBe('/data/d')
  expect(followedTarget(typed, null)).toBe(typed.virtual)
  expect(followedTarget(typed, looping)).toBe(typed.virtual)
})

it('refuses a dot walk through a link loop as ELOOP', async () => {
  const typed = PathSpec.fromStrPath('/data/lnk/../f', undefined, '/')
  const stat = () => Promise.resolve(new FileStat({ name: 'd', type: FileType.DIRECTORY }))
  expect((await dotRefusal(stat, typed, looping))?.code).toBe('ELOOP')
})

// The shell's default operand is the cwd when a command is given none.
it('defaults the operands to the cwd', () => {
  const given = [spec('/data/f')]
  expect(defaultPaths(given, '/w')).toBe(given)
  expect(defaultPaths([], '/w').map((p) => p.virtual)).toEqual(['/w'])
})

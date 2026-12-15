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
  isImplicitDir,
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

  // On a prefix store a directory is not an object, so the point lookup
  // misses what the listing would show. Measured on every integ target: s3,
  // gridfs, hf, nextcloud and the Graph backends all answer here.
  it('resolves an implicit directory through readdir', async () => {
    const { fn, ops } = dispatcher(enoent('/data/sub'), ['/data/sub/a.txt'])
    const stat = await resolvePathStat(fn, spec('/data/sub'))
    expect(stat?.type).toBe(FileType.DIRECTORY)
    expect(stat?.name).toBe('sub')
    expect(ops).toEqual(['stat', 'readdir'])
  })

  // A prefix store answers a missing path with an empty listing rather than
  // raising, so the listing being empty is what separates absence from an
  // implicit directory.
  it('reports absence only when both channels come back empty', async () => {
    const { fn } = dispatcher(enoent('/data/nope'), [])
    expect(await resolvePathStat(fn, spec('/data/nope'))).toBeNull()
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

  it('treats a raising readdir as absence too', async () => {
    const { fn } = dispatcher(enoent('/data/nope'), enoent('/data/nope'))
    expect(await resolvePathStat(fn, spec('/data/nope'))).toBeNull()
  })

  // Mapping a permission or capability failure to "not there" would report a
  // path that exists as missing, so it propagates instead.
  it('does not read a permission error as absence', async () => {
    const denied = Object.assign(new Error('permission denied'), { code: 'EACCES' })
    const { fn } = dispatcher(denied, [])
    await expect(resolvePathStat(fn, spec('/data/locked'))).rejects.toThrow('permission denied')
  })
})

const DENIED = Object.assign(new Error('permission denied'), { code: 'EACCES' })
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

// A mount's root has no parent to list, so its own listing decides: anything
// in it makes a directory, a miss makes none, any other failure propagates.
it('reads a mount root as a directory by its own listing', async () => {
  const root = new PathSpec({ virtual: '/data', directory: '/data', vfsPath: '' })
  const listing = (answer: string[] | Error) => () =>
    answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer)
  expect(await isImplicitDir(listing(['/data/a']), root, MISSING)).toBe(true)
  expect(await isImplicitDir(listing([]), root, MISSING)).toBe(false)
  expect(await isImplicitDir(listing(MISSING), root, MISSING)).toBe(false)
  await expect(isImplicitDir(listing(DENIED), root, MISSING)).rejects.toThrow('permission denied')
})

// A read probe whose stat the dispatcher confirmed missing lists no parent:
// the listing could only find a directory that is not there.
it('ends a read probe at a confirmed miss', async () => {
  const path = spec('/data/d/f')
  const listed: string[] = []
  const stat = (probed: PathSpec) => Promise.reject(confirmMissing(probed, () => true))
  const readdir = (parentPath: PathSpec) => {
    listed.push(parentPath.virtual)
    return Promise.resolve([path.virtual])
  }
  expect(await readHitADir(stat, readdir, path, MISSING)).toBe(false)
  expect(listed).toEqual([])
})

// A probe after a failed read never surfaces its own failure: a parent
// listing that fails proves no directory, and the read's error stands.
it('reads a failed listing probe as no directory', async () => {
  const stat = () => Promise.reject(MISSING)
  const readdir = () => Promise.reject(DENIED)
  expect(await readHitADir(stat, readdir, spec('/data/d/f'), MISSING)).toBe(false)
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

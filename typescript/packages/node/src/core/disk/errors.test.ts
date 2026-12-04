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

import { PathSpec } from '@struktoai/mirage-core/types'
import type { FsError } from '@struktoai/mirage-core/errors/types'
import { describe, expect, it } from 'vitest'
import { diskError, diskWalkError } from './errors.ts'

function hostError(code: string, hostPath: string): NodeJS.ErrnoException {
  const err = new Error(`${code}: failed, stat '${hostPath}'`) as NodeJS.ErrnoException
  err.code = code
  err.path = hostPath
  return err
}

describe('core/disk diskError', () => {
  it('replaces the host path with the virtual one', () => {
    const spec = PathSpec.fromStrPath('/data/plain/x.txt')
    const out = diskError(
      hostError('ENOTDIR', '/private/var/folders/tmpabc/plain/x.txt'),
      spec,
    ) as FsError
    expect(out.virtualPath).toBe('/data/plain/x.txt')
    expect(out.message).toBe('/data/plain/x.txt')
    expect(out.message).not.toContain('/private/var')
  })

  it('preserves the errno code so the GNU strerror is unchanged', () => {
    const spec = PathSpec.fromStrPath('/data/a.txt')
    const out = diskError(hostError('EEXIST', '/real/a.txt'), spec) as FsError
    expect(out.code).toBe('EEXIST')
  })

  it('leaves an error with no errno code untouched', () => {
    const spec = PathSpec.fromStrPath('/data/a.txt')
    const boom = new Error('boom')
    expect(diskError(boom, spec)).toBe(boom)
  })
})

// A recursive rm names an entry inside the tree, a recursive mkdir a parent
// above the path it was given; anything else keeps the operand. Mirrors
// test_a_walk_error_names_its_entry_by_the_virtual_path.
describe('core/disk diskWalkError', () => {
  it.each([
    ['/host/d', '/host/d/e/f', '/data/d', '/data/d/e/f'],
    ['/host/d/x/y/z', '/host/d/x', '/data/d/x/y/z', '/data/d/x'],
    ['/host/d', '/host/d', '/data/d', '/data/d'],
    ['/host/d', '/elsewhere/f', '/data/d', '/data/d'],
  ])('a failure under %s naming %s says %s as %s', (host, named, virtual, said) => {
    const out = diskWalkError(hostError('EACCES', named), host, PathSpec.fromStrPath(virtual))
    expect([(out as FsError).code, (out as FsError).virtualPath]).toEqual(['EACCES', said])
    expect((out as FsError).message).not.toContain('/host')
  })

  it('keeps the operand for a failure naming no path', () => {
    const err = new Error('EACCES') as NodeJS.ErrnoException
    err.code = 'EACCES'
    const out = diskWalkError(err, '/host/d', PathSpec.fromStrPath('/data/d')) as FsError
    expect(out.virtualPath).toBe('/data/d')
  })

  it('leaves an error with no errno code untouched', () => {
    const boom = new Error('boom')
    expect(diskWalkError(boom, '/host/d', PathSpec.fromStrPath('/data/d'))).toBe(boom)
  })
})

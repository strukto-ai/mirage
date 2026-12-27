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
import { materialize } from '../io/types.ts'
import { Channel } from './console/types.ts'
import { FD_BOTH, FD_CLOSE } from './constants.ts'
import {
  badDescriptorLine,
  descriptorOf,
  namedDescriptor,
  Recorder,
  unsupportedDescriptor,
} from './descriptors.ts'
import { getRedirects } from './helpers.ts'
import { Redirect, RedirectKind, type TSNodeLike } from './types.ts'
import { parse } from './parse/parse.ts'

function redirects(line: string): Redirect[] {
  const node = parse(line).namedChildren[0] as TSNodeLike
  return getRedirects(node)[1]
}

describe('redirect parser keeps the descriptor as typed', () => {
  const cases: [string, number, unknown, RedirectKind][] = [
    ['echo x > f', 1, 'f', RedirectKind.STDOUT],
    ['echo x 2> f', 2, 'f', RedirectKind.STDERR],
    ['echo x 2>&1', 2, 1, RedirectKind.STDERR_TO_STDOUT],
    ['echo x >&2', 1, 2, RedirectKind.STDOUT],
    ['echo x >&-', 1, FD_CLOSE, RedirectKind.STDOUT],
    ['echo x 2>&-', 2, FD_CLOSE, RedirectKind.STDERR],
    ['echo x <&-', 0, FD_CLOSE, RedirectKind.STDIN],
    ['echo x <&0', 0, 0, RedirectKind.STDIN],
    ['echo x 3> f', 3, 'f', RedirectKind.STDOUT],
    ['echo x 3< f', 3, 'f', RedirectKind.STDIN],
    ['echo x <&3', 0, 3, RedirectKind.STDIN],
    ['echo x >&3', 1, 3, RedirectKind.STDOUT],
    ['echo x 2>&3', 2, 3, RedirectKind.STDERR],
    ['echo x 3>&1', 3, 1, RedirectKind.STDOUT],
    ['echo x 3>&-', 3, FD_CLOSE, RedirectKind.STDOUT],
    ['echo x &> f', FD_BOTH, 'f', RedirectKind.STDOUT],
    ['echo x >& f', 1, 'f', RedirectKind.DUP_OUTPUT],
  ]
  for (const [line, fd, target, kind] of cases) {
    it(line, () => {
      const [r] = redirects(line)
      expect([r?.fd, r?.target, r?.kind]).toEqual([fd, target, kind])
    })
  }

  it('append and clobber flags', () => {
    expect(redirects('echo x >> f')[0]?.append).toBe(true)
    expect(redirects('echo x >| f')[0]?.clobber).toBe(true)
    expect(redirects('echo x &>> f')[0]?.append).toBe(true)
  })
})

describe('unsupportedDescriptor', () => {
  it('accepts every descriptor and the two sentinels', () => {
    for (const line of [
      'echo x > f',
      'echo x 2>&1',
      'echo x >&-',
      'echo x <&-',
      'echo x &> f',
      'echo x >&2',
      'echo x 1>&1',
      'cat < f',
      'echo x 3> f',
      'echo x 3< f',
      'echo x <&3',
      'echo x >&3',
      'echo x 2>&3',
      'echo x 3>&1',
      'echo x 3>&-',
      'echo x > f 4>&1',
    ]) {
      expect(unsupportedDescriptor(redirects(line))).toBeNull()
    }
    expect(new TextDecoder().decode(badDescriptorLine(3))).toBe('bash: 3: Bad file descriptor\n')
  })
})

describe('descriptor paths', () => {
  it.each<[string, number | null]>([
    ['/dev/stdin', 0],
    ['/dev/stdout', 1],
    ['/dev/stderr', 2],
    ['/dev/fd/0', 0],
    ['/dev/fd/2', 2],
    ['/dev/fd/3', 3],
    ['/dev/fd/9', null],
    ['/dev/fd/x', null],
    ['/dev/fd/', null],
    ['/dev/null', null],
    ['/proc/self/fd/2', 2],
    ['/proc/self/fd/9', null],
    ['/proc/1/fd/2', null],
  ])('%s names descriptor %s', (path, fd) => {
    expect(descriptorOf(path, (n) => n === 3)).toBe(fd)
  })

  it('duplicates the descriptor a redirect names by path', () => {
    const none = (): boolean => false
    expect(namedDescriptor(new Redirect({ fd: 1, target: '/dev/stderr' }), none)).toEqual([
      new Redirect({ fd: 1, target: 2, kind: RedirectKind.DUP_OUTPUT }),
    ])
    expect(namedDescriptor(new Redirect({ fd: FD_BOTH, target: '/dev/stdout' }), none)).toEqual([
      new Redirect({ fd: 1, target: 1, kind: RedirectKind.DUP_OUTPUT }),
      new Redirect({ fd: 2, target: 1, kind: RedirectKind.DUP_OUTPUT }),
    ])
    expect(
      namedDescriptor(new Redirect({ fd: 0, target: '/dev/fd/0', kind: RedirectKind.STDIN }), none),
    ).toEqual([new Redirect({ fd: 0, target: 0, kind: RedirectKind.DUP_INPUT })])
    expect(namedDescriptor(new Redirect({ fd: 1, target: '/tmp/f' }), none)).toBeNull()
  })
})

it('a recorder forgets one channel and records on', async () => {
  const recorder = new Recorder()
  const encoder = new TextEncoder()
  await recorder.emit(Channel.STDERR, encoder.encode('a'))
  await recorder.emit(Channel.STDOUT, encoder.encode('lost'))
  expect(recorder.drop(Channel.STDOUT)).toBe(true)
  expect(recorder.drop(Channel.STDOUT)).toBe(false)
  await recorder.emit(Channel.STDERR, encoder.encode('bc'))
  const taken = await recorder.take()
  expect(new Set(taken.map(([key]) => key))).toEqual(new Set([Channel.STDERR]))
  const parts = await Promise.all(taken.map(([, data]) => materialize(data)))
  expect(parts.map((part) => new TextDecoder().decode(part)).join('')).toBe('abc')
})

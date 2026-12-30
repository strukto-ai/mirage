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
import {
  ancestors,
  endsAtDot,
  expandTilde,
  globPrefixMatch,
  gnuBasename,
  gnuDirname,
  norm,
  normDir,
  ownerPrefix,
  parent,
  posixNormpath,
  respellOne,
  resolvePath,
  resolveSymlinks,
  dropTrailingSegments,
} from './path.ts'
import { CycleError } from './errors.ts'

describe('resolveSymlinks', () => {
  it.each([
    ['/usr/local/bin/sed', '/usr/local/bin/sed'],
    ['/usr/bin/', '/usr/bin/'],
    ['/', '/'],
    ['//', '/'],
    ['/bin/sed', '/usr/bin/sed'],
    ['/a//b', '/a/b'],
    ['/a/./b', '/a/b'],
    ['/a/../bin/x', '/usr/bin/x'],
    ['a/b', '/a/b'],
  ])('hands back %s as %s', (path, resolved) => {
    expect(resolveSymlinks(path, new Map([['/bin', 'usr/bin']]))).toBe(resolved)
  })

  it('substitutes the longest matching link prefix', () => {
    const links = new Map([['/a/link', '/a/real']])
    expect(resolveSymlinks('/a/link/f.txt', links)).toBe('/a/real/f.txt')
    expect(resolveSymlinks('/a/link', links)).toBe('/a/real')
  })

  it('resolves a relative target against the link directory', () => {
    const links = new Map([['/a/link', 'real']])
    expect(resolveSymlinks('/a/link', links)).toBe('/a/real')
  })

  it('respects path-segment boundaries', () => {
    const links = new Map([['/a/b', '/x']])
    expect(resolveSymlinks('/a/bc', links)).toBe('/a/bc')
  })

  it('is identity with no links', () => {
    expect(resolveSymlinks('/a/b', new Map())).toBe('/a/b')
  })

  it('throws CycleError on a loop', () => {
    const links = new Map([
      ['/a', '/b'],
      ['/b', '/a'],
    ])
    expect(() => resolveSymlinks('/a', links)).toThrow(CycleError)
  })
})

describe('expandTilde', () => {
  const homes = { '': '/home/u', root: '/root' }

  it('~ alone → home', () => {
    expect(expandTilde('~', homes)).toBe('/home/u')
  })

  it('~/sub → home/sub', () => {
    expect(expandTilde('~/file.txt', homes)).toBe('/home/u/file.txt')
  })

  it('~/sub with root home', () => {
    expect(expandTilde('~/file.txt', { '': '/' })).toBe('/file.txt')
  })

  it('~name → that user’s home', () => {
    expect(expandTilde('~root', homes)).toBe('/root')
    expect(expandTilde('~root/x', homes)).toBe('/root/x')
  })

  it('~user the homes lack left unchanged', () => {
    expect(expandTilde('~other/x', homes)).toBe('~other/x')
    expect(expandTilde('~toString/x', homes)).toBe('~toString/x')
  })

  it('non-leading ~ left unchanged', () => {
    expect(expandTilde('a~b', homes)).toBe('a~b')
  })

  it('plain word left unchanged', () => {
    expect(expandTilde('file.txt', homes)).toBe('file.txt')
    expect(expandTilde('~/x', null)).toBe('~/x')
  })
})

describe('globPrefixMatch', () => {
  it('matches a basename glob in the same directory only', () => {
    expect(globPrefixMatch('/a/x.log', '/a/*.log')).toBe(true)
    expect(globPrefixMatch('/a/x.txt', '/a/*.log')).toBe(false)
    expect(globPrefixMatch('/a/d/x.log', '/a/*.log')).toBe(false)
  })

  it('covers descendants of a matched directory', () => {
    expect(globPrefixMatch('/a/dir/deep/x.txt', '/a/d*')).toBe(true)
    expect(globPrefixMatch('/a/other/x.txt', '/a/d*')).toBe(false)
  })

  it('matches intermediate segment globs', () => {
    expect(globPrefixMatch('/a/one/b.txt', '/a/*/b.txt')).toBe(true)
    expect(globPrefixMatch('/a/one/c.txt', '/a/*/b.txt')).toBe(false)
  })
})

describe('norm, parent and the basename split', () => {
  it.each([
    ['a/b', '/a/b'],
    ['/a/b/', '/a/b'],
    ['///a///', '/a'],
    ['', '/'],
    ['/', '/'],
  ])('norm hands back %s as %s', (path, normalized) => {
    expect(norm(path)).toBe(normalized)
  })

  it.each([
    ['/a/b/c', '/a/b'],
    ['/a/b', '/a'],
    ['/a', '/'],
    ['/', '/'],
  ])('the parent of %s is %s', (path, above) => {
    expect(parent(path)).toBe(above)
  })

  it.each([
    ['/a/b/c.txt', undefined, 'c.txt'],
    ['c.txt', undefined, 'c.txt'],
    ['/a/b/', undefined, 'b'],
    ['/a/b///', undefined, 'b'],
    ['/', undefined, '/'],
    ['', undefined, ''],
    ['/a/b/c.txt', '.txt', 'c'],
    ['/a/.txt', '.txt', '.txt'],
    ['/a/c.txt', '.md', 'c.txt'],
  ])('the basename of %s without %s is %s', (path, suffix, base) => {
    expect(gnuBasename(path, suffix)).toBe(base)
  })

  it.each([
    ['/a/b/c.txt', '/a/b'],
    ['a/b', 'a'],
    ['/a/b/', '/a'],
    ['/a', '/'],
    ['a', '.'],
    ['/', '/'],
    ['', '.'],
  ])('the dirname of %s is %s', (path, above) => {
    expect(gnuDirname(path)).toBe(above)
  })
})

describe('normDir and ownerPrefix', () => {
  it('normDir yields the trailing-slash directory form', () => {
    expect(normDir('a/b')).toBe('/a/b/')
    expect(normDir('/a/b/')).toBe('/a/b/')
    expect(normDir('///a///')).toBe('/a/')
    expect(normDir('')).toBe('/')
    expect(normDir('/')).toBe('/')
  })

  it('ownerPrefix takes the longest boundary match', () => {
    const prefixes = ['/', '/data/', '/data/inner/']
    expect(ownerPrefix(prefixes, '/data/inner/x')).toBe('/data/inner/')
    expect(ownerPrefix(prefixes, '/data/x')).toBe('/data/')
    expect(ownerPrefix(prefixes, '/data')).toBe('/data/')
    expect(ownerPrefix(prefixes, '/other')).toBe('/')
    expect(ownerPrefix(prefixes, '/')).toBe('/')
  })

  it('ownerPrefix respects path boundaries and keeps the input spelling', () => {
    expect(ownerPrefix(['/data/'], '/database')).toBeNull()
    expect(ownerPrefix(['/data'], '/data/x')).toBe('/data')
    expect(ownerPrefix(['data/'], '/data/x')).toBe('data/')
    expect(ownerPrefix([], '/data')).toBeNull()
  })
})

describe('posixNormpath', () => {
  it('normalizes ..', () => {
    expect(posixNormpath('/a/b/../c')).toBe('/a/c')
  })

  it('collapses redundant slashes', () => {
    expect(posixNormpath('/a//b')).toBe('/a/b')
  })

  it('drops trailing slash', () => {
    expect(posixNormpath('/a/b/')).toBe('/a/b')
  })

  it('handles relative paths', () => {
    expect(posixNormpath('a/./b/../c')).toBe('a/c')
  })

  it('empty string becomes .', () => {
    expect(posixNormpath('')).toBe('.')
  })
})

describe('resolvePath', () => {
  it('passes through absolute paths', () => {
    expect(resolvePath('/abs/path', '/cwd')).toBe('/abs/path')
  })

  it('joins relative paths with cwd', () => {
    expect(resolvePath('file.txt', '/cwd/sub')).toBe('/cwd/sub/file.txt')
  })

  it('normalizes .. segments', () => {
    expect(resolvePath('../file.txt', '/cwd/sub')).toBe('/cwd/file.txt')
  })
})

describe('ancestors', () => {
  it('lists proper parents outermost first', () => {
    expect(ancestors('/a/b/c')).toEqual(['/a', '/a/b'])
  })

  it('a root child has none', () => {
    expect(ancestors('/a')).toEqual([])
  })

  it('root has none', () => {
    expect(ancestors('/')).toEqual([])
  })

  it('tolerates a trailing slash', () => {
    expect(ancestors('/a/b/')).toEqual(['/a'])
  })
})

describe('dropTrailingSegments', () => {
  it.each([
    ['a/b/c', 1, 'a/b'],
    ['/x/y/z', 2, '/x'],
    ['f.txt/sub', 1, 'f.txt'],
    ['/data/mkc/f.txt/sub', 1, '/data/mkc/f.txt'],
    ['a.txt', 0, 'a.txt'],
  ])('drops %i trailing segments of %s', (path, count, want) => {
    expect(dropTrailingSegments(path, count)).toBe(want)
  })

  it('is clamped so a path never becomes empty', () => {
    expect(dropTrailingSegments('/a', 1)).toBe('/a')
    expect(dropTrailingSegments('a/b', 5)).toBe('a/b')
  })
})

describe('respellOne', () => {
  it.each([
    ['/data/sub/x', '/data', '.', './sub/x'],
    ['/data/sub', '/data/sub', 'sub', 'sub'],
    ['/data/x:hit', '/data', '.', './x:hit'],
    ['/other/x', '/data', '.', '/other/x'],
    ['/data/x', '/data', '/data', '/data/x'],
  ])('respells %s under %s typed as %s', (path, original, raw, want) => {
    expect(respellOne(path, original, raw)).toBe(want)
  })

  // GNU grep -r with no path operand prints names relative to the cwd
  // with no ./ prefix; the synthetic operand carries rawPath ''.
  it.each([
    ['/data/sub/x', '/data', 'sub/x'],
    ['/data/x:hit', '/data', 'x:hit'],
    ['/ram/a.txt:hello', '/', 'ram/a.txt:hello'],
    ['/data', '/data', '.'],
  ])('empty raw renders %s under %s bare', (path, original, want) => {
    expect(respellOne(path, original, '')).toBe(want)
  })
})

it.each([
  ['/data/s/al', [['/data/s/al', '../a.txt']], '/data/a.txt'],
  [
    '/data/s/al',
    [
      ['/data/s/al', '../next'],
      ['/data/next', './a.txt'],
    ],
    '/data/a.txt',
  ],
  ['/data/al', [['/data/al', '/data/s/../a.txt']], '/data/a.txt'],
  ['/data/al/x', [['/data/al', 's/..']], '/data/x'],
  [
    '/data/al',
    [
      ['/data/al', 'dir/../a.txt'],
      ['/data/dir', '/other/deep'],
    ],
    '/other/a.txt',
  ],
  ['/data/al', [['/data/al', '../../../../a.txt']], '/a.txt'],
] as [string, [string, string][], string][])(
  'walks target components for %s',
  (path, links, expected) => {
    expect(resolveSymlinks(path, new Map(links))).toBe(expected)
  },
)

it.each([
  ['/data/al/', '/other/dir/'],
  ['/data/al/../', '/other/'],
  ['/data/plain/', '/data/plain/'],
  ['/data/root/', '/'],
])('preserves the directory suffix on %s', (path, expected) => {
  const links = new Map([
    ['/data/al', '/other/dir'],
    ['/data/root', '/'],
  ])
  expect(resolveSymlinks(path, links)).toBe(expected)
})

describe('endsAtDot', () => {
  it.each([
    ['a/.', true],
    ['a/..//', true],
    ['..', true],
    ['a/b/', false],
    ['/', false],
    ['', false],
    ['.a/', false],
  ])('%s', (spelling, expected) => {
    expect(endsAtDot(spelling)).toBe(expected)
  })

  it('reads a long run of slashes in linear time', () => {
    expect(endsAtDot(`${'/'.repeat(200_000)}x`)).toBe(false)
  })
})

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

import { beforeEach, describe, expect, it } from 'vitest'

import { setCurrentSession } from '../context/session_context.ts'
import { FileStat, FileType, PathSpec } from '../types.ts'
import { SessionState } from '../workspace/session/session.ts'
import { eacces, enoent, fsError } from '../errors/fs.ts'
import {
  escapeGlob,
  expandPattern,
  globPrefix,
  globSpan,
  hasGlob,
  isWordShaped,
  literalWord,
  makeResolveGlob,
  markEscapedGlobs,
  markGlobs,
  resolveGlobWith,
  spellMatch,
  unmarkGlobs,
} from './glob_walk.ts'
import { unescapeUnquoted } from '../shell/escapes.ts'
import { rstripSlash, stripSlash } from '../stdlib/str.ts'
import { fnmatch } from './fnmatch.ts'

const TREE: Record<string, string[]> = {
  '/notion': ['/notion/pages', '/notion/databases'],
  '/notion/pages': ['/notion/pages/Demo_page__uuid1', '/notion/pages/Roadmap__uuid2'],
  '/notion/pages/Demo_page__uuid1': [
    '/notion/pages/Demo_page__uuid1/page.md',
    '/notion/pages/Demo_page__uuid1/page.json',
  ],
  '/notion/pages/Roadmap__uuid2': ['/notion/pages/Roadmap__uuid2/page.json'],
  '/': ['/alpha', '/beta.txt'],
  '/alpha': ['/alpha/b.txt'],
  '/box': ['/box/sub/', '/box/f.txt'],
}

let calls: string[] = []

function fakeReaddir(_client: null, path: PathSpec): Promise<string[]> {
  calls.push(path.virtual)
  const key = rstripSlash(path.virtual) || '/'
  const entries = TREE[key]
  if (entries === undefined) return Promise.reject(enoent(path))
  return Promise.resolve(entries)
}

function globSpec(virtual: string, prefix: string, rawPath?: string): PathSpec {
  const lastSlash = virtual.lastIndexOf('/')
  return new PathSpec({
    virtual,
    directory: virtual.slice(0, lastSlash + 1),
    vfsPath: stripSlash(virtual.slice(prefix.length)),
    pattern: virtual.slice(lastSlash + 1),
    resolved: false,
    ...(rawPath === undefined ? {} : { rawPath }),
  })
}

beforeEach(() => {
  calls = []
})

describe('hasGlob', () => {
  it('detects glob characters', () => {
    expect(hasGlob('Demo_*')).toBe(true)
    expect(hasGlob('x?')).toBe(true)
    expect(hasGlob('[ab]')).toBe(true)
    expect(hasGlob('page.md')).toBe(false)
  })
})

describe('glob marks', () => {
  it('hides a quoted metacharacter from hasGlob and round-trips it', () => {
    const marked = markGlobs('a*b?c[d')
    expect(hasGlob(marked)).toBe(false)
    expect(unmarkGlobs(marked)).toBe('a*b?c[d')
    expect(marked.length).toBe('a*b?c[d'.length)
    expect(markGlobs('page.md')).toBe('page.md')
    expect(unmarkGlobs('page.md')).toBe('page.md')
  })

  it('marks one occurrence at a time', () => {
    // The word bash globs on the `?` alone: only the star is quoted.
    const word = markGlobs('*') + '?.txt'
    expect(hasGlob(word)).toBe(true)
    expect(unmarkGlobs(word)).toBe('*?.txt')
    expect(fnmatch('*a.txt', word)).toBe(true)
    expect(fnmatch('ba.txt', word)).toBe(false)
  })

  it.each([
    ['[a', ']', 'b]', ']ab', '-c['],
    ['[a', '-', 'c]', '-ac', 'b]'],
    ['[', '^', 'a]', '^a', 'bc'],
    ['[', '!', 'a]', '!a', 'bc'],
    ['[', '[', 'a]', '[a', 'b]'],
    ['[!', ']', 'a]', 'b-', ']a'],
  ])('takes a quoted character as a member of %s"%s"%s', (live, quoted, rest, matches, misses) => {
    const pattern = live + escapeGlob(quoted) + rest
    expect(Array.from(matches).filter((c) => !fnmatch(c, pattern))).toEqual([])
    expect(Array.from(misses).filter((c) => fnmatch(c, pattern))).toEqual([])
  })

  it('reads backslashes the way bash does', () => {
    const marked = (text: string) => hasGlob(unescapeUnquoted(markEscapedGlobs(text)))
    expect(marked('Demo_*')).toBe(true)
    expect(marked('x?')).toBe(true)
    expect(marked('[ab]')).toBe(true)
    expect(marked('page.md')).toBe(false)
    expect(marked('\\*.txt')).toBe(false)
    expect(marked('a\\?b')).toBe(false)
    expect(marked('\\[ab]')).toBe(false)
    expect(marked('a\\*b*c')).toBe(true)
    // An escaped backslash does not quote what follows it.
    expect(marked('\\\\*')).toBe(true)
    expect(marked('\\\\\\*')).toBe(false)
    // A trailing backslash quotes nothing.
    expect(marked('a\\')).toBe(false)
  })
})

describe('literalWord', () => {
  it('freezes a pattern that carried marks', () => {
    const spec = new PathSpec({
      virtual: '/data/' + markGlobs('*') + '?.txt',
      directory: '/data/',
      vfsPath: markGlobs('*') + '?.txt',
      pattern: markGlobs('*') + '?.txt',
      resolved: false,
    })
    const out = literalWord(spec)
    expect(out).toBeInstanceOf(PathSpec)
    // The word after quote removal, and no pattern left to glob again.
    expect((out as PathSpec).virtual).toBe('/data/*?.txt')
    expect((out as PathSpec).pattern).toBeNull()
    expect((out as PathSpec).resolved).toBe(true)
  })

  it('leaves an unmarked spec untouched', () => {
    const spec = new PathSpec({
      virtual: '/data/*.txt',
      directory: '/data/',
      vfsPath: '*.txt',
      pattern: '*.txt',
      resolved: false,
    })
    expect(literalWord(spec)).toBe(spec)
    expect(literalWord('plain')).toBe('plain')
  })
})

describe('expandPattern', () => {
  it('expands a mid-path glob without listing the pattern dir', async () => {
    const spec = globSpec('/notion/pages/Demo_page__*/page.md', '/notion')
    const matched = await expandPattern(fakeReaddir, null, spec)
    expect(matched.map((m) => m.virtual)).toEqual(['/notion/pages/Demo_page__uuid1/page.md'])
    expect(matched[0]?.vfsPath).toBe('pages/Demo_page__uuid1/page.md')
    expect(calls.every((c) => !c.includes('*'))).toBe(true)
  })

  it('expands a last-component glob', async () => {
    const spec = globSpec('/notion/pages/Demo*', '/notion')
    const matched = await expandPattern(fakeReaddir, null, spec)
    expect(matched.map((m) => m.virtual)).toEqual(['/notion/pages/Demo_page__uuid1'])
    expect(matched[0]?.resolved).toBe(true)
  })

  it('expands multiple glob segments', async () => {
    const spec = globSpec('/notion/pages/*__uuid*/page.json', '/notion')
    const matched = await expandPattern(fakeReaddir, null, spec)
    expect(matched.map((m) => m.virtual)).toEqual([
      '/notion/pages/Demo_page__uuid1/page.json',
      '/notion/pages/Roadmap__uuid2/page.json',
    ])
  })

  it('returns empty on zero matches', async () => {
    const spec = globSpec('/notion/pages/Missing__*/page.md', '/notion')
    expect(await expandPattern(fakeReaddir, null, spec)).toEqual([])
  })

  it('skips non-directory intermediates', async () => {
    const spec = globSpec('/*/b.txt', '')
    const matched = await expandPattern(fakeReaddir, null, spec)
    expect(matched.map((m) => m.virtual)).toEqual(['/alpha/b.txt'])
  })

  // box, gdrive and dropbox mark a folder with a trailing slash on a cold
  // listing; the marker is not part of the name a match spells.
  it("drops a cold listing's directory marker from a match", async () => {
    const spec = globSpec('/box/*', '/box')
    const matched = await expandPattern(fakeReaddir, null, spec)
    expect(matched.map((m) => m.virtual)).toEqual(['/box/f.txt', '/box/sub'])
    expect(matched.map((m) => m.vfsPath)).toEqual(['f.txt', 'sub'])
  })

  it('expands a glob at a root mount', async () => {
    const spec = globSpec('/a*', '')
    const matched = await expandPattern(fakeReaddir, null, spec)
    expect(matched.map((m) => m.virtual)).toEqual(['/alpha'])
    expect(matched[0]?.vfsPath).toBe('alpha')
  })
})

describe('spellMatch', () => {
  it('spells a relative mid-path match', () => {
    expect(spellMatch('s*/x.txt', '/data/sub/x.txt', 2)).toBe('sub/x.txt')
  })

  it('keeps the typed head', () => {
    expect(spellMatch('./sub/*.txt', '/data/sub/a.txt', 1)).toBe('./sub/a.txt')
    expect(spellMatch('../s*/x.txt', '/data/sub/x.txt', 2)).toBe('../sub/x.txt')
  })

  it('bare and absolute words', () => {
    expect(spellMatch('*.txt', '/data/a.txt', 1)).toBe('a.txt')
    expect(spellMatch('/data/s*/x.txt', '/data/sub/x.txt', 2)).toBe('/data/sub/x.txt')
  })
})

describe('isWordShaped', () => {
  it('distinguishes typed words from dir-shaped specs', () => {
    const word = globSpec('/notion/pages/*.md', '/notion')
    expect(isWordShaped(word)).toBe(true)
    expect(isWordShaped(word.dir)).toBe(false)
  })
})

describe('resolveGlobWith', () => {
  it('spells matches from the typed word', async () => {
    const spec = globSpec('/notion/pages/Demo_page__*/page.md', '/notion')
    const typed = new PathSpec({
      virtual: spec.virtual,
      directory: spec.directory,
      vfsPath: spec.vfsPath,
      pattern: spec.pattern,
      resolved: false,
      rawPath: 'pages/Demo_page__*/page.md',
    })
    const out = await resolveGlobWith(fakeReaddir, null, [typed], undefined)
    expect(out.map((m) => m.rawPath)).toEqual(['pages/Demo_page__uuid1/page.md'])
  })

  it('keeps the literal word on zero match', async () => {
    const spec = globSpec('/notion/pages/*.nope', '/notion')
    const out = await resolveGlobWith(fakeReaddir, null, [spec], undefined)
    expect(out).toHaveLength(1)
    expect(out[0]?.virtual).toBe('/notion/pages/*.nope')
    expect(out[0]?.pattern).toBeNull()
    expect(out[0]?.resolved).toBe(true)
  })

  it('keeps the literal word under a directory that refuses its listing', async () => {
    // bash skips a directory it cannot open: the word stays as typed.
    const refusing = (client: null, path: PathSpec): Promise<string[]> =>
      rstripSlash(path.virtual) === '/alpha'
        ? Promise.reject(eacces(path))
        : fakeReaddir(client, path)
    const words = [typedSpec('/alpha/*', '/alpha/*'), typedSpec('/al*/*', '/al*/*')]
    const out = await resolveGlobWith(refusing, null, words, undefined)
    expect(out.map((m) => [m.virtual, m.rawPath, m.pattern])).toEqual([
      ['/alpha/*', '/alpha/*', null],
      ['/al*/*', '/al*/*', null],
    ])
  })

  it('dir-shaped zero match stays empty', async () => {
    const spec = globSpec('/notion/pages/*.nope', '/notion').dir
    const out = await resolveGlobWith(fakeReaddir, null, [spec], undefined)
    expect(out).toEqual([])
  })

  it.each([
    ['a resolved path', true],
    ['an unresolved path with no pattern', false],
  ])('passes %s through without listing', async (_name, resolved) => {
    const spec = new PathSpec({
      virtual: '/notion/pages',
      directory: '/notion/',
      vfsPath: 'pages',
      resolved,
    })
    expect(await resolveGlobWith(fakeReaddir, null, [spec], undefined)).toEqual([spec])
    expect(calls).toEqual([])
  })
})

describe('resolveGlobWith under hidden paths', () => {
  it('drops hidden matches', async () => {
    const sess = new SessionState({ sessionId: 'narrowed' })
    sess.visibility = { ...sess.visibility, paths: { patterns: ['*.json'] } }
    const result = await setCurrentSession(sess, () =>
      resolveGlobWith(
        fakeReaddir,
        null,
        [globSpec('/notion/pages/Demo_page__uuid1/page.*', '/notion')],
        undefined,
      ),
    )
    expect(result.map((r) => r.virtual)).toEqual(['/notion/pages/Demo_page__uuid1/page.md'])
  })

  it('an all-hidden match set falls back to the literal', async () => {
    const sess = new SessionState({ sessionId: 'narrowed' })
    sess.visibility = { ...sess.visibility, paths: { patterns: ['*.json'] } }
    const result = await setCurrentSession(sess, () =>
      resolveGlobWith(
        fakeReaddir,
        null,
        [globSpec('/notion/pages/Roadmap__uuid2/page.*', '/notion')],
        undefined,
      ),
    )
    expect(result).toHaveLength(1)
    expect(result[0]?.resolved).toBe(true)
    expect(result[0]?.pattern).toBeNull()
    expect(result[0]?.virtual).toBe('/notion/pages/Roadmap__uuid2/page.*')
  })
})

describe('globSpan', () => {
  it.each([
    ['0001-*', ['0001-01-01', '0002-01-01']],
    ['0096-02-29*', ['0096-02-29', '0096-03-01']],
    ['2026-*', ['2026-01-01', '2027-01-01']],
    ['2026-01-*', ['2026-01-01', '2026-02-01']],
    ['2026-12-*', ['2026-12-01', '2027-01-01']],
    ['2026-01-05*', ['2026-01-05', '2026-01-06']],
    ['2026-01-05_*', ['2026-01-05', '2026-01-06']],
    ['2026-01-?', ['2026-01-01', '2026-02-01']],
  ])('reads the literal date prefix of %s', (pattern, expected) => {
    expect(globSpan(pattern)).toEqual(expected)
  })

  it.each([
    // No metacharacter at all is a literal name, not a span.
    ['2026-01-05'],
    ['chat*'],
    ['2026-13-*'],
    ['2026-02-30*'],
    ['0000-*'],
    ['2_26-*'],
    ['２０２６-*'],
    ['9999-*'],
    ['9999-12-*'],
    ['9999-12-31*'],
    [''],
    [null],
    [undefined],
  ])('has no span for %s', (pattern) => {
    expect(globSpan(pattern)).toBeNull()
  })
})

describe('globPrefix', () => {
  it.each([
    ['doc-1*', 'doc-1'],
    ['doc-1?.md', 'doc-1'],
    ['doc-1[0-9]', 'doc-1'],
    // A metacharacter first leaves nothing to narrow on, and a word with none
    // at all is a literal name rather than a glob.
    ['*.md', ''],
    ['?abc*', ''],
    ['doc-10.md', ''],
    ['', ''],
  ])('reads the literal head of %s', (pattern, expected) => {
    expect(globPrefix(pattern)).toBe(expected)
  })

  it('has no prefix for a missing pattern', () => {
    expect(globPrefix(null)).toBe('')
    expect(globPrefix(undefined)).toBe('')
  })

  it('restores a quoted metacharacter', () => {
    // A quoted star travels under a private mark and stands for a literal
    // star, so it belongs in the prefix as the character it names.
    expect(globPrefix(markGlobs('*') + 'ab*')).toBe('*ab')
  })
})

function fakeStat(_client: null, path: PathSpec): Promise<FileStat> {
  const key = rstripSlash(path.virtual) || '/'
  const name = key.slice(key.lastIndexOf('/') + 1)
  if (key in TREE) return Promise.resolve(new FileStat({ name, type: FileType.DIRECTORY }))
  const parent = key.slice(0, key.lastIndexOf('/')) || '/'
  if ((TREE[parent] ?? []).includes(key)) {
    return Promise.resolve(new FileStat({ name, type: FileType.FILE }))
  }
  return Promise.reject(enoent(path))
}

function typedSpec(virtual: string, raw: string): PathSpec {
  const base = globSpec(virtual, '')
  return new PathSpec({
    virtual: base.virtual,
    directory: base.directory,
    vfsPath: base.vfsPath,
    pattern: base.pattern,
    resolved: base.resolved,
    rawPath: raw,
  })
}

// The command tier's own resolver honours a trailing slash the way the
// shell tier does (#1065): directories only, and one slash kept.
describe('resolveGlobWith trailing slash', () => {
  it('keeps directories only and the slash', async () => {
    const out = await resolveGlobWith(
      fakeReaddir,
      null,
      [typedSpec('/*', '*/')],
      undefined,
      undefined,
      fakeStat,
    )
    expect(out.map((m) => [m.virtual, m.rawPath])).toEqual([['/alpha', 'alpha/']])
  })

  it('spells an absolute word', async () => {
    const out = await resolveGlobWith(
      fakeReaddir,
      null,
      [typedSpec('/notion/p*', '/notion/p*/')],
      undefined,
      undefined,
      fakeStat,
    )
    expect(out.map((m) => m.rawPath)).toEqual(['/notion/pages/'])
  })

  // The dispatcher's lstat: a link answers with its own row.
  const linkedReaddir = (): Promise<string[]> =>
    Promise.resolve(['/alpha', '/beta.txt', '/broken', '/flink', '/lnk'])
  function linkedStat(_client: null, path: PathSpec): Promise<FileStat> {
    const name = path.virtual.slice(path.virtual.lastIndexOf('/') + 1)
    const type =
      name === 'alpha' ? FileType.DIRECTORY : name === 'beta.txt' ? FileType.FILE : FileType.SYMLINK
    return Promise.resolve(new FileStat({ name, type }))
  }
  // What each link leads to: a directory, a file, nothing.
  function linkedTargetStat(virtual: string): Promise<FileStat | null> {
    const name = virtual.slice(virtual.lastIndexOf('/') + 1)
    if (virtual === '/lnk') return Promise.resolve(new FileStat({ name, type: FileType.DIRECTORY }))
    if (virtual === '/flink') return Promise.resolve(new FileStat({ name, type: FileType.FILE }))
    return Promise.resolve(null)
  }

  it('follows a link to what it leads to', async () => {
    // bash follows a link for `*/` and keeps it only when the target is
    // a directory; a dangling one is dropped like any file.
    const out = await resolveGlobWith(
      linkedReaddir,
      null,
      [typedSpec('/*', '*/')],
      undefined,
      undefined,
      linkedStat,
      linkedTargetStat,
    )
    expect(out.map((m) => m.rawPath)).toEqual(['alpha/', 'lnk/'])
  })

  it('drops a link it cannot follow', async () => {
    const out = await resolveGlobWith(
      linkedReaddir,
      null,
      [typedSpec('/*', '*/')],
      undefined,
      undefined,
      linkedStat,
    )
    expect(out.map((m) => m.rawPath)).toEqual(['alpha/'])
  })

  it('keeps every match without a stat function', async () => {
    const out = await resolveGlobWith(fakeReaddir, null, [typedSpec('/*', '*/')], undefined)
    expect(out.map((m) => m.rawPath)).toEqual(['alpha/', 'beta.txt/'])
  })

  it('keeps the typed word on zero matches', async () => {
    const out = await resolveGlobWith(
      fakeReaddir,
      null,
      [typedSpec('/zz*', 'zz*/')],
      undefined,
      undefined,
      fakeStat,
    )
    expect(out.map((m) => [m.rawPath, m.pattern])).toEqual([['zz*/', null]])
  })
})

it.each(['!', 'a!b', '!(a|b)', '[^a-c]', '*?[@+!()|]-^'])(
  'quoted operators match only their literal spelling: %s',
  (text) => {
    const pattern = escapeGlob(text)
    for (const extglob of [false, true]) {
      expect(fnmatch(text, pattern, extglob)).toBe(true)
      expect(fnmatch('different', pattern, extglob)).toBe(false)
    }
  },
)

it('a quoted bang cannot become an operator after expansion', () => {
  const pattern = '@(a' + escapeGlob('!') + '(b|c)|d)'
  expect(fnmatch('a!(b|c)', pattern, true)).toBe(true)
  expect(fnmatch('d', pattern, true)).toBe(true)
  expect(fnmatch('ax', pattern, true)).toBe(false)
})

it.each(['EACCES', 'EPERM', 'EROFS'])(
  'keeps a listable name after exact stat returns %s',
  async (code) => {
    const spec = globSpec('/notion/pages/*/page.md', '/notion')
    const matched = await expandPattern(
      (_, path) =>
        path.virtual.endsWith('/Roadmap__uuid2')
          ? Promise.reject(fsError(path, code))
          : fakeReaddir(null, path),
      null,
      spec,
      undefined,
      undefined,
      null,
      (_, path) => Promise.reject(fsError(path, code)),
    )
    expect(matched.map((p) => p.virtual)).toEqual(['/notion/pages/Demo_page__uuid1/page.md'])
    expect(calls).toHaveLength(2)
  },
)

// Twin of test_a_fixed_last_name_is_checked_under_every_folder_together.
it('checks a fixed last name under every folder of its level together', async () => {
  const asked: string[][] = []
  const stated: string[] = []
  const found = '/notion/pages/Demo_page__uuid1/page.md'
  const matched = await expandPattern(
    fakeReaddir,
    null,
    globSpec('/notion/pages/*/page.md', '/notion'),
    undefined,
    undefined,
    null,
    (_, path) => {
      stated.push(path.virtual)
      return Promise.reject(fsError(path, 'ENOENT'))
    },
    undefined,
    (paths) => {
      asked.push(paths.map((p) => p.virtual))
      return Promise.resolve(
        new Map(
          paths
            .filter((p) => p.virtual === found)
            .map((p) => [p.virtual, new FileStat({ name: 'page.md', type: FileType.FILE })]),
        ),
      )
    },
  )
  expect(matched.map((p) => p.virtual)).toEqual([found])
  expect(asked).toEqual([[found, '/notion/pages/Roadmap__uuid2/page.md']])
  // The file the batch answered takes no stat; one it left out takes its own.
  expect(stated).toEqual(['/notion/pages/Roadmap__uuid2/page.md'])
})

// Twin of test_a_listing_is_told_how_many_levels_follow.
it.each([
  ['/notion/pages/*', 0, [1]],
  ['/notion/pages/*', 2, [3]],
  ['/notion/pages/*/*.md', 0, [2, 1, 1]],
  ['/notion/pages/*/*.md', 1, [3, 2, 2]],
  ['/notion/*/Demo_page__uuid1/*.md', 0, [3, 2, 2, 1]],
])('tells a listing of %s with %i below how many levels follow', async (pattern, below, levels) => {
  const told: number[] = []
  const resolve = makeResolveGlob((path, remainingDepth) => {
    told.push(remainingDepth)
    return fakeReaddir(null, path)
  })
  await resolve([globSpec(pattern, '/notion')], below)
  expect(told).toEqual(levels)
})

// Twin of test_several_words_expand_side_by_side.
it('expands several words side by side', async () => {
  const started: string[] = []
  let proceed: () => void = () => undefined
  const both = new Promise<void>((resolve) => (proceed = resolve))
  const words = ['/notion/pages/*', '/notion/*', '/notion/pages/R*']
  const out = await resolveGlobWith(
    async (_: null, path) => {
      started.push(path.virtual)
      if (started.length === 2) proceed()
      // Only a second word's listing lets the first one go on.
      await both
      return fakeReaddir(null, path)
    },
    null,
    words.map((word) => globSpec(word, '/notion')),
    undefined,
    -1,
    undefined,
    undefined,
    undefined,
    undefined,
    null,
    undefined,
    () => 2,
  )
  expect(out.map((p) => p.virtual)).toEqual([
    '/notion/pages/Demo_page__uuid1',
    '/notion/pages/Roadmap__uuid2',
    '/notion/databases',
    '/notion/pages',
    '/notion/pages/Roadmap__uuid2',
  ])
  expect(started).toHaveLength(3)
})

// Twin of test_words_take_no_more_calls_at_once_than_the_mount.
it.each([
  [1, ['/notion/pages/*/*.json']],
  [2, ['/notion/pages/*/*.json']],
  [3, ['/notion/pages/*/*.json']],
  // A word that ends in a slash looks at each match too.
  [1, ['/notion/pages/*/', '/notion/*/*']],
  [2, ['/notion/pages/*/', '/notion/*/*']],
  [3, ['/notion/pages/*/', '/notion/*/*']],
])('takes no more than %i calls at once over %j', async (width, words) => {
  let underWay = 0
  let most = 0
  const call = async (): Promise<void> => {
    most = Math.max(most, ++underWay)
    for (let turn = 0; turn < 5; turn++) await Promise.resolve()
    underWay--
  }
  await resolveGlobWith(
    async (_: null, path) => {
      await call()
      return fakeReaddir(null, path)
    },
    null,
    [...words, ...words, ...words].map((word) =>
      globSpec(word.replace(/\/$/, ''), '/notion', word),
    ),
    undefined,
    -1,
    async (_: null, path) => {
      await call()
      return new FileStat({ name: path.virtual, type: FileType.DIRECTORY })
    },
    undefined,
    undefined,
    undefined,
    null,
    undefined,
    () => width,
  )
  expect(most).toBe(width)
})

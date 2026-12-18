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

import { fileSearchQuery } from '@struktoai/mirage-core/utils/file_search'
import { execFileSync } from 'node:child_process'
import { lstatSync, renameSync, symlinkSync } from 'node:fs'
import { chmod, mkdir, readFile, symlink, writeFile } from 'node:fs/promises'
import type * as Fs from 'node:fs'
import type * as FsPromises from 'node:fs/promises'
import { basename, join, relative } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { FileEntry, FileSearchQuery, SubstringFilter } from '@struktoai/mirage-core/types'
import { DiskAccessor } from '../../accessor/disk.ts'
import { spec, tmpRoot } from '../../../tests/test-utils.ts'
import { CHUNK, MAX_CANDIDATES, searchFiles } from './search.ts'
import { stat } from './stat.ts'

function query(options: Partial<FileSearchQuery> = {}): FileSearchQuery {
  return fileSearchQuery({
    patterns: null,
    syntax: null,
    modes: null,
    prefilter: { kind: 'substring', text: 'NEEDLE' },
    shouldSearchFile: () => true,
    shouldEnterDirectory: () => true,
    ...options,
  })
}

let root: string
let accessor: DiskAccessor
let cleanup: () => void

beforeEach(() => {
  ;({ root, accessor, cleanup } = tmpRoot('mirage-core-disk-search-'))
})
afterEach(() => {
  cleanup()
})

// A folder of five files, some holding NEEDLE, beside one outside it: one
// holds it across the first read's end, and one is UTF-16 with a byte order
// mark, which rg decodes before it matches.
async function tree(at: string): Promise<void> {
  await mkdir(join(at, 'src', 'deep'), { recursive: true })
  await writeFile(join(at, 'src', 'a.txt'), 'one NEEDLE here')
  await writeFile(join(at, 'src', 'deep', 'b.txt'), 'needle')
  await writeFile(join(at, 'src', 'edge'), '.'.repeat(CHUNK - 3) + 'NEEDLE')
  await writeFile(join(at, 'src', 'wide'), Buffer.from('﻿other', 'utf16le'))
  await writeFile(join(at, 'src', 'miss'), 'other')
  await writeFile(join(at, 'outside'), 'NEEDLE')
}

// The paths a search answered with, sorted; null when it declined.
async function paths(found: AsyncIterable<FileEntry> | null): Promise<string[] | null> {
  if (found === null) return null
  const names: string[] = []
  for await (const entry of found) names.push(entry.path.virtual)
  return names.sort()
}

// The paths a search of /src for `text` names, sorted.
async function named(
  on: DiskAccessor,
  text: string,
  { ignoreCase = false, limit = -1, width = 8 } = {},
): Promise<string[] | null> {
  return paths(
    await searchFiles(
      on,
      spec('/src'),
      query({ prefilter: { kind: ignoreCase ? 'folded-substring' : 'substring', text } }),
      0,
      limit,
      width,
    ),
  )
}

describe('core/disk/search', () => {
  it('names every file that may hold the text', async () => {
    await tree(root)
    expect(await named(accessor, 'NEEDLE')).toEqual(['/src/a.txt', '/src/edge', '/src/wide'])
    expect(await named(accessor, 'needle', { ignoreCase: true })).toEqual([
      '/src/a.txt',
      '/src/deep/b.txt',
      '/src/edge',
      '/src/wide',
    ])
  })

  it('declines a search without a requirement', async () => {
    await tree(root)
    expect(
      await searchFiles(accessor, spec('/src'), query({ prefilter: null }), 0, -1, 8),
    ).toBeNull()
  })

  it('searches a case-sensitive text as UTF-8', async () => {
    await mkdir(join(root, 'src'))
    await writeFile(join(root, 'src', 'de'), 'Frau Müller\tzahlt')
    await writeFile(join(root, 'src', 'ascii'), 'Frau Mueller zahlt')
    expect(await named(accessor, 'Müller\tz')).toEqual(['/src/de'])
  })

  it('folds only ASCII letters', async () => {
    const src = join(root, 'src')
    await mkdir(src)
    await writeFile(join(src, 'mixed'), 'É\tSa')
    await writeFile(join(src, 'lower'), 'é\tsa')
    await writeFile(join(src, 'long-s'), 'É\tſa')
    expect(await named(accessor, 'É\tSA', { ignoreCase: true })).toEqual(['/src/mixed'])
  })

  it('matches groups in any order and across reads', async () => {
    const src = join(root, 'src')
    await mkdir(src)
    await writeFile(join(src, 'split'), 'Prefix' + '.'.repeat(CHUNK - 8) + 'sUfFiX')
    await writeFile(join(src, 'reversed'), 'suffix Prefix')
    await writeFile(join(src, 'first-only'), 'Prefix')
    await writeFile(join(src, 'second-only'), 'other SUFFIX')
    await writeFile(join(src, 'wrong-case'), 'prefix suffix')
    await writeFile(join(src, 'alternate'), 'Alternate')
    await writeFile(join(src, 'wide'), Buffer.from('﻿Suffix', 'utf16le'))
    const prefilter: SubstringFilter = {
      kind: 'any-of',
      parts: [
        {
          kind: 'all-of',
          parts: [
            { kind: 'substring', text: 'Prefix' },
            { kind: 'folded-substring', text: 'Suffix' },
          ],
        },
        { kind: 'substring', text: 'Alternate' },
      ],
    }
    const found = await searchFiles(accessor, spec('/src'), query({ prefilter }), 0, -1, 8)
    expect(await paths(found)).toEqual([
      '/src/alternate',
      '/src/reversed',
      '/src/split',
      '/src/wide',
    ])
  })

  it.each(['/missing', '/outside'])(
    'reads every file for a scope that is no folder: %s',
    async (scope) => {
      await tree(root)
      expect(await searchFiles(accessor, spec(scope), query(), 0, -1, 8)).toBeNull()
    },
  )

  it('leaves a folder past the walk limit to the walk, unread', async () => {
    await tree(root)
    expect(await named(accessor, 'NEEDLE', { limit: 5 })).not.toBeNull()
    let opened = 0
    vi.resetModules()
    vi.doMock('node:fs', async (importOriginal) => {
      const real = await importOriginal<typeof Fs>()
      const counted = ((...args: Parameters<typeof real.open>) => {
        opened += 1
        real.open(...args)
      }) as typeof real.open
      return { ...real, open: counted }
    })
    try {
      const fresh = await import('./search.ts')
      expect(await fresh.searchFiles(accessor, spec('/src'), query(), 0, 4, 8)).toBeNull()
      expect(opened).toBe(0)
    } finally {
      vi.doUnmock('node:fs')
      vi.resetModules()
    }
  })

  it('leaves more candidates than it names to the walk', async () => {
    await mkdir(join(root, 'src'))
    for (let i = 0; i < MAX_CANDIDATES; i++)
      await writeFile(join(root, 'src', `f${String(i)}`), 'NEEDLE')
    expect(await named(accessor, 'NEEDLE')).toHaveLength(MAX_CANDIDATES)
    await writeFile(join(root, 'src', 'one-more'), 'NEEDLE')
    expect(await named(accessor, 'NEEDLE')).toBeNull()
  })

  it.skipIf(process.getuid?.() === 0).each(['src/miss', 'src/deep'])(
    'leaves a file or folder it cannot open to the walk: %s',
    async (name) => {
      await tree(root)
      await chmod(join(root, name), 0)
      try {
        expect(await named(accessor, 'NEEDLE')).toBeNull()
      } finally {
        await chmod(join(root, name), 0o755)
      }
    },
  )

  it('counts links and FIFOs as candidates unread and leaves hidden links out', async () => {
    const top = join(root, 'root')
    const elsewhere = join(root, 'elsewhere')
    await mkdir(elsewhere)
    await writeFile(join(elsewhere, 'x'), 'NEEDLE')
    await tree(top)
    const src = join(top, 'src')
    await symlink('miss', join(src, 'shown'))
    await symlink(join(elsewhere, 'x'), join(src, 'hidden'))
    await symlink('../../elsewhere', join(src, 'climbs'))
    execFileSync('mkfifo', [join(src, 'pipe')])
    expect(await named(new DiskAccessor(top), 'NEEDLE')).toEqual([
      '/src/a.txt',
      '/src/edge',
      '/src/pipe',
      '/src/shown',
      '/src/wide',
    ])
  })

  it('refuses a folder swapped for a link mid-search', async () => {
    // The first file's open swaps the subfolder for a link to a folder
    // outside the mount, before the walk goes down into it: the walk takes
    // each subfolder's identity while its parent is still the one proven, so
    // it meets the link and the search reads every file instead.
    const top = join(root, 'root')
    const elsewhere = join(root, 'elsewhere')
    await mkdir(join(top, 'src', 'sub'), { recursive: true })
    await writeFile(join(top, 'src', 'first'), 'first')
    await mkdir(elsewhere)
    await writeFile(join(elsewhere, 'secret'), 'NEEDLE')
    const sub = join(top, 'src', 'sub')
    vi.resetModules()
    vi.doMock('node:fs', async (importOriginal) => {
      const real = await importOriginal<typeof Fs>()
      const swapping = ((...args: Parameters<typeof real.open>) => {
        if (!lstatSync(sub).isSymbolicLink()) {
          renameSync(sub, join(top, 'src', 'moved'))
          symlinkSync(elsewhere, sub)
        }
        real.open(...args)
      }) as typeof real.open
      return { ...real, open: swapping }
    })
    try {
      const fresh = await import('./search.ts')
      const hits = await fresh.searchFiles(new DiskAccessor(top), spec('/src'), query(), 0, -1, 8)
      expect(lstatSync(sub).isSymbolicLink()).toBe(true)
      expect(hits).toBeNull()
    } finally {
      vi.doUnmock('node:fs')
      vi.resetModules()
    }
  })

  it('leaves hidden entries and folders holding ignore files unread', async () => {
    await tree(root)
    const src = join(root, 'src')
    await mkdir(join(src, '.cache'))
    await writeFile(join(src, '.cache', 'big'), 'x'.repeat(7777))
    await mkdir(join(src, 'vendor'))
    await writeFile(join(src, 'vendor', '.gitignore'), '*\n')
    await writeFile(join(src, 'vendor', 'lib'), 'x'.repeat(7777))
    const opened: string[] = []
    vi.resetModules()
    vi.doMock('node:fs', async (importOriginal) => {
      const real = await importOriginal<typeof Fs>()
      const counted = ((...args: Parameters<typeof real.open>) => {
        opened.push(String(args[0]))
        real.open(...args)
      }) as typeof real.open
      return { ...real, open: counted }
    })
    try {
      const fresh = await import('./search.ts')
      const hits = await paths(await fresh.searchFiles(accessor, spec('/src'), query(), 0, -1, 8))
      expect(hits).toEqual([
        '/src/.cache/big',
        '/src/a.txt',
        '/src/edge',
        '/src/vendor/.gitignore',
        '/src/vendor/lib',
        '/src/wide',
      ])
      expect(opened.filter((file) => file.includes('.cache') || file.includes('vendor'))).toEqual(
        [],
      )
    } finally {
      vi.doUnmock('node:fs')
      vi.resetModules()
    }
  })

  it('leaves a file grown past its opened size to the walk', async () => {
    await mkdir(join(root, 'src'))
    await writeFile(join(root, 'src', 'grown'), 'x'.repeat(10) + '.'.repeat(2 * CHUNK) + 'NEEDLE')
    const asked: number[] = []
    vi.resetModules()
    vi.doMock('node:fs', async (importOriginal) => {
      const real = await importOriginal<typeof Fs>()
      const opened = (
        fd: number,
        options: Fs.StatOptions & { bigint: true },
        done: (err: NodeJS.ErrnoException | null, st: Fs.BigIntStats) => void,
      ): void => {
        real.fstat(fd, options, (err, st) => {
          if (err !== null) {
            done(err, st)
            return
          }
          const older = Object.create(Object.getPrototypeOf(st) as object) as Fs.BigIntStats
          done(null, Object.assign(older, st, { size: 10n }))
        })
      }
      const counted = (
        fd: number,
        buffer: Buffer,
        offset: number,
        length: number,
        position: number,
        done: (err: NodeJS.ErrnoException | null, n: number, buf: Buffer) => void,
      ): void => {
        asked.push(length)
        real.read(fd, buffer, offset, length, position, done)
      }
      return {
        ...real,
        fstat: opened as unknown as typeof real.fstat,
        read: counted as unknown as typeof real.read,
      }
    })
    try {
      const fresh = await import('./search.ts')
      const hits = await paths(await fresh.searchFiles(accessor, spec('/src'), query(), 0, -1, 8))
      expect(hits).toEqual(['/src/grown'])
      expect(asked).toEqual([11])
    } finally {
      vi.doUnmock('node:fs')
      vi.resetModules()
    }
  })

  it('leaves a large file to the walk once a read meets a NUL before a match', async () => {
    await mkdir(join(root, 'src'))
    await writeFile(join(root, 'src', 'small'), '\0' + '.'.repeat(99))
    await writeFile(join(root, 'src', 'large'), '\0' + '.'.repeat(CHUNK))
    expect(await named(accessor, 'NEEDLE')).toEqual(['/src/large'])
  })

  // A file's name never keeps the search from reading it: one holding the
  // text is a candidate and one without it is not.
  it('reads a binary-extension file as any file', async () => {
    await tree(root)
    await writeFile(join(root, 'src', 'w.npy'), 'NEEDLE in an array')
    await writeFile(join(root, 'src', 'x.npy'), 'x'.repeat(7777))
    const found = await named(accessor, 'NEEDLE')
    expect(found).toContain('/src/w.npy')
    expect(found).not.toContain('/src/x.npy')
  })

  it('answers nothing once its signal is aborted', async () => {
    await tree(root)
    const stopped = new AbortController()
    stopped.abort()
    expect(await searchFiles(accessor, spec('/src'), query(), 0, -1, 8, stopped.signal)).toBeNull()
  })

  it.each([-1, 10])(
    'enters no further folder once its signal is aborted mid-walk (limit %i)',
    async (limit) => {
      await mkdir(join(root, 'src', 'a'), { recursive: true })
      await mkdir(join(root, 'src', 'b'))
      await writeFile(join(root, 'src', 'b', 'x.txt'), 'NEEDLE')
      const src = join(root, 'src')
      const stopped = new AbortController()
      const listed: string[] = []
      vi.resetModules()
      vi.doMock('node:fs/promises', async (importOriginal) => {
        const real = await importOriginal<typeof FsPromises>()
        const counted = ((...args: Parameters<typeof real.readdir>) => {
          const below = relative(src, String(args[0]))
          if (!below.startsWith('..')) {
            listed.push(below)
            if (below === 'a') stopped.abort()
          }
          return real.readdir(...args)
        }) as typeof real.readdir
        return { ...real, readdir: counted }
      })
      try {
        const fresh = await import('./search.ts')
        expect(
          await fresh.searchFiles(accessor, spec('/src'), query(), 0, limit, 8, stopped.signal),
        ).toBeNull()
        expect(listed).toEqual(['', 'a'])
      } finally {
        vi.doUnmock('node:fs/promises')
        vi.resetModules()
      }
    },
  )

  it.each([-1, 10])(
    'lists no folder once its signal is aborted on the way into it (limit %i)',
    async (limit) => {
      await mkdir(join(root, 'src', 'a'), { recursive: true })
      await mkdir(join(root, 'src', 'b'))
      const src = join(root, 'src')
      const stopped = new AbortController()
      const listed: string[] = []
      vi.resetModules()
      vi.doMock('node:fs/promises', async (importOriginal) => {
        const real = await importOriginal<typeof FsPromises>()
        const counted = ((...args: Parameters<typeof real.readdir>) => {
          const below = relative(src, String(args[0]))
          if (!below.startsWith('..')) listed.push(below)
          return real.readdir(...args)
        }) as typeof real.readdir
        const entering = ((...args: Parameters<typeof real.lstat>) => {
          if (relative(src, String(args[0])) === 'a') stopped.abort()
          return real.lstat(...args)
        }) as typeof real.lstat
        return { ...real, readdir: counted, lstat: entering }
      })
      try {
        const fresh = await import('./search.ts')
        expect(
          await fresh.searchFiles(accessor, spec('/src'), query(), 0, limit, 8, stopped.signal),
        ).toBeNull()
        expect(listed).toEqual([''])
      } finally {
        vi.doUnmock('node:fs/promises')
        vi.resetModules()
      }
    },
  )

  it('takes no further entry into the walk-limit count once its signal is aborted', async () => {
    await mkdir(join(root, 'src'))
    for (const name of ['f0', 'f1', 'f2']) await writeFile(join(root, 'src', name), 'other')
    const src = join(root, 'src')
    const stopped = new AbortController()
    const taken: string[] = []
    vi.resetModules()
    vi.doMock('node:fs/promises', async (importOriginal) => {
      const real = await importOriginal<typeof FsPromises>()
      const watched = (async (...args: Parameters<typeof real.readdir>) => {
        const found = await real.readdir(...args)
        if (relative(src, String(args[0])) === '') {
          for (const entry of found as unknown as Fs.Dirent[]) {
            const folder = entry.isDirectory()
            entry.isDirectory = () => {
              taken.push(entry.name)
              stopped.abort()
              return folder
            }
          }
        }
        return found
      }) as typeof real.readdir
      return { ...real, readdir: watched }
    })
    try {
      const fresh = await import('./search.ts')
      expect(
        await fresh.searchFiles(accessor, spec('/src'), query(), 0, 10, 8, stopped.signal),
      ).toBeNull()
      expect(taken).toEqual(['f0'])
    } finally {
      vi.doUnmock('node:fs/promises')
      vi.resetModules()
    }
  })

  it.each([0, 6])('skips body reads past %i bytes but keeps ignore files', async (maxFilesize) => {
    const src = join(root, 'src')
    await mkdir(join(src, 'child'), { recursive: true })
    await writeFile(join(src, 'child', '.rgignore'), 'ignored.txt\n')
    await writeFile(join(src, 'equal'), 'NEEDLE')
    await writeFile(join(src, 'over'), 'NEEDLE!')
    await writeFile(join(src, 'excluded'), 'short')
    const sizes = new Set<number>()
    vi.resetModules()
    vi.doMock('node:fs', async (importOriginal) => {
      const real = await importOriginal<typeof Fs>()
      const counted = ((...args: Parameters<typeof real.read>) => {
        sizes.add(real.fstatSync(args[0]).size)
        real.read(...args)
      }) as typeof real.read
      return { ...real, read: counted }
    })
    try {
      const fresh = await import('./search.ts')
      const filter = query({ shouldSearchFile: (key) => key !== 'excluded', maxFilesize })
      const hits = await paths(await fresh.searchFiles(accessor, spec('/src'), filter, 6, -1, 8))
      expect([...sizes]).toEqual(maxFilesize === 0 ? [] : [6])
      expect(hits).toEqual(['/src/child/.rgignore', ...(maxFilesize === 0 ? [] : ['/src/equal'])])
    } finally {
      vi.doUnmock('node:fs')
      vi.resetModules()
    }
  })

  it('leaves out, unread, the entries the walk never searches', async () => {
    await tree(root)
    const src = join(root, 'src')
    await mkdir(join(src, 'skip'))
    for (let i = 0; i <= MAX_CANDIDATES; i++) {
      await writeFile(join(src, 'skip', `f${String(i)}`), 'NEEDLE')
    }
    await writeFile(join(src, 'a.pdf'), 'x'.repeat(7777))
    await mkdir(join(src, 'vendor'))
    await writeFile(join(src, 'vendor', '.gitignore'), '*\n')
    await writeFile(join(src, 'vendor', 'lib.txt'), 'NEEDLE')
    expect(await named(accessor, 'NEEDLE')).toBeNull()
    const asked: [string, boolean][] = []
    const admits = (key: string, isDir: boolean): boolean => {
      asked.push([key, isDir])
      return isDir ? key !== 'skip' : !key.endsWith('.pdf') && !key.startsWith('vendor/')
    }
    const opened: string[] = []
    vi.resetModules()
    vi.doMock('node:fs', async (importOriginal) => {
      const real = await importOriginal<typeof Fs>()
      const counted = ((...args: Parameters<typeof real.open>) => {
        opened.push(String(args[0]))
        real.open(...args)
      }) as typeof real.open
      return { ...real, open: counted }
    })
    try {
      const fresh = await import('./search.ts')
      const hits = await paths(
        await fresh.searchFiles(
          accessor,
          spec('/src'),
          query({
            shouldSearchFile: (key) => admits(key, false),
            shouldEnterDirectory: (key) => admits(key, true),
          }),
          0,
          -1,
          8,
        ),
      )
      expect(hits).toEqual(['/src/a.txt', '/src/edge', '/src/vendor/.gitignore', '/src/wide'])
      expect(opened.filter((file) => file.endsWith('a.pdf') || file.includes('skip'))).toEqual([])
      expect(asked).toContainEqual(['deep', true])
      expect(asked).toContainEqual(['skip', true])
      expect(asked.some(([key]) => key.startsWith('skip/'))).toBe(false)
    } finally {
      vi.doUnmock('node:fs')
      vi.resetModules()
    }
  })

  it('keeps small bytes with stats and markers in a grouped search', async () => {
    await tree(root)
    const src = join(root, 'src')
    await writeFile(join(src, '.hidden'), 'NEEDLE')
    await mkdir(join(src, 'repo', '.git'), { recursive: true })
    await writeFile(join(src, 'repo', '.gitignore'), 'miss\n')
    await writeFile(join(src, 'repo', 'kept.txt'), 'other')
    await writeFile(join(src, 'deep', '.ignore'), '')
    const search = async (
      inlineBytes: number,
      prefilter: SubstringFilter = { kind: 'substring', text: 'NEEDLE' },
    ): Promise<Map<string, FileEntry>> => {
      const found = await searchFiles(
        accessor,
        spec('/src'),
        query({ prefilter }),
        inlineBytes,
        -1,
        8,
      )
      if (found === null) throw new Error('the grouped search declined')
      const entries = new Map<string, FileEntry>()
      for await (const entry of found) entries.set(entry.path.virtual, entry)
      return entries
    }
    const full = await search(2 * CHUNK)
    const unread = [
      '/src/.hidden',
      '/src/deep/.ignore',
      '/src/deep/b.txt',
      '/src/repo/.git',
      '/src/repo/.gitignore',
      '/src/repo/kept.txt',
    ]
    expect([...full.keys()].sort()).toEqual(
      [...unread, '/src/a.txt', '/src/edge', '/src/wide'].sort(),
    )
    for (const name of unread) {
      expect(full.get(name)?.stat).toBeUndefined()
      expect(full.get(name)?.content).toBeUndefined()
    }
    expect(full.get('/src/a.txt')?.content).toEqual(new TextEncoder().encode('one NEEDLE here'))
    expect(full.get('/src/edge')?.content).toEqual(
      new Uint8Array(await readFile(join(src, 'edge'))),
    )
    for (const [name, entry] of full) {
      if (unread.includes(name)) continue
      const want = (await stat(accessor, entry.path)).with({ fingerprint: null })
      expect(entry.stat?.with({ fingerprint: null })).toEqual(want)
    }
    const small = await search(100)
    expect(small.get('/src/a.txt')?.content).toEqual(new TextEncoder().encode('one NEEDLE here'))
    expect(small.get('/src/edge')?.content).toBeUndefined()
    expect(
      (
        await search(100, {
          kind: 'any-of',
          parts: [
            { kind: 'substring', text: 'NEEDLE' },
            { kind: 'substring', text: 'other' },
          ],
        })
      ).has('/src/miss'),
    ).toBe(true)
  })

  it('leaves the room a file that does not match took to the next', async () => {
    await mkdir(join(root, 'src'))
    await writeFile(join(root, 'src', 'a'), 'x'.repeat(100))
    await writeFile(join(root, 'src', 'b'), 'NEEDLE' + 'x'.repeat(94))
    await writeFile(join(root, 'src', 'c'), 'NEEDLE' + 'x'.repeat(94))
    const found = await searchFiles(accessor, spec('/src'), query(), 100, -1, 1)
    if (found === null) throw new Error('the grouped search declined')
    const kept: string[] = []
    for await (const entry of found) {
      if (entry.content !== undefined) kept.push(entry.path.virtual)
    }
    expect(kept).toEqual(['/src/b'])
  })

  it('reads past a match only the files that fit the room left', async () => {
    await mkdir(join(root, 'src'))
    for (let i = 0; i < 4; i++) {
      await writeFile(join(root, 'src', `f${String(i)}`), 'NEEDLE' + '.'.repeat(2 * CHUNK))
    }
    const named = new Map<number, string>()
    const deep = new Set<string>()
    vi.resetModules()
    vi.doMock('node:fs', async (importOriginal) => {
      const real = await importOriginal<typeof Fs>()
      const naming = (
        file: Fs.PathLike,
        flags: Fs.OpenMode,
        done: (err: NodeJS.ErrnoException | null, fd: number) => void,
      ): void => {
        real.open(file, flags, (err, fd) => {
          if (err === null) named.set(fd, basename(String(file)))
          done(err, fd)
        })
      }
      const reading = (
        fd: number,
        buffer: Buffer,
        offset: number,
        length: number,
        position: number,
        done: (err: NodeJS.ErrnoException | null, n: number, buf: Buffer) => void,
      ): void => {
        if (position > 0) deep.add(named.get(fd) ?? '')
        real.read(fd, buffer, offset, length, position, done)
      }
      return {
        ...real,
        open: naming as unknown as typeof real.open,
        read: reading as unknown as typeof real.read,
      }
    })
    try {
      const fresh = await import('./search.ts')
      const found = await fresh.searchFiles(accessor, spec('/src'), query(), 3 * CHUNK, -1, 4)
      if (found === null) throw new Error('the grouped search declined')
      const kept: string[] = []
      for await (const entry of found) {
        if (entry.content !== undefined) kept.push(basename(entry.path.virtual))
      }
      expect(kept).toHaveLength(1)
      expect([...deep]).toEqual(kept)
    } finally {
      vi.doUnmock('node:fs')
      vi.resetModules()
    }
  })

  it('reads width files at once and answers as one at a time would', async () => {
    await mkdir(join(root, 'src'))
    for (let i = 0; i < 24; i++) {
      await writeFile(join(root, 'src', `f${String(i)}`), i % 3 === 0 ? 'NEEDLE' : 'other')
    }
    let inFlight = 0
    let most = 0
    vi.resetModules()
    vi.doMock('node:fs', async (importOriginal) => {
      const real = await importOriginal<typeof Fs>()
      const counted = ((...args: Parameters<typeof real.open>) => {
        inFlight += 1
        most = Math.max(most, inFlight)
        real.open(...args)
      }) as typeof real.open
      const closing = ((...args: Parameters<typeof real.close>) => {
        inFlight -= 1
        real.close(...args)
      }) as typeof real.close
      return { ...real, open: counted, close: closing }
    })
    try {
      const fresh = await import('./search.ts')
      const wide = await paths(await fresh.searchFiles(accessor, spec('/src'), query(), 0, -1, 4))
      expect(most).toBeGreaterThan(1)
      expect(most).toBeLessThanOrEqual(4)
      expect(wide).toEqual(await named(accessor, 'NEEDLE', { width: 1 }))
    } finally {
      vi.doUnmock('node:fs')
      vi.resetModules()
    }
  })
})

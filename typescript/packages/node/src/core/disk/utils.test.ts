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

import * as fs from 'node:fs/promises'
import { chmod, mkdir, realpath, symlink, writeFile } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { spec, tmpRoot } from '../../../tests/test-utils.ts'
import { gnuBasename as basename, norm, parent } from '@struktoai/mirage-core/utils/path'
import { resolveInside, shownTarget } from './utils.ts'

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof fs>()
  return {
    ...actual,
    readdir: vi.fn(actual.readdir),
    realpath: vi.fn(actual.realpath),
    opendir: vi.fn(actual.opendir),
    open: vi.fn(actual.open),
    lstat: vi.fn(actual.lstat),
  }
})

describe('norm', () => {
  it('always returns leading slash', () => {
    expect(norm('foo')).toBe('/foo')
  })
  it('strips trailing slashes', () => {
    expect(norm('/foo///')).toBe('/foo')
  })
  it('handles empty string', () => {
    expect(norm('')).toBe('/')
  })
  it('handles root', () => {
    expect(norm('/')).toBe('/')
  })
})

describe('parent', () => {
  it('returns the parent directory', () => {
    expect(parent('/a/b/c')).toBe('/a/b')
  })
  it('returns / for top-level paths', () => {
    expect(parent('/x')).toBe('/')
  })
  it('returns / for /', () => {
    expect(parent('/')).toBe('/')
  })
})

describe('basename', () => {
  it('returns the last segment', () => {
    expect(basename('/a/b/c')).toBe('c')
  })
  it('returns / for /', () => {
    expect(basename('/')).toBe('/')
  })
  it('handles single-segment paths', () => {
    expect(basename('/x')).toBe('x')
  })
})

describe('resolveInside', () => {
  let root: string
  let outside: string
  let cleanup: () => void
  let cleanupOutside: () => void

  beforeEach(async () => {
    ;({ root, cleanup } = tmpRoot('mirage-core-disk-inside-'))
    ;({ root: outside, cleanup: cleanupOutside } = tmpRoot('mirage-core-disk-outside-'))
    await mkdir(join(root, 'lib'))
    await writeFile(join(root, 'lib', 'a.txt'), 'a')
    await writeFile(join(outside, 'secret.txt'), 's')
    await symlink('lib', join(root, 'lib64'))
    await symlink(join(outside, 'secret.txt'), join(root, 'abs'))
    await symlink(join('..', 'nope', 'python3'), join(root, 'dangling'))
  })
  afterEach(() => {
    cleanup()
    cleanupOutside()
  })

  it.each([
    ['up', join('lib', 'a.txt'), join('lib', 'a.txt')],
    [join('lib', 'back'), join('..', 'lib64'), join('..', 'lib64')],
    [join('lib', 'here'), '.', '.'],
    ['self', 'self', 'self'],
    [join('lib', 'out'), join('..', '..', 'outside', 'secret.txt'), null],
    ['out', join('..', 'outside'), null],
    ['detour', 'lib/../../root/lib', null],
    ['host', '/etc/hosts', null],
  ])('shows %s -> %s only when its target stays in the root', async (link, target, shown) => {
    await symlink(target, join(root, link))
    expect(await shownTarget(root, join(root, link))).toBe(shown)
  })
  it('hides a link it cannot read', async () => {
    expect(await shownTarget(root, join(root, 'gone'))).toBeNull()
  })
  it('hides a link whose target is not UTF-8', async () => {
    await symlink(Buffer.from([0x61, 0xff, 0x62]), join(root, 'raw'))
    expect(await shownTarget(root, join(root, 'raw'))).toBeNull()
  })
  it('answers the host path for a path with no link in it', async () => {
    expect(await resolveInside(root, spec('/lib/a.txt'))).toBe(join(resolve(root), 'lib', 'a.txt'))
  })
  it('answers a path past an absent component, for the op to create or refuse', async () => {
    expect(await resolveInside(root, spec('/new/x.txt'))).toBe(join(resolve(root), 'new', 'x.txt'))
  })
  it('refuses a directory link on the way as ENOENT naming the operand', async () => {
    await expect(resolveInside(root, spec('/lib64/a.txt'))).rejects.toMatchObject({
      code: 'ENOENT',
      message: '/lib64/a.txt',
    })
  })
  it('probes nothing beneath a host link', async () => {
    await symlink(outside, join(root, 'out'))
    const probes = [fs.lstat, fs.open, fs.realpath, fs.readdir, fs.opendir].map((fn) =>
      vi.mocked(fn),
    )
    for (const probe of probes) probe.mockClear()
    await expect(resolveInside(root, spec('/out/secret.txt/deeper'))).rejects.toMatchObject({
      code: 'ENOENT',
    })
    const touched = probes.flatMap((probe) => probe.mock.calls.map(([target]) => String(target)))
    expect(touched.filter((target) => target.startsWith(join(resolve(root), 'out') + sep))).toEqual(
      [],
    )
  })
  it('leaves no probe failing unseen when a name early in the path is absent', async () => {
    expect(await resolveInside(root, spec('/new/a/b/c'))).toBe(
      join(resolve(root), 'new', 'a', 'b', 'c'),
    )
    await new Promise((settled) => setTimeout(settled, 20))
  })
  it('logs a failure of a probe the walk never awaits', async () => {
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => undefined)
    vi.mocked(fs.open).mockRejectedValueOnce(Object.assign(new Error('denied'), { code: 'EACCES' }))
    await expect(resolveInside(root, spec('/lib64/a.txt'))).rejects.toMatchObject({
      code: 'ENOENT',
    })
    await new Promise((settled) => setTimeout(settled, 20))
    expect(debug).toHaveBeenCalledWith('Disk probe failed:', 'EACCES')
    debug.mockRestore()
  })
  it('opens each parent once for a batch of checks that share their opens', async () => {
    // Checks that share `opened` prove a parent readable once for all of
    // them, and one that does not share it opens the parent again.
    await mkdir(join(root, '1', '2'), { recursive: true })
    for (const name of ['3', '4', '5']) await writeFile(join(root, '1', '2', name), 'x')
    const open = vi.mocked(fs.open)
    const folderOpens = (): string[] =>
      open.mock.calls
        .filter(
          ([, flags]) => typeof flags === 'number' && (flags & fs.constants.O_DIRECTORY) !== 0,
        )
        .map(([target]) => String(target))
    open.mockClear()
    const opened = new Map<string, Promise<void>>()
    for (const name of ['3', '4', '5']) {
      await resolveInside(root, spec(`/1/2/${name}`), undefined, opened)
    }
    const folders = [resolve(root), join(resolve(root), '1'), join(resolve(root), '1', '2')]
    expect(folderOpens()).toEqual(folders)
    await resolveInside(root, spec('/1/2/3'))
    expect(folderOpens().slice(3)).toEqual(folders)
  })
  it('refuses a link out of the root as the leaf', async () => {
    await expect(resolveInside(root, spec('/abs'))).rejects.toMatchObject({ code: 'ENOENT' })
  })
  it('refuses a dangling link', async () => {
    await expect(resolveInside(root, spec('/dangling'))).rejects.toMatchObject({ code: 'ENOENT' })
  })
  it('names the operand, not the host, when a component is unreadable', async () => {
    await mkdir(join(root, 'locked'))
    await writeFile(join(root, 'locked', 'f.txt'), 'x')
    await chmod(join(root, 'locked'), 0)
    try {
      const err = await resolveInside(root, spec('/locked/f.txt')).then(
        () => null,
        (e: unknown) => e as Error & { code?: string },
      )
      expect(err?.code).toBe('EACCES')
      expect(err?.message).toBe('/locked/f.txt')
    } finally {
      await chmod(join(root, 'locked'), 0o755)
    }
  })
  it('accepts infrastructure root aliases but rejects links below them', async () => {
    const alias = join(outside, 'root-alias')
    await symlink(root, alias)
    expect(await resolveInside(alias, spec('/lib/a.txt'))).toBe(join(alias, 'lib/a.txt'))
    await expect(resolveInside(alias, spec('/lib64/a.txt'))).rejects.toMatchObject({
      code: 'ENOENT',
    })
  })
  it('allows a filesystem root mount', async () => {
    const canonical = await realpath(root)
    expect(await resolveInside('/', spec(canonical))).toBe(canonical)
  })
  it('still refuses a .. escape', async () => {
    await expect(resolveInside(root, spec('/../escaped'))).rejects.toThrow(/escapes root/)
  })
})

it.each(['LIB/a.txt', 'lib/A.TXT', 'LIB/new.txt'])(
  'refuses a case alias before accessing %s',
  async (key) => {
    const { root, cleanup } = tmpRoot('mirage-disk-case-')
    try {
      await mkdir(join(root, 'lib'))
      await writeFile(join(root, 'lib', 'a.txt'), 'secret')
      const folded = await realpath(join(root, 'lib')).then((canonical) =>
        realpath(join(root, 'LIB')).then(
          (alias) => canonical === alias,
          () => false,
        ),
      )
      if (folded) {
        await expect(resolveInside(root, spec('/' + key))).rejects.toMatchObject({ code: 'ENOENT' })
      } else {
        expect(await resolveInside(root, spec('/' + key))).toBe(join(root, key))
      }
    } finally {
      cleanup()
    }
  },
)

it('proves native folded names without rescanning siblings', async () => {
  const { root, cleanup } = tmpRoot('mirage-disk-sibling-scan-')
  try {
    for (let i = 0; i < 40; i++) await writeFile(join(root, `file${String(i)}.txt`), 'x')
    if (
      !(await fs.access(join(root, 'FILE0.TXT')).then(
        () => true,
        () => false,
      ))
    )
      return
    const listing = vi.mocked(fs.readdir)
    listing.mockClear()
    try {
      for (let i = 0; i < 40; i++)
        expect(await resolveInside(root, spec(`/file${String(i)}.txt`))).toBe(
          join(root, `file${String(i)}.txt`),
        )
      expect(listing).not.toHaveBeenCalled()
    } finally {
      listing.mockClear()
    }
  } finally {
    cleanup()
  }
})

it.each(['preserved', 'unsupported'])(
  'falls back from %s native paths and refuses aliases',
  async (native) => {
    const { root, cleanup } = tmpRoot('mirage-disk-native-fallback-')
    const canonical = vi.mocked(fs.realpath)
    try {
      await writeFile(join(root, 'file.txt'), 'x')
      const folded = await fs.access(join(root, 'FILE.TXT')).then(
        () => true,
        () => false,
      )
      canonical.mockImplementation((file) => {
        if (native === 'unsupported')
          return Promise.reject(Object.assign(new Error('unsupported'), { code: 'ENOTSUP' }))
        return Promise.resolve(String(file))
      })
      expect(await resolveInside(root, spec('/file.txt'))).toBe(join(root, 'file.txt'))
      if (folded)
        await expect(resolveInside(root, spec('/FILE.TXT'))).rejects.toMatchObject({
          code: 'ENOENT',
        })
    } finally {
      canonical.mockReset()
      canonical.mockImplementation((await vi.importActual<typeof fs>('node:fs/promises')).realpath)
      cleanup()
    }
  },
)

it('checks parent listing permission even when a native spelling proof succeeds', async () => {
  const { root, cleanup } = tmpRoot('mirage-disk-parent-permission-')
  const actual = await vi.importActual<typeof fs>('node:fs/promises')
  const openDir = vi.mocked(fs.open)
  const listDir = vi.mocked(fs.readdir)
  const native = vi.mocked(fs.realpath)
  const lookup = vi.mocked(fs.lstat)
  try {
    await writeFile(join(root, 'file.txt'), 'x')
    const info = await actual.lstat(join(root, 'file.txt'))
    lookup.mockResolvedValue(info)
    native.mockResolvedValue(join(root, 'file.txt'))
    vi.stubGlobal(
      'process',
      new Proxy(process, {
        get(target, property, receiver) {
          return property === 'platform'
            ? 'darwin'
            : (Reflect.get(target, property, receiver) as unknown)
        },
      }),
    )
    const error = Object.assign(new Error('denied'), { code: 'EACCES' })
    openDir.mockClear().mockRejectedValue(error)
    listDir.mockRejectedValue(error)
    await expect(resolveInside(root, spec('/file.txt'))).rejects.toMatchObject({ code: 'EACCES' })
    expect(openDir).toHaveBeenCalledOnce()
  } finally {
    vi.unstubAllGlobals()
    openDir.mockReset().mockImplementation(actual.open)
    listDir.mockReset().mockImplementation(actual.readdir)
    native.mockReset().mockImplementation(actual.realpath)
    lookup.mockReset().mockImplementation(actual.lstat)
    cleanup()
  }
})

it.each(['canonical', 'preserved', 'wrong_leaf', 'different_path', 'symlink', 'inode', 'denied'])(
  'requires convergent native paths and the same non-link entry: %s',
  async (proof) => {
    const { root, cleanup } = tmpRoot('mirage-disk-native-proof-')
    const actual = await vi.importActual<typeof fs>('node:fs/promises')
    const native = vi.mocked(fs.realpath)
    const lookup = vi.mocked(fs.lstat)
    const listing = vi.mocked(fs.readdir)
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => undefined)
    try {
      await writeFile(join(root, 'file.txt'), 'x')
      const info = await actual.lstat(join(root, 'file.txt'))
      const alias = Object.create(info, {
        ino: { value: info.ino + (proof === 'inode' ? 1 : 0) },
        isSymbolicLink: { value: () => proof === 'symlink' },
      }) as typeof info
      vi.stubGlobal(
        'process',
        new Proxy(process, {
          get(target, property, receiver) {
            return property === 'platform'
              ? 'darwin'
              : (Reflect.get(target, property, receiver) as unknown)
          },
        }),
      )
      lookup.mockImplementation(async (file) =>
        String(file).endsWith('File.txt') ? alias : actual.lstat(file),
      )
      native.mockImplementation((file) => {
        if (proof === 'denied')
          return Promise.reject(Object.assign(new Error('denied'), { code: 'EACCES' }))
        if (proof === 'preserved') return Promise.resolve(String(file))
        if (proof === 'wrong_leaf') return Promise.resolve(join(root, 'FILE.TXT'))
        if (proof === 'different_path' && String(file).endsWith('File.txt'))
          return Promise.resolve(join(root, 'other', 'file.txt'))
        return Promise.resolve(join(root, 'file.txt'))
      })
      listing.mockClear()
      expect(await resolveInside(root, spec('/file.txt'))).toBe(join(root, 'file.txt'))
      expect(listing).toHaveBeenCalledTimes(
        ['canonical', 'symlink', 'inode'].includes(proof) ? 0 : 1,
      )
    } finally {
      vi.unstubAllGlobals()
      lookup.mockReset().mockImplementation(actual.lstat)
      native.mockReset().mockImplementation(actual.realpath)
      debug.mockRestore()
      cleanup()
    }
  },
)

it.each(['linux', 'darwin'])(
  'proves an ASCII name by a case probe without listing on %s',
  async (platform) => {
    const { root, cleanup } = tmpRoot('mirage-disk-case-probe-')
    const actual = await vi.importActual<typeof fs>('node:fs/promises')
    const lookup = vi.mocked(fs.lstat)
    const listing = vi.mocked(fs.readdir)
    try {
      await mkdir(join(root, 'lib'))
      await writeFile(join(root, 'lib', 'a.txt'), 'a')
      for (let i = 0; i < 30; i++) await writeFile(join(root, 'lib', String(i)), 'x')
      vi.stubGlobal(
        'process',
        new Proxy(process, {
          get(target, property, receiver) {
            return property === 'platform'
              ? platform
              : (Reflect.get(target, property, receiver) as unknown)
          },
        }),
      )
      lookup.mockImplementation(async (file) =>
        ['LIB', 'Lib', 'A.txt'].includes(String(file).split(sep).pop() ?? '')
          ? Promise.reject(Object.assign(new Error('absent'), { code: 'ENOENT' }))
          : actual.lstat(file),
      )
      listing.mockClear()
      for (const key of ['/lib/a.txt', '/lib/7', '/lib/29'])
        expect(await resolveInside(root, spec(key))).toBe(join(root, key.slice(1)))
      expect(listing).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
      lookup.mockReset().mockImplementation(actual.lstat)
      cleanup()
    }
  },
)

it('lists the parent of a name past ASCII', async () => {
  const { root, cleanup } = tmpRoot('mirage-disk-past-ascii-')
  const listing = vi.mocked(fs.readdir)
  try {
    await writeFile(join(root, 'caf\u00e9'), 'x')
    vi.stubGlobal(
      'process',
      new Proxy(process, {
        get(target, property, receiver) {
          return property === 'platform'
            ? 'linux'
            : (Reflect.get(target, property, receiver) as unknown)
        },
      }),
    )
    listing.mockClear()
    expect(await resolveInside(root, spec('/caf\u00e9'))).toBe(join(root, 'caf\u00e9'))
    expect(listing).toHaveBeenCalledOnce()
  } finally {
    vi.unstubAllGlobals()
    cleanup()
  }
})

it('still opens the parent of a name a probe proves', async () => {
  const { root, cleanup } = tmpRoot('mirage-disk-probe-permission-')
  const actual = await vi.importActual<typeof fs>('node:fs/promises')
  const openDir = vi.mocked(fs.open)
  try {
    await writeFile(join(root, '7'), 'x')
    openDir.mockClear().mockRejectedValue(Object.assign(new Error('denied'), { code: 'EACCES' }))
    await expect(resolveInside(root, spec('/7'))).rejects.toMatchObject({ code: 'EACCES' })
    expect(openDir).toHaveBeenCalledOnce()
  } finally {
    openDir.mockReset().mockImplementation(actual.open)
    cleanup()
  }
})

it('opens a proven parent instead of listing it', async () => {
  const { root, cleanup } = tmpRoot('mirage-disk-parent-open-')
  const openDir = vi.mocked(fs.opendir)
  try {
    await mkdir(join(root, 'lib'))
    for (let i = 0; i < 30; i++) await writeFile(join(root, 'lib', String(i)), 'x')
    openDir.mockClear()
    expect(await resolveInside(root, spec('/lib/7'))).toBe(join(root, 'lib', '7'))
    expect(openDir).not.toHaveBeenCalled()
  } finally {
    cleanup()
  }
})

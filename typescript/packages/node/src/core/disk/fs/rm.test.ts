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

import type * as FsPromises from 'node:fs/promises'
import {
  access,
  chmod,
  lstat,
  mkdir,
  open,
  readdir,
  rmdir,
  unlink,
  writeFile,
} from 'node:fs/promises'
import { existsSync, readdirSync, renameSync, symlinkSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DiskState } from '../client.ts'
import { spec, tmpRoot } from '../../../../tests/test-utils.ts'
import type { FsError } from '@struktoai/mirage-core/errors/types'
import { rmR } from './rm.ts'

vi.mock('node:fs/promises', { spy: true })

let root: string
let client: DiskState
let cleanup: () => void

beforeEach(() => {
  ;({ root, client, cleanup } = tmpRoot('mirage-core-disk-rmR-'))
})
afterEach(() => {
  vi.resetAllMocks()
  cleanup()
})

async function grow(names: readonly string[]): Promise<void> {
  for (const name of names) {
    await mkdir(name.endsWith('/') ? join(root, name) : dirname(join(root, name)), {
      recursive: true,
    })
    if (!name.endsWith('/')) await writeFile(join(root, name), 'a')
  }
}

function names(folder = ''): string[] {
  return (readdirSync(join(root, folder), { recursive: true }) as string[]).sort()
}

/** Has another process on the host swap a mount's folder for a link to `outside`, once. */
function swap(folder: string): void {
  if (names().includes('moved')) return
  renameSync(join(root, 'mount', folder), join(root, 'moved'))
  symlinkSync(join(root, 'outside'), join(root, 'mount', folder))
}

/** Brings the swap of `folder` about just before or after the walk's `call` on an entry. */
async function stage(when: string, call: string, at: string, folder: string): Promise<void> {
  const real = await vi.importActual<typeof FsPromises>('node:fs/promises')
  const staged = async <T>(host: unknown, run: () => Promise<T>): Promise<T> => {
    // The walk alone names an entry by its bytes, not the path check.
    const due = Buffer.isBuffer(host) && basename(String(host)) === at
    if (due && when === 'before') swap(folder)
    const answer = await run()
    if (due && when === 'after') swap(folder)
    return answer
  }
  if (call === 'unlink') {
    vi.mocked(unlink).mockImplementation((host) => staged(host, () => real.unlink(host)))
  } else if (call === 'rmdir') {
    vi.mocked(rmdir).mockImplementation((host) => staged(host, () => real.rmdir(host)))
  } else {
    vi.mocked(open).mockImplementation((host, flags) => staged(host, () => real.open(host, flags)))
    vi.mocked(lstat).mockImplementation((host, options) =>
      staged(host, () => real.lstat(host, options)),
    )
  }
}

describe('core/disk/fs/rm.rmR', () => {
  it('removes a directory recursively', async () => {
    await mkdir(join(root, 'd'))
    await writeFile(join(root, 'd', 'x'), 'x')
    await rmR(client, spec('/d'))
    await expect(access(join(root, 'd'))).rejects.toThrow()
  })
  it('removes a single file', async () => {
    await writeFile(join(root, 'x'), '')
    await rmR(client, spec('/x'))
    await expect(access(join(root, 'x'))).rejects.toThrow()
  })
  it('is a no-op on missing path (force:true)', async () => {
    await expect(rmR(client, spec('/missing'))).resolves.toBeUndefined()
  })

  it('takes one tree together with another removal of it', async () => {
    // Each finds entries the other has taken, which is no failure.
    const files = Array.from({ length: 200 }, (_, i) => `d/s${String(i % 8)}/f${String(i)}`)
    await grow(files)
    await Promise.all([rmR(client, spec('/d')), rmR(client, spec('/d'))])
    expect(names()).toEqual([])
  })

  // Another process on the host swaps a folder for a link to one that holds the
  // same, just before or after a call of the walk's: by its time a folder is
  // reached and goes on being the one it was, or its name is a link. macOS
  // before 15.4 has no such reach.
  it.runIf(process.platform === 'linux' || existsSync('/.nofollow/')).each([
    {
      when: 'before',
      call: 'look',
      at: 'a',
      swapped: 'a',
      named: '/a/d',
      moved: ['d', 'd/e', 'd/e/f'],
    },
    { when: 'after', call: 'look', at: 'a', swapped: 'a', named: null, moved: [] },
    { when: 'after', call: 'look', at: 'd', swapped: 'a', named: null, moved: [] },
    { when: 'before', call: 'unlink', at: 'e', swapped: 'a/d/e', named: null, moved: ['f'] },
    { when: 'before', call: 'look', at: 'e', swapped: 'a/d/e', named: null, moved: ['f'] },
    { when: 'after', call: 'look', at: 'e', swapped: 'a/d/e', named: '/a/d/e', moved: [] },
    { when: 'before', call: 'unlink', at: 'f', swapped: 'a/d/e', named: '/a/d/e', moved: [] },
    { when: 'before', call: 'unlink', at: 'f', swapped: 'a', named: null, moved: [] },
    { when: 'before', call: 'rmdir', at: 'e', swapped: 'a/d/e', named: '/a/d/e', moved: [] },
    { when: 'before', call: 'rmdir', at: 'e', swapped: 'a', named: null, moved: [] },
  ])('$swapped swapped $when the $call of $at leads nowhere', async (row) => {
    const kept = row.swapped === 'a' ? ['d', 'd/e', 'd/e/f'] : ['f']
    await grow(['mount/a/d/e/f', join('outside', kept.at(-1) ?? '')])
    await stage(row.when, row.call, row.at, row.swapped)
    const removal = rmR(new DiskState(join(root, 'mount')), spec('/a/d'))
    if (row.named === null) await removal
    else await expect(removal).rejects.toMatchObject({ code: 'ENOTDIR', virtualPath: row.named })
    expect(names('moved')).toEqual(row.moved)
    expect(names('outside')).toEqual(kept)
  })

  it('removes a tree on a disk that tells no types', async () => {
    await grow(['d/a', 'd/é/f', 'd/n/'])
    const real = await vi.importActual<typeof FsPromises>('node:fs/promises')
    // Node looks at each name itself there, which fails below a path of bytes.
    vi.mocked(readdir).mockImplementation((host, options) => {
      const { withFileTypes } = options as { withFileTypes?: boolean }
      return withFileTypes === true
        ? Promise.reject(new TypeError('neither a string nor a buffer'))
        : real.readdir(host, options)
    })
    await rmR(client, spec('/d'))
    expect(names()).toEqual([])
  })

  it('names a folder that was away when listed and is back to stay', async () => {
    await grow(['d/e/f'])
    const real = await vi.importActual<typeof FsPromises>('node:fs/promises')
    const away = Object.assign(new Error('away'), { code: 'ENOENT' })
    vi.mocked(readdir)
      .mockImplementationOnce((host, options) => real.readdir(host, options))
      .mockRejectedValueOnce(away)
    const refused = { code: 'ENOTEMPTY', virtualPath: '/d/e' }
    await expect(rmR(client, spec('/d'))).rejects.toMatchObject(refused)
    expect(names()).toEqual(['d', 'd/e', 'd/e/f'])
  })

  // macOS has no such names.
  it.runIf(process.platform === 'linux')('removes names that are not UTF-8', async () => {
    await grow(['d/a'])
    const raw = Buffer.concat([Buffer.from(join(root, 'd/')), Buffer.from([0x62, 0xff])])
    await mkdir(raw)
    await writeFile(Buffer.concat([raw, Buffer.from([0x2f, 0xfe])]), '')
    await rmR(client, spec('/d'))
    expect(names()).toEqual([])
  })

  it('removes below a mount root that is a link', async () => {
    await grow(['real/a/d/f', 'real/a/g'])
    symlinkSync(join(root, 'real'), join(root, 'mount'))
    await rmR(new DiskState(join(root, 'mount')), spec('/a/d'))
    expect(names('real')).toEqual(['a', 'a/g'])
  })

  // Where no path of its own leads to a folder (an older macOS, a volume
  // without ids, a system without /proc) and on Windows. A swap past the look
  // at a folder can lead astray there, as it can Node's own rm; a link found
  // in its place is still never entered.
  describe.each(['by name', 'on Windows'])('going %s', (how) => {
    const { platform } = process
    beforeEach(() => {
      if (how === 'on Windows') Object.defineProperty(process, 'platform', { value: 'win32' })
      else vi.mocked(access).mockRejectedValue(Object.assign(new Error('none'), { code: 'ENOENT' }))
    })
    afterEach(() => {
      Object.defineProperty(process, 'platform', { value: platform })
    })

    it('removes a tree', async () => {
      await grow(['d/a', 'd/e/f', 'd/n/', 'x'])
      await rmR(client, spec('/d'))
      expect(names()).toEqual(['x'])
    })

    it('enters no link in the place of a listed folder', async () => {
      await grow(['mount/a/d/e/f', 'outside/f'])
      await stage('before', 'look', 'e', 'a/d/e')
      await rmR(new DiskState(join(root, 'mount')), spec('/a/d'))
      expect(names()).toEqual(['mount', 'mount/a', 'moved', 'moved/f', 'outside', 'outside/f'])
    })

    it('enters no link on the way to the operand', async () => {
      await grow(['mount/a/d/f', 'outside/d/f'])
      await stage('before', 'look', 'a', 'a')
      const removal = rmR(new DiskState(join(root, 'mount')), spec('/a/d'))
      await expect(removal).rejects.toMatchObject({ code: 'ENOTDIR', virtualPath: '/a/d' })
      expect([names('moved'), names('outside')]).toEqual([
        ['d', 'd/f'],
        ['d', 'd/f'],
      ])
    })
  })
})

// Which entries go, stay and are named: measured on debian:stable-slim
// (coreutils 9.7) as an unprivileged user. The order entries are listed in is
// the disk's own, so where two refuse, the error names either.
describe.skipIf(process.getuid?.() === 0)('core/disk/fs/rm.rmR past a refusal', () => {
  /** The error of a removal run while `modes` hold, null when it had none. */
  async function removed(
    modes: Readonly<Record<string, number>>,
    operand: string,
  ): Promise<{ error: FsError | null; stays: string[] }> {
    for (const [name, mode] of Object.entries(modes)) await chmod(join(root, name), mode)
    let error: FsError | null = null
    try {
      await rmR(client, spec(operand))
    } catch (err) {
      error = err as FsError
    }
    for (const name of Object.keys(modes)) await chmod(join(root, name), 0o755).catch(() => null)
    return { error, stays: names() }
  }

  it.each([
    {
      name: 'a folder refuses its file',
      tree: ['d/a', 'd/e/f', 'd/z'],
      modes: { 'd/e': 0o555 },
      operand: '/d',
      named: ['/d/e/f'],
      stays: ['d', 'd/e', 'd/e/f'],
    },
    {
      name: 'two folders refuse theirs',
      tree: ['d/a', 'd/e/f', 'd/g/h', 'd/open/o', 'd/z'],
      modes: { 'd/e': 0o555, 'd/g': 0o555 },
      operand: '/d',
      named: ['/d/e/f', '/d/g/h'],
      stays: ['d', 'd/e', 'd/e/f', 'd/g', 'd/g/h'],
    },
    {
      name: 'a folder refuses its emptied folder',
      tree: ['d/a', 'd/e/s/f'],
      modes: { 'd/e': 0o555 },
      operand: '/d',
      named: ['/d/e/s'],
      stays: ['d', 'd/e', 'd/e/s'],
    },
    {
      name: 'a folder cannot be listed',
      tree: ['d/a', 'd/n/f', 'd/z'],
      modes: { 'd/n': 0 },
      operand: '/d',
      named: ['/d/n'],
      stays: ['d', 'd/n', 'd/n/f'],
    },
    {
      name: 'the operand refuses its entries',
      tree: ['d/a', 'd/s/f'],
      modes: { d: 0o555 },
      operand: '/d',
      named: ['/d/a', '/d/s'],
      stays: ['d', 'd/a', 'd/s'],
    },
    {
      name: "the operand's folder refuses it",
      tree: ['p/d/a', 'p/d/s/f'],
      modes: { p: 0o555 },
      operand: '/p/d',
      named: ['/p/d'],
      stays: ['p', 'p/d'],
    },
  ])('leaves only what is refused: $name', async ({ tree, modes, operand, named, stays }) => {
    await grow(tree)
    const { error, stays: left } = await removed(modes, operand)
    expect(error?.code).toBe('EACCES')
    expect(named).toContain(error?.virtualPath)
    expect(error?.message).not.toContain(root)
    expect(left).toEqual(stays)
  })

  it.each([
    ['/d', []],
    ['/d/n', ['d']],
  ])('removes an empty folder it cannot list, under %s', async (operand, stays) => {
    await grow(['d/n/'])
    expect(await removed({ 'd/n': 0 }, operand)).toEqual({ error: null, stays })
  })

  it('goes on past a folder another removal takes first', async () => {
    const real = await vi.importActual<typeof FsPromises>('node:fs/promises')
    await grow(['d/a', 'd/e/', 'd/n/'])
    vi.mocked(rmdir).mockImplementation(async (host) => {
      await real.rmdir(host)
      await real.rmdir(host)
    })
    expect(await removed({ 'd/n': 0 }, '/d')).toEqual({ error: null, stays: [] })
  })

  it("removes a mount's own root as any folder", async () => {
    // What the root stands in need not be readable, only searchable.
    await grow(['in/root/a', 'in/root/e/f', 'in/root/n/'])
    client = new DiskState(join(root, 'in/root'))
    const modes = { 'in/root/e': 0o555, 'in/root/n': 0, in: 0o311 }
    const { error, stays } = await removed(modes, '/')
    expect(error?.virtualPath).toBe('/e/f')
    expect(stays).toEqual(['in', 'in/root', 'in/root/e', 'in/root/e/f'])
    expect(await removed({ in: 0o311 }, '/')).toEqual({ error: null, stays: ['in'] })
  })

  it('answers a refusal once its last removal has ended', async () => {
    // A removal still running could take a file written after the answer.
    const files = Array.from({ length: 1200 }, (_, i) => `d/s${String(i % 40)}/f${String(i)}`)
    await grow([...files, 'd/e/f'])
    const { error, stays } = await removed({ 'd/e': 0o555 }, '/d')
    expect(error?.virtualPath).toBe('/d/e/f')
    expect(stays).toEqual(['d', 'd/e', 'd/e/f'])
  })
})

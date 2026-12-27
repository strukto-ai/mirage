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
import { access, chmod, lstat, mkdir, readdir, rmdir, stat, writeFile } from 'node:fs/promises'
import { readdirSync, renameSync, symlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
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

function names(): string[] {
  return (readdirSync(root, { recursive: true }) as string[]).sort()
}

/** A promise and the call that settles it. */
function gate(): [Promise<void>, () => void] {
  let open = (): void => undefined
  const opened = new Promise<void>((resolve) => {
    open = resolve
  })
  return [
    opened,
    () => {
      open()
    },
  ]
}

/** Has another process on the host swap a mount's folder for a link to `outside`, once. */
function swap(folder: string): void {
  if (names().includes('moved')) return
  renameSync(join(root, 'mount', folder), join(root, 'moved'))
  symlinkSync(join(root, 'outside'), join(root, 'mount', folder))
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

  it('removes a link in the place of a listed folder as a link', async () => {
    await grow(['mount/d/a', 'mount/d/e/f', 'outside/f'])
    const real = await vi.importActual<typeof FsPromises>('node:fs/promises')
    vi.mocked(readdir).mockImplementationOnce(async (host, options) => {
      const entries = await real.readdir(host, options)
      swap('d/e')
      return entries
    })
    await rmR(new DiskState(join(root, 'mount')), spec('/d'))
    expect(names()).toEqual(['mount', 'moved', 'moved/f', 'outside', 'outside/f'])
  })

  // Where the swap comes, by the call it comes just before or after. A link's
  // target holds what the folder did, and one file more.
  it.each([
    { when: 'before', call: 'lstat', at: 'a/d', swapped: 'a', named: '/a/d' },
    { when: 'after', call: 'lstat', at: 'a/d', swapped: 'a', named: '/a/d' },
    { when: 'after', call: 'readdir', at: 'a/d', swapped: 'a', named: '/a/d' },
    { when: 'before', call: 'readdir', at: 'a/d/e', swapped: 'a/d/e', named: '/a/d/e' },
    { when: 'after', call: 'readdir', at: 'a/d/e', swapped: 'a/d/e', named: '/a/d/e' },
    { when: 'after', call: 'readdir', at: 'a/d/e', swapped: 'a', named: '/a/d/e' },
  ])('$swapped swapped $when the $call of $at leads nowhere', async (row) => {
    const { when, call, at, swapped, named } = row
    const below = swapped === 'a' ? 'd/e' : ''
    const kept = [join('outside', below, 'f'), join('outside', below, 'x')]
    await grow(['mount/a/d/e/f', ...kept])
    const real = await vi.importActual<typeof FsPromises>('node:fs/promises')
    const hooked = <T>(host: unknown, run: () => Promise<T>): Promise<T> => {
      if (String(host) !== join(root, 'mount', at)) return run()
      if (when === 'before') swap(swapped)
      return run().finally(() => {
        if (when === 'after') swap(swapped)
      })
    }
    if (call === 'readdir') {
      vi.mocked(readdir).mockImplementation((host, options) =>
        hooked(host, () => real.readdir(host, options)),
      )
    } else {
      vi.mocked(lstat).mockImplementation((host, options) =>
        // The path check's own looks ask for no bigints.
        options?.bigint === true
          ? hooked(host, () => real.lstat(host, options))
          : real.lstat(host, options),
      )
    }
    try {
      const refused = rmR(new DiskState(join(root, 'mount')), spec('/a/d'))
      await expect(refused).rejects.toMatchObject({ code: 'ENOTDIR', virtualPath: named })
    } finally {
      vi.mocked(readdir).mockReset()
      vi.mocked(lstat).mockReset()
    }
    expect(names()).toEqual(expect.arrayContaining([...kept, 'moved']))
  })

  it('never takes a folder for its own on an answer older than its look', async () => {
    await grow(['mount/d/f', 'mount/d/e/g', 'outside/e/g'])
    const real = await vi.importActual<typeof FsPromises>('node:fs/promises')
    const [asked, answer] = gate()
    const [looked, look] = gate()
    // f asks whether d is still d, and is told so only after the swap, once
    // e has been looked at through the link.
    vi.mocked(stat).mockImplementation(async (host, options) => {
      const info = await real.stat(host, options)
      if (String(host) === join(root, 'mount/d') && options?.bigint === true) {
        answer()
        await looked
        await new Promise(setImmediate)
      }
      return info
    })
    vi.mocked(lstat).mockImplementation(async (host, options) => {
      if (String(host) !== join(root, 'mount/d/e')) return real.lstat(host, options)
      await asked
      swap('d')
      const info = await real.lstat(host, options)
      look()
      return info
    })
    try {
      const refused = rmR(new DiskState(join(root, 'mount')), spec('/d'))
      await expect(refused).rejects.toMatchObject({ code: 'ENOTDIR', virtualPath: '/d' })
    } finally {
      vi.mocked(stat).mockReset()
      vi.mocked(lstat).mockReset()
    }
    expect(names()).toContain('outside/e/g')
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
    try {
      expect(await removed({ 'd/n': 0 }, '/d')).toEqual({ error: null, stays: [] })
    } finally {
      vi.mocked(rmdir).mockReset()
    }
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

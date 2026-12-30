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

import { specOf, makePrimitive } from '../../../../../tests/fixtures/copy_strategies.ts'
import { expect, it } from 'vitest'
import { FileStat, FileType, PathSpec, type ReaddirFn, type StatFn } from '../../../../types.ts'
import { eacces } from '../../../../errors/fs.ts'
import { cpGeneric } from './cp.ts'
import { subtreeWalk } from '../../../../workspace/planner/walk.ts'
import { walk } from './walk.ts'
import { cpFlags } from './types.ts'

it('lists no more folders together than the mount of each reads', async () => {
  // /t/n is a mount below /t whose store reads one folder at a time.
  const folders: Record<string, string[]> = {
    '/t': ['/t/a/', '/t/b/', '/t/c/', '/t/n/'],
    '/t/n': ['/t/n/x/', '/t/n/y/', '/t/n/z/'],
  }
  const rounds: string[][] = [[]]
  const entries = await walk(
    async (path) => {
      rounds.at(-1)?.push(path.virtual)
      await new Promise<void>((resolve) => setImmediate(resolve))
      if (rounds.at(-1)?.length !== 0) rounds.push([])
      return folders[path.virtual] ?? []
    },
    (path) =>
      Promise.resolve(
        new FileStat({
          name: path.virtual.slice(path.virtual.lastIndexOf('/') + 1),
          type: FileType.DIRECTORY,
        }),
      ),
    PathSpec.fromStrPath('/t'),
    'cp',
    undefined,
    undefined,
    (path) => (path.startsWith('/t/n') ? 1 : 8),
  )
  expect(entries).toHaveLength(8)
  expect(rounds.slice(0, -1)).toEqual([
    ['/t'],
    ['/t/a', '/t/b', '/t/c'],
    ['/t/n'],
    ['/t/n/x'],
    ['/t/n/y'],
    ['/t/n/z'],
  ])
})

it.each([false, true])(
  'stops before a child stat when a listing finishes after cancellation (subtree: %s)',
  async (subtree) => {
    const { stat, strategy } = makePrimitive(new Map(), new Set(['/a', '/b', '/dst']), {})
    const failure = new Error('first walk failed')
    let started!: () => void
    const listing = new Promise<void>((resolve) => {
      started = resolve
    })
    let finish!: (names: string[]) => void
    const pending = new Promise<string[]>((resolve) => {
      finish = resolve
    })
    const readdir: ReaddirFn = async (path) => {
      if (path.virtual === '/a') {
        await listing
        throw failure
      }
      started()
      return pending
    }
    const children: string[] = []
    const look: StatFn = (path) => {
      if (path.virtual.startsWith('/b/')) children.push(path.virtual)
      return stat(path)
    }
    const copy = cpGeneric(
      [specOf('/a'), specOf('/b'), specOf('/dst')],
      look,
      { ...strategy, readdir },
      cpFlags({ recursive: true }),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      () => 2,
      undefined,
      subtree
        ? () => subtreeWalk(() => Promise.resolve(null), readdir, look, undefined)
        : undefined,
    )
    await expect(copy).rejects.toBe(failure)
    finish(['/b/late'])
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(children).toEqual([])
  },
)

it('reports a failed folder without waiting for later ones', async () => {
  const walked = walk(
    (path) => {
      if (path.virtual === '/t') return Promise.resolve(['/t/a/', '/t/b/', '/t/c/'])
      if (path.virtual === '/t/a') return Promise.reject(new Error('Input/output error'))
      if (path.virtual === '/t/b') return Promise.reject(new Error("a later folder's error"))
      return new Promise<string[]>(() => undefined)
    },
    (path) =>
      Promise.resolve(
        new FileStat({
          name: path.virtual.slice(path.virtual.lastIndexOf('/') + 1),
          type: FileType.DIRECTORY,
        }),
      ),
    PathSpec.fromStrPath('/t'),
    'cp',
    undefined,
    undefined,
    () => 8,
  )
  await expect(walked).rejects.toThrow('Input/output error')
})

it('goes on past a refused folder in order', async () => {
  const errors: string[] = []
  const entries = await walk(
    (path) => {
      if (path.virtual === '/t') return Promise.resolve(['/t/a/', '/t/b/', '/t/c/'])
      if (path.virtual === '/t/b') return Promise.reject(eacces(path.virtual))
      return Promise.resolve([`${path.virtual}/f`])
    },
    (path) =>
      Promise.resolve(
        new FileStat({
          name: path.virtual.slice(path.virtual.lastIndexOf('/') + 1),
          type: path.virtual.endsWith('f') ? FileType.FILE : FileType.DIRECTORY,
        }),
      ),
    PathSpec.fromStrPath('/t'),
    'cp',
    errors,
    undefined,
    () => 8,
  )
  expect(entries.map(({ path }) => path)).toEqual([
    '/t',
    '/t/a',
    '/t/b',
    '/t/c',
    '/t/a/f',
    '/t/c/f',
  ])
  expect(errors).toEqual(["cp: cannot access '/t/b': Permission denied"])
})

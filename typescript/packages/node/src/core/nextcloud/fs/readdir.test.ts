import { ContentType, FileStat, FileType, PathSpec } from '@struktoai/mirage-core/types'
import { describe, expect, it, vi } from 'vitest'
import { NextcloudAccessor } from '../../../accessor/nextcloud.ts'
import {
  FakeNextcloudOperator,
  installFakeOperator,
} from '../../../../tests/core/nextcloud/mock.ts'
import { readdir, readTree } from './readdir.ts'

import type { SearchEntry } from '../search/index.ts'

const searched = vi.hoisted(() => ({ rows: null as SearchEntry[] | null }))
vi.mock('../search/index.ts', () => ({ searchFiles: () => Promise.resolve(searched.rows) }))

function accessorWith(fake: FakeNextcloudOperator): NextcloudAccessor {
  const accessor = new NextcloudAccessor({
    url: 'https://cloud.example/remote.php/dav/files/user/',
  })
  installFakeOperator(accessor, fake)
  return accessor
}

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise
  } catch (err) {
    return (err as { code?: string }).code ?? 'no-code'
  }
  return 'no-throw'
}

describe('nextcloud readdir', () => {
  it('lists rows with their sizes, 0-byte files included', async () => {
    const accessor = accessorWith(new FakeNextcloudOperator({ 'a.txt': 'hello', 'empty.txt': '' }))
    const rows = await readdir(accessor, PathSpec.fromStrPath('/'))
    expect(rows.map((row) => [row.name, row.size])).toEqual([
      ['a.txt', 5],
      ['empty.txt', 0],
    ])
  })

  it('backfills a lister-omitted size with one stat', async () => {
    const fake = new FakeNextcloudOperator({ 'a.txt': 'hello' })
    const realList = fake.list.bind(fake)
    fake.list = async (path, options) => {
      const entries = await realList(path, options)
      return entries.map((entry) =>
        entry.path() === 'a.txt'
          ? {
              path: entry.path,
              metadata: () => ({
                isDirectory: () => false,
                isFile: () => true,
                contentLength: null,
                etag: null,
                lastModified: null,
              }),
            }
          : entry,
      )
    }
    const accessor = accessorWith(fake)
    const [row] = await readdir(accessor, PathSpec.fromStrPath('/'))
    expect(row?.size).toBe(5)
  })

  it('reports ENOENT for a missing path', async () => {
    const accessor = accessorWith(new FakeNextcloudOperator({ 'data/a.txt': 'a' }))
    await expect(codeOf(readdir(accessor, PathSpec.fromStrPath('/never.txt')))).resolves.toBe(
      'ENOENT',
    )
  })

  it('stats each component of a missing path once', async () => {
    const fake = new FakeNextcloudOperator({ 'data/a.txt': 'a' })
    const asked: string[] = []
    const realStat = fake.stat.bind(fake)
    fake.stat = (key) => {
      asked.push(key)
      return realStat(key)
    }
    await expect(
      codeOf(readdir(accessorWith(fake), PathSpec.fromStrPath('/data/never'))),
    ).resolves.toBe('ENOENT')
    expect(asked).toEqual(['data/never', 'data'])
  })

  it('reports ENOENT for a missing nested path', async () => {
    const accessor = accessorWith(new FakeNextcloudOperator({ 'data/a.txt': 'a' }))
    await expect(codeOf(readdir(accessor, PathSpec.fromStrPath('/nodir/deep')))).resolves.toBe(
      'ENOENT',
    )
  })

  it('reports ENOTDIR below a file', async () => {
    const accessor = accessorWith(new FakeNextcloudOperator({ 'data/a.txt': 'a' }))
    await expect(codeOf(readdir(accessor, PathSpec.fromStrPath('/data/a.txt/x')))).resolves.toBe(
      'ENOTDIR',
    )
  })

  it('does not raise on the mount root of an empty server', async () => {
    const accessor = accessorWith(new FakeNextcloudOperator({}))
    await expect(readdir(accessor, PathSpec.fromStrPath('/'))).resolves.toEqual([])
  })
})

describe('nextcloud readTree', () => {
  const accessor = (): NextcloudAccessor =>
    new NextcloudAccessor({ url: 'https://cloud.example/remote.php/dav/files/user/' })

  // Mirrors test_tree_renders_each_row_as_a_listed_stat.
  it('renders each row as a listed stat', async () => {
    const when = '2026-07-11T12:00:00Z'
    searched.rows = [
      { key: '/docs/a.txt', kind: 'f', size: 3, modified: when },
      { key: '/docs/sub', kind: 'd', size: null, modified: when },
      { key: '/docs/sub/b.txt', kind: 'f', size: 0, modified: null },
      { key: '/other.txt', kind: 'f', size: 1, modified: when },
    ]
    const found = await readTree(accessor(), PathSpec.fromStrPath('/docs'))
    expect(found).toEqual(
      new Map([
        [
          'a.txt',
          new FileStat({
            name: 'a.txt',
            size: 3,
            modified: when,
            type: FileType.FILE,
            content: ContentType.TEXT,
          }),
        ],
        ['sub', new FileStat({ name: 'sub', type: FileType.DIRECTORY, modified: when })],
        [
          'sub/b.txt',
          new FileStat({ name: 'b.txt', size: 0, type: FileType.FILE, content: ContentType.TEXT }),
        ],
      ]),
    )
  })

  // Mirrors test_tree_leaves_no_search_or_a_sizeless_file_to_the_walk.
  it.each<[string, SearchEntry[] | null]>([
    ['no search', null],
    ['a sizeless file', [{ key: '/docs/a.txt', kind: 'f', size: null, modified: null }]],
  ])('leaves %s to the walk', async (_label, rows) => {
    searched.rows = rows
    expect(await readTree(accessor(), PathSpec.fromStrPath('/docs'))).toBeNull()
  })
})

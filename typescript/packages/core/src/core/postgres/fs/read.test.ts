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

import { mountKey } from '../../../utils/key_prefix.ts'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../transport.ts', () => ({
  countRows: vi.fn(),
  estimateSize: vi.fn(),
  fetchRows: vi.fn(),
  fetchBoundedRows: vi.fn(),
  fetchRowKey: vi.fn(),
  columnNames: vi.fn(),
  fetchLastRows: vi.fn(),
  fetchRowsAfter: vi.fn(),
  // The line calls prove the entity directory first, through the guards,
  // so the catalog those guards consult is faked too.
  listSchemas: vi.fn(),
  listTables: vi.fn(),
  listViews: vi.fn(),
  listMatviews: vi.fn(),
}))

vi.mock('../_schema_json.ts', () => ({
  buildDatabaseJson: vi.fn(),
  buildEntitySchemaJson: vi.fn(),
}))

import { PostgresClient } from '../client.ts'
import { FileStat, FileType, PathSpec } from '../../../types.ts'
import { PostgresConfig } from '../../../vfs/postgres/config.ts'
import type { PgDriver } from '../_driver.ts'
import * as transport from '../transport.ts'
import * as _schema from '../_schema_json.ts'
import { firstLines, follow, lastLines, lineCount, read, readStream } from './read.ts'

const STUB_DRIVER: PgDriver = {
  query: () => Promise.resolve({ rows: [], rowCount: 0 }),
  close: () => Promise.resolve(),
}

function makeClient(
  cfgOverrides: Parameters<typeof PostgresConfig.parse>[0] = { dsn: 'postgres://h/db' },
): PostgresClient {
  const cfg = PostgresConfig.parse(cfgOverrides)
  return new PostgresClient(STUB_DRIVER, cfg)
}

// The entity directory a read is under, as the mount hands its row.
const ENTITY = new FileStat({ name: 'users', type: FileType.DIRECTORY })

function decode(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes)
}

describe('read', () => {
  beforeEach(() => {
    vi.mocked(transport.estimateSize).mockReset()
    vi.mocked(transport.fetchBoundedRows).mockReset()
    vi.mocked(transport.fetchRows).mockReset()
    vi.mocked(_schema.buildDatabaseJson).mockReset()
    vi.mocked(_schema.buildEntitySchemaJson).mockReset()
    // `listSchemas`'s contract over a catalog holding two schemas.
    vi.mocked(transport.listSchemas).mockImplementation((_client, allow) =>
      Promise.resolve(['public', 'secret'].filter((s) => allow == null || allow.includes(s))),
    )
    vi.mocked(transport.listTables).mockResolvedValue(['users'])
    vi.mocked(transport.listViews).mockResolvedValue([])
    vi.mocked(transport.listMatviews).mockResolvedValue([])
  })

  it('serializes database.json with 2-space indent', async () => {
    vi.mocked(_schema.buildDatabaseJson).mockResolvedValue({
      database: 'db',
      schemas: ['public'],
      tables: [],
      views: [],
      relationships: [],
    })
    const out = await read(
      makeClient(),
      new PathSpec({
        virtual: '/pg/database.json',
        directory: '/pg/',
        vfsPath: mountKey('/pg/database.json', '/pg'),
      }),
    )
    const parsed = JSON.parse(decode(out)) as { database: string }
    expect(parsed.database).toBe('db')
    expect(decode(out)).toContain('\n  ')
  })

  it('serializes entity schema.json with kind=table for tables/', async () => {
    vi.mocked(_schema.buildEntitySchemaJson).mockResolvedValue({
      schema: 'public',
      name: 'users',
      kind: 'table',
      columns: [],
      primary_key: [],
      foreign_keys: [],
      indexes: [],
      row_count_estimate: 0,
      size_bytes_estimate: 0,
    })
    await read(
      makeClient(),
      new PathSpec({
        virtual: '/pg/public/tables/users/schema.json',
        directory: '/pg/public/tables/users/',
        vfsPath: mountKey('/pg/public/tables/users/schema.json', '/pg'),
      }),
      null,
      ENTITY,
    )
    expect(_schema.buildEntitySchemaJson).toHaveBeenCalledWith(
      expect.anything(),
      'public',
      'users',
      'table',
    )
  })

  it('throws size-guard error when EXPLAIN exceeds rows threshold', async () => {
    vi.mocked(transport.estimateSize).mockResolvedValue([20_000, 100])
    await expect(
      read(
        makeClient({ dsn: 'postgres://h/db', maxReadRows: 10_000, maxReadBytes: 1_000_000 }),
        new PathSpec({
          virtual: '/pg/public/tables/users/rows.jsonl',
          directory: '/pg/public/tables/users/',
          vfsPath: mountKey('/pg/public/tables/users/rows.jsonl', '/pg'),
        }),
        null,
        ENTITY,
      ),
    ).rejects.toMatchObject({ code: 'EFBIG', virtualPath: '/pg/public/tables/users/rows.jsonl' })
  })

  it('returns JSONL bytes when row count under threshold', async () => {
    vi.mocked(transport.estimateSize).mockResolvedValue([2, 64])
    vi.mocked(transport.fetchBoundedRows).mockResolvedValue([
      { id: 1, name: 'a' },
      { id: 2, name: 'b' },
    ])
    const out = await read(
      makeClient({ dsn: 'postgres://h/db', maxReadRows: 10_000, maxReadBytes: 1_000_000 }),
      new PathSpec({
        virtual: '/pg/public/tables/users/rows.jsonl',
        directory: '/pg/public/tables/users/',
        vfsPath: mountKey('/pg/public/tables/users/rows.jsonl', '/pg'),
      }),
      null,
      ENTITY,
    )
    expect(decode(out)).toBe('{"id":1,"name":"a"}\n{"id":2,"name":"b"}\n')
  })

  it('honors explicit limit/offset and bypasses size guard', async () => {
    vi.mocked(transport.fetchRows).mockResolvedValue([{ id: 99 }])
    await read(
      makeClient(),
      new PathSpec({
        virtual: '/pg/public/tables/users/rows.jsonl',
        directory: '/pg/public/tables/users/',
        vfsPath: mountKey('/pg/public/tables/users/rows.jsonl', '/pg'),
      }),
      null,
      ENTITY,
      { limit: 10, offset: 5 },
    )
    expect(transport.fetchRows).toHaveBeenCalledWith(expect.anything(), 'public', 'users', {
      limit: 10,
      offset: 5,
    })
    expect(transport.estimateSize).not.toHaveBeenCalled()
  })

  it('serializes Date values as ISO strings', async () => {
    vi.mocked(transport.estimateSize).mockResolvedValue([1, 64])
    vi.mocked(transport.fetchBoundedRows).mockResolvedValue([
      { ts: new Date('2026-04-30T00:00:00.000Z') },
    ])
    const out = await read(
      makeClient(),
      new PathSpec({
        virtual: '/pg/public/tables/users/rows.jsonl',
        directory: '/pg/public/tables/users/',
        vfsPath: mountKey('/pg/public/tables/users/rows.jsonl', '/pg'),
      }),
      null,
      ENTITY,
    )
    expect(decode(out)).toBe('{"ts":"2026-04-30T00:00:00.000Z"}\n')
  })

  // `schemas` hid the schema from `ls` while `cat` of a table under it fetched
  // its rows: the read addressed the database by the names in the path and
  // never asked whether the mount could see them.
  it('refuses a table under a schema outside schemas', async () => {
    vi.mocked(transport.estimateSize).mockResolvedValue([1, 10])
    vi.mocked(transport.fetchBoundedRows).mockResolvedValue([{ id: 1 }])
    const client = makeClient({ dsn: 'postgres://h/db', schemas: ['public'] })
    for (const name of ['rows.jsonl', 'schema.json']) {
      await expect(
        read(
          client,
          new PathSpec({
            virtual: `/pg/secret/tables/users/${name}`,
            directory: '/pg/secret/tables/users/',
            vfsPath: mountKey(`/pg/secret/tables/users/${name}`, '/pg'),
          }),
        ),
      ).rejects.toMatchObject({ code: 'ENOENT' })
    }
    expect(transport.fetchBoundedRows).not.toHaveBeenCalled()
    expect(_schema.buildEntitySchemaJson).not.toHaveBeenCalled()
    const out = await read(
      client,
      new PathSpec({
        virtual: '/pg/public/tables/users/rows.jsonl',
        directory: '/pg/public/tables/users/',
        vfsPath: mountKey('/pg/public/tables/users/rows.jsonl', '/pg'),
      }),
      null,
      ENTITY,
    )
    expect(decode(out)).toBe('{"id":1}\n')
  })

  // The estimate is planner statistics and lags the table; it used to be the
  // LIMIT, so a table loaded since the last ANALYZE read back as only the rows
  // the statistics knew about.
  it('does not truncate a whole read to a stale estimate', async () => {
    const table = Array.from({ length: 40 }, (_, id) => ({ id }))
    vi.mocked(transport.estimateSize).mockResolvedValue([2, 10])
    vi.mocked(transport.fetchBoundedRows).mockImplementation((_a, _s, _e, window) =>
      Promise.resolve(table.slice(0, window.limit)),
    )
    const out = await read(
      makeClient({ dsn: 'postgres://h/db', maxReadRows: 100 }),
      new PathSpec({
        virtual: '/pg/public/tables/users/rows.jsonl',
        directory: '/pg/public/tables/users/',
        vfsPath: mountKey('/pg/public/tables/users/rows.jsonl', '/pg'),
      }),
      null,
      ENTITY,
    )
    expect(decode(out).trim().split('\n')).toHaveLength(40)
  })

  it('refuses a table the estimate undercounted on the rows it has', async () => {
    const table = Array.from({ length: 40 }, (_, id) => ({ id }))
    vi.mocked(transport.estimateSize).mockResolvedValue([2, 10])
    vi.mocked(transport.fetchBoundedRows).mockImplementation((_a, _s, _e, window) =>
      Promise.resolve(table.slice(0, window.limit)),
    )
    await expect(
      read(
        makeClient({ dsn: 'postgres://h/db', maxReadRows: 10 }),
        new PathSpec({
          virtual: '/pg/public/tables/users/rows.jsonl',
          directory: '/pg/public/tables/users/',
          vfsPath: mountKey('/pg/public/tables/users/rows.jsonl', '/pg'),
        }),
        null,
        ENTITY,
      ),
    ).rejects.toMatchObject({ code: 'EFBIG', virtualPath: '/pg/public/tables/users/rows.jsonl' })
    expect(vi.mocked(transport.fetchBoundedRows).mock.calls[0]?.[3]).toEqual({
      limit: 11,
      maxBytes: 10 * 1024 * 1024,
    })
  })
})

describe('whole-read byte budget', () => {
  it('refuses a server-side overflow without using the unbounded fetch', async () => {
    vi.mocked(transport.estimateSize).mockResolvedValue([1, 10])
    vi.mocked(transport.fetchBoundedRows).mockResolvedValue(null)
    vi.mocked(transport.fetchRows).mockClear()
    await expect(
      read(
        makeClient({ dsn: 'postgres://h/db', maxReadBytes: 100 }),
        PathSpec.fromStrPath('/public/tables/users/rows.jsonl'),
        null,
        ENTITY,
      ),
    ).rejects.toMatchObject({ code: 'EFBIG', virtualPath: '/public/tables/users/rows.jsonl' })
    expect(transport.fetchRows).not.toHaveBeenCalled()
  })

  it.each([10, 11])('checks rendered UTF-8 bytes at a budget of %i', async (maxReadBytes) => {
    vi.mocked(transport.estimateSize).mockResolvedValue([1, 1])
    vi.mocked(transport.fetchBoundedRows).mockResolvedValue([{ x: 'é' }])
    const result = read(
      makeClient({ dsn: 'postgres://h/db', maxReadBytes }),
      PathSpec.fromStrPath('/public/tables/users/rows.jsonl'),
      null,
      ENTITY,
    )
    if (maxReadBytes === 10) await expect(result).rejects.toMatchObject({ code: 'EFBIG' })
    else expect(decode(await result)).toBe('{"x":"é"}\n')
  })
})

describe('read stand-ins', () => {
  const ROWS = new PathSpec({
    virtual: '/public/tables/users/rows.jsonl',
    directory: '/public/tables/users/',
    vfsPath: 'public/tables/users/rows.jsonl',
  })

  function table(n: number): void {
    const rows = Array.from({ length: n }, (_, id) => ({ id }))
    vi.mocked(transport.countRows).mockResolvedValue(n)
    vi.mocked(transport.fetchRows).mockImplementation((_a, _s, _e, { limit, offset }) =>
      Promise.resolve(rows.slice(offset, offset + limit)),
    )
  }

  beforeEach(() => {
    vi.mocked(transport.countRows).mockReset()
    vi.mocked(transport.fetchRows).mockReset()
    vi.mocked(transport.fetchRowKey).mockResolvedValue([])
    vi.mocked(transport.columnNames)
      .mockReset()
      .mockResolvedValue(new Set(['id']))
    vi.mocked(transport.listSchemas).mockImplementation((_client, allow) =>
      Promise.resolve(['public', 'secret'].filter((s) => allow == null || allow.includes(s))),
    )
    vi.mocked(transport.listTables).mockResolvedValue(['users'])
    vi.mocked(transport.listViews).mockResolvedValue([])
    vi.mocked(transport.listMatviews).mockResolvedValue([])
  })

  // `defaultRowLimit` clamped the pushed-down count, so `head -n 1200` of a
  // 1500-row table printed 1000 lines.
  it('takes every first row asked for past the default', async () => {
    table(1500)
    const out = decode((await firstLines(makeClient(), ROWS, 1200)) ?? new Uint8Array())
    expect(out.split('\n').filter((l) => l !== '')).toHaveLength(1200)
  })

  it('takes a short table whole past the ceiling and refuses a long one', async () => {
    const client = makeClient({ dsn: 'postgres://h/db', maxReadRows: 20 })
    table(15)
    const out = decode((await firstLines(client, ROWS, 25)) ?? new Uint8Array())
    expect(out.split('\n').filter((l) => l !== '')).toHaveLength(15)
    expect(vi.mocked(transport.fetchRows).mock.calls[0]?.[3]).toEqual({ limit: 21, offset: 0 })
    table(30)
    await expect(firstLines(client, ROWS, 25)).rejects.toMatchObject({ code: 'EFBIG' })
  })

  it('takes the last rows by offset and refuses a suffix past the ceiling', async () => {
    table(1500)
    const out = decode((await lastLines(makeClient(), ROWS, 1200)) ?? new Uint8Array())
    const lines = out.split('\n').filter((l) => l !== '')
    expect(lines).toHaveLength(1200)
    expect(lines.at(-1)).toBe('{"id":1499}')
    table(30)
    const capped = makeClient({ dsn: 'postgres://h/db', maxReadRows: 20 })
    await expect(lastLines(capped, ROWS, 25)).rejects.toMatchObject({ code: 'EFBIG' })
  })

  // Twin of test_last_lines_of_a_keyed_table_come_off_its_key.
  it("takes a keyed table's last rows off its key", async () => {
    vi.mocked(transport.fetchRowKey).mockResolvedValue(['id'])
    vi.mocked(transport.fetchLastRows).mockResolvedValue([[{ id: 8 }, { id: 9 }], [9]])
    expect(decode((await lastLines(makeClient(), ROWS, 2)) ?? new Uint8Array())).toBe(
      '{"id":8}\n{"id":9}\n',
    )
    expect(transport.countRows).not.toHaveBeenCalled()
    expect(vi.mocked(transport.fetchLastRows).mock.calls[0]?.slice(3)).toEqual([
      ['id'],
      2,
      new Set(['id']),
    ])
  })

  it('skips page metadata for a keyless stream', async () => {
    vi.mocked(transport.estimateSize).mockResolvedValue([1, 10])
    vi.mocked(transport.fetchBoundedRows).mockResolvedValue([{ id: 1 }])
    vi.mocked(transport.fetchRowsAfter).mockClear()
    const chunks = []
    for await (const chunk of readStream(makeClient(), ROWS, null, ENTITY)) {
      chunks.push(decode(chunk))
    }
    expect(chunks).toEqual(['{"id":1}\n'])
    expect(transport.columnNames).not.toHaveBeenCalled()
    expect(transport.fetchRowsAfter).not.toHaveBeenCalled()
  })

  // Twin of test_a_keyed_table_streams_in_pages_up_to_its_ceiling.
  it('streams a keyed table in pages up to its ceiling', async () => {
    vi.mocked(transport.fetchRowKey).mockResolvedValue(['id'])
    const after = vi
      .mocked(transport.fetchRowsAfter)
      .mockResolvedValueOnce([[{ id: 1 }, { id: 2 }], [2]])
      .mockResolvedValueOnce([[{ id: 3 }, { id: 4 }], [4]])
    const client = makeClient({ dsn: 'postgres://h/db', maxReadRows: 3, defaultRowLimit: 2 })
    const got: string[] = []
    await expect(
      (async () => {
        for await (const chunk of readStream(client, ROWS)) got.push(decode(chunk))
      })(),
    ).rejects.toMatchObject({ code: 'EFBIG' })
    expect(got).toEqual(['{"id":1}\n{"id":2}\n', '{"id":3}\n'])
    // Each page asks past its last key for one row past what the row cap
    // leaves, within the bytes the byte cap leaves.
    expect(after.mock.calls.map((call) => [call[4], call[5], call[7]])).toEqual([
      [null, 2, 10 * 1024 * 1024],
      [[2], 2, 10 * 1024 * 1024 - 18],
    ])
  })

  // Twin of test_a_page_past_the_byte_cap_is_asked_again_smaller: the database
  // refuses a page past what the byte cap leaves before sending it; half the
  // page is asked next, so the rows that fit come out, and one row that does
  // not fit is the refusal.
  it('asks a page past the byte cap again smaller', async () => {
    vi.mocked(transport.fetchRowKey).mockResolvedValue(['id'])
    const after = vi
      .mocked(transport.fetchRowsAfter)
      .mockReset()
      .mockResolvedValueOnce([null, null])
      .mockResolvedValueOnce([[{ id: 1 }], [1]])
      .mockResolvedValueOnce([null, [1]])
    const got: string[] = []
    await expect(
      (async () => {
        for await (const chunk of readStream(
          makeClient({ dsn: 'postgres://h/db', defaultRowLimit: 2 }),
          ROWS,
        )) {
          got.push(decode(chunk))
        }
      })(),
    ).rejects.toMatchObject({ code: 'EFBIG' })
    expect(got).toEqual(['{"id":1}\n'])
    expect(after.mock.calls.map((call) => [call[4], call[5]])).toEqual([
      [null, 2],
      [null, 1],
      [[1], 1],
    ])
  })

  // Twin of test_a_followed_table_prints_rows_past_the_last_key.
  it('follows a keyed table past its last key', async () => {
    vi.mocked(transport.fetchRowKey).mockResolvedValue(['id'])
    vi.mocked(transport.fetchLastRows).mockResolvedValue([[{ id: 8 }, { id: 9 }], [9]])
    const after = vi
      .mocked(transport.fetchRowsAfter)
      .mockReset()
      .mockResolvedValueOnce([[], [9]])
      .mockResolvedValueOnce([[{ id: 10 }], [10]])
    const lines = await follow(makeClient(), ROWS, 1, 0)
    if (lines === null) throw new Error('a keyed table is followed')
    const iterator = lines[Symbol.asyncIterator]()
    const got = [await iterator.next(), await iterator.next()].map((r) =>
      decode(r.value as Uint8Array),
    )
    await iterator.return?.()
    expect(got).toEqual(['{"id":9}\n', '{"id":10}\n'])
    expect(after.mock.calls.map((call) => call[4])).toEqual([[9], [9]])
  })

  // Twin of test_a_keyless_relation_is_not_followed.
  it('follows no keyless relation', async () => {
    expect(await follow(makeClient(), ROWS, 1, 0)).toBeNull()
  })

  it('counts rows past the ceiling', async () => {
    table(30)
    expect(await lineCount(makeClient({ dsn: 'postgres://h/db', maxReadRows: 20 }), ROWS)).toBe(30)
  })

  it('leaves another file to the read and refuses a hidden schema', async () => {
    const schema = new PathSpec({
      virtual: '/public/tables/users/schema.json',
      directory: '/public/tables/users/',
      vfsPath: 'public/tables/users/schema.json',
    })
    expect(await firstLines(makeClient(), schema, 3)).toBeNull()
    expect(await lastLines(makeClient(), schema, 3)).toBeNull()
    expect(await lineCount(makeClient(), schema)).toBeNull()
    const hidden = new PathSpec({
      virtual: '/secret/tables/users/rows.jsonl',
      directory: '/secret/tables/users/',
      vfsPath: 'secret/tables/users/rows.jsonl',
    })
    const client = makeClient({ dsn: 'postgres://h/db', schemas: ['public'] })
    await expect(firstLines(client, hidden, 3)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(lastLines(client, hidden, 3)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(lineCount(client, hidden)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(transport.countRows).not.toHaveBeenCalled()
  })
})

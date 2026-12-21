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

import type { QdrantClient } from '@qdrant/js-client-rest'
import { describe, expect, it, vi } from 'vitest'

import { QdrantAccessor } from '../../../accessor/qdrant.ts'
import { QdrantConfig } from '../../../vfs/qdrant/config.ts'
import type { DirListing } from '../../../types.ts'
import { PathSpec, type FileStat } from '../../../types.ts'
import { rowsOf } from '../../hierarchy/probe.ts'
import { blobBytes } from '../../vector/fs/read.ts'
import { fieldValue } from '../payload.ts'
import { pointToRow } from '../query.ts'
import { renderJson, renderText } from '../render.ts'
import { filesContaining } from '../search.ts'
import { readdir } from '../tree.ts'
import type { QdrantPoint, QdrantRow } from '../types.ts'
import { onLog } from '../../../test-utils.ts'

function names(listed: readonly FileStat[] | DirListing): string[] {
  return rowsOf(listed).map((row) => row.name)
}

interface FakeQdrantPoint extends QdrantPoint {
  vector?: number[] | Record<string, number[]> | null
}

type PayloadSelector = boolean | string[] | { include: string[] } | { exclude: string[] } | null
type VectorSelector = boolean | string[] | null

interface Condition {
  key?: string
  match?: { value: unknown }
  range?: { gte: number; lte: number }
  must?: Condition[]
  should?: Condition[]
}

interface ScrollOptions {
  filter?: Condition
  limit?: number
  offset?: string | number | null
  with_payload?: PayloadSelector
  with_vector?: VectorSelector
  with_vectors?: unknown
}

interface RetrieveOptions {
  ids: (string | number)[]
  with_payload?: PayloadSelector
  with_vector?: VectorSelector
  with_vectors?: unknown
}

interface QueryOptions {
  query?: unknown
  filter?: Condition
  limit?: number
  with_payload?: PayloadSelector
  with_vector?: VectorSelector
  with_vectors?: unknown
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

// Qdrant orders integer IDs before string/UUID IDs. Non-UUID strings (such as
// `doc-000` in unit fixtures) are allowed here as a fake-only convenience and
// sort in code-point order; UUID strings normalize case before comparing.
function normalizeIdKey(id: string | number): string | number {
  return typeof id === 'string' && UUID_RE.test(id) ? id.toLowerCase() : id
}

function comparePointIds(a: string | number, b: string | number): number {
  const na = normalizeIdKey(a)
  const nb = normalizeIdKey(b)
  if (typeof na === 'number' && typeof nb === 'number') return na - nb
  if (typeof na === 'number') return -1
  if (typeof nb === 'number') return 1
  return na < nb ? -1 : na > nb ? 1 : 0
}

function setOwn(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  })
}

function holds(point: FakeQdrantPoint, condition: Condition | undefined): boolean {
  if (condition === undefined) return true
  if (condition.must !== undefined && !condition.must.every((child) => holds(point, child))) {
    return false
  }
  if (condition.should !== undefined && !condition.should.some((child) => holds(point, child))) {
    return false
  }
  if (condition.key === undefined) return true
  const value = fieldValue(point.payload ?? {}, condition.key)
  if (condition.range !== undefined) {
    return typeof value === 'number' && condition.range.gte <= value && value <= condition.range.lte
  }
  return condition.match !== undefined && value === condition.match.value
}

function rejectPluralVectorOption(opts: { with_vectors?: unknown } | undefined): void {
  if (opts !== undefined && 'with_vectors' in opts && opts.with_vectors !== undefined) {
    throw new TypeError(
      "Qdrant JS REST client expects 'with_vector' (singular), not 'with_vectors'",
    )
  }
}

const ARRAY_STEP = Symbol('arrayStep')
type PathStep = string | typeof ARRAY_STEP

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parsePayloadPath(key: string): PathStep[] {
  const steps: PathStep[] = []
  for (const raw of key.split('.')) {
    let segment = raw
    let wildcards = 0
    while (segment.endsWith('[]')) {
      segment = segment.slice(0, -2)
      wildcards += 1
    }
    if (segment.length > 0 || wildcards === 0) {
      steps.push(segment)
    }
    for (let i = 0; i < wildcards; i += 1) {
      steps.push(ARRAY_STEP)
    }
  }
  return steps
}

function includeValue(value: unknown, paths: readonly (readonly PathStep[])[]): unknown {
  if (paths.some((path) => path.length === 0)) {
    return structuredClone(value)
  }
  if (isPlainRecord(value)) {
    const selected: Record<string, unknown> = {}
    for (const key of Object.keys(value)) {
      const tails: (readonly PathStep[])[] = []
      for (const path of paths) {
        if (path[0] !== ARRAY_STEP && path[0] === key) {
          tails.push(path.slice(1))
        }
      }
      if (tails.length > 0) {
        setOwn(selected, key, includeValue(value[key], tails))
      }
    }
    return selected
  }
  if (Array.isArray(value)) {
    const items: readonly unknown[] = value
    const tails: (readonly PathStep[])[] = []
    for (const path of paths) {
      if (path[0] === ARRAY_STEP) {
        tails.push(path.slice(1))
      }
    }
    if (tails.length === 0) return []
    return items.map((item) => includeValue(item, tails))
  }
  return structuredClone(value)
}

function includePayload(payload: QdrantRow, keys: readonly string[]): QdrantRow {
  const paths = keys.map(parsePayloadPath)
  if (paths.length === 0) return {}
  return includeValue(payload, paths) as QdrantRow
}

function excludePath(target: unknown, steps: readonly PathStep[]): void {
  const [step, ...rest] = steps
  if (step === undefined) return
  if (step === ARRAY_STEP) {
    if (!Array.isArray(target)) return
    const items: unknown[] = target
    if (rest.length === 0) {
      items.length = 0
      return
    }
    for (const item of items) {
      excludePath(item, rest)
    }
    return
  }
  if (!isPlainRecord(target) || !Object.hasOwn(target, step)) return
  if (rest.length === 0) {
    Reflect.deleteProperty(target, step)
    return
  }
  excludePath(target[step], rest)
}

function excludePayload(payload: QdrantRow, keys: readonly string[]): QdrantRow {
  const projected = structuredClone(payload)
  for (const key of keys) {
    excludePath(projected, parsePayloadPath(key))
  }
  return projected
}

function projectPayload(
  payload: QdrantRow | null | undefined,
  selector: PayloadSelector | undefined,
  defaultInclude: boolean,
): QdrantRow | null {
  const effective = selector === undefined ? defaultInclude : selector
  if (effective === false || effective === null) return null
  if (payload === undefined || payload === null) return null
  if (effective === true) return structuredClone(payload)
  if (Array.isArray(effective)) return includePayload(payload, effective)
  if ('include' in effective) return includePayload(payload, effective.include)
  if ('exclude' in effective) return excludePayload(payload, effective.exclude)
  throw new TypeError('unsupported with_payload selector')
}

function projectVector(
  vector: FakeQdrantPoint['vector'],
  selector: VectorSelector | undefined,
): number[] | Record<string, number[]> | null {
  if (selector === undefined || selector === false || selector === null) return null
  if (vector === undefined || vector === null) return null
  if (selector === true) return structuredClone(vector)
  if (Array.isArray(selector)) {
    if (Array.isArray(vector)) return null
    const names = new Set(selector)
    const out: Record<string, number[]> = {}
    for (const [name, value] of Object.entries(vector)) {
      if (names.has(name)) setOwn(out, name, structuredClone(value))
    }
    return out
  }
  throw new TypeError('unsupported with_vector selector')
}

function projectPoint(
  point: FakeQdrantPoint,
  withPayload: PayloadSelector | undefined,
  withVector: VectorSelector | undefined,
  defaultPayload: boolean,
  score?: number,
): FakeQdrantPoint {
  return {
    id: point.id,
    payload: projectPayload(point.payload, withPayload, defaultPayload),
    vector: projectVector(point.vector, withVector),
    ...(score !== undefined ? { score } : {}),
  }
}

function createFakeQdrantClient(points: FakeQdrantPoint[], collection = 'animals') {
  return {
    getCollections: () => Promise.resolve({ collections: [{ name: collection }] }),
    collectionExists: (name: string) => Promise.resolve({ exists: name === collection }),
    scroll: (_collection: string, opts: ScrollOptions = {}) => {
      rejectPluralVectorOption(opts)
      const limit = opts.limit ?? 10
      const matched = points
        .filter((point) => holds(point, opts.filter))
        .sort((a, b) => comparePointIds(a.id, b.id))
      const offset = opts.offset
      const remaining =
        offset === undefined || offset === null
          ? matched
          : matched.filter((point) => comparePointIds(point.id, offset) >= 0)
      const window = remaining
        .slice(0, limit)
        .map((point) => projectPoint(point, opts.with_payload, opts.with_vector, true))
      const next = remaining.length > limit ? (remaining[limit]?.id ?? null) : null
      return Promise.resolve({ points: window, next_page_offset: next })
    },
    retrieve: (_collection: string, opts: RetrieveOptions) => {
      rejectPluralVectorOption(opts)
      const wanted = new Set(opts.ids.map(normalizeIdKey))
      const found = points
        .filter((point) => wanted.has(normalizeIdKey(point.id)))
        .map((point) => projectPoint(point, opts.with_payload, opts.with_vector, true))
      return Promise.resolve(found)
    },
    query: (_collection: string, opts: QueryOptions = {}) => {
      rejectPluralVectorOption(opts)
      const limit = opts.limit ?? 10
      const isQueryless = opts.query === undefined || opts.query === null
      const candidates = points.filter((point) => holds(point, opts.filter))
      const ordered = isQueryless
        ? [...candidates].sort((a, b) => comparePointIds(a.id, b.id))
        : candidates
      const found = ordered
        .slice(0, limit)
        .map((point, index) =>
          projectPoint(
            point,
            opts.with_payload,
            opts.with_vector,
            false,
            isQueryless ? 0 : (point.score ?? 1 / (index + 1)),
          ),
        )
      return Promise.resolve({ points: found })
    },
  }
}

/** A collection served the way the scroll API pages it. */
function accessorOf(config: QdrantConfig, points: FakeQdrantPoint[], collection = 'animals') {
  const client = createFakeQdrantClient(points, collection)
  const accessor = new QdrantAccessor(QdrantConfig.parse(config))
  vi.spyOn(accessor, 'client').mockResolvedValue(client as unknown as QdrantClient)
  return accessor
}

const ANIMALS: QdrantConfig = {
  idField: 'id',
  groupBy: ['label', 'kind'],
  textField: 'name',
  blobField: 'image_bytes',
  blobExt: 'png',
  vectorField: 'vector',
}

const CAT: QdrantPoint = {
  id: 1,
  payload: { label: 'cat', kind: 'big', name: 'a big orange cat', image_bytes: 'UE5HLTE=' },
}

function spec(virtual: string, pattern?: string): PathSpec {
  return new PathSpec({
    virtual,
    directory: virtual,
    vfsPath: virtual.replace(/^\//, ''),
    ...(pattern !== undefined ? { pattern } : {}),
  })
}

function ids(listed: readonly FileStat[] | DirListing): string[] {
  return [...new Set(rowsOf(listed).map((row) => row.name.split('.')[0] ?? ''))]
}

describe('qdrant readdir sizes', () => {
  it('lists the row files of a leaf group', async () => {
    const acc = accessorOf(ANIMALS, [CAT])
    expect(names(await readdir(acc, spec('/animals/cat/big')))).toEqual([
      '1.json',
      '1.txt',
      '1.png',
    ])
  })

  it('seeds the exact rendered size of every row file', async () => {
    const acc = accessorOf(ANIMALS, [CAT])
    const row = pointToRow(CAT, 'id')
    const listed = new Map(
      rowsOf(await readdir(acc, spec('/animals/cat/big'))).map((r) => [r.name, r]),
    )
    expect(listed.get('1.json')?.size).toBe(renderJson(row, acc.config).byteLength)
    expect(listed.get('1.txt')?.size).toBe(renderText(row, acc.config).byteLength)
    expect(listed.get('1.png')?.size).toBe(blobBytes(row.image_bytes).byteLength)
  })

  it('keeps listing when a blob value cannot be sized, and says why', async () => {
    // An undecodable blob must leave that one size unknown, not fail the
    // whole directory listing; the failure is logged rather than swallowed.
    const debug = vi.fn()
    const stopLog = onLog('mirage.core.qdrant.fs.readdir', 'debug', debug)
    const broken = { id: 1, payload: { ...CAT.payload, image_bytes: 42 } }
    const out = rowsOf(await readdir(accessorOf(ANIMALS, [broken]), spec('/animals/cat/big')))
    expect(out).toHaveLength(3)
    expect(out.find((r) => r.name === '1.png')?.size).toBeNull()
    expect(debug).toHaveBeenCalledOnce()
    stopLog()
  })
})

describe('qdrant document lineage', () => {
  const lineage: QdrantConfig = {
    collection: 'docs',
    groupBy: ['metadata.source'],
    basenameFields: ['metadata.source'],
    nameField: 'metadata.page',
    textField: 'page_content',
  }

  it('lists a source basename then meaningful chunk files', async () => {
    const acc = accessorOf(
      lineage,
      [
        {
          id: 17,
          payload: {
            page_content: 'Refunds are processed within 14 days',
            metadata: { source: 's3://docs/policies/refund-2026.pdf', page: '004' },
          },
        },
      ],
      'docs',
    )
    expect(names(await readdir(acc, spec('/')))).toEqual(['refund-2026.pdf'])
    expect(names(await readdir(acc, spec('/refund-2026.pdf')))).toEqual([
      '004__17.json',
      '004__17.txt',
    ])
  })

  it('refuses a basename two sources render as', async () => {
    const acc = accessorOf(
      lineage,
      [
        { id: 1, payload: { metadata: { source: 's3://one/report.pdf' } } },
        { id: 2, payload: { metadata: { source: 's3://two/report.pdf' } } },
      ],
      'docs',
    )
    await expect(readdir(acc, spec('/report.pdf'))).rejects.toThrow('basename collision')
  })
})

const CAP = 5
const WIDE = 40

function cappedAccessor(): QdrantAccessor {
  const points: QdrantPoint[] = []
  for (let i = 0; i < WIDE; i += 1) {
    points.push({ id: `doc-${String(i).padStart(3, '0')}`, payload: { label: 'all' } })
  }
  return accessorOf(
    { idField: 'id', collection: 'wide', groupBy: ['label'], maxRows: CAP },
    points,
    'wide',
  )
}

describe('qdrant readdir narrows a capped listing', () => {
  it.each([
    ['doc-03*', ['doc-030', 'doc-031', 'doc-032', 'doc-033', 'doc-034']],
    // The prefix is cut at the suffix, so a leaf glob cannot ask for a dot.
    ['doc-039.js*', ['doc-039']],
    ['*9.json', ['doc-000', 'doc-001', 'doc-002', 'doc-003', 'doc-004']],
  ])('scrolls %s to the rows its literal head names', async (pattern, expected) => {
    const out = await readdir(cappedAccessor(), spec('/all', pattern))
    expect(ids(out)).toEqual(expected)
  })

  it('reaches a rendered basename past the cap', async () => {
    const points: QdrantPoint[] = Array.from({ length: WIDE }, (_, i) => ({
      id: i + 1,
      payload: { source: `s3://docs/other-${String(i)}.pdf` },
    }))
    points.push({ id: WIDE + 1, payload: { source: 's3://archive/target-late.pdf' } })
    const acc = accessorOf(
      { collection: 'wide', groupBy: ['source'], basenameFields: ['source'], maxRows: CAP },
      points,
      'wide',
    )
    expect(names(await readdir(acc, spec('/', 'target*')))).toEqual(['target-late.pdf'])
  })

  it('does not cache a narrowed listing as the directory', async () => {
    const acc = cappedAccessor()
    const narrowed = await readdir(acc, spec('/all', 'doc-03*'))
    expect((narrowed as DirListing).partial).toBe(true)
    const plain = await readdir(acc, spec('/all'))
    expect((plain as DirListing).partial).toBe(false)
    expect(ids(plain)).toEqual(['doc-000', 'doc-001', 'doc-002', 'doc-003', 'doc-004'])
  })
})

describe('qdrant blank and dot-led group values', () => {
  it('list with the escape lead and filter for their own value', async () => {
    // A blank value listed as `unknown` and then filtered for that word; a
    // dot-led one was dropped as hidden and refused as a path. Both carry
    // the escape lead, so each lists and filters for its own value.
    const acc = accessorOf({ collection: 'animals', groupBy: ['label'], textField: 'name' }, [
      { id: 1, payload: { label: '', name: 'blank' } },
      { id: 2, payload: { label: '.env', name: 'dotted' } },
    ])
    expect(names(await readdir(acc, spec('/')))).toEqual(['⁄', '⁄.env'])
    expect(ids(await readdir(acc, spec('/⁄')))).toEqual(['1'])
    expect(ids(await readdir(acc, spec('/⁄.env')))).toEqual(['2'])
  })
})

describe('qdrant capped listings', () => {
  it('writes groups and rows as windows', async () => {
    // Groups and rows are read up to maxRows, so a row outside the head of
    // the table is not gone because a listing no longer names it.
    const acc = accessorOf(ANIMALS, [CAT])
    expect(((await readdir(acc, spec('/animals'))) as DirListing).window).toBe(true)
    expect(((await readdir(acc, spec('/animals/cat/big'))) as DirListing).window).toBe(true)
  })
})

const ANIMAL_POINTS: QdrantPoint[] = [
  CAT,
  {
    id: 2,
    payload: { label: 'cat', kind: 'small', name: 'a small grey cat', image_bytes: 'UE5HLTI=' },
  },
  {
    id: 3,
    payload: { label: 'dog', kind: 'big', name: 'a big brown dog', image_bytes: 'UE5HLTM=' },
  },
  {
    id: 4,
    payload: { label: 'dog', kind: 'small', name: 'a small white dog', image_bytes: 'UE5HLTQ=' },
  },
]

const SMALL_CAT = [
  '/animals/cat/small/2.json',
  '/animals/cat/small/2.png',
  '/animals/cat/small/2.txt',
]

// Lists the small cats, applies `change`, then asks.
async function listedThen(
  change: (points: QdrantPoint[], accessor: QdrantAccessor) => void,
): Promise<string[] | null> {
  const points = structuredClone(ANIMAL_POINTS)
  const accessor = accessorOf(ANIMALS, points)
  await readdir(accessor, spec('/animals/cat/small'))
  change(points, accessor)
  const found = await filesContaining(readdir, accessor, 'striped', [spec('/animals/cat/small')])
  return found === null ? null : found.map((p) => p.virtual).sort()
}

async function containing(
  points: QdrantPoint[],
  text: string,
  path = '/animals',
): Promise<string[] | null> {
  const found = await filesContaining(readdir, accessorOf(ANIMALS, points), text, [spec(path)])
  return found === null ? null : found.map((p) => p.virtual).sort()
}

// Twin of the files_containing tests in python/tests/core/qdrant/test_search.py:
// the listing keeps each .json and .txt file's text, so a file is read only
// when its text holds the word in any case; a blob is always read.
describe('qdrant filesContaining', () => {
  it('reads only the files whose text holds it', async () => {
    const blobs = ['cat/big/1', 'cat/small/2', 'dog/big/3', 'dog/small/4'].map(
      (stem) => `/animals/${stem}.png`,
    )
    expect(await containing(ANIMAL_POINTS, 'Orange')).toEqual(
      ['/animals/cat/big/1.json', '/animals/cat/big/1.txt', ...blobs].sort(),
    )
    expect(await containing(ANIMAL_POINTS, 'kind', '/animals/dog')).toEqual([
      '/animals/dog/big/3.json',
      '/animals/dog/big/3.png',
      '/animals/dog/small/4.json',
      '/animals/dog/small/4.png',
    ])
  })

  it('reads a file too large to keep', async () => {
    const big: QdrantPoint = {
      id: 2,
      payload: { label: 'cat', kind: 'small', name: 'grey '.repeat(2000), image_bytes: 'UE5HLTI=' },
    }
    expect(await containing([CAT, big], 'orange', '/animals/cat/small')).toEqual([
      '/animals/cat/small/2.json',
      '/animals/cat/small/2.png',
      '/animals/cat/small/2.txt',
    ])
  })

  it('reads every file for a text that is not ASCII', async () => {
    expect(await containing(ANIMAL_POINTS, 'caf\u00e9')).toBeNull()
  })

  // A read fetches the point as it is now, so the text is checked against a
  // listing made for the search, not the one the command walked.
  it('finds a text changed since the listing', async () => {
    const found = await listedThen((points) => {
      const point = points[1]
      if (point?.payload) point.payload.name = 'a small striped cat'
    })
    expect(found).toEqual(SMALL_CAT)
  })

  it('does not read a point gone since the listing', async () => {
    expect(await listedThen((points) => points.splice(1, 1))).toEqual([])
  })

  // A listing that fails leaves every file to a read.
  it('reads every file when a listing fails', async () => {
    const found = await listedThen((_, accessor) => {
      vi.spyOn(accessor, 'client').mockRejectedValue(new TypeError('fetch failed'))
    })
    expect(found).toBeNull()
  })
})

function seededPoints(): FakeQdrantPoint[] {
  return [
    {
      id: 30,
      payload: { label: 'dog', meta: { source: 's3://b', page: '02' } },
      vector: { dense: [0, 1], sparse: [2] },
    },
    {
      id: 10,
      payload: { label: 'cat', meta: { source: 's3://a', page: '01' } },
      vector: { dense: [1, 0], sparse: [3] },
    },
    {
      id: 20,
      payload: { label: 'cat', meta: { source: 's3://c', page: '03' } },
      vector: { dense: [0.5, 0.5], sparse: [4] },
    },
  ]
}

describe('qdrant fake client fidelity', () => {
  it('enforces with_payload and with_vector without mutating stored points', async () => {
    const points = seededPoints()
    const client = createFakeQdrantClient(points, 'animals')

    const noPayload = await client.scroll('animals', { with_payload: false, with_vector: false })
    expect(noPayload.points.map((p) => p.id)).toEqual([10, 20, 30])
    expect(noPayload.points.every((p) => p.payload === null && p.vector === null)).toBe(true)

    const listInclude = await client.scroll('animals', {
      with_payload: ['label', 'meta.source'],
      with_vector: true,
    })
    expect(listInclude.points[0]?.payload).toEqual({ label: 'cat', meta: { source: 's3://a' } })
    expect(listInclude.points[0]?.vector).toEqual({ dense: [1, 0], sparse: [3] })

    const selectorInclude = await client.retrieve('animals', {
      ids: [10],
      with_payload: { include: ['meta.page'] },
      with_vector: ['dense'],
    })
    expect(selectorInclude[0]?.payload).toEqual({ meta: { page: '01' } })
    expect(selectorInclude[0]?.vector).toEqual({ dense: [1, 0] })

    const selectorExclude = await client.query('animals', {
      limit: 1,
      with_payload: { exclude: ['meta.source', 'meta.page'] },
      with_vector: false,
    })
    expect(selectorExclude.points.map((p) => p.id)).toEqual([10])
    expect(selectorExclude.points[0]?.payload).toEqual({ label: 'cat', meta: {} })
    expect(selectorExclude.points[0]?.vector).toBeNull()

    // Query defaults with_payload to false and orders queryless results by point ID.
    for (const opts of [{ limit: 2 }, { query: null, limit: 2 }]) {
      const defaultQuery = await client.query('animals', opts)
      expect(defaultQuery.points.map((p) => p.id)).toEqual([10, 20])
      expect(defaultQuery.points.every((p) => p.payload === null && p.vector === null)).toBe(true)
    }

    // Returned objects are cloned copies.
    if (listInclude.points[0]?.payload) listInclude.points[0].payload.label = 'mutated'
    expect(points[1]?.payload?.label).toBe('cat')

    // Reject plural with_vectors so JS REST naming regressions fail loudly.
    expect(() => client.scroll('animals', { with_vectors: true })).toThrow(TypeError)
  })

  it('preserves own __proto__ keys across payload and named-vector projections', async () => {
    const payload: QdrantRow = {}
    setOwn(payload, '__proto__', { category: 'animals', label: 'cat', dropped: true })
    const vector: Record<string, number[]> = {}
    setOwn(vector, '__proto__', [1, 2])
    setOwn(vector, 'dense', [3, 4])
    const client = createFakeQdrantClient([{ id: 1, payload, vector }], 'animals')

    const projected = await client.scroll('animals', {
      with_payload: ['__proto__.category', '__proto__.label'],
      with_vector: ['__proto__'],
    })
    expect(JSON.stringify(projected.points[0]?.payload)).toBe(
      '{"__proto__":{"category":"animals","label":"cat"}}',
    )
    expect(JSON.stringify(projected.points[0]?.vector)).toBe('{"__proto__":[1,2]}')
  })

  it('handles array path selectors in include and exclude payload projection', async () => {
    const client = createFakeQdrantClient(
      [
        {
          id: 1,
          payload: {
            meta: [{ source: 's3://a', page: 1 }, { page: 2 }],
            other: 9,
          },
        },
      ],
      'animals',
    )

    const single = await client.scroll('animals', { with_payload: ['meta[].source'] })
    expect(single.points[0]?.payload).toEqual({ meta: [{ source: 's3://a' }, {}] })

    const both = await client.scroll('animals', {
      with_payload: ['meta[].source', 'meta[].page'],
    })
    expect(both.points[0]?.payload).toEqual({
      meta: [{ source: 's3://a', page: 1 }, { page: 2 }],
    })

    const missing = await client.scroll('animals', { with_payload: ['meta[].missing'] })
    expect(missing.points[0]?.payload).toEqual({ meta: [{}, {}] })

    const excluded = await client.scroll('animals', {
      with_payload: { exclude: ['meta[].page'] },
    })
    expect(excluded.points[0]?.payload).toEqual({
      meta: [{ source: 's3://a' }, {}],
      other: 9,
    })

    // Mixed arrays, matching object ancestors, and consecutive [][] wildcards.
    const mixedClient = createFakeQdrantClient(
      [
        {
          id: 2,
          payload: {
            meta: [
              7,
              { source: 's3://a', page: 1 },
              null,
              [{ source: 's3://b', page: 2 }],
              { sub: { other: 1 } },
            ],
            plain: { sub: { other: 1 } },
            other: 9,
          },
        },
      ],
      'animals',
    )

    const mixed = await mixedClient.scroll('animals', { with_payload: ['meta[].source'] })
    expect(mixed.points[0]?.payload).toEqual({
      meta: [7, { source: 's3://a' }, null, [], {}],
    })

    const ancestor = await mixedClient.scroll('animals', {
      with_payload: ['meta[].sub.missing', 'plain.sub.missing'],
    })
    expect(ancestor.points[0]?.payload).toEqual({
      meta: [7, {}, null, [], { sub: {} }],
      plain: { sub: {} },
    })

    const nestedInc = await mixedClient.scroll('animals', { with_payload: ['meta[][].source'] })
    expect(nestedInc.points[0]?.payload).toEqual({
      meta: [7, {}, null, [{ source: 's3://b' }], {}],
    })

    const nestedExc = await mixedClient.scroll('animals', {
      with_payload: { exclude: ['meta[][].page'] },
    })
    expect(nestedExc.points[0]?.payload).toEqual({
      meta: [7, { source: 's3://a', page: 1 }, null, [{ source: 's3://b' }], { sub: { other: 1 } }],
      plain: { sub: { other: 1 } },
      other: 9,
    })
  })

  it('uses inclusive point-ID cursors across sparse numeric and UUID points', async () => {
    const uidA = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
    const uidB = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'
    const points: FakeQdrantPoint[] = [
      ...seededPoints(),
      { id: uidB, payload: { label: 'u2' } },
      { id: uidA.toUpperCase(), payload: { label: 'u1' } },
    ]
    const client = createFakeQdrantClient(points, 'animals')

    const retrieved = await client.retrieve('animals', {
      ids: [uidA.toLowerCase(), uidB.toUpperCase()],
      with_payload: ['label'],
    })
    expect(retrieved.map((p) => p.id).sort()).toEqual([uidA.toUpperCase(), uidB].sort())

    const page1 = await client.scroll('animals', { limit: 2 })
    expect(page1.points.map((p) => p.id)).toEqual([10, 20])
    expect(page1.next_page_offset).toBe(30)

    // Delete cursor target 30 between pages: inclusive cursor skips cleanly to uidA.
    points.splice(0, 1)
    const page2 = await client.scroll('animals', { limit: 1, offset: page1.next_page_offset })
    expect(page2.points.map((p) => p.id)).toEqual([uidA.toUpperCase()])
    expect(page2.next_page_offset).toBe(uidB)

    // Case-insensitive UUID offsets match differently-cased stored UUID IDs.
    const resumedA = await client.scroll('animals', { limit: 1, offset: uidA.toLowerCase() })
    expect(resumedA.points.map((p) => p.id)).toEqual([uidA.toUpperCase()])
    expect(resumedA.next_page_offset).toBe(uidB)

    const page3 = await client.scroll('animals', {
      limit: 2,
      offset:
        typeof page2.next_page_offset === 'string' ? page2.next_page_offset.toUpperCase() : null,
    })
    expect(page3.points.map((p) => p.id)).toEqual([uidB])
    expect(page3.next_page_offset).toBeNull()
  })
})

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
import { RAW, Stored, type Terms } from './ram_index.ts'
import { instance } from './wasm/shell_module.ts'
import { Namespace } from './wasm/namespace.ts'
import { RAMIndex } from './wasm/ram_index.ts'

interface Row {
  readonly name: string
}

function store(): [RAMIndex<Row>, { d: Row; f: Row; n: Row }] {
  const rows = { d: { name: 'd' }, f: { name: 'f' }, n: { name: 'n' } }
  const index = new RAMIndex<Row>(60)
  index.setDir(
    '/m',
    [
      ['d', rows.d, true],
      ['f', rows.f, false],
      ['n', rows.n, true],
    ],
    null,
    false,
    true,
    [],
    null,
    null,
    0,
  )
  return [index, rows]
}

describe('RAMIndex', () => {
  it('hands a row back as the object the host kept', () => {
    const [index, rows] = store()
    expect(index.get('/m/f')).toBe(rows.f)
    expect(index.storedStat('/m/f', RAW, [], 1)).toEqual([Stored.ROW, rows.f])
    expect(index.storedStat('/m/zz', RAW, [], 1)).toEqual([Stored.ABSENT, null])
    expect(index.storedStat('/m/f', RAW, [], 61)).toEqual([Stored.PASS, null])
  })

  it('refreshes the views of each handle after the engine grows memory', () => {
    const [first, a] = store()
    const [second, b] = store()
    const table = new Namespace()
    const target = '/target/\udcff-😀'
    table.symlink('/link', target, 1.5)
    expect(table.metaFor('/link')?.target).toBe(target)
    instance().memory.grow(1)
    expect(first.storedStat('/m/f', RAW, [], 1)).toEqual([Stored.ROW, a.f])
    expect(table.metaFor('/link')).toMatchObject({ target, mtime: 1.5 })
    expect(second.getMany(['/m/f'], null, true, []).get('/m/f')).toBe(b.f)
    expect(first.get('/m/f')).toBe(a.f)
  })

  it('drops live and free slots on clear and starts the next listing from scratch', () => {
    const [index, rows] = store()
    index.storedListing('/m', false, RAW, [], 1)
    index.invalidateEntry('/m/d')
    const token = String(index.refillToken())
    index.clear()
    expect(index).toHaveProperty('rows.length', 0)
    expect(index).toHaveProperty('free.length', 0)
    expect(index).toHaveProperty('decoded', undefined)
    expect(index.get('/m/f')).toBeUndefined()
    expect(index.setDir('/m', [], null, false, true, [], null, token, 2)).toBeNull()
    index.setDir('/m', [['f', rows.f, false]], null, false, true, [], null, null, 2)
    expect(index.storedListing('/m', false, RAW, [], 3)).toEqual([Stored.ROW, ['/m/f']])
    expect(index.get('/m/f')).toBe(rows.f)
  })

  it('keys a row whole through lone surrogates', () => {
    const index = new RAMIndex<Row>(60)
    const name = '\ud800-\udcff-😀'
    const row = { name }
    index.setDir('/d', [[name, row, false]], null, false, true, [], null, null, 0)
    expect(index.listDir('/d', null, 1, 0)[1]).toEqual([`/d/${name}`])
    expect(index.get(`/d/${name}`)).toBe(row)
    expect(index.storedTree('/d', RAW, [], 1)).toEqual([Stored.ROW, new Map([[name, row]])])
    expect(index.invalidateMissing([`/d/${name}`], 1)).toBe(false)
    expect(index.invalidateMissing([`/d/${name}`, '/d/other'], 1)).toBe(true)
    expect(index.storedTree('/d', RAW, [], 1)).toEqual([Stored.PASS, null])
  })

  // Twin of test_an_outdated_listing_serves_only_who_was_there_before.
  it('serves an outdated listing only to a reader that was there before', () => {
    const [index, rows] = store()
    const token = String(index.refillToken())
    const since = index.outdate()
    const after: Terms = [null, true, [], false, false, since]
    // The keys a reader was served are kept decoded, by the listing's stamp.
    expect(index.storedListing('/m', false, RAW, [], 1)[0]).toBe(Stored.ROW)
    expect(index.storedListing('/m', false, after, [], 1)).toEqual([Stored.PASS, null])
    expect(index.storedListing('/m', false, RAW, [], 1)[0]).toBe(Stored.ROW)
    expect(index.storedStat('/m/f', RAW, [], 1)).toEqual([Stored.ROW, rows.f])
    expect(index.storedStat('/m/f', after, [], 1)).toEqual([Stored.PASS, null])
    expect(index.storedTree('/m', after, [], 1, 9, true)).toEqual([Stored.PASS, null])
    expect([index.listDir('/m', null, 1, 0)[0], index.listDir('/m', null, 1, since)[0]]).toEqual([
      2, 1,
    ])
    // A fetch that was in flight lands as one from before.
    index.setDir('/e', [['x', rows.f, false]], null, false, true, [], null, token, 1)
    expect(index.storedStat('/e/x', RAW, [], 1)).toEqual([Stored.ROW, rows.f])
    expect(index.storedStat('/e/x', after, [], 1)).toEqual([Stored.PASS, null])
    index.addEntry('/m/new', rows.f, false, null, 1, since)
    expect(index.storedStat('/m/new', after, [], 1)).toEqual([Stored.ROW, rows.f])
  })

  it('owns nothing below a nested mount nor once retired', () => {
    const [index] = store()
    const terms: Terms = ['/m', true, ['/m/n'], false, false, 0]
    expect(index.storedListing('/m', false, terms, [], 1)).toEqual([Stored.ROW, ['/m/d', '/m/f']])
    const gone: Terms = ['/m', false, [], false, false, 0]
    expect(index.storedStat('/m/f', gone, [], 1)).toEqual([Stored.PASS, null])
  })

  it('reuses only unchanged, unfiltered keys and gives every reader its own array', () => {
    const [index, rows] = store()
    const first = index.storedListing('/m', false, RAW, [], 1)
    if (first[0] !== Stored.ROW) throw new Error('no listing')
    first[1].pop()
    expect(index.storedListing('/m', true, RAW, [], 2)).toEqual([
      Stored.ROW,
      ['/m/d', '/m/f', '/m/n'],
    ])
    const nested: Terms = ['/m', true, ['/m/f'], false, false, 0]
    expect(index.storedListing('/m', false, nested, [], 2)).toEqual([Stored.ROW, ['/m/d', '/m/n']])
    const gated: Terms = ['/m', true, [], false, true, 0]
    expect(index.storedListing('/m', false, gated, [], 2)[0]).toBe(Stored.ASK)
    expect(index.storedListing('/m', false, RAW, [], 60)[0]).toBe(Stored.PASS)
    index.setDir('/m', [['f', rows.f, false]], null, false, false, [], 'v1', null, 60)
    expect(index.storedListing('/m', false, RAW, [], 61)).toEqual([Stored.ROW, ['/m/f']])
    expect(index.storedListing('/m', true, RAW, [], 61)[0]).toBe(Stored.PASS)
    index.invalidateEntry('/m/f')
    expect(index.storedListing('/m', false, RAW, [], 62)[0]).toBe(Stored.PASS)
  })

  it('asks the gate of a listing, then serves or refuses it', () => {
    const [index, rows] = store()
    const terms: Terms = ['/m', true, [], false, true, 0]
    const asked = index.storedStat('/m/f', terms, [], 1)
    if (asked[0] !== Stored.ASK) throw new Error('a gated listing is asked about')
    const [folder, version, stamp] = asked[1]
    expect([folder, version]).toEqual(['/m', null])
    expect(index.storedStat('/m/f', terms, [['/m', stamp, true]], 1)).toEqual([Stored.ROW, rows.f])
    expect(index.storedStat('/m/f', terms, [['/m', stamp, false]], 1)).toEqual([Stored.PASS, null])
  })

  it('lets a verdict lapse once its listing is replaced', () => {
    const [index, rows] = store()
    const terms: Terms = ['/m', true, [], false, true, 0]
    const asked = index.storedStat('/m/f', terms, [], 1)
    if (asked[0] !== Stored.ASK) throw new Error('a gated listing is asked about')
    const stamp = asked[1][2]
    index.setDir('/m', [['f', rows.f, false]], null, false, true, [], null, null, 1)
    const again = index.storedStat('/m/f', terms, [['/m', stamp, true]], 1)
    expect(again[0]).toBe(Stored.ASK)
    expect(again[0] === Stored.ASK && again[1][2] !== stamp).toBe(true)
  })

  it('reads a tree by each row path below it', () => {
    const [index, rows] = store()
    expect(index.storedTree('/m', RAW, [], 1)).toEqual([Stored.PASS, null])
    index.setDir('/m/d', [], null, false, true, [], null, null, 0)
    index.setDir('/m/n', [], null, false, true, [], null, null, 0)
    expect(index.storedTree('/m', RAW, [], 1)).toEqual([
      Stored.ROW,
      new Map([
        ['d', rows.d],
        ['f', rows.f],
        ['n', rows.n],
      ]),
    ])
  })

  it('names the gone on a re-list and writes nothing for a retired token', () => {
    const [index, rows] = store()
    const token = String(index.refillToken())
    expect(
      index.setDir('/m', [['f', rows.f, false]], null, false, true, [], null, null, 1),
    ).toEqual([
      ['/m/d', true],
      ['/m/n', true],
    ])
    expect(index.invalidateMissing(['/m/new'], 1)).toBe(true)
    expect(index.setDir('/m', [], null, false, true, [], null, token, 1)).toBeNull()
  })
})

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
import { LINE_RECORDS } from './constants.ts'
import { keepRecord, letGoBytes, lineVersion, lostPaths, recordIndex } from './context.ts'
import { changesPin, DROPPED, heldRecords, OpLog, OpRecord } from './record.ts'

const op = (path: string, over: Partial<OpRecord> = {}): OpRecord =>
  new OpRecord({ op: 'read', path, source: 's3', bytes: 1, timestamp: 1, durationMs: 0, ...over })

/** `count` plain reads, which let go of what is older than they are. */
const flood = (records: OpRecord[]): void => {
  for (let i = 0; i < LINE_RECORDS; i++) keepRecord(records, op(`/flood/${String(i)}`))
}

describe('keepRecord', () => {
  it('holds the newest records and every older one a snapshot reads', () => {
    const records: OpRecord[] = []
    keepRecord(records, op('/plain'))
    keepRecord(records, op('/stamped', { fingerprint: 'v1' }))
    keepRecord(records, op('/gone', { op: 'unlink' }))
    flood(records)
    expect(records).toHaveLength(LINE_RECORDS + 3)
    expect(records[0]).toBe(DROPPED)
    expect(heldRecords(records).filter(changesPin)).toEqual([records[1], records[2]])
    expect(heldRecords(records)).toHaveLength(LINE_RECORDS + 2)
  })

  it('hands the log the bytes of what it let go', () => {
    const records: OpRecord[] = []
    const log = new OpLog()
    keepRecord(records, op('/sent', { bytes: 7 }))
    keepRecord(records, op('/cached', { source: 'ram', bytes: 5 }))
    flood(records)
    log.add(records, letGoBytes(records))
    expect([log.networkBytes, log.cacheBytes]).toEqual([LINE_RECORDS + 7, 5])
    expect(log.records).not.toContain(DROPPED)
  })

  it.each([
    ['a new index', false],
    ['an index used before', true],
  ])('answers a path it let go from the older version it holds with %s', (_, used) => {
    const records: OpRecord[] = []
    keepRecord(records, op('/a', { fingerprint: 'v1' }))
    keepRecord(records, op('/a'))
    keepRecord(records, op('/b'))
    if (used) expect(lineVersion(recordIndex(records), null, '/a')).toEqual([true, null])
    flood(records)
    expect(lineVersion(recordIndex(records), null, '/a')).toEqual([true, 'v1'])
    expect(lineVersion(recordIndex(records), null, '/b')).toEqual([false, null])
  })

  it('lets nothing go while a conditional write is lost', () => {
    const records: OpRecord[] = []
    keepRecord(records, op('/before'))
    const lost = lostPaths(records)
    lost?.mark('/a', 'v1')
    keepRecord(records, op('/a'))
    flood(records)
    expect(records).not.toContain(DROPPED)
    expect(lost?.holds('/a')).toBe(false)
  })

  it('counts once what a job lets go after its line ended', () => {
    const records: OpRecord[] = []
    const log = new OpLog()
    keepRecord(records, op('/early', { bytes: 1000 }))
    log.add(records, letGoBytes(records))
    flood(records)
    expect(records[0]).toBe(DROPPED)
    expect(log.networkBytes).toBe(1000)
  })
})

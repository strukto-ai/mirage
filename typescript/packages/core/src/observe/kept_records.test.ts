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
import { keepRecord, lineVersion, lostPaths, recordIndex } from './context.ts'
import { changesPin, DROPPED, heldRecords, OpLog, OpRecord } from './record.ts'

const op = (path: string, over: Partial<OpRecord> = {}): OpRecord =>
  new OpRecord({ op: 'read', path, source: 's3', bytes: 1, timestamp: 1, durationMs: 0, ...over })

/** `count` plain reads, which let go of what is older than they are. */
const flood = (records: OpRecord[], opLog: OpLog | null = null, count = LINE_RECORDS): void => {
  for (let i = 0; i < count; i++) keepRecord(records, op(`/flood/${String(i)}`), opLog)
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

  it('counts every byte once, also those that arrive late', () => {
    const records: OpRecord[] = []
    const log = new OpLog()
    const stream = op('/stream')
    keepRecord(records, stream, log)
    keepRecord(records, op('/cached', { source: 'ram', bytes: 5 }), log)
    flood(records, log)
    stream.bytes += 10
    log.add(records)
    expect([log.networkBytes, log.cacheBytes]).toEqual([LINE_RECORDS + 11, 5])
    expect(log.records).not.toContain(DROPPED)
  })

  it.each(['fingerprint', 'revision'] as const)('puts back a read whose %s arrives late', (key) => {
    const records: OpRecord[] = []
    const log = new OpLog()
    const stream = op('/stream', { bytes: 7 })
    keepRecord(records, stream, log)
    flood(records, log)
    expect(records[0]).toBe(DROPPED)
    // The line looks a version up before the stamp arrives.
    expect(recordIndex(records).newestVersion('/stream')).toBeNull()
    stream[key] = 'v1'
    stream.bytes += 1
    expect(records[0]).toBe(stream)
    expect(recordIndex(records).newestVersion('/stream')).toBe(stream)
    log.add(records)
    expect(log.records.filter(changesPin)).toEqual([stream])
    expect(log.networkBytes).toBe(LINE_RECORDS + 8)
  })

  it('does not let a late version outrank a newer record of its path', () => {
    const records: OpRecord[] = []
    const stream = op('/a')
    keepRecord(records, stream)
    keepRecord(records, op('/a', { op: 'write', fingerprint: 'v2' }))
    flood(records)
    expect(recordIndex(records).newestVersion('/a')?.fingerprint).toBe('v2')
    stream.fingerprint = 'v1'
    expect(recordIndex(records).newestVersion('/a')?.fingerprint).toBe('v2')
  })

  it('answers a path it let go from the older version it still holds', () => {
    const records: OpRecord[] = []
    keepRecord(records, op('/a', { fingerprint: 'v1' }))
    keepRecord(records, op('/a'))
    flood(records)
    expect(lineVersion(recordIndex(records), null, '/a')).toEqual([true, 'v1'])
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

  it('counts once what it lets go after its line ended', () => {
    const records: OpRecord[] = []
    const log = new OpLog()
    const early = op('/early', { bytes: 1000 })
    keepRecord(records, early, log)
    log.endLine(records)
    flood(records, log)
    expect(records[0]).toBe(DROPPED)
    early.bytes += 1
    expect(log.networkBytes).toBe(1001)
    early.fingerprint = 'v1'
    expect(log.records).toEqual([early])
    expect(log.networkBytes).toBe(1001)
  })

  it('hands the log a read whose version arrives after its line ended', () => {
    const records: OpRecord[] = []
    const log = new OpLog()
    const stream = op('/stream', { bytes: 7 })
    keepRecord(records, stream, log)
    flood(records, log)
    log.endLine(records)
    stream.fingerprint = 'v1'
    expect(log.records.filter(changesPin)).toEqual([stream])
    expect(log.networkBytes).toBe(LINE_RECORDS + 7)
  })
})

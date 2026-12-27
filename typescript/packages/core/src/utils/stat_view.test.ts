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

import { ContentType, FileStat, FileType } from '../types.ts'
import {
  atimeMs,
  blockCount,
  CHAR_MODE,
  contentSize,
  DIR_MODE,
  DIR_SIZE,
  FIFO_MODE,
  FILE_MODE,
  idNumber,
  isDir,
  isFifo,
  isLink,
  LINK_MODE,
  linkCount,
  mtimeMs,
  modeType,
  posixMode,
  sizeUnknown,
} from './stat_view.ts'

const NAIVE = '2026-01-02T03:04:05'
// Date.UTC is TZ-independent, so this pin fails under a local-time
// parse on any host whose zone is not UTC, and stays honest on a UTC
// CI runner because the implementation must route through the same
// naive-is-UTC rule isoTimestamp states.
const UTC_MS = Date.UTC(2026, 0, 2, 3, 4, 5)

describe('mtimeMs', () => {
  it('keeps milliseconds and microseconds at the guest boundary', () => {
    const st = new FileStat({
      name: 'f',
      type: FileType.FILE,
      modified: '2023-11-14T22:13:20.123000000Z',
      atime: '2023-11-14T22:13:20.123456000Z',
    })
    expect(mtimeMs(st)).toBe(1_700_000_000_123)
    expect(atimeMs(st)).toBe(1_700_000_000_123.456)
  })

  it('reads an offset-less stamp as UTC', () => {
    const st = new FileStat({
      name: 'f',
      type: FileType.FILE,
      content: ContentType.TEXT,
      modified: NAIVE,
    })
    expect(mtimeMs(st)).toBe(UTC_MS)
  })

  it('agrees across naive, offset and zulu spellings', () => {
    const spellings = [NAIVE, `${NAIVE}+00:00`, `${NAIVE}Z`]
    const stamps = spellings.map((modified) =>
      mtimeMs(
        new FileStat({ name: 'f', type: FileType.FILE, content: ContentType.TEXT, modified }),
      ),
    )
    expect(new Set(stamps).size).toBe(1)
  })

  it('answers null for a missing or garbage stamp', () => {
    expect(
      mtimeMs(new FileStat({ name: 'f', type: FileType.FILE, content: ContentType.TEXT })),
    ).toBeNull()
    expect(
      mtimeMs(
        new FileStat({
          name: 'f',
          type: FileType.FILE,
          content: ContentType.TEXT,
          modified: 'yesterday-ish',
        }),
      ),
    ).toBeNull()
  })

  it('answers 0 for epoch zero, a real time distinct from unknown', () => {
    const st = new FileStat({
      name: 'f',
      type: FileType.FILE,
      content: ContentType.TEXT,
      modified: '1970-01-01T00:00:00Z',
    })
    expect(mtimeMs(st)).toBe(0)
  })
})

describe('contentSize', () => {
  it('is DIR_SIZE for a directory whatever the backend reports', () => {
    const st = new FileStat({ name: 'd', type: FileType.DIRECTORY, size: 123456 })
    expect(contentSize(st)).toBe(DIR_SIZE)
    expect(isDir(st)).toBe(true)
  })

  it('is zero for an unknown size and passes a known one through', () => {
    expect(
      contentSize(new FileStat({ name: 'f', type: FileType.FILE, content: ContentType.TEXT })),
    ).toBe(0)
    expect(
      contentSize(
        new FileStat({ name: 'f', type: FileType.FILE, content: ContentType.TEXT, size: 11 }),
      ),
    ).toBe(11)
  })
})

describe('mode constants', () => {
  it('carry the POSIX type bits', () => {
    expect(CHAR_MODE).toBe(0o020666)
    expect(DIR_MODE).toBe(0o040755)
    expect(FILE_MODE).toBe(0o100644)
  })
})

describe('posixMode', () => {
  it('keeps the default pair when the backend reports no mode', () => {
    const dir = new FileStat({ name: 'd', type: FileType.DIRECTORY })
    const file = new FileStat({ name: 'f', type: FileType.FILE, content: ContentType.TEXT })
    expect(posixMode(dir)).toBe(DIR_MODE)
    expect(
      posixMode(new FileStat({ name: 'block', type: FileType.BLOCK_DEVICE, mode: 0o640 })),
    ).toBe(0o060640)
    expect(posixMode(new FileStat({ name: 'socket', type: FileType.SOCKET, mode: 0o775 }))).toBe(
      0o140775,
    )
    expect(posixMode(file)).toBe(FILE_MODE)
  })

  it('takes the permission bits from the overlay and the type bits from the kind', () => {
    const st = new FileStat({
      name: 'f',
      type: FileType.FILE,
      content: ContentType.TEXT,
      mode: 0o600,
    })
    expect(posixMode(st)).toBe((FILE_MODE & ~0o7777) | 0o600)
  })

  it('projects a character device with character type bits', () => {
    const st = new FileStat({ name: 'zero', type: FileType.CHAR_DEVICE })
    expect(posixMode(st)).toBe(CHAR_MODE)
  })

  // No POSIX system consults the bits on a symlink, so a chmod -h that
  // stored some is not what a stat consumer is told.
  it('reports a link as lrwxrwxrwx whatever the overlay holds', () => {
    const st = new FileStat({ name: 'l', type: FileType.SYMLINK, mode: 0o600 })
    expect(posixMode(st)).toBe(LINK_MODE)
  })
})

describe('isLink', () => {
  it('reads the kind', () => {
    expect(isLink(new FileStat({ name: 'l', type: FileType.SYMLINK }))).toBe(true)
    expect(
      isLink(new FileStat({ name: 'f', type: FileType.FILE, content: ContentType.TEXT })),
    ).toBe(false)
  })
})

describe('FIFO', () => {
  it('fifo mode is prw for its owner', () => {
    expect(FIFO_MODE).toBe(0o010600)
    const fifo = new FileStat({ name: '63', type: FileType.FIFO })
    expect(isFifo(fifo)).toBe(true)
    expect(posixMode(fifo)).toBe(FIFO_MODE)
    expect(posixMode(fifo.with({ mode: 0o640 }))).toBe(0o010640)
  })

  it('size unknown spares a directory and a fifo', () => {
    expect(
      sizeUnknown(new FileStat({ name: 'f', type: FileType.FILE, content: ContentType.TEXT })),
    ).toBe(true)
    expect(sizeUnknown(new FileStat({ name: 'd', type: FileType.DIRECTORY }))).toBe(false)
    const fifo = new FileStat({ name: '63', type: FileType.FIFO })
    expect(sizeUnknown(fifo)).toBe(false)
    expect(contentSize(fifo)).toBe(0)
  })
})

it('reads directory and regular type bits and leaves unspecified types unknown', () => {
  expect(modeType(0o040755)).toBe(FileType.DIRECTORY)
  expect(modeType(0o100644)).toBe(FileType.FILE)
  expect(modeType(0o644)).toBeUndefined()
  expect(modeType(undefined)).toBeUndefined()
})

describe('idNumber', () => {
  it('reads ASCII digits after an optional plus', () => {
    expect(idNumber('1000')).toBe(1000)
    expect(idNumber('+0')).toBe(0)
    for (const text of ['', '+', '++5', '-5', ' 5', 'root', '\u00b2']) {
      expect(idNumber(text)).toBeNull()
    }
  })

  it('reads leading zeros up to the largest id', () => {
    expect(idNumber(`+${'0'.repeat(5000)}1`)).toBe(1)
    expect(idNumber('4294967295')).toBe(4294967295)
    expect(idNumber('4294967296')).toBeNull()
    expect(idNumber('99999999999')).toBeNull()
  })
})

describe('linkCount and blockCount', () => {
  it.each<[FileStat, number, number | null]>([
    [new FileStat({ name: 'f', size: 5, type: FileType.FILE }), 1, 8],
    [new FileStat({ name: 'f', size: 4097, type: FileType.FILE }), 1, 16],
    [new FileStat({ name: 'e', size: 0, type: FileType.FILE }), 1, 0],
    [new FileStat({ name: 'u', size: null, type: FileType.FILE }), 1, null],
    [new FileStat({ name: 'd', type: FileType.DIRECTORY, nlink: 4 }), 4, 8],
    [new FileStat({ name: 'l', size: 59, type: FileType.SYMLINK }), 1, 0],
    [new FileStat({ name: 'l', size: 60, type: FileType.SYMLINK }), 1, 8],
    [new FileStat({ name: 'z', type: FileType.CHAR_DEVICE }), 1, 0],
    [new FileStat({ name: 'p', type: FileType.FIFO }), 1, 0],
    [new FileStat({ name: 'b', size: 5, type: FileType.FILE, blocks: 24 }), 1, 24],
  ])('counts %o', (st, links, blocks) => {
    expect([linkCount(st), blockCount(st)]).toEqual([links, blocks])
  })
})

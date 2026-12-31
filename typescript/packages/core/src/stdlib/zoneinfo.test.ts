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

import { describe, it, expect } from 'vitest'
import { numericAbbreviation, tzAbbreviation } from './zoneinfo.ts'
import { TZ_ABBREVS } from './tz_abbrevs.ts'

// Measured on debian:stable-slim with tzdata installed:
// `TZ=<spec> date -d @<epoch> '+%Y-%m-%d %H:%M:%S %z %Z'`. %Z is tzdata's
// abbreviation, read from the generated table.
const EPOCH = 0

const SUMMER = 1751328000

const WINTER = 1735689600

describe('tzAbbreviation: the table the generator wrote from zoneinfo', () => {
  it.each([
    [0, '+00'],
    [28800, '+08'],
    [-10800, '-03'],
    [19800, '+0530'],
    [31500, '+0845'],
    [-34200, '-0930'],
  ])('spells %d as %s', (offset, expected) => {
    expect(numericAbbreviation(offset)).toBe(expected)
  })

  it('reads a lettered name by offset and instant and spells out the rest', () => {
    expect(tzAbbreviation('Asia/Hong_Kong', 28800, EPOCH)).toBe('HKT')
    expect(tzAbbreviation('Asia/Hong_Kong', 32400, 9315000)).toBe('HKST')
    expect(tzAbbreviation('Europe/London', 0, WINTER)).toBe('GMT')
    expect(tzAbbreviation('Europe/London', 3600, SUMMER)).toBe('BST')
    expect(tzAbbreviation('Asia/Singapore', 28800, SUMMER)).toBe('+08')
    expect(tzAbbreviation('Nowhere/Zone', -10800, EPOCH)).toBe('-03')
  })

  it('has no row for a zone tzdata names by its offset', () => {
    expect(TZ_ABBREVS['Asia/Singapore']).toEqual([])
    expect(TZ_ABBREVS['America/Sao_Paulo']).toEqual([])
    expect(TZ_ABBREVS['Etc/GMT+5']).toEqual([])
  })

  it('dates every name an offset carried', () => {
    // Moscow's +04 was MSD in the summers before 2011 and MSK from
    // 2011-03-27 02:00 (epoch 1301180400); Istanbul's +03 was EEST in the
    // summers before 2016 and +03 since; before the table's 1970 start the
    // earliest name stands in.
    expect(TZ_ABBREVS['Europe/Moscow']).toEqual([
      [10800, 'MSK', 0],
      [14400, 'MSD', 354920400],
      [10800, 'EEST', 670374000],
      [7200, 'EET', 686102400],
      [10800, 'MSK', 695779200],
      [14400, 'MSK', 1301180400],
    ])
    expect(tzAbbreviation('Europe/Moscow', 14400, 1276848800)).toBe('MSD')
    expect(tzAbbreviation('Europe/Moscow', 14400, 1301180400)).toBe('MSK')
    expect(tzAbbreviation('Europe/Moscow', 14400, -1)).toBe('MSD')
    expect(tzAbbreviation('Europe/Istanbul', 10800, 1435752000)).toBe('EEST')
    expect(tzAbbreviation('Europe/Istanbul', 10800, 1498906800)).toBe('+03')
  })
})

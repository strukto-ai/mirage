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
import { SEPARATOR, fileIdName, fitIdName, makeIdName, UniqueNames } from './naming.ts'
import { byteLength } from './sanitize.ts'
import { NAME_MAX_BYTES } from './constants.ts'

const CJK = '会議の記録'.repeat(40)
const SLACK_ID = 'C01ABCDEFGH'

describe('makeIdName', () => {
  it('sanitizes by default', () => {
    expect(makeIdName('general', 'C123456')).toBe('general__C123456')
    expect(makeIdName('My Project!', 'uuid-abc')).toBe('My_Project__uuid-abc')
  })

  it('keeps the spelling when pathSafe', () => {
    expect(makeIdName("Zecheng's Server", 'G1', true)).toBe("Zecheng's Server__G1")
  })

  it('takes the suffix as an argument', () => {
    // Appending `.json` afterwards spends bytes the budget never saw, which
    // is how a name that just fits became one that does not.
    expect(makeIdName('notes', 'U1', false, '.json')).toBe('notes__U1.json')
  })

  it.each([false, true])('fits a CJK label into NAME_MAX (pathSafe=%s)', (pathSafe) => {
    // sanitizeName caps at 100 characters and pathSafeName does not cap at
    // all, so this reached 313 and 621 bytes against a 255-byte NAME_MAX and
    // the filesystem refused the name.
    const name = makeIdName(CJK, SLACK_ID, pathSafe)
    expect(byteLength(name)).toBeLessThanOrEqual(NAME_MAX_BYTES)
    // The cut lands on a character boundary, never mid-sequence.
    expect(name).not.toContain('\uFFFD')
  })

  it('keeps the id and suffix when truncating the label', () => {
    const name = makeIdName(CJK, SLACK_ID, false, '.json')
    expect(byteLength(name)).toBeLessThanOrEqual(NAME_MAX_BYTES)
    expect(name.endsWith(`__${SLACK_ID}.json`)).toBe(true)
  })

  it('never trims the id to make room', () => {
    // The label is what gives: a shortened id would stop addressing the
    // VFS, so an id too wide to name is over budget rather than
    // silently mangled.
    const longId = 'v'.repeat(NAME_MAX_BYTES + 10)
    const name = makeIdName('Some Name', longId)
    expect(byteLength(name)).toBeGreaterThan(NAME_MAX_BYTES)
    expect(name).toBe(`${SEPARATOR}${longId}`)
  })

  it('leaves a short name untouched', () => {
    expect(makeIdName('hello', 'G1')).toBe('hello__G1')
    // An underscore the caller meant to keep survives, because the trim only
    // runs when the budget is actually exceeded.
    expect(makeIdName('hello_', 'G1', true)).toBe('hello___G1')
  })
})

describe('fitIdName', () => {
  it('does not re-sanitize the label', () => {
    // Sanitizing the label again would collapse the separator to one underscore.
    expect(fitIdName('ENG__Engineering', 't1')).toBe('ENG__Engineering__t1')
  })

  it('leaves no trailing underscore from the cut', () => {
    const name = fitIdName('a'.repeat(300) + '_'.repeat(5), 'id1')
    expect(byteLength(name)).toBeLessThanOrEqual(NAME_MAX_BYTES)
    expect(name).not.toContain('___')
  })
})

describe('fileIdName', () => {
  it.each<[(string | undefined)[], string]>([
    [['report.pdf'], 'report__F1.pdf'],
    [['readme'], 'readme__F1'],
    [['a.tar.gz'], 'a.tar__F1.gz'],
    [['photo.'], 'photo.__F1'],
    [['.bashrc'], '⁄.bashrc__F1'],
    [['Q3/Q4 plan.pdf'], 'Q3∕Q4 plan__F1.pdf'],
    [['release 1.2/notes'], 'release 1.2∕notes__F1'],
    [['', 'design doc.docx'], 'design doc__F1.docx'],
    [[undefined, ''], 'file__F1'],
    [[], 'file__F1'],
  ])('names %j as %s', (names, expected) => {
    expect(fileIdName('F1', ...names)).toBe(expected)
  })

  it.each(['.txt', ''])('fits a long name inside NAME_MAX, keeping id and %j', (ext) => {
    // The stem is the only part that gives: a trimmed id stops addressing the
    // file and a trimmed extension changes its type.
    const name = fileIdName(SLACK_ID, CJK + ext)
    expect(byteLength(name)).toBeLessThanOrEqual(NAME_MAX_BYTES)
    expect(name.endsWith(`${SLACK_ID}${ext}`)).toBe(true)
    expect(name).not.toContain('\uFFFD')
  })
})

describe('UniqueNames', () => {
  it('numbers a name another has, and holds each it gives', () => {
    const taken = new Set(['a', 'a-3'])
    const names = new UniqueNames(taken, '-')
    expect(['a', 'a', 'b', 'b', 'a-2'].map((name) => names.give(name))).toEqual([
      'a-2',
      'a-4',
      'b',
      'b-2',
      'a-2-2',
    ])
    expect(names.give('long', 'lo')).toBe('long')
    expect(names.give('long', 'lo')).toBe('lo-2')
    expect(taken.has('lo-2')).toBe(true)
  })

  it('numbers thousands alike without going over them again', () => {
    const names = new UniqueNames(new Set(), '_')
    for (let index = 1; index < 200_000; index += 1) names.give('x')
    expect(names.give('x')).toBe('x_200000')
  })
})

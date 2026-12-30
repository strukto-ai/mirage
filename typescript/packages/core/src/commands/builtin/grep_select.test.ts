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
import { excludedBy, fileAdmitted, parseFileGlobs } from './grep_select.ts'
import type { MountView } from '../../view/types.ts'
import { SPECS } from '../spec/index.ts'
import { FlagView, flagOccurrences } from '../spec/flag_view.ts'
import type { FileGlob } from './types.ts'

function rules(...pairs: [string, boolean][]): {
  fileGlobs: FileGlob[]
  excludeDir: string[]
} {
  return {
    fileGlobs: pairs.map(([glob, admit]) => ({ glob, admit })),
    excludeDir: [],
  }
}

describe('fileAdmitted', () => {
  it('resolves rules in line order', () => {
    // Pinned against GNU grep 3.11: the last matching rule decides.
    expect(fileAdmitted('/d/a.txt', rules(['*.txt', true], ['*.txt', false]))).toBe(false)
    expect(fileAdmitted('/d/a.txt', rules(['*.txt', false], ['*.txt', true]))).toBe(true)
  })

  it('defaults a no-match file by the first rule', () => {
    // GNU 3.11: a file matching no rule is admitted only when the
    // first rule is an exclude.
    expect(fileAdmitted('/d/a.txt', rules(['*.log', false], ['*.zzz', true]))).toBe(true)
    expect(fileAdmitted('/d/a.txt', rules(['*.zzz', true], ['*.log', false]))).toBe(false)
  })

  it('admits everything with no rules', () => {
    expect(fileAdmitted('/d/a.bin', rules())).toBe(true)
  })
})

describe('parseFileGlobs', () => {
  it('reads dests in typed order', () => {
    const spec = SPECS.grep
    const excFirst = new FlagView({ exclude: ['notes.*'], include: ['*.tex'] }, spec)
    expect(parseFileGlobs(excFirst)).toEqual([
      { glob: 'notes.*', admit: false },
      { glob: '*.tex', admit: true },
    ])
    const incFirst = new FlagView({ include: ['*.tex'], exclude: ['notes.*'] }, spec)
    expect(parseFileGlobs(incFirst)).toEqual([
      { glob: '*.tex', admit: true },
      { glob: 'notes.*', admit: false },
    ])
  })

  it('keeps interleaved rules in line order', () => {
    const flags = { include: ['*.txt', 'a.txt'], exclude: ['a.*'] }
    flagOccurrences(flags).push(['include', '*.txt'], ['exclude', 'a.*'], ['include', 'a.txt'])
    expect(parseFileGlobs(new FlagView(flags, SPECS.grep))).toEqual([
      { glob: '*.txt', admit: true },
      { glob: 'a.*', admit: false },
      { glob: 'a.txt', admit: true },
    ])
  })
})

// Twins of test_excluded_by_asks_the_mount_serving_each_file and
// test_excluded_by_needs_a_mount_view_that_answers.
describe('excludedBy', () => {
  const mounts = (exclude?: (path: string) => readonly string[]): MountView => ({
    descendants: () => [],
    visibleDescendants: () => [],
    isRoot: () => false,
    rootOf: (path) => (path.startsWith('/models/') ? '/models' : '/data'),
    answers: () => false,
    searchable: () => null,
    ...(exclude === undefined ? {} : { exclude }),
  })

  it('asks the mount serving each file', () => {
    const excluded = excludedBy(mounts((path) => (path.startsWith('/models/') ? ['*.bin'] : [])))
    expect(excluded?.('/models/w.bin')).toBe(true)
    expect(excluded?.('/data/w.bin')).toBe(false)
    expect(excluded?.('/models/readme.md')).toBe(false)
  })

  // Twin of test_excluded_by_looks_up_each_mounts_patterns_once.
  it("looks up each mount's patterns once", () => {
    const asked: string[] = []
    const excluded = excludedBy(
      mounts((path) => {
        asked.push(path)
        return path.startsWith('/models/') ? ['*.bin'] : []
      }),
    )
    const paths = [
      '/models/w0.bin',
      '/models/w1.bin',
      '/models/w2.bin',
      '/data/a.bin',
      '/data/a.bin',
    ]
    expect(paths.map((path) => excluded?.(path))).toEqual([true, true, true, false, false])
    expect(asked).toEqual(['/models/w0.bin', '/data/a.bin'])
  })

  it('needs a mount view that answers', () => {
    expect(excludedBy(undefined)).toBeNull()
    expect(excludedBy(mounts())).toBeNull()
  })
})

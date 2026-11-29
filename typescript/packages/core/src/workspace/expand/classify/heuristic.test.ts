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
import { BaseVFS } from '../../../vfs/base.ts'
import { MountMode, PathSpec } from '../../../types.ts'
import { markGlobs } from '../../../utils/glob_walk.ts'
import { MountRegistry } from '../../mount/registry.ts'
import { classifyWord } from './heuristic.ts'

class StubVFS extends BaseVFS {
  override readonly name = 'stub'
  override close(): Promise<void> {
    return Promise.resolve()
  }
}

function setup(): MountRegistry {
  return new MountRegistry({ '/ram': new StubVFS() }, MountMode.WRITE)
}

// Quote removal is the expansion layer's job and it happens once, so a
// backslash reaching classification is a literal character of the name.
// GNU keeps it: a file named `a\b` is read by `cat '/data/a\b'`.
describe('classifyWord — backslashes are literal', () => {
  it('keeps a literal backslash in an absolute path', () => {
    const r = classifyWord('/ram/a\\b', setup(), '/')
    if (!(r instanceof PathSpec)) throw new Error('expected PathSpec')
    expect(r.virtual).toBe('/ram/a\\b')
    expect(r.rawPath).toBe('/ram/a\\b')
  })

  it('keeps a control character in an absolute path', () => {
    const r = classifyWord('/ram/x\ty', setup(), '/')
    if (!(r instanceof PathSpec)) throw new Error('expected PathSpec')
    expect(r.virtual).toBe('/ram/x\ty')
  })

  it('classifies an already-unescaped name', () => {
    const r = classifyWord("/ram/Zecheng's Server/", setup(), '/')
    if (!(r instanceof PathSpec)) throw new Error('expected PathSpec')
    expect(r.virtual).toBe("/ram/Zecheng's Server")
  })
})

describe('classifyWord — absolute paths', () => {
  it('returns PathSpec for a file inside a mount', () => {
    const reg = setup()
    const r = classifyWord('/ram/x.txt', reg, '/')
    expect(r).toBeInstanceOf(PathSpec)
    if (r instanceof PathSpec) {
      expect(r.virtual).toBe('/ram/x.txt')
      expect(r.resolved).toBe(true)
    }
  })

  it('returns PathSpec with pattern for a glob', () => {
    const reg = setup()
    const r = classifyWord('/ram/*.txt', reg, '/')
    if (!(r instanceof PathSpec)) throw new Error('expected PathSpec')
    expect(r.pattern).toBe('*.txt')
    expect(r.resolved).toBe(false)
  })

  it('returns the raw string when path does not match any mount', () => {
    const reg = setup()
    expect(classifyWord('/elsewhere/x', reg, '/')).toBe('/elsewhere/x')
  })

  it('recognizes a trailing-slash path as a directory', () => {
    const reg = setup()
    const r = classifyWord('/ram/sub/', reg, '/')
    if (!(r instanceof PathSpec)) throw new Error('expected PathSpec')
    expect(r.directory).toBe('/ram/sub/')
    expect(r.resolved).toBe(false)
  })
})

describe('classifyWord — relative paths', () => {
  it('leaves bare filenames as text', () => {
    const reg = setup()
    expect(classifyWord('file.txt', reg, '/ram')).toBe('file.txt')
  })

  it('classifies relative path with / as PathSpec resolved against cwd', () => {
    const reg = setup()
    const r = classifyWord('sub/file.txt', reg, '/ram')
    if (!(r instanceof PathSpec)) throw new Error('expected PathSpec')
    expect(r.virtual).toBe('/ram/sub/file.txt')
  })

  // bash expands every unquoted glob word, a bare `*` included (`echo *`
  // lists the directory); a quoted one arrives without glob marks and is
  // text, which is how `expr 4 '*' 3` keeps its operator.
  it('a bare glob is a pattern under cwd', () => {
    const reg = setup()
    const r = classifyWord('*', reg, '/ram')
    if (!(r instanceof PathSpec)) throw new Error('expected PathSpec')
    expect(r.pattern).toBe('*')
    expect(r.directory).toBe('/ram/')
  })

  it('a glob with no name character still globs', () => {
    const reg = setup()
    const r = classifyWord('*-*', reg, '/ram')
    if (!(r instanceof PathSpec)) throw new Error('expected PathSpec')
    expect(r.pattern).toBe('*-*')
  })

  // Quoting alone decides whether a word globs. bash 5.2 expands each of
  // these against the names spelled that way (`for f in *' '*.json` lists
  // the files with a space, `echo x=*` a file named `x=1`, `echo .*` the
  // dotfiles), so nothing beside a live glob character keeps a word text.
  it.each([
    '* *.json',
    'x=*',
    '*;*',
    '*(*',
    '{*}*',
    '*&*',
    '*<*',
    '*|*',
    '.*',
    '.*.json',
    '.[a-z]*',
  ])('a glob beside any character is a pattern: %s', (word) => {
    const r = classifyWord(word, setup(), '/ram')
    if (!(r instanceof PathSpec)) throw new Error('expected PathSpec')
    expect(r.pattern).toBe(word)
    expect(r.directory).toBe('/ram/')
  })

  it('a glob under a directory with a space is a pattern', () => {
    const r = classifyWord('sub dir/*.txt', setup(), '/ram')
    if (!(r instanceof PathSpec)) throw new Error('expected PathSpec')
    expect(r.pattern).toBe('*.txt')
    expect(r.directory).toBe('/ram/sub dir/')
  })

  // The quoted twin of the words above: `'* *.json'` reaches the classifier
  // with both stars under their marks, so it holds no glob character and
  // stays the text it was typed as.
  it.each(['* *.json', 'x=*', '.*'])(
    'a quoted glob stays text whatever stands beside it: %s',
    (word) => {
      const marked = markGlobs(word)
      expect(classifyWord(marked, setup(), '/ram')).toBe(marked)
    },
  )
})

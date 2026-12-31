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

import { EvaluationContext } from '../evaluation.ts'
import { varsFromEnv } from '../session/session.ts'
import { describe, expect, it } from 'vitest'
import { getCaseItems } from '../../shell/helpers.ts'
import { fnmatch } from '../../utils/fnmatch.ts'
import { SessionState } from '../session/session.ts'
import type { ExecuteFn } from './types.ts'
import { escapeGlob } from '../../utils/glob_walk.ts'
import { expandPattern } from './pattern.ts'
import type { TSNodeLike } from '../../shell/types.ts'
import { parse } from '../../shell/parse/parse.ts'

const failExec: ExecuteFn = () =>
  Promise.reject(new Error('pattern expansion must not run commands here'))

async function expand(snippet: string, env: Record<string, string> = {}): Promise<string> {
  const root = parse(`case x in ${snippet}) :;; esac`) as unknown as TSNodeLike
  const caseNode = root.children[0]
  if (caseNode === undefined) throw new Error('no case statement parsed')
  const [item] = getCaseItems(caseNode)
  const patterns = item?.[0] ?? []
  expect(patterns).toHaveLength(1)
  const pattern = patterns[0]
  if (pattern === undefined) throw new Error('no pattern parsed')
  const session = new SessionState({ sessionId: 'test', vars: varsFromEnv(env) })
  return expandPattern(pattern, new EvaluationContext(session), failExec)
}

describe('escapeGlob', () => {
  it('matches itself and nothing else', () => {
    expect(fnmatch('a*b', escapeGlob('a*b'))).toBe(true)
    expect(fnmatch('aXb', escapeGlob('a*b'))).toBe(false)
    expect(fnmatch('[^a]', escapeGlob('[^a]'))).toBe(true)
    expect(fnmatch('b', escapeGlob('[^a]'))).toBe(false)
  })
})

describe('expandPattern', () => {
  it('keeps a single-quoted pattern literal', async () => {
    expect(await expand("'*'")).toBe(escapeGlob('*'))
  })

  it('keeps a double-quoted pattern literal', async () => {
    expect(await expand('"*"')).toBe(escapeGlob('*'))
  })

  it('keeps globs live in an unquoted word', async () => {
    expect(await expand('*')).toBe('*')
  })

  it('escapes the value of a quoted expansion', async () => {
    expect(await expand('"$x"', { x: '*' })).toBe(escapeGlob('*'))
  })

  it('keeps an unquoted expansion a live pattern', async () => {
    expect(await expand('$x', { x: '*' })).toBe('*')
  })

  it('honours backslash escapes in an unquoted word', async () => {
    expect(await expand('a\\*b')).toBe(escapeGlob('a*b'))
    expect(await expand('\\?')).toBe(escapeGlob('?'))
  })

  it('decodes then escapes an ANSI-C pattern', async () => {
    expect(await expand("$'a\\t*'")).toBe(`a\t${escapeGlob('*')}`)
  })

  it('treats a translated string pattern as literal', async () => {
    expect(await expand('$"a?"')).toBe(escapeGlob('a?'))
  })

  it('mixes literal and live segments in a concatenation', async () => {
    expect(await expand("'a'*")).toBe('a*')
    expect(await expand('\'*\'"?"')).toBe(escapeGlob('*?'))
  })

  it('expands a leading tilde in an unquoted pattern', async () => {
    expect(await expand('~/x', { HOME: '/home/u' })).toBe('/home/u/x')
  })

  it('expands a pattern of many pieces whole', async () => {
    expect(await expand('x\\a'.repeat(70000) + '""')).toBe('xa'.repeat(70000))
  })

  it('keeps an escaped tilde literal', async () => {
    expect(await expand('\\~', { HOME: '/home/u' })).toBe('~')
  })

  it('reads a backslash in the value of an expansion as a quote', async () => {
    expect(await expand('$x', { x: '\\*x*' })).toBe(`${escapeGlob('*')}x*`)
    expect(await expand('$x', { x: '[a\\-c]' })).toBe(`[a${escapeGlob('-')}c]`)
    expect(await expand('$x', { x: 'a\\' })).toBe('a\\')
    expect(await expand('"$x"', { x: '\\*' })).toBe(escapeGlob('\\*'))
  })
})

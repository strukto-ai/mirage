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
import { FlagView } from '../../../spec/flag_view.ts'
import type { FlagValue } from '../../../spec/types.ts'
import { specOf } from '../../../spec/builtins.ts'
import { SPECS, parseCommand } from '../../../spec/index.ts'
import { parseToKwargs } from '../../../spec/parser.ts'
import { parseFlags, updateMode } from './flags.ts'
import type { CpFlags } from './types.ts'

// Flag bags reach parseFlags through a spec-bound view, the way the
// builder and the crossmount relay build it.
function view(bag: Record<string, FlagValue>): FlagView {
  return new FlagView(bag, specOf('cp'))
}

describe('parseFlags', () => {
  it('rejects conflicting and invalid combinations', () => {
    expect(() => parseFlags(view({ backup: true, update: 'none-fail' }))).toThrow(
      'mutually exclusive',
    )
  })

  // `n` is a prefix of `none` and of `none-fail`, which are two values, so
  // 9.7 refuses it rather than reading it as `none`.
  it.each(['n', 'no', 'non'])('refuses the --update prefix %s as ambiguous', (value) => {
    expect(() => parseFlags(view({ update: value }))).toThrow(
      `ambiguous argument '${value}' for '--update'`,
    )
  })

  it('resolves the GNU update and backup grammars', () => {
    expect(parseFlags(view({})).update).toBeNull()
    expect(parseFlags(view({ backup: 't' })).backup).toBe('numbered')
    expect(parseFlags(view({ backup: 'nil' })).backup).toBe('existing')
  })
})

// Both of cp's argument clauses name the refused word through gnulib's
// quote(), so a byte outside 0x20-0x7e comes back escaped rather than
// interpolated raw. Every row measured against GNU coreutils 9.4 under
// `LC_ALL=C` with a raw `bytes` argv (`cp --update=<w>`,
// `cp --backup=<w>`). Mirrors test_cp.py.
describe('cp quotes the word its argument clauses name', () => {
  const words: [string, string][] = [
    ['xé', 'x\\303\\251'],
    ['x\r', 'x\\r'],
    ['x\x01', 'x\\001'],
    ['x\x7f', 'x\\177'],
    ["x'", "x\\'"],
    ['x\\', 'x\\\\'],
  ]

  describe.each([
    ['update', '--update'],
    ['backup', 'backup type'],
  ])('in the --%s clause', (flag, clause) => {
    it.each(words)('escapes %j', (value, escaped) => {
      let message = ''
      try {
        parseFlags(view({ [flag]: value }))
      } catch (error) {
        message = error instanceof Error ? error.message : String(error)
      }
      expect(message.startsWith(`cp: invalid argument '${escaped}' for '${clause}'\n`)).toBe(true)
    })
  })
})

// Measured against GNU coreutils 9.7 on debian:stable-slim, LC_ALL=C.
describe('--update candidates', () => {
  it.each([
    ['cp', 'older', 'older'],
    ['cp', 'a', 'all'],
    ['cp', 'o', 'older'],
    ['cp', 'old', 'older'],
    ['mv', 'all', 'all'],
    ['mv', 'older', 'older'],
    ['mv', 'a', 'all'],
    ['mv', 'al', 'all'],
    ['mv', 'o', 'older'],
    ['mv', 'old', 'older'],
    ['mv', 'none-', 'none-fail'],
  ])('%s accepts %s as %s', (command, value, mode) => {
    expect(updateMode(command, new FlagView({ update: value }, specOf(command)))).toBe(mode)
  })
})

describe('the link options', () => {
  function flagsOf(...argv: string[]): CpFlags {
    const spec = SPECS.cp
    if (spec === undefined) throw new Error('no cp spec')
    const words = [...argv, '/data/a', '/data/b']
    return parseFlags(new FlagView(parseToKwargs(parseCommand(spec, words, '/', 'cp')), spec))
  }

  // cp.c: -L, -P, -H, -d and -a each set the dereference policy, so the last
  // one wins; with none, a recursive copy copies links as links and any other
  // copy follows them. Mirrors test_cp.py.
  it.each([
    [['-R'], 'never'],
    [['-a'], 'never'],
    [['-d'], 'never'],
    [['-L', '-P'], 'never'],
    [['-P', '-L'], 'always'],
    [['-a', '-L'], 'always'],
  ] as const)('reads %j as %s', (argv, deref) => {
    expect(flagsOf(...argv).dereference).toBe(deref)
  })
})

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
import { parseCommand, parseToKwargs, type ParsedArgs } from '../../../spec/parser.ts'
import { CommandSpec } from '../../../spec/types.ts'
import { findNode, leafOptions, walk } from '../../walk.ts'
import { flag, JQ, JSON as JSON_FIELDS, REPO, TEMPLATE } from './args.ts'
import { GH } from './index.ts'

const SPEC = new CommandSpec({
  name: 'list',
  arguments: [
    REPO,
    JSON_FIELDS,
    JQ,
    TEMPLATE,
    flag({ short: '-d', long: '--draft', description: 'Filter by draft' }),
    flag({ short: '-s', long: '--stale' }),
    flag({ long: '--web' }),
  ],
})

function parse(...words: string[]): ParsedArgs {
  return parseCommand(SPEC, words, '/', 'gh')
}

describe('gh flags', () => {
  it('reads a bare flag as true', () => {
    expect(parse('--draft').flags).toEqual({ '--draft': true })
  })

  it('takes an attached value', () => {
    expect(parse('--draft=false').flags).toEqual({ '--draft': 'false' })
    expect(parse('--draft=true').flags).toEqual({ '--draft': 'true' })
  })

  it('never takes the next word as the value', () => {
    const parsed = parse('--draft', 'false')
    expect(parsed.flags).toEqual({ '--draft': true })
    expect(parsed.args.map(([word]) => word)).toEqual(['false'])
  })

  it('still clusters shorts', () => {
    expect(parse('-ds').flags).toEqual({ '--draft': true, '--stale': true })
  })

  it('needs no short', () => {
    expect(flag({ long: '--web' }).names).toEqual(['--web'])
    expect(parse('--web').flags).toEqual({ '--web': true })
  })

  it('carries the help line and the value name', () => {
    const built = flag({
      short: '-d',
      long: '--draft',
      description: 'Filter by draft',
      metavar: 'bool',
    })
    expect(built.names).toEqual(['-d', '--draft'])
    expect(built.help).toBe('Filter by draft')
    expect(built.metavar).toBe('bool')
  })

  it('gives the shared options a value', () => {
    expect(parse('-R', 'o/r', '--json', 'a,b', '-q', '.x', '-t', '{{.}}').flags).toEqual({
      '--repo': 'o/r',
      '--json': ['a,b'],
      '--jq': '.x',
      '--template': '{{.}}',
    })
  })

  it('distinguishes JSON field discovery from explicit lists', () => {
    expect(parse('--json').flags).toEqual({ '--json': true })
    expect(parse('--json=').flags).toEqual({ '--json': [''] })
    expect(parse('--json', 'title', '--json', 'number').flags).toEqual({
      '--json': ['title', 'number'],
    })
  })

  it('shows the artifact repo option and accepts it before or after the verb', () => {
    const help = walk('gh', GH.spec, ['pr-artifact', '--help'], '/')
    expect(new TextDecoder().decode(help.output)).toContain('-R, --repo [HOST/]OWNER/REPO')
    for (const words of [
      ['-R', 'o/r', 'ls'],
      ['list', '--repo', 'o/r'],
    ]) {
      const result = walk('gh', GH.spec, ['pr-artifact', ...words, '14'], '/')
      expect(result.path).toEqual(['pr-artifact', 'list'])
      expect(leafOptions(GH, result, '/')).toEqual([{ name: '--repo', values: ['o/r'] }])
    }
  })

  it('resolves the artifact listing alias and marks only the writes', () => {
    expect(findNode(GH.spec, ['pr-artifact', 'ls'])?.path).toEqual(['pr-artifact', 'list'])
    for (const verb of ['list', 'view', 'publish', 'edit', 'delete']) {
      expect(GH.handlers[`pr-artifact ${verb}`]?.write).toBe(
        ['publish', 'edit', 'delete'].includes(verb),
      )
    }
  })

  it('keeps the names on artifact sources and attachments', () => {
    const publish = findNode(GH.spec, ['pr-artifact', 'publish'])
    if (publish === null) throw new Error('expected the publish command')
    const words = ['5', 'report.md#Test report', 'chart.html']
    const files = ['a,b.png#Before', 'sample.mp4'] as const
    const parsed = parseCommand(
      publish.node,
      [...words, '--attach', files[0], '--commit', '', '--attach', files[1]],
      '/',
      'gh',
    )
    expect(parsed.args).toEqual(words.map((word) => [word, 'str']))
    expect(parseToKwargs(parsed)).toEqual({ attach: files, commit: '' })
  })
})

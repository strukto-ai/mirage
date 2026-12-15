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
import '../../clis/airtable.ts'
import '../../clis/ast_grep.ts'
import '../../clis/discord.ts'
import '../../clis/gh.ts'
import '../../clis/git.ts'
import '../../clis/gws.ts'
import '../../clis/hf.ts'
import '../../clis/himalaya.ts'
import '../../clis/hubspot.ts'
import '../../clis/linear.ts'
import '../../clis/ntn.ts'
import '../../clis/office.ts'
import '../../clis/pdf.ts'
import '../../clis/search.ts'
import '../../clis/slack.ts'
import '../../clis/trello.ts'
import '../../clis/tvly.ts'
import { flagLeaf, jsonLeaf } from '../../commands/cli/source.ts'
import { cliSpecFor, knownCliNames } from '../../commands/cli/specs.ts'
import { CLI, CLIHandler } from '../../commands/cli/types.ts'
import { Argument, CommandSpec, type CommandSpecInit } from '../../commands/spec/types.ts'
import { ScriptSource } from '../../runtime/types.ts'
import type { JsonValue } from '../../types.ts'
import { entryOf, expressible, keysOf, leaves, noteOf } from './entry.ts'

const QUERY: Record<string, JsonValue> = {
  type: 'object',
  properties: {
    database_id: { type: 'string', description: 'The database ID.' },
    filter_properties: {
      type: 'array',
      items: { type: 'string' },
      description: 'A list of page property value IDs associated with the database.',
    },
    sorts: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          property: { type: 'string' },
          direction: { enum: ['ascending', 'descending'] },
        },
      },
    },
    filter: { type: 'object', description: 'When supplied, limits which pages are returned.' },
    page_size: { type: 'integer', default: 100 },
    archived: { type: 'boolean' },
  },
  required: ['database_id'],
}

describe('entryOf', () => {
  it('writes a flag leaf as one complete line with its notes and keys', () => {
    const [spec] = flagLeaf('query', 'Query a database.\nMore text.', QUERY)
    expect(entryOf(['notion', 'query'], spec)).toBe(
      'notion query --database-id str ' +
        '[--filter-properties str (repeat: --filter-properties a --filter-properties b)] ' +
        '[--no-filter-properties] [--sorts json] [--filter json] [--page-size int=100] ' +
        '[--[no-]archived]\n' +
        '  Query a database. --filter-properties: A list of page property value IDs associated ' +
        'with the database. --no-filter-properties: set --filter-properties to an empty list. ' +
        '--filter: When supplied, limits which pages are returned.\n' +
        '  --sorts [{property, direction: ascending|descending}] · --filter any JSON object',
    )
  })

  it('gives each value its type and only a real default', () => {
    const schema = {
      type: 'object',
      properties: {
        order: { type: 'string', enum: ['asc', 'desc'] },
        ratio: { type: 'number' },
        q: { type: 'string', default: null },
        tags: { type: 'array', items: { type: 'string' }, default: [] },
        n: { type: 'integer', default: 5 },
        body: { anyOf: [{ type: 'object', properties: { a: {} } }, { type: 'null' }] },
      },
    }
    const [spec] = flagLeaf('run', '', schema)
    expect(entryOf(['tool', 'run'], spec)).toBe(
      'tool run [--order asc|desc] [--ratio num] [--q str] ' +
        '[--tags str (repeat: --tags a --tags b)] [--no-tags] [--n int=5] [--body json]\n' +
        '  --no-tags: set --tags to an empty list.\n' +
        '  --body {a}',
    )
  })

  it('shows the two spellings of a required list or boolean as one choice', () => {
    const schema = {
      type: 'object',
      properties: {
        labels: { type: 'array', items: { type: 'string' } },
        urgent: { type: 'boolean' },
      },
      required: ['labels', 'urgent'],
    }
    const [spec] = flagLeaf('tag', '', schema)
    expect(entryOf(['tool', 'tag'], spec)).toBe(
      'tool tag (--labels str (repeat: --labels a --labels b) | --no-labels) --[no-]urgent\n' +
        '  --no-labels: set --labels to an empty list.',
    )
  })

  it('shows the choices of a number with choices', () => {
    const spec = new CommandSpec({
      name: 'run',
      arguments: [new Argument('--level', { type: 'int', choices: ['1', '2'] })],
    })
    expect(entryOf(['tool', 'run'], spec)).toBe('tool run [--level 1|2]')
  })

  it('gives a required boolean no brackets', () => {
    const schema = {
      type: 'object',
      properties: { force: { type: 'boolean' } },
      required: ['force'],
    }
    const [spec] = flagLeaf('push', '', schema)
    expect(entryOf(['git', 'push'], spec)).toBe('git push --[no-]force')
  })

  it('names the keys of a JSON-mode argument', () => {
    const schema = { type: 'object', properties: { q: {}, n: {} } }
    const spec = jsonLeaf('search', 'Search.', schema, 'the arguments as one object')
    expect(entryOf(['tool', 'search'], spec)).toBe(
      'tool search [JSON]\n  Search. JSON: the arguments as one object.\n  JSON {q, n}',
    )
  })

  it('gives no keys for a schema cut short', () => {
    const [spec] = flagLeaf('query', '', QUERY, 10)
    const entry = entryOf(['notion', 'query'], spec)
    expect(entry).toContain('--sorts json')
    expect(entry).not.toContain('\n  --sorts')
  })

  it('keeps JSON option usage when the schema is incomplete or not a mapping', () => {
    for (const body of ['{', '[]']) {
      const spec = new CommandSpec({
        name: 'query',
        arguments: [new Argument('--filter', { metavar: 'JSON' })],
        epilog: 'JSON options (schema):\n' + body,
      })
      expect(entryOf(['tool', 'query'], spec)).toBe('tool query [--filter json]')
    }
  })

  it('keeps a path option and a default alongside the authored flag note', () => {
    const spec = new CommandSpec({
      name: 'save',
      arguments: [
        new Argument('--output', { type: 'path', required: true }),
        new Argument('--sync', { action: 'store_true', help: 'Flush to disk (default: true)' }),
      ],
    })
    expect(entryOf(['tool', 'save'], spec)).toBe(
      'tool save --output path [--sync]\n  --sync: Flush to disk (default: true).',
    )
  })

  it('names a positional with an empty metavar after itself', () => {
    const spec = new CommandSpec({
      name: 'get',
      arguments: [new Argument('text', { nargs: '*', metavar: '' })],
    })
    expect(entryOf(['linear', 'get'], spec)).toBe('linear get [TEXT...]')
  })

  it('keeps a multi-line description on one line', () => {
    const spec = new CommandSpec({
      name: 'sync',
      description: 'Sync files.\nRuns nightly.',
      arguments: [new Argument('--dir', { help: 'The folder\nto sync.' })],
    })
    expect(entryOf(['tool', 'sync'], spec)).toBe(
      'tool sync [--dir str]\n  Sync files. Runs nightly. --dir: The folder to sync.',
    )
  })

  it('keeps a default in words in the note', () => {
    const spec = new CommandSpec({
      name: 'read',
      arguments: [new Argument('-l', { help: 'Last page (default: the last)' })],
    })
    expect(entryOf(['pdf', 'read'], spec)).toBe(
      'pdf read [-l str]\n  -l: Last page (default: the last).',
    )
  })
})

describe('entryOf edges', () => {
  it('keeps a value-taking --no- option in its own slot', () => {
    const spec = new CommandSpec({
      name: 'run',
      arguments: [new Argument('--cache', { action: 'store_true' }), new Argument('--no-cache')],
    })
    expect(entryOf(['tool', 'run'], spec)).toBe('tool run [--cache] [--no-cache str]')
  })

  it('shows the choices of a positional', () => {
    const spec = new CommandSpec({
      name: 'run',
      arguments: [new Argument('mode', { nargs: '?', choices: ['fast', 'safe'] })],
    })
    expect(entryOf(['tool', 'run'], spec)).toBe('tool run [fast|safe]')
  })

  it('keeps a boolean default of true in the note', () => {
    const schema = {
      type: 'object',
      properties: {
        on: { type: 'boolean', default: true },
        off: { type: 'boolean', default: false },
      },
    }
    const [spec] = flagLeaf('run', '', schema)
    expect(entryOf(['tool', 'run'], spec)).toBe(
      'tool run [--[no-]on] [--[no-]off]\n  --on: (default: true).',
    )
  })

  it('shows an argument default as the help page shows it', () => {
    const spec = new CommandSpec({
      name: 'read',
      arguments: [
        new Argument('--limit', { type: 'int', default: '5' }),
        new Argument('-l', { default: 'the last' }),
      ],
    })
    expect(entryOf(['pdf', 'read'], spec)).toBe(
      'pdf read [--limit int=5] [-l str]\n  -l: (default: the last).',
    )
  })
})

describe('noteOf', () => {
  it('keeps link text and cuts at a word', () => {
    expect(noteOf('See [the docs](https://x.test/a) here. More.', new Set())).toBe(
      'See the docs here.',
    )
    const note = noteOf('Word '.repeat(30), new Set()) ?? ''
    expect(note.endsWith('Word…')).toBe(true)
    expect(Array.from(note).length).toBeLessThanOrEqual(101)
  })

  it('reads past an abbreviation', () => {
    expect(noteOf('Element type (e.g. paragraph). More.', new Set())).toBe(
      'Element type (e.g. paragraph).',
    )
  })

  it('drops a note that only restates its flag', () => {
    expect(noteOf('The database ID.', new Set(['database']))).toBeNull()
  })
})

describe('keysOf', () => {
  it('does not advertise one set of keys for a list of alternative shapes', () => {
    const items = { oneOf: [{ properties: { id: {} } }, { properties: { name: {} } }] }
    expect(keysOf({ type: 'array', items })).toBeNull()
  })

  it('reads objects, arrays and enums', () => {
    expect(keysOf({ type: 'object' })).toBe('any JSON object')
    expect(keysOf({ type: 'array', items: { type: 'object' } })).toBe('[any JSON object]')
    expect(keysOf({ type: 'string' })).toBeNull()
  })
})

function cli(spec: CommandSpec): CLI {
  const handlers: Record<string, CLIHandler> = {}
  for (const [path] of leaves(spec)) handlers[path.join(' ')] = new CLIHandler({ fn: () => null })
  return new CLI({ spec, handlers })
}

function leaf(args: Argument[], fields: Partial<CommandSpecInit> = {}): CommandSpec {
  return new CommandSpec({
    name: 'tool',
    subcommands: [new CommandSpec({ name: 'run', arguments: args, ...fields })],
  })
}

describe('expressible', () => {
  it.each([
    new CommandSpec({
      name: 'tool',
      arguments: [new Argument('--token')],
      subcommands: [new CommandSpec({ name: 'run' })],
    }),
    leaf([new Argument('-v', { action: 'count' })]),
    leaf([new Argument('--token', { env: 'TOKEN' })]),
    leaf([new Argument('-n', { numericShorthand: true })]),
    leaf([new Argument('-k', { shortValue: false })]),
    leaf([new Argument('--color', { nargs: '?', attachedOnly: true })]),
    leaf([new Argument('--pair', { nargs: 2 })]),
    leaf([new Argument('FILE', { nargs: '+' })]),
    leaf([new Argument('FILE', { providedBy: ['--file'] })]),
    leaf([new Argument('--x', { nargs: '?' })]),
    leaf([new Argument('--x'), new Argument('FILE', { nargs: '*', textWhen: ['--x'] })]),
    leaf([], { oldOptionStyle: true }),
    leaf([new Argument('-C', { type: 'path' })], { operandBase: '-C' }),
    leaf([], { ignoreTokens: new Set(['--']) }),
    leaf([new Argument('--mode', { choices: ['a|b', 'c'] })]),
    leaf([new Argument('MODE', { nargs: '?', choices: ['a b', 'c'] })]),
    leaf([new Argument('MODE', { choices: [''] })]),
  ])('refuses a CLI its lines cannot state exactly (%#)', (spec) => {
    expect(expressible(cli(spec))).toBe(false)
  })

  it('accepts a flag-mode CLI', () => {
    const [spec] = flagLeaf('query', '', QUERY)
    expect(expressible(cli(new CommandSpec({ name: 'notion', subcommands: [spec] })))).toBe(true)
  })

  it('refuses a script that owns its arguments', () => {
    const owner = new CLI({
      spec: new CommandSpec({ name: 'pager' }),
      script: new ScriptSource('1'),
    })
    expect(expressible(owner)).toBe(false)
  })
})

it('states one line per subcommand for these built-in CLIs', () => {
  expect(
    knownCliNames()
      .filter((name) => expressible(cliSpecFor(name)))
      .sort(),
  ).toEqual([
    'airtable',
    'discord',
    'gws',
    'hubspot',
    'linear',
    'officecli',
    'pdfinfo',
    'pdftotext',
    'search',
    'slack',
    'trello',
  ])
})

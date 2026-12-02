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
import { NOOPAccessor } from '../../accessor/base.ts'
import { ScriptSource } from '../../runtime/types.ts'
import { Argument, CommandSpec } from '../spec/types.ts'
import {
  CLI,
  CLIHandler,
  type CLIVerbFn,
  flatCommands,
  GroupedCommand,
  OptionalCommandRoot,
} from './types.ts'

const verb: CLIVerbFn = () => null
const configModel = (input: Record<string, unknown>) => input

describe('clap node shapes', () => {
  // An optional-verb root carries groups as any grouped node does, and each
  // class freezes itself only once its own fields are set, so neither the
  // subclass nor the group lists it copies stay open.
  it('freezes a grouped node, an optional-verb root and the groups each copies', () => {
    const groups = [['--json']]
    const root = new OptionalCommandRoot({ name: 'mail', groups, emptyOperands: ['IDS'] })
    groups[0]?.push('--plain')
    expect(root).toBeInstanceOf(GroupedCommand)
    expect(root.groups).toEqual([['--json']])
    expect(root.emptyOperands).toEqual(['IDS'])
    expect(Object.isFrozen(root)).toBe(true)
    expect(Object.isFrozen(root.groups[0])).toBe(true)
    const leaf = new GroupedCommand({ name: 'run', requiredGroup: ['--pattern'] })
    expect(Object.isFrozen(leaf)).toBe(true)
    expect([leaf.groups, leaf.emptyOperands]).toEqual([[], []])
  })
})

describe('CLI registration', () => {
  it('lets a flag make a read-only leaf write', () => {
    const handler = new CLIHandler({ writeWhen: ['--seen'] })
    expect(handler.writes(['--page'])).toBe(false)
    expect(handler.writes(['--page', '--seen'])).toBe(true)
    expect(new CLIHandler({ write: true }).writes([])).toBe(true)
  })

  it('freezes registrations and copies their handler mappings', () => {
    const handlers: Record<string, CLIHandler> = { '': new CLIHandler({ fn: verb }) }
    const cli = new CLI({ spec: new CommandSpec({ name: 'tool' }), handlers })
    delete handlers['']
    expect(cli.handlers['']?.fn).toBe(verb)
    expect(Object.isFrozen(cli.handlers)).toBe(true)
    expect(Object.isFrozen(cli.handlers[''])).toBe(true)
  })

  it('rejects missing handlers and handlers attached to groups or unknown paths', () => {
    expect(() => new CLI({ spec: new CommandSpec({ name: 'hello' }) })).toThrow(/missing handlers/)
    const spec = new CommandSpec({ name: 'hello', subcommands: [new CommandSpec({ name: 'run' })] })
    expect(
      () =>
        new CLI({
          spec,
          handlers: { run: new CLIHandler({ fn: verb }), '': new CLIHandler({ fn: verb }) },
        }),
    ).toThrow(/do not name leaves/)
    expect(
      () =>
        new CLI({ spec: new CommandSpec({ name: 'hello' }), handlers: { '': new CLIHandler() } }),
    ).toThrow(/needs a handler fn/)
  })

  it.each(['', 'gmail send', 'gmail\tsend', 'gmail\n'])('rejects invalid root name %j', (name) => {
    expect(
      () =>
        new CLI({
          spec: new CommandSpec({ name }),
          handlers: { '': new CLIHandler({ fn: verb }) },
        }),
    ).toThrow(/single non-empty word/)
  })

  it('rejects duplicate names and aliases, including a repeated alias', () => {
    for (const aliases of [['send'], ['co', 'co']]) {
      const spec = new CommandSpec({
        name: 'tool',
        subcommands: [new CommandSpec({ name: 'send', aliases })],
      })
      expect(() => new CLI({ spec, handlers: { send: new CLIHandler({ fn: verb }) } })).toThrow(
        /duplicate subcommand/,
      )
    }
    const spec = new CommandSpec({
      name: 'tool',
      subcommands: [
        new CommandSpec({ name: 'send', aliases: ['co'] }),
        new CommandSpec({ name: 'co' }),
      ],
    })
    expect(
      () =>
        new CLI({
          spec,
          handlers: { send: new CLIHandler({ fn: verb }), co: new CLIHandler({ fn: verb }) },
        }),
    ).toThrow(/duplicate subcommand/)
  })

  it('rejects positional arguments on groups', () => {
    for (const nargs of ['?', '*'] as const) {
      const spec = new CommandSpec({
        name: 'tool',
        arguments: [new Argument('value', { nargs })],
        subcommands: [new CommandSpec({ name: 'run' })],
      })
      expect(() => new CLI({ spec, handlers: { run: new CLIHandler({ fn: verb }) } })).toThrow(
        /positional arguments belong on leaves/,
      )
    }
  })

  it('compiles every node and rejects conflicting ancestor option destinations', () => {
    const spec = new CommandSpec({
      name: 'tool',
      arguments: [new Argument('--token')],
      subcommands: [new CommandSpec({ name: 'run', arguments: [new Argument('--token')] })],
    })
    expect(() => new CLI({ spec, handlers: { run: new CLIHandler({ fn: verb }) } })).toThrow(
      /collides with subcommand/,
    )
    expect(
      () =>
        new CLI({
          spec: new CommandSpec({ name: 'tool', arguments: [new Argument([])] }),
          handlers: { '': new CLIHandler({ fn: verb }) },
        }),
    ).toThrow(/requires a name or option spelling/)
  })

  it('allows sibling options to share a destination', () => {
    const spec = new CommandSpec({
      name: 'tool',
      subcommands: ['send', 'share'].map(
        (name) => new CommandSpec({ name, arguments: [new Argument('--token')] }),
      ),
    })
    expect(
      new CLI({
        spec,
        handlers: { send: new CLIHandler({ fn: verb }), share: new CLIHandler({ fn: verb }) },
      }).spec,
    ).toBe(spec)
  })

  it('keeps script execution outside grammar and suppresses injected help for opaque argv', () => {
    const cli = new CLI({
      spec: new CommandSpec({ name: 'pager' }),
      script: new ScriptSource('1'),
      machine: 'in_process',
    })
    expect(cli.spec.addHelp).toBe(false)
    expect(cli.machine).toBe('in_process')
    expect(cli.handlers['']?.fn).toBeNull()
  })

  it('rejects an MCP tree or an accessor beside a script, and an alias of two words', () => {
    const spec = new CommandSpec({ name: 'pager' })
    const script = new ScriptSource('1')
    expect(() => new CLI({ spec, script, mcp: { title: 'Issues', tools: [] } })).toThrow(
      /an MCP tree takes no script/,
    )
    expect(() => new CLI({ spec, script, accessor: () => new NOOPAccessor() })).toThrow(
      /cannot declare accessor/,
    )
    expect(
      () =>
        new CLI({
          spec: new CommandSpec({
            name: 'tool',
            subcommands: [new CommandSpec({ name: 'checkout', aliases: ['c o'] })],
          }),
          handlers: { checkout: new CLIHandler({ fn: verb }) },
        }),
    ).toThrow(/alias 'c o'/)
  })

  it('rejects incompatible script execution settings', () => {
    const spec = new CommandSpec({ name: 'pager' })
    const script = new ScriptSource('1')
    expect(() => new CLI({ spec, script, configModel })).toThrow(/configModel/)
    expect(() => new CLI({ spec, script, handlers: { '': new CLIHandler({ fn: verb }) } })).toThrow(
      /fn or script, not both/,
    )
    const handlers = { '': new CLIHandler({ fn: verb }) }
    expect(new CLI({ spec, handlers }).machine).toBe('in_process')
    expect(() => new CLI({ spec, machine: 'host', handlers })).toThrow(/runs on in_process only/)
    expect(() => new CLI({ spec, runtime: 'monty', handlers })).toThrow(/it takes script/)
    expect(() => new CLI({ spec, script, machine: 'docker' })).toThrow(
      /a script runs on in_process, host/,
    )
    expect(() => new CLI({ spec, script, machine: 'worker' })).toThrow(
      /a script runs on in_process, host/,
    )
    expect(() => new CLI({ spec, script, machine: 'host', runtime: 'monty' })).toThrow(
      /a host runs its own programs/,
    )
    expect(new CLI({ spec, script, runtime: 'quickjs' }).runtime).toBe('quickjs')
    expect(
      () =>
        new CLI({
          spec: new CommandSpec({ name: 'pager', subcommands: [new CommandSpec({ name: 'run' })] }),
          script,
        }),
    ).toThrow(/serves the whole program/)
  })
})

describe('a flat CLI', () => {
  it('roots a command at each subcommand and alias', () => {
    const cli = new CLI({
      spec: new CommandSpec({
        name: 'tool',
        subcommands: [
          new CommandSpec({ name: 'run', aliases: ['r'] }),
          new CommandSpec({ name: 'db', subcommands: [new CommandSpec({ name: 'up' })] }),
        ],
      }),
      handlers: { run: new CLIHandler({ fn: verb }), 'db up': new CLIHandler({ fn: verb }) },
      flat: true,
    })
    const commands = flatCommands(cli)
    expect([...commands.keys()].sort()).toEqual(['db', 'r', 'run'])
    expect(commands.get('r')).toBe(commands.get('run'))
    expect(commands.get('run')?.spec.name).toBe('run')
    expect(Object.keys(commands.get('run')?.handlers ?? {})).toEqual([''])
    expect(Object.keys(commands.get('db')?.handlers ?? {})).toEqual(['up'])
    expect(commands.get('run')?.flat).toBe(false)
  })

  it('needs subcommands', () => {
    expect(
      () =>
        new CLI({
          spec: new CommandSpec({ name: 'tool' }),
          handlers: { '': new CLIHandler({ fn: verb }) },
          flat: true,
        }),
    ).toThrow(/only subcommands can be flat/)
  })

  it('takes no arguments of its own', () => {
    expect(
      () =>
        new CLI({
          spec: new CommandSpec({
            name: 'tool',
            arguments: [new Argument('target')],
            subcommands: [new CommandSpec({ name: 'run' })],
          }),
          handlers: { run: new CLIHandler({ fn: verb }) },
          flat: true,
        }),
    ).toThrow(/would be unreachable/)
  })
})

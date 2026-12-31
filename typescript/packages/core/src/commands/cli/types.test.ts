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
import { ConfigClient } from '../../core/api/base.ts'
import { ScriptSource } from '../../runtime/types.ts'
import { Argument, CommandSpec } from '../spec/types.ts'
import { CLI, CLIHandler, GroupedCommand, lazyVerb, OptionalCommandRoot } from './types.ts'
import { type CommandFn } from '../types.ts'

const verb: CommandFn = () => null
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

  it('can decide whether a command writes from an option value', () => {
    const handler = new CLIHandler({
      writeWhen: ['--force'],
      writeIf: (flags) => flags.some((flag) => flag.name === '--mode' && flag.values[0] === 'save'),
    })
    expect(handler.writes(['--mode'])).toBe(false)
    expect(handler.writes([{ name: '--mode', values: ['show'] }])).toBe(false)
    expect(handler.writes([{ name: '--mode', values: ['save'] }])).toBe(true)
    expect(handler.writes([{ name: '--force', values: [] }])).toBe(true)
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

  it('requires a machine and exclusive ownership for a program', () => {
    const spec = new CommandSpec({ name: 'reports' })
    for (const machine of ['in_process', 'host', '']) {
      expect(() => new CLI({ spec, program: 'reports', machine })).toThrow('needs a named machine')
    }
    const given = { spec, program: 'reports', machine: 'box' }
    expect(() => new CLI({ ...given, program: '' })).toThrow('needs an executable')
    expect(() => new CLI({ ...given, script: new ScriptSource('pass') })).toThrow(
      'serves the whole CLI',
    )
    expect(() => new CLI({ ...given, handlers: { '': new CLIHandler({ fn: verb }) } })).toThrow(
      'serves the whole CLI',
    )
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

  it('rejects an MCP tree or a client beside a script, and an alias of two words', () => {
    const spec = new CommandSpec({ name: 'pager' })
    const script = new ScriptSource('1')
    expect(() => new CLI({ spec, script, source: { title: 'Issues', tools: [] } })).toThrow(
      /a structured source takes no script or functions/,
    )
    expect(() => new CLI({ spec, script, client: () => new ConfigClient() })).toThrow(
      /cannot declare client/,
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

describe('lazyVerb', () => {
  const ctx = (signal?: AbortSignal) => ({
    stdin: null,
    flags: {},
    cwd: { virtual: '/', rawPath: '/', resolved: '/' } as never,
    ...(signal === undefined ? {} : { signal }),
  })

  it('defers loading until execution and caches the resolved verb for warm calls', async () => {
    let loads = 0
    let runs = 0
    const fn = lazyVerb(() => {
      loads += 1
      return Promise.resolve<CommandFn>(() => {
        runs += 1
        return null
      })
    })
    const handler = new CLIHandler({ fn, writeWhen: ['--save'] })
    expect(handler.writes(['--save'])).toBe(true)
    expect(handler.writes([])).toBe(false)
    expect(loads).toBe(0)
    await handler.fn?.(new ConfigClient(), [], [], ctx())
    await handler.fn?.(new ConfigClient(), [], [], ctx())
    expect([loads, runs]).toEqual([1, 2])
  })

  it('skips loading on a pre-aborted call and does not reject warm calls by itself', async () => {
    let loads = 0
    let runs = 0
    const fn = lazyVerb(() => {
      loads += 1
      return Promise.resolve<CommandFn>(() => {
        runs += 1
        return null
      })
    })
    const aborted = new AbortController()
    aborted.abort(new Error('cancelled'))
    await expect(fn(new ConfigClient(), [], [], ctx(aborted.signal))).rejects.toMatchObject({
      name: 'AbortError',
    })
    expect([loads, runs]).toEqual([0, 0])
    await fn(new ConfigClient(), [], [], ctx())
    await fn(new ConfigClient(), [], [], ctx(aborted.signal))
    expect([loads, runs]).toEqual([1, 2])
  })

  it('releases an aborted waiter without running the verb and lets another caller succeed', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let loads = 0
    let runs = 0
    const fn = lazyVerb(async () => {
      loads += 1
      await gate
      return () => {
        runs += 1
        return null
      }
    })
    const controller = new AbortController()
    const first = fn(new ConfigClient(), [], [], ctx(controller.signal))
    const second = fn(new ConfigClient(), [], [], ctx())
    controller.abort()
    await expect(first).rejects.toMatchObject({ name: 'AbortError' })
    release()
    await second
    expect([loads, runs]).toEqual([2, 1])
  })

  it('retries loading after a rejection', async () => {
    let attempts = 0
    const fn = lazyVerb(() => {
      attempts += 1
      if (attempts === 1) return Promise.reject(new Error('transient'))
      return Promise.resolve<CommandFn>(() => null)
    })
    await expect(fn(new ConfigClient(), [], [], ctx())).rejects.toThrow('transient')
    await expect(fn(new ConfigClient(), [], [], ctx())).resolves.toBeNull()
    expect(attempts).toBe(2)
  })
})

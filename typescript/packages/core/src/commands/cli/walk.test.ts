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
import { SLACK } from './builtin/slack/index.ts'
import { OFFICECLI } from './builtin/office/index.ts'
import { HUBSPOT } from './builtin/hubspot/index.ts'
import { GWS } from './builtin/gws/index.ts'
import { PathSpec } from '../../types.ts'
import { describe, expect, it } from 'vitest'
import { ScriptSource } from '../../runtime/types.ts'
import { CLI, CLIHandler } from './types.ts'
import { Argument, CommandSpec, UsageStyle } from '../spec/types.ts'
import { parseCommand } from '../spec/parser.ts'
import '../../clis/gh.ts'
import { AST_GREP } from './builtin/ast_grep/index.ts'
import { GH } from './builtin/gh/index.ts'
import { GIT } from './builtin/git/index.ts'
import { HIMALAYA } from './builtin/himalaya/index.ts'
import { LINEAR } from './builtin/linear/index.ts'
import { NTN } from './builtin/ntn/index.ts'
import { TVLY } from './builtin/tvly/index.ts'
import { cliSpecFor } from './specs.ts'
import {
  envNames,
  findChild,
  findNode,
  invokedEnvNames,
  leafOptions,
  leafParse,
  nodeHelp,
  ownsArgv,
  parseLeaf,
  suppliedEnvNames,
  walk,
} from './walk.ts'

const DEC = new TextDecoder()

function text(output: Uint8Array): string {
  return DEC.decode(output)
}

function tree(): CommandSpec {
  return new CommandSpec({
    name: 'gws',
    description: 'Google Workspace',
    arguments: [
      new Argument(['-C', '--cwd'], { help: 'run as if started there' }),
      new Argument(['-v', '--verbose'], { action: 'count' }),
    ],
    subcommands: [
      new CommandSpec({
        name: 'gmail',
        description: 'Gmail messages',
        arguments: [
          new Argument('--account', { default: 'primary', choices: ['primary', 'work'] }),
        ],
        subcommands: [new CommandSpec({ name: 'send' }), new CommandSpec({ name: 'list' })],
      }),
      new CommandSpec({
        name: 'docs',
        description: 'Google Docs',
        subcommands: [new CommandSpec({ name: 'cat' })],
      }),
    ],
  })
}

describe('walk', () => {
  it('resolves a leaf and keeps its argv', () => {
    const result = walk('gws', tree(), ['gmail', 'send', '-t', 'a@x.com', 'hi'])
    expect(result.leaf?.name).toBe('send')
    expect(result.path).toEqual(['gmail', 'send'])
    expect(result.argv).toEqual(['-t', 'a@x.com', 'hi'])
    expect(result.exitCode).toBe(0)
  })

  it('collects group options per level', () => {
    const result = walk('gws', tree(), [
      '-C',
      '/tmp',
      '-vv',
      'gmail',
      '--account=work',
      'send',
      'x',
    ])
    expect(result.leaf).not.toBeNull()
    expect(result.groupFlags).toEqual({ '--cwd': '/tmp', '--verbose': 2, '--account': 'work' })
    expect(result.argv).toEqual(['x'])
  })

  it('lands group defaults as if typed', () => {
    const result = walk('gws', tree(), ['gmail', 'list'])
    expect(result.leaf).not.toBeNull()
    expect(result.groupFlags).toEqual({ '--account': 'primary' })
  })

  it('prints usage to stdout with exit 1 for a bare root', () => {
    const result = walk('gws', tree(), [])
    expect(result.leaf).toBeNull()
    expect(result.stream).toBe('stdout')
    expect(result.exitCode).toBe(1)
    expect(text(result.output).startsWith('usage: gws [-C CWD] [-v] [-h] {gmail,docs} ...')).toBe(
      true,
    )
    expect(text(result.output)).toContain('commands:')
  })

  it.each([
    [UsageStyle.ARGPARSE, '--help'],
    [UsageStyle.ARGPARSE, '-h'],
    [UsageStyle.COBRA, '--help'],
    [UsageStyle.COBRA, '-h'],
  ] as const)('prints the same usage for %s %s with exit 0', (usageStyle, flag) => {
    // eslint-disable-next-line @typescript-eslint/no-misused-spread -- init wants a plain field bag
    const spec = new CommandSpec({ ...tree(), usageStyle })
    const bare = walk('gws', spec, [])
    const helped = walk('gws', spec, [flag])
    expect(helped.exitCode).toBe(0)
    expect(helped.stream).toBe('stdout')
    expect(text(helped.output)).toBe(text(bare.output))
  })

  it('names the path in nested group help', () => {
    const result = walk('gws', tree(), ['gmail', '--help'])
    expect(result.exitCode).toBe(0)
    expect(
      text(result.output).startsWith(
        'usage: gws gmail [--account {primary,work}] [-h] {send,list} ...',
      ),
    ).toBe(true)
  })

  it('matches git wording for an unknown verb', () => {
    const result = walk('gws', tree(), ['bogus'])
    expect(result.stream).toBe('stderr')
    expect(result.exitCode).toBe(1)
    expect(text(result.output)).toBe("gws: 'bogus' is not a gws command. See 'gws --help'.\n")
  })

  it('names the group path for a nested unknown verb', () => {
    const result = walk('gws', tree(), ['gmail', 'bogus'])
    expect(text(result.output)).toBe(
      "gws: 'bogus' is not a gws gmail command. See 'gws gmail --help'.\n",
    )
  })

  it('renders the installed head in messages', () => {
    const result = walk('gws-work', tree(), ['bogus'])
    expect(text(result.output)).toBe(
      "gws-work: 'bogus' is not a gws-work command. See 'gws-work --help'.\n",
    )
  })

  it('exits 129 with usage for an unknown group option', () => {
    const result = walk('gws', tree(), ['--zzz', 'gmail'])
    expect(result.stream).toBe('stderr')
    expect(result.exitCode).toBe(129)
    expect(text(result.output).startsWith('unknown option: --zzz\n\nusage: gws')).toBe(true)
  })

  it("answers a clap group refusal in clap's words and exit", () => {
    // Probed against ntn 0.21.9: `ntn --bogus` is exit 2, one usage line
    // rather than git's whole help page, and a footer. The dialect is the
    // root's at every level, so a group cannot answer 129 while its own
    // leaves answer 2.
    // eslint-disable-next-line @typescript-eslint/no-misused-spread -- init wants a plain field bag
    const clap = new CommandSpec({ ...tree(), usageStyle: UsageStyle.CLAP })
    const result = walk('gws', clap, ['--zzz', 'gmail'])
    expect(result.stream).toBe('stderr')
    expect(result.exitCode).toBe(2)
    expect(text(result.output)).toBe(
      "error: unexpected argument '--zzz' found\n\n" +
        'Usage: gws [OPTIONS] <COMMAND>\n\n' +
        "For more information, try '--help'.\n",
    )
  })

  it.each([
    [['--verbose=x'], "error: unknown option '--verbose=x'\n(Did you mean --verbose?)\n"],
    [['-C'], "error: option '-C, --cwd <cwd>' argument missing\n"],
    [['extra', '--cwd'], "error: option '-C, --cwd <cwd>' argument missing\n"],
    [['extra', '-C', 'x'], 'error: too many arguments. Expected 0 arguments but got 1: extra.\n'],
    [
      ['extra', '-Cx', '--cwd=y', '-v'],
      'error: too many arguments. Expected 0 arguments but got 1: extra.\n',
    ],
    [['extra', '-Z'], "error: unknown option '-Z'\n"],
    [
      ['extra', '--', '-Z'],
      'error: too many arguments. Expected 0 arguments but got 2: extra, -Z.\n',
    ],
  ])('reads a commander group line %j whole, as commander does', (argv, stderr) => {
    // commander 15.1.0 parses a group's options before it counts the
    // operands it takes none of: a value it declares is taken, one left
    // off is its argument missing, and past `--` every word counts.
    // eslint-disable-next-line @typescript-eslint/no-misused-spread -- init wants a plain field bag
    const commander = new CommandSpec({ ...tree(), usageStyle: UsageStyle.COMMANDER })
    const result = walk('gws', commander, argv)
    expect([result.stream, result.exitCode]).toEqual(['stderr', 2])
    expect(text(result.output)).toBe(stderr)
  })

  it('names a short token the same way under clap', () => {
    // clap has one wording for long and short alike, unlike git's
    // option/switch split.
    // eslint-disable-next-line @typescript-eslint/no-misused-spread -- init wants a plain field bag
    const clap = new CommandSpec({ ...tree(), usageStyle: UsageStyle.CLAP })
    const result = walk('gws', clap, ['-Z'])
    expect(result.exitCode).toBe(2)
    expect(text(result.output).split('\n')[0]).toBe("error: unexpected argument '-Z' found")
  })

  it('answers a poppler group refusal with the help page and exit 99', () => {
    // poppler 25.03.0's readers answer any command line they refuse with
    // their help page on stderr and exit 99, a group's option as a leaf's.
    // eslint-disable-next-line @typescript-eslint/no-misused-spread -- init wants a plain field bag
    const poppler = new CommandSpec({ ...tree(), usageStyle: UsageStyle.POPPLER })
    for (const argv of [['--zzz', 'gmail'], ['--cwd']]) {
      const result = walk('gws', poppler, argv)
      expect(result.stream).toBe('stderr')
      expect(result.exitCode).toBe(99)
      expect(text(result.output)).toBe(nodeHelp('gws', poppler, poppler.usageStyle))
    }
  })

  it('exits 129 for a starved group value', () => {
    const result = walk('gws', tree(), ['--cwd'])
    expect(result.exitCode).toBe(129)
    expect(text(result.output).startsWith("error: option '--cwd' requires a value")).toBe(true)
  })

  it('refuses a value on a boolean long', () => {
    const result = walk('gws', tree(), ['--verbose=3', 'gmail', 'list'])
    expect(result.exitCode).toBe(129)
    expect(text(result.output).startsWith("error: option '--verbose' takes no value")).toBe(true)
  })

  it('exits 129 for an invalid group choice', () => {
    const result = walk('gws', tree(), ['gmail', '--account=other', 'list'])
    expect(result.exitCode).toBe(129)
    expect(text(result.output).startsWith("error: invalid argument 'other' for '--account'")).toBe(
      true,
    )
  })

  it('handles attached short values and clusters', () => {
    const result = walk('gws', tree(), ['-C/tmp', 'gmail', 'send'])
    expect(result.leaf).not.toBeNull()
    expect(result.groupFlags['--cwd']).toBe('/tmp')
    const clustered = walk('gws', tree(), ['-vvC', '/tmp', 'gmail', 'send'])
    expect(clustered.leaf).not.toBeNull()
    expect(clustered.groupFlags).toEqual({
      '--verbose': 2,
      '--cwd': '/tmp',
      '--account': 'primary',
    })
  })

  it('ends group options at --', () => {
    const result = walk('gws', tree(), ['--', 'gmail', 'send'])
    expect(result.leaf).not.toBeNull()
    expect(result.path).toEqual(['gmail', 'send'])
    const helped = walk('gws', tree(), ['--', '--help'])
    expect(helped.leaf).toBeNull()
    expect(text(helped.output)).toContain('is not a gws command')
  })

  it('lists the injected help flag in group help', () => {
    const result = walk('gws', tree(), ['--help'])
    expect(text(result.output)).toContain('-h, --help')
    expect(text(result.output)).toContain('Show this help and exit')
  })

  it('passes argv through for a leaf root', () => {
    const single = new CommandSpec({ name: 'hello' })
    const result = walk('hello', single, ['--help', '-x', 'arg'])
    expect(result.leaf).toBe(single)
    expect(result.path).toEqual([])
    expect(result.argv).toEqual(['--help', '-x', 'arg'])
  })

  it('handles an optional-value long at group level', () => {
    const spec = new CommandSpec({
      name: 'tool',
      arguments: [new Argument('--color', { nargs: '?', attachedOnly: true })],
      subcommands: [new CommandSpec({ name: 'run' })],
    })
    const attached = walk('tool', spec, ['--color=auto', 'run'])
    expect(attached.leaf).not.toBeNull()
    expect(attached.groupFlags).toEqual({ '--color': 'auto' })
    const bare = walk('tool', spec, ['--color', 'run'])
    expect(bare.leaf).not.toBeNull()
    expect(bare.groupFlags).toEqual({ '--color': true })
  })

  it('handles a multi-char short at group level', () => {
    const spec = new CommandSpec({
      name: 'tool',
      arguments: [new Argument('-name')],
      subcommands: [new CommandSpec({ name: 'run' })],
    })
    const detached = walk('tool', spec, ['-name', 'foo', 'run'])
    expect(detached.leaf).not.toBeNull()
    expect(detached.groupFlags).toEqual({ '-name': 'foo' })
    const attached = walk('tool', spec, ['-namefoo', 'run'])
    expect(attached.leaf).not.toBeNull()
    expect(attached.groupFlags).toEqual({ '-name': 'foo' })
    const starved = walk('tool', spec, ['-name'])
    expect(starved.exitCode).toBe(129)
    expect(text(starved.output).startsWith("error: option '-name' requires a value")).toBe(true)
  })

  it('exits 129 for a missing required group option', () => {
    const spec = new CommandSpec({
      name: 'tool',
      arguments: [new Argument('--token', { required: true })],
      subcommands: [new CommandSpec({ name: 'run' })],
    })
    const result = walk('tool', spec, ['run'])
    expect(result.exitCode).toBe(129)
    expect(text(result.output).startsWith("error: option '--token' is required")).toBe(true)
    const ok = walk('tool', spec, ['--token', 't', 'run'])
    expect(ok.leaf).not.toBeNull()
    expect(ok.groupFlags).toEqual({ '--token': 't' })
  })
})

describe('walk argparse/git alignment', () => {
  it('resolves an alias to its canonical verb', () => {
    const spec = new CommandSpec({
      name: 'tool',
      subcommands: [
        new CommandSpec({ name: 'checkout', aliases: ['co'], description: 'Switch branches' }),
      ],
    })
    const result = walk('tool', spec, ['co', 'x'])
    expect(result.leaf).not.toBeNull()
    expect(result.path).toEqual(['checkout'])
    expect(result.argv).toEqual(['x'])
  })

  it('renders aliases beside the canonical name', () => {
    const spec = new CommandSpec({
      name: 'tool',
      subcommands: [
        new CommandSpec({
          name: 'checkout',
          aliases: ['co', 'cout'],
          description: 'Switch branches',
        }),
      ],
    })
    const listing = walk('tool', spec, [])
    expect(text(listing.output)).toContain('  checkout (co, cout)  Switch branches')
  })

  it('expands a unique group long prefix like git', () => {
    const result = walk('gws', tree(), ['--verb', '--verb', 'gmail', 'send'])
    expect(result.leaf).not.toBeNull()
    expect(result.groupFlags['--verbose']).toBe(2)
  })

  it('refuses an ambiguous group prefix with git wording', () => {
    const spec = new CommandSpec({
      name: 'tool',
      arguments: [new Argument('--context'), new Argument('--count', { action: 'store_true' })],
      subcommands: [new CommandSpec({ name: 'run' })],
    })
    const result = walk('tool', spec, ['--co', 'run'])
    expect(result.exitCode).toBe(129)
    expect(
      text(result.output).startsWith('error: ambiguous option: co (could be --context or --count)'),
    ).toBe(true)
  })

  it('reaches the injected help through a prefix', () => {
    const full = walk('gws', tree(), ['--help'])
    const abbreviated = walk('gws', tree(), ['--hel'])
    expect(abbreviated.exitCode).toBe(0)
    expect(abbreviated.output).toEqual(full.output)
  })

  it('refuses a non-integer int-typed group value with git wording', () => {
    const spec = new CommandSpec({
      name: 'tool',
      arguments: [new Argument('--depth', { type: 'int' })],
      subcommands: [new CommandSpec({ name: 'run' })],
    })
    const bad = walk('tool', spec, ['--depth', 'x', 'run'])
    expect(bad.exitCode).toBe(129)
    expect(text(bad.output).startsWith("error: option '--depth' expects a numerical value")).toBe(
      true,
    )
    const ok = walk('tool', spec, ['--depth', '-3', 'run'])
    expect(ok.leaf).not.toBeNull()
    expect(ok.groupFlags).toEqual({ '--depth': '-3' })
  })
})

describe('walk float-typed group options', () => {
  it('refuses non-numbers with git wording', () => {
    const spec = new CommandSpec({
      name: 'tool',
      arguments: [new Argument('--ratio', { type: 'float' })],
      subcommands: [new CommandSpec({ name: 'run' })],
    })
    const bad = walk('tool', spec, ['--ratio', '5x', 'run'])
    expect(bad.exitCode).toBe(129)
    expect(text(bad.output).startsWith("error: option '--ratio' expects a numerical value")).toBe(
      true,
    )
    const ok = walk('tool', spec, ['--ratio', '2.5', 'run'])
    expect(ok.leaf).not.toBeNull()
    expect(ok.groupFlags).toEqual({ '--ratio': '2.5' })
  })
})

describe('findChild / findNode', () => {
  it('matches a subcommand by name or alias', () => {
    const spec = new CommandSpec({
      name: 'gws',
      subcommands: [new CommandSpec({ name: 'checkout', aliases: ['co'] })],
    })
    expect(findChild(spec, 'checkout')?.name).toBe('checkout')
    expect(findChild(spec, 'co')?.name).toBe('checkout')
    expect(findChild(spec, 'nope')).toBeNull()
  })

  it('returns the node and its canonical path', () => {
    const found = findNode(tree(), ['gmail', 'send'])
    expect(found?.node.name).toBe('send')
    expect(found?.path).toEqual(['gmail', 'send'])
  })

  it('is the root with no verbs and null on an unknown verb', () => {
    const spec = tree()
    expect(findNode(spec, [])).toEqual({ node: spec, path: [] })
    expect(findNode(spec, ['gmail', 'bogus'])).toBeNull()
    expect(findNode(spec, ['bogus'])).toBeNull()
  })
})

describe('a script root', () => {
  it('terminates the walk with argv verbatim', () => {
    // A script node is a terminal leaf like an fn node: the walk hands
    // back every token so the program can re-parse argv natively.
    const spec = new CommandSpec({ name: 'pager', addHelp: false })
    const result = walk('pager', spec, ['--frobnicate', 'report.txt'])
    expect(result.leaf).toBe(spec)
    expect(result.path).toEqual([])
    expect(result.argv).toEqual(['--frobnicate', 'report.txt'])
    expect(result.exitCode).toBe(0)
  })

  it('owns its argv only when it declares no grammar', () => {
    expect(
      ownsArgv(
        new CLI({ spec: new CommandSpec({ name: 'pager' }), script: new ScriptSource('1') }),
      ),
    ).toBe(true)
    const declared = new CommandSpec({
      name: 'pager',
      arguments: [new Argument('--width', { type: 'int' })],
    })
    expect(ownsArgv(new CLI({ spec: declared, script: new ScriptSource('1') }))).toBe(false)
    expect(
      ownsArgv(
        new CLI({
          spec: new CommandSpec({ name: 'prog' }),
          handlers: { '': new CLIHandler({ fn: () => null }) },
        }),
      ),
    ).toBe(false)
  })

  it('promises no --help in its manual', () => {
    // man renders from the spec, so it must not advertise a --help the
    // program answers itself.
    const text = nodeHelp('pager', new CommandSpec({ name: 'pager', addHelp: false }))
    expect(text.startsWith('usage: pager\n')).toBe(true)
    expect(text).not.toContain('--help')
  })
})

it('lists a child that declares its own --help in the group help', () => {
  // The listed group is grammar only; a rebuilt CommandSpec would refuse the
  // added --help as colliding with the child's own.
  const child = new CommandSpec({
    name: 'run',
    arguments: [new Argument('--help', { action: 'store_true' })],
  })
  expect(nodeHelp('tool', new CommandSpec({ name: 'tool', subcommands: [child] }))).toContain('run')
})

describe('walk path-typed group options', () => {
  it('resolves a relative value against the working directory', () => {
    // A group option declared 'path' has to mean what it means on a leaf, or
    // the type is a lie at exactly one level of the tree.
    const spec = new CommandSpec({
      name: 'tool',
      arguments: [new Argument('-C', { type: 'path' })],
      subcommands: [new CommandSpec({ name: 'run' })],
    })
    const relative = walk('tool', spec, ['-C', 'build', 'run'], '/repo/src')
    expect(relative.groupFlags).toEqual({
      '-C': PathSpec.fromStrPath('build', undefined, '/repo/src'),
    })
    const absolute = walk('tool', spec, ['-C', '/other', 'run'], '/repo/src')
    expect(absolute.groupFlags).toEqual({
      '-C': PathSpec.fromStrPath('/other'),
    })
  })

  it('lands a default as the working directory', () => {
    const spec = new CommandSpec({
      name: 'tool',
      arguments: [new Argument('-C', { type: 'path', default: '.' })],
      subcommands: [new CommandSpec({ name: 'run' })],
    })
    expect(walk('tool', spec, ['run'], '/repo/src').groupFlags).toEqual({
      '-C': PathSpec.fromStrPath('.', undefined, '/repo/src'),
    })
  })

  it('resolves every value of a repeated option', () => {
    const spec = new CommandSpec({
      name: 'tool',
      arguments: [new Argument('--dir', { action: 'append', type: 'path' })],
      subcommands: [new CommandSpec({ name: 'run' })],
    })
    const result = walk('tool', spec, ['--dir', 'a', '--dir', '/b', 'run'], '/w')
    expect(result.groupFlags).toEqual({
      '--dir': [PathSpec.fromStrPath('a', undefined, '/w'), PathSpec.fromStrPath('/b')],
    })
  })
})

describe('envNames', () => {
  it('unions Argument.env over the whole tree', () => {
    const tree = new CommandSpec({
      name: 'ntn',
      arguments: [new Argument('--token', { env: 'NOTION_TOKEN' }), new Argument('--plain')],
      subcommands: [
        new CommandSpec({
          name: 'api',
          arguments: [new Argument('--notion-version', { env: 'NOTION_VERSION' })],
        }),
      ],
    })
    expect(envNames(tree)).toEqual(new Set(['NOTION_TOKEN', 'NOTION_VERSION']))
  })

  it('a tree with no env options reads nothing', () => {
    const tree = new CommandSpec({ name: 'x' })
    expect(envNames(tree)).toEqual(new Set())
  })
})

describe('invokedEnvNames', () => {
  const tree = new CommandSpec({
    name: 'tool',
    arguments: [new Argument('--token', { env: 'ROOT_T' })],
    subcommands: [
      new CommandSpec({
        name: 'alpha',
        arguments: [new Argument('--a', { env: 'ALPHA_T' })],
        subcommands: [
          new CommandSpec({ name: 'deep', arguments: [new Argument('--d', { env: 'DEEP_T' })] }),
        ],
      }),
      new CommandSpec({
        name: 'beta',
        aliases: ['b'],
        arguments: [new Argument('--b', { env: 'BETA_T' })],
      }),
    ],
  })

  it('prunes to the selected path', () => {
    expect(invokedEnvNames(tree, new Set())).toEqual(new Set(['ROOT_T']))
    expect(invokedEnvNames(tree, new Set(['alpha']))).toEqual(new Set(['ROOT_T', 'ALPHA_T']))
    expect(invokedEnvNames(tree, new Set(['alpha', 'deep']))).toEqual(
      new Set(['ROOT_T', 'ALPHA_T', 'DEEP_T']),
    )
  })

  it('an alias selects the same node its canonical name does', () => {
    expect(invokedEnvNames(tree, new Set(['b']))).toEqual(new Set(['ROOT_T', 'BETA_T']))
  })

  it('null words mean a dynamic line: the whole tree', () => {
    expect(invokedEnvNames(tree, null)).toEqual(envNames(tree))
  })
})

function envFillTree(): CommandSpec {
  return new CommandSpec({
    name: 'tool',
    arguments: [new Argument('--token', { env: 'ROOT_T' })],
    subcommands: [
      new CommandSpec({
        name: 'alpha',
        arguments: [new Argument('--a', { env: 'ALPHA_T' })],
        subcommands: [
          new CommandSpec({ name: 'deep', arguments: [new Argument('--d', { env: 'DEEP_T' })] }),
        ],
      }),
      new CommandSpec({
        name: 'beta',
        aliases: ['b'],
        arguments: [new Argument('--b', { env: 'BETA_T' })],
      }),
    ],
  })
}

function sharedEnvTree(): CommandSpec {
  return new CommandSpec({
    name: 'tool',
    arguments: [new Argument('--token', { env: 'SHARED' })],
    subcommands: [
      new CommandSpec({ name: 'alpha', arguments: [new Argument('--a', { env: 'SHARED' })] }),
    ],
  })
}

describe('walk group env', () => {
  it('fills at its own level', () => {
    const result = walk('tool', envFillTree(), ['alpha', 'deep'], '/', {
      ROOT_T: 'rv',
      ALPHA_T: 'av',
    })
    expect(result.leaf).not.toBeNull()
    expect(result.groupFlags).toEqual({ '--token': 'rv', '--a': 'av' })
  })

  it('yields to the typed value', () => {
    const result = walk('tool', envFillTree(), ['--token', 'typed', 'alpha', 'deep'], '/', {
      ROOT_T: 'rv',
    })
    expect(result.leaf).not.toBeNull()
    expect(result.groupFlags).toEqual({ '--token': 'typed' })
  })
})

describe('suppliedEnvNames', () => {
  it('tracks destinations, not names', () => {
    // One reader supplied: the unsupplied one still falls back to the
    // variable, so it stays a read.
    expect(suppliedEnvNames(sharedEnvTree(), ['--token', 'x', 'alpha'])).toEqual(new Set())
    // Every reader on the path supplied: nothing consults it.
    expect(suppliedEnvNames(sharedEnvTree(), ['--token', 'x', 'alpha', '--a', 'y'])).toEqual(
      new Set(['SHARED']),
    )
  })

  it('double dash keeps descendants readable', () => {
    // The walk keeps descending after --, so a variable a subcommand
    // can still read is never claimed ...
    expect(suppliedEnvNames(sharedEnvTree(), ['--token', 'x', '--'])).toEqual(new Set())
    // ... while one with no reader below the group stays claimed.
    expect(suppliedEnvNames(envFillTree(), ['--token', 'x', '--'])).toEqual(new Set(['ROOT_T']))
  })
})

it('resolves option-shaped aliases through their declared leaf, after real options', () => {
  const leaf = new CommandSpec({ name: 'version', aliases: ['--version', '-v'] })
  const spec = new CommandSpec({
    name: 'tool',
    arguments: [new Argument('-C', { type: 'path', default: '.' })],
    subcommands: [leaf],
  })
  const result = walk('tool', spec, ['--version'], '/work')
  expect(result.leaf).toBe(leaf)
  expect(result.path).toEqual(['version'])
  expect(result.groupFlags['-C']).toMatchObject({ virtual: '/work' })
  expect(result.argv).toEqual([])
  const other = new CommandSpec({
    name: 'tool',
    arguments: [new Argument('-v', { action: 'store_true' })],
    subcommands: [leaf],
  })
  const flagged = walk('tool', other, ['-v', 'version'])
  expect(flagged.leaf).toBe(leaf)
  expect(flagged.groupFlags['-v']).toBe(true)
})

it('reads an option-shaped alias after -- as an operand, never as the verb', () => {
  const leaf = new CommandSpec({ name: 'version', aliases: ['--version', '-v'] })
  const spec = new CommandSpec({ name: 'tool', subcommands: [leaf] })
  for (const word of ['--version', '-v']) {
    const result = walk('tool', spec, ['--', word])
    expect(result.leaf).toBeNull()
    expect(result.exitCode).toBe(1)
    expect(new TextDecoder().decode(result.output)).toBe(
      `tool: '${word}' is not a tool command. See 'tool --help'.\n`,
    )
  }
  expect(walk('tool', spec, ['--', 'version']).leaf).toBe(leaf)
})

it('refuses -- at the git root like an unknown option, and only there', () => {
  const leaf = new CommandSpec({ name: 'status' })
  const inner = new CommandSpec({ name: 'remote', subcommands: [leaf] })
  const spec = new CommandSpec({
    name: 'git',
    usageStyle: UsageStyle.GIT,
    subcommands: [leaf, inner],
  })
  for (const argv of [['--', 'status'], ['--']]) {
    const result = walk('git', spec, argv)
    expect(result.leaf).toBeNull()
    expect(result.exitCode).toBe(129)
    expect(new TextDecoder().decode(result.output)).toMatch(/^unknown option: --\n/)
  }
  expect(walk('git', spec, ['remote', '--', 'status']).leaf).toBe(leaf)
  const plain = new CommandSpec({ name: 'git', subcommands: [leaf, inner] })
  expect(walk('git', plain, ['--', 'status']).leaf).toBe(leaf)
})

it.each([
  [['-C', '/repo', '-C', 'docs'], '/repo/docs'],
  [['-C', '/repo', '-C', '/other'], '/other'],
  [['-C', 'a', '-C', '../b'], '/work/b'],
  [['-C', '', '-C', 'docs'], '/work/docs'],
  [['-C', 'docs', '-C', ''], '/work/docs'],
  [[], '/work'],
])('moves an operand base like a chdir for %j', (argv, expected) => {
  const git = new CommandSpec({
    name: 'git',
    operandBase: '-C',
    arguments: [new Argument('-C', { type: 'path', default: '.' })],
    subcommands: [new CommandSpec({ name: 'status' })],
  })
  expect(walk('git', git, [...argv, 'status'], '/work').groupFlags['-C']).toMatchObject({
    virtual: expected,
  })
})

const ARITY_TREE = new CommandSpec({
  name: 'tool',
  arguments: [
    new Argument(['-p', '--pair'], { nargs: 2, env: 'PAIR' }),
    new Argument('-v', { action: 'count' }),
    new Argument('--output', { nargs: 1, type: 'path', env: 'OUTPUT' }),
    new Argument('-q', { action: 'store_true' }),
    new Argument(['-c', '--color'], { nargs: '?', env: 'COLOR' }),
    new Argument(['-g', '--gnu'], { nargs: '?', attachedOnly: true }),
    new Argument('--file', {
      nargs: 2,
      action: 'extend',
      type: 'path',
      valueTypes: ['str', 'path'],
    }),
  ],
  subcommands: [
    new CommandSpec({ name: 'run', arguments: [new Argument('--token', { env: 'TOKEN' })] }),
  ],
})

it('defers only absent environment-backed required options during structural selection', () => {
  const leaf = new CommandSpec({ name: 'send' })
  const spec = new CommandSpec({
    name: 'tool',
    arguments: [
      new Argument('--token', { env: 'TOKEN', required: true, choices: ['good'] }),
      new Argument('--region', { required: true }),
    ],
    subcommands: [leaf],
  })
  expect(walk('tool', spec, ['--region', 'west', 'send']).leaf).toBeNull()
  expect(walk('tool', spec, ['--region', 'west', 'send'], '/', null, true).leaf).toBe(leaf)
  expect(walk('tool', spec, ['send'], '/', null, true).leaf).toBeNull()
  expect(
    walk('tool', spec, ['--token', 'bad', '--region', 'west', 'send'], '/', null, true).leaf,
  ).toBeNull()
})

it.each([
  ['--pair', 'a', 'b'],
  ['-p', 'a', 'b'],
  ['-pa', 'b'],
  ['-vp', 'a', 'b'],
  ['-vpa', 'b'],
])('consumes fixed-width group arguments before subcommands: %j', (...argv) => {
  const result = walk('tool', ARITY_TREE, [...argv, 'run'])
  expect(result.leaf?.name).toBe('run')
  expect(result.groupFlags['--pair']).toEqual(['a', 'b'])
  expect(result.groupFlags['-v']).toBe(argv[0].startsWith('-v') ? 1 : undefined)
})

it('stores or extends fixed-width group values and resolves mixed path values', () => {
  const result = walk(
    'tool',
    ARITY_TREE,
    [
      '--pair',
      'a',
      'b',
      '--pair',
      'c',
      'd',
      '--file',
      'first',
      'a.txt',
      '--file',
      'second',
      'b.txt',
      'run',
    ],
    '/work',
  )
  expect(result.leaf?.name).toBe('run')
  expect(result.groupFlags['--pair']).toEqual(['c', 'd'])
  expect(result.groupFlags['--file']).toEqual([
    'first',
    PathSpec.fromStrPath('a.txt', undefined, '/work'),
    'second',
    PathSpec.fromStrPath('b.txt', undefined, '/work'),
  ])
  for (const [word, path] of [
    ['--output=x', '/work/x'],
    ['--out=x', '/work/x'],
    ['--output=', '/work'],
  ]) {
    const attached = walk('tool', ARITY_TREE, [word ?? '', 'run'], '/work')
    expect(attached.leaf?.name).toBe('run')
    expect(attached.exitCode).toBe(0)
    expect(attached.groupFlags['--output']).toMatchObject([{ virtual: path }])
    expect(attached.argv).toEqual([])
  }
})

it.each([
  [['--color', 'auto'], 'auto'],
  [['-c', 'auto'], 'auto'],
  [['-vc', 'auto'], 'auto'],
  [['-vcauto'], 'auto'],
  [['-c', '-1'], '-1'],
  [['--color', '-q'], true],
  [['-vc', '-q'], true],
])('consumes ordinary optional group values: %j', (argv, expected) => {
  const result = walk('tool', ARITY_TREE, [...argv, 'run'])
  expect(result.leaf?.name).toBe('run')
  expect(result.groupFlags['--color']).toBe(expected)
})

it('retains attached-only group values and refuses incomplete fixed widths', () => {
  expect(walk('tool', ARITY_TREE, ['--gnu', 'run']).groupFlags['--gnu']).toBe(true)
  for (const [word, value] of [
    ['-vgauto', 'auto'],
    ['-vg', true],
  ] as const) {
    const result = walk('tool', ARITY_TREE, [word, 'run'])
    expect(result.leaf?.name).toBe('run')
    expect(result.groupFlags).toEqual({ '-v': 1, '--gnu': value })
  }
  for (const [argv, message] of [
    [['--output'], "error: option '--output' requires a value"],
    [['--pair'], "error: option '--pair' requires a value"],
    [['--pair', 'a'], "error: option '--pair' requires a value"],
    [['-p'], "error: option '-p' requires a value"],
    [['-pa'], "error: option '-p' requires a value"],
    [['--pair=a'], 'unknown option: --pair=a'],
    [['--pair=a', 'b', 'run'], 'unknown option: --pair=a'],
    [['--pai=a', 'b', 'run'], 'unknown option: --pai=a'],
    [['--pair=', 'a', 'b', 'run'], 'unknown option: --pair='],
  ] as const) {
    const result = walk('tool', ARITY_TREE, argv)
    expect(result.leaf).toBeNull()
    expect(result.exitCode).toBe(129)
    expect(result.stream).toBe('stderr')
    expect(text(result.output).split('\n')[0]).toBe(message)
  }
})

it('tracks supplied environment values across group argument widths', () => {
  for (const argv of [
    ['--pair', 'a', 'b', '--color', 'auto', 'run', '--token', 'x'],
    ['-pa', 'b', '-c', 'auto', 'run', '--token', 'x'],
  ])
    expect(suppliedEnvNames(ARITY_TREE, argv)).toEqual(new Set(['PAIR', 'COLOR', 'TOKEN']))
  expect(suppliedEnvNames(ARITY_TREE, ['--pair', 'a'])).toEqual(new Set())
  expect(suppliedEnvNames(ARITY_TREE, ['--output=x', 'run', '--token', 'secret'])).toEqual(
    new Set(['OUTPUT', 'TOKEN']),
  )
})

const KIND_TREE = new CommandSpec({
  name: 'tool',
  arguments: [
    new Argument(['-v', '--verbose'], { action: 'store_true', env: 'VERBOSE' }),
    new Argument(['-n', '--name'], { env: 'NAME' }),
    new Argument(['-c', '--color'], { nargs: '?', env: 'COLOR' }),
    new Argument('-d', { nargs: '?', env: 'DIGITS' }),
  ],
  subcommands: [
    new CommandSpec({ name: 'run' }),
    new CommandSpec({
      name: 'exec',
      arguments: [
        new Argument('--token', { env: 'TOKEN' }),
        new Argument('ARGS', { nargs: 'REMAINDER' }),
      ],
    }),
  ],
})

// A variable is claimed only when its option is certainly consumed, and
// the scan stops at a word that ends option parsing: a verb that matches
// nothing, or an operand under a remainder leaf.
it.each([
  [['--verbose', 'run'], ['VERBOSE']],
  [['--name=x', 'run'], ['NAME']],
  [['--color', 'auto', 'run'], ['COLOR']],
  [['--color=auto', 'run'], ['COLOR']],
  [['-d5', 'run'], ['DIGITS']],
  [['-c', 'auto', 'run'], ['COLOR']],
  [['-v', 'run'], ['VERBOSE']],
  [['--name', 'x', 'nope', '--verbose'], ['NAME']],
  [['exec', '--token', 't', 'ls', '--verbose'], ['TOKEN']],
  [['--verbose', 'run', 'x'], ['VERBOSE']],
])('suppliedEnvNames reads each option kind: %j', (argv, claimed) => {
  expect(suppliedEnvNames(KIND_TREE, argv)).toEqual(new Set(claimed))
})

it.each([[['--verbose=x', 'run']], [['-x', 'run']], [['--name']], [['--help', 'run']]])(
  'suppliedEnvNames claims nothing for a word in doubt: %j',
  (argv) => {
    expect(suppliedEnvNames(KIND_TREE, argv)).toEqual(new Set())
  },
)

const CLAP_FOOTER = "\n\nFor more information, try '--help'.\n"
const CLAP_VALUE = "error: unexpected value 'x' for '--help' found; no more were expected\n\n"

it("counts each clap group's own flags before dispatch", () => {
  const spec = HIMALAYA.spec
  const result = walk('mail', spec, ['--json', 'message', '--json', 'compose', '--json'])
  expect(result.path).toEqual(['message', 'compose'])
  expect(result.groupFlags['--json']).toBe(true)
  expect(result.argv).toEqual(['--json'])
  expect(walk('mail', spec, ['--json', '--help', '--json']).exitCode).toBe(0)
})

it('tracks clap aliases and clusters but allows count and append options to repeat', () => {
  const spec = new CommandSpec({
    name: 'tool',
    usageStyle: UsageStyle.CLAP,
    arguments: [
      new Argument(['-j', '--json'], { action: 'store_true' }),
      new Argument(['-o', '--out'], { metavar: 'PATH' }),
      new Argument('-v', { action: 'count' }),
      new Argument(['-t', '--tag'], { action: 'append' }),
    ],
    subcommands: [new CommandSpec({ name: 'run' })],
  })
  for (const [words, option] of [
    [['-jj'], '--json'],
    [['--json', '-j'], '--json'],
    [['--out=a', '-ob'], '--out <PATH>'],
  ] as const) {
    const result = walk('tool', spec, [...words, 'run'])
    expect(result.exitCode).toBe(2)
    expect(text(result.output)).toContain(
      `error: the argument '${option}' cannot be used multiple times\n`,
    )
  }
  const result = walk('tool', spec, ['-vv', '-ta', '--tag', 'b', 'run'])
  expect(result.path).toEqual(['run'])
  expect(result.groupFlags).toEqual({ '-v': 2, '--tag': ['a', 'b'] })
})

// Each line and what the real program answers it with, as integ's
// hm_unknown_verb, hm_unknown_group_verb, hm_help_takes_no_value_at_the_root,
// hm_flag_value_names_the_root_group, ast_grep_unknown_verb,
// ast_grep_help_takes_no_value, git_stash_refuses_an_unknown_option and
// gh_help_unknown_topic pin it: clap's usage line says [COMMAND] at a root
// whose verb may be left out and <COMMAND> everywhere else, while the word
// refused stays as typed even when it spells that slot, a value on a
// group's flag names what the group took and the groups it opened, git words
// a group's option in parse-options' words, and cobra suggests the verb a
// typo is closest to.
it.each([
  [
    'himalaya',
    ['--json', '--json', 'message', 'compose'],
    2,
    "error: the argument '--json' cannot be used multiple times\n\nUsage: himalaya [OPTIONS] [COMMAND]" +
      CLAP_FOOTER,
  ],
  [
    'himalaya',
    ['message', '--json', '--json', 'compose', '--help'],
    2,
    "error: the argument '--json' cannot be used multiple times\n\nUsage: himalaya message [OPTIONS] <COMMAND>" +
      CLAP_FOOTER,
  ],
  [
    'himalaya',
    ['bogus'],
    2,
    "error: unrecognized subcommand 'bogus'\n\nUsage: himalaya [OPTIONS] [COMMAND]" + CLAP_FOOTER,
  ],
  [
    'himalaya',
    ['--bogus'],
    2,
    "error: unexpected argument '--bogus' found\n\nUsage: himalaya [OPTIONS] [COMMAND]" +
      CLAP_FOOTER,
  ],
  [
    'himalaya',
    ['<COMMAND>'],
    2,
    "error: unrecognized subcommand '<COMMAND>'\n\nUsage: himalaya [OPTIONS] [COMMAND]" +
      CLAP_FOOTER,
  ],
  [
    'himalaya',
    ['--<COMMAND>'],
    2,
    "error: unexpected argument '--<COMMAND>' found\n\nUsage: himalaya [OPTIONS] [COMMAND]" +
      CLAP_FOOTER,
  ],
  ['himalaya', ['--help=x'], 2, CLAP_VALUE + 'Usage: himalaya --help' + CLAP_FOOTER],
  [
    'himalaya',
    ['--json', '--help=x'],
    2,
    CLAP_VALUE + 'Usage: himalaya --help <--json>' + CLAP_FOOTER,
  ],
  [
    'himalaya',
    ['envelope', '--help=x'],
    2,
    CLAP_VALUE + 'Usage: himalaya envelope --help <COMMAND>' + CLAP_FOOTER,
  ],
  [
    'ast-grep',
    ['frob'],
    2,
    "error: unrecognized subcommand 'frob'\n\nUsage: ast-grep [OPTIONS] <COMMAND>" + CLAP_FOOTER,
  ],
  ['ast-grep', ['--help=x'], 2, CLAP_VALUE + 'Usage: ast-grep --help <COMMAND>' + CLAP_FOOTER],
  [
    'himalaya',
    ['envelope', 'bogus'],
    2,
    "error: unrecognized subcommand 'bogus'\n\nUsage: himalaya envelope [OPTIONS] <COMMAND>" +
      CLAP_FOOTER,
  ],
  [
    'git',
    ['stash', '--bogus'],
    129,
    "error: unknown option `bogus'\nusage: git stash list\n" +
      '   or: git stash show [<diff-options>] [<stash>]\n\n',
  ],
  [
    'gh',
    ['pr', 'lizt'],
    1,
    'unknown command "lizt" for "gh pr"\n\nDid you mean this?\n\tlist\n\n' +
      'Usage:  gh pr <command> [flags]\n\nAvailable commands:\n  checks\n  close\n  comment\n' +
      '  create\n  diff\n  edit\n  list\n  lock\n  merge\n  ready\n  reopen\n  revert\n' +
      '  review\n  status\n  unlock\n  update-branch\n  view\n\n',
  ],
])('a %s group refusal of %j answers as the real program does', (cli, words, code, message) => {
  const spec = { himalaya: HIMALAYA, 'ast-grep': AST_GREP, git: GIT, gh: GH }[cli]?.spec
  if (spec === undefined) throw new Error(`no ${cli}`)
  const result = walk(cli, spec, words)
  expect(result.leaf).toBeNull()
  expect([result.exitCode, result.stream, text(result.output)]).toEqual([code, 'stderr', message])
})

// A bare clap root answers by whether its verb may be left out: himalaya
// prints its help on stdout and exits 0, ntn refuses the line with its help on
// stderr and exit 2, as each real program does. The help's usage line names the
// verb slot as the refusals do, [COMMAND] where it may be left out, as
// `himalaya --help` and `ntn --help` print it.
it.each([
  ['himalaya', 'stdout', 0, 'Usage: himalaya [OPTIONS] [COMMAND]'],
  ['ntn', 'stderr', 2, 'Usage: ntn [OPTIONS] <COMMAND>'],
])('a bare %s root answers on %s with exit %i', (cli, stream, code, usage) => {
  const spec = { himalaya: HIMALAYA, ntn: NTN }[cli]?.spec
  if (spec === undefined) throw new Error(`no ${cli}`)
  const result = walk(cli, spec, [])
  expect(result.leaf).toBeNull()
  expect([result.stream, result.exitCode]).toEqual([stream, code])
  expect(text(result.output)).toBe(nodeHelp(cli, spec, UsageStyle.CLAP))
  expect(text(result.output).split('\n')[2]).toBe(usage)
})

// ast-grep runs `run` when the line opens with an option no verb owns, as
// `ast-grep -p PATTERN` does; a verb or the root's own help still wins.
it('a default-command root hands a leading option to its first verb', () => {
  const run = walk('ast-grep', AST_GREP.spec, ['-p', 'foo', 'a.py'])
  expect([run.path, run.leaf?.name, run.argv]).toEqual([['run'], 'run', ['-p', 'foo', 'a.py']])
  expect(walk('ast-grep', AST_GREP.spec, ['scan']).path).toEqual(['scan'])
  expect(walk('ast-grep', AST_GREP.spec, ['--help']).leaf).toBeNull()
})

// ast-grep 0.51.3 picks `run` only when the line opens with an option and
// names a trigger, `--pattern` or `--kind`, in any spelling clap reads.
it.each([
  ['long-with-value', ['--pattern=foo', 'src'], 'run'],
  ['short-after-another', ['-l', 'ts', '-k', 'call_expression', 'src'], 'run'],
  ['no-trigger', ['-l', 'ts', 'src'], null],
  ['operand-first', ['src', '-p', 'foo'], null],
  ['attached-short', ['-l', 'ts', '-pfoo', 'src'], null],
])('a default-command root runs its verb only on a trigger: %s', (_name, argv, leaf) => {
  expect(walk('ast-grep', AST_GREP.spec, argv).leaf?.name ?? null).toBe(leaf)
})

// What a leaf's writeWhen is read against: a clustered short option counts as
// the long one it spells, so `-Ul` is a write as `-U` is.
it('reads every option of a clustered word into what a leaf carries', () => {
  const result = walk('ast-grep', AST_GREP.spec, ['run', '-p', 'x', '-r', 'y', '-Ul', 'ts', 'src'])
  expect(new Set(leafOptions(AST_GREP, result, '/').map((option) => option.name))).toEqual(
    new Set(['--pattern', '--rewrite', '--update-all', '--lang']),
  )
})

// commander reads the rest of the line before it counts a group's
// operands, so a --help after a stray word still prints the help.
it('a commander group prints its help for --help after a stray operand', () => {
  const help = walk('tvly', TVLY.spec, ['--help'])
  const late = walk('tvly', TVLY.spec, ['frob', '--json', '--help'])
  expect([late.leaf, late.exitCode, late.stream]).toEqual([null, 0, 'stdout'])
  expect(text(late.output)).toBe(text(help.output))
})

it('git -h at the root prints the help', () => {
  const result = walk('git', GIT.spec, ['-h'])
  expect([result.exitCode, result.stream]).toEqual([0, 'stdout'])
  expect(text(result.output).split('\n')[0]).toBe('git: Content tracker')
})

it('honors addHelp and allowAbbrev on groups', () => {
  const spec = new CommandSpec({
    name: 'tool',
    addHelp: false,
    allowAbbrev: false,
    arguments: [new Argument('--verbose', { action: 'store_true' })],
    subcommands: [new CommandSpec({ name: 'run' })],
  })
  for (const argv of [['--help'], ['-h'], ['--verb', 'run']]) {
    const result = walk('tool', spec, argv)
    expect(result.leaf).toBeNull()
    expect(result.exitCode).not.toBe(0)
  }
  expect(walk('tool', spec, ['--verbose', 'run']).leaf?.name).toBe('run')
})

it('matches longer short spellings before fixed-width prefixes', () => {
  const spec = new CommandSpec({
    name: 'tool',
    arguments: [
      new Argument('-n', { nargs: 2 }),
      new Argument('-name'),
      new Argument('-number', { nargs: '?' }),
    ],
    subcommands: [new CommandSpec({ name: 'run' })],
  })
  const result = walk('tool', spec, ['-name', 'plain', '-number3', 'run'])
  expect(result.leaf?.name).toBe('run')
  expect(result.groupFlags).toEqual({ '-name': 'plain', '-number': '3' })
})

function pairArgument(): Argument {
  return new Argument('--pair', {
    nargs: 2,
    type: 'path',
    valueTypes: ['str', 'path'],
    action: 'extend',
  })
}

function basedTree(): CommandSpec {
  return new CommandSpec({
    name: 'r',
    operandBase: '-C',
    arguments: [
      new Argument('-C', { type: 'path', default: '.' }),
      new Argument('--dir', { type: 'path' }),
      pairArgument(),
    ],
    subcommands: [
      new CommandSpec({
        name: 'mid',
        arguments: [pairArgument()],
        subcommands: [new CommandSpec({ name: 'leaf' })],
      }),
    ],
  })
}

function nestedBaseTree(): CommandSpec {
  const base = new Argument('-C', { type: 'path', default: '.' })
  return new CommandSpec({
    name: 'r',
    operandBase: '-C',
    arguments: [base],
    subcommands: [
      new CommandSpec({
        name: 'mid',
        operandBase: '-C',
        arguments: [base],
        subcommands: [new CommandSpec({ name: 'leaf' })],
      }),
    ],
  })
}

describe('walk value paths', () => {
  it.each([
    [
      ['-C', 'a', '-Cb', 'mid', 'leaf'],
      [
        ['option', null, null],
        ['value', null, '/w/a'],
        ['option', '-C', '/w/a/b'],
        ['subcommand', null, null],
        ['subcommand', null, null],
      ],
    ],
    [
      ['-C', 'a', '--dir=d', 'mid', 'leaf'],
      [
        ['option', null, null],
        ['value', null, '/w/a'],
        ['option', '--dir', '/w/a/d'],
        ['subcommand', null, null],
        ['subcommand', null, null],
      ],
    ],
    [
      ['-C', '-x', 'mid', 'leaf'],
      [
        ['option', null, null],
        ['value', null, '/w/-x'],
        ['subcommand', null, null],
        ['subcommand', null, null],
      ],
    ],
    [
      ['--pair', 'n1', 'f1', 'mid', '--pair', 'n2', 'f2', 'leaf'],
      [
        ['option', null, null],
        ['value', null, null],
        ['value', null, '/w/f1'],
        ['subcommand', null, null],
        ['option', null, null],
        ['value', null, null],
        ['value', null, '/w/f2'],
        ['subcommand', null, null],
      ],
    ],
  ])('names each word it consumes and the path it carries: %j', (argv, words) => {
    const result = walk('r', basedTree(), argv, '/w')
    expect(result.words.map((w) => [w.kind, w.option, w.path?.virtual ?? null])).toEqual(words)
  })

  it('chains a directory change across groups', () => {
    const result = walk('r', nestedBaseTree(), ['-C', 'a', 'mid', '-C', 'b', 'leaf'], '/w')
    expect(result.operandBases.map((b) => b.virtual)).toEqual(['/w/a', '/w/a/b'])
    expect(result.words.map((w) => w.path?.virtual ?? null)).toEqual([
      null,
      '/w/a',
      null,
      null,
      '/w/a/b',
      null,
    ])
  })
})

describe('leafParse', () => {
  it('refuses an abbreviation under cobra', () => {
    const gh = cliSpecFor('gh')
    const result = walk('gh', gh.spec, ['auth', 'token', '--ho', 'x'], '/', null)
    if (result.leaf === null) throw new Error('no leaf')
    const rules = leafParse(gh.spec, result.leaf, result.path)
    const parsed = parseCommand(
      rules.spec,
      [...result.argv],
      '/',
      'gh',
      undefined,
      rules.unknownIsOperand,
      rules.abbreviations,
    )
    expect(parsed.invalidOptions).toEqual(['--ho'])
  })
})

describe('clap leaf parsing', () => {
  it.each([
    [HIMALAYA, 'message delete 20 --zz-mirage-invalid', '--zz-mirage-invalid'],
    [HIMALAYA, 'message delete --jso', '--jso'],
    [HIMALAYA, 'attachment download 1 --bogus', '--bogus'],
    [HIMALAYA, 'flag set --bogus', '--bogus'],
    [NTN, 'pages get --jso', '--jso'],
    [NTN, 'api --meth', '--meth'],
    [LINEAR, 'issue view PLAT-1 --jso', '--jso'],
    [LINEAR, 'issue list --limit -1', '1'],
    [LINEAR, 'issue list --cycle -x', 'x'],
    [LINEAR, 'issue list --cycle -.5', '.'],
  ] as const)('rejects an undeclared option before dispatch (#%#)', (cli, line, invalid) => {
    const result = walk(cli.spec.name, cli.spec, line.split(' '), '/')
    expect(parseLeaf(cli, result, '/', cli.spec.name).invalidOptions).toEqual([invalid])
  })

  it.each(['-1', '-1.5'])('preserves cycle %s for policy and dispatch', (value) => {
    const argv = ['issue', 'list', '--team', 'PLAT', '--cycle', value]
    const result = walk('linear', LINEAR.spec, argv, '/')
    const parsed = parseLeaf(LINEAR, result, '/', 'linear issue list')
    expect(parsed.invalidOptions).toEqual([])
    expect(parsed.flags['--cycle']).toBe(value)
    expect(leafOptions(LINEAR, result, '/')).toContainEqual({ name: '--cycle', values: [value] })
  })

  it.each([
    ['--title', '--title=--unassign'],
    ['-t', '-t--unassign'],
  ])('does not consume the next option as the value of %s', (flag, attached) => {
    const argv = ['issue', 'update', 'ENG-42', flag, '--unassign']
    const result = walk('linear', LINEAR.spec, argv, '/')
    const parsed = parseLeaf(LINEAR, result, '/', 'linear issue update')
    expect(parsed.needsValueOptions).toEqual([flag])
    expect(leafOptions(LINEAR, result, '/')).toEqual([])

    const explicit = walk('linear', LINEAR.spec, ['issue', 'update', 'ENG-42', attached], '/')
    expect(parseLeaf(LINEAR, explicit, '/', 'linear issue update').flags['--title']).toBe(
      '--unassign',
    )
  })

  it.each([
    ['envelope search subject --dashed', ['subject', '--dashed']],
    ['message delete -- --literal', ['--literal']],
    ['message send -- --raw', ['--raw']],
    ['message delete 20 --json', ['20']],
  ] as const)('preserves declared dashed operands: %s', (line, operands) => {
    const result = walk('himalaya', HIMALAYA.spec, line.split(' '), '/')
    const parsed = parseLeaf(HIMALAYA, result, '/', 'himalaya')
    expect(parsed.invalidOptions).toEqual([])
    expect(parsed.args.map(([word]) => word)).toEqual(operands)
  })
})

it.each(['-?', '-h', '--help'])(
  'skips only the consumed option value before OfficeCLI help (%s)',
  (flag) => {
    const args = ['query', '/w/book.xlsx', 'cell', '--find']
    const spec = OFFICECLI.spec
    const result = walk('officecli', spec, [...args, '--find', flag])
    expect(result.leaf).toBeNull()
    expect(result.exitCode).toBe(0)
    expect(text(result.output)).toContain('Usage:\n  officecli query <file> <selector>')
    expect(walk('officecli', spec, [...args, flag]).leaf).not.toBeNull()
    expect(walk('officecli', spec, [...args, '--find', '--', flag]).leaf).not.toBeNull()
    const edit = ['set', '/w/a.xlsx', '/Sheet1/A1', '--prop']
    const setHelp = walk('officecli', spec, [...edit, '--prop', flag])
    expect(setHelp.leaf).toBeNull()
    expect(setHelp.exitCode).toBe(0)
    expect(text(setHelp.output)).toContain('Usage:\n  officecli set <file> <path>')
    expect(walk('officecli', spec, [...edit, flag]).leaf).not.toBeNull()
  },
)

it('uses the installed name for version without running a handler', () => {
  for (const cli of [AST_GREP, GWS, HIMALAYA, HUBSPOT, LINEAR, NTN, OFFICECLI, SLACK, TVLY]) {
    const version = walk('tool', cli.spec, ['--version'])
    expect(version.leaf).toBeNull()
    expect(version.exitCode).toBe(0)
    expect(text(version.output)).toMatch(/^tool version .+ \(Mirage\)\n$/)
    if (['ast-grep', 'linear', 'ntn', 'himalaya', 'hubspot'].includes(cli.spec.name))
      expect(walk('tool', cli.spec, ['-V']).output).toEqual(version.output)
  }
})
it('keeps the spelling of a refused repo flag before the verb', () => {
  for (const word of ['-Ro/r', '-R=o/r', '--repo=o/r']) {
    const result = walk('gh', GH.spec, [word, 'repo', 'view'])
    expect(result.exitCode).toBe(1)
    const message = word.startsWith('--')
      ? 'unknown flag: --repo'
      : `unknown shorthand flag: 'R' in ${word}`
    expect(text(result.output).split('\n')[0]).toBe(message)
    expect(walk('gh', GH.spec, [word, 'issue', 'list']).leaf).not.toBeNull()
  }
})
it('uses native help shapes and exact clap switches', () => {
  expect(walk('ntn', NTN.spec, ['--hel']).exitCode).toBe(2)
  expect(text(walk('chat', SLACK.spec, ['--no-color', '--version']).output)).toMatch(
    /^chat version /,
  )
  const root = text(walk('hub', GH.spec, ['--help']).output)
  expect(root).toContain('USAGE\n  hub <command> <subcommand> [flags]')
  expect(root).toContain('COMMANDS\n')
  expect(text(walk('tvly', TVLY.spec, ['--help']).output)).toContain(
    'Usage: tvly [options] [command]',
  )
  const page = walk('chat', SLACK.spec, ['help', 'api']).output
  expect(text(page)).toContain('USAGE\n  chat api <method> [key=value ...] [flags]')
  expect(text(page)).toContain('METHODS\n')
  expect(page).toEqual(walk('chat', SLACK.spec, ['api', '-h']).output)
})

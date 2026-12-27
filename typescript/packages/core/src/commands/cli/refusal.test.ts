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
import { describe, expect, it, vi } from 'vitest'

import type * as Parser from '../spec/parser.ts'
import { parseCommand } from '../spec/parser.ts'
import {
  ARGPARSE_EXIT,
  clapArgumentRefusal,
  clapConflict,
  clapMissing,
  clapMissingOperands,
  clapOption,
  clapStrayOperand,
  clapSupplied,
  clapUsage,
  clapValueRefusal,
  directoryRefusal,
  gitOptionRefusal,
  gitUsage,
  leafRefusal,
} from './refusal.js'
import { popplerHelp } from '../spec/help.ts'
import { CommandSpec, Argument, UsageStyle } from '../spec/types.js'
import { optionError, parseFlags } from '../../workspace/executor/command/flags.ts'
import { HIMALAYA } from './builtin/himalaya/index.ts'
import { GroupedCommand } from './types.ts'
import { findNode, leafParse, walk } from './walk.ts'

// Every parse still runs; the spy only counts how many a refusal makes.
vi.mock('../spec/parser.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof Parser>()
  return { ...actual, parseCommand: vi.fn(actual.parseCommand) }
})

const ENC = new TextEncoder()
const DEC = new TextDecoder()
const ARGPARSE_MESSAGE = ENC.encode("gws gmail: unrecognized option '--nosuch'\n")

const SPEC = new CommandSpec({
  arguments: [
    new Argument(['-q', '--quiet'], { action: 'store_true', help: 'be quiet' }),
    new Argument('--no-quiet', { action: 'store_true', help: 'be loud' }),
    new Argument('-m', { metavar: 'msg', help: 'message' }),
    new Argument('--count', { type: 'int', help: 'how many' }),
    new Argument('--abbrev', { type: 'int', nargs: '?', attachedOnly: true, help: 'abbreviate' }),
    new Argument('--ignore-unmatch', { action: 'store_true', help: 'exit zero' }),
    new Argument('--no-ignore-unmatch', { action: 'store_true', help: 'fail' }),
    new Argument(['-i', '--interactive-mode'], { action: 'store_true', help: 'too long' }),
  ],
})
const USAGE =
  'usage: git rm [-f | --force] [-r] [--cached] [--ignore-unmatch]\n' +
  '              [--quiet] [--] [<pathspec>...]\n' +
  '\n' +
  '    -q, --[no-]quiet      be quiet\n' +
  '    -m <msg>              message\n' +
  '    --count <count>       how many\n' +
  '    --abbrev[=<abbrev>]   abbreviate\n' +
  '    --[no-]ignore-unmatch exit zero\n' +
  '    -i, --interactive-mode\n' +
  '                          too long\n' +
  '\n'

type Refused = Parameters<typeof leafRefusal>[2]

function refused(fields: Partial<Refused> = {}): Refused {
  return {
    invalidOptions: [],
    ambiguousOptions: [],
    optionErrorKinds: [],
    needsValueOptions: [],
    ...fields,
  }
}

describe('gitUsage', () => {
  // parse-options' layout, pinned against git 2.47.3: synopsis lines, then the
  // rows with help from column 26, a 25-wide spelling one space short of it
  // and a wider one on a line of its own, and `--[no-]` where git's own table
  // spells the long so.
  it('lays rows out as parse-options does', () => {
    expect(gitUsage('rm', SPEC)).toBe(USAGE)
  })

  // log has no table, and git lists a `--no-` filter like `--no-merges` apart
  // from the option it looks like a negation of.
  it('keeps a negation apart where git does', () => {
    const rows = gitUsage('log', SPEC)
    expect(rows).toContain('    -q, --quiet           be quiet\n')
    expect(rows).toContain('    --no-quiet            be loud\n')
  })

  it('closes a verb without options with a blank line', () => {
    expect(gitUsage('version', new CommandSpec())).toBe('usage: git version\n\n')
  })
})

// Pinned against git 2.50.1: a long option is named without its dashes and a
// short one is a switch, both before the usage block; `-h` puts the usage on
// stdout; a boolean handed a value is refused on one line.
describe('gitOptionRefusal', () => {
  it.each([
    ['--nosuch', ['', `error: unknown option \`nosuch'\n${USAGE}`]],
    ['-Z', ['', `error: unknown switch \`Z'\n${USAGE}`]],
    ['-h', [USAGE, '']],
    ['--quiet=1', ['', "error: option `quiet' takes no value\n"]],
    ['-m', ['', "error: switch `m' requires a value\n"]],
    ['-qm', ['', "error: switch `m' requires a value\n"]],
    ['--count', ['', "error: option `count' requires a value\n"]],
  ])('words %s as parse-options does', (word, streams) => {
    expect(gitOptionRefusal(word, 'rm', SPEC)).toEqual(streams)
  })
})

describe('leafRefusal', () => {
  // parse-options names the last two options an abbreviation matched, each
  // with the `no-` it was matched under, puts the usage after it on stderr
  // and exits 129 (git 2.56.0; 2.50.1 put the usage on stdout).
  it('words an ambiguous abbreviation the way git does', () => {
    const [msg, code, shown] = leafRefusal(
      UsageStyle.GIT,
      ARGPARSE_MESSAGE,
      refused({
        ambiguousOptions: [['--no-m=x', ['--no-merged', '--no-move']]],
        optionErrorKinds: ['ambiguous'],
      }),
      'rm',
      SPEC,
    )
    expect([DEC.decode(msg), code, shown]).toEqual([
      'error: ambiguous option: no-m=x (could be --no-merged or --no-move)\n' + USAGE,
      129,
      null,
    ])
  })

  // The usage `-h` asks for is help: stdout and exit 0 (git 2.56.0).
  it('answers -h with the usage and exit 0', () => {
    const [msg, code, shown] = leafRefusal(
      UsageStyle.GIT,
      ARGPARSE_MESSAGE,
      refused({ invalidOptions: ['-h'], optionErrorKinds: ['invalid'] }),
      'rm',
      SPEC,
    )
    expect([DEC.decode(msg), code, DEC.decode(shown ?? new Uint8Array())]).toEqual(['', 0, USAGE])
  })

  it('names a short cluster letter the parser reports bare', () => {
    const [msg, code, shown] = leafRefusal(
      UsageStyle.GIT,
      ARGPARSE_MESSAGE,
      refused({ invalidOptions: ['Z'], optionErrorKinds: ['invalid'] }),
      'rm',
      SPEC,
    )
    expect([DEC.decode(msg), code, shown]).toEqual([
      `error: unknown switch \`Z'\n${USAGE}`,
      129,
      null,
    ])
  })

  it.each([
    ['--count', "error: option `count' requires a value\n"],
    ['m', "error: switch `m' requires a value\n"],
  ])('words a missing value on one line: %s', (needy, line) => {
    const [msg, code, shown] = leafRefusal(
      UsageStyle.GIT,
      ARGPARSE_MESSAGE,
      refused({ needsValueOptions: [needy], optionErrorKinds: ['needs_value'] }),
      'rm',
      SPEC,
    )
    expect([DEC.decode(msg), code, shown]).toEqual([line, 129, null])
  })

  // The verbs that walk history read these words themselves, and refuse them in
  // their own words with exit 128 (git 2.50.1).
  it.each(['log', 'rev-list', 'shortlog'])('words a walk value its own way: %s', (verb) => {
    const words = (fields: Partial<Refused>): [string, number] => {
      const [msg, code] = leafRefusal(UsageStyle.GIT, ARGPARSE_MESSAGE, refused(fields), verb, SPEC)
      return [DEC.decode(msg), code]
    }
    expect(words({ needsValueOptions: ['--skip'], optionErrorKinds: ['needs_value'] })).toEqual([
      "fatal: Option '--skip' requires a value\n",
      128,
    ])
    expect(words({ invalidIntOptions: [['--skip', 'x']], optionErrorKinds: ['int'] })).toEqual([
      "fatal: 'x': not an integer\n",
      128,
    ])
  })

  // An option a walk knows only as --x=value is, bare, one it does not have.
  it.each([
    ['log', '--min-parents', 'fatal: unrecognized argument: {}\n', 128],
    ['reflog', '--max-parents', 'fatal: unrecognized argument: {}\n', 128],
    ['log', '--glob', "fatal: Option '{}' requires a value\n", 128],
    ['shortlog', '--glob', "error: unknown option `{}'\n", 129],
    ['shortlog', '--exclude', "error: unknown option `{}'\n", 129],
    ['shortlog', '--min-parents', "error: unknown option `{}'\n", 129],
    ['rev-list', '--min-parents', '', 129],
    ['rev-list', '--diff-merges', "fatal: Option '{}' requires a value\n", 128],
  ])('words an option it knows only joined as unknown: %s %s', (verb, option, line, code) => {
    const parsed = refused({ needsValueOptions: [option], optionErrorKinds: ['needs_value'] })
    const [msg, exit] = leafRefusal(UsageStyle.GIT, ARGPARSE_MESSAGE, parsed, verb, SPEC)
    const usage = code === 129 ? gitUsage(verb, SPEC) : ''
    expect([DEC.decode(msg), exit]).toEqual([line.replace('{}', option) + usage, code])
  })

  it('leaves the default style exactly as it was', () => {
    // Every other installed CLI has to keep argparse's shape and its exit 2:
    // an installed name is not a GNU tool with a pinned exit.
    const [msg, code, shown] = leafRefusal(
      UsageStyle.ARGPARSE,
      ARGPARSE_MESSAGE,
      refused({ invalidOptions: ['--nosuch'], optionErrorKinds: ['invalid'] }),
      'rm',
      SPEC,
    )
    expect([msg, code, shown]).toEqual([ARGPARSE_MESSAGE, ARGPARSE_EXIT, null])
  })

  it('keeps the argparse wording for errors git shares', () => {
    // A refusal git has no wording of its own for keeps the spec machinery's
    // message, and only the exit code moves.
    const [msg, code, shown] = leafRefusal(UsageStyle.GIT, ARGPARSE_MESSAGE, refused(), 'rm', SPEC)
    expect([msg, code, shown]).toEqual([ARGPARSE_MESSAGE, 129, null])
  })
})

// Pinned against the real ntn 0.21.9; integ/ntn_conformance.ts runs the same
// lines through it.
describe('clap refusals', () => {
  it('names the empty slot and echoes what was supplied', () => {
    const spec = new CommandSpec({
      arguments: [new Argument('--json', { action: 'store_true' }), new Argument('PAGE_ID')],
    })
    const msg = clapMissingOperands('ntn pages get', spec, ['PAGE_ID'], ['--json'], {})
    expect(DEC.decode(msg)).toBe(
      'error: the following required arguments were not provided:\n' +
        '  <PAGE_ID>\n\n' +
        'Usage: ntn pages get --json <PAGE_ID>\n\n' +
        "For more information, try '--help'.\n",
    )
  })

  it('echoes typed options in the order they were typed', () => {
    const spec = new CommandSpec({
      arguments: [new Argument('--limit', { type: 'int' }), new Argument('--sort')],
    })
    // No metavar declared, so both names derive from the long spelling.
    expect(clapSupplied(spec, ['--limit', '--sort'], {})).toEqual([
      '--limit <LIMIT>',
      '--sort <SORT>',
    ])
    expect(clapSupplied(spec, ['--sort', '--limit'], {})).toEqual([
      '--sort <SORT>',
      '--limit <LIMIT>',
    ])
  })

  it('appends env-sourced options after the typed ones', () => {
    const spec = new CommandSpec({
      arguments: [
        new Argument('--json', { action: 'store_true' }),
        new Argument('--notion-version', { metavar: 'VERSION', env: 'NOTION_API_VERSION' }),
      ],
    })
    const env = { NOTION_API_VERSION: '2025-09-03' }
    expect(clapSupplied(spec, ['--json'], env)).toEqual(['--json', '--notion-version <VERSION>'])
    // Unset, it is simply not supplied.
    expect(clapSupplied(spec, ['--json'], {})).toEqual(['--json'])
  })

  it('omits a merely defaulted option', () => {
    // GNU-style defaults are invisible to clap's usage line: only what the line
    // carried (or an env supplied) is echoed.
    const spec = new CommandSpec({
      arguments: [new Argument('--limit', { type: 'int', default: '25' })],
    })
    expect(clapSupplied(spec, [], {})).toEqual([])
  })

  it('exits 2 like argparse but for its own reason', () => {
    const [msg, code, shown] = leafRefusal(UsageStyle.CLAP, ARGPARSE_MESSAGE, refused(), 'rm', SPEC)
    expect([msg, code, shown]).toEqual([ARGPARSE_MESSAGE, 2, null])
  })

  it('words a short option left without its value as commander does', () => {
    const spec = new CommandSpec({
      arguments: [new Argument(['-d', '--depth'], { metavar: 'n' })],
    })
    const [msg, code, shown] = leafRefusal(
      UsageStyle.COMMANDER,
      ARGPARSE_MESSAGE,
      refused({ needsValueOptions: ['d'], optionErrorKinds: ['needs_value'] }),
      'crawl',
      spec,
    )
    expect([new TextDecoder().decode(msg), code, shown]).toEqual([
      "error: option '-d, --depth <n>' argument missing\n",
      2,
      null,
    ])
  })
})

describe('refusal fallbacks', () => {
  it('skips a dest the leaf does not declare in clap usage', () => {
    const spec = new CommandSpec({ arguments: [new Argument('--limit', { type: 'int' })] })
    expect(clapSupplied(spec, ['--nope', '--limit'], {})).toEqual(['--limit <LIMIT>'])
  })

  it('names an optional rest slot with its ellipsis in clap usage', () => {
    const spec = new CommandSpec({
      arguments: [new Argument('PATH'), new Argument('BODY', { nargs: '*' })],
    })
    expect(DEC.decode(clapMissingOperands('tool send', spec, ['PATH'], [], {}))).toBe(
      'error: the following required arguments were not provided:\n' +
        "  <PATH>\n\nUsage: tool send <PATH> [BODY]...\n\nFor more information, try '--help'.\n",
    )
  })

  it.each([
    [{ needsValueOptions: ['-z'], optionErrorKinds: ['needs_value'] }],
    [{ optionErrorKinds: ['int'] }],
  ])('keeps the argparse wording commander has none of its own for: %j', (fields) => {
    const spec = new CommandSpec({
      arguments: [new Argument(['-d', '--depth'], { metavar: 'n' })],
    })
    expect(
      leafRefusal(UsageStyle.COMMANDER, ARGPARSE_MESSAGE, refused(fields), 'crawl', spec),
    ).toEqual([ARGPARSE_MESSAGE, 2, null])
  })

  it('answers a bad poppler option with the help and exit 99', () => {
    const spec = new CommandSpec({
      arguments: [new Argument('-f', { type: 'int', help: 'first' })],
    })
    expect(
      leafRefusal(UsageStyle.POPPLER, ARGPARSE_MESSAGE, refused(), '', spec, 'pdftotext'),
    ).toEqual([ENC.encode(popplerHelp('pdftotext', spec)), 99, null])
  })

  it("words a directory refusal in the program's dialect", () => {
    const [plain, plainCode] = directoryRefusal('tar', 'nope', 'ENOENT', UsageStyle.ARGPARSE)
    expect([DEC.decode(plain), plainCode]).toEqual([
      "tar: cannot change directory to 'nope': No such file or directory\n",
      1,
    ])
    const [git, gitCode] = directoryRefusal('git', 'nope', 'ENOTDIR', UsageStyle.GIT)
    expect([DEC.decode(git), gitCode]).toEqual([
      "fatal: cannot change to 'nope': Not a directory\n",
      128,
    ])
  })
})

const CLAP_FOOTER = "\n\nFor more information, try '--help'.\n"

// A clap leaf whose matcher is one of a required group, beside a flag, an
// option with an optional value, a required option and two operand slots.
const GROUPED = new GroupedCommand({
  name: 'run',
  requiredGroup: ['--pattern', '--kind'],
  arguments: [
    new Argument(['-p', '--pattern'], { metavar: 'PATTERN' }),
    new Argument(['-k', '--kind'], { metavar: 'KIND' }),
    new Argument(['-r', '--rewrite'], { metavar: 'FIX' }),
    new Argument('--color', { nargs: '?', metavar: 'WHEN' }),
    new Argument(['-U', '--update-all'], { action: 'store_true' }),
    new Argument('--lang', { required: true, metavar: 'LANG' }),
    new Argument('file', { metavar: 'FILE' }),
    new Argument('paths', { nargs: '*', metavar: 'PATHS' }),
  ],
})
const GROUP = '<--pattern <PATTERN>|--kind <KIND>>'

describe('clap usage lines', () => {
  it.each([
    ['flag', '--update-all', '--update-all'],
    ['optional-value', '--color', '--color[=<WHEN>]'],
    ['value', '--rewrite', '--rewrite <FIX>'],
  ])('names an option by what it takes: %s', (_name, spelling, shown) => {
    const opt = GROUPED.arguments.find((arg) => arg.names.at(-1) === spelling)
    if (opt === undefined) throw new Error(`no ${spelling}`)
    expect(clapOption(opt)).toBe(shown)
  })

  // The required options, then what a typed option requires, then the used
  // options in typed order, the group in place of its members, and operand
  // slots angled once typed: clap_builder 4.6.7 prints these lines for this
  // grammar (a typed --update-all requiring --rewrite), as ast-grep 0.51.3
  // and himalaya 2.2.1 do for theirs.
  it.each([
    [
      'own',
      GROUPED,
      undefined,
      [],
      0,
      [],
      `Usage: x run [OPTIONS] --lang <LANG> ${GROUP} <FILE> [PATHS]...`,
    ],
    [
      'required-then-typed',
      GROUPED,
      ['--update-all', '--pattern'],
      ['--rewrite'],
      2,
      [],
      `Usage: x run --lang <LANG> --rewrite <FIX> --update-all ${GROUP} <FILE> <PATHS>...`,
    ],
    [
      'conflict-dropped',
      GROUPED,
      ['--rewrite', '--color'],
      [],
      1,
      ['--color'],
      `Usage: x run --lang <LANG> --rewrite <FIX> ${GROUP} <FILE> [PATHS]...`,
    ],
    [
      'remainder',
      new CommandSpec({ name: 'exec', arguments: [new Argument('cmd', { nargs: 'REMAINDER' })] }),
      undefined,
      [],
      0,
      [],
      'Usage: x run [-- <cmd>...]',
    ],
  ])(
    'lists what is required, then what the line used: %s',
    (_name, spec, used, missing, operands, dropped, usage) => {
      expect(clapUsage('x run', spec, used, missing, operands, dropped)).toBe(usage)
    },
  )

  // clap's own usage shows [OPTIONS] only for an option a line may leave out
  // (clap_builder 4.6.7's needs_options_tag): a required one, a member of the
  // required group, and help do not count, so a leaf of only those shows
  // none, and one optional option brings it back.
  it('lists options only when one may be left out', () => {
    const onlyRequired = new GroupedCommand({
      name: 'run',
      requiredGroup: ['--pattern'],
      arguments: [
        new Argument(['-p', '--pattern'], { metavar: 'PATTERN' }),
        new Argument('--lang', { required: true, metavar: 'LANG' }),
        new Argument(['-h', '--help'], { action: 'store_true' }),
        new Argument('FILE'),
      ],
    })
    const withOptional = new GroupedCommand({
      name: 'run',
      requiredGroup: ['--pattern'],
      arguments: [...onlyRequired.arguments, new Argument('--color')],
    })
    const tail = '--lang <LANG> <--pattern <PATTERN>> <FILE>'
    expect(clapUsage('x run', onlyRequired)).toBe(`Usage: x run ${tail}`)
    expect(clapUsage('x run', withOptional)).toBe(`Usage: x run [OPTIONS] ${tail}`)
  })

  it('names the earlier of two conflicting options and drops the later', () => {
    expect(clapConflict('x run', GROUPED, '--pattern', '--kind', ['--pattern', '--kind'], 1)).toBe(
      "error: the argument '--pattern <PATTERN>' cannot be used with '--kind <KIND>'\n\n" +
        `Usage: x run --lang <LANG> ${GROUP} <FILE> [PATHS]...` +
        CLAP_FOOTER,
    )
  })

  // clap_builder 4.6.7 on this grammar: --rewrite required by a typed
  // --update-all (`requires`) is named before it in the usage line; one
  // required once --update-all is typed (`required_if_eq`) after it.
  it.each([
    [
      'required-option-and-group',
      GROUPED,
      ['--rewrite'],
      [],
      true,
      `  --rewrite <FIX>\n  ${GROUP}\n`,
      `Usage: x run --lang <LANG> --rewrite <FIX> --update-all ${GROUP} <FILE> [PATHS]...`,
    ],
    [
      'conditional-option-and-group',
      GROUPED,
      [],
      ['--rewrite'],
      true,
      `  --rewrite <FIX>\n  ${GROUP}\n`,
      `Usage: x run --lang <LANG> --update-all --rewrite <FIX> ${GROUP} <FILE> [PATHS]...`,
    ],
    [
      'option',
      new CommandSpec({
        name: 'plain',
        arguments: [new Argument('--lang', { required: true, metavar: 'LANG' })],
      }),
      ['--lang'],
      [],
      false,
      '  --lang <LANG>\n',
      'Usage: x run --lang <LANG>',
    ],
  ])(
    'lists the missing options, then the group: %s',
    (_name, spec, missing, conditional, group, listed, usage) => {
      expect(clapMissing('x run', spec, missing, group, ['--update-all'], 0, conditional)).toBe(
        `error: the following required arguments were not provided:\n${listed}\n${usage}` +
          CLAP_FOOTER,
      )
    },
  )

  // clap prints the leaf's own usage when nothing came before the unknown
  // word, and otherwise rebuilds it from what did.
  it.each([
    ['first-word', ['--bogus'], `[OPTIONS] --lang <LANG> ${GROUP} <FILE>`],
    ['after-an-option', ['-p', 'a', '--bogus'], `--lang <LANG> ${GROUP} <FILE>`],
    ['after-an-operand', ['f', '--bogus'], `--lang <LANG> ${GROUP} <FILE>`],
  ])('rebuilds an unknown argument usage from what came before it: %s', (_name, argv, usage) => {
    const parsed = parseFlags([...argv], GROUPED, 'x run', '/')
    const refusal = optionError('x run', parsed)
    if (refusal === null) throw new Error(`no refusal for ${argv.join(' ')}`)
    const [msg] = leafRefusal(UsageStyle.CLAP, refusal[0], parsed, 'run', GROUPED, 'x run', argv)
    expect(DEC.decode(msg)).toBe(
      "error: unexpected argument '--bogus' found\n\n" +
        "  tip: to pass '--bogus' as a value, use '-- --bogus'\n\n" +
        `Usage: x run ${usage} [PATHS]...` +
        CLAP_FOOTER,
    )
  })
})

// A clap leaf with the groups clap's derive makes beside a required option: a
// one-member group, a group holding a member this grammar leaves out (named as
// clap prints it), an optional operand and one clap lets go empty.
const VALUED = new GroupedCommand({
  name: 'copy',
  groups: [['--mailbox'], ['--json', '--plain']],
  emptyOperands: ['EXTRA'],
  arguments: [
    new Argument(['-j', '--json'], { action: 'store_true' }),
    new Argument('--quiet', { action: 'store_true' }),
    new Argument(['-m', '--mailbox'], { metavar: 'NAME' }),
    new Argument(['-t', '--to'], { required: true, metavar: 'NAME' }),
    new Argument(['-f', '--from'], { metavar: 'NAME' }),
    new Argument('SOURCE', { nargs: '?' }),
    new Argument('EXTRA', { nargs: '*' }),
  ],
})
const SLOTS = '[SOURCE] [EXTRA]...'

describe('clap value refusals', () => {
  // What clap 4.6's write_args prints for a refused `--quiet=x`: every
  // required option first, given or not, then the options clap has taken,
  // the flag, the groups in the order a member was typed, then the operand
  // slots. clap commits a value only when it reads the next argument, so an
  // option whose value is the last word, or the operand typed last, is not
  // counted; a committed operand is angled unless it may be empty.
  it.each([
    ['nothing-typed', [], `--to <NAME> --quiet ${SLOTS}`],
    ['required-pending', ['-f', 'B', '--to', 'A'], `--to <NAME> --from <NAME> --quiet ${SLOTS}`],
    ['option-pending', ['--to', 'A', '-f', 'B'], `--to <NAME> --quiet ${SLOTS}`],
    ['flag-typed-twice', ['--quiet'], `--to <NAME> --quiet ${SLOTS}`],
    ['cluster-option-pending', ['-jf', 'B'], `--to <NAME> --quiet <--json|--plain> ${SLOTS}`],
    ['operand-pending', ['s'], `--to <NAME> --quiet ${SLOTS}`],
    [
      'operands-committed',
      ['s', 'e', '--json'],
      '--to <NAME> --quiet <--json|--plain> <SOURCE> [EXTRA]...',
    ],
    [
      'operand-run-committed',
      ['s', 'e', 'e', '--json'],
      '--to <NAME> --quiet <--json|--plain> <SOURCE> [EXTRA]...',
    ],
    [
      'groups-in-typed-order',
      ['--json', '-m', 'M', '--from=B'],
      `--to <NAME> --from <NAME> --quiet <--json|--plain> <--mailbox <NAME>> ${SLOTS}`,
    ],
  ])('names what clap holds: %s', (_name, argv, usage) => {
    expect(clapValueRefusal('x copy', VALUED, [...argv, '--quiet=x'], argv.length)).toBe(
      "error: unexpected value 'x' for '--quiet' found; no more were expected\n\n" +
        `Usage: x copy ${usage}` +
        CLAP_FOOTER,
    )
  })

  // The required group stands before the others, a member typed shows only
  // inside it, and a node that needs a verb closes the line with one.
  it('puts the required group first and a verb last', () => {
    const refused = clapValueRefusal('x run', GROUPED, ['-p', 'a', 'f', '--update-all=x'], 3, true)
    expect(refused.split('\n')[2]).toBe(
      `Usage: x run --lang <LANG> --update-all ${GROUP} <FILE> [PATHS]... <COMMAND>`,
    )
  })

  // Every operand of a run into one slot is held together until clap reads
  // the next argument, so the slot stays square however many were typed.
  it('holds a run of operands into one slot', () => {
    const refused = clapValueRefusal('x run', GROUPED, ['f', 'a', 'b', '--update-all=x'], 3)
    expect(refused.split('\n')[2]).toBe(
      `Usage: x run --lang <LANG> --update-all ${GROUP} <FILE> [PATHS]...`,
    )
  })

  // A glob can put thousands of paths before the refused flag. Where an
  // option was first typed only moves forward as the line grows, and the
  // operands come from the whole line's parse, so the refusal halves the
  // line's prefixes rather than parsing one per word: 2,000 paths, an option
  // typed halfway, take a few dozen parses, not 2,000 growing ones.
  it('parses a long line a few dozen times', () => {
    const paths = Array.from({ length: 1000 }, (_, n) => `f${String(n)}`)
    const argv = [...paths, '-p', 'a', ...paths, '--update-all=x']
    vi.mocked(parseCommand).mockClear()
    const refused = clapValueRefusal('x run', GROUPED, argv, argv.length - 1)
    expect(refused.split('\n')[2]).toBe(
      `Usage: x run --lang <LANG> --update-all ${GROUP} <FILE> <PATHS>...`,
    )
    expect(vi.mocked(parseCommand).mock.calls.length).toBeLessThan(60)
  })

  // A prefix that stops inside an option's values reads a value as an operand,
  // so the operands are placed by the whole line's parse. These are what clap
  // 4.6.7 prints for a leaf whose --two takes two values and whose FILE may be
  // left out: a file typed last is still pending, so its slot stays square,
  // and the option names its value once for each it takes.
  const two = new CommandSpec({
    name: 'x',
    arguments: [
      new Argument('--two', { nargs: 2, metavar: 'V' }),
      new Argument('FILE', { nargs: '?' }),
    ],
  })
  it.each([
    ['file pending', ['--two', 'a', 'b', 'f'], 'Usage: x --two <V> <V> --help [FILE]'],
    ['no file', ['--two', 'a', 'b'], 'Usage: x --help [FILE]'],
    ['file typed first', ['f', '--two', 'a', 'b'], 'Usage: x --help <FILE>'],
    ['one value', ['--two', 'a'], 'Usage: x --help [FILE]'],
  ])('places operands by the whole line: %s', (_name, argv, usage) => {
    const refused = clapValueRefusal('x', two, [...argv, '--help=x'], argv.length)
    expect(refused.split('\n')[2]).toBe(usage)
  })
})

// What a himalaya leaf answers a bad line with, walked and parsed the way
// the executor runs it.
function himalayaRefusal(words: string[]): [string, number] {
  const result = walk('himalaya', HIMALAYA.spec, words)
  if (result.leaf === null) throw new Error(`no leaf for ${words.join(' ')}`)
  const prog = ['himalaya', ...result.path].join(' ')
  const grammar = leafParse(HIMALAYA.spec, result.leaf, result.path)
  const parsed = parseFlags(
    [...result.argv],
    grammar.spec,
    prog,
    '/',
    undefined,
    grammar.unknownIsOperand,
    grammar.abbreviations,
  )
  const error = clapArgumentRefusal(prog, grammar.spec, parsed, result.argv, grammar.mirageHelp)
  if (error !== null) return [DEC.decode(error), 2]
  const refusal = optionError(prog, parsed)
  if (refusal === null) throw new Error(`no refusal for ${words.join(' ')}`)
  const [msg, code, shown] = leafRefusal(
    UsageStyle.CLAP,
    refusal[0],
    parsed,
    result.path.join(' '),
    result.leaf,
    prog,
    result.argv,
  )
  expect(shown).toBeNull()
  return [DEC.decode(msg), code]
}

// Each line and what the real himalaya 2.2.1 answers it with: a bad value
// names the option with its placeholder, an unknown option prints the
// leaf's usage line (with a tip where a `--` slot could take it), a missing
// required option echoes the operand slots, angled once typed, and a value on
// a flag names the groups a typed member opened (integ's
// hm_flag_value_names_a_given_required_option_first and
// hm_flag_value_names_groups_in_the_order_typed).
describe('clap leaf refusals', () => {
  it.each([
    [
      ['mailbox', 'list', '--counts', '--counts', '--help'],
      "error: the argument '--counts' cannot be used multiple times\n\nUsage: himalaya mailbox list [OPTIONS]" +
        CLAP_FOOTER,
    ],
    [
      ['mailbox', 'list', '--bad', '--counts', '--counts', '--help'],
      "error: unexpected argument '--bad' found\n\nUsage: himalaya mailbox list [OPTIONS]" +
        CLAP_FOOTER,
    ],
    [
      ['mailbox', 'list', 'extra', '--help'],
      "error: unexpected argument 'extra' found\n\nUsage: himalaya mailbox list [OPTIONS]" +
        CLAP_FOOTER,
    ],
    [
      ['envelope', 'list', '-p'],
      "error: a value is required for '--page <N>' but none was supplied" + CLAP_FOOTER,
    ],
    [
      ['envelope', 'list', '--page', 'x'],
      "error: invalid value 'x' for '--page <N>': invalid digit found in string" + CLAP_FOOTER,
    ],
    [
      ['flag', 'add', '1', '-f', 'nope'],
      "error: invalid value 'nope' for '--flag <FLAG>'\n" +
        '  [possible values: seen, answered, flagged, draft]' +
        CLAP_FOOTER,
    ],
    [
      ['envelope', 'list', '--bogus'],
      "error: unexpected argument '--bogus' found\n\nUsage: himalaya envelope list [OPTIONS]" +
        CLAP_FOOTER,
    ],
    [
      ['message', 'send', '--bogus'],
      "error: unexpected argument '--bogus' found\n\n" +
        "  tip: to pass '--bogus' as a value, use '-- --bogus'\n\n" +
        'Usage: himalaya message send [OPTIONS] [-- <MESSAGE>...]' +
        CLAP_FOOTER,
    ],
    [
      ['message', 'copy', '1'],
      'error: the following required arguments were not provided:\n  --to <NAME>\n\n' +
        'Usage: himalaya message copy --to <NAME> <MESSAGE-IDS>...' +
        CLAP_FOOTER,
    ],
    [
      ['message', 'copy'],
      'error: the following required arguments were not provided:\n  --to <NAME>\n\n' +
        'Usage: himalaya message copy --to <NAME> [MESSAGE-IDS]...' +
        CLAP_FOOTER,
    ],
    [
      ['message', 'copy', '--to', 'A', '-f', 'INBOX', '--json=x'],
      "error: unexpected value 'x' for '--json' found; no more were expected\n\n" +
        'Usage: himalaya message copy --to <NAME> --json [MESSAGE-IDS]...' +
        CLAP_FOOTER,
    ],
    [
      ['flag', 'add', '1', '--flag=seen', '--json=x'],
      "error: unexpected value 'x' for '--json' found; no more were expected\n\n" +
        'Usage: himalaya flag add --json <MESSAGE-IDS> <--flag <FLAG>>' +
        CLAP_FOOTER,
    ],
    [
      ['message', 'send', '--json=x'],
      "error: unexpected value 'x' for '--json' found; no more were expected\n\n" +
        'Usage: himalaya message send --json [-- <MESSAGE>...]' +
        CLAP_FOOTER,
    ],
  ])('%j answers as himalaya does', (words, message) => {
    expect(himalayaRefusal(words)).toEqual([message, 2])
  })

  it('refuses an operand typed without its double dash', () => {
    const send = findNode(HIMALAYA.spec, ['message', 'send'])
    if (send === null) throw new Error('no message send')
    const prog = 'himalaya message send'
    const stray = clapStrayOperand(prog, send.node, ['hello'], ['hello'])
    expect(stray === null ? null : DEC.decode(stray)).toBe(
      "error: unexpected argument 'hello' found\n\n" +
        'Usage: himalaya message send [OPTIONS] [-- <MESSAGE>...]' +
        CLAP_FOOTER,
    )
    expect(clapStrayOperand(prog, send.node, ['hello'], ['--', 'hello'])).toBeNull()
  })
})

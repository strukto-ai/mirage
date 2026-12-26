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

import { VERSION_OPTION } from '../../constants.ts'
import { Argument, CommandSpec } from '../../../spec/types.ts'
import { CLI, CLIHandler, HelpCommandRoot, lazyVerb } from '../../types.ts'
import type { PathSpec } from '../../../../types.ts'
import { type CommandOutput, IOResult } from '../../../../io/types.ts'
import type { CommandFnResult, Context } from '../../../config.ts'
import { argumentDest, compileSpec } from '../../../spec/compile.ts'
import { INT_VALUE, flagKwargName } from '../../../spec/constants.ts'
import type { ParsedCommand } from '../../../../workspace/executor/command/types.ts'
import { FlagView } from '../../../spec/flag_view.ts'
import { encodeText } from '../../../../shell/bytes.ts'
import { findChild } from '../../walk.ts'

// Descriptions and argument help as OfficeCLI 1.0.161 (iOfficeAI,
// Apache-2.0) prints them; mirage serves its .xlsx commands and reads
// .docx and .pptx files.
export const FILE = new Argument('FILE', {
  type: 'path',
  metavar: 'file',
  help: 'Office document path (required even with open/close mode)',
})

export const JSON_FLAG = new Argument('--json', {
  action: 'store_true',
  help: 'Output as JSON (AI-friendly)',
})

function invalidProperty(flags: FlagView): CommandOutput | null {
  for (const prop of flags.asList('prop')) {
    const sep = prop.indexOf('=')
    if (sep >= 0 && prop.slice(0, sep).trim()) continue
    if (sep < 0 && prop.startsWith('--')) {
      const message = `Error: Unrecognized option '${prop}'.\n`
      return [null, new IOResult({ exitCode: 1, stderr: encodeText(message) })]
    }
    const problem =
      `Invalid --prop '${prop}': ` +
      (sep < 0 ? 'expected key=value.' : 'key is empty. Use key=value (e.g. --prop name=Title).')
    if (flags.asBool('json')) {
      const error =
        sep < 0
          ? {
              error: problem,
              code: 'invalid_argument',
              suggestion: `Write --prop ${prop}=<value>, or quote a value that contains spaces (--prop text="a b").`,
            }
          : { error: problem, code: 'invalid_value' }
      return [
        encodeText(JSON.stringify({ success: false, error }, null, 2) + '\n'),
        new IOResult({ exitCode: 1 }),
      ]
    }
    return [null, new IOResult({ exitCode: 1, stderr: encodeText(`Error: ${problem}\n`) })]
  }
  return null
}

class OfficeCommandRoot extends HelpCommandRoot {
  override formatHelp(name: string, spec: CommandSpec): string {
    return commandHelp(name, spec)
  }

  override argumentError(
    name: string,
    spec: CommandSpec,
    parsed: ParsedCommand,
  ): CommandOutput | null {
    let error = this.optionError(spec, parsed)
    let prefix = ''
    if (error === null && parsed.optionErrorKinds.length === 0) {
      const count = parsed.paths.length + parsed.texts.length - compileSpec(spec).positional.length
      if (count > 0 && spec.name !== 'set' && spec.name !== 'add') {
        prefix = '\n'
        const words = parsed.texts.length ? parsed.texts : parsed.paths.map((path) => path.rawPath)
        error = words
          .slice(-count)
          .map((word) => `Unrecognized command or argument '${word}'.`)
          .join('\n')
      }
    }
    if (error === null) {
      if (
        ['set', 'add', 'move'].includes(spec.name) &&
        !parsed.optionErrorKinds.length &&
        !parsed.missingRequiredOperands.length
      )
        return invalidProperty(new FlagView(parsed.flagKwargs, spec))
      return null
    }
    return [
      encodeText(prefix + commandHelp(name, spec)),
      new IOResult({ exitCode: 1, stderr: encodeText(`${error}\n\n`) }),
    ]
  }

  private optionError(spec: CommandSpec, parsed: ParsedCommand): string | null {
    const first = parsed.optionErrorKinds[0]
    if (first === 'needs_value')
      return `Required argument missing for option: '${parsed.needsValueOptions[0] ?? ''}'.`
    if (first !== undefined && first !== 'int') return null
    const flags = new FlagView(parsed.flagKwargs, spec)
    for (const opt of compileSpec(spec).options) {
      if (opt.action !== 'store') continue
      const dest = argumentDest(opt)
      const key = flagKwargName(dest)
      const count = flags.places(key).length
      if (count > 1)
        return `Option '${dest}' expects a single argument but ${String(count)} were provided.`
      if (opt.type === 'int' && count > 0) {
        const raw = flags.asStr(key)
        if (raw === undefined) continue
        if (!INT_VALUE.test(raw) || Number(raw) < -(2 ** 31) || Number(raw) >= 2 ** 31) {
          const expected = dest === '--depth' ? 'System.Int32' : 'System.Nullable`1[System.Int32]'
          return `Cannot parse argument '${raw}' for option '${dest}' as expected type '${expected}'.`
        }
      }
    }
    return null
  }

  override formatError(name: string, argv: readonly string[], message: string): CommandOutput {
    const child = argv[0] === undefined ? undefined : findChild(this, argv[0])
    let lines: string[]
    let page: string
    if (!child) {
      lines = [
        'Required command was not provided.',
        ...argv.map((word) => `Unrecognized command or argument '${word}'.`),
      ]
      page = (argv.length > 0 ? '\n' : '') + commandHelp(name, this)
    } else {
      const missing = message.split('the following arguments are required: ')[1]
      let count = missing ? missing.trim().split(', ').length : 0
      const unknown =
        message.includes("unrecognized option '") || message.includes("invalid option -- '")
      if (unknown && argv.length === 2) {
        // Count the filename slot for diagnostics without running a writer.
        count =
          child.arguments.filter((arg) => !arg.names[0]?.startsWith('-') && arg.nargs !== '?')
            .length - 1
      }
      page = commandHelp(name, child)
      const line = message.split('\n')[0] ?? ''
      if (count > 0) {
        lines = Array<string>(count).fill(`Required argument missing for command: '${child.name}'.`)
      } else if (unknown) {
        const option = line.split("unrecognized option '")[1]
        const word = option?.replace(/'$/, '') ?? argv.at(-1) ?? ''
        if (['add', 'set'].includes(child.name) || argv.length === 2) {
          const error = `Error: Unrecognized option '${word}'.\n`
          return [null, new IOResult({ exitCode: 1, stderr: encodeText(error) })]
        }
        lines = [`Unrecognized command or argument '${word}'.`]
        page = '\n' + page
      } else {
        const prefix = `${name} ${child.name}: `
        lines = [line.startsWith(prefix) ? line.slice(prefix.length) : line]
      }
    }
    return [
      encodeText(page),
      new IOResult({ exitCode: 1, stderr: encodeText(lines.join('\n') + '\n\n') }),
    ]
  }
}

export const OFFICECLI = new CLI({
  spec: new OfficeCommandRoot({
    name: 'officecli',
    allowAbbrev: false,
    arguments: [VERSION_OPTION],
    description: 'officecli: AI-friendly CLI for Office documents (.docx, .xlsx, .pptx)',
    epilog: 'Schema reference: officecli help <format> [verb] [element] [--json]',
    subcommands: [
      new CommandSpec({
        name: 'help',
        allowAbbrev: false,
        allowDashedOperands: true,
        description: 'Show the OfficeCLI schema reference for docx, xlsx and pptx',
        arguments: [
          new Argument('FORMAT', {
            nargs: '?',
            metavar: 'format',
            help: 'docx, xlsx, pptx, a command, or all',
          }),
          new Argument('TOPIC', {
            nargs: '?',
            metavar: 'verb-or-element',
            help: 'add, set, get, query, remove, or an element name',
          }),
          new Argument('ELEMENT', {
            nargs: '?',
            metavar: 'element',
            help: 'Element to inspect for the given verb',
          }),
          JSON_FLAG,
          new Argument('--jsonl', {
            action: 'store_true',
            help: 'Emit one JSON object per line for help all',
          }),
        ],
      }),
      new CommandSpec({
        name: 'create',
        allowAbbrev: false,
        description: 'Create a blank Office document',
        arguments: [
          new Argument('FILE', {
            type: 'path',
            metavar: 'file',
            help: 'Output file path (.docx, .xlsx, .pptx)',
          }),
          new Argument('--force', { action: 'store_true', help: 'Overwrite an existing file.' }),
          JSON_FLAG,
        ],
      }),
      new CommandSpec({
        name: 'raw',
        allowAbbrev: false,
        allowDashedOperands: true,
        description: 'View raw XML of a document part',
        arguments: [
          FILE,
          new Argument('PART', {
            nargs: '?',
            metavar: 'part',
            help: 'Document part or package XML path',
          }),
          new Argument('--start', { type: 'int', help: 'Start row number (Excel sheets only)' }),
          new Argument('--end', { type: 'int', help: 'End row number (Excel sheets only)' }),
          new Argument('--cols', { help: 'Column filter, comma-separated (Excel only)' }),
          JSON_FLAG,
        ],
      }),
      new CommandSpec({
        name: 'get',
        allowAbbrev: false,
        allowDashedOperands: true,
        description: 'Get a document node by path',
        arguments: [
          FILE,
          new Argument('PATH', { nargs: '?', metavar: 'path', help: 'DOM path [default: /]' }),
          new Argument('--depth', {
            type: 'int',
            metavar: 'depth',
            help: 'Depth of child nodes to include [default: 1]',
          }),
          JSON_FLAG,
        ],
      }),
      new CommandSpec({
        name: 'query',
        allowAbbrev: false,
        description: 'Query document elements with CSS-like selectors',
        arguments: [
          FILE,
          new Argument('SELECTOR', {
            metavar: 'selector',
            help: "CSS-like selector: element type, [attribute] predicates with = != ~= > < >= <= and and/or, '>' child combinator, ',' union, and a positional [N]",
          }),
          JSON_FLAG,
          new Argument('--find', {
            metavar: 'find',
            help: 'Filter results to elements containing this text (case-insensitive substring)',
          }),
        ],
      }),
      new CommandSpec({
        name: 'set',
        allowAbbrev: false,
        description: "Modify a document node's properties",
        arguments: [
          FILE,
          new Argument('PATH', { metavar: 'path', help: 'DOM path to the element' }),
          new Argument('--prop', {
            action: 'extend',
            nargs: '+',
            metavar: 'prop',
            help: 'Property to set (key=value)',
          }),
          JSON_FLAG,
        ],
      }),
      new CommandSpec({
        name: 'add',
        allowAbbrev: false,
        description: 'Add a new element to the document',
        arguments: [
          FILE,
          new Argument('PARENT', {
            metavar: 'parent',
            help: "Parent DOM path. Conventions per handler: docx uses /body (or /body/p[N] for nested adds); xlsx uses /Sheet1 (or any sheet name); pptx slide uses '/' (slides hang off the presentation root), pptx shape uses /slide[N]. Wrap paths containing brackets in single quotes for zsh: '/slide[1]'.",
          }),
          new Argument('--type', {
            metavar: 'type',
            help: 'Element type to add (e.g. paragraph, run, table, sheet, row, cell, slide, shape, picture, diagram/flowchart, ole, video)',
          }),
          new Argument('--from', {
            metavar: 'from',
            help: 'Copy from an existing element path (e.g. /slide[1]/shape[2])',
          }),
          new Argument('--index', {
            type: 'int',
            metavar: 'index',
            help: 'Insert position (0-based). If omitted, appends to end',
          }),
          new Argument('--after', {
            metavar: 'after',
            help: 'Insert after the element at this path (e.g. p[@paraId=1A2B3C4D])',
          }),
          new Argument('--before', {
            metavar: 'before',
            help: 'Insert before the element at this path',
          }),
          new Argument('--prop', {
            action: 'extend',
            nargs: '+',
            metavar: 'prop',
            help: 'Property to set (key=value, e.g. --prop src=image.png --prop width=6in)',
          }),
          JSON_FLAG,
          new Argument('--force', {
            action: 'store_true',
            help: 'Force write even if document is protected',
          }),
        ],
      }),
      new CommandSpec({
        name: 'remove',
        allowAbbrev: false,
        description: 'Remove an element from the document',
        arguments: [
          FILE,
          new Argument('PATH', { metavar: 'path', help: 'DOM path of the element to remove' }),
          JSON_FLAG,
        ],
      }),
      new CommandSpec({
        name: 'move',
        allowAbbrev: false,
        description: 'Move an element to a new position or parent',
        arguments: [
          FILE,
          new Argument('PATH', { metavar: 'path', help: 'DOM path of the element to move' }),
          new Argument('--to', {
            metavar: 'to',
            help: 'Target parent path. If omitted, reorders within the current parent',
          }),
          new Argument('--index', {
            type: 'int',
            metavar: 'index',
            help: 'Insert position (0-based) among the remaining siblings after the element is detached — moving p[1] to --index 2 in [P1,P2,P3,P4] gives [P2,P3,P1,P4]. If omitted, appends to end',
          }),
          new Argument('--after', {
            metavar: 'after',
            help: 'Move after the element at this path',
          }),
          new Argument('--before', {
            metavar: 'before',
            help: 'Move before the element at this path',
          }),
          new Argument('--prop', {
            action: 'extend',
            nargs: '+',
            metavar: 'prop',
            help: 'Property to set on the move (e.g. --prop trackChange.author=Alice for tracked moves)',
          }),
          JSON_FLAG,
        ],
      }),
      new CommandSpec({
        name: 'swap',
        allowAbbrev: false,
        description: 'Swap two elements in the document',
        arguments: [
          new Argument('FILE', { type: 'path', metavar: 'file', help: 'Office document path' }),
          new Argument('PATH1', { metavar: 'path1', help: 'DOM path of the first element' }),
          new Argument('PATH2', { metavar: 'path2', help: 'DOM path of the second element' }),
          JSON_FLAG,
        ],
      }),
      new CommandSpec({
        name: 'batch',
        allowAbbrev: false,
        description: 'Execute multiple commands from a JSON array in a single pass',
        arguments: [
          new Argument('FILE', { type: 'path', metavar: 'file', help: 'Office document path' }),
          new Argument('--input', {
            type: 'path',
            metavar: 'input',
            help: 'JSON file containing batch commands. If omitted, reads from stdin',
          }),
          new Argument('--commands', {
            metavar: 'commands',
            help: 'Inline JSON array of batch commands (alternative to --input or stdin)',
          }),
          new Argument('--force', {
            action: 'store_true',
            help: 'Deprecated alias for the default continue-on-error mode (kept for compatibility)',
          }),
          new Argument('--stop-on-error', {
            action: 'store_true',
            help: 'Abort the batch as soon as any command fails',
          }),
          new Argument('--best-effort', {
            action: 'store_true',
            help: 'Apply the items that succeed even when others fail. Default: any failure rolls back the whole batch',
          }),
          JSON_FLAG,
        ],
      }),
    ],
  }),
  handlers: {
    help: new CLIHandler({ fn: runHelp }),
    create: new CLIHandler({
      fn: lazyVerb(async () => (await import('./run.ts')).runCommand),
      write: true,
    }),
    raw: new CLIHandler({ fn: lazyVerb(async () => (await import('./run.ts')).runCommand) }),
    get: new CLIHandler({ fn: lazyVerb(async () => (await import('./run.ts')).runCommand) }),
    query: new CLIHandler({ fn: lazyVerb(async () => (await import('./run.ts')).runCommand) }),
    set: new CLIHandler({
      fn: lazyVerb(async () => (await import('./run.ts')).runCommand),
      write: true,
    }),
    add: new CLIHandler({
      fn: lazyVerb(async () => (await import('./run.ts')).runCommand),
      write: true,
    }),
    remove: new CLIHandler({
      fn: lazyVerb(async () => (await import('./run.ts')).runCommand),
      write: true,
    }),
    move: new CLIHandler({
      fn: lazyVerb(async () => (await import('./run.ts')).runCommand),
      write: true,
    }),
    swap: new CLIHandler({
      fn: lazyVerb(async () => (await import('./run.ts')).runCommand),
      write: true,
    }),
    batch: new CLIHandler({
      fn: lazyVerb(async () => (await import('./run.ts')).runCommand),
      write: true,
    }),
  },
})

function helpRows(title: string, rows: [string, string][]): string {
  const width = Math.max(...rows.map(([label]) => label.length))
  return (
    `${title}:\n` +
    rows.map(([label, description]) => `  ${label.padEnd(width)}  ${description}\n`).join('') +
    '\n'
  )
}

function slot(arg: Argument): string {
  return `<${arg.metavar ?? argumentDest(arg).toLowerCase()}>`
}

function commandHelp(name: string, node: CommandSpec): string {
  const root = node.subcommands.length > 0
  let description = node.description ?? ''
  const usage = [name]
  if (root) {
    description = description.replaceAll(node.name, () => name)
    if (node.epilog) description += '\n\n  ' + node.epilog.replaceAll(node.name, () => name)
    usage.push('[command]')
  } else {
    usage.push(node.name)
  }
  const operands: [string, string][] = []
  const options: [string, string][] = []
  for (const arg of node.arguments) {
    let label = argumentDest(arg)
    if (!label.startsWith('-')) {
      const operand = slot(arg)
      usage.push(arg.nargs === '?' ? `[${operand}]` : operand)
      operands.push([operand, arg.help ?? ''])
    } else if (label !== '--version') {
      if (arg.action !== 'store_true') label += ` <${arg.metavar ?? label.replace(/^-+/, '')}>`
      options.push([label, arg.help ?? ''])
    }
  }
  options.push(['-?, -h, --help', 'Show help and usage information'])
  if (root) options.push(['--version', 'Show version information'])
  let page = `Description:\n  ${description}\n\nUsage:\n  ${usage.join(' ')} [options]\n\n`
  if (operands.length > 0) page += helpRows('Arguments', operands)
  page += helpRows('Options', options)
  if (root) {
    const commands: [string, string][] = []
    for (const child of node.subcommands) {
      const slots = child.arguments.filter((arg) => !arg.names[0]?.startsWith('-')).map(slot)
      commands.push([[child.name, ...slots].join(' '), child.description ?? ''])
    }
    page += helpRows('Commands', commands)
  }
  return page
}

/** Resolve command usage from the installed grammar and schemas from OfficeCLI. */
async function runHelp(
  _client: unknown,
  _paths: PathSpec[],
  texts: string[],
  ctx: Context,
): Promise<CommandFnResult> {
  const flags = new FlagView(ctx.flags, ctx.spec ?? new CommandSpec())
  const json = flags.asBool('json')
  const jsonl = flags.asBool('jsonl')
  const root = OFFICECLI.spec
  const name = ctx.cliName ?? root.name
  if (texts.length === 0 && !(json && jsonl)) {
    const usage = commandHelp(name, root)
    return [encodeText(usage), new IOResult()]
  }
  const commands: Record<string, string> = {}
  for (const word of texts.slice(0, 2)) {
    const child = findChild(root, word.toLowerCase())
    if (child && child.name !== 'help') commands[child.name] = commandHelp(name, child)
  }
  const { officeCatalog, officeStream } = await import('./run.ts')
  const config = { name, topics: texts, json, jsonl, commands, catalog_input: true }
  return officeStream('office-help', config, [], {
    ...ctx,
    stdin: await officeCatalog(ctx.signal),
  })
}

/** @alias OFFICECLI for callers using the original export. */
export const OFFICE = OFFICECLI

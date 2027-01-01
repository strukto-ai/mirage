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

import { CLAP_VERSION_OPTION } from '../../constants.ts'
import type { ConfigClient } from '../../../../core/api/base.ts'
import { callerSignal, currentCaller } from '../../../../context/session_context.ts'
import { isFsError } from '../../../../errors/fs.ts'
import { MemoryExhausted } from '../../../../io/errors.ts'
import { checkMemory, memoryRoom } from '../../../../io/memory.ts'
import { readPrefix } from '../../../../io/cooperative.ts'
import { IOResult, type ByteSource } from '../../../../io/types.ts'
import { FileType, PathSpec, type FileStat } from '../../../../types.ts'
import { concat } from '../../../../stdlib/bytes.ts'
import type { MountView } from '../../../../view/types.ts'
import type { Files } from '../../../../workspace/files.ts'
import {
  type IgnoreSources,
  type IgnoreStack,
  Overrides,
  Verdict,
  walkCandidate,
} from '../../../builtin/rg_glob.ts'
import { GlobError } from '../../../builtin/errors.ts'
import { commandFiles } from '../../../builtin/generic_bind/files.ts'
import { dispatchedReadTree, WalkBudget, treeWalk } from '../../../../workspace/planner/walk.ts'
import { ruledOut } from '../../../builtin/generic_bind/search.ts'
import { searchTerms } from '../../../builtin/grep_pushdown.ts'
import { type IgnoreReader, dirRules, osErrorText, rootStack } from '../../../builtin/rg_scan.ts'
import { dispatchOf, linkLocation, linkView, mountView } from '../../../builtin/utils/links.ts'
import { beforeFullWalk } from '../../../builtin/utils/tree.ts'
import type { CommandFnResult, Context } from '../../../types.ts'
import { UsageError } from '../../../errors.ts'
import { argumentDest, compileSpec } from '../../../spec/compile.ts'
import { flagKwargName } from '../../../spec/constants.ts'
import { FlagView } from '../../../spec/flag_view.ts'
import type { CommandSpec } from '../../../spec/types.ts'
import { Argument, UsageStyle } from '../../../spec/types.ts'
import { classify } from '../../../../errors/classify.ts'
import { posixErrno, posixPhrase } from '../../../../errors/posix.ts'
import { clapConflict, clapMissing } from '../../refusal.ts'
import { CLI, CLIHandler, DefaultCommandRoot, GroupedCommand } from '../../types.ts'
import { AstGrepConfig } from './config.ts'
import {
  EngineError,
  processor,
  type ReplyOf,
  type Request,
  type Rules,
  type Run,
  type Values,
} from './engine.ts'
import { rstripSlash } from '../../../../stdlib/str.ts'
import { getLogger } from '../../../../utils/log.ts'
import { encodeText } from '../../../../shell/bytes.ts'
import type { WalkCall } from '../../../../workspace/planner/types.ts'

const logger = getLogger('mirage.commands.cli.builtin.ast_grep')

// A fixed token a mount's search is asked for: printable ASCII on one line.
const PLAIN = /^[\x20-\x7e]+$/
const LANGUAGES = new Map([
  ['go', 'Go'],
  ['golang', 'Go'],
  ['java', 'Java'],
  ['js', 'JavaScript'],
  ['jsx', 'JavaScript'],
  ['javascript', 'JavaScript'],
  ['markdown', 'Markdown'],
  ['md', 'Markdown'],
  ['py', 'Python'],
  ['python', 'Python'],
  ['rs', 'Rust'],
  ['rust', 'Rust'],
  ['ts', 'TypeScript'],
  ['typescript', 'TypeScript'],
  ['tsx', 'Tsx'],
])
const EXTENSIONS = new Map([
  ['go', 'Go'],
  ['java', 'Java'],
  ['js', 'JavaScript'],
  ['jsx', 'JavaScript'],
  ['mjs', 'JavaScript'],
  ['cjs', 'JavaScript'],
  ['markdown', 'Markdown'],
  ['md', 'Markdown'],
  ['py', 'Python'],
  ['py3', 'Python'],
  ['pyi', 'Python'],
  ['bzl', 'Python'],
  ['bazel', 'Python'],
  ['rs', 'Rust'],
  ['ts', 'TypeScript'],
  ['mts', 'TypeScript'],
  ['cts', 'TypeScript'],
  ['tsx', 'Tsx'],
])
// Languages ast-grep outlines that this build has no grammar for.
const UNBUNDLED_EXTENSIONS = new Set([
  'c',
  'h',
  'cc',
  'hpp',
  'cpp',
  'c++',
  'hh',
  'cxx',
  'cu',
  'ino',
  'cs',
  'kt',
  'ktm',
  'kts',
  'php',
  'rb',
  'rbw',
  'gemspec',
  'swift',
])
// Languages ast-grep parses and ships no outline rules for: a file of one
// named on the line is outlined as nothing found, a grammar or not.
const UNOUTLINED_EXTENSIONS = new Set([
  'bash',
  'bats',
  'cgi',
  'command',
  'env',
  'fcgi',
  'ksh',
  'sh',
  'tmux',
  'tool',
  'zsh',
  'css',
  'scss',
  'dart',
  'ex',
  'exs',
  'hs',
  'hcl',
  'nomad',
  'tf',
  'tfvars',
  'workflow',
  'html',
  'htm',
  'xhtml',
  'json',
  'lua',
  'nix',
  'scala',
  'sc',
  'sbt',
  'sol',
  'yaml',
  'yml',
  'zig',
])
// The names, matched without case, of the languages ast-grep 0.51.3 knows
// that this build has no grammar for.
const UNBUNDLED_LANGUAGES = new Set([
  'bash',
  'c',
  'cc',
  'c++',
  'cpp',
  'cxx',
  'cs',
  'csharp',
  'css',
  'dart',
  'ex',
  'elixir',
  'hs',
  'haskell',
  'hcl',
  'html',
  'json',
  'kotlin',
  'kt',
  'lua',
  'markdown',
  'md',
  'nix',
  'php',
  'rb',
  'ruby',
  'scala',
  'sol',
  'solidity',
  'swift',
  'yaml',
  'yml',
  'zig',
])

const SITE = 'https://ast-grep.github.io'
// How Rust's read_to_string words source that is not UTF-8.
const UNREADABLE = 'stream did not contain valid UTF-8'
const STRICTNESS = ['cst', 'smart', 'ast', 'relaxed', 'signature', 'template']
// The option pairs ast-grep 0.51.3's clap grammar refuses together, and the
// options one option requires, per verb.
const CONFLICTS = new Map<string, readonly (readonly [string, string])[]>([
  [
    'run',
    [
      ['--pattern', '--kind'],
      ['--selector', '--kind'],
      ['--strictness', '--kind'],
      ['--files-with-matches', '--update-all'],
    ],
  ],
  ['scan', [['--rule', '--inline-rules']]],
])
const REQUIRES = new Map<string, readonly (readonly [string, string])[]>([
  [
    'run',
    [
      ['--selector', '--pattern'],
      ['--strictness', '--pattern'],
      ['--debug-query', '--lang'],
    ],
  ],
])
const REQUIRED_IF = new Map<string, readonly (readonly [string, string])[]>([
  ['run', [['--update-all', '--rewrite']]],
  ['outline', [['--stdin', '--lang']]],
])

/**
 * One of ast-grep's error contexts: the line after `Error:` (`{}` takes a
 * file), the line after `Help:`, the page under the docs site after `See
 * also:`, and the exit code it ends the run with, 0 for a warning.
 */
interface ErrorContext {
  readonly title: string
  readonly help: string
  readonly link: string | null
  readonly code: number
}

// ast-grep 0.51.3's own words for each error the CLI answers with
// (utils/error_context.rs).
const PROJECT_NOT_EXIST: ErrorContext = {
  title: 'No ast-grep project configuration is found.',
  help: 'You need to create an ast-grep project for this command. Try `ast-grep new` to create one.',
  link: '/guide/scan-project.html',
  code: 3,
}
const LANGUAGE_NOT_SPECIFIED: ErrorContext = {
  title: 'Language must be specified for code from StdIn.',
  help: 'Please use `--lang` to specify the code language.',
  link: '/guide/tooling-overview.html#parse-code-from-stdin',
  code: 3,
}
const RULE_NOT_SPECIFIED: ErrorContext = {
  title: 'Only one rule can scan code from StdIn.',
  help: 'Please use `--rule path/to/rule.yml` to choose the rule.',
  link: '/guide/tooling-overview.html#parse-code-from-stdin',
  code: 3,
}
const READ_CONFIGURATION: ErrorContext = {
  title: 'Cannot read configuration.',
  help: 'Please add an sgconfig.yml configuration file in the project root to run the scan command.',
  link: '/guide/rule-config.html',
  code: 6,
}
const PARSE_CONFIGURATION: ErrorContext = {
  title: 'Cannot parse configuration',
  help: 'The sgconfig.yml is not a valid configuration file. Please refer to doc and fix the error.',
  link: '/reference/sgconfig.html',
  code: 8,
}
const READ_RULE: ErrorContext = {
  title: 'Cannot read rule {}',
  help: 'The rule file either does not exist or cannot be opened.',
  link: '/guide/rule-config.html',
  code: 6,
}
const PARSE_RULE: ErrorContext = {
  title: 'Cannot parse rule {}',
  help: 'The file is not a valid ast-grep rule. Please refer to doc and fix the error.',
  link: '/guide/rule-config.html',
  code: 8,
}
const PARSE_PATTERN: ErrorContext = {
  title: 'Cannot parse query as a valid pattern.',
  help: 'The pattern either fails to parse or contains error. Please refer to pattern syntax guide.',
  link: '/guide/pattern-syntax.html',
  code: 8,
}
const PARSE_SELECTOR: ErrorContext = {
  title: 'Cannot parse kind as a valid selector.',
  help: "Please refer to ast-grep's ESQuery selector guide.",
  link: '/reference/rule/esquery.html',
  code: 8,
}
const WALK_RULE_DIR: ErrorContext = {
  title: 'Cannot read rule directory {}',
  help: 'The rule directory cannot be read or traversed',
  link: null,
  code: 6,
}
const DUPLICATE_RULE_ID: ErrorContext = {
  title: 'Duplicate rule id `{}` is found',
  help: 'Multiple rule files have the same id. Please add a unique `id` field to each rule.',
  link: '/guide/rule-config.html',
  code: 8,
}
const GLOB_PATTERN: ErrorContext = {
  title: 'Cannot parse glob pattern in config',
  help: 'The pattern in files/ignore is not a valid glob. Please refer to doc and fix the error.',
  link: '/guide/rule-config.html',
  code: 9,
}
const BUILD_GLOBS: ErrorContext = {
  title: 'Cannot build glob from CLI flag',
  help: 'The patterns in --globs is invalid. Please refer to doc and fix the error.',
  link: '/reference/cli.html',
  code: 9,
}
const PATTERN_HAS_ERROR: ErrorContext = {
  title: 'Pattern contains an ERROR node and may cause unexpected results.',
  help: 'ast-grep parsed the pattern but it matched nothing in this run. Try using playground to refine the pattern.',
  link: '/playground.html',
  code: 0,
}

/**
 * ast-grep's block for an error context: the notice, the help, the docs page,
 * then each error it was caused by. A warning's notice is `Warning:`.
 * Mirrors Python's `_block`.
 */
function block(context: ErrorContext, name = '', causes: readonly string[] = []): string {
  const [notice, sign] = context.code === 0 ? ['Warning:', '⚠'] : ['Error:', '✖']
  let text = `${notice} ${context.title.replace('{}', () => name)}\nHelp: ${context.help}\n`
  if (context.link !== null) text += `See also: ${SITE}${context.link}\n`
  if (causes.length > 0)
    text += `\n${sign} Caused by\n` + causes.map((cause) => `╰▻ ${cause}\n`).join('')
  return text
}

/**
 * The error that ends a run with an ast-grep block on stderr: the block, then
 * the blank line its printer ends with. Mirrors Python's `_refusal`.
 */
function refusal(context: ErrorContext, name = '', causes: readonly string[] = []): UsageError {
  return new UsageError(block(context, name, causes), context.code)
}

/** A failed read as Rust words an `io::Error`: the phrase, then the errno. */
export function osError(error: unknown): string {
  const condition = classify(error)
  if (condition === null) return error instanceof Error ? error.message : String(error)
  return `${posixPhrase(condition)} (os error ${String(posixErrno(condition))})`
}

// The format --debug-query names; the bare option is clap's default, pattern.
function debugFormat(value: unknown): string | null {
  if (value === true) return 'pattern'
  return typeof value === 'string' && value !== '' ? value : null
}

function extensionOf(path: string): string {
  const name = path.slice(path.lastIndexOf('/') + 1)
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(dot + 1) : ''
}

// The CLI accepts case and separator variants. The engine's SymbolType
// expects the canonical JSON spelling.
const OUTLINE_TYPES = new Map(
  (
    'file module namespace package class method property field constructor ' +
    'enum interface function variable constant string number boolean array ' +
    'object key null enumMember struct event operator typeParameter'
  )
    .split(' ')
    .map((name) => [name.toLowerCase(), name]),
)

function outlineSymbols(value: string | undefined): string | null {
  if (value === undefined) return null
  return value
    .split(',')
    .map((part) => {
      const name = part.trim()
      const symbol = OUTLINE_TYPES.get(name.toLowerCase().replace(/[-_]/g, ''))
      if (!symbol) throw new UsageError(`Error: Unknown outline symbol type \`${name}\``, 1)
      return symbol
    })
    .join(',')
}

const GLOBS = new Argument('--globs', {
  action: 'append',
  metavar: 'GLOBS',
  help: 'Include or exclude matching paths',
})
const PATHS = new Argument('paths', {
  nargs: '*',
  type: 'path',
  metavar: 'PATHS',
  help: 'Files or directories in the workspace',
})
const LANG = new Argument(['-l', '--lang'], {
  metavar: 'LANG',
  help: 'Go, Java, JavaScript, Markdown, Python, Rust, TypeScript or TSX',
})
const DEBUG_FORMATS = ['pattern', 'ast', 'cst', 'sexp']
const CONFIG = new Argument(['-c', '--config'], {
  type: 'path',
  metavar: 'CONFIG_FILE',
  help: 'Workspace project configuration',
})
const STDIN = new Argument('--stdin', {
  action: 'store_true',
  help: 'Read source from standard input',
})
const NO_IGNORE = new Argument('--no-ignore', {
  action: 'append',
  metavar: 'FILE_TYPE',
  choices: ['hidden', 'dot', 'exclude', 'global', 'parent', 'vcs'],
  help: 'Ignore files or hidden entries not to respect',
})
const UPDATE = new Argument(['-U', '--update-all'], {
  action: 'store_true',
  help: 'Apply rewrites',
})
// The groups clap's derive makes of ast-grep's flattened input and output
// arguments, members in its order; one this grammar leaves out is named as
// clap prints it.
const INPUT_GROUP = ['paths', '--follow', '--no-ignore', '--stdin', '--globs', '--threads <NUM>']
const OUTPUT_GROUP = [
  '--interactive',
  '--update-all',
  '--files-with-matches',
  '--json[=<STYLE>]',
  '--color <WHEN>',
  '--inspect <GRANULARITY>',
]

/**
 * Which ignore files a walk reads and whether it walks hidden entries:
 * ast-grep's defaults with every `--no-ignore` value applied. `global`
 * names git's own config, which no workspace has. `readdir` and `lstat` are
 * the walk's listing and its look at an entry without following a link,
 * answered from one read of a subtree where its mount gives one.
 */
export interface Walk {
  readonly sources: IgnoreSources
  readonly hidden: boolean
  readonly reader: IgnoreReader
  readonly readdir: WalkCall<string[]>
  readonly lstat: WalkCall<FileStat>
}

export function walkOf(off: ReadonlySet<string>, vfs: Files, maxMemory: number): Walk {
  const vcs = !off.has('vcs')
  const links = linkView(vfs)
  const [readdir, lstat] = treeWalk<string[], FileStat>(
    dispatchedReadTree(
      vfs.dispatch,
      mountView(vfs),
      links === undefined ? null : (virtual) => linkLocation(links, virtual),
      true,
    ),
    async (path, _nofollow, limit) =>
      (
        await vfs.dispatch('readdir', path, [], limit === undefined ? {} : { limit })
      )[0] as string[],
    (path) => vfs.stat(path, undefined, { nofollow: true }),
    true,
    callerSignal(),
  )
  return {
    readdir,
    lstat,
    sources: {
      vcs,
      exclude: vcs && !off.has('exclude'),
      dot: !off.has('dot'),
      custom: null,
      parents: !off.has('parent'),
      requireGit: true,
      bom: true,
      parentsByName: false,
    },
    hidden: off.has('hidden'),
    reader: {
      scopeRoot: (path) => vfs.mountOf(path) ?? '/',
      // Every walk starts its own.
      walkRoot: (path) => path,
      // ast-grep's walker goes on past an ignore file it cannot read.
      read: async (path) => {
        const file = PathSpec.fromStrPath(path)
        try {
          return (await vfs.isFile(file)) ? await read(vfs, file, maxMemory) : null
        } catch (error) {
          if (!isFsError(error)) throw error
          logger.debug?.(`ast-grep: cannot read ${path}: ${String(error)}`)
          return null
        }
      },
      names: async (dir) => {
        try {
          const [entries] = await vfs.dispatch('readdir', PathSpec.fromStrPath(dir), [], {})
          return new Set(
            (entries as string[]).map((entry) => {
              const bare = rstripSlash(entry)
              return bare.slice(bare.lastIndexOf('/') + 1)
            }),
          )
        } catch (error) {
          if (!isFsError(error)) throw error
          logger.debug?.(`ast-grep: cannot list ${dir}: ${String(error)}`)
          return null
        }
      },
    },
  }
}

/**
 * The files under `root` the walk keeps, with their shown path. `report`
 * takes a root gone when the walk starts and a directory that cannot be
 * listed, as ast-grep's walker goes on past both, and an entry gone since
 * its listing is skipped; without it they throw.
 */
async function* files(
  vfs: Files,
  root: PathSpec,
  shown: string,
  budget: WalkBudget,
  cwd: PathSpec,
  globs: Overrides,
  walk: Walk,
  report: ((text: string) => void) | null = null,
): AsyncGenerator<[PathSpec, string]> {
  let top: FileStat
  try {
    top = await vfs.stat(root)
  } catch (error) {
    if (!isFsError(error) || report === null) throw error
    report(`ERROR: ${shown}: ${osErrorText(error)}\n`)
    return
  }
  if (top.type === FileType.FILE) {
    yield [root, shown]
    return
  }
  const pending: [PathSpec, string, IgnoreStack][] = [
    [root, shown, await rootStack(root.virtual, walk.sources, walk.reader)],
  ]
  for (let entry = pending.pop(); entry !== undefined; entry = pending.pop()) {
    const [path, display, stack] = entry
    let stat: FileStat
    try {
      stat = path === root ? top : await walk.lstat(path, true)
    } catch (error) {
      if (!isFsError(error) || report === null) throw error
      logger.debug?.(`ast-grep: ${path.virtual} is gone: ${String(error)}`)
      continue
    }
    const isDir = stat.type === FileType.DIRECTORY
    if (path !== root) {
      let verdict = globs.verdict(walkCandidate(display, cwd.virtual), isDir)
      if (verdict === Verdict.NONE) verdict = stack.verdict(path.virtual, isDir)
      if (
        verdict === Verdict.IGNORE ||
        (verdict === Verdict.NONE && !walk.hidden && path.virtual.split('/').pop()?.startsWith('.'))
      )
        continue
    }
    if (stat.type === FileType.FILE) yield [path, display]
    else if (isDir && budget.opens(path.virtual)) {
      const limit = budget.listingLimit(path.virtual)
      let children: string[]
      try {
        children = await walk.readdir(path, false, limit ?? undefined)
      } catch (error) {
        if (!isFsError(error) || report === null) throw error
        report(`ERROR: ${display}: ${osErrorText(error)}\n`)
        continue
      }
      const selected: [PathSpec, string][] = []
      const names = new Set<string>()
      for (const child of children) {
        if (!budget.spend(path.virtual)) break
        const bare = rstripSlash(child)
        const name = bare.slice(bare.lastIndexOf('/') + 1)
        names.add(name)
        selected.push([
          PathSpec.fromStrPath(child),
          display ? display.replace(/\/$/, '') + '/' + name : name,
        ])
      }
      if (!budget.stopped.length) {
        const own = await dirRules(path.virtual, names, walk.sources, walk.reader)
        const below = own === null ? stack : stack.within(own)
        for (const [child, shown] of selected.reverse()) pending.push([child, shown, below])
      }
    }
    const stopped = budget.stopped[0]
    if (stopped !== undefined) throw new UsageError(`ast-grep: ${stopped}`, 1)
  }
}

async function read(
  vfs: Files,
  path: PathSpec | null,
  maxMemory: number,
  stdin?: ByteSource | null,
): Promise<Uint8Array> {
  const limit = Math.min(maxMemory, memoryRoom() ?? maxMemory)
  const data =
    path === null
      ? await readPrefix(stdin ?? new Uint8Array(), limit + 1)
      : await vfs.read(path, { size: limit + 1, raw: true })
  if (data.length > limit) throw new MemoryExhausted()
  return data
}

/**
 * The project a line runs under: its configuration file, and its rule
 * directories, null when the configuration asks for more than this build
 * reads.
 */
interface Project {
  readonly config: PathSpec
  readonly ruleDirs: string[] | null
}

export type Process = ReturnType<typeof processor>

/** One request of the engine, in the room the workspace's memory budget leaves. */
function engine<V extends string>(
  process: Process,
  options: Request<V>,
  data: Uint8Array,
): Promise<ReplyOf<V>> {
  return process(options, data, memoryRoom() ?? Number.MAX_SAFE_INTEGER)
}

/**
 * A configuration or rule file's text, refused in ast-grep's words when it
 * cannot be read or is not UTF-8.
 */
async function fileText(
  vfs: Files,
  path: PathSpec,
  context: ErrorContext,
  name: string,
  maxMemory: number,
): Promise<string> {
  let data: Uint8Array
  try {
    data = await read(vfs, path, maxMemory)
  } catch (error) {
    if (!isFsError(error)) throw error
    throw refusal(context, name, [osError(error)])
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(data)
  } catch (error) {
    logger.debug?.(`ast-grep: ${path.virtual} is not UTF-8: ${String(error)}`)
    throw refusal(context, name, [UNREADABLE])
  }
}

/**
 * The project configuration every verb reads before it runs, as ast-grep
 * does: the file `--config` names, else the nearest `sgconfig.yml`, or
 * `sgconfig.yaml` beside none, at or above the working directory up to its
 * mount's root; null when there is none. One that cannot be read or parsed
 * fails any verb.
 */
async function project(
  vfs: Files,
  cwd: PathSpec,
  config: PathSpec | undefined,
  process: Process,
  maxMemory: number,
): Promise<Project | null> {
  let file = config
  let folder = cwd
  const top = vfs.mountOf(cwd) ?? '/'
  while (file === undefined) {
    for (const name of ['sgconfig.yml', 'sgconfig.yaml'])
      if (file === undefined && (await vfs.exists(folder.join(name)))) file = folder.join(name)
    if (file === undefined && (folder.virtual === '/' || folder.virtual === top)) return null
    folder = folder.parent
  }
  const text = await fileText(vfs, file, READ_CONFIGURATION, '', maxMemory)
  try {
    const reply = await engine(process, { verb: 'config' }, new TextEncoder().encode(text))
    return { config: file, ruleDirs: reply.values }
  } catch (error) {
    if (!(error instanceof EngineError)) throw error
    if (error.unsupported) {
      logger.debug?.(`ast-grep: ${file.virtual}: ${error.message}`)
      return { config: file, ruleDirs: null }
    }
    throw refusal(PARSE_CONFIGURATION, '', error.lines)
  }
}

/**
 * What one rule stream holds: its languages, the first rule's first; its
 * rules' ids, a file's stem standing in for each one left out; and why its
 * `files` or `ignores` globs do not build, the error then its causes, null
 * when they do. Mirrors Python's `_ParsedRules`.
 */
interface ParsedRules {
  readonly languages: string[]
  readonly ids: string[]
  readonly glob: string[] | null
}

/**
 * Parse a rule stream, refused in ast-grep's words when a rule does not
 * parse. `stem` is the file's stem, the id of a rule without one; null for
 * inline rules, which keep theirs empty. Mirrors Python's `_parse_rules`.
 */
async function parseRules(
  process: Process,
  text: string,
  name: string,
  stem: string | null,
): Promise<ParsedRules> {
  let reply: Rules
  try {
    reply = await engine(process, { verb: 'rules', id: stem }, new TextEncoder().encode(text))
  } catch (error) {
    if (!(error instanceof EngineError)) throw error
    if (error.unsupported) throw new UsageError(`ast-grep: ${error.message}`)
    throw refusal(PARSE_RULE, name, error.lines)
  }
  return { languages: reply.values, ids: reply.ids, glob: reply.glob }
}

function stem(path: PathSpec): string {
  const base = path.virtual.slice(path.virtual.lastIndexOf('/') + 1)
  const dot = base.lastIndexOf('.')
  return dot > 0 ? base.slice(0, dot) : base
}

/**
 * The rule streams a scan applies, each with the id a rule in it without one
 * takes, where their file paths are relative to, and their languages:
 * `--inline-rules`, `--rule`, else the project's rule directories, which
 * standard input cannot scan with. As ast-grep loads them, every rule parses
 * before a duplicate id among a project's rules is refused, and that before a
 * `files` or `ignores` glob that does not build, which a scan of standard
 * input never builds. Mirrors Python's `_rules`.
 */
async function loadRules(
  fl: FlagView,
  vfs: Files,
  cwd: PathSpec,
  mounts: MountView | null,
  ctx: Context,
  process: Process,
  maxMemory: number,
  where: Project | null,
  stdin: boolean,
): Promise<[{ yaml: string; id: string | null }[], PathSpec, string[]]> {
  const rule = fl.asPath('rule'),
    inline = fl.asStr('inline_rules')
  const sources: { yaml: string; id: string | null }[] = []
  const parsed: ParsedRules[] = []
  let base = cwd
  if (inline !== undefined) {
    parsed.push(await parseRules(process, inline, 'INLINE_RULES', null))
    sources.push({ yaml: inline, id: null })
  } else if (rule !== undefined) {
    const name = rule.rawPath
    const text = await fileText(vfs, rule, READ_RULE, name, maxMemory)
    parsed.push(await parseRules(process, text, name, stem(rule)))
    sources.push({ yaml: text, id: stem(rule) })
    base = rule.parent
  } else if (stdin) throw refusal(RULE_NOT_SPECIFIED)
  else if (where === null) throw refusal(PROJECT_NOT_EXIST)
  else if (where.ruleDirs === null)
    throw new UsageError('ast-grep: this build supports project ruleDirs only')
  else {
    base = where.config.parent
    let size = 0
    for (const folder of where.ruleDirs) {
      const root = base.join(folder)
      try {
        await vfs.stat(root)
      } catch (error) {
        if (!isFsError(error)) throw error
        const at = root.virtual
        throw refusal(WALK_RULE_DIR, at, [
          `${at}: IO error for operation on ${at}: ${osError(error)}`,
        ])
      }
      await beforeFullWalk(dispatchOf(ctx), root, 'ast-grep')
      for await (const [path] of files(
        vfs,
        root,
        root.virtual,
        new WalkBudget(root, mounts),
        cwd,
        new Overrides([], [], false),
        walkOf(new Set(['parent']), vfs, maxMemory),
      )) {
        // A rule directory that is a file is read as one whatever it is
        // named, as ast-grep's walk yields its own root.
        if (path.virtual !== root.virtual && !/\.ya?ml$/.test(path.virtual)) continue
        const text = await fileText(vfs, path, READ_RULE, path.virtual, maxMemory)
        size += new TextEncoder().encode(text).length
        if (size > maxMemory) throw new MemoryExhausted()
        checkMemory(size)
        parsed.push(await parseRules(process, text, path.virtual, stem(path)))
        sources.push({ yaml: text, id: stem(path) })
      }
    }
    const seen = new Set<string>()
    for (const id of parsed.flatMap((rules) => rules.ids.filter((ruleId) => ruleId !== ''))) {
      if (seen.has(id)) throw refusal(DUPLICATE_RULE_ID, id)
      seen.add(id)
    }
  }
  const languages: string[] = []
  for (const rules of parsed) {
    if (rules.glob !== null && !stdin) throw refusal(GLOB_PATTERN, '', rules.glob)
    for (const language of rules.languages)
      if (!languages.includes(language)) languages.push(language)
  }
  return [sources, base, languages]
}

/**
 * Build a run's matcher once, for a run whose language is given, refusing a
 * bad one in ast-grep's words before any file is read; whether the pattern
 * holds an ERROR node. Mirrors Python's `_check_matcher`.
 */
export async function checkMatcher(
  process: Process,
  language: string,
  fl: FlagView,
): Promise<boolean> {
  try {
    const reply = await engine(
      process,
      {
        verb: 'check',
        language,
        pattern: fl.asStr('pattern') ?? null,
        selector: fl.asStr('selector') ?? null,
        strictness: fl.asStr('strictness') ?? null,
        kind: fl.asStr('kind') ?? null,
      },
      new Uint8Array(),
    )
    return reply.error_node
  } catch (error) {
    if (!(error instanceof EngineError)) throw error
    if (error.part === null) throw new UsageError(`ast-grep: ${error.message}`)
    throw refusal(error.part === 'selector' ? PARSE_SELECTOR : PARSE_PATTERN, '', error.lines)
  }
}

/**
 * Refuse a line as ast-grep's clap grammar does, before anything is read: a
 * language it does not know, then two options that cannot be used together
 * (the earlier one typed named first), then the arguments it requires. What a
 * typed option requires (clap's `requires`, REQUIRES) is named in the order
 * those options were typed, ahead of what the line used; an option required
 * once another is typed (clap's `required_if_eq`, REQUIRED_IF) after it.
 * Mirrors Python's `_check_arguments`.
 */
function checkArguments(
  prog: string,
  spec: CommandSpec,
  verb: string,
  fl: FlagView,
  operands: number,
): void {
  const selected = verb !== 'scan' ? fl.asStr('lang') : undefined
  if (
    selected !== undefined &&
    !LANGUAGES.has(selected.toLowerCase()) &&
    !UNBUNDLED_LANGUAGES.has(selected.toLowerCase())
  ) {
    throw new UsageError(
      `error: invalid value '${selected}' for '--lang <LANG>': ${selected} is not supported!\n\n` +
        "For more information, try '--help'.",
    )
  }
  const dests = compileSpec(spec).options.map((opt) => argumentDest(opt))
  const typed = fl
    .typedOrder(...dests.map((dest) => flagKwargName(dest)))
    .flatMap((key) => dests.filter((dest) => flagKwargName(dest) === key))
  const conflicts = CONFLICTS.get(verb) ?? []
  for (const [index, later] of typed.entries()) {
    for (const earlier of typed.slice(0, index)) {
      if (
        conflicts.some(([a, b]) => (a === earlier && b === later) || (a === later && b === earlier))
      )
        throw new UsageError(
          clapConflict(prog, spec, earlier, later, typed, operands).replace(/\n$/, ''),
        )
    }
  }
  const missing: string[] = []
  for (const dest of typed) {
    for (const [has, needs] of REQUIRES.get(verb) ?? []) {
      if (has === dest && !typed.includes(needs) && !missing.includes(needs)) missing.push(needs)
    }
  }
  const conditional: string[] = []
  for (const [has, needs] of REQUIRED_IF.get(verb) ?? []) {
    if (typed.includes(has) && ![...typed, ...missing, ...conditional].includes(needs))
      conditional.push(needs)
  }
  const group =
    spec instanceof GroupedCommand &&
    spec.requiredGroup.length > 0 &&
    !spec.requiredGroup.some((dest) => typed.includes(dest))
  if (missing.length > 0 || conditional.length > 0 || group)
    throw new UsageError(
      clapMissing(prog, spec, missing, group, typed, operands, conditional).replace(/\n$/, ''),
    )
}

async function execute(
  client: ConfigClient,
  paths: PathSpec[],
  _texts: string[],
  ctx: Context,
): Promise<CommandFnResult> {
  if (!ctx.vfs || !ctx.spec) throw new Error('ast-grep needs workspace files')
  const vfs = ctx.vfs,
    verb = ctx.spec.name
  const { maxMemory } = client.config as AstGrepConfig
  const process = processor(maxMemory, ctx.signal)
  const fl = new FlagView(ctx.flags, ctx.spec)
  const stdin = fl.asBool('stdin')
  let command = currentCaller().command ?? 'ast-grep'
  if (!command.endsWith(' ' + verb)) command += ' ' + verb
  const mounts = mountView(vfs, true, command) ?? null
  checkArguments(command, ctx.spec, verb, fl, paths.length)
  const selected = verb !== 'scan' ? fl.asStr('lang') : undefined
  let language = selected ? LANGUAGES.get(selected.toLowerCase()) : undefined
  const where = await project(vfs, ctx.cwd, fl.asPath('config'), process, maxMemory)
  if (selected && language === undefined)
    throw new UsageError(`ast-grep: unsupported language: ${selected}`)
  let rules: { yaml: string; id: string | null }[] | null = null,
    pattern: string | null = null,
    rewrite: string | null = null,
    kind: string | null = null,
    selector: string | null = null,
    strictness: string | null = null
  let filesOnly = false,
    errorNode = false
  let ruleBase = ctx.cwd
  const update = (verb === 'run' || verb === 'scan') && fl.asBool('update_all')
  if (verb === 'run') {
    pattern = fl.asStr('pattern') ?? null
    kind = fl.asStr('kind') ?? null
    rewrite = fl.asStr('rewrite') ?? null
    selector = fl.asStr('selector') ?? null
    strictness = fl.asStr('strictness') ?? null
    filesOnly = fl.asBool('files_with_matches')
    if (stdin && language === undefined) throw refusal(LANGUAGE_NOT_SPECIFIED)
    if (language !== undefined) errorNode = await checkMatcher(process, language, fl)
  }
  if (verb === 'scan') {
    let languages: string[]
    ;[rules, ruleBase, languages] = await loadRules(
      fl,
      vfs,
      ctx.cwd,
      mounts,
      ctx,
      process,
      maxMemory,
      where,
      stdin,
    )
    // Standard input is read as the first rule's language.
    if (stdin) language = languages[0]
  }
  // --debug-query prints once, before the search, and names no language of
  // its own: clap requires --lang beside it (REQUIRES).
  const debug = verb === 'run' ? debugFormat(fl.raw('debug_query')) : null
  const stderr: Uint8Array[] = []
  let stderrSize = 0
  function warn(text: string) {
    const data = new TextEncoder().encode(text)
    stderrSize += data.length
    checkMemory(stderrSize)
    stderr.push(data)
  }
  if (debug !== null && pattern !== null && language) {
    const dumped = await engine(
      process,
      { verb: 'debug', language, format: debug },
      new TextEncoder().encode(pattern),
    )
    warn(dumped.values[0] ?? '')
  }
  // Standard input is not walked, so its globs are never built.
  let globs = new Overrides([], [], false)
  if (!stdin)
    try {
      globs = new Overrides(fl.asList('globs'), [], false)
    } catch (error) {
      if (!(error instanceof GlobError)) throw error
      throw refusal(BUILD_GLOBS, '', [error.detail])
    }
  const walk = walkOf(new Set(fl.asList('no_ignore')), vfs, maxMemory)
  const roots: PathSpec[] = []
  let directory = false
  const lone = new Set<string>()
  // A path that is not there is reported and the rest searched, as
  // ast-grep's walker goes on past it; the exit status stays the search's.
  for (const root of paths.length ? paths : [ctx.cwd]) {
    if (stdin) break
    let stat: FileStat
    try {
      stat = await vfs.stat(root)
    } catch (error) {
      if (!isFsError(error)) throw error
      warn(`ERROR: ${root.rawPath}: ${osErrorText(error)}\n`)
      continue
    }
    roots.push(root)
    if (stat.type === FileType.DIRECTORY) {
      directory = true
      await beforeFullWalk(dispatchOf(ctx), root, 'ast-grep', { directory })
      continue
    }
    lone.add(root.virtual)
    const extension = extensionOf(root.virtual)
    if (
      !language &&
      (UNBUNDLED_EXTENSIONS.has(extension) ||
        (verb !== 'outline' && UNOUTLINED_EXTENSIONS.has(extension)))
    )
      throw new UsageError(`ast-grep: unsupported language: ${extension}`)
  }
  const options = {
    verb,
    pattern,
    selector,
    strictness,
    kind,
    rewrite,
    rules,
    stdin,
    directory,
    style: verb === 'scan' ? (fl.asStr('report_style') ?? null) : null,
    files_only: filesOnly,
    update,
    filter: verb === 'outline' ? (fl.asStr('match') ?? null) : null,
    symbol: verb === 'outline' ? outlineSymbols(fl.asStr('type')) : null,
    view: verb === 'outline' ? fl.asStr('view', 'auto') : 'auto',
    items: verb === 'outline' ? (fl.asStr('items') ?? null) : null,
    pub_members: verb === 'outline' && fl.asBool('pub_members'),
  }
  // Check the regex even when no file will be parsed. It is independent
  // of the language, so use the smallest bundled outline rule set.
  if (options.filter !== null)
    try {
      await engine(
        process,
        { ...options, language: 'Markdown', path: '', rule_path: '' },
        new Uint8Array(),
      )
    } catch (error) {
      if (!(error instanceof EngineError)) throw error
      const detail = error.message.replaceAll('\n', '\n    ')
      throw new UsageError(
        `Error: Cannot parse outline item matcher\n\nCaused by:\n    ${detail}`,
        1,
      )
    }
  // The files of each language no match of a `run` pattern can be in: the
  // text ast-grep itself rules a file out by before it parses it (the
  // pattern's longest fixed token), asked of the mount's search. A file
  // named on the line is always read.
  const walked = roots.filter((root) => !lone.has(root.virtual))
  const ruled = new Map<string, ((path: PathSpec) => Promise<boolean>) | null>()
  // A selector matches a part of its pattern and a strictness loosens what
  // text a match holds, so neither run is ruled out by the pattern's fixed
  // token.
  const narrowed = selector !== null || strictness !== null
  async function misses(lang: string, path: PathSpec): Promise<boolean> {
    if (pattern === null || walked.length === 0 || narrowed) return false
    let rule = ruled.get(lang)
    if (rule === undefined) {
      let reply: Values
      try {
        reply = await engine(
          process,
          { verb: 'literal', language: lang },
          new TextEncoder().encode(pattern),
        )
      } catch (error) {
        if (!(error instanceof EngineError)) throw error
        // A pattern this language cannot parse rules nothing out: each file
        // of it is skipped as ast-grep skips it.
        logger.debug?.(`ast-grep: no literal for ${lang}: ${error.message}`)
        ruled.set(lang, null)
        return false
      }
      const fixed = reply.values[0] ?? ''
      const texts = PLAIN.test(fixed) ? searchTerms([fixed]) : null
      rule =
        texts === null
          ? null
          : await ruledOut(commandFiles(ctx, walked), ctx, walked, lone, {
              texts,
              wholeWord: false,
              ignoreCase: false,
              lineOutput: false,
              readsBinary: false,
            })
      ruled.set(lang, rule)
    }
    return rule !== null && (await rule(path))
  }
  const chunks: Uint8Array[] = []
  let size = 0,
    matched = 0,
    errors = 0,
    applied = 0
  function append(data: Uint8Array) {
    size += data.length
    checkMemory(size + stderrSize)
    chunks.push(data)
  }
  function unreadable(shown: string, detail: string): void {
    warn(`ERROR: Cannot extract outline from ${shown}: Cannot read file ${shown}: ${detail}\n`)
  }
  async function visit(data: Uint8Array, path: PathSpec | null, shown: string, lang: string) {
    const prefix = ruleBase.virtual.replace(/\/$/, '') + '/'
    const rulePath =
      verb === 'scan' && path?.virtual.startsWith(prefix)
        ? path.virtual.slice(prefix.length)
        : shown
    let result: Run
    try {
      result = await process(
        { ...options, language: lang, path: shown, rule_path: rulePath },
        data,
        (memoryRoom() ?? Number.MAX_SAFE_INTEGER) - size - stderrSize,
      )
    } catch (error) {
      if (!(error instanceof EngineError)) throw error
      // Source that is not UTF-8 fails standard input; a file of it is
      // skipped, which only an outline reports. A run whose language is
      // inferred skips a file its pattern or selector cannot be built for; a
      // given language refused it before any file was read.
      if (error.part === 'source' && path === null) throw new UsageError(`Error: ${UNREADABLE}`, 1)
      if (error.part === 'source' && verb === 'outline') {
        unreadable(shown, UNREADABLE)
        return
      }
      if (error.part !== 'source' && error.part !== 'pattern' && error.part !== 'selector')
        throw new UsageError(`ast-grep: ${error.message}`)
      logger.debug?.(`ast-grep: ${shown} skipped: ${error.message}`)
      return
    }
    matched += result.count
    errors += result.errors
    if (result.output) {
      if (size && verb === 'outline') append(Uint8Array.of(10))
      append(encodeText(result.output))
    }
    if (update && result.updated !== null) {
      const replacement = encodeText(result.updated)
      if (path === null) {
        append(replacement)
        append(Uint8Array.of(10))
      } else await vfs.write(path, replacement)
      applied += result.applied
    }
  }
  // ast-grep reads standard input before it looks at the rules, so input that
  // is not UTF-8 is refused even when an empty rule stream, which has no
  // language, leaves nothing to scan it with.
  if (stdin) {
    const data = await read(vfs, null, maxMemory, ctx.stdin)
    if (language) await visit(data, null, 'STDIN', language)
    else {
      try {
        new TextDecoder('utf-8', { fatal: true }).decode(data)
      } catch (error) {
        logger.debug?.(`ast-grep: standard input is not UTF-8: ${String(error)}`)
        throw new UsageError(`Error: ${UNREADABLE}`, 1)
      }
    }
  } else
    for (const root of roots) {
      const shown = paths.length ? root.rawPath : '.'
      for await (const [path, display] of files(
        vfs,
        root,
        shown,
        new WalkBudget(root, mounts),
        ctx.cwd,
        globs,
        walk,
        warn,
      )) {
        const lang =
          path === root && language ? language : EXTENSIONS.get(extensionOf(path.virtual))
        if (!lang) {
          if (
            verb !== 'outline' ||
            path !== root ||
            !UNOUTLINED_EXTENSIONS.has(extensionOf(path.virtual))
          )
            continue
        } else if ((language && lang !== language) || (await misses(lang, path))) continue
        // Even a file with no outline rules must be readable and nonempty
        // to get its own "nothing found" block.
        let data: Uint8Array
        try {
          data = await read(vfs, path, maxMemory)
        } catch (error) {
          if (!isFsError(error)) throw error
          logger.debug?.(`ast-grep: cannot read ${display}: ${String(error)}`)
          if (verb === 'outline') unreadable(display, osErrorText(error))
          continue
        }
        if (!data.length) continue
        if (!lang) {
          try {
            new TextDecoder('utf-8', { fatal: true }).decode(data)
          } catch (error) {
            logger.debug?.(`ast-grep: cannot read ${display}: ${String(error)}`)
            unreadable(display, UNREADABLE)
            continue
          }
          if (!directory) {
            if (size) append(Uint8Array.of(10))
            append(encodeText(`${display}\nnothing found\n`))
          }
          continue
        }
        await visit(
          data,
          path,
          verb === 'outline' ? display : display.replace(/^(\.\/)+/, ''),
          lang,
        )
      }
    }
  if (verb === 'outline' && !size) append(new TextEncoder().encode('nothing found\n'))
  if (applied) warn(`Applied ${String(applied)} changes\n`)
  if (errors)
    warn(
      `Error: ${String(errors)} error(s) found in code.\nHelp: Scan succeeded and found error level diagnostics in the codebase.\n\n`,
    )
  let code = errors || (verb === 'run' && !matched) ? 1 : 0
  // A pattern holding an ERROR node that matched nothing is ast-grep's soft
  // error: a warning, and the run succeeds.
  if (verb === 'run' && !matched && errorNode) {
    warn(block(PATTERN_HAS_ERROR) + '\n')
    code = 0
  }
  checkMemory(2 * (size + stderrSize))
  const output = new Uint8Array(size)
  let i = 0
  for (const chunk of chunks) {
    output.set(chunk, i)
    i += chunk.length
  }
  return [output, new IOResult({ exitCode: code, stderr: concat(stderr) })]
}
export const AST_GREP = new CLI({
  configModel: AstGrepConfig,
  vfsOnly: true,
  spec: new DefaultCommandRoot({
    name: 'ast-grep',
    arguments: [CLAP_VERSION_OPTION],
    description: 'Search and rewrite source code by syntax',
    usageStyle: UsageStyle.CLAP,
    triggers: ['pattern', 'kind'],
    subcommands: [
      new GroupedCommand({
        name: 'run',
        description: 'Search or rewrite a code pattern',
        requiredGroup: ['--pattern', '--selector', '--strictness', '--kind'],
        groups: [INPUT_GROUP, OUTPUT_GROUP],
        arguments: [
          new Argument(['-p', '--pattern'], { metavar: 'PATTERN', help: 'Code pattern' }),
          new Argument('--selector', {
            metavar: 'KIND',
            help: 'The kind of the part of the pattern to match',
          }),
          new Argument('--strictness', {
            metavar: 'STRICTNESS',
            choices: STRICTNESS,
            help: 'How closely a match follows the pattern',
          }),
          new Argument(['-k', '--kind'], { metavar: 'KIND', help: 'Syntax node kind or selector' }),
          new Argument(['-r', '--rewrite'], { metavar: 'FIX', help: 'Replacement pattern' }),
          UPDATE,
          new Argument('--files-with-matches', { action: 'store_true' }),
          new Argument('--debug-query', {
            nargs: '?',
            attachedOnly: true,
            choices: DEBUG_FORMATS,
            metavar: 'format',
            help: "Print the pattern's nodes, or its tree as ast, cst or sexp",
          }),
          CONFIG,
          LANG,
          STDIN,
          NO_IGNORE,
          GLOBS,
          PATHS,
        ],
      }),
      new GroupedCommand({
        name: 'scan',
        description: 'Scan with YAML rules',
        groups: [INPUT_GROUP, OUTPUT_GROUP],
        arguments: [
          UPDATE,
          CONFIG,
          new Argument(['-r', '--rule'], {
            type: 'path',
            metavar: 'RULE_FILE',
            help: 'Workspace rule file',
          }),
          new Argument('--inline-rules', { metavar: 'RULE_TEXT', help: 'YAML rules' }),
          new Argument('--report-style', {
            choices: ['rich', 'medium', 'short'],
            metavar: 'REPORT_STYLE',
            help: 'Diagnostic presentation',
          }),
          STDIN,
          NO_IGNORE,
          GLOBS,
          PATHS,
        ],
      }),
      new GroupedCommand({
        name: 'outline',
        description: 'Outline source symbols',
        groups: [INPUT_GROUP],
        arguments: [
          new Argument('--match', { metavar: 'REGEX', help: 'Filter top-level items by regex' }),
          new Argument('--type', {
            metavar: 'TYPE[,TYPE...]',
            help: 'Comma-separated symbol types',
          }),
          new Argument('--items', {
            choices: ['auto', 'structure', 'exports', 'imports', 'all'],
            metavar: 'ITEMS',
            help: 'Top-level items to include',
          }),
          new Argument('--pub-members', {
            action: 'store_true',
            help: 'Show only public members',
          }),
          new Argument('--view', {
            choices: ['auto', 'names', 'signatures', 'digest', 'expanded'],
            metavar: 'VIEW',
            help: 'Outline presentation',
          }),
          CONFIG,
          LANG,
          STDIN,
          NO_IGNORE,
          GLOBS,
          PATHS,
        ],
      }),
    ],
  }),
  handlers: {
    run: new CLIHandler({ fn: execute, writeWhen: ['-U', '--update-all'] }),
    scan: new CLIHandler({ fn: execute, writeWhen: ['-U', '--update-all'] }),
    outline: new CLIHandler({ fn: execute }),
  },
})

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

import type { NOOPAccessor } from '../../../../accessor/base.ts'
import { callerSignal, currentCaller } from '../../../../context/session_context.ts'
import { isFsError } from '../../../../errors/fs.ts'
import { MemoryExhausted } from '../../../../io/errors.ts'
import { checkMemory, memoryRoom } from '../../../../io/memory.ts'
import { readPrefix } from '../../../../io/cooperative.ts'
import { IOResult, type ByteSource } from '../../../../io/types.ts'
import { FileType, PathSpec, type FileStat } from '../../../../types.ts'
import { concat } from '../../../../utils/bytes.ts'
import type { MountView } from '../../../../view/types.ts'
import type { Files } from '../../../../workspace/files.ts'
import {
  type IgnoreSources,
  type IgnoreStack,
  Overrides,
  Verdict,
  walkCandidate,
} from '../../../builtin/rg_glob.ts'
import { commandFiles, dispatchedReadTree } from '../../../builtin/generic_bind/files.ts'
import { ruledOut } from '../../../builtin/generic_bind/search.ts'
import { searchTerms } from '../../../builtin/grep_pushdown.ts'
import { type IgnoreReader, dirRules, osErrorText, rootStack } from '../../../builtin/rg_scan.ts'
import { dispatchOf, linkLocation, linkView, mountView } from '../../../builtin/utils/links.ts'
import { WalkBudget, beforeFullWalk, treeWalk, type WalkCall } from '../../../builtin/utils/tree.ts'
import type { CommandFnResult, Context } from '../../../config.ts'
import { UsageError } from '../../../errors.ts'
import { FlagView } from '../../../spec/flag_view.ts'
import { usageLine } from '../../../spec/help.ts'
import { Argument, CommandSpec, UsageStyle } from '../../../spec/types.ts'
import { CLI, CLIHandler, DefaultCommandRoot } from '../../types.ts'
import { AstGrepConfig } from './config.ts'
import { processor } from './engine.ts'
import { rstripSlash } from '../../../../utils/slash.ts'

// A fixed token a mount's search is asked for: printable ASCII on one line.
const PLAIN = /^[\x20-\x7e]+$/
const LANGUAGES = new Map([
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
  'go',
  'java',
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
const GLOBS = new Argument('--globs', {
  action: 'append',
  help: 'Include or exclude matching paths',
})
const PATHS = new Argument('paths', {
  nargs: '*',
  type: 'path',
  help: 'Files or directories in the workspace',
})
const LANG = new Argument(['-l', '--lang'], {
  help: 'JavaScript, Markdown, Python, Rust, TypeScript or TSX',
})
const DEBUG_FORMATS = ['pattern', 'ast', 'cst', 'sexp']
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

/**
 * Which ignore files a walk reads and whether it walks hidden entries:
 * ast-grep's defaults with every `--no-ignore` value applied. `global`
 * names git's own config, which no workspace has. `readdir` and `lstat` are
 * the walk's listing and its look at an entry without following a link,
 * answered from one read of a subtree where its mount gives one.
 */
interface Walk {
  readonly sources: IgnoreSources
  readonly hidden: boolean
  readonly reader: IgnoreReader
  readonly readdir: WalkCall<string[]>
  readonly lstat: WalkCall<FileStat>
}

function walkOf(off: ReadonlySet<string>, vfs: Files, maxMemory: number): Walk {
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
      // ast-grep's walker goes on past an ignore file it cannot read.
      read: async (path) => {
        const file = PathSpec.fromStrPath(path)
        try {
          return (await vfs.isFile(file)) ? await read(vfs, file, maxMemory) : null
        } catch (error) {
          if (!isFsError(error)) throw error
          console.debug(`ast-grep: cannot read ${path}: ${String(error)}`)
          return null
        }
      },
      names: async (dir) => {
        try {
          const [entries] = await vfs.dispatch('readdir', PathSpec.fromStrPath(dir), [], {})
          return new Set(
            (entries as string[]).map((entry) => rstripSlash(entry).split('/').pop() ?? ''),
          )
        } catch (error) {
          if (!isFsError(error)) throw error
          console.debug(`ast-grep: cannot list ${dir}: ${String(error)}`)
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
  while (pending.length) {
    const entry = pending.pop()
    if (!entry) break
    const [path, display, stack] = entry
    let stat: FileStat
    try {
      stat = path === root ? top : await walk.lstat(path, true)
    } catch (error) {
      if (!isFsError(error) || report === null) throw error
      console.debug(`ast-grep: ${path.virtual} is gone: ${String(error)}`)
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
        const name = rstripSlash(child).split('/').pop() ?? ''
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

async function loadRules(
  fl: FlagView,
  vfs: Files,
  cwd: PathSpec,
  mounts: MountView | null,
  ctx: Context,
  process: ReturnType<typeof processor>,
  maxMemory: number,
): Promise<[string, PathSpec]> {
  const rule = fl.asPath('rule'),
    inline = fl.asStr('inline_rules')
  let config = fl.asPath('config')
  if ([rule, inline, config].filter((value) => value !== undefined).length > 1)
    throw new UsageError('ast-grep scan: select one rule source')
  if (inline !== undefined) return [inline, cwd]
  if (rule !== undefined) return [decodeRule(await read(vfs, rule, maxMemory)), rule.parent]
  if (config === undefined) {
    let folder = cwd
    while (!(await vfs.exists(folder.join('sgconfig.yml')))) {
      if (folder.virtual === '/') throw new UsageError('ast-grep scan: no sgconfig.yml found')
      folder = folder.parent
    }
    config = folder.join('sgconfig.yml')
  }
  const dirs = await process(
    { verb: 'config' },
    await read(vfs, config, maxMemory),
    memoryRoom() ?? Number.MAX_SAFE_INTEGER,
  )
  const documents: string[] = []
  let size = 0
  for (const name of dirs.values) {
    const root = config.parent.join(name)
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
      if (!/\.ya?ml$/.test(path.virtual)) continue
      const data = await read(vfs, path, maxMemory)
      size += data.length + 5
      if (size > maxMemory) throw new MemoryExhausted()
      checkMemory(size)
      documents.push(decodeRule(data))
    }
  }
  return [documents.join('\n---\n'), config.parent]
}

function decodeRule(data: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(data)
  } catch (error) {
    if (error instanceof TypeError) throw new UsageError('ast-grep scan: rule is not valid UTF-8')
    throw error
  }
}

async function execute(
  accessor: NOOPAccessor,
  paths: PathSpec[],
  _texts: string[],
  ctx: Context,
): Promise<CommandFnResult> {
  if (!ctx.vfs || !ctx.spec) throw new Error('ast-grep needs workspace files')
  const vfs = ctx.vfs,
    verb = ctx.spec.name
  const { maxMemory } = accessor.config as AstGrepConfig
  const process = processor(maxMemory)
  const fl = new FlagView(ctx.flags, ctx.spec)
  const stdin = fl.asBool('stdin'),
    selected = fl.asStr('lang')
  let command = currentCaller().command ?? 'ast-grep'
  if (!command.endsWith(' ' + verb)) command += ' ' + verb
  const mounts = mountView(vfs, true, command) ?? null
  let language = selected ? LANGUAGES.get(selected.toLowerCase()) : undefined
  if (selected && !language) throw new UsageError(`ast-grep: unsupported language: ${selected}`)
  let rules: string | null = null,
    pattern: string | null = null,
    rewrite: string | null = null,
    kind: string | null = null
  let filesOnly = false
  let ruleBase = ctx.cwd
  const update = (verb === 'run' || verb === 'scan') && fl.asBool('update_all')
  if (update && !ctx.argv?.some((arg) => arg === '-U' || arg === '--update-all'))
    throw new UsageError('ast-grep: use -U or --update-all as a separate option')
  if (verb === 'scan') {
    ;[rules, ruleBase] = await loadRules(fl, vfs, ctx.cwd, mounts, ctx, process, maxMemory)
    const meta = await process(
      { verb: 'rules' },
      new TextEncoder().encode(rules),
      memoryRoom() ?? Number.MAX_SAFE_INTEGER,
    )
    if (stdin && !language && meta.values.length === 1) language = meta.values[0]
  }
  if (stdin && (paths.length || !language))
    throw new UsageError('ast-grep: --stdin requires a language and no paths')
  if (verb === 'run') {
    pattern = fl.asStr('pattern') ?? null
    kind = fl.asStr('kind') ?? null
    rewrite = fl.asStr('rewrite') ?? null
    filesOnly = fl.asBool('files_with_matches')
    if ((pattern === null) === (kind === null))
      throw new UsageError('ast-grep run: specify either --pattern or --kind')
    if (update && rewrite === null)
      throw new UsageError('ast-grep: --update-all requires --rewrite')
    if (filesOnly && rewrite !== null)
      throw new UsageError('ast-grep: --files-with-matches conflicts with --rewrite')
  }
  // --debug-query prints once, before the search, and names no language of
  // its own: clap requires --lang beside it.
  const debug = verb === 'run' ? debugFormat(fl.raw('debug_query')) : null
  if (debug !== null && !selected)
    throw new UsageError(
      'error: the following required arguments were not provided:\n  --lang <LANG>\n\n' +
        `${usageLine(`ast-grep ${verb}`, ctx.spec, [], UsageStyle.CLAP)}\n\n` +
        "For more information, try '--help'.",
    )
  const stderr: Uint8Array[] = []
  let stderrSize = 0
  function warn(text: string) {
    const data = new TextEncoder().encode(text)
    stderrSize += data.length
    checkMemory(stderrSize)
    stderr.push(data)
  }
  if (debug !== null && pattern !== null && language) {
    const dumped = await process(
      { verb: 'debug', language, format: debug },
      new TextEncoder().encode(pattern),
      memoryRoom() ?? Number.MAX_SAFE_INTEGER,
    )
    warn(dumped.values[0] ?? '')
  }
  const globs = new Overrides(fl.asList('globs'), [], false)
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
      warn(`ERROR: ${root.rawPath || root.virtual}: ${osErrorText(error)}\n`)
      continue
    }
    roots.push(root)
    if (stat.type === FileType.DIRECTORY) {
      directory = true
      await beforeFullWalk(dispatchOf(ctx), root, 'ast-grep')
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
    kind,
    rewrite,
    rules,
    directory,
    style: verb === 'scan' ? (fl.asStr('report_style') ?? null) : null,
    files_only: filesOnly,
    update,
    filter: verb === 'outline' ? (fl.asStr('match') ?? null) : null,
    symbol: verb === 'outline' ? (fl.asStr('type') ?? null) : null,
    view: verb === 'outline' ? fl.asStr('view', 'auto') : 'auto',
    items: verb === 'outline' ? (fl.asStr('items') ?? null) : null,
    pub_members: verb === 'outline' && fl.asBool('pub_members'),
  }
  // ast-grep reads --match and --type before any file, so a file outlined as
  // nothing found refuses a bad one as a parsed file does.
  if (verb === 'outline' && (options.filter !== null || options.symbol !== null))
    await process(
      { ...options, language: language ?? 'Python', path: '', rule_path: '' },
      new Uint8Array(),
      memoryRoom() ?? Number.MAX_SAFE_INTEGER,
    )
  // The files of each language no match of a `run` pattern can be in: the
  // text ast-grep itself rules a file out by before it parses it (the
  // pattern's longest fixed token), asked of the mount's search. A file
  // named on the line is always read.
  const walked = roots.filter((root) => !lone.has(root.virtual))
  const ruled = new Map<string, ((path: PathSpec) => Promise<boolean>) | null>()
  async function misses(lang: string, path: PathSpec): Promise<boolean> {
    if (pattern === null || walked.length === 0) return false
    let rule = ruled.get(lang)
    if (rule === undefined) {
      const reply = await process(
        { verb: 'literal', language: lang },
        new TextEncoder().encode(pattern),
        memoryRoom() ?? Number.MAX_SAFE_INTEGER,
      )
      const fixed = reply.values[0] ?? ''
      const texts = PLAIN.test(fixed)
        ? searchTerms(null, [fixed], false, false, false, false, false)
        : null
      rule =
        texts === null
          ? null
          : await ruledOut(commandFiles(ctx, walked), ctx, walked, lone, {
              texts: texts[0],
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
  async function visit(data: Uint8Array, path: PathSpec | null, shown: string, lang: string) {
    const prefix = ruleBase.virtual.replace(/\/$/, '') + '/'
    const rulePath =
      verb === 'scan' && path?.virtual.startsWith(prefix)
        ? path.virtual.slice(prefix.length)
        : shown
    const result = await process(
      { ...options, language: lang, path: shown, rule_path: rulePath },
      data,
      (memoryRoom() ?? Number.MAX_SAFE_INTEGER) - size - stderrSize,
    )
    matched += result.count
    errors += result.errors
    if (result.output) {
      if (size && verb === 'outline') append(Uint8Array.of(10))
      append(new TextEncoder().encode(result.output))
    }
    if (update && result.updated !== null) {
      const replacement = new TextEncoder().encode(result.updated)
      if (path === null) {
        append(replacement)
        append(Uint8Array.of(10))
      } else await vfs.write(path, replacement)
      applied += result.applied
    }
  }
  if (stdin && language)
    await visit(await read(vfs, null, maxMemory, ctx.stdin), null, 'STDIN', language)
  else
    for (const root of roots) {
      const shown = paths.length ? root.rawPath || root.virtual : '.'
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
        if (
          verb === 'outline' &&
          !lang &&
          path === root &&
          UNOUTLINED_EXTENSIONS.has(extensionOf(path.virtual))
        ) {
          if (size) append(Uint8Array.of(10))
          append(new TextEncoder().encode(`${display}\nnothing found\n`))
        }
        if (!lang || (language && lang !== language)) continue
        if (await misses(lang, path)) continue
        // ast-grep skips a file it cannot read, and names it only for the
        // outline it cannot give.
        let data: Uint8Array
        try {
          data = await read(vfs, path, maxMemory)
        } catch (error) {
          if (!isFsError(error)) throw error
          console.debug(`ast-grep: cannot read ${display}: ${String(error)}`)
          if (verb === 'outline')
            warn(
              `ERROR: Cannot extract outline from ${display}: Cannot read file ${display}: ${osErrorText(error)}\n`,
            )
          continue
        }
        if (data.length)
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
  checkMemory(2 * (size + stderrSize))
  const output = new Uint8Array(size)
  let i = 0
  for (const chunk of chunks) {
    output.set(chunk, i)
    i += chunk.length
  }
  return [
    output,
    new IOResult({
      exitCode: errors || (verb === 'run' && !matched) ? 1 : 0,
      stderr: concat(stderr),
    }),
  ]
}
export const AST_GREP = new CLI({
  configModel: AstGrepConfig,
  vfsOnly: true,
  spec: new DefaultCommandRoot({
    name: 'ast-grep',
    description: 'Search and rewrite source code by syntax',
    usageStyle: UsageStyle.CLAP,
    subcommands: [
      new CommandSpec({
        name: 'run',
        description: 'Search or rewrite a code pattern',
        arguments: [
          new Argument(['-p', '--pattern'], { help: 'Code pattern' }),
          new Argument(['-k', '--kind'], { help: 'Syntax node kind or selector' }),
          new Argument(['-r', '--rewrite'], { help: 'Replacement pattern' }),
          UPDATE,
          new Argument('--files-with-matches', { action: 'store_true' }),
          new Argument('--debug-query', {
            nargs: '?',
            attachedOnly: true,
            choices: DEBUG_FORMATS,
            metavar: 'format',
            help: "Print the pattern's nodes, or its tree as ast, cst or sexp",
          }),
          LANG,
          STDIN,
          NO_IGNORE,
          GLOBS,
          PATHS,
        ],
      }),
      new CommandSpec({
        name: 'scan',
        description: 'Scan with YAML rules',
        arguments: [
          UPDATE,
          new Argument(['-c', '--config'], {
            type: 'path',
            help: 'Workspace project configuration',
          }),
          new Argument(['-r', '--rule'], { type: 'path', help: 'Workspace rule file' }),
          new Argument('--inline-rules', { help: 'YAML rules' }),
          new Argument('--report-style', {
            choices: ['rich', 'medium', 'short'],
            help: 'Diagnostic presentation',
          }),
          LANG,
          STDIN,
          NO_IGNORE,
          GLOBS,
          PATHS,
        ],
      }),
      new CommandSpec({
        name: 'outline',
        description: 'Outline source symbols',
        arguments: [
          new Argument('--match', { help: 'Filter top-level items by regex' }),
          new Argument('--type', { help: 'Comma-separated symbol types' }),
          new Argument('--items', {
            choices: ['auto', 'structure', 'exports', 'imports', 'all'],
            help: 'Top-level items to include',
          }),
          new Argument('--pub-members', {
            action: 'store_true',
            help: 'Show only public members',
          }),
          new Argument('--view', {
            choices: ['auto', 'names', 'signatures', 'digest', 'expanded'],
            help: 'Outline presentation',
          }),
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

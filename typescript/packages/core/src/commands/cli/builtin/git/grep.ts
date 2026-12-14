import type { NOOPAccessor } from '../../../../accessor/base.ts'
import { concat } from '../../../../utils/bytes.ts'
import { IOResult } from '../../../../io/types.ts'
import { YieldBudget } from '../../../../io/yield_budget.ts'
import { byteView, encodeText, fromByteView, utf8Locale } from '../../../../shell/bytes.ts'
import { compareCodePoints } from '../../../../utils/sort.ts'
import { RegexSyntax } from '../../../builtin/types.ts'
import { RegexError } from '../../../../rs/errors.ts'
import {
  LineRegex,
  posixEscape,
  posixRegex,
  type PosixRegex,
  type Span,
} from '../../../../rs/regex.ts'
import type { PathSpec } from '../../../../types.ts'
import type { CommandFnResult, Context } from '../../../config.ts'
import { FlagView } from '../../../spec/flag_view.ts'
import { commandFiles } from '../../../builtin/generic_bind/files.ts'
import { ruledOut } from '../../../builtin/generic_bind/search.ts'
import { searchTerms } from '../../../builtin/grep_pushdown.ts'
import { mountsOf } from '../../../builtin/utils/links.ts'
import { requireWorkTree } from './discover.ts'
import {
  AmbiguousArgumentError,
  FATAL_EXIT,
  GitError,
  InvalidRevisionNameError,
  NoSuchPathError,
  PatternCompileError,
  UsageError,
} from './errors.ts'
import { readIndex } from './index_file.ts'
import { exists, isDirectory, isLink, readOptional } from './io.ts'
import { GITIGNORE, IgnoreStack } from './ignore.ts'
import {
  pathspecPatterns,
  pathspecSelects,
  patternRoots,
  repoRelative,
  visibleEntries,
} from './pathspec.ts'
import { UNTRACKED_ALL, scan } from './worktree.ts'
import { quotePath, relativePath } from './render.ts'
import { EXECUTABLE, EXECUTABLE_MODE, REGULAR, REGULAR_MODE } from './constants.ts'
import { blobData } from './patch.ts'
import { configBool, type Repo } from './repo.ts'
import { opened } from './session.ts'
import { BINARY_SNIFF } from './summary.ts'
import { resolveObject, unwrapped } from './revparse.ts'
import { placeNamed, shownEntries } from './seen.ts'
import { resolveTree, treeEntries, type TreeEntry } from './tree.ts'
import { checkSwitches, splitMarked, startPoint, verbUsage, requireVfs } from './util.ts'
import { getLogger } from '../../../../utils/log.ts'

const logger = getLogger('mirage.commands.cli.builtin.git.grep')

/** A compiled search and presentation, independent of content source. */
interface GrepFlags {
  readonly patterns: readonly PosixRegex[]
  readonly literals: LineRegex | null
  /** Texts one of which every matching line holds, null when none are known. */
  readonly needles: readonly string[] | null
  readonly ignoreCase: boolean
  readonly wholeWord: boolean
  readonly only: boolean
  readonly column: boolean
  readonly invert: boolean
  readonly numbers: boolean
  readonly count: boolean
  readonly listing: string
  readonly quiet: boolean
  readonly filename: boolean
  readonly nul: boolean
  readonly binary: string
  readonly utf8: boolean
  readonly before: number
  readonly after: number
  readonly heading: boolean
  readonly between: boolean
  readonly limit: number
}

/** Compile patterns once, retaining Git's option precedence and errors. */
function parseFlags(
  fl: FlagView,
  patterns: readonly string[],
  origin: string,
  utf8: boolean,
): GrepFlags {
  let syntax = RegexSyntax.BASIC
  let fixed = false
  for (const [name] of fl.occurrences('basic_regexp', 'extended_regexp', 'fixed_strings')) {
    syntax = name === 'extended_regexp' ? RegexSyntax.EXTENDED : RegexSyntax.BASIC
    fixed = name === 'fixed_strings'
  }
  const ignoreCase = fl.asBool('ignore_case')
  const wholeWord = fl.asBool('word_regexp')
  const only = fl.asBool('only_matching') && !fl.asBool('invert_match')
  const parts: string[] = []
  for (const value of patterns) for (const part of value.split('\n')) parts.push(part)
  const compiled: PosixRegex[] = []
  let literals: LineRegex | null = null
  let needles: string[] | null = []
  // A single native scan avoids resending the line for each fragment.
  // Empty matches and word boundaries have Git-specific semantics.
  const plain: string[] = []
  if (only && !wholeWord && parts.length > 1) {
    for (const part of parts) {
      if (!part || (!fixed && posixEscape(part) !== part)) break
      plain.push(byteView(part, utf8))
    }
  }
  if (plain.length && plain.length === parts.length) {
    literals = new LineRegex(plain, 'fixed', ignoreCase, utf8)
    needles = literals.needles
  } else {
    for (const part of parts) {
      const view = byteView(part, utf8)
      let pattern: PosixRegex
      try {
        pattern = posixRegex(
          fixed ? posixEscape(view) : view,
          fixed || syntax === RegexSyntax.EXTENDED,
          'posix',
          ignoreCase,
          utf8,
          false,
          wholeWord,
        )
      } catch (err) {
        if (err instanceof RegexError) throw new PatternCompileError(origin, part, err.message)
        throw err
      }
      compiled.push(pattern)
      needles =
        needles === null || pattern.needles === null ? null : needles.concat(pattern.needles)
    }
  }
  const listing = fl.asBool('files_without_match')
    ? 'files_without_match'
    : fl.asBool('files_with_matches')
      ? 'files_with_matches'
      : ''
  let filename = true
  for (const name of fl.typedOrder('h', 'H')) filename = name === 'H'
  let binary = 'binary'
  for (const name of fl.typedOrder('text', 'args_I')) binary = name === 'text' ? 'text' : 'skip'
  let before = 0
  let after = 0
  for (const [name, spelled] of fl.occurrences('context', 'before_context', 'after_context')) {
    const amount = Math.max(Number(spelled), 0)
    if (name !== 'after_context') before = amount
    if (name !== 'before_context') after = amount
  }
  let numbers = false
  for (const [name] of fl.occurrences('line_number', 'no_line_number'))
    numbers = name === 'line_number'
  return {
    patterns: compiled,
    literals,
    wholeWord,
    only,
    column: fl.asBool('column'),
    needles,
    ignoreCase,
    invert: fl.asBool('invert_match'),
    numbers,
    count: fl.asBool('count'),
    listing,
    quiet: fl.asBool('quiet'),
    filename,
    nul: fl.asBool('null'),
    binary,
    utf8,
    before,
    after,
    heading: fl.asBool('heading'),
    between: fl.asBool('break'),
    limit: fl.asInt('max_count', -1),
  }
}

async function matches(line: string, flags: GrepFlags, signal?: AbortSignal): Promise<Span[]> {
  const found: Span[] = []
  const fragments = flags.only && !(flags.count || flags.listing || flags.quiet)
  if (flags.literals) {
    if (fragments) return flags.literals.extents(line, signal)
    return (await flags.literals.matches(line, signal)) ? [[0, 0]] : []
  }
  const single = flags.patterns.length === 1 ? flags.patterns[0] : undefined
  if ((fragments || flags.wholeWord) && single) {
    for (const groups of await single.all(line, signal)) {
      const span = groups[0]
      if (!span || (flags.wholeWord && span[0] === span[1])) continue
      found.push(span)
      if (!fragments || span[0] === span[1]) break
    }
    return found
  }
  let at = 0
  for (;;) {
    let best: Span | undefined
    for (const pattern of flags.patterns) {
      let span = (await pattern.search(line, at, signal))?.[0]
      if (span && flags.wholeWord && span[0] === span[1]) {
        span = null
        for (const [match] of await pattern.all(line, signal)) {
          if (match && match[0] >= at && match[0] < match[1]) {
            span = match
            break
          }
        }
      }
      if (!span) continue
      if (!(fragments || flags.column)) return [span]
      if (!best || span[0] < best[0] || (span[0] === best[0] && span[1] > best[1])) best = span
    }
    if (!best) return found
    found.push(best)
    if (!fragments || best[0] === best[1] || best[1] === line.length) return found
    at = best[1]
  }
}

const NEWLINE = new Uint8Array([10])

function row(
  flags: GrepFlags,
  label: string,
  mark: string,
  number: number,
  text: Uint8Array,
  column = 0,
): Uint8Array[] {
  return [
    encodeText(
      (flags.filename && !flags.heading ? label + mark : '') +
        (flags.numbers ? String(number) + mark : '') +
        (column ? String(column) + mark : ''),
    ),
    text,
    NEWLINE,
  ]
}

/** Select and render one file, preserving its content bytes. */
async function searched(
  data: Uint8Array,
  label: string,
  flags: GrepFlags,
  signal?: AbortSignal,
): Promise<[Uint8Array, boolean]> {
  const binary = data.subarray(0, BINARY_SNIFF).includes(0) && flags.binary !== 'text'
  if (binary && flags.binary === 'skip') return [new Uint8Array(), false]
  const sep = flags.nul ? '\0' : ':'
  const contextSep = flags.nul ? '\0' : '-'
  const rows: Uint8Array[] = []
  const budget = new YieldBudget(signal)
  let count = 0,
    number = 0,
    last = 0,
    after = 0,
    offset = 0
  let previous = 0,
    pending = 0
  const single =
    flags.patterns.length === 1 && !(flags.wholeWord || flags.only || flags.column)
      ? flags.patterns[0]
      : undefined
  const needle = !flags.ignoreCase && flags.needles?.length === 1 ? flags.needles[0] : undefined
  while (offset < data.length) {
    if (count === flags.limit && number >= after) break
    let stop = data.indexOf(10, offset)
    if (stop < 0) stop = data.length
    const raw = data.subarray(offset, stop)
    offset = stop + 1
    number++
    await budget.run()
    const line = byteView(raw, flags.utf8)
    const candidate = !needle || line.includes(needle)
    const spans = candidate && !single ? await matches(line, flags, signal) : null
    const hit =
      candidate && (single ? (await single.search(line, 0, signal)) !== null : !!spans?.length)
    const selected = count !== flags.limit && hit !== flags.invert
    if (!selected && number > after) {
      if (flags.before && !flags.only) {
        if (pending === flags.before) previous = data.indexOf(10, previous) + 1
        else pending++
      }
      continue
    }
    if (selected) {
      count++
      if (flags.quiet || flags.listing || (binary && !flags.count)) break
      if (flags.count) continue
      after = number + flags.after
    }
    const gap = number - last - pending - 1
    if (last && gap > 0 && (flags.before || flags.after)) {
      const extra = flags.only && selected ? Math.min(flags.before, gap - 1) : 0
      rows.push(encodeText('--\n'.repeat(1 + extra)))
    }
    while (pending) {
      const end = data.indexOf(10, previous)
      rows.push(...row(flags, label, contextSep, number - pending, data.subarray(previous, end)))
      previous = end + 1
      pending--
    }
    previous = offset
    if (flags.only && !spans?.length) continue
    last = number
    const mark = selected ? sep : contextSep
    let column = 0
    if (flags.column && (spans?.length || selected)) {
      const start = spans?.[0]?.[0] ?? 0
      column = 1 + fromByteView(line.slice(0, start), flags.utf8).length
    }
    if (flags.only) {
      let end = 0
      for (const [start, stop] of spans ?? []) {
        if (start === stop) continue
        const fragment = fromByteView(line.slice(start, stop), flags.utf8)
        rows.push(...row(flags, label, mark, number, fragment, column))
        if (column) column += fromByteView(line.slice(end, stop), flags.utf8).length
        end = stop
      }
    } else rows.push(...row(flags, label, mark, number, raw, column))
  }
  const found = flags.listing === 'files_without_match' ? count === 0 : count > 0
  if (!found || flags.quiet) return [new Uint8Array(), found]
  if (flags.listing) return [encodeText(label + (flags.nul ? '\0' : '\n')), true]
  if (flags.count)
    return [encodeText((flags.filename ? label + sep : '') + String(count) + '\n'), true]
  if (binary) return [encodeText(`Binary file ${label} matches\n`), true]
  if (rows.length && flags.filename && flags.heading) rows.unshift(encodeText(`${label}\n`))
  return [concat(rows), true]
}

/**
 * The searchable leaves of a tree-ish the session sees, keyed relative to it,
 * or a directly named blob.
 */
async function searchEntries(repo: Repo, name: string): Promise<Map<string, TreeEntry>> {
  const obj = await unwrapped(repo, await resolveObject(repo, name), name)
  if (obj.type === 'blob') return new Map([['', { mode: REGULAR_MODE, oid: obj.oid }]])
  const tree = await resolveTree(repo, name, obj)
  return shownEntries(repo, await treeEntries(repo, tree), await placeNamed(repo, name, tree))
}

/** Search tracked working files, index blobs, or named historical trees. */
export async function grep(
  _accessor: NOOPAccessor,
  _paths: PathSpec[],
  texts: string[],
  ctx: Context,
): Promise<CommandFnResult> {
  const fl = new FlagView(ctx.flags)
  checkSwitches(ctx, texts.slice(0, 1))
  let words = [...texts]
  let patterns = fl.asList('e')
  const origin = patterns.length ? '-e option' : 'command line'
  let paths: string[]
  let marked: boolean
  if (patterns.length) {
    ;[words, paths] = splitMarked(texts, ctx.argv ?? [])
    marked = (ctx.argv ?? []).includes('--')
    if (words.at(-1) === '--') words.pop()
  } else {
    const pattern = words.shift()
    if (pattern === undefined) {
      if (fl.asBool('h')) throw new UsageError(verbUsage(ctx), '')
      throw new GitError('no pattern given')
    }
    patterns = [pattern]
    marked = words.includes('--')
    const cut = marked ? words.indexOf('--') : words.length
    paths = words.slice(cut + 1)
    words = words.slice(0, cut)
  }
  const threads = fl.asInt('threads', 0)
  if (threads < 0) throw new GitError(`invalid number of threads specified (${String(threads)})`)
  const flags = parseFlags(fl, patterns, origin, utf8Locale(ctx.env))
  const repo = await opened(ctx, fl)
  const start = startPoint(fl).virtual
  const prefix = repoRelative(repo.location, start, '.')
  const cached = fl.asBool('cached')
  const untracked = fl.asBool('untracked')
  if (untracked && cached)
    throw new GitError("options '--untracked' and '--cached' cannot be used together")
  if (!untracked && (fl.asBool('exclude_standard') || fl.asBool('no_exclude_standard')))
    throw new GitError('--[no-]exclude-standard cannot be used for tracked contents')
  if (untracked && marked && words.length)
    throw new GitError('--no-index or --untracked cannot be used with revs')
  const sources: [string, Map<string, TreeEntry>][] = []
  for (const [index, word] of words.entries()) {
    if (word.startsWith('-'))
      throw new GitError(`option '${word}' must come before non-option arguments`)
    if (untracked) {
      const relative = repoRelative(repo.location, start, word)
      if (!/[*?[]/.test(word) && !(await exists(repo.vfs, repo.location.worktree.join(relative))))
        throw new NoSuchPathError(word)
      paths.push(word)
      continue
    }
    try {
      sources.push([word, await searchEntries(repo, word)])
    } catch (err) {
      if (!(err instanceof AmbiguousArgumentError || err instanceof InvalidRevisionNameError))
        throw err
      if (marked) throw new GitError(`unable to resolve revision: ${word}`)
      const relative = repoRelative(repo.location, start, word)
      if (!/[*?[]/.test(word) && !(await exists(repo.vfs, repo.location.worktree.join(relative))))
        throw new AmbiguousArgumentError(word)
      logger.debug?.(`Git grep operand is a pathspec: ${word}`)
      paths = [...words.slice(index), ...paths]
      break
    }
  }
  if (sources.length && cached) throw new GitError('both --cached and trees are given')
  if (!sources.length && !cached) {
    await requireWorkTree(requireVfs(ctx), repo.location, fl.asPath('work_tree') !== undefined)
  }
  const specs = pathspecPatterns(repo.location, start, paths)
  if (!specs.length) specs.push(prefix)
  const fully = await configBool(repo, 'core.quotepath', true)
  if (!sources.length) {
    const state = await readIndex(repo, repo.vfs)
    const entries = new Map(
      [...state.entries].map(([path, entry]) => [
        path,
        { mode: entry.mode.toString(8), oid: entry.oid },
      ]),
    )
    if (!cached) {
      for (const [path, conflict] of state.conflicts) {
        for (const entry of [conflict.this, conflict.other, conflict.ancestor]) {
          if (entry !== null && [REGULAR, EXECUTABLE].includes(entry.mode)) {
            entries.set(path, { mode: entry.mode.toString(8), oid: entry.oid })
            break
          }
        }
      }
    }
    const shown = shownEntries(repo, entries)
    if (untracked) {
      const tracked = new Set([
        ...visibleEntries(repo.location, state.entries).keys(),
        ...visibleEntries(repo.location, state.conflicts).keys(),
      ])
      const keepIgnored =
        fl.typedOrder('exclude_standard', 'no_exclude_standard').at(-1) === 'no_exclude_standard'
      const walked = await scan(
        requireVfs(ctx),
        repo.location,
        tracked,
        UNTRACKED_ALL,
        false,
        null,
        keepIgnored ? new IgnoreStack() : null,
        keepIgnored ? null : GITIGNORE,
      )
      for (const name of walked.untracked) shown.set(name, { mode: REGULAR_MODE, oid: '' })
    }
    sources.push(['', shown])
  }
  const mounts = mountsOf(ctx)
  // The work tree's files no line can match in, as its mount's search rules
  // them out for grep: one that lists the files without a match, or selects
  // the lines that do not, reads every file. As grep's operands are, a
  // directory a pathspec names is what the search is asked about, and a file
  // one names is read whatever a search says.
  let misses: ((path: PathSpec) => Promise<boolean>) | null = null
  if (!sources[0]?.[0] && !cached && !flags.invert && flags.listing !== 'files_without_match') {
    const texts = searchTerms(
      null,
      flags.needles === null ? null : [...flags.needles],
      false,
      false,
      false,
      false,
      flags.ignoreCase,
    )
    const scopes: PathSpec[] = []
    const named = new Set<string>()
    for (const root of texts === null ? [] : (patternRoots(specs) ?? [''])) {
      const at = root === '' ? repo.location.worktree : repo.location.worktree.join(root)
      if (await isDirectory(repo.vfs, at)) scopes.push(at)
      else named.add(at.virtual)
    }
    if (texts !== null) {
      misses = await ruledOut(commandFiles(ctx, scopes), ctx, scopes, named, {
        texts: texts[0],
        wholeWord: false,
        ignoreCase: flags.ignoreCase,
        lineOutput: false,
        readsBinary: flags.binary !== 'skip',
      })
    }
  }
  const out: Uint8Array[] = []
  let found = false
  let printedAny = false
  const fullName = fl.asBool('full_name')
  const read = new Map<string, number>()
  for (const [revision, entries] of sources) {
    for (const [path, entry] of [...entries].sort(([a], [b]) =>
      compareCodePoints(byteView(a), byteView(b)),
    )) {
      // Every source is what the session sees already, at the place its
      // tree stands.
      if (
        ![REGULAR_MODE, EXECUTABLE_MODE].includes(entry.mode) ||
        (path && !pathspecSelects(path, specs))
      )
        continue
      const target = repo.location.worktree.join(path)
      // A file the search rules out is never read, so it counts for nothing.
      if (misses !== null && !revision && (await misses(target))) continue
      if (mounts?.walkLimit !== undefined) {
        // A blob is read from the repository, a working-tree file from the
        // mount serving it, and each mount counts its own.
        const source = (revision || cached ? repo.location.gitdir : target).virtual
        const limit = mounts.walkLimit(source)
        const root = mounts.rootOf(source)
        const used = read.get(root) ?? 0
        if (limit >= 0 && used >= limit) {
          // Past the limit the search stops, and what it found so far
          // stands, as git keeps what it printed before a fatal.
          return [
            concat(out),
            new IOResult({
              exitCode: FATAL_EXIT,
              stderr: encodeText(
                `fatal: stopped after ${String(limit)} files (walk_limit); narrow the pathspec\n`,
              ),
            }),
          ]
        }
        read.set(root, used + 1)
      }
      let data: Uint8Array | null
      if (revision || cached) data = await blobData(repo, entry)
      else {
        if (await isLink(repo.vfs, target)) continue
        data = await readOptional(repo.vfs, target)
        if (data === null) continue
      }
      let label = fullName ? path || revision : relativePath(path || revision, prefix)
      if (!flags.nul) label = quotePath(label, false, fully)
      if (revision && path) label = revision + ':' + label
      const [rendered, hit] = await searched(data, label, flags, ctx.signal)
      found ||= hit
      if (hit && flags.quiet) return [null, new IOResult()]
      if (rendered.length > 0 && printedAny && !flags.listing && !flags.count) {
        if (flags.between) out.push(encodeText('\n'))
        else if (flags.before > 0 || flags.after > 0) out.push(encodeText('--\n'))
      }
      printedAny ||= rendered.length > 0
      out.push(rendered)
    }
  }
  return [concat(out), new IOResult({ exitCode: found ? 0 : 1 })]
}

import type { ConfigClient } from '../../../../core/api/base.ts'
import { concat } from '../../../../stdlib/bytes.ts'
import { IOResult } from '../../../../io/types.ts'
import { YieldBudget } from '../../../../io/yield_budget.ts'
import { byteView, encodeText, fromByteView, utf8Locale } from '../../../../shell/bytes.ts'
import { RegexError, SearchLimit } from '../../../../rs/errors.ts'
import {
  LineRegex,
  type LineSyntax,
  posixEscape,
  PosixRegex,
  posixRegex,
  type Span,
} from '../../../../rs/regex.ts'
import type { PathSpec } from '../../../../types.ts'
import type { CommandFnResult, Context } from '../../../types.ts'
import { FlagView } from '../../../spec/flag_view.ts'
import { commandFiles } from '../../../builtin/generic_bind/files.ts'
import { ruledOut } from '../../../builtin/generic_bind/search.ts'
import { searchTerms } from '../../../builtin/grep_pushdown.ts'
import {
  AmbiguousArgumentError,
  FATAL_EXIT,
  GitError,
  LateOptionError,
  NoSuchPathError,
  PatternCompileError,
  PatternLimitError,
  RevisionAndFilenameError,
  UnresolvedRevisionError,
  UsageError,
  WorkTreeLimitError,
} from './errors.ts'
import { assumed, intentToAdd, readIndex, skipWorktree } from './index_file.ts'
import { exists, isDirectory, isLink, readOptional } from './io.ts'
import { IgnoreStack } from './ignore.ts'
import {
  folderPattern,
  namedFile,
  opensMagic,
  pathBase,
  pathspecPatterns,
  pathspecSelects,
  patternRoots,
  repoRelative,
  visibleEntries,
  wildcard,
} from './pathspec.ts'
import { FileCount, scan } from './worktree.ts'
import { quotePath, relativePath } from './render.ts'
import {
  EXECUTABLE,
  EXECUTABLE_MODE,
  REGULAR,
  REGULAR_MODE,
  GITIGNORE,
  UNTRACKED_ALL,
  BINARY_SNIFF,
} from './constants.ts'
import { blobData } from './patch.ts'
import { configBool, type Repo } from './repo.ts'
import { opened, requireWorkTree } from './session.ts'
import { resolveObject, unwrapped } from './revparse.ts'
import { placeNamed, shownEntries } from './seen.ts'
import { resolveTree, treeEntries } from './tree.ts'
import { checkSwitches, splitMarked, startPoint, verbUsage, requireVfs } from './util.ts'
import { getLogger } from '../../../../utils/log.ts'
import type { TreeEntry } from './types.ts'
import { compareCodePoints } from '../../../../stdlib/str.ts'

const logger = getLogger('mirage.commands.cli.builtin.git.grep')

// How each option has a pattern read; the last one typed wins.
const SYNTAXES: Readonly<Record<string, LineSyntax>> = {
  basic_regexp: 'basic',
  extended_regexp: 'extended',
  fixed_strings: 'fixed',
  perl_regexp: 'perl',
}

/** A compiled search and presentation, independent of content source. */
interface GrepFlags {
  /** The line matchers, any of which may match; none where `fragments` is all of them. */
  readonly patterns: readonly PosixRegex[]
  /** The shared matcher for -o output, for -w and for Perl patterns. */
  readonly fragments: LineRegex | null
  /** Texts one of which every matching line holds, null when none are known. */
  readonly needles: readonly string[] | null
  readonly ignoreCase: boolean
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
  let syntax: LineSyntax = 'basic'
  for (const [name] of fl.occurrences(...Object.keys(SYNTAXES))) syntax = SYNTAXES[name] ?? syntax
  const ignoreCase = fl.asBool('ignore_case')
  const wholeWord = fl.asBool('word_regexp')
  const only = fl.asBool('only_matching') && !fl.asBool('invert_match')
  const parts: string[] = []
  for (const value of patterns) for (const part of value.split('\n')) parts.push(part)
  const listing = fl.asBool('files_without_match')
    ? 'files_without_match'
    : fl.asBool('files_with_matches')
      ? 'files_with_matches'
      : ''
  const count = fl.asBool('count')
  const quiet = fl.asBool('quiet')
  const compiled: PosixRegex[] = []
  let fragments: LineRegex | null = null
  let refusal: RegexError | null = null
  let needles: string[] | null = []
  if (syntax === 'perl' || wholeWord || (only && !(listing || count || quiet))) {
    const views: string[] = []
    for (const part of parts) views.push(byteView(part, utf8))
    try {
      fragments = new LineRegex(views, syntax, ignoreCase, utf8, wholeWord, false, true)
    } catch (err) {
      if (!(err instanceof RegexError)) throw err
      // Compile separately below to name the offending -e argument.
      refusal = err
    }
  }
  if (fragments) {
    needles = fragments.needles
  } else {
    for (const part of parts) {
      const view = byteView(part, utf8)
      let pattern: PosixRegex | LineRegex
      try {
        pattern =
          syntax === 'perl'
            ? new LineRegex([view], syntax, ignoreCase, utf8, false, false, true)
            : posixRegex(
                syntax === 'fixed' ? posixEscape(view) : view,
                syntax !== 'basic',
                'posix',
                ignoreCase,
                utf8,
              )
      } catch (err) {
        if (err instanceof RegexError) throw new PatternCompileError(origin, part, err.message)
        throw err
      }
      if (pattern instanceof PosixRegex) compiled.push(pattern)
      needles =
        needles === null || pattern.needles === null ? null : needles.concat(pattern.needles)
    }
    if (refusal) throw new PatternCompileError(origin, parts[0] ?? '', refusal.message)
  }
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
    fragments,
    only,
    column: fl.asBool('column'),
    needles,
    ignoreCase,
    invert: fl.asBool('invert_match'),
    numbers,
    count,
    listing,
    quiet,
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

/** Run a search of the shared matcher, a -P one past PCRE2's limit in git's words. */
async function within<T>(search: Promise<T>): Promise<T> {
  try {
    return await search
  } catch (err) {
    if (err instanceof SearchLimit) throw new PatternLimitError()
    throw err
  }
}

/**
 * Whether a line matches. git asks every pattern for its first match and looks no
 * further, and under -v stops at a pattern that matches (measured on 2.50.1
 * without color, which it searches the rest of a line for).
 */
async function selects(line: string, flags: GrepFlags, signal?: AbortSignal): Promise<boolean> {
  const { fragments, invert, patterns } = flags
  if (fragments && invert) return within(fragments.matches(line, signal))
  if (fragments) return (await within(fragments.first(line, signal))) !== null
  for (const pattern of patterns) if (await pattern.matches(line, signal)) return true
  return false
}

/**
 * Where the patterns match a line whose places -o or --column prints: each fragment
 * under -o, and otherwise the leftmost match alone.
 */
async function matches(line: string, flags: GrepFlags, signal?: AbortSignal): Promise<Span[]> {
  const { fragments, only } = flags
  if (fragments && only) return within(fragments.extents(line, signal))
  let best = fragments ? await within(fragments.first(line, signal)) : null
  for (const pattern of flags.patterns) {
    const span = (await pattern.search(line, 0, signal))?.[0]
    if (span && (!best || span[0] < best[0])) best = span
    if (best?.[0] === 0) break
  }
  return best ? [best] : []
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
  const placed =
    (flags.only || flags.column) && !(binary || flags.quiet || flags.listing || flags.count)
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
    const spans = candidate && placed ? await matches(line, flags, signal) : []
    const hit = spans.length > 0 || (candidate && !placed && (await selects(line, flags, signal)))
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
    if (flags.only && !spans.length) continue
    const mark = selected ? sep : contextSep
    let column = 0
    if (flags.column && (spans.length || selected)) {
      const start = spans[0]?.[0] ?? 0
      column = 1 + fromByteView(line.slice(0, start), flags.utf8).length
    }
    if (flags.only) {
      let end = 0
      for (const [start, stop] of spans) {
        if (start === stop) continue
        const fragment = fromByteView(line.slice(start, stop), flags.utf8)
        rows.push(...row(flags, label, mark, number, fragment, column))
        if (column) column += fromByteView(line.slice(end, stop), flags.utf8).length
        end = stop
      }
      if (!end) continue
    } else rows.push(...row(flags, label, mark, number, raw, column))
    last = number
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
  _client: ConfigClient,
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
  const base = pathBase(repo.location)
  const prefix = repoRelative(repo.location, base, '.')
  const cached = fl.asBool('cached')
  const untracked = fl.asBool('untracked')
  if (untracked && cached)
    throw new GitError("options '--untracked' and '--cached' cannot be used together")
  if (!untracked && (fl.asBool('exclude_standard') || fl.asBool('no_exclude_standard')))
    throw new GitError('--[no-]exclude-standard cannot be used for tracked contents')
  if (untracked && marked && words.length)
    throw new GitError('--no-index or --untracked cannot be used with revs')
  const sources: [string, Map<string, TreeEntry>][] = []
  const namesFile = (word: string): Promise<boolean> =>
    exists(repo.vfs, namedFile(repo.location, start, word))
  for (const word of untracked ? [] : words) {
    if (word.startsWith('-')) throw new LateOptionError(word)
    let tree: Map<string, TreeEntry>
    try {
      tree = await searchEntries(repo, word)
    } catch (err) {
      if (!(err instanceof UnresolvedRevisionError)) throw err
      if (marked) throw new GitError(`unable to resolve revision: ${word}`)
      if (!wildcard(word) && !(await namesFile(word))) {
        throw opensMagic(word) ? new AmbiguousArgumentError(word) : err
      }
      logger.debug?.(`Git grep operand is a pathspec: ${word}`)
      break
    }
    if (!marked && repo.location.prefix !== null && (await namesFile(word)))
      throw new RevisionAndFilenameError(word)
    sources.push([word, tree])
  }
  const rest = words.slice(sources.length)
  for (const word of rest) {
    if (word.startsWith('-')) throw new LateOptionError(word)
    if (!wildcard(word) && !(await namesFile(word))) throw new NoSuchPathError(word)
  }
  paths = [...rest, ...paths]
  if (sources.length && cached) throw new GitError('both --cached and trees are given')
  if (!sources.length && !cached) await requireWorkTree(repo.vfs, repo.location)
  const specs = pathspecPatterns(repo.location, base, paths, prefix)
  if (!specs.length) specs.push(folderPattern(prefix))
  const fully = await configBool(repo, 'core.quotepath', true)
  // The files git takes to be what the index has, whose blob it searches.
  const settled = new Set<string>()
  if (!sources.length) {
    const state = await readIndex(repo, repo.vfs)
    const entries = new Map<string, TreeEntry>()
    for (const [path, entry] of state.entries) {
      // `--cached` leaves out what `add -N` put there, and the work tree's
      // search a skip-worktree file, there or not (git 2.50.1).
      if (!untracked && (cached ? intentToAdd(entry) : skipWorktree(entry))) continue
      entries.set(path, { mode: entry.mode.toString(8), oid: entry.oid })
      if (!untracked && assumed(entry)) settled.add(path)
    }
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
        specs,
        keepIgnored ? new IgnoreStack() : null,
        keepIgnored ? null : GITIGNORE,
      )
      for (const name of walked.untracked) shown.set(name, { mode: REGULAR_MODE, oid: '' })
    }
    sources.push(['', shown])
  }
  // The work tree's files no line can match in, as its mount's search rules
  // them out for grep: one that lists the files without a match, or selects
  // the lines that do not, reads every file. As grep's operands are, a
  // directory a pathspec names is what the search is asked about, and a file
  // one names is read whatever a search says.
  let misses: ((path: PathSpec) => Promise<boolean>) | null = null
  if (!sources[0]?.[0] && !cached && !flags.invert && flags.listing !== 'files_without_match') {
    const texts = searchTerms(flags.needles)
    const scopes: PathSpec[] = []
    const named = new Set<string>()
    for (const root of texts === null ? [] : (patternRoots(specs) ?? [''])) {
      const at = root === '' ? repo.location.worktree : repo.location.worktree.join(root)
      if (await isDirectory(repo.vfs, at)) scopes.push(at)
      else named.add(at.virtual)
    }
    if (texts !== null) {
      misses = await ruledOut(commandFiles(ctx, scopes), ctx, scopes, named, {
        texts,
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
  const count = new FileCount(repo.vfs)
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
      const stored = revision !== '' || cached || settled.has(path)
      // A file the search rules out is never read, so it counts for nothing.
      if (misses !== null && !stored && (await misses(target))) continue
      try {
        // A blob is read from the repository, a working-tree file from the
        // mount serving it, and each mount counts its own.
        count.add(stored ? repo.location.gitdir : target)
      } catch (err) {
        if (!(err instanceof WorkTreeLimitError)) throw err
        // Past the limit the search stops, and what it found so far
        // stands, as git keeps what it printed before a fatal.
        return [
          concat(out),
          new IOResult({
            exitCode: FATAL_EXIT,
            stderr: encodeText(
              `fatal: stopped after ${String(err.limit)} files (walk_limit); narrow the pathspec\n`,
            ),
          }),
        ]
      }
      let data: Uint8Array | null
      if (stored) data = await blobData(repo, entry)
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

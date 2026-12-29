import { patternLines, patternOrigins, typedPatterns } from '../grep_pattern.ts'
import { parseFlags as grepFlags } from './grep.ts'
import { parseFlags as rgFlags } from './rg.ts'
import { UsageError } from '../../errors.ts'
import { osErrorText } from '../rg_scan.ts'
import { dispatchStat } from '../utils/paths.ts'
import { isStdin, resolveSource } from '../utils/stream.ts'
import { isSearchCommand, specOf } from '../../spec/builtins.ts'
import { FlagView, flagBag, flagOccurrences } from '../../spec/flag_view.ts'
import type { FlagValue } from '../../spec/types.ts'
import { loadFailure } from '../../../core/jq/index.ts'
import { IOResult, materialize, type ByteSource } from '../../../io/types.ts'
import type { DispatchFn } from '../../../runtime/types.ts'
import { decodeText, encodeText, lossyText } from '../../../shell/bytes.ts'
import { FileType, type PathSpec } from '../../../types.ts'
import { eisdir, isEisdir, isFsError, strerrorOf } from '../../../errors/fs.ts'
import { fsErrorLine } from '../../../errors/render.ts'

// The commands whose program files the executor reads before routing and
// lowers to their inline form. jq reads its -f file itself, after its option
// loop (OWN_OPTION_LOOP), so an option it refuses is reported first;
// FILE_KEYS still names its dest, so routing leaves the file out.
export const PROGRAM_FILE_COMMANDS = new Set(['grep', 'rg', 'zgrep', 'sed', 'awk'])

// ripgrep reads patterns from stdin once, and refuses both a second `-f -`
// and a `-` operand after it, exit 2 (14.1.1).
const RG_STDIN_REREAD = 'rg: error reading -f/--file from stdin: stdin has already been consumed\n'
const RG_STDIN_SEARCHED =
  'rg: error: attempted to read patterns from stdin while also searching stdin\n'

// The dest each command's spec gives its program file.
export const FILE_KEYS: Readonly<Record<string, string>> = {
  grep: 'file',
  rg: 'file',
  zgrep: 'file',
  sed: 'file',
  awk: 'f',
  jq: 'from_file',
}

/**
 * A program file the command cannot read, in its own words and code.
 *
 * sed could not open the file, exit 4. mawk quotes the name after `cannot
 * open`, and a file it opened and then failed to read, which is how a
 * directory fails, is a bare `read error`. jq could not open it, and calls a
 * directory one in words of its own. ripgrep appends the errno, with no space
 * after the colon for a failed read. zgrep copies each pattern file with cat,
 * so the line is cat's. grep names it as any operand. Every other code is 2.
 * Pinned on debian:stable-slim (grep 3.11, sed 4.9, mawk 1.3.4, jq 1.7.1,
 * ripgrep 14.1.1, gzip 1.13). Mirrors Python's program_file_refusal.
 */
export function programFileRefusal(name: string, path: PathSpec, err: unknown): [string, number] {
  const shown = path.rawPath
  const strerror = strerrorOf(err)
  const readFailed = isEisdir(err)
  if (name === 'sed') return [`sed: couldn't open file ${shown}: ${strerror}\n`, 4]
  if (name === 'awk') {
    if (readFailed) return [`awk: read error (${strerror})\n`, 2]
    return [`awk: cannot open "${shown}" (${strerror})\n`, 2]
  }
  if (name === 'jq') return [`jq: ${loadFailure(shown, err)}\n`, 2]
  if (name === 'rg')
    return [lossyText(`rg: ${shown}:${readFailed ? '' : ' '}${osErrorText(err)}\n`), 2]
  if (name === 'zgrep') return [fsErrorLine('cat', path, err), 2]
  return [fsErrorLine(name, path, err), 2]
}

/**
 * One program file's bytes, read through the dispatcher. A directory opens and
 * fails at its read, which a keyed store's own read cannot tell from nothing
 * being there, so a stat goes first; sed alone reads a directory as an empty
 * script (sed 4.9). Mirrors Python's read_program_file.
 */
export async function readProgramFile(
  name: string,
  path: PathSpec,
  dispatch: DispatchFn,
): Promise<Uint8Array> {
  if ((await dispatchStat(dispatch)(path)).type === FileType.DIRECTORY) {
    if (name === 'sed') return new Uint8Array()
    throw eisdir(path)
  }
  const [data] = await dispatch('read', path)
  return materialize(data as ByteSource)
}

/**
 * The invocation's program files, or an empty list for inline programs.
 * grep's --exclude-from files count: they are read the same way, once, before
 * routing. rg reads no pattern to list files or types.
 */
export function programFiles(name: string, bag: Record<string, FlagValue>): PathSpec[] {
  const fl = new FlagView(bag, specOf(name))
  if (name === 'rg' && (fl.asBool('files') || fl.asBool('type_list'))) return []
  const files = fl.asPaths(FILE_KEYS[name] ?? 'f')
  return name === 'grep' ? [...files, ...fl.asPaths('exclude_from')] : files
}

/**
 * Which of grep's -f and --exclude-from reads stdin: the first of them on the
 * line to name it; the other then reads nothing.
 */
function stdinReader(fl: FlagView): string | null {
  const paths = new Map<string, IterableIterator<PathSpec>>([
    ['file', fl.asPaths('file').values()],
    ['exclude_from', fl.asPaths('exclude_from').values()],
  ])
  for (const [name] of fl.occurrences('file', 'exclude_from')) {
    const next = paths.get(name)?.next()
    if (next !== undefined && next.done !== true && isStdin(next.value)) return name
  }
  return null
}

/**
 * grep's --exclude-from files read into the globs they hold. GNU grep takes
 * one glob per line, trailing blanks dropped and blank lines skipped, and `-`
 * is stdin (`source`, shared with -f). Each file's globs replace just its own
 * occurrence on the tape, leaving the surrounding --include, --exclude and
 * other options in place. A file grep cannot read stops it before it
 * searches anything, exit 2. Returns the flags,
 * whether stdin was read, and the refusal. Mirrors Python's
 * lower_exclude_from.
 */
async function lowerExcludeFrom(
  fl: FlagView,
  bag: Record<string, FlagValue>,
  source: ByteSource,
  dispatch: DispatchFn,
  captureStdin?: (data: Uint8Array) => void,
): Promise<[Record<string, FlagValue>, boolean, IOResult | null]> {
  const groups: string[][] = []
  let consumed = false
  const reader = stdinReader(fl)
  for (const path of fl.asPaths('exclude_from')) {
    let data: Uint8Array
    try {
      if (isStdin(path)) {
        data = reader === 'file' ? new Uint8Array() : await materialize(source)
        if (reader !== 'file' && !consumed) captureStdin?.(data)
        consumed = reader !== 'file'
      } else {
        data = await readProgramFile('grep', path, dispatch)
      }
    } catch (err) {
      if (!isFsError(err)) throw err
      const line = fsErrorLine('grep', path, err)
      return [bag, consumed, new IOResult({ exitCode: 2, stderr: encodeText(line) })]
    }
    const globs: string[] = []
    for (const line of decodeText(data).split('\n')) {
      let end = line.length
      while (end > 0 && ' \t\n\v\f\r'.includes(line.charAt(end - 1))) end--
      if (end > 0) globs.push(line.slice(0, end))
    }
    groups.push(globs)
  }
  const lowered = { ...bag, exclude_from: groups.flat() }
  const tape = flagOccurrences(lowered)
  const lists = groups.values()
  for (const entry of flagOccurrences(bag)) {
    if (entry[0] === 'exclude_from') {
      for (const glob of lists.next().value ?? []) tape.push(['exclude_from', glob])
    } else {
      tape.push(entry)
    }
  }
  return [lowered, consumed, null]
}

/**
 * grep's or rg's refusal of an option value on the line, or null. Both check
 * every value in their option loop and answer --help and --version only once
 * it is done (grep 3.11, ripgrep 14.1.1: `grep -D bogus -V` and `rg --sort
 * bogus --version` are refused). The pattern is not compiled yet, as neither
 * has by then. Mirrors Python's `value_refusal`.
 */
export function valueRefusal(name: string, bag: Record<string, FlagValue>): IOResult | null {
  const fl = new FlagView(bag, specOf(name))
  try {
    if (name === 'grep') grepFlags(fl)
    else if (name === 'rg') rgFlags(fl)
  } catch (err) {
    if (!(err instanceof UsageError)) throw err
    return new IOResult({ exitCode: err.exitCode, stderr: encodeText(`${err.message}\n`) })
  }
  return null
}

/** Read program files once before input routing or traversal fan-out.
 * Lower to the inline form so every native sub-run sees the same program,
 * including when reading it consumed stdin. Pinned against debian:stable-slim
 * (grep 3.11, sed 4.9, ripgrep 14.1.1).
 * `operands` are the path operands, which rg checks for a `-` once `-f -` has
 * read stdin. `captureStdin` retains stdin read as a program for handlers
 * that receive the original options.
 */
export async function prepareProgram(
  name: string,
  texts: string[],
  bag: Record<string, FlagValue>,
  stdin: ByteSource | null,
  dispatch: DispatchFn,
  operands: readonly PathSpec[] = [],
  captureStdin?: (data: Uint8Array) => void,
): Promise<[string[], Record<string, FlagValue>, ByteSource | null, IOResult | null]> {
  let fl = new FlagView(bag, specOf(name))
  const source = resolveSource(stdin)
  let consumed = false
  if (name === 'grep' && fl.asPaths('exclude_from').length > 0) {
    const [lowered, read, refusal] = await lowerExcludeFrom(fl, bag, source, dispatch, captureStdin)
    if (refusal !== null) return [texts, bag, stdin, refusal]
    bag = lowered
    consumed = read
    fl = new FlagView(bag, specOf(name))
  }
  const key = FILE_KEYS[name] ?? 'f'
  const files = fl.asPaths(key)
  if (files.length === 0) return [texts, bag, consumed ? source : stdin, null]
  // Only a literal `-` takes stdin in ripgrep's sense: `-f /dev/stdin` reads
  // the same bytes as a file, so neither refusal follows from it.
  let taken = false
  const pieces: Uint8Array[] = []
  for (const path of files) {
    try {
      if (isStdin(path)) {
        if (name === 'rg' && path.rawPath === '-') {
          if (taken) {
            return [
              texts,
              bag,
              stdin,
              new IOResult({ exitCode: 2, stderr: new TextEncoder().encode(RG_STDIN_REREAD) }),
            ]
          }
          taken = true
        }
        const data = await materialize(source)
        if (!consumed) captureStdin?.(data)
        pieces.push(data)
        consumed = true
      } else {
        pieces.push(await readProgramFile(name, path, dispatch))
      }
    } catch (err) {
      if (!isFsError(err)) throw err
      // Match GNU's fatal script-open status; ordinary input-file failures
      // still belong to the native command handlers.
      const [line, exitCode] = programFileRefusal(name, path, err)
      return [texts, bag, stdin, new IOResult({ exitCode, stderr: encodeText(line) })]
    }
  }
  if (taken && operands.some((p) => p.rawPath === '-')) {
    return [
      texts,
      bag,
      stdin,
      new IOResult({ exitCode: 2, stderr: new TextEncoder().encode(RG_STDIN_SEARCHED) }),
    ]
  }
  const out = isSearchCommand(name) ? flagBag(bag) : { ...bag }
  Reflect.deleteProperty(out, key)
  if (isSearchCommand(name) || name === 'zgrep') {
    const read = pieces.map((data) => patternLines(name, data))
    out.regexp = typedPatterns(fl, read)
    // Once read, the option holds where each pattern is from, which only grep's
    // refusal of one says. An empty list still tells no pattern from no -f.
    out[key] =
      name === 'rg' || fl.asBool('fixed_strings')
        ? []
        : patternOrigins(
            fl,
            files.map((path, i) => [path, read[i]?.length ?? 0]),
          )
  } else if (name === 'sed') {
    const expressions = fl.asList('expression').values()
    const scripts = pieces.map((data) => decodeText(data)).values()
    out.expression = fl
      .occurrences('expression', 'file')
      .map(([kind]) => (kind === 'expression' ? expressions : scripts).next().value ?? '')
  } else {
    texts = [pieces.map((data) => decodeText(data)).join('\n'), ...texts]
  }
  return [texts, out, consumed ? source : stdin, null]
}

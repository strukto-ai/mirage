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

import { fsStrerror, isEisdir, isFsError } from '../../../errors/fs.ts'
import { ByteSpool } from '../../../io/spool.ts'
import { OutputStream, closeQuietly } from '../../../io/stream.ts'
import { IOResult, type ByteSource } from '../../../io/types.ts'
import { closeStream, openStream } from '../../../rs/stream.ts'
import { byteView, encodeText, fromByteView } from '../../../shell/bytes.ts'
import type { JsonValue, PathSpec } from '../../../types.ts'
import { startsWith } from '../../../stdlib/bytes.ts'
import { describeEncoder } from '../../../utils/compress.ts'
import type { CommandFnResult, Context } from '../../types.ts'
import { quoteText } from '../../quote.ts'
import { specOf } from '../../spec/builtins.ts'
import { FlagView } from '../../spec/flag_view.ts'
import { CPUS } from '../constants.ts'
import { STDIN_OPERAND } from '../utils/constants.ts'
import type { LinkResolver } from '../utils/links.ts'
import { formatRecords } from '../utils/output.ts'
import {
  BAD_FORMAT,
  CREATE,
  DIRECTORY,
  HAS_SUFFIX,
  LINK,
  OPEN,
  OUTPUT_EXISTS,
  STDIN_NAME,
  UNKNOWN_SUFFIX,
  UNNAMED,
  type CompressorFiles,
  type CompressorFlags,
  type FailedInput,
  type Refused,
  type Tool,
  compressFiles,
  lastTyped,
} from './compressor.ts'
import type { GzipDataError } from '../../../utils/errors.ts'

// The presets, keyed as the spec names them.
const PRESETS: Readonly<Record<string, number>> = {
  fast: 0,
  args_1: 1,
  2: 2,
  3: 3,
  4: 4,
  5: 5,
  6: 6,
  7: 7,
  8: 8,
  best: 9,
}
const DEFAULT_PRESET = 6
// The options a filter chain is settled from beside the presets, each read
// where it was typed.
const CHAINED = [
  'lzma1',
  'lzma2',
  'x86',
  'powerpc',
  'ia64',
  'arm',
  'armthumb',
  'arm64',
  'sparc',
  'riscv',
  'delta',
  'filters',
  ...Array.from({ length: 9 }, (_, i) => `filters${String(i + 1)}`),
  'filters_help',
  'block_size',
  'block_list',
] as const
const FILTERS_HELP =
  'Filter chains are set using the --filters=FILTERS or --filters1=FILTERS ...\n' +
  '--filters9=FILTERS options. Each filter in the chain can be separated by\n' +
  "spaces or '--'. Alternatively a preset <0-9>[e] can be specified instead of\n" +
  'a filter chain.\n' +
  '\n' +
  'The supported filters and their options are:\n'
const CHECKS: ReadonlySet<string> = new Set(['none', 'crc32', 'crc64', 'sha256'])
const DEFAULT_CHECK = 'crc64'
// -F's names and the format each one is.
const FORMATS: Readonly<Record<string, string>> = {
  auto: 'auto',
  xz: 'xz',
  lzma: 'lzma',
  alone: 'lzma',
  lzip: 'lzip',
  raw: 'raw',
}
// What each name xz answers to starts as: whether it decompresses, whether
// it writes to standard output, and the format it reads and writes.
const NAMES: Readonly<Record<string, readonly [boolean, boolean, string]>> = {
  xz: [false, false, 'auto'],
  unxz: [true, false, 'auto'],
  xzcat: [true, true, 'auto'],
  lzma: [false, false, 'lzma'],
  unlzma: [true, false, 'lzma'],
  lzcat: [true, true, 'lzma'],
}
// The endings an input to compress in each format already has, the first
// one its output's.
const COMPRESS_SUFFIXES: Readonly<Record<string, readonly string[]>> = {
  auto: ['.xz', '.txz'],
  xz: ['.xz', '.txz'],
  lzma: ['.lzma', '.tlz'],
  raw: [],
}
const SUFFIXES: readonly (readonly [string, string])[] = [
  ['.xz', ''],
  ['.txz', '.tar'],
  ['.lzma', ''],
  ['.tlz', '.tar'],
  ['.lz', ''],
]
const XZ_MAGIC = Uint8Array.from([0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00])
const LZIP_MAGIC = Uint8Array.from([0x4c, 0x5a, 0x49, 0x50])
const LZMA_HEADER = 13
const LZMA_PROPS_MAX = (4 * 5 + 4) * 9 + 8
const LZMA_SIZE_MAX = 1n << 38n
const UNKNOWN_SIZE = (1n << 64n) - 1n
const DICT_UNKNOWN = 0xffffffff
const THREADS_MAX = 16384
const MULTIPLIERS: Readonly<Record<string, number>> = { k: 10, m: 20, g: 30 }
const MULTIPLIER_TAILS: ReadonlySet<string> = new Set(['', 'i', 'iB', 'B'])
// xz's verbosity: errors, warnings (its default), -v's lines.
const VERBOSITY_ERRORS = 1
const VERBOSITY_DEFAULT = 2
const VERBOSITY_VERBOSE = 3
const VERBOSITY_MAX = 4
// The modes, of which the last one typed wins.
export const MODES = ['compress', 'decompress', 'test', 'list'] as const
const RATIO_MAX = 9.999
// Sizes under this many bytes print as bytes, larger ones in the unit that
// keeps them under five digits.
const BYTES_SHOWN_MAX = 10000
const UNIT_DIGITS_MAX = 9999.9
const UNITS = ['KiB', 'MiB', 'GiB', 'TiB'] as const
const PERCENT_MAX = 99.9
const WARNING_EXIT = 2
const RAW_PRESET = [
  'Using a preset in raw mode is discouraged.',
  'The exact options of the presets may vary between software versions.',
] as const
const LZIP_REFUSED = 'Compression of lzip files (.lz) is not supported'
const RAW_NEEDS_SUFFIX = 'With --format=raw, --suffix=.SUF is required unless writing to stdout'
const UNRECOGNIZED = 'File format not recognized'
const ROBOT_REFUSED = 'Compression and decompression with --robot are not supported yet.'
const LIST_FORMATS: ReadonlySet<string> = new Set(['auto', 'xz'])
const LIST_REFUSED = '--list works only on .xz files (--format=xz or --format=auto)'
const LZMAINFO_HINT = "Try 'lzmainfo' with .lzma files."
const LIST_STDIN_REFUSED = '--list does not support reading from standard input'
const LIST_DIRECTORY = 'Is a directory, skipping'
const EMPTY_NAME = 'Empty filename, skipping'
const PRINTABLE_FIRST = 0x20
const PRINTABLE_LAST = 0x7e
const WORDS: Readonly<Record<string, readonly [string, number]>> = {
  [BAD_FORMAT]: [`{p}: {name}: ${UNRECOGNIZED}`, 1],
  [UNNAMED]: [`{p}: ${EMPTY_NAME}`, 1],
  [OPEN]: ['{p}: {name}: {why}', 1],
  [DIRECTORY]: ['{p}: {name}: Is a directory, skipping', 2],
  [LINK]: ['{p}: {name}: Is a symbolic link, skipping', 2],
  [HAS_SUFFIX]: ["{p}: {name}: File already has '{suffix}' suffix, skipping", 2],
  [UNKNOWN_SUFFIX]: ['{p}: {name}: Filename has an unknown suffix, skipping', 2],
  [OUTPUT_EXISTS]: ['{p}: {out}: File exists', 1],
  [CREATE]: ['{p}: {out}: {why}', 1],
}

/** What xz's options say beyond the shared ones: the format read and
 * written (`auto` reading any of xz, lzip and lzma and writing xz), the
 * check an .xz stream ends blocks with, the presets and the options a
 * filter chain is settled from (`[name, value]` each in the order typed),
 * whether the stream is cut into blocks as xz's threaded encoder cuts it
 * (only -T1 writes one block), the threads that encoder may use (the
 * session's processors for -T0), the verbosity, 0 silent to 4 with 2 xz's
 * default, --single-stream (whatever follows the first stream left
 * unread), --ignore-check (integrity checks unverified), -Q (a warning
 * leaving the exit status alone), -l (the mode typed last), --robot (the
 * listing in tab-separated lines) and whether --robot was typed before
 * --filters-help, which then lists the filters alone. Mirrors Python's
 * XzSettings. */
interface XzSettings {
  readonly format: string
  readonly check: string
  readonly typed: readonly JsonValue[]
  readonly threaded: boolean
  readonly threads: number
  readonly verbosity: number
  readonly singleStream: boolean
  readonly ignoreCheck: boolean
  readonly noWarn: boolean
  readonly listing: boolean
  readonly robot: boolean
  readonly robotHelp: boolean
}

/** What xz's options settle of its filter chains: xz's lines for a value
 * it refuses where the value was typed, what `--filters-help` lists (null
 * unless it was reached), whether the default chain was typed and not a
 * preset's, what xz warns of before it starts, and its lines for chains
 * it will not code with, once every option is read. Mirrors Python's
 * Chains. */
interface Chains {
  readonly refusal: readonly string[]
  readonly help: string | null
  readonly custom: boolean
  readonly warnings: readonly string[]
  readonly unfit: readonly string[]
}

const NO_CHAINS: Chains = { refusal: [], help: null, custom: false, warnings: [], unfit: [] }

/** xz's presets and the options a filter chain is settled from, in the
 * order typed: `[name, value]` each, a preset as its digit and any other
 * value one character per byte. Mirrors Python's typed_options. */
function typedOptions(fl: FlagView): JsonValue[] {
  const typed: JsonValue[] = []
  for (const [name, text] of fl.texts(...Object.keys(PRESETS), 'extreme', ...CHAINED)) {
    const preset = PRESETS[name]
    typed.push(preset === undefined ? [name, byteView(text)] : ['preset', String(preset)])
  }
  return typed
}

/** What the engine makes of the options typed: xz's refusal of one, or the
 * chains they settle (`used` says they will code data, as they do when
 * compressing and when reading a raw stream). A line that types presets
 * alone settles nothing more than a preset's chain. Mirrors Python's
 * settle. */
async function settle(
  typed: readonly JsonValue[],
  form: string,
  threaded: boolean,
  used: boolean,
): Promise<Chains> {
  const presets = typed.every(
    (entry) => Array.isArray(entry) && (entry[0] === 'preset' || entry[0] === 'extreme'),
  )
  if (presets) return NO_CHAINS
  const engine = await openStream('compress', {
    operation: 'settle',
    format: form,
    typed: [...typed],
    threaded,
    used,
  })
  try {
    const told = JSON.parse(new TextDecoder().decode(engine.metadata())) as Partial<{
      refusal: string[]
      help: string
      custom: boolean
      warnings: string[]
      unfit: string[] | null
    }>
    return {
      refusal: told.refusal ?? [],
      help: told.help ?? null,
      custom: told.custom ?? false,
      warnings: told.warnings ?? [],
      unfit: told.unfit ?? [],
    }
  } finally {
    await closeStream(engine)
  }
}

/** xz's verbosity: each -q a step down and each -v a step up from the
 * default, held between silent and debug as each is read. */
function verbosityOf(fl: FlagView): number {
  let level = VERBOSITY_DEFAULT
  for (const [name, value] of fl.occurrences('quiet', 'verbose')) {
    const count = Number(value)
    level = name === 'quiet' ? Math.max(0, level - count) : Math.min(VERBOSITY_MAX, level + count)
  }
  return level
}

/** `-T`'s value as xz reads it: blanks skipped, `max`, digits with an
 * optional KiB, MiB or GiB multiplier, at most 16384, and whether a leading
 * `+` asked for the threaded encoder even for one thread. Text answers xz's
 * refusal lines. Mirrors Python's thread_count. */
export function threadCount(given: string, command: string): readonly [number, boolean] | string {
  const forced = given.startsWith('+')
  const value = (forced ? given.slice(1) : given).replace(/^[ \t]+/, '')
  if (value === 'max') return [THREADS_MAX, forced]
  const digits = /^[0-9]*/.exec(value)?.[0] ?? ''
  if (digits === '') return `${command}: ${value}: Value is not a non-negative decimal integer`
  let count = BigInt(digits)
  const rest = value.slice(digits.length)
  if (rest !== '') {
    const shift = MULTIPLIERS[(rest[0] ?? '').toLowerCase()]
    if (shift === undefined || !MULTIPLIER_TAILS.has(rest.slice(1))) {
      return (
        `${command}: ${rest}: Invalid multiplier suffix\n` +
        `${command}: Valid suffixes are 'KiB' (2^10), 'MiB' (2^20), and 'GiB' (2^30).`
      )
    }
    count <<= BigInt(shift)
  }
  if (count > BigInt(THREADS_MAX))
    return `${command}: Value of the option 'threads' must be in the range [0, ${String(THREADS_MAX)}]`
  return [Number(count), forced]
}

/** xz's options as `command` reads them; `-z`, `-d`, `-t` and `-l` are a
 * family where the last typed wins, and the name sets where each starts. A value
 * xz refuses answers its lines, and exits 1. */
function parseFlags(
  fl: FlagView,
  command: string,
): readonly [CompressorFlags, XzSettings] | string {
  const threads = fl.asStr('threads')
  const counted = threads === undefined ? ([0, false] as const) : threadCount(threads, command)
  if (typeof counted === 'string') return counted
  const [count, forced] = counted
  const checks: readonly [string, ReadonlySet<string>, string][] = [
    ['check', CHECKS, 'Unsupported integrity check type'],
    ['format', new Set(Object.keys(FORMATS)), 'Unknown file format type'],
  ]
  for (const [name, valid, why] of checks) {
    const given = fl.asStr(name)
    if (given !== undefined && !valid.has(given)) return `${command}: ${quoteText(given)}: ${why}`
  }
  const suffix = fl.asStr('suffix') ?? null
  if (suffix !== null && (suffix === '' || suffix.includes('/')))
    return `${command}: ${quoteText(suffix)}: Invalid filename suffix`
  const [decompress, toStdout, defaultFormat] = NAMES[command] ?? [false, false, 'auto']
  const mode = lastTyped(fl, ...MODES)
  const preset = lastTyped(fl, ...Object.keys(PRESETS))
  const given = fl.asStr('format')
  const form = given === undefined ? defaultFormat : (FORMATS[given] ?? defaultFormat)
  const verbosity = verbosityOf(fl)
  const flags: CompressorFlags = {
    decompress: mode === 'decompress' || (mode === null && decompress),
    test: mode === 'test',
    keep: fl.asBool('keep'),
    force: fl.asBool('force'),
    toStdout: fl.asBool('stdout') || toStdout,
    quiet: Math.max(0, VERBOSITY_DEFAULT - verbosity),
    verbose: Math.max(0, verbosity - VERBOSITY_DEFAULT),
    level: preset === null ? DEFAULT_PRESET : (PRESETS[preset] ?? DEFAULT_PRESET),
    suffix,
  }
  const order = fl.texts('robot', 'filters_help').map(([name]) => name)
  return [
    flags,
    {
      format: form,
      check: fl.asStr('check') ?? DEFAULT_CHECK,
      typed: typedOptions(fl),
      threaded: forced || count !== 1,
      threads: count === 0 ? CPUS : count,
      verbosity,
      singleStream: fl.asBool('single_stream'),
      ignoreCheck: fl.asBool('ignore_check'),
      noWarn: fl.asBool('no_warn'),
      listing: mode === 'list',
      robot: fl.asBool('robot'),
      robotHelp: order[0] === 'robot',
    },
  ]
}

/** A name as xz shows it in the C locale: each byte that is not printable
 * ASCII a question mark. Mirrors Python's masked. */
export function masked(name: string): string {
  return Array.from(encodeText(name), (byte) =>
    byte >= PRINTABLE_FIRST && byte <= PRINTABLE_LAST ? String.fromCharCode(byte) : '?',
  ).join('')
}

/** Whether `head` opens a .lzma file as xz judges one: properties in range,
 * a dictionary of 2^n or 2^n + 2^(n-1) bytes, and a size under 256 GiB
 * unless unknown. Mirrors Python's is_lzma. */
export function isLzma(head: Uint8Array): boolean {
  const props = head[0] ?? 0
  if (head.length < LZMA_HEADER || props > LZMA_PROPS_MAX) return false
  if ((props % 9) + Math.floor((props % 45) / 9) > 4) return false
  const view = new DataView(head.buffer, head.byteOffset, head.byteLength)
  const dictSize = view.getUint32(1, true)
  if (dictSize !== DICT_UNKNOWN) {
    let rounded = dictSize - 1
    for (const shift of [2, 3, 4, 8, 16]) rounded = (rounded | (rounded >>> shift)) >>> 0
    if (dictSize === 0 || rounded + 1 !== dictSize) return false
  }
  const size = view.getBigUint64(5, true)
  return size === UNKNOWN_SIZE || size <= LZMA_SIZE_MAX
}

/** Whether xz in `form` reads `head` as an input it decodes. */
function recognizes(head: Uint8Array, form: string): boolean {
  if (form === 'raw') return true
  return (
    ((form === 'auto' || form === 'xz') && startsWith(head, XZ_MAGIC)) ||
    ((form === 'auto' || form === 'lzip') && startsWith(head, LZIP_MAGIC)) ||
    ((form === 'auto' || form === 'lzma') && isLzma(head))
  )
}

/** A byte count as xz -v prints one. */
export function sizeText(value: number): string {
  if (value < BYTES_SHOWN_MAX) return `${String(value)} B`
  let scaled = value
  for (let unit = 0; ; unit++) {
    scaled /= 1024
    if (scaled <= UNIT_DIGITS_MAX || unit === UNITS.length - 1)
      return `${scaled.toFixed(1)} ${UNITS[unit] ?? ''}`
  }
}

/** xz -v's sizes and their ratio, past the name. */
function sizesText(compressed: number, uncompressed: number): string {
  const ratio = uncompressed > 0 ? compressed / uncompressed : RATIO_MAX + 1
  const said = ratio > RATIO_MAX ? `> ${String(RATIO_MAX)}` : `= ${ratio.toFixed(3)}`
  return `${sizeText(compressed)} / ${sizeText(uncompressed)} ${said}`
}

/** xz -v's line for an input compressed; xz does not use the name
 * column's width. */
function summary(name: string, readIn: number, written: number): string {
  return `${name}: ${sizesText(written, readIn)}`
}

/** xz -v's line for an input decompressed or tested. */
function decodedNote(name: string, readIn: number, written: number): string {
  return `${name}: ${sizesText(readIn, written)}`
}

/** xz's lines for an input that will not code, or that decoded with a
 * warning: the name typed in place of the stream's stand-in, and on to the
 * next input, unless xz gives the run up there, what it had written of the
 * output left behind. Under -v a line the decoder said once it had taken
 * and made something is framed by the progress then, a file of known
 * length saying how much of it that is, and an error is followed by that
 * progress again. After warnings alone the output stands, its summary to
 * follow as on success; `-q` hides the warnings. Mirrors Python's
 * decode_failed. */
function decodeFailed(error: GzipDataError, failed: FailedInput): Refused {
  const flags = failed.flags
  const warned = error.exitCode === WARNING_EXIT
  const size = failed.size ?? 0
  const framed = ([taken, made]: readonly [number, number]): string => {
    const done =
      size > 0 ? `${Math.min((taken / size) * PERCENT_MAX, PERCENT_MAX).toFixed(1)} %, ` : ''
    return `${failed.name}: ${done}${sizesText(taken, made)}`
  }
  const lines: string[] = []
  const last = error.reasons.length - 1
  error.reasons.forEach((reason, index) => {
    if ((warned || index < last) && flags.quiet > 0) return
    const at = error.progress[index] ?? null
    if (flags.verbose > 0 && at !== null) lines.push(framed(at))
    const named = reason.replaceAll('({})', failed.name)
    lines.push(failed.program + (named.startsWith('xz') ? named.slice(2) : named))
  })
  const final = error.progress[last] ?? null
  if (flags.verbose > 0 && !warned && final !== null) lines.push(framed(final))
  return {
    lines: lines.join('\n'),
    code: error.exitCode,
    fatal: error.fatal,
    leavesOutput: error.fatal,
    stands: warned,
  }
}

/** xz's line for standard input that opened and then failed to read, in
 * every mode; the run goes on to the next input. Mirrors Python's
 * read_failed. */
function readFailed(failed: FailedInput): Refused {
  return {
    lines: `${failed.program}: ${failed.name}: Read error: ${failed.why ?? ''}`,
    code: 1,
  }
}

/** What xz warns of before it starts, unless `-q` hides warnings: what
 * the engine says of the options, and under `-F raw` that a preset's chain
 * is no stable one. Mirrors Python's _warnings. */
function warnings(settings: XzSettings, chains: Chains): string[] {
  if (settings.verbosity < VERBOSITY_DEFAULT) return []
  const raw = settings.format === 'raw' && !chains.custom
  return [...chains.warnings, ...(raw ? RAW_PRESET : [])]
}

function toolFor(
  command: string,
  flags: CompressorFlags,
  settings: XzSettings,
  chains: Chains,
  described: readonly string[] = [],
): Tool {
  const form = settings.format
  const decodeOptions: Record<string, JsonValue> = {
    passthrough: flags.decompress && flags.toStdout && flags.force,
    single_stream: settings.singleStream,
    ignore_check: settings.ignoreCheck,
  }
  if (form === 'raw') decodeOptions.typed = [...settings.typed]
  const warned = warnings(settings, chains)
  return {
    program: command,
    codec: form,
    words: WORDS,
    suffixes: form === 'raw' ? [] : SUFFIXES,
    firstErrorSticks: true,
    decodeFailed,
    readFailed,
    silencedAt: { 1: 2, 2: 1 },
    summary,
    decodedNote,
    encodeOptions: {
      typed: [...settings.typed],
      check: settings.check,
      threaded: settings.threaded,
    },
    decodeOptions,
    compressSuffixes: COMPRESS_SUFFIXES[form] ?? [],
    recognizes: (head) => recognizes(head, form),
    header: LZMA_HEADER,
    preamble: [...warned, ...described].map((line) => `${command}: ${line}`),
    noWarn: settings.noWarn,
    countsTaken: true,
    mask: masked,
  }
}

/** `xz -l`: each operand's streams and blocks as its index tells them, read
 * through the spans the engine asks for, and the totals after the last.
 * Under `-v` each operand gets a heading numbered among them all, failing
 * ones included; standard input is refused, a directory skipped with a
 * warning. `warned` is what xz warned of before it started. Mirrors
 * Python's list_files. */
export async function listFiles(
  paths: PathSpec[],
  read: (path: PathSpec) => AsyncIterable<Uint8Array>,
  stdin: ByteSource | null,
  command: string,
  settings: XzSettings,
  warned: readonly string[] = [],
): Promise<CommandFnResult> {
  const lines: string[] = warned.map((line) => `${command}: ${line}`)
  if (!LIST_FORMATS.has(settings.format)) {
    const refused = [LIST_REFUSED, ...(settings.format === 'lzma' ? [LZMAINFO_HINT] : [])]
    const said =
      settings.verbosity >= VERBOSITY_ERRORS ? refused.map((line) => `${command}: ${line}`) : []
    return [null, new IOResult({ exitCode: 1, stderr: formatRecords([...lines, ...said]) })]
  }
  const engine = await openStream('compress', {
    operation: 'list',
    verbosity: settings.verbosity,
    robot: settings.robot,
  })
  const operands = paths.length > 0 ? paths : [STDIN_OPERAND]
  const io = new IOResult()
  if (lines.length > 0) io.stderr = formatRecords(lines)
  const report = (line: string, code: number): void => {
    const status = settings.noWarn && code === WARNING_EXIT ? 0 : code
    io.exitCode = io.exitCode === 1 || status === 1 ? 1 : Math.max(io.exitCode, status)
    const least = code === WARNING_EXIT ? VERBOSITY_DEFAULT : VERBOSITY_ERRORS
    if (settings.verbosity >= least) {
      lines.push(`${command}: ${line}`)
      io.stderr = formatRecords(lines)
    }
  }
  async function* run(): AsyncGenerator<Uint8Array> {
    let headed = false
    try {
      for (const [index, p] of operands.entries()) {
        if (p.rawPath === '') {
          report(EMPTY_NAME, 1)
          continue
        }
        const onStdin = p.rawPath === '-'
        const name = masked(onStdin ? STDIN_NAME : p.rawPath)
        if (
          settings.verbosity >= VERBOSITY_VERBOSE &&
          !settings.robot &&
          (operands.length > 1 || !onStdin)
        ) {
          const gap = headed ? '\n' : ''
          yield encodeText(`${gap}${name} (${String(index + 1)}/${String(operands.length)})\n`)
          headed = true
        }
        if (onStdin) {
          report(LIST_STDIN_REFUSED, 1)
          continue
        }
        const reading = read(p)
        const spool = new ByteSpool()
        try {
          try {
            await spool.fill(reading)
          } catch (error) {
            if (isEisdir(error)) report(`${name}: ${LIST_DIRECTORY}`, WARNING_EXIT)
            else if (isFsError(error)) report(`${name}: ${String(fsStrerror(error))}`, 1)
            else throw error
            continue
          }
          engine.begin({ name, size: spool.size })
          for (let taken = engine.request(); taken !== null; taken = engine.request()) {
            const [request] = taken
            const data = await spool.read(Number(request.offset), Number(request.size))
            const output = engine.respond({}, data)
            if (output.byteLength > 0) yield output
          }
        } finally {
          await spool.close()
          await closeQuietly(reading)
        }
        const said = JSON.parse(new TextDecoder().decode(engine.metadata())) as {
          error: string | null
        }
        if (said.error !== null) report(`${name}: ${said.error}`, 1)
      }
      const totals = engine.finish()
      if (totals.byteLength > 0) yield totals
    } finally {
      await closeStream(engine)
    }
  }
  return [new OutputStream(run(), () => closeQuietly(stdin)), io]
}

/** Run xz under one of its names (`xz`, `unxz`, `xzcat`, `lzma`, `unlzma`
 * or `lzcat`) over resolved operands. Pinned against xz 5.8.1. */
export async function xzGeneric(
  paths: PathSpec[],
  ctx: Context,
  files: CompressorFiles,
  resolver: LinkResolver | null,
  command: string,
): Promise<CommandFnResult> {
  const parsed = parseFlags(new FlagView(ctx.flags, specOf(command)), command)
  if (typeof parsed === 'string') {
    return [null, new IOResult({ exitCode: 1, stderr: encodeText(`${parsed}\n`) })]
  }
  const [flags, settings] = parsed
  const decoding = flags.decompress || flags.test
  const raw = settings.format === 'raw'
  const coding = !settings.listing && (raw || !decoding)
  const chains = await settle(settings.typed, settings.format, settings.threaded, coding)
  const shown = settings.verbosity >= VERBOSITY_ERRORS
  const refused = (lines: readonly string[], warned: readonly string[] = []): CommandFnResult => {
    const said = [...warned, ...(shown ? lines : [])]
    const text = said.map((line) => `${command}: ${line}\n`).join('')
    return [null, new IOResult({ exitCode: 1, stderr: fromByteView(text) })]
  }
  if (chains.refusal.length > 0) return refused(chains.refusal)
  if (chains.help !== null) {
    const lead = settings.robotHelp ? '' : FILTERS_HELP
    return [encodeText(lead + chains.help), new IOResult()]
  }
  const noted = settings.verbosity >= VERBOSITY_DEFAULT ? [...chains.warnings] : []
  if (settings.listing) return listFiles(paths, files.read, ctx.stdin, command, settings, noted)
  if (settings.format === 'lzip' && !decoding) return refused([LZIP_REFUSED])
  if (
    raw &&
    flags.suffix === null &&
    !(flags.toStdout || flags.test) &&
    paths.some((p) => p.rawPath !== '-')
  )
    return refused([RAW_NEEDS_SUFFIX], noted)
  if (chains.unfit.length > 0) return refused(chains.unfit, noted)
  const described =
    settings.verbosity >= VERBOSITY_MAX && coding
      ? await describeEncoder(settings.format, flags.level, settings.threads, {
          typed: [...settings.typed],
          threaded: settings.threaded,
          decode: decoding,
        })
      : []
  const tool = toolFor(command, flags, settings, chains, described)
  if (settings.robot) {
    const robot = shown ? [`${command}: ${ROBOT_REFUSED}`] : []
    const lines = [...(tool.preamble ?? []), ...robot]
    return [null, new IOResult({ exitCode: 1, stderr: formatRecords(lines) })]
  }
  return compressFiles(paths, tool, flags, files, ctx.stdin, resolver)
}

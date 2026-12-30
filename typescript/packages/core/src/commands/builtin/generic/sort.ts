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

import { chunks } from '../../../io/cooperative.ts'
import { ByteSpool } from '../../../io/spool.ts'
import { closeQuietly, drain, OutputStream, rechunk } from '../../../io/stream.ts'
import { listedNames } from '../utils/files0.ts'
import { RandomSource } from '../utils/random_source.ts'
import { isStdin, stdinStream, stdinUnopened } from '../utils/stream.ts'
import { recordSeparator } from '../utils/lines.ts'
import { IOResult, type ByteSource, type CommandOutput } from '../../../io/types.ts'
import { YieldBudget } from '../../../io/yield_budget.ts'
import { StreamRefusal } from '../../../rs/errors.ts'
import {
  chainOutput,
  closeStream,
  openStream,
  runStream,
  type OpenStream,
} from '../../../rs/stream.ts'
import { LineFacts, PathSpec, type JsonValue } from '../../../types.ts'
import { concat } from '../../../utils/bytes.ts'
import { fsStrerror, isEisdir, isFsError, isUnopened } from '../../../errors/fs.ts'
import { ZERO_LENGTH_NAME } from '../../../errors/constants.ts'
import { posixPhrase } from '../../../errors/posix.ts'
import { stripSlash } from '../../../utils/slash.ts'
import { type IdSource, SystemIdSource } from '../../../utils/ids.ts'
import { shellQuote, shellQuoteAlways } from '../../../utils/quote.ts'
import type { CommandFnResult, Context } from '../../types.ts'
import { refused, scan } from '../../../rs/scan.ts'
import { encodeText, fromByteView } from '../../../shell/bytes.ts'
import { markPipeReaderDraining } from '../../../shell/console/pipe.ts'
import { OPERAND, REFUSED } from '../../spec/constants.ts'
import { FlagView } from '../../spec/flag_view.ts'
import { type FlagValue } from '../../spec/types.ts'
import { specOf } from '../../spec/builtins.ts'
import { usageHint } from '../../spec/usage.ts'
import { IO_BUFFER_SIZE, SPOOL_MEMORY_LIMIT } from '../../../io/constants.ts'
import { RandomSourceError } from '../errors.ts'

const ENC = new TextEncoder()

/** What `--debug` adds to a sort. Mirrors SortDebug in sort.py. */
export interface SortDebug {
  /** The lines it warns with before any input is read. */
  warnings: Uint8Array
  /** The engine that marks, beneath each record written, what every key reads of it. */
  config: Record<string, JsonValue>
}

export interface SortFlags {
  /** The engine's configuration, as mirage-rs read it. */
  config: Record<string, JsonValue>
  check: boolean
  checkQuiet: boolean
  merge: boolean
  output: PathSpec | null
  zeroTerminated: boolean
  random: boolean
  debug: SortDebug | null
}

// The options sort's grammar in mirage-rs reads.
const GRAMMAR = [
  'reverse',
  'numeric_sort',
  'general_numeric_sort',
  'human_numeric_sort',
  'version_sort',
  'month_sort',
  'ignore_case',
  'dictionary_order',
  'ignore_nonprinting',
  'ignore_leading_blanks',
  'unique',
  'stable',
  'zero_terminated',
  'field_separator',
  'key',
  'output',
  'c',
  'C',
  'check',
  'random_sort',
  'random_source',
  'sort',
  'buffer_size',
  'parallel',
  'batch_size',
  'compress_program',
  'debug',
  'merge',
] as const

// The options naming a file whose word the scan compares as typed.
const WORDS = ['output', 'random_source'] as const

// The variable that names the locale of every category, and the prefix of
// those that name one category's; `--debug` says which collation they set.
const LOCALE_DEFAULT = 'LANG'
const LOCALE_PREFIX = 'LC_'

// The steps GNU sort names when a file fails it. GNU checks that every input
// is readable before it reads any (`cannot read`), opens the output and the
// one input -c reads (`open failed`), stats every input it is about to sort
// (`stat failed`), and only then reads (`read failed`).
export const CANNOT_READ = 'cannot read'
export const OPEN_FAILED = 'open failed'
export const STAT_FAILED = 'stat failed'
export const READ_FAILED = 'read failed'

// The step at which GNU sort first meets an input's failure, declared in
// the order GNU takes the steps, so the value is also the precedence: sort
// runs every input through one step before it moves any of them to the
// next, and a missing second input is reported ahead of an unreadable
// first one. Mirrors InputStage in sort.py.
export enum InputStage {
  ACCESS = 0,
  STAT = 1,
  READ = 2,
}

// Which step an input failure belongs to, told by its strerror.
// euidaccess(R_OK) passes a directory, so GNU meets one only when the read
// of it fails, and a mount's record cap refuses the same way. A standard
// input that was never open fails the fstat plain sort takes of every input
// before reading, but `-m` and `-c` never stat and fail on the read
// instead, as one open for writing only always does (`unopened` false).
// Classified by the strerror a renderer wrote, so the stream path, which
// only holds a rendered line, sorts a failure into the same step as a
// command holding the error. Mirrors input_stage in sort.py.
export function inputStage(strerror: string, sorting: boolean, unopened = true): InputStage {
  if (strerror === posixPhrase('EBADF')) {
    return sorting && unopened ? InputStage.STAT : InputStage.READ
  }
  for (const code of ['EISDIR', 'EFBIG'] as const) {
    if (strerror === posixPhrase(code)) return InputStage.READ
  }
  return InputStage.ACCESS
}

// GNU sort's line for a failed step: the step, the name, the errno.
export function stepFailure(verb: string, label: string, strerror: string): Uint8Array {
  return encodeText(`sort: ${verb}: ${shellQuote(label)}: ${strerror}\n`)
}

function stageVerb(stage: InputStage, checking: boolean): string {
  if (stage === InputStage.READ) return READ_FAILED
  if (stage === InputStage.STAT) return STAT_FAILED
  return checking ? OPEN_FAILED : CANNOT_READ
}

function earliest(
  firstFailure: [InputStage, Uint8Array] | null,
  stage: InputStage,
  line: Uint8Array,
): [InputStage, Uint8Array] {
  if (firstFailure === null || stage < firstFailure[0]) return [stage, line]
  return firstFailure
}

// sort's options in the order typed, then its operands. An output is the word
// typed, which GNU compares (STREQ), so `-o ./out -o out` names two outputs
// though they are one file, and a bare `--check` is `-c`, apart from
// `--check=`'s empty word. The tape holds each `-o` resolved, so its word
// comes from the path the line typed in the same place; throws when the tape
// holds other `-o` words than the paths. Under `--debug` the locale variables
// come first, by name, for the collation mirage-rs names. `cut`, when given,
// is how many of sort's options were typed before a word the parser refused:
// the tape stops there, as GNU's option loop does, and holds no operand.
// Mirrors _typed_options in sort.py.
function typedOptions(
  fl: FlagView,
  paths: readonly PathSpec[],
  env: Readonly<Record<string, string>> | undefined,
  unread: boolean,
  cut: number | null = null,
): [string, string][] {
  const tape = fl.occurrences(...GRAMMAR)
  const typed: [string, string][] = []
  if (fl.asBool('debug')) {
    for (const [name, value] of Object.entries(env ?? {})) {
      if (value !== '' && (name === LOCALE_DEFAULT || name.startsWith(LOCALE_PREFIX))) {
        typed.push([name, value])
      }
    }
  }
  const words = new Map<string, string[]>()
  for (const option of WORDS) {
    const named = fl.asPaths(option)
    if (tape.filter(([name]) => name === option).length !== named.length) {
      throw new Error(
        `sort's tape holds other ${option} words than its ${String(named.length)} paths`,
      )
    }
    words.set(
      option,
      named.map((path) => path.rawPath),
    )
  }
  for (const [name, value] of tape.slice(0, cut ?? tape.length)) {
    const word = words.get(name)?.shift()
    if (word !== undefined) {
      typed.push([name, word])
    } else if (value === true) {
      typed.push([name === 'check' ? 'c' : name, ''])
    } else if (typeof value === 'string') {
      typed.push([name, value])
    }
  }
  if (cut !== null) {
    typed.push([REFUSED, ''])
    return typed
  }
  // Operands in a --files0-from list not read yet: GNU reads it before it
  // checks the options against each other.
  if (unread) typed.push(['files0_from', ''])
  for (const path of paths) typed.push([OPERAND, path.rawPath])
  return typed
}

/**
 * What sort refuses among the options typed before a refused word: its stderr
 * and exit status, or null when nothing before the word is refused.
 * `refusals` are the parser's, each as how many tape entries it read before it
 * and the line getopt printed for it; sort's loop stops at the first.
 *
 * GNU sort checks each option as its getopt loop takes it, and the loop stops
 * at the first word getopt refuses, so `sort --sort=bogus -S` refuses the
 * word, exit 1, and `sort -t ab --nope` the tab. Only the options before that
 * word are read, and none is checked against the others, which GNU does once
 * the loop is done: `sort -g -n -S` is refused for the missing value. Mirrors
 * loop_refusal in sort.py.
 */
export function loopRefusal(
  ctx: Context,
  refusals: readonly (readonly [number, string])[],
): [Uint8Array, number] | null {
  const fl = new FlagView(ctx.flags, specOf('sort'))
  const cut = fl.occurrencesBefore(refusals[0]?.[0] ?? 0, ...GRAMMAR).length
  try {
    scan('sort', typedOptions(fl, [], undefined, false, cut))
  } catch (error) {
    if (!(error instanceof StreamRefusal)) throw error
    return [fromByteView(`${error.message}\n`), error.status]
  }
  return null
}

/**
 * The configuration a sort scan read, which every sort engine takes; throws
 * when the scan read none. Mirrors engine_config in sort.py.
 */
export function engineConfig(values: Record<string, JsonValue>): Record<string, JsonValue> {
  const config = values.config
  if (
    typeof config === 'object' &&
    config !== null &&
    !Array.isArray(config) &&
    typeof config.zero_terminated === 'boolean'
  ) {
    return config
  }
  throw new Error(`sort's scan read no config: ${JSON.stringify(values)}`)
}

/**
 * What a sort scan read of `--debug`, null for a line without it; throws when
 * the scan read no warnings. Mirrors _debug in sort.py.
 */
function debug(
  values: Record<string, JsonValue>,
  config: Record<string, JsonValue>,
): SortDebug | null {
  const marks = values.debug ?? null
  if (marks === null) return null
  const warnings =
    typeof marks === 'object' && !Array.isArray(marks) ? (marks.warnings ?? null) : null
  if (
    typeof marks !== 'object' ||
    Array.isArray(marks) ||
    !Array.isArray(warnings) ||
    !warnings.every((line): line is string => typeof line === 'string')
  ) {
    throw new Error(`sort's scan read no warnings: ${JSON.stringify(values)}`)
  }
  return {
    warnings: concat(warnings.map((line) => fromByteView(`${line}\n`))),
    config: { ...config, mode: 'debug', keyed: marks.keyed ?? null, utf8: marks.utf8 ?? null },
  }
}

/**
 * Read sort's options and operands in mirage-rs, before any input: what the
 * options decide, or what GNU sort refuses first, exit 1 for a refused
 * `--check` or `--sort` word and 2 for the rest. Throws when the scan read no
 * configuration, check mode or `--debug` warnings. Mirrors parse_flags in
 * sort.py.
 */
export function parseFlags(
  bag: Record<string, FlagValue>,
  paths: readonly PathSpec[],
  env?: Readonly<Record<string, string>>,
  unread = false,
): SortFlags | IOResult {
  const fl = new FlagView(bag, specOf('sort'))
  let values: Record<string, JsonValue>
  try {
    values = scan('sort', typedOptions(fl, paths, env, unread))
  } catch (error) {
    if (!(error instanceof StreamRefusal)) throw error
    return refused(error)
  }
  const config = engineConfig(values)
  const check = values.check
  if (check !== null && check !== 'c' && check !== 'C') {
    throw new Error(`sort's scan read no check mode: ${JSON.stringify(check)}`)
  }
  const outputs = fl.asPaths('output')
  return {
    config,
    check: check !== null,
    checkQuiet: check === 'C',
    merge: fl.asBool('merge'),
    output: outputs[outputs.length - 1] ?? null,
    zeroTerminated: config.zero_terminated === true,
    random: values.random === true,
    debug: debug(values, config),
  }
}

function refusal(line: string): IOResult {
  return new IOResult({ exitCode: 2, stderr: encodeText(`${line}\n`) })
}

/**
 * The inputs a `--files0-from` list names, every one vetted before any is
 * read, or what GNU sort refuses first. Mirrors _listed in sort.py.
 */
async function listed(
  source: PathSpec,
  paths: readonly PathSpec[],
  stream: (path: PathSpec) => AsyncIterable<Uint8Array>,
  cwd: PathSpec,
): Promise<PathSpec[] | IOResult> {
  const label = source.rawPath
  const extra = paths[0]
  if (extra !== undefined) {
    return refusal(
      `sort: extra operand ${shellQuoteAlways(extra.rawPath)}\n` +
        'file operands cannot be combined with --files0-from\n' +
        usageHint('sort'),
    )
  }
  let names: string[]
  try {
    names = await listedNames(source, stream)
  } catch (error) {
    if (!isFsError(error)) throw error
    if (isEisdir(error)) {
      return refusal(`sort: cannot read file names from ${shellQuoteAlways(label)}`)
    }
    const strerror = fsStrerror(error) ?? String(error)
    return new IOResult({ exitCode: 2, stderr: stepFailure(OPEN_FAILED, label, strerror) })
  }
  if (names.length === 0) return refusal(`sort: no input from ${shellQuoteAlways(label)}`)
  for (const [run, name] of names.entries()) {
    if (name === '') {
      return refusal(`sort: ${shellQuote(label)}:${String(run + 1)}: ${ZERO_LENGTH_NAME}`)
    }
    if (name === '-' && isStdin(source)) {
      return refusal("sort: when reading file names from stdin, no file name of '-' allowed")
    }
  }
  return names.map((name) => PathSpec.fromStrPath(name, undefined, cwd))
}

/**
 * The configuration with the salt `-R` hashes keys under: the first 16 bytes
 * of `--random-source`, or 16 random ones. Mirrors _salted in sort.py.
 */
async function salted(
  config: Record<string, JsonValue>,
  source: PathSpec | null,
  stream: (path: PathSpec) => AsyncIterable<Uint8Array>,
  ids: IdSource,
): Promise<Record<string, JsonValue> | IOResult> {
  let salt: Uint8Array
  if (source === null) {
    salt = ids.randomWords(4).subarray(0, 16)
  } else {
    const random = new RandomSource('sort', source, stream, OPEN_FAILED)
    try {
      salt = await random.take(16)
    } catch (error) {
      if (!(error instanceof RandomSourceError)) throw error
      return refusal(error.message)
    } finally {
      await random.close()
    }
  }
  const compare = config.compare
  if (typeof compare !== 'object' || compare === null || Array.isArray(compare)) {
    throw new Error(`sort's scan read no compare: ${JSON.stringify(config)}`)
  }
  return { ...config, compare: { ...compare, salt: [...salt] } }
}

async function checkStream(
  source: ByteSource,
  path: PathSpec | null,
  parsed: SortFlags,
  signal?: AbortSignal,
): Promise<IOResult> {
  const config = { ...parsed.config, mode: 'check', quiet: parsed.checkQuiet }
  try {
    await drain(runStream('sort', config, source, signal))
  } catch (error) {
    // A disorder's message is the record's number, its output the record,
    // which sort writes with its own terminator; any other refusal is sort's
    // own line.
    if (error instanceof StreamRefusal && error.status !== 1) {
      return new IOResult({ exitCode: error.status, stderr: encodeText(`${error.message}\n`) })
    }
    if (error instanceof StreamRefusal) {
      return new IOResult({
        exitCode: 1,
        stderr: parsed.checkQuiet
          ? null
          : concat([
              encodeText(`sort: ${label(path)}:${error.message}: disorder: `),
              error.output,
              Uint8Array.of(recordSeparator(parsed.zeroTerminated)),
            ]),
      })
    }
    if (!isFsError(error)) throw error
    const strerror = fsStrerror(error) ?? String(error)
    const stage = inputStage(strerror, false)
    return new IOResult({
      exitCode: 2,
      stderr: stepFailure(stageVerb(stage, true), label(path), strerror),
    })
  }
  return new IOResult()
}

function label(path: PathSpec | null): string {
  return path === null ? '-' : path.rawPath
}

// Completed records spill when their bytes, overhead and the open record
// reach SORT_RUN_BYTES. A single record may exceed that target. Merging
// retains one complete head per input and, with -u, the previous record.
// Spooling bounds completed output, not these record buffers.
export const SORT_RUN_BYTES = 8 * 1024 * 1024
const MERGE_FAN_IN = 16

// Own the sorted runs even before the first pull. Mirrors _merged_output.
async function mergedOutput(
  runs: ByteSpool[],
  config: Readonly<Record<string, JsonValue>>,
  signal?: AbortSignal,
): Promise<OutputStream> {
  const engine = await openStream('sort', { ...config, mode: 'merge', inputs: runs.length })
  return new OutputStream(
    rechunk(
      chainOutput(
        engine,
        runs.map((run) => run.stream(0, undefined, SPOOL_MEMORY_LIMIT)),
        signal,
      ),
      SPOOL_MEMORY_LIMIT,
    ),
    async () => {
      try {
        await closeStream(engine)
      } finally {
        for (const run of runs) await run.close()
      }
    },
  )
}

async function spoolRecords(source: OutputStream): Promise<ByteSpool> {
  const output = new ByteSpool(SPOOL_MEMORY_LIMIT, SPOOL_MEMORY_LIMIT)
  try {
    await output.fill(source)
    return output
  } catch (error) {
    await output.close()
    throw error
  }
}

async function mergeSpools(
  runs: ByteSpool[],
  config: Readonly<Record<string, JsonValue>>,
  signal?: AbortSignal,
): Promise<ByteSpool> {
  return spoolRecords(await mergedOutput(runs, config, signal))
}

async function addRun(
  levels: ByteSpool[][],
  initial: ByteSpool,
  config: Readonly<Record<string, JsonValue>>,
  signal?: AbortSignal,
): Promise<void> {
  let run = initial
  for (let level = 0; ; level++) {
    const group = levels[level] ?? (levels[level] = [])
    group.push(run)
    if (group.length < MERGE_FAN_IN) return
    levels[level] = []
    run = await mergeSpools(group, config, signal)
  }
}

async function mergeOperands(
  paths: PathSpec[],
  read: (path: PathSpec) => AsyncIterable<Uint8Array>,
  stdin: ByteSource | null,
  config: Readonly<Record<string, JsonValue>>,
  signal?: AbortSignal,
): Promise<ByteSpool | OutputStream | Uint8Array> {
  const stream = stdinStream(read, stdin)
  const state: { firstFailure: [InputStage, Uint8Array] | null } = { firstFailure: null }
  const levels: ByteSpool[][] = [[]]
  async function* source(path: PathSpec | null): AsyncGenerator<Uint8Array> {
    try {
      yield* chunks(path === null ? (stdin ?? new Uint8Array()) : stream(path), signal)
    } catch (err) {
      if (!isFsError(err)) throw err
      const strerror = fsStrerror(err) ?? String(err)
      const stage = inputStage(strerror, false)
      state.firstFailure = earliest(
        state.firstFailure,
        stage,
        stepFailure(stageVerb(stage, false), label(path), strerror),
      )
    }
  }
  try {
    const operands = paths.length > 0 ? paths : [null]
    for (let start = 0; start < operands.length; start += MERGE_FAN_IN) {
      const group = operands.slice(start, start + MERGE_FAN_IN)
      const engine = await openStream('sort', { ...config, mode: 'merge', inputs: group.length })
      const output = new ByteSpool(SPOOL_MEMORY_LIMIT, SPOOL_MEMORY_LIMIT)
      try {
        await output.fill(
          chainOutput(
            engine,
            group.map((path) => source(path)),
            signal,
          ),
        )
        await addRun(levels, output, config, signal)
      } catch (error) {
        await output.close()
        throw error
      } finally {
        await closeStream(engine)
      }
    }
    if (state.firstFailure !== null) return state.firstFailure[1]
    const runs = [...levels].reverse().flat()
    while (runs.length > MERGE_FAN_IN) {
      const group = runs.slice(0, MERGE_FAN_IN)
      const merged = await mergeSpools(group, config, signal)
      levels.push([merged])
      runs.splice(0, group.length, merged)
    }
    const output =
      runs.length > 1 ? await mergedOutput(runs, config, signal) : (runs[0] ?? new ByteSpool())
    levels.length = 0
    return output
  } finally {
    for (const level of levels) for (const run of level) await run.close()
  }
}

async function externalRecords(
  paths: PathSpec[],
  stream: (path: PathSpec) => AsyncIterable<Uint8Array>,
  stdin: ByteSource | null,
  parsed: SortFlags,
  signal?: AbortSignal,
): Promise<ByteSpool | OutputStream | Uint8Array> {
  const separator = recordSeparator(parsed.zeroTerminated)
  const config = parsed.config
  if (parsed.merge) return mergeOperands(paths, stream, stdin, config, signal)
  const levels: ByteSpool[][] = [[]]
  let firstFailure: [InputStage, Uint8Array] | null = null
  const budget = new YieldBudget(signal)
  const sorter = await openStream('sort', { ...config, mode: 'sort', run_bytes: SORT_RUN_BYTES })
  // While the stream is busy each drain is one bounded step of a run and
  // what it writes belongs to that run, so the loop yields between steps; a
  // feed of no bytes then starts a run already buffered.
  async function addSorted(stream: OpenStream): Promise<void> {
    while (stream.busy()) {
      const run = new ByteSpool(SPOOL_MEMORY_LIMIT, SPOOL_MEMORY_LIMIT)
      try {
        while (stream.busy()) {
          const piece = stream.drain()
          if (piece.byteLength > 0) await run.append(piece)
          await budget.run()
        }
        await addRun(levels, run, config, signal)
      } catch (error) {
        await run.close()
        throw error
      }
      stream.feed(new Uint8Array())
    }
  }
  // With standard input never open, the first file read takes its
  // descriptor and GNU keeps it open at its end, where a later `-` finds
  // nothing.
  let taken = false
  try {
    const inputs: (PathSpec | null)[] = paths.length > 0 ? paths : [null]
    for (const path of inputs) {
      const source =
        taken && path !== null && isStdin(path)
          ? new Uint8Array()
          : path === null
            ? (stdin ?? new Uint8Array())
            : stream(path)
      taken = taken || (path !== null && !isStdin(path) && stdinUnopened(stdin))
      let last = separator
      try {
        for await (const chunk of chunks(source, signal)) {
          if (chunk.byteLength === 0) continue
          last = chunk[chunk.byteLength - 1] ?? separator
          sorter.feed(chunk)
          await addSorted(sorter)
        }
        // Each input's last record ends at its end, as GNU reads it.
        if (last !== separator) {
          sorter.feed(Uint8Array.of(separator))
          await addSorted(sorter)
        }
      } catch (error) {
        if (!isFsError(error)) throw error
        const strerror = fsStrerror(error) ?? String(error)
        const stage = inputStage(strerror, true, isUnopened(error))
        firstFailure = earliest(
          firstFailure,
          stage,
          stepFailure(stageVerb(stage, false), label(path), strerror),
        )
        if (stage === InputStage.ACCESS) break
      }
    }
    if (firstFailure !== null) return firstFailure[1]
    sorter.finish()
    await addSorted(sorter)
    let runs = [...levels].reverse().flat()
    while (runs.length > MERGE_FAN_IN) {
      const next: ByteSpool[] = []
      for (let start = 0; start < runs.length; start += MERGE_FAN_IN) {
        const mergedRun = await mergeSpools(runs.slice(start, start + MERGE_FAN_IN), config, signal)
        levels.push([mergedRun])
        next.push(mergedRun)
      }
      runs = next
    }
    const output =
      runs.length > 1 ? await mergedOutput(runs, config, signal) : (runs[0] ?? new ByteSpool())
    levels.length = 0
    return output
  } finally {
    await closeStream(sorter)
    for (const level of levels) for (const run of level) await run.close()
  }
}

// GNU sort over the given inputs. The refusals come in GNU's order: what
// mirage-rs refuses in the options and the operands, then the inputs, and
// last the output. Deliberate divergence: GNU opens `-o` before
// it reads any input and this writes it once every input has been read, so
// when an input fails only at its stat or its read (a directory), GNU
// reports an unopenable output first and leaves a new one behind empty, and
// this reports the input and writes nothing. An output is named by the
// word typed, as GNU echoes it. `--debug` warns once the operands are read,
// ahead of whatever an input then fails with, and marks each record written.
// `readOperands` is told every input, typed or listed, before the first is
// read.
// Mirrors sort in sort.py.
export async function sortGeneric(
  paths: PathSpec[],
  ctx: Context,
  stream: (path: PathSpec) => AsyncIterable<Uint8Array>,
  write?: (path: PathSpec, data: ByteSource) => Promise<void>,
  readOperands?: (paths: readonly PathSpec[]) => void,
): Promise<CommandFnResult> {
  stream = stdinStream(stream, ctx.stdin)
  const fl = new FlagView(ctx.flags, specOf('sort'))
  const list = fl.asPath('files0_from')
  let parsed = parseFlags(ctx.flags, paths, ctx.env, list !== undefined)
  if (parsed instanceof IOResult) return [new Uint8Array(), parsed]
  if (list !== undefined) {
    const named = await listed(list, paths, stream, ctx.cwd)
    if (named instanceof IOResult) return [new Uint8Array(), named]
    paths = named
    parsed = parseFlags(ctx.flags, paths, ctx.env)
    if (parsed instanceof IOResult) return [new Uint8Array(), parsed]
  }
  readOperands?.(paths)
  const [ordered, io] = await sorted(paths, parsed, fl, ctx, stream, write)
  const debug = parsed.debug
  if (debug === null) return [ordered, io]
  if (io.stderr !== null) return [ordered, await new IOResult({ stderr: debug.warnings }).merge(io)]
  return [marked(ordered ?? new Uint8Array(), debug, io, ctx.signal), io]
}

/**
 * The sorted records as `--debug` writes them, each with a line beneath it
 * for every key. Its warnings are said as the first record is asked for, so
 * they come ahead of the records for a reader of both. Closing it unread says
 * them and releases the records. Mirrors _marked in sort.py.
 */
function marked(
  ordered: ByteSource,
  debug: SortDebug,
  io: IOResult,
  signal?: AbortSignal,
): OutputStream {
  let started = false
  async function* output(): AsyncGenerator<Uint8Array> {
    started = true
    io.addStderr(debug.warnings)
    yield* runStream('sort', debug.config, ordered, signal)
  }
  return new OutputStream(output(), async () => {
    if (!started) {
      io.addStderr(debug.warnings)
      await closeQuietly(ordered)
    }
  })
}

/**
 * The sort itself, once the options and the operands are read: the records
 * in order, checked, or written to `-o`'s file. Mirrors _sorted in sort.py.
 */
async function sorted(
  paths: PathSpec[],
  parsed: SortFlags,
  fl: FlagView,
  ctx: Context,
  stream: (path: PathSpec) => AsyncIterable<Uint8Array>,
  write?: (path: PathSpec, data: ByteSource) => Promise<void>,
): Promise<CommandOutput> {
  if (parsed.random) {
    const config = await salted(
      parsed.config,
      fl.asPaths('random_source').at(-1) ?? null,
      stream,
      ctx.ids ?? new SystemIdSource(),
    )
    if (config instanceof IOResult) return [new Uint8Array(), config]
    parsed = { ...parsed, config }
  }
  if (parsed.check) {
    const path = paths[0] ?? null
    return [
      new Uint8Array(),
      await checkStream(
        path === null ? (ctx.stdin ?? new Uint8Array()) : stream(path),
        path,
        parsed,
        ctx.signal,
      ),
    ]
  }
  let ordered: ByteSpool | OutputStream | Uint8Array
  // A merge writes as it reads, so its own reader can end it early.
  const release =
    paths.length === 0 && !parsed.merge && ctx.signal?.aborted !== true
      ? markPipeReaderDraining(ctx.stdin)
      : undefined
  try {
    ordered = await externalRecords(paths, stream, ctx.stdin, parsed, ctx.signal)
    if (parsed.output !== null && ordered instanceof OutputStream)
      ordered = await spoolRecords(ordered)
  } catch (error) {
    if (!(error instanceof StreamRefusal)) throw error
    return [
      new Uint8Array(),
      new IOResult({ exitCode: error.status, stderr: encodeText(`${error.message}\n`) }),
    ]
  } finally {
    release?.()
  }
  if (ordered instanceof Uint8Array)
    return [new Uint8Array(), new IOResult({ exitCode: 2, stderr: ordered })]
  if (ordered instanceof OutputStream) return [ordered, new IOResult()]
  if (parsed.output !== null) {
    if (write === undefined) {
      await ordered.close()
      return [
        new Uint8Array(),
        new IOResult({
          exitCode: 2,
          stderr: ENC.encode('sort: output is not writable on this backend\n'),
        }),
      ]
    }
    const outputPath = new PathSpec({
      virtual: parsed.output.virtual,
      directory: parsed.output.directory,
      vfsPath: stripSlash(parsed.output.virtual),
      rawPath: parsed.output.rawPath,
      dotted: parsed.output.dotted,
      walkError: parsed.output.walkError,
    })
    try {
      await write(outputPath, ordered.stream(0, undefined, IO_BUFFER_SIZE))
    } catch (error) {
      if (!isFsError(error)) throw error
      const strerror = fsStrerror(error) ?? String(error)
      return [
        new Uint8Array(),
        new IOResult({
          exitCode: 2,
          stderr: stepFailure(OPEN_FAILED, parsed.output.rawPath, strerror),
        }),
      ]
    } finally {
      await ordered.close()
    }
    return [new Uint8Array(), new IOResult()]
  }
  return [await ordered.output(), new IOResult()]
}

/**
 * A sort line writes only the file `-o` names. Mirrors Python's `facts`.
 */
export function facts(fl: FlagView, _operands: readonly (string | PathSpec)[]): LineFacts {
  return new LineFacts({ writes: fl.raw('output') !== undefined })
}

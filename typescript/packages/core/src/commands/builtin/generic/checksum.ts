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

import * as z from 'zod'
import { AsyncLineIterator } from '../../../io/async_line_iterator.ts'
import { ByteSpool } from '../../../io/spool.ts'
import { StreamRefusal } from '../../../rs/errors.ts'
import { refused } from '../../../rs/scan.ts'
import { openStreamSync, reduceStream, runStream } from '../../../rs/stream.ts'
import { byteView, encodeText, textView } from '../../../shell/bytes.ts'
import { UsageError } from '../../errors.ts'
import { specOf } from '../../spec/builtins.ts'
import { FlagView } from '../../spec/flag_view.ts'
import type { FlagValue } from '../../spec/types.ts'
import { usageExitCode, usageHint, wordRefusalError } from '../../spec/usage.ts'
import { mountKey, mountPrefixOf } from '../../../utils/key_prefix.ts'
import { IOResult, materialize, type ByteSource, type CommandOutput } from '../../../io/types.ts'
import { PathSpec, type ReadStreamFn, type StatFn } from '../../../types.ts'
import type { Context } from '../../types.ts'
import {
  enoent,
  fsStrerror,
  isEisdir,
  isFsError,
  isMissingPath,
  isWalkError,
} from '../../../errors/fs.ts'
import { fsErrorLine } from '../../../errors/render.ts'
import { resolvePath } from '../../../utils/path.ts'
import { STDIN_HEADER_NAME, STDIN_OPERAND } from '../utils/constants.ts'
import { eachOperand, inOrder } from '../utils/operands.ts'
import { isStdin, stdinStream } from '../utils/stream.ts'
import { concat } from '../../../stdlib/bytes.ts'
import { mountRoot } from '../utils/links.ts'
import { shellQuote } from '../../../utils/quote.ts'

const ENC = new TextEncoder()
const DEC = new TextDecoder('utf-8', { fatal: false })

// The mount's stored digest of a file for an algorithm, or null to read it.
export type StoredDigest = (p: PathSpec, algorithm: string) => Promise<string | null>

/**
 * One checksum command's options, read before its operands. `algorithm` is
 * a digest (`md5`, `blake2b-256`), one of the sums (`crc`, `crc32b`, `bsd`,
 * `sysv`), or empty for a cksum --check with no -a, which takes whatever
 * digest each line's tag names. `prog` names the command on stderr;
 * `cksum` reads checksum lists as cksum does.
 */
export interface ChecksumFlags {
  readonly algorithm: string
  readonly prog: string
  readonly check: boolean
  readonly binary: boolean
  readonly tag: boolean
  readonly zero: boolean
  readonly encoding: string
  readonly cksum: boolean
  readonly strict: boolean
  readonly ignoreMissing: boolean
  readonly status: boolean
  readonly quiet: boolean
  readonly warn: boolean
}

const BLAKE2B = 'blake2b'
// The bits of a whole BLAKE2b digest.
const FULL_BITS = 512
// The checksums that print a number and a size rather than a digest.
const SUMS: ReadonlySet<string> = new Set(['crc', 'crc32b', 'bsd', 'sysv'])
// How many lines of a --check list are taken at a time, so the files they name
// are looked up and read together.
const LISTED_AHEAD = 64
// cksum's -a words, in the order its refusal lists them.
const CKSUM_ALGORITHMS = [
  'bsd',
  'sysv',
  'crc',
  'crc32b',
  'md5',
  'sha1',
  'sha224',
  'sha256',
  'sha384',
  'sha512',
  BLAKE2B,
  'sm3',
] as const

// The digest's BSD-style name, as --tag prints it and -c reads it: `SHA256`,
// `BLAKE2b`, `BLAKE2b-256`.
function tag(algorithm: string): string {
  return algorithm.startsWith(BLAKE2B)
    ? `BLAKE2b${algorithm.slice(BLAKE2B.length)}`
    : algorithm.toUpperCase()
}

async function hashSource(
  source: ByteSource,
  algorithm: string,
  encoding = 'hex',
): Promise<Uint8Array> {
  const [family = algorithm, bits] = algorithm.split('-')
  const config: Record<string, string> = { algorithm: family, encoding }
  if (bits !== undefined) config.length = bits
  return reduceStream('digest', config, source)
}

async function report(io: IOResult, prog: string, path: PathSpec, err: unknown): Promise<void> {
  io.stderr = concat([await materialize(io.stderr), encodeText(fsErrorLine(prog, path, err))])
  io.exitCode = 1
}

/**
 * One line per operand, its digest asked of `stored` (once `stat` has found a
 * file there) before the file is read; one that fails is reported where it
 * stood and the rest still print. `read` opens an operand when the output
 * reaches it; `encoding` is how the checksum is written. Mirrors Python's
 * hash_operands.
 */
export async function hashOperands(
  paths: readonly PathSpec[],
  stat: StatFn,
  read: ReadStreamFn,
  algorithm: string,
  prog: string,
  render: (digest: Uint8Array, label: string) => Uint8Array,
  stored?: StoredDigest,
  encoding = 'hex',
): Promise<[AsyncIterable<Uint8Array>, IOResult]> {
  const io = new IOResult()
  async function* hashed(
    p: PathSpec,
    digest: string | null,
    source: ByteSource,
  ): AsyncIterable<Uint8Array> {
    try {
      yield render(
        digest !== null ? ENC.encode(digest) : await hashSource(source, algorithm, encoding),
        p.rawPath,
      )
    } catch (err) {
      if (!isFsError(err)) throw err
      await report(io, prog, p, err)
    }
  }
  const parts: ([PathSpec, string | null] | Uint8Array)[] = []
  for (const p of paths) {
    let digest: string | null = null
    try {
      if (!isStdin(p)) {
        await stat(p)
        if (stored !== undefined) digest = await stored(p, algorithm)
      }
    } catch (err) {
      if (!isFsError(err)) throw err
      parts.push(encodeText(fsErrorLine(prog, p, err)))
      io.exitCode = 1
      continue
    }
    parts.push([p, digest])
  }
  const open = ([p, digest]: [PathSpec, string | null]): AsyncIterable<Uint8Array> =>
    hashed(p, digest, digest === null ? read(p) : new Uint8Array())
  return [inOrder(parts, io, open), io]
}

// The last of -b, -t and --tag (which reads in binary mode), as GNU's option
// loop leaves its one mode.
function readMode(fl: FlagView): string | undefined {
  return fl.typedOrder('binary', 'text', 'tag').at(-1)
}

// The options GNU refuses outside --check, in the order it checks them.
const CHECK_ONLY: readonly (readonly [string, string])[] = [
  ['ignore_missing', '--ignore-missing'],
  ['status', '--status'],
  ['warn', '--warn'],
  ['quiet', '--quiet'],
  ['strict', '--strict'],
]
const VERBOSITIES: readonly string[] = ['status', 'warn', 'quiet']

function refusal(name: string, message: string): UsageError {
  return new UsageError(`${name}: ${message}\n${usageHint(name)}`, usageExitCode(name))
}

// How much --check says: the last of --status, --warn and --quiet, each of
// which takes back the others.
function verbosity(fl: FlagView): string | undefined {
  return fl.typedOrder(...VERBOSITIES).at(-1)
}

function refuseCheckOnly(fl: FlagView, name: string, check: boolean): void {
  const said = verbosity(fl)
  for (const [flag, word] of CHECK_ONLY) {
    const overruled = VERBOSITIES.includes(flag) && flag !== said
    if (!check && !overruled && fl.asBool(flag)) {
      throw refusal(name, `the ${word} option is meaningful only when verifying checksums`)
    }
  }
}

// Refuse the combinations GNU refuses after its option loop, in its order
// (coreutils 9.7).
function refuseConflicts(fl: FlagView, name: string): void {
  const mode = readMode(fl)
  const check = fl.asBool('check')
  const tagged = fl.asBool('tag')
  if (tagged && mode === 'text') throw refusal(name, '--tag does not support --text mode')
  if (check && fl.asBool('zero')) {
    throw refusal(name, 'the --zero option is not supported when verifying checksums')
  }
  if (check && tagged) {
    throw refusal(name, 'the --tag option is meaningless when verifying checksums')
  }
  if (check && mode !== undefined) {
    throw refusal(name, 'the --binary and --text options are meaningless when verifying checksums')
  }
  refuseCheckOnly(fl, name, check)
}

// The BLAKE2b digest a -l asks for, which the digest engine reads as the
// option loop reads it, or the command's refusal of it; `numberOnly` reads
// the length only as a whole number, as cksum's option loop reads each -l
// before it knows the digest. Mirrors Python's `_blake2b`.
function blake2b(
  value: string | undefined,
  command: string,
  numberOnly = false,
): string | IOResult {
  if (value === undefined) return BLAKE2B
  let engine
  try {
    engine = openStreamSync('digest', {
      algorithm: BLAKE2B,
      length: byteView(value),
      command,
      number_only: numberOnly,
    })
  } catch (err) {
    if (!(err instanceof StreamRefusal)) throw err
    return refused(err)
  }
  try {
    const { bits } = JSON.parse(DEC.decode(engine.metadata())) as { bits: number }
    return bits === FULL_BITS ? BLAKE2B : `${BLAKE2B}-${String(bits)}`
  } finally {
    engine.close()
  }
}

/**
 * Parse the shared `*sum` flag set against one command's spec; b2sum adds -l
 * to the set. The flags, or b2sum's refusal of -l; a combination GNU refuses
 * throws. Mirrors Python's `parse_flags`.
 */
export function parseFlags(bag: Record<string, FlagValue>, name: string): ChecksumFlags | IOResult {
  const fl = new FlagView(bag, specOf(name))
  const algorithm = name === 'b2sum' ? blake2b(fl.asText('length'), 'b2sum') : name.slice(0, -3)
  if (algorithm instanceof IOResult) return algorithm
  refuseConflicts(fl, name)
  const mode = readMode(fl)
  const said = verbosity(fl)
  return {
    algorithm,
    prog: name,
    check: fl.asBool('check'),
    binary: mode === 'binary' || mode === 'tag',
    tag: fl.asBool('tag'),
    zero: fl.asBool('zero'),
    encoding: 'hex',
    cksum: false,
    strict: fl.asBool('strict'),
    ignoreMissing: fl.asBool('ignore_missing'),
    status: said === 'status',
    quiet: said === 'quiet',
    warn: said === 'warn',
  }
}

// Whether cksum tags its lines, and its read mode, as its option loop leaves
// them: --tag tags and reads in binary, an --untagged after an explicit --tag
// forgets that mode, and -b and -t set theirs. Mirrors Python's `_cksum_mode`.
function cksumMode(fl: FlagView): [boolean, string | undefined] {
  let tagged: boolean | undefined
  let mode: string | undefined
  for (const [name] of fl.texts('binary', 'text', 'tag', 'untagged')) {
    if (name === 'untagged') {
      if (tagged === true) mode = undefined
      tagged = false
    } else if (name === 'tag') {
      tagged = true
      mode = 'binary'
    } else {
      mode = name
    }
  }
  return [tagged !== false, mode]
}

function failure(message: string): IOResult {
  return new IOResult({ exitCode: 1, stderr: encodeText(`${message}\n`) })
}

/**
 * Parse cksum's options, refusing what coreutils 9.7 refuses in its order:
 * each -a and -l as typed, then -l without BLAKE2b, BLAKE2b's length,
 * --check of a sum, --base64 with --raw, --text when tagged, then the
 * refusals the *sum commands share. Mirrors Python's `parse_cksum`.
 */
export function parseCksum(bag: Record<string, FlagValue>): ChecksumFlags | IOResult {
  const fl = new FlagView(bag, specOf('cksum'))
  let algorithm: string | undefined
  let length: string | undefined
  for (const [name, value] of fl.texts('algorithm', 'length')) {
    if (name === 'algorithm') {
      if (!(CKSUM_ALGORITHMS as readonly string[]).includes(value)) {
        throw wordRefusalError('cksum', '--algorithm', value, CKSUM_ALGORITHMS)
      }
      algorithm = value
      continue
    }
    const checked = blake2b(value, 'cksum', true)
    if (checked instanceof IOResult) return checked
    length = value
  }
  if (length !== undefined && algorithm !== BLAKE2B) {
    return failure('cksum: --length is only supported with --algorithm=blake2b')
  }
  const digest = algorithm === BLAKE2B ? blake2b(length, 'cksum') : algorithm
  if (digest instanceof IOResult) return digest
  const check = fl.asBool('check')
  if (check && digest !== undefined && SUMS.has(digest)) {
    return failure('cksum: --check is not supported with --algorithm={bsd,sysv,crc,crc32b}')
  }
  const base64 = fl.asBool('base64')
  const raw = fl.asBool('raw')
  if (base64 && raw) throw refusal('cksum', '--base64 and --raw are mutually exclusive')
  const [tagged, mode] = cksumMode(fl)
  if (mode === 'text' && tagged) {
    throw refusal('cksum', '--text mode is only supported with --untagged')
  }
  if (check && fl.asBool('zero')) {
    throw refusal('cksum', 'the --zero option is not supported when verifying checksums')
  }
  if (check && mode !== undefined) {
    throw refusal(
      'cksum',
      'the --binary and --text options are meaningless when verifying checksums',
    )
  }
  refuseCheckOnly(fl, 'cksum', check)
  const said = verbosity(fl)
  return {
    algorithm: digest ?? (check ? '' : 'crc'),
    prog: 'cksum',
    check,
    binary: mode === 'binary',
    tag: tagged,
    zero: fl.asBool('zero'),
    encoding: raw ? 'raw' : base64 ? 'base64' : 'hex',
    cksum: true,
    strict: fl.asBool('strict'),
    ignoreMissing: fl.asBool('ignore_missing'),
    status: said === 'status',
    quiet: said === 'quiet',
    warn: said === 'warn',
  }
}

// sum's options: the last of -r (BSD, the default) and -s. Mirrors Python's
// `parse_sum`.
export function parseSum(bag: Record<string, FlagValue>): ChecksumFlags {
  const fl = new FlagView(bag, specOf('sum'))
  const sysv = fl.texts('r', 'sysv').at(-1)?.[0] === 'sysv'
  return {
    algorithm: sysv ? 'sysv' : 'bsd',
    prog: 'sum',
    check: false,
    binary: false,
    tag: false,
    zero: false,
    encoding: 'hex',
    cksum: false,
    strict: false,
    ignoreMissing: false,
    status: false,
    quiet: false,
    warn: false,
  }
}

// Whether a mount's stored digest may stand in for the read: a digest the
// `checksum` op names (MD5, the SHA family, BLAKE2b), written in hex, never
// a sum or SM3. Mirrors Python's `_asks_stored`.
function asksStored(parsed: ChecksumFlags): boolean {
  return parsed.encoding === 'hex' && !SUMS.has(parsed.algorithm) && parsed.algorithm !== 'sm3'
}

// A name a digest line cannot hold as it is, escaped as GNU escapes it:
// backslash, newline and carriage return as two characters each.
function escapedName(name: string): string {
  return name.replaceAll('\\', '\\\\').replaceAll('\n', '\\n').replaceAll('\r', '\\r')
}

// One operand's line: a sum's number and size, then the name when the line
// named operands; a digest BSD-style or before its name, the line marked
// with a backslash when the name is escaped; or the bare bytes for --raw.
// Mirrors Python's `_hash_line`.
function hashLine(
  digest: Uint8Array,
  label: string,
  parsed: ChecksumFlags,
  named: boolean,
): Uint8Array {
  if (parsed.encoding === 'raw') return digest
  const ending = parsed.zero ? '\0' : '\n'
  if (SUMS.has(parsed.algorithm)) {
    return concat([digest, encodeText(`${named ? ` ${label}` : ''}${ending}`)])
  }
  const escape = !parsed.zero && /[\\\n\r]/.test(label)
  const lead = escape ? '\\' : ''
  const shown = escape ? escapedName(label) : label
  if (parsed.tag) {
    return concat([
      encodeText(`${lead}${tag(parsed.algorithm)} (${shown}) = `),
      digest,
      encodeText(ending),
    ])
  }
  const marker = parsed.binary ? '*' : ' '
  return concat([encodeText(lead), digest, encodeText(` ${marker}${shown}${ending}`)])
}

// The recorded name resolves against the command's cwd, exactly like GNU
// resolves it against the process cwd (a relative `f.txt` in the sums
// file names a sibling of wherever `-c` runs, not of the sums file).
function checkTarget(filename: string, cwd: string, mountPrefix: string): PathSpec {
  const virtual = resolvePath(filename, cwd)
  return new PathSpec({
    virtual,
    directory: virtual,
    vfsPath: mountKey(virtual, mountPrefix),
    resolved: true,
    rawPath: filename,
  })
}

function countNoun(count: number, singular: string, plural: string): string {
  return count === 1 ? singular : `${String(count)} ${plural}`
}

// How the files a --check list names are looked up and read, on whatever mount
// holds each: a list names files anywhere, not on its own mount. `stream` is
// the command's stdin-aware reader, which reads a stdin name (`-`, /dev/stdin)
// on the cursor the list itself reads from. `read` takes a file its stat has
// shown to be no directory. `window` is told the files read next. Mirrors
// Python's `_ListedFiles`.
class ListedFiles {
  constructor(
    private readonly stat: StatFn,
    private readonly read: ReadStreamFn,
    readonly stream: ReadStreamFn,
    private readonly window: ((paths: readonly PathSpec[]) => void) | undefined,
  ) {}

  /** What keeps each file from being read, null for one that opens. An empty
   * name names no file, as opening the empty path finds none. */
  async failures(targets: readonly PathSpec[]): Promise<(Error | null)[]> {
    this.window?.(targets.filter((p) => p.rawPath !== ''))
    return eachOperand(targets, async (p) => {
      if (p.rawPath === '') return enoent(p)
      if (isStdin(p)) return null
      try {
        await this.stat(p)
        return null
      } catch (error) {
        if (!isWalkError(error)) throw error
        return error as Error
      }
    })
  }

  /** The bytes of a file `failures` let through. */
  bytesOf(path: PathSpec): AsyncIterable<Uint8Array> {
    return isStdin(path) ? this.stream(path) : this.read(path)
  }
}

// The stderr line for a checksum list that cannot be read: a directory
// reports the literal "read error" (its open succeeds and the read fails),
// anything else its strerror. Mirrors Python's `_check_list_error`.
function checkListError(name: string, p: PathSpec, error: unknown): string {
  const detail = isEisdir(error)
    ? 'read error'
    : (fsStrerror(error) ?? (error instanceof Error ? error.message : String(error)))
  return `${name}: ${shellQuote(p.rawPath)}: ${detail}`
}

// What the lists read so far leave for the next one: the form their first
// untagged line settled, and the tag a malformed line is reported under when
// any tag may come. Mirrors Python's `_ListState`.
interface ListState {
  reversed: boolean | null
  tag: string
}

// A list's lines in order, each with the file it names and what keeps that
// file from being read. They are taken LISTED_AHEAD at a time, so the files
// are looked up and read together and a list of any length is held no further
// than that. A line that names standard input ends its window: reading it
// takes the rest of the input, which may be the list itself. Mirrors Python's
// `_look_ahead`.
async function* lookAhead(
  records: AsyncIterable<CheckLine>,
  files: ListedFiles,
  cwd: string,
  mountPrefix: string,
): AsyncGenerator<[CheckLine, PathSpec | null, Error | null]> {
  let window: [CheckLine, PathSpec | null][] = []
  async function* checked(): AsyncGenerator<[CheckLine, PathSpec | null, Error | null]> {
    const targets = window.flatMap(([, target]) => (target === null ? [] : [target]))
    const failures = targets.length > 0 ? await files.failures(targets) : []
    let at = 0
    for (const [record, target] of window)
      yield [record, target, target === null ? null : (failures[at++] ?? null)]
  }
  for await (const record of records) {
    const target =
      record.parsed === null ? null : checkTarget(textView(record.parsed[1]), cwd, mountPrefix)
    window.push([record, target])
    if (window.length === LISTED_AHEAD || (target !== null && isStdin(target))) {
      yield* checked()
      window = []
    }
  }
  yield* checked()
}

async function hashCheck(
  files: ListedFiles,
  p: PathSpec,
  parsed: ChecksumFlags,
  state: ListState,
  ctx: Context,
): Promise<[ByteSource, ByteSource, number]> {
  const name = parsed.prog
  // A list read from stdin names files on the mount the command runs on.
  const mountPrefix = isStdin(p) ? mountRoot(ctx) : mountPrefixOf(p.virtual, p.vfsPath)
  const checkLabel = shellQuote(p.rawPath === '-' ? STDIN_HEADER_NAME : p.rawPath)
  const output = new ByteSpool()
  const errors = new ByteSpool()
  let verified = 0
  let mismatched = 0
  let readFailures = 0
  let malformed = 0
  let parsedAny = false
  try {
    const records = checkLines(files.stream(p), parsed, state)
    const ahead = lookAhead(records, files, ctx.cwd.virtual, mountPrefix)
    for await (const [record, target, failure] of ahead) {
      if (record.error !== undefined) {
        await checkNote(errors, `${name}: ${checkLabel}: ${record.error}`)
        return [await output.output(), await errors.output(), 1]
      }
      state.reversed = record.reversed
      state.tag = record.tag
      if (record.parsed === null || target === null) {
        malformed += 1
        if (parsed.warn) {
          await checkNote(
            errors,
            `${name}: ${checkLabel}: ${String(record.line)}: improperly formatted ` +
              `${record.tag} checksum line`,
          )
        }
        continue
      }
      parsedAny = true
      const [expected, , named, verdict] = record.parsed
      const shown = textView(verdict)
      let digest: string
      try {
        if (failure !== null) throw failure
        digest = DEC.decode(await hashSource(files.bytesOf(target), named))
      } catch (error) {
        if (!isWalkError(error)) throw error
        // GNU --ignore-missing skips only absence; a permission or
        // transport-shaped failure still reports and fails the check.
        if (parsed.ignoreMissing && isMissingPath(error)) continue
        await errors.append(encodeText(fsErrorLine(name, target, error)))
        if (!parsed.status) await checkNote(output, `${shown}: FAILED open or read`)
        readFailures += 1
        continue
      }
      if (digest === expected) {
        verified += 1
        if (!parsed.status && !parsed.quiet) await checkNote(output, `${shown}: OK`)
      } else {
        if (!parsed.status) await checkNote(output, `${shown}: FAILED`)
        mismatched += 1
      }
    }
    // GNU's terminal diagnostics and WARNING block, in its order (pinned
    // against coreutils 9.7): a file with no properly formatted line is
    // fatal on its own, even under --status. "No file was verified" means
    // --ignore-missing left zero OK lines — mismatches included — and
    // follows the summaries; --status silences it (and the summaries, but
    // not the per-file strerror lines) while its exit 1 stands.
    if (!parsedAny) {
      await checkNote(errors, `${name}: ${checkLabel}: no properly formatted checksum lines found`)
      return [await output.output(), await errors.output(), 1]
    }
    const nothingVerified = parsed.ignoreMissing && verified === 0
    if (!parsed.status) {
      if (malformed > 0) {
        await checkNote(
          errors,
          `${name}: WARNING: ${countNoun(malformed, '1 line is', 'lines are')} improperly formatted`,
        )
      }
      if (readFailures > 0) {
        await checkNote(
          errors,
          `${name}: WARNING: ${countNoun(readFailures, '1 listed file', 'listed files')} could not be read`,
        )
      }
      if (mismatched > 0) {
        await checkNote(
          errors,
          `${name}: WARNING: ${countNoun(mismatched, '1 computed checksum', 'computed checksums')} did NOT match`,
        )
      }
      if (nothingVerified) {
        await checkNote(errors, `${name}: ${checkLabel}: no file was verified`)
      }
    }
    const failed =
      mismatched > 0 || readFailures > 0 || nothingVerified || (parsed.strict && malformed > 0)
    return [await output.output(), await errors.output(), failed ? 1 : 0]
  } catch (err) {
    await output.close()
    await errors.close()
    throw err
  }
}

const CheckLine = z
  .object({
    line: z.number().int(),
    parsed: z.tuple([z.string(), z.string(), z.string(), z.string()]).nullable(),
    tag: z.string(),
    reversed: z.boolean().nullable(),
  })
  .strict()

type CheckLine = z.infer<typeof CheckLine> & { error?: string }

async function* checkLines(
  source: ByteSource,
  parsed: ChecksumFlags,
  state: ListState,
): AsyncGenerator<CheckLine> {
  const config: Record<string, string | boolean | null> = {
    check_lines: true,
    cksum: parsed.cksum,
    reversed: state.reversed,
    tag: state.tag,
  }
  const algorithm = parsed.algorithm.split('-')[0] ?? ''
  if (algorithm !== '') config.algorithm = algorithm
  const lines = new AsyncLineIterator(runStream('digest', config, source))
  try {
    for await (const line of lines) yield CheckLine.parse(JSON.parse(DEC.decode(line)))
  } catch (err) {
    if (!(err instanceof StreamRefusal)) throw err
    // A line too long to hold ends the list as a read error does.
    yield { line: 0, parsed: null, tag: state.tag, reversed: state.reversed, error: err.message }
  } finally {
    await lines.discard()
  }
}

async function checkNote(store: ByteSpool, line: string): Promise<void> {
  await store.append(encodeText(`${line}\n`))
}

// Verify each operand as a checksum list, stdin when there is none: GNU
// verifies each in turn and keeps going when one cannot be read; a
// directory operand reads as the literal "read error" (pinned on coreutils
// 9.7). The form untagged lines take and the last tag named carry from one
// list to the next. Mirrors Python's `_verify`.
async function verify(
  parsed: ChecksumFlags,
  paths: PathSpec[],
  ctx: Context,
  files: ListedFiles,
): Promise<CommandOutput> {
  const output = new ByteSpool()
  const errors = new ByteSpool()
  const state: ListState = { reversed: null, tag: 'CRC' }
  let exitCode = 0
  try {
    for (const p of paths.length > 0 ? paths : [STDIN_OPERAND]) {
      let checked: [ByteSource, ByteSource, number]
      try {
        checked = await hashCheck(files, p, parsed, state, ctx)
      } catch (error) {
        if (!isWalkError(error)) throw error
        await checkNote(errors, checkListError(parsed.prog, p, error))
        exitCode = 1
        continue
      }
      await output.fill(checked[0])
      await errors.fill(checked[1])
      if (checked[2] !== 0) exitCode = 1
    }
    return [await output.output(), new IOResult({ stderr: await errors.output(), exitCode })]
  } catch (err) {
    await output.close()
    await errors.close()
    throw err
  }
}

/**
 * Run a GNU `*sum`, `cksum` or `sum` over resolved operands. An operand's
 * digest is asked of `stored` first, the one the mount keeps in hex, once
 * `stat` has found a file there, and the file is read only when there is
 * none; a list under `-c` is always verified against the bytes. Mirrors
 * Python's checksum_generic.
 */
export async function checksumGeneric(
  parsed: ChecksumFlags,
  paths: PathSpec[],
  ctx: Context,
  stat: StatFn,
  read: ReadStreamFn,
  stored?: StoredDigest,
  readFound?: ReadStreamFn,
  readsWindow?: (paths: readonly PathSpec[]) => void,
): Promise<CommandOutput> {
  const stream = stdinStream(read, ctx.stdin)
  if (parsed.check) {
    const files = new ListedFiles(stat, readFound ?? read, stream, readsWindow)
    return verify(parsed, paths, ctx, files)
  }
  if (parsed.encoding === 'raw' && paths.length > 1) {
    return [null, failure(`${parsed.prog}: the --raw option is not supported with multiple files`)]
  }
  return hashOperands(
    paths.length > 0 ? paths : [STDIN_OPERAND],
    stat,
    stream,
    parsed.algorithm,
    parsed.prog,
    (digest, label) => hashLine(digest, label, parsed, paths.length > 0),
    asksStored(parsed) ? stored : undefined,
    parsed.encoding,
  )
}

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

import { fsStrerror, isEbadf, isEisdir, isFsError } from '../../../errors/fs.ts'
import { posixPhrase } from '../../../errors/posix.ts'
import { ByteSpool } from '../../../io/spool.ts'
import { OutputStream, closeQuietly, drain } from '../../../io/stream.ts'
import { IOResult, type ByteSource } from '../../../io/types.ts'
import { encodeText } from '../../../shell/bytes.ts'
import { concat } from '../../../utils/bytes.ts'
import { type JsonValue, LineFacts, PathSpec, type StatFn } from '../../../types.ts'
import {
  type CodecNotes,
  GzipDataError,
  type GzipFacts,
  decodeStream,
  encodeStream,
} from '../../../utils/compress.ts'
import { stripSlash } from '../../../utils/slash.ts'
import type { CommandFnResult } from '../../config.ts'
import type { FlagView } from '../../spec/flag_view.ts'
import { STDIN_OPERAND } from '../utils/constants.ts'
import type { LinkResolver } from '../utils/links.ts'
import { formatRecords } from '../utils/output.ts'
import { stdinStream } from '../utils/stream.ts'
import {
  type SetAttrsFn,
  besideLink,
  inputInfo,
  keepAttributes,
  outputTaken,
  removeInput,
  replaceOutput,
} from './decompress.ts'

// The keys a program's table answers, one for each way an input is refused.
// OPEN_TESTED is an input to test that will not open, for a program that
// words it apart from OPEN.
export const OPEN = 'open'
export const OPEN_TESTED = 'open_tested'
export const UNNAMED = 'unnamed'
export const DIRECTORY = 'directory'
export const LINK = 'link'
export const HAS_SUFFIX = 'has_suffix'
export const UNKNOWN_SUFFIX = 'unknown_suffix'
export const OUTPUT_EXISTS = 'output_exists'
export const CREATE = 'create'
export const BAD_FORMAT = 'bad_format'

// How every line names standard input.
export const STDIN_NAME = '(stdin)'

// The exit status of a warning, which xz -Q keeps out of the run's.
const WARNING_STATUS = 2

// The bytes the C library holds of bzip2's standard output, to a pipe or a
// file, before it writes them out.
const STDIO_BLOCK = 4096

/** What a decoder's failure comes to; `fatal` says the run ends here, and
 * `leavesOutput` that the output written before it ends stays where it
 * was begun, beside its input, as xz leaves what it had written when it
 * exits mid-file. `output` is what the program wrote
 * to standard output first, and `stands` says the output decoded stands,
 * as after xz's warning: written, and the input removed, as on success.
 * `returnsEarly` says the program left the input with its output still
 * open and its `-v` word already said, as bzip2 does at trailing garbage:
 * nothing is flushed and no `-v` line follows; `shownUnderQuiet` shows the
 * lines whatever `-q`, as the program's own words already leave out what
 * `-q` hides; `opens` says the lines stop mid-line, as `bzip2 -tq` leaves
 * an input's name for whatever it says next; `said` is what the program
 * said of its blocks before `output`, as `bzip2 -vv` gives its account of
 * the empty stream it writes. Mirrors Python's Refused. */
export interface Refused {
  lines: string
  code: number
  fatal?: boolean
  leavesOutput?: boolean
  output?: Uint8Array
  stands?: boolean
  returnsEarly?: boolean
  shownUnderQuiet?: boolean
  opens?: boolean
  said?: string
}

/** The input a refusal is for: `name` is `(stdin)` for standard input,
 * `out` null for standard output, `longest` the width of the `-v` name
 * column, `why` the error a read of an input that opened failed with,
 * as a directory's does, `written` the bytes it had become when it failed
 * and `size` its length, null for standard input or when unknown. Mirrors
 * Python's FailedInput. */
export interface FailedInput {
  program: string
  name: string
  out: string | null
  flags: CompressorFlags
  longest: number
  why?: string
  written?: number
  size?: number | null
}

/** One compressor's words and names. `suffixes` are the endings
 * decompression takes off, ahead of `-S`'s; `recognizes` says whether an
 * input's first bytes are in a format the run decodes, judged before its
 * name as xz judges it, and `header` how many it judges by;
 * `compressSuffixes` are the endings an input to
 * compress is refused for, ahead of `-S`'s, the first one the output's
 * (`suffixes`' endings when unset); `bareEnding` lets a name that is
 * nothing but an ending have it, as bzip2 judges, where xz needs a name
 * before it that is not a directory's; `preamble` is the lines a run
 * starts with; `checksSuffixToStdout` refuses an input already carrying
 * an ending even when compressed to standard output; `noWarn` leaves the
 * exit status alone after a warning, as `xz -Q` has it; `countsTaken`
 * says the decoder counts the input its data took, which `-v` reports in
 * place of the bytes read, as xz stops short of what follows an .lz
 * member; `lead` is what `-v` prints of an input's line before any of
 * its output, as bzip2 names an input before it writes, where unset the
 * whole line waits until the input is done, and every line the input
 * gets after it starts with it; `mask` is how a name shows in the
 * program's lines, as xz shows each byte that is not printable ASCII as
 * `?`, where unset it shows as typed; `tracedFrom` is the `-v` count from
 * which the codec gives its account of each block, as `bzip2 -vv` does;
 * `traceOpening` follows the lead of an input being compressed with an
 * account, before the account, and `traceClosing` the account of an input
 * decoded whole, before its `-v` word; `buffersOutput` sends standard
 * output as a C library buffers it, after the writes the codec says the
 * program makes, so a line said between writes lands among them as the
 * program's does. Mirrors Python's Tool. */
export interface Tool {
  program: string
  codec: string
  words: Readonly<Record<string, readonly [string, number]>>
  suffixes: readonly (readonly [string, string])[]
  firstErrorSticks: boolean
  decodeFailed: (error: GzipDataError, failed: FailedInput) => Refused
  // What standard input that opened and then failed to read comes to;
  // null decodes it as empty, the decoder's failure naming the read's error.
  readFailed: (failed: FailedInput) => Refused | null
  silencedAt: Readonly<Record<number, number>>
  // A `-` operand names no input, as bzip2 reads it as an empty option;
  // with no other operand the input is standard input all the same.
  skipsDash?: boolean
  guessedEnding?: string
  recognizes?: (head: Uint8Array) => boolean
  header?: number
  summary?: (name: string, readIn: number, written: number, longest: number) => string
  decodedNote?: (
    name: string,
    readIn: number,
    written: number,
    longest: number,
    test: boolean,
  ) => string
  encodeOptions?: Readonly<Record<string, JsonValue>>
  decodeOptions?: Readonly<Record<string, JsonValue>>
  compressSuffixes?: readonly string[]
  bareEnding?: boolean
  preamble?: readonly string[]
  checksSuffixToStdout?: boolean
  noWarn?: boolean
  countsTaken?: boolean
  lead?: (name: string, longest: number) => string
  mask?: (name: string) => string
  tracedFrom?: number
  traceOpening?: string
  traceClosing?: string
  buffersOutput?: boolean
}

export interface CompressorFlags {
  readonly decompress: boolean
  readonly test: boolean
  readonly keep: boolean
  readonly force: boolean
  readonly toStdout: boolean
  readonly quiet: number
  readonly verbose: number
  readonly level: number
  readonly suffix: string | null
}

/** A compressor line replaces its operands unless `-c`, or unless the mode
 * typed last only reads, as `-t` and `xz -l` do; `modes` is the program's
 * mode family, the last one typed winning. */
export function compressorFacts(
  fl: FlagView,
  operands: readonly (string | PathSpec)[],
  modes: readonly string[] = ['compress', 'decompress', 'test'],
): LineFacts {
  const mode = lastTyped(fl, ...modes)
  return new LineFacts({
    writes: operands.length > 0 && !fl.asBool('stdout') && mode !== 'test' && mode !== 'list',
  })
}

/** Of a family where the last one typed wins, that one's key. */
export function lastTyped(fl: FlagView, ...names: string[]): string | null {
  const typed = fl.typedOrder(...names).filter((name) => fl.asBool(name))
  return typed[typed.length - 1] ?? null
}

/** Whether `raw` ends in `ending` as the program judges a name. */
function hasEnding(raw: string, ending: string, tool: Tool): boolean {
  if (!raw.endsWith(ending)) return false
  const stem = raw.slice(0, raw.length - ending.length)
  return tool.bareEnding === true || (stem !== '' && !stem.endsWith('/'))
}

/** The ending decompression takes off a name and what it leaves, the
 * ending empty when no known one fits. */
function endingOf(raw: string, tool: Tool, suffix: string | null): readonly [string, string] {
  const custom: readonly (readonly [string, string])[] = suffix === null ? [] : [[suffix, '']]
  for (const [ending, swap] of [...tool.suffixes, ...custom]) {
    if (hasEnding(raw, ending, tool)) return [ending, swap]
  }
  return ['', '']
}

/** The endings an input to compress is refused for, in the order the
 * program tries them. */
function compressEndings(tool: Tool, suffix: string | null): string[] {
  const known = tool.compressSuffixes ?? tool.suffixes.map(([ending]) => ending)
  return suffix === null ? [...known] : [...known, suffix]
}

/** Standard output as the C library buffers it for bzip2, from what bzip2's
 * lines and data show of it: a write that does not fit sends the buffer and
 * every whole block of the rest, keeping what is left; one that fits waits,
 * even one that just fills the buffer, until the next byte or a flush.
 * Before the first write there is no buffer, so that write sends every
 * whole block it holds. Mirrors Python's _BufferedOutput. */
class BufferedOutput {
  private held: Uint8Array = new Uint8Array(0)
  private started = false

  /** What goes out of writes of `each` bytes, `data` in all. */
  write(data: Uint8Array, each: number): Uint8Array {
    if (each > STDIO_BLOCK) {
      const all = concat([this.held, data])
      this.started = true
      const cut = all.byteLength - (all.byteLength % STDIO_BLOCK)
      this.held = all.slice(cut)
      return all.subarray(0, cut)
    }
    const sent: Uint8Array[] = []
    for (let start = 0; start < data.byteLength; start += each)
      sent.push(this.one(data.subarray(start, start + each)))
    return concat(sent)
  }

  private one(data: Uint8Array): Uint8Array {
    const room = STDIO_BLOCK - this.held.byteLength
    if (this.started && data.byteLength <= room) {
      this.held = concat([this.held, data])
      return new Uint8Array(0)
    }
    const take = this.started ? room : 0
    const rest = data.subarray(take)
    const whole = rest.byteLength - (rest.byteLength % STDIO_BLOCK)
    const sent = concat([this.held, data.subarray(0, take), rest.subarray(0, whole)])
    this.held = rest.slice(whole)
    this.started = true
    return sent
  }

  /** What a flush sends: everything held. */
  flush(): Uint8Array {
    const sent = this.held
    this.held = new Uint8Array(0)
    return sent
  }
}

/** A program's output and what it says between its writes, put in the
 * order they reach a terminal showing both: each write through the
 * buffered output, each piece said once the writes before it are made.
 * Mirrors Python's _ProgramOutput. */
class ProgramOutput {
  private readonly buffer = new BufferedOutput()
  private readonly writes: [number, number][] = []
  private readonly said: (readonly [number, string])[] = []
  private data: Uint8Array = new Uint8Array(0)
  private written = 0

  /** Takes what the codec says of the writes and pieces to come. */
  note(notes: CodecNotes): void {
    for (const [size, count] of notes.writes) this.writes.push([size, count])
    for (const piece of notes.said) this.said.push(piece)
  }

  /** What goes out now with `data` come, in order: bytes for standard
   * output, text said on standard error. */
  take(data: Uint8Array): (Uint8Array | string)[] {
    this.data = concat([this.data, data])
    const out: (Uint8Array | string)[] = []
    let at = 0
    for (;;) {
      for (let piece = this.said[0]; piece !== undefined && piece[0] <= this.written;) {
        out.push(piece[1])
        this.said.shift()
        piece = this.said[0]
      }
      const run = this.writes[0]
      if (run === undefined) break
      const [size, count] = run
      let whole = Math.min(count, Math.floor((this.data.byteLength - at) / size))
      if (whole === 0) break
      const next = this.said[0]
      if (next !== undefined)
        whole = Math.max(1, Math.min(whole, Math.floor((next[0] - this.written) / size)))
      const span = whole * size
      const sent = this.buffer.write(this.data.subarray(at, at + span), size)
      at += span
      this.written += span
      if (whole === count) this.writes.shift()
      else run[1] = count - whole
      if (sent.byteLength > 0) out.push(sent)
    }
    this.data = this.data.slice(at)
    return out
  }

  /** What a flush of the program's output sends. */
  flush(): Uint8Array {
    return this.buffer.flush()
  }
}

function exitAfter(tool: Tool, current: number, code: number): number {
  if (tool.firstErrorSticks && (current === 1 || code === 1)) return 1
  return Math.max(current, code)
}

/** What hears a decoder's count of the input it took, kept in `count`
 * over the bytes read. Mirrors Python's _taken_into. */
function takenInto(count: number[]): (facts: GzipFacts) => void {
  return (facts) => {
    count[0] = facts.compressed
  }
}

function renamed(path: string, ending: string, addition: string): string {
  return path.slice(0, path.length - ending.length) + addition
}

async function* counted(
  source: AsyncIterable<Uint8Array>,
  count: number[],
): AsyncGenerator<Uint8Array> {
  try {
    for await (const chunk of source) {
      count[0] = (count[0] ?? 0) + chunk.byteLength
      yield chunk
    }
  } finally {
    await closeQuietly(source)
  }
}

/** An input's first chunk with the chunks after it up to `size` bytes, as far
 * as the input goes. Mirrors Python's _leading. */
async function leading(
  first: IteratorResult<Uint8Array>,
  rest: AsyncIterator<Uint8Array>,
  size: number,
): Promise<IteratorResult<Uint8Array>> {
  let head = first
  while (head.done !== true && head.value.byteLength < size) {
    const more = await rest.next()
    if (more.done === true) break
    head = { done: false, value: concat([head.value, more.value]) }
  }
  return head
}

async function* resumed(
  first: IteratorResult<Uint8Array>,
  rest: AsyncIterator<Uint8Array>,
): AsyncGenerator<Uint8Array> {
  try {
    if (first.done === true) return
    yield first.value
    for (;;) {
      const next = await rest.next()
      if (next.done === true) return
      yield next.value
    }
  } finally {
    await rest.return?.()
  }
}

export interface CompressorFiles {
  read: (path: PathSpec) => AsyncIterable<Uint8Array>
  write?: (path: PathSpec, data: ByteSource) => Promise<void>
  unlink?: (path: PathSpec) => Promise<void>
  stat?: StatFn
  setAttrs?: SetAttrsFn
}

/** Compress, decompress or test each operand, standard input for none or
 * for `-`, an in-place output replacing its input. */
export async function compressFiles(
  paths: PathSpec[],
  tool: Tool,
  flags: CompressorFlags,
  files: CompressorFiles,
  stdin: ByteSource | null,
  resolver: LinkResolver | null,
): Promise<CommandFnResult> {
  const named = paths.filter((p) => tool.skipsDash !== true || p.rawPath !== '-')
  const operands = named.length > 0 ? named : [STDIN_OPERAND]
  const piped = stdinStream(files.read, stdin)
  const decoding = flags.decompress || flags.test
  const endings = compressEndings(tool, flags.suffix)
  const defaultSuffix = flags.suffix ?? endings[0] ?? ''
  const longest = Math.max(7, ...operands.map((p) => p.rawPath.length))
  const io = new IOResult()
  const lines: string[] = [...(tool.preamble ?? [])]
  if (lines.length > 0) io.stderr = formatRecords(lines)
  const tracing = tool.tracedFrom !== undefined && flags.verbose >= tool.tracedFrom
  const verbosity: Readonly<Record<string, JsonValue>> =
    tool.tracedFrom === undefined ? {} : { verbosity: flags.verbose }
  const program = tool.buffersOutput === true ? new ProgramOutput() : null
  let opened: { lead: string; text: string } | null = null
  const refresh = (): void => {
    io.stderr = encodeText(lines.map((record) => record + '\n').join('') + (opened?.text ?? ''))
  }
  const note = (line: string): void => {
    let text = line.replace(/\n$/, '')
    if (opened !== null) {
      const kept = opened.lead !== '' && text.startsWith(opened.lead)
      text = opened.text + (kept ? text.slice(opened.lead.length) : text)
      opened = null
    }
    lines.push(text)
    refresh()
  }
  const openLine = (lead: string, text: string): void => {
    opened = { lead, text }
    refresh()
  }
  const extendLine = (text: string): void => {
    if (opened !== null) opened.text += text
    refresh()
  }
  const report = (line: string, code: number, heard = false, opens = false): void => {
    const status = tool.noWarn === true && code === WARNING_STATUS ? 0 : code
    io.exitCode = exitAfter(tool, io.exitCode, status)
    if (line === '') return
    const hiddenAt = tool.silencedAt[code]
    if (!heard && hiddenAt !== undefined && flags.quiet >= hiddenAt) return
    if (opens) openLine('', (opened?.text ?? '') + line)
    else note(line)
  }
  const refuse = (refused: Refused): void => {
    report(refused.lines, refused.code, refused.shownUnderQuiet === true, refused.opens === true)
  }
  const shown = (name: string): string => (tool.mask === undefined ? name : tool.mask(name))
  // Opens an input's `-v` line: its lead, and what bzip2 has said of its
  // blocks so far. Mirrors Python's open_traced.
  const openTraced = (name: string, heard: CodecNotes[]): void => {
    if (flags.verbose === 0 || tool.lead === undefined) return
    const lead = tool.lead(shown(name), longest)
    const opening = tracing && !decoding ? (tool.traceOpening ?? '') : ''
    const said = heard.flatMap((notes) => notes.said.map(([, text]) => text)).join('')
    heard.length = 0
    openLine(lead, lead + opening + said)
  }
  // The output that goes out now with `chunk` come, what the program says
  // between its writes put on the open line as the writes before it go.
  // Mirrors Python's parts_of.
  function* partsOf(chunk: Uint8Array, heard: CodecNotes[]): Generator<Uint8Array> {
    if (program === null) {
      if (chunk.byteLength > 0 && !flags.test) yield chunk
      return
    }
    for (const notes of heard) program.note(notes)
    heard.length = 0
    for (const part of program.take(chunk)) {
      if (typeof part === 'string') extendLine(part)
      else if (!flags.test) yield part
    }
  }
  function* flushed(): Generator<Uint8Array> {
    if (program === null) return
    const rest = program.flush()
    if (rest.byteLength > 0 && !flags.test) yield rest
  }
  const say = (key: string, fields: Readonly<Record<string, string>>): void => {
    const entry = tool.words[key]
    if (entry === undefined) throw new Error(`no words for ${key}`)
    const line = entry[0].replace(/\{(\w+)\}/g, (_, field: string) => {
      if (field === 'p') return tool.program
      const value = fields[field] ?? ''
      return field === 'name' || field === 'out' ? shown(value) : value
    })
    report(line, entry[1])
  }
  const told = (typed: string, readIn: number, written: number): void => {
    const name = shown(typed)
    if (flags.verbose === 0) return
    if (decoding) {
      if (tool.decodedNote === undefined) return
      if (tracing && opened !== null) extendLine(tool.traceClosing ?? '')
      note(tool.decodedNote(name, readIn, written, longest, flags.test))
    } else if (tool.summary !== undefined) {
      note(tool.summary(name, readIn, written, longest))
    }
  }
  const suffixed = (raw: string): boolean => {
    const found = endings.find((ending) => hasEnding(raw, ending, tool))
    if (found !== undefined) say(HAS_SUFFIX, { name: raw, suffix: found })
    return found !== undefined
  }
  const naming = (raw: string, head: Uint8Array | undefined): readonly [string, string] | null => {
    if (!decoding) return suffixed(raw) ? null : ['', defaultSuffix]
    if (tool.recognizes !== undefined && !tool.recognizes(head ?? new Uint8Array())) {
      say(BAD_FORMAT, { name: raw })
      return null
    }
    const [ending, swap] = endingOf(raw, tool, flags.suffix)
    if (ending !== '') return [ending, swap]
    say(UNKNOWN_SUFFIX, { name: raw })
    return tool.guessedEnding === undefined ? null : ['', tool.guessedEnding]
  }
  async function* inputs(): AsyncGenerator<Uint8Array> {
    for (const p of operands) {
      if (p.rawPath === '' && tool.words[UNNAMED] !== undefined) {
        say(UNNAMED, {})
        continue
      }
      const onStdin = p.rawPath === '-'
      const name = onStdin ? STDIN_NAME : p.rawPath
      const inPlace = !(flags.toStdout || flags.test || onStdin)
      const link = resolver !== null && !onStdin ? resolver.linkAt(p) : null
      if (link !== null && inPlace && !flags.force) {
        say(LINK, { name })
        continue
      }
      const reading = (onStdin ? piped(p) : files.read(p))[Symbol.asyncIterator]()
      let first: IteratorResult<Uint8Array>
      let why: string | undefined
      try {
        first = await reading.next()
        if (inPlace && decoding) first = await leading(first, reading, tool.header ?? 0)
      } catch (error) {
        const unread = isEisdir(error) || isEbadf(error)
        if (!unread || !onStdin) {
          if (unread) say(DIRECTORY, { name })
          else if (isFsError(error)) {
            const tested = flags.test && tool.words[OPEN_TESTED] !== undefined
            say(tested ? OPEN_TESTED : OPEN, { name, why: String(fsStrerror(error)) })
          } else throw error
          continue
        }
        why = String(fsStrerror(error))
        const refused = tool.readFailed({
          program: tool.program,
          name: shown(name),
          out: null,
          flags,
          longest,
          why,
        })
        if (refused !== null) {
          openTraced(name, [])
          const output = refused.output ?? new Uint8Array(0)
          const said = refused.said ?? ''
          const wrote: CodecNotes = {
            writes: output.byteLength > 0 ? [[output.byteLength, 1]] : [],
            said: said !== '' ? [[0, said]] : [],
          }
          yield* partsOf(output, [wrote])
          yield* flushed()
          refuse(refused)
          if (refused.fatal === true) return
          continue
        }
        first = { done: true, value: undefined }
      }
      const opened = resumed(first, reading)
      try {
        if (
          tool.checksSuffixToStdout === true &&
          !(decoding || inPlace || onStdin) &&
          suffixed(p.rawPath)
        )
          continue
        const renaming = inPlace
          ? naming(p.rawPath, first.done === true ? undefined : first.value)
          : null
        if (inPlace && renaming === null) continue
        let wanted: string | null = null
        let out: PathSpec | null = null
        if (renaming !== null) {
          wanted = renamed(p.rawPath, renaming[0], renaming[1])
          if (wanted === '') {
            say(CREATE, { out: wanted, why: posixPhrase('ENOENT') })
            continue
          }
          out =
            link !== null
              ? besideLink(link, wanted)
              : PathSpec.fromStrPath(`/${stripSlash(renamed(p.virtual, renaming[0], renaming[1]))}`)
          const existed = await outputTaken(out, files.stat, resolver)
          if (existed && !flags.force) {
            say(OUTPUT_EXISTS, { out: wanted, name })
            continue
          }
        }
        const info =
          out !== null || (flags.verbose > 0 && decoding && !onStdin)
            ? await inputInfo(files.stat, p, link, resolver)
            : null
        const size = info?.size ?? null
        const readIn = [0]
        const written = [0]
        const heard: CodecNotes[] = []
        const hear = (notes: CodecNotes): void => {
          heard.push(notes)
        }
        const coded = counted(
          decoding
            ? decodeStream(
                counted(opened, readIn),
                tool.codec,
                flags.test,
                { ...tool.decodeOptions, ...verbosity },
                tool.countsTaken === true ? takenInto(readIn) : undefined,
                hear,
              )
            : encodeStream(
                counted(opened, readIn),
                tool.codec,
                flags.level,
                { ...tool.encodeOptions, ...verbosity },
                hear,
              ),
          written,
        )
        if (out === null || wanted === null) {
          openTraced(name, [])
          try {
            for await (const chunk of coded) yield* partsOf(chunk, heard)
            yield* partsOf(new Uint8Array(0), heard)
          } catch (error) {
            if (!(error instanceof GzipDataError)) throw error
            yield* partsOf(new Uint8Array(0), heard)
            const refused = tool.decodeFailed(error, {
              program: tool.program,
              name: shown(name),
              out: null,
              flags,
              longest,
              ...(why === undefined ? {} : { why }),
              written: written[0] ?? 0,
              size,
            })
            refuse(refused)
            if (refused.fatal === true) return
            if (refused.stands !== true || refused.returnsEarly === true) continue
          }
          yield* flushed()
          told(name, readIn[0] ?? 0, written[0] ?? 0)
          continue
        }
        if (files.write === undefined || files.unlink === undefined)
          throw new Error('in-place compression requires write and unlink')
        const spool = new ByteSpool()
        let returnedEarly = false
        let abandoned = false
        try {
          try {
            await spool.fill(coded)
          } catch (error) {
            if (!(error instanceof GzipDataError)) throw error
            openTraced(name, heard)
            const refused = tool.decodeFailed(error, {
              program: tool.program,
              name: shown(name),
              out: shown(wanted),
              flags,
              longest,
              written: written[0] ?? 0,
              size,
            })
            refuse(refused)
            abandoned = refused.fatal === true
            if (abandoned && refused.leavesOutput !== true) return
            if (refused.stands !== true && !abandoned) continue
            returnedEarly = refused.returnsEarly === true
          }
          try {
            await replaceOutput(out, spool.stream(), files.write, resolver, link !== null)
          } catch (error) {
            if (!isFsError(error)) throw error
            say(CREATE, { out: wanted, why: String(fsStrerror(error)) })
            if (abandoned) return
            continue
          }
        } finally {
          await spool.close()
        }
        if (abandoned) return
        await keepAttributes(files.setAttrs, out, info)
        if (!returnedEarly) {
          openTraced(name, heard)
          told(name, readIn[0] ?? 0, written[0] ?? 0)
        }
        if (!flags.keep) await removeInput(p, link, files.unlink, resolver)
      } finally {
        await closeQuietly(opened)
      }
    }
  }
  async function* run(): AsyncGenerator<Uint8Array> {
    yield* inputs()
    yield* flushed()
  }
  const body = new OutputStream(run(), () => closeQuietly(stdin))
  if (!flags.toStdout && operands.every((p) => p.rawPath !== '-')) {
    await drain(body)
    return [null, io]
  }
  return [body, io]
}

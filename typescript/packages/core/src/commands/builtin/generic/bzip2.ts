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

import { IOResult } from '../../../io/types.ts'
import type { PathSpec } from '../../../types.ts'
import { concat } from '../../../utils/bytes.ts'
import type { GzipDataError } from '../../../utils/compress.ts'
import type { CommandFnResult, Context } from '../../config.ts'
import { specOf } from '../../spec/builtins.ts'
import { SPELLED } from '../../spec/constants.ts'
import { FlagView } from '../../spec/flag_view.ts'
import type { LinkResolver } from '../utils/links.ts'
import {
  CREATE,
  DIRECTORY,
  HAS_SUFFIX,
  LINK,
  OPEN,
  OPEN_TESTED,
  OUTPUT_EXISTS,
  STDIN_NAME,
  UNKNOWN_SUFFIX,
  type CompressorFiles,
  type CompressorFlags,
  type FailedInput,
  type Refused,
  type Tool,
  compressFiles,
  lastTyped,
} from './compressor.ts'
import { encodeText } from '../../../shell/bytes.ts'

// The sizes, keyed as the spec names them.
const LEVELS: Readonly<Record<string, number>> = {
  fast: 1,
  2: 2,
  3: 3,
  4: 4,
  5: 5,
  6: 6,
  7: 7,
  8: 8,
  best: 9,
}
// What each name bzip2 answers to starts as: whether it decompresses, and
// whether it writes to standard output.
const NAMES: Readonly<Record<string, readonly [boolean, boolean]>> = {
  bzip2: [false, false],
  bunzip2: [true, false],
  bzcat: [true, true],
}
const TEST_TO_STDOUT = '-c and -t cannot be used together.'
const WORDS: Readonly<Record<string, readonly [string, number]>> = {
  [OPEN]: ["{p}: Can't open input file {name}: {why}.", 1],
  [OPEN_TESTED]: ["{p}: Can't open input {name}: {why}.", 1],
  [DIRECTORY]: ['{p}: Input file {name} is a directory.', 1],
  [LINK]: ['{p}: Input file {name} is not a normal file.', 1],
  [HAS_SUFFIX]: ['{p}: Input file {name} already has {suffix} suffix.', 1],
  [UNKNOWN_SUFFIX]: ["{p}: Can't guess original name for {name} -- using {name}.out", 0],
  [OUTPUT_EXISTS]: ['{p}: Output file {out} already exists.', 1],
  [CREATE]: ["{p}: Can't create output file {out}: {why}.", 1],
}
const SUFFIXES: readonly (readonly [string, string])[] = [
  ['.bz2', ''],
  ['.bz', ''],
  ['.tbz2', '.tar'],
  ['.tbz', '.tar'],
]
const GUESSED_ENDING = '.out'
const RECOVER_HINT =
  "\nYou can use the `bzip2recover' program to attempt to recover\n" +
  'data from undamaged sections of corrupted files.'
const READS_NOT = 'is not a bzip2 file'
const READS_ENDS = 'ends unexpectedly'
const TRAILING = 'trailing garbage after EOF ignored'
// The -v count from which libbzip2 gives its account of each block.
const TRACED_FROM = 2
const NOSUCH = 'No such file or directory'
const TTY_WORDS = 'Inappropriate ioctl for device'
const SUCCESS = 'Success'
// What follows `BZh` and the block size in a stream of no data: the end of
// stream marker and a combined CRC of zero.
const EMPTY_STREAM_END = Uint8Array.of(0x17, 0x72, 0x45, 0x38, 0x50, 0x90, 0, 0, 0, 0)
// What libbzip2 says, from -vv, as it writes a stream of no data.
const EMPTY_STREAM_TRACE = '    final combined CRC = 0x00000000\n   '

/** bzip2's options as `command` reads them; `-z`, `-d` and `-t` are a family
 * where the last typed wins, and the name sets where each starts. `--fast` and
 * `--best` are read after every digit, wherever they are typed. */
function parseFlags(fl: FlagView, command: string): CompressorFlags {
  const [decompress, toStdout] = NAMES[command] ?? [false, false]
  const mode = lastTyped(fl, 'compress', 'decompress', 'test')
  const spelled = fl.texts(SPELLED).at(-1)?.[1].slice(2)
  const level = spelled ?? lastTyped(fl, ...Object.keys(LEVELS))
  return {
    decompress: mode === 'decompress' || (mode === null && decompress),
    test: mode === 'test',
    keep: fl.asBool('keep'),
    force: fl.asBool('force'),
    toStdout: fl.asBool('stdout') || toStdout,
    quiet: fl.asBool('quiet') ? 1 : 0,
    verbose: fl.asInt('verbose') ?? 0,
    level: level === null ? -1 : (LEVELS[level] ?? -1),
    suffix: null,
  }
}

/**
 * bzip2's lines for an input that will not decode. `-t` names what was wrong
 * and goes on; `-d` stops at a broken stream, as it does at anything but an
 * input that is no bzip2 at all. `-v` has named the input already, so its
 * line goes on from there; `-q` keeps a broken stream's first line and
 * nothing of one that ended early. A stream that ended early gives the errno
 * bzip2 holds then as its reason: a terminal check's on standard input, none
 * for a file read to standard output, the removed output's for one
 * decompressed in place, or a failed read's own.
 */
function decodeFailed(error: GzipDataError, failed: FailedInput): Refused {
  const { program, name, out, flags } = failed
  const reason = error.reasons.join('')
  if (reason.includes(TRAILING)) return trailing(failed)
  const notBzip2 = reason.includes(READS_NOT)
  const ends = reason.includes(READS_ENDS)
  const lead = flags.verbose > 0 ? spaced(name, failed.longest) : ''
  if (flags.test) {
    const said = notBzip2
      ? 'bad magic number (file not created by bzip2)'
      : ends
        ? 'file ends unexpectedly'
        : 'data integrity (CRC) error in data'
    const hint = flags.quiet > 0 ? '' : `\n${RECOVER_HINT}\n\n`
    return { lines: `${lead === '' ? `${program}: ${name}: ` : lead}${said}${hint}`, code: 2 }
  }
  if (notBzip2) {
    if (lead !== '') return { lines: `${lead}not a bzip2 file.`, code: 2 }
    return { lines: `${program}: ${name} is not a bzip2 file.`, code: 2 }
  }
  let text = reason.replaceAll('({})', name).replaceAll('bzip2:', `${program}:`)
  if (flags.quiet > 0) {
    const first = ends ? '' : (text.split('\n\t')[0] ?? '')
    return { lines: lead + first, code: 2, fatal: true }
  }
  const errnoWords =
    failed.why ?? (name === STDIN_NAME ? TTY_WORDS : out === null ? SUCCESS : NOSUCH)
  text = text.replaceAll(TTY_WORDS, errnoWords)
  if (out === null) return { lines: `${lead}${text}\n`, code: 2, fatal: true }
  text = text.replaceAll('(stdout)', out)
  return {
    lines: `${lead}${text}\n${program}: Deleting output file ${out}, if it exists.`,
    code: 2,
    fatal: true,
  }
}

/**
 * bzip2's lines for bytes after a whole stream that start no stream, which
 * it ignores and exits 0 over, its output kept. `-t` without `-v` names the
 * input even under `-q`, which leaves the name for whatever comes next; `-d`
 * warns on a line of its own. bzip2 leaves the input there, so its `-v` word
 * follows the warning and its output waits in the buffer. Mirrors Python's
 * _trailing.
 */
function trailing(failed: FailedInput): Refused {
  const { program, name, flags } = failed
  const lead = flags.verbose > 0 ? spaced(name, failed.longest) : ''
  if (flags.test) {
    const said = flags.quiet > 0 ? '' : `${TRAILING}\n`
    const prefix = lead === '' ? `${program}: ${name}: ` : lead
    return {
      lines: `${prefix}${said}${lead === '' ? '' : 'ok'}`,
      code: 0,
      returnsEarly: true,
      shownUnderQuiet: true,
      opens: lead === '' && said === '',
    }
  }
  const warning = flags.quiet > 0 ? '' : `\n${program}: ${name}: ${TRAILING}\n`
  return {
    lines: `${lead}${warning}${lead === '' ? '' : 'done'}`,
    code: 0,
    stands: true,
    returnsEarly: true,
    shownUnderQuiet: true,
  }
}

/**
 * bzip2 over standard input that opened and then failed to read. A decode
 * goes on as over an empty input, whose failure names the read's error; a
 * compress has written its empty stream by the time it bails out, and `-q`
 * drops the names. Mirrors Python's read_failed.
 */
function readFailed(failed: FailedInput): Refused | null {
  const { flags, program } = failed
  if (flags.decompress || flags.test) return null
  const lead = flags.verbose > 0 ? spaced(failed.name, failed.longest) : ''
  const names = flags.quiet > 0 ? '' : `\n\tInput file = ${failed.name}, output file = (stdout)`
  const level = flags.level < 0 ? 9 : flags.level
  return {
    lines:
      `${lead}\n${program}: I/O or other error, bailing out.  ` +
      `Possible reason follows.\n${program}: ${failed.why ?? ''}${names}`,
    code: 1,
    fatal: true,
    output: concat([new TextEncoder().encode(`BZh${String(level)}`), EMPTY_STREAM_END]),
    said: flags.verbose >= TRACED_FROM ? EMPTY_STREAM_TRACE : '',
  }
}

function spaced(name: string, longest: number): string {
  return `  ${name}: ${' '.repeat(longest - name.length)}`
}

/** `bzip2 -v`'s line for an input compressed. */
function summary(name: string, readIn: number, written: number, longest: number): string {
  if (readIn === 0) return `${spaced(name, longest)} no data compressed.`
  const ratio = (readIn / written).toFixed(3).padStart(6)
  const bits = ((written * 8) / readIn).toFixed(3).padStart(6)
  const saved = ((1 - written / readIn) * 100).toFixed(2).padStart(5)
  return (
    `${spaced(name, longest)}${ratio}:1, ${bits} bits/byte, ` +
    `${saved}% saved, ${String(readIn)} in, ${String(written)} out.`
  )
}

/** `bzip2 -v`'s line for an input tested or decompressed; bzip2 says
 * neither byte count. */
function decodedNote(
  name: string,
  _readIn: number,
  _written: number,
  longest: number,
  test: boolean,
): string {
  return `${spaced(name, longest)}${test ? 'ok' : 'done'}`
}

/** Run bzip2 under one of its names (`bzip2`, `bunzip2` or `bzcat`) over
 * resolved operands. -t refuses a typed -c, and bzcat's own once a file is
 * named, since its files would go to standard output. Pinned against bzip2
 * 1.0.8. */
export async function bzip2Generic(
  paths: PathSpec[],
  ctx: Context,
  files: CompressorFiles,
  resolver: LinkResolver | null,
  command: string,
): Promise<CommandFnResult> {
  const fl = new FlagView(ctx.flags, specOf(command))
  const parsed = parseFlags(fl, command)
  if (
    parsed.test &&
    parsed.toStdout &&
    (fl.asBool('stdout') || paths.some((p) => p.rawPath !== '-'))
  ) {
    const line = `${command}: ${TEST_TO_STDOUT}\n`
    return [null, new IOResult({ exitCode: 1, stderr: encodeText(line) })]
  }
  const tool: Tool = {
    program: command,
    codec: 'bzip2',
    words: WORDS,
    suffixes: SUFFIXES,
    firstErrorSticks: false,
    decodeFailed,
    readFailed,
    silencedAt: { 0: 1 },
    skipsDash: true,
    guessedEnding: GUESSED_ENDING,
    summary,
    decodedNote,
    lead: spaced,
    bareEnding: true,
    checksSuffixToStdout: true,
    tracedFrom: TRACED_FROM,
    traceOpening: '\n',
    traceClosing: '\n    ',
    buffersOutput: true,
  }
  return compressFiles(paths, tool, parsed, files, ctx.stdin, resolver)
}

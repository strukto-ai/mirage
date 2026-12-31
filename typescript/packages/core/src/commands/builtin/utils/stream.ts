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

import { OutputStream, closeQuietly, ensureStream } from '../../../io/stream.ts'
import { closeStream, streamOutputChunks, type OpenStream } from '../../../rs/stream.ts'
import {
  DeviceInput,
  DirectoryInput,
  materialize,
  SizedInput,
  UnreadableInput,
  type ByteSource,
  type FstatFn,
  type SeekableInput,
} from '../../../io/types.ts'
import { SharedInput, type AsyncLineIterator } from '../../../io/async_line_iterator.ts'
import { ebadf, enoent, isEbadf, isEisdir } from '../../../errors/fs.ts'
import {
  FileStat,
  FileType,
  type PathSpec,
  type ReadStreamFn,
  type StatFn,
} from '../../../types.ts'
import { encodeText } from '../../../shell/bytes.ts'
import { NULL_DEVICE, PIPE_LINK, STDIN_PATHS } from '../../../shell/constants.ts'
import { STDIN_HEADER_NAME } from './constants.ts'
import { windowSizes } from '../../../utils/ranges.ts'
import { chunks } from '../../../io/cooperative.ts'
import { revisionFor } from '../../../observe/context.ts'
import type { MountView } from '../../../view/types.ts'
import { mergeSignals } from '../../../stdlib/asyncio.ts'

export async function readStdinAsync(stdin: ByteSource | null): Promise<Uint8Array | null> {
  return stdin === null ? null : materialize(stdin)
}

export function resolveSource(stdin: ByteSource | null): AsyncIterable<Uint8Array> {
  // GNU semantics: no stdin behaves like empty input (/dev/null)
  return ensureStream(stdin ?? new Uint8Array(0))
}

/**
 * Whether standard input has no descriptor at all (`<&-`).
 *
 * The first file such a command opens then takes descriptor 0, so a `-`
 * read while that file is still open reads it: GNU sort and mawk keep it
 * open at its end and find nothing more there, and GNU paste refuses to
 * read the one descriptor as two inputs. Mirrors Python's stdin_unopened.
 */
export function stdinUnopened(stdin: ByteSource | null): boolean {
  return stdin instanceof UnreadableInput && stdin.closed
}

/**
 * Where descriptor 0's own entry (`/dev/fd/0`) leads: the file, directory or
 * device a redirect opened, its links resolved; the null device for no input
 * at all; a pipe's name for a pipe, or for a descriptor open for writing
 * only, which is the output's pipe; and null for no descriptor at all
 * (`<&-`). Mirrors Python's stdin_target.
 */
export function stdinTarget(stdin: ByteSource | null): string | null {
  if (stdin instanceof UnreadableInput) return stdin.closed ? null : PIPE_LINK
  if (stdin === null) return NULL_DEVICE
  if (stdin instanceof DeviceInput) return stdin.path ?? NULL_DEVICE
  if ((stdin instanceof DirectoryInput || stdin instanceof SizedInput) && stdin.path) {
    return stdin.path
  }
  if (stdin instanceof SharedInput) {
    if (stdin.path) return stdin.path
    if (stdin.directory?.path) return stdin.directory.path
  }
  return PIPE_LINK
}

/**
 * What standard input is attached to, as fstat(0) answers: the file,
 * directory or device a redirect opened, as its own stat says; a character
 * device for no input at all, which reads as `/dev/null` does; and a FIFO
 * for a pipe, or for a descriptor open for writing only, which is the
 * output's pipe. Rejects with EBADF when no descriptor is open at all
 * (`<&-`). Mirrors Python's stdin_fstat.
 */
export async function stdinFstat(stdin: ByteSource | null): Promise<FileStat> {
  if (stdin instanceof UnreadableInput) {
    if (stdin.closed) throw ebadf('-', true)
    return new FileStat({ name: '-', type: FileType.FIFO, size: 0 })
  }
  let kind: FileType = FileType.FIFO
  let fstat: FstatFn | null = null
  if (stdin === null || stdin instanceof DeviceInput) {
    kind = FileType.CHAR_DEVICE
    fstat = stdin === null ? null : stdin.fstat
  } else if (stdin instanceof DirectoryInput) {
    kind = FileType.DIRECTORY
    fstat = stdin.fstat
  } else if (stdin instanceof SizedInput) {
    kind = FileType.FILE
    fstat = stdin.fstat
  } else if (stdin instanceof SharedInput && stdin.directory !== null) {
    kind = FileType.DIRECTORY
    fstat = stdin.directory.fstat
  } else if (stdin instanceof SharedInput && stdin.fstat !== null) {
    kind = FileType.FILE
    fstat = stdin.fstat
  }
  const found = fstat === null ? null : await fstat()
  if (found !== null) return found
  return new FileStat({ name: '-', type: kind, size: kind === FileType.FIFO ? 0 : null })
}

/**
 * `stat`, with standard input's own names answering what its descriptor has
 * open, and a miss for no descriptor (`<&-`). Mirrors Python's attached_stat.
 */
export function attachedStat(stat: StatFn, stdin: ByteSource | null): StatFn {
  return async (path: PathSpec) => {
    if (!isStdin(path, false)) return stat(path)
    let found: FileStat
    try {
      found = await stdinFstat(stdin)
    } catch (err) {
      if (isEbadf(err)) throw enoent(path)
      throw err
    }
    return found.with({ name: path.virtual.slice(path.virtual.lastIndexOf('/') + 1) })
  }
}

async function* reopened(stdin: UnreadableInput, path: PathSpec): AsyncIterable<Uint8Array> {
  if (stdin.closed) throw enoent(path)
  yield* ensureStream(new Uint8Array(0))
}

/**
 * Standard input as a command that opens it by name (`/dev/stdin`,
 * `/dev/fd/0`) reads it.
 *
 * open(2) of the descriptor's link opens its file anew: a descriptor never
 * open (`<&-`) is a file that is not there, and one open for writing only
 * (`0<&1`) opens again for reading, on an output the line has written
 * nothing to yet. Null for any other input, which reads as it does through
 * the descriptor. Mirrors Python's stdin_by_name.
 */
export function stdinByName(
  stdin: ByteSource | null,
  path: PathSpec,
): AsyncIterable<Uint8Array> | null {
  if (!(stdin instanceof UnreadableInput) || path.rawPath === '-') return null
  return reopened(stdin, path)
}

/**
 * Whether an operand reads stdin. `dash` says a literal `-` names stdin, as
 * it does for most GNU tools; util-linux `rev` and binutils `strings` open it
 * as a file, so only /dev/stdin is stdin to them.
 */
export function isStdin(path: PathSpec, dash = true): boolean {
  return (
    (dash && path.rawPath === '-') || (STDIN_PATHS.has(path.virtual) && path.walkError === null)
  )
}

/**
 * Whether a failed read means the operand never opened: nothing arrived from
 * it, and it is neither stdin, which is always open, nor a directory, which
 * opens and then fails to read. GNU names such an operand as it does a
 * missing one, not as a read error. Mirrors Python's never_opened.
 */
export function neverOpened(reader: AsyncLineIterator, path: PathSpec, error: unknown): boolean {
  return reader.loaded === 0 && !isStdin(path) && !isEisdir(error)
}

/**
 * The name a command's output gives an operand. Only a literal `-` is stdin by
 * name: /dev/stdin reads the same bytes, but GNU grep, head and tail name it as
 * the path it is.
 */
export function operandLabel(path: PathSpec, stdinName: string): string {
  return path.rawPath === '-' ? stdinName : path.rawPath
}

/**
 * The `==> name <==` banner head and tail print above an operand: null names
 * the stdin no operand named, which -v heads with the name `-` gets, and
 * `after` says a block printed before this one, which a blank line then
 * separates it from. Mirrors Python's operand_header.
 */
export function operandHeader(path: PathSpec | null, after = false): Uint8Array {
  const label = path === null ? STDIN_HEADER_NAME : operandLabel(path, STDIN_HEADER_NAME)
  return encodeText(`${after ? '\n' : ''}==> ${label} <==\n`)
}

/**
 * Whether head or tail banners its operands: under -v or for more than one
 * operand (a failed one included), never under -q. Mirrors Python's
 * shows_headers.
 */
export function showsHeaders(verbose: boolean, quiet: boolean, count: number): boolean {
  return (verbose || count > 1) && !quiet
}

/**
 * Read each operand from its backend, or from stdin for a stdin one.
 *
 * Every stdin operand shares one cursor, so a later `-` never replays bytes
 * an earlier one read, and the cursor never closes the input a later one may
 * still read. `sole` says stdin has exactly one reader, which takes the input
 * itself, so a scan that stops early closes it. `dash` is as in `isStdin`. A
 * backend read's further arguments (a window, a stop) pass through to it.
 */
export function stdinStream<A extends unknown[] = []>(
  read: (path: PathSpec, ...rest: A) => AsyncIterable<Uint8Array>,
  stdin: ByteSource | null,
  sole = false,
  dash = true,
): (path: PathSpec, ...rest: A) => AsyncIterable<Uint8Array> {
  const input = resolveSource(stdin)
  const source = input[Symbol.asyncIterator]()
  async function* inputStream(): AsyncIterable<Uint8Array> {
    // All '-' operands share one cursor; a new operand must not replay bytes.
    for (;;) {
      const next = await source.next()
      if (next.done === true) return
      yield next.value
    }
  }
  // Bind the backend stream while its mount cache context is active.
  // Byte consumption stays lazy; only stdin needs a shared cursor.
  return (path, ...rest) => {
    if (!isStdin(path, dash)) return read(path, ...rest)
    const named = stdinByName(stdin, path)
    if (named !== null) return named
    return sole ? input : inputStream()
  }
}

/** Stat each operand on its backend, or as a stream for a stdin one. */
export function stdinStat(
  stat: (path: PathSpec) => Promise<FileStat>,
  dash = true,
): (path: PathSpec) => Promise<FileStat> {
  return (path) =>
    isStdin(path, dash)
      ? Promise.resolve(new FileStat({ name: '-', type: FileType.FIFO }))
      : stat(path)
}

/**
 * A regular file's size as its stat gives it, for a command that takes the
 * size instead of the bytes (`wc -c`) or seeks by it (`tail < f`); null to
 * read the file: for anything but a regular file of known size, and, on a
 * store that keeps permission bits (a disk, a machine), for one not `opened` yet,
 * whose read may still be refused, or of size 0, as a named pipe stats.
 * Mirrors Python's regular_size.
 */
export function regularSize(found: FileStat | null, opened = true): number | null {
  if (
    found?.type !== FileType.FILE ||
    found.size === null ||
    (found.mode !== null && (!opened || found.size === 0))
  ) {
    return null
  }
  return found.size
}

/**
 * Standard input where a redirect opened a regular file (`tail < f`,
 * `wc -c < f`): the descriptor, where reading stands in the file and where
 * the file ends, so a command takes what it needs from there and leaves the
 * offset at the end, as GNU's, which seeks, does; null for any other input,
 * and for a file the line or the mount serving it (`mounts`) pins to an older
 * version, whose length the descriptor's stat does not give. Mirrors
 * Python's regular_input.
 */
export async function regularInput(
  stdin: ByteSource | null | undefined,
  mounts?: MountView,
): Promise<readonly [SeekableInput, number, number] | null> {
  const origin =
    stdin instanceof SizedInput ? stdin.origin : stdin instanceof SharedInput ? stdin : null
  if (origin === null) return null
  const where = origin.path
  if (where !== null && (revisionFor(where) !== null || mounts?.pinned?.(where) === true)) {
    return null
  }
  const rest = await origin.remaining()
  return rest === null ? null : [origin, rest[0], rest[1]]
}

/** A ranged read's last window (`windowSizes`). */
const LAST_WINDOW = 1 << 20

/**
 * A file's bytes from `offset` to `end`, read a window at a time
 * (`windowSizes`, up to LAST_WINDOW), so a reader that stops early (tar past
 * a member, `tail -c +N | head`) costs about what it read, and a
 * range-capable backend may answer a window whole. With no `end` the windows
 * go on until one comes back short, which is where the file ends now.
 * Mirrors Python's ranged_stream.
 */
export async function* rangedStream(
  read: ReadStreamFn<[PathSpec, number, number | null]>,
  path: PathSpec,
  offset: number,
  end: number | null,
): AsyncGenerator<Uint8Array> {
  const sizes = windowSizes(LAST_WINDOW)
  while (end === null || offset < end) {
    const width = sizes.next().value
    const size = end === null ? width : Math.min(width, end - offset)
    let got = 0
    for await (const part of chunks(read(path, offset, size))) {
      got += part.byteLength
      yield part
    }
    if (end === null && got < size) return
    offset += size
  }
}

/** Drive an already validated stream through bounded calls. Mirrors Python's stream_output. */
export function streamOutput(
  stream: OpenStream,
  source: Uint8Array | AsyncIterable<Uint8Array>,
  signal?: AbortSignal,
): AsyncIterableIterator<Uint8Array> {
  let started = false
  const stop = new AbortController()
  const stopped = mergeSignals(signal, stop.signal)
  async function* output(): AsyncGenerator<Uint8Array> {
    started = true
    try {
      yield* streamOutputChunks(stream, source, stopped)
    } catch (error) {
      if (
        !stop.signal.aborted ||
        stopped?.reason !== stop.signal.reason ||
        !(error instanceof DOMException) ||
        error.name !== 'AbortError'
      )
        throw error
    }
  }
  const producer = output()
  return new OutputStream(producer, async () => {
    stop.abort()
    try {
      await producer.return(undefined)
    } finally {
      await closeStream(stream)
      if (!started) await closeQuietly(source)
    }
  })
}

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

import { concat, findBytes } from '../stdlib/bytes.ts'
import { YieldBudget } from './yield_budget.ts'
import { chunks } from './cooperative.ts'
import { MemoryExhausted, PipeClosed } from './errors.ts'
import { checkMemory, memoryRoom } from './memory.ts'
import { type BytePipe, pipeReadBy } from './pipe.ts'
import {
  type ByteSource,
  DeviceInput,
  DirectoryInput,
  type FstatFn,
  type OpenedStat,
  type PipeEnd,
  PipeStream,
  UnreadableInput,
} from './types.ts'
import type { PathSpec } from '../types.ts'
import { abortable } from '../stdlib/asyncio.ts'

// Read bytes past which a mostly read buffer keeps only what is left.
const RELEASE = 1 << 16

/**
 * The read end an `exec` keeps on a live pipe (`exec 3<"$1"`). It holds the
 * pipe, not the name it was opened by. Each read takes a stream of its own
 * under the reading command's signal and closes it after one chunk, so a read
 * that gives up (`timeout`) leaves the rest to the next read. Mirrors
 * Python's PipeInput.
 */
export class PipeInput implements AsyncIterableIterator<Uint8Array> {
  /** `path` is the pipe's own (`/dev/fd/N`); `signal` gives each read its reader's. */
  constructor(
    readonly path: PathSpec,
    private readonly end: PipeEnd,
    private readonly signal: () => AbortSignal | undefined,
  ) {}

  [Symbol.asyncIterator](): AsyncIterableIterator<Uint8Array> {
    return this
  }

  async next(): Promise<IteratorResult<Uint8Array>> {
    const iterator = this.end.stream(this.path, this.signal())[Symbol.asyncIterator]()
    try {
      return await iterator.next()
    } finally {
      await iterator.return?.()
    }
  }
}

export class AsyncLineIterator implements AsyncIterableIterator<Uint8Array> {
  private readonly source: AsyncIterator<Uint8Array>
  private buf: Uint8Array<ArrayBuffer> = new Uint8Array(0)
  private pulled = 0
  private exhausted = false
  private readonly budget = new YieldBudget()
  private linesSinceCheck = 0
  private pulling = false
  private landing: Promise<void> | null = null
  private started = false
  holders = 0
  private released = false
  private discarded = false
  private closeFailed = false
  private readonly pipe: BytePipe | null

  constructor(readonly input: ByteSource | AsyncIterator<Uint8Array>) {
    this.pipe = pipeReadBy(input)
    if (this.pipe !== null) this.pipe.shared = true
    const s = this.input as AsyncIterable<Uint8Array>
    if (this.input instanceof Uint8Array) {
      this.source = chunks(this.input)
    } else if (this.input instanceof PipeInput) {
      this.source = this.input
    } else if (typeof s[Symbol.asyncIterator] === 'function') {
      this.source = chunks(s)
    } else {
      this.source = chunks({
        [Symbol.asyncIterator]: () => this.input as AsyncIterator<Uint8Array>,
      })
    }
  }

  [Symbol.asyncIterator](): AsyncIterableIterator<Uint8Array> {
    return this
  }

  get position(): number {
    return this.pulled - this.buf.byteLength
  }

  unread(data: Uint8Array): void {
    if (this.buf.byteLength === 0 && data.buffer instanceof ArrayBuffer) {
      this.buf = data as Uint8Array<ArrayBuffer>
      this.trim()
    } else this.buf = concat([data, this.buf])
  }

  get loaded(): number {
    return this.pulled
  }

  async next(): Promise<IteratorResult<Uint8Array>> {
    const line = await this.readline()
    if (line === null) return { done: true, value: undefined }
    return { done: false, value: line }
  }

  async readline(signal?: AbortSignal, eol = 0x0a): Promise<Uint8Array | null> {
    try {
      // A buffered line is handed out without a pull, so the signal is
      // checked here as well, on both sides of the yield.
      signal?.throwIfAborted()
      // Amortize clock reads on short-line workloads; chunk pulls also check.
      if (++this.linesSinceCheck >= 64) {
        this.linesSinceCheck = 0
        const pending = this.budget.run()
        if (pending !== undefined) {
          await pending
          signal?.throwIfAborted()
        }
      }
      const idx = this.buf.indexOf(eol)
      if (idx >= 0) {
        const line = this.buf.subarray(0, idx)
        this.buf = this.buf.subarray(idx + 1)
        this.trim()
        return line
      }
    } catch (error) {
      await this.failed(error)
      throw error
    }
    const [line, found] = await this.readDelimited(eol, signal)
    return found || line.byteLength > 0 ? line : null
  }

  /**
   * Read the next line (without its newline) when all of it has arrived;
   * null, reading nothing, for a longer wait, a line too long to hand out at
   * once, one a backslash may carry on, or one holding a NUL. Mirrors Python's
   * ready_line.
   */
  readyLine(): Uint8Array | null {
    const end = this.buf.subarray(0, RELEASE).indexOf(0x0a)
    if (end < 0 || this.buf[end - 1] === 0x5c) return null
    const room = memoryRoom()
    if (room !== null && end > room) return null
    const line = this.buf.subarray(0, end)
    if (line.includes(0)) return null
    this.buf = this.buf.subarray(end + 1)
    this.trim()
    return line
  }

  /** Close the source and drop what it buffered, for input a failed line abandoned. */
  discard(): Promise<void> {
    return this.close()
  }

  /**
   * Move the offset to `end` without reading up to it, as an lseek of a
   * file's descriptor does: what is buffered and the rest of the source
   * are let go of, and a read from here finds the input's end. Mirrors
   * Python's seek_to.
   */
  async seekTo(end: number): Promise<void> {
    await this.discard()
    this.pulled = end
  }

  /**
   * Close once no descriptor names this reader, or when the last job still
   * holding it ends; a reader a failed read already closed is let go of only
   * that once.
   */
  async release(): Promise<void> {
    this.released = true
    if (this.holders === 0 && !this.discarded) await this.close()
  }

  /**
   * End a job's hold, closing a reader its shell already closed unless a
   * failed read closed it first (a job killed mid-read).
   */
  async unhold(): Promise<void> {
    this.holders -= 1
    if (this.holders === 0 && this.released && !this.discarded) await this.close()
  }

  /**
   * Discard this reader for one over `source` that keeps its holds and its
   * release, for a descriptor a write moved. Mirrors Python's reopen.
   */
  async reopen(source: ByteSource): Promise<AsyncLineIterator> {
    await this.discard()
    const lines = new AsyncLineIterator(source)
    lines.holders = this.holders
    lines.released = this.released
    return lines
  }

  /**
   * Close the source after a failed read, unless it was a reader's own abort
   * on a pipe an `exec` keeps, which stays open with `taken`, what the read
   * had taken, put back, or a broken pipe, which ends the reader and leaves
   * the rest to the next (`BytePipe.checkReader`). Mirrors Python's _failed.
   */
  private async failed(error: unknown, taken: readonly Uint8Array[] = []): Promise<void> {
    if (error instanceof PipeClosed) return
    const aborted = error instanceof DOMException && error.name === 'AbortError'
    if (this.input instanceof PipeInput && aborted) {
      if (taken.length > 0) this.buf = concat([...taken, this.buf])
      return
    }
    await this.close()
  }

  /**
   * Let go of what reads have consumed once it is most of a large buffer, so
   * a kept descriptor does not hold a loaded rest it read. Mirrors Python's
   * `_trim`.
   */
  private trim(): void {
    const buf = this.buf
    if (buf.byteLength === 0) this.buf = new Uint8Array(0)
    else if (buf.byteOffset >= RELEASE && buf.byteOffset >= buf.byteLength) this.buf = buf.slice()
  }

  // The stdin buffer survives individual builtins; cancellation belongs to each read.
  private check(signal?: AbortSignal): Promise<void> | undefined {
    signal?.throwIfAborted()
    const pending = this.budget.run()
    if (pending !== undefined) return pending.then(() => signal?.throwIfAborted())
  }

  // Only a close that went through counts: one that failed is tried again
  // when the last owner lets go.
  private async close(): Promise<void> {
    this.exhausted = true
    this.buf = new Uint8Array(0)
    // A return queued behind a pull that never settles would hang the
    // abort itself; that one is not awaited.
    const closing = this.source.return?.()
    if (closing !== undefined && this.pulling) {
      void closing.then(
        () => {
          this.discarded = true
        },
        () => {
          this.closeFailed = true
        },
      )
      return
    }
    if (closing !== undefined) {
      try {
        await closing
      } catch (error) {
        this.closeFailed = true
        throw error
      }
    }
    // The reader's own wrapper is spent once its close failed, so a retry
    // closes what it wraps itself.
    if (!this.started || this.closeFailed) {
      const original = this.input as AsyncIterator<Uint8Array>
      await original.return?.()
    }
    this.discarded = true
  }

  /**
   * Buffer the source's next chunk. One pull at a time: a read that waited
   * for another's reads the buffer again. Mirrors Python's `_next_chunk`.
   */
  private async pull(signal?: AbortSignal): Promise<void> {
    this.pipe?.checkReader()
    if (this.landing !== null) return abortable(this.landing, signal)
    this.pipe?.noteReader()
    let landed = (): void => undefined
    this.landing = new Promise<void>((resolve) => {
      landed = resolve
    })
    // Left set when the pull fails: close() reads it to know the source
    // is still busy with the pull the abort abandoned.
    this.pulling = true
    this.started = true
    try {
      const result = await abortable(this.source.next(), signal)
      this.pulling = false
      if (result.done === true) this.exhausted = true
      else {
        this.pulled += result.value.byteLength
        this.buf = concat([this.buf, result.value])
      }
    } finally {
      this.landing = null
      landed()
    }
  }

  private async readDelimited(
    delim: number | Uint8Array,
    signal?: AbortSignal,
  ): Promise<[Uint8Array<ArrayBuffer>, boolean]> {
    const parts: Uint8Array[] = []
    let held = 0
    const width = typeof delim === 'number' ? 1 : delim.length
    if (width === 0) throw new Error('empty separator')
    try {
      for (;;) {
        const pending = this.check(signal)
        if (pending !== undefined) await pending
        const idx = typeof delim === 'number' ? this.buf.indexOf(delim) : findBytes(this.buf, delim)
        if (idx >= 0) {
          checkMemory(held + idx)
          const tail = this.buf.subarray(0, idx)
          this.buf = this.buf.subarray(idx + width)
          this.trim()
          return [parts.length === 0 ? tail : concat([...parts, tail]), true]
        }
        if (this.exhausted) {
          checkMemory(held + this.buf.byteLength)
          parts.push(this.buf)
          this.buf = new Uint8Array()
          return [concat(parts), false]
        }
        const keep = Math.min(width - 1, this.buf.length)
        const cut = this.buf.length - keep
        if (cut > 0) parts.push(this.buf.subarray(0, cut))
        held += cut
        checkMemory(held)
        this.buf = this.buf.subarray(cut)
        // Raced, not just checked between pulls: a stalled stdin must lose
        // to the read's own signal, or the reader outlives the caller.
        await this.pull(signal)
      }
    } catch (error) {
      await this.failed(error, parts)
      throw error
    }
  }

  /**
   * Read up to (not including) `delim`, or to EOF. Returns the bytes and
   * whether the delimiter was found (false means EOF, which `read`/
   * `mapfile` report as status 1).
   */
  async readUntil(
    delim: number | Uint8Array,
    signal?: AbortSignal,
  ): Promise<[Uint8Array<ArrayBuffer>, boolean]> {
    const [data, found] = await this.readDelimited(delim, signal)
    return [new Uint8Array(data), found]
  }

  /**
   * Whether another byte follows, consuming nothing. Pulls the source's next
   * chunk only when nothing is buffered, so a line still arriving never holds
   * the answer up. Mirrors Python's peek.
   */
  async peek(signal?: AbortSignal): Promise<boolean> {
    try {
      while (this.buf.byteLength === 0) {
        if (this.exhausted) return false
        const seen = this.pulled
        const pending = this.check(signal)
        if (pending !== undefined) await pending
        // Another read's pull may have landed during that turn.
        if (this.pulled === seen) await this.pull(signal)
      }
      return true
    } catch (error) {
      await this.failed(error)
      throw error
    }
  }

  /** Hand over what is buffered, else the source's next chunk; null at end of input. */
  async readChunk(): Promise<Uint8Array | null> {
    try {
      while (this.buf.byteLength === 0) {
        if (this.exhausted) return null
        const seen = this.pulled
        const pending = this.check()
        if (pending !== undefined) await pending
        // Another read's pull may have landed during that turn.
        if (this.pulled === seen) await this.pull()
      }
    } catch (error) {
      await this.failed(error)
      throw error
    }
    const data = this.buf
    this.buf = new Uint8Array(0)
    return data
  }

  /**
   * At most `size` bytes with at most one pull of the source, as a
   * read(2) of a pipe answers (Python's `read1`): what has arrived, the
   * rest kept for the next read; empty at the end of input.
   */
  async read1(size: number): Promise<Uint8Array> {
    if (size <= 0) return new Uint8Array(0)
    while (await this.peek()) {
      // A read that waited with this one may have taken the chunk.
      if (this.buf.byteLength === 0) continue
      const data = this.buf.subarray(0, size)
      this.buf = this.buf.subarray(data.byteLength)
      this.trim()
      return data
    }
    return new Uint8Array(0)
  }

  /**
   * Read at most `count` characters, stopping early at `delim` (null
   * reads through delimiters). `read -n` is the delimited form, `read
   * -N` the null one. The delimiter is consumed and not returned.
   * Returns the bytes and whether the read ended on its own terms
   * rather than EOF.
   *
   * Characters, not bytes: bash counts them in the shell's locale, so
   * `read -n 1` on `éx` assigns `é` and leaves `x`. Counting bytes
   * would hand back half a character and leave the other half to
   * corrupt the next read.
   */
  async readChars(
    count: number,
    delim: number | null,
    signal?: AbortSignal,
  ): Promise<[Uint8Array<ArrayBuffer>, boolean]> {
    // What a batch takes leaves `buf` before the next wait, so no other
    // reader of the descriptor takes it meanwhile.
    const out: Uint8Array[] = []
    let size = 0
    const room = memoryRoom()
    try {
      let taken = 0
      while (taken < count) {
        const pending = this.check(signal)
        if (pending !== undefined) await pending
        // One pull can split a character across chunks, so top the buffer
        // up to what the next one takes before reading its first byte as a
        // whole; no more, so a live pipe's lone `x` is read at once.
        if (
          !this.exhausted &&
          (this.buf.byteLength === 0 || this.buf.byteLength < leadWidth(this.buf[0] ?? 0))
        ) {
          await this.pull(signal)
          continue
        }
        if (this.buf.byteLength === 0) {
          this.trim()
          return [concat(out), false]
        }
        const buf = this.buf
        let at = 0
        let zeros = 0
        while (at < buf.byteLength && taken < count) {
          const byte = buf[at] ?? 0
          if (byte === delim) break
          if (byte < 0x80) at++
          else {
            if (!this.exhausted && at + leadWidth(byte) > buf.byteLength) break
            at += charWidth(buf, at)
          }
          if (room !== null && size + at > room) throw new MemoryExhausted()
          if (byte === 0) zeros++
          else taken++
        }
        if (at > 0) {
          if (zeros === 0) out.push(buf.subarray(0, at))
          else if (zeros < at) {
            const data = new Uint8Array(at - zeros)
            let pos = 0
            for (let i = 0; i < at; i++) {
              const byte = buf[i] ?? 0
              if (byte !== 0) data[pos++] = byte
            }
            out.push(data)
          }
          size += at - zeros
          this.buf = buf.subarray(at)
        }
        if (taken < count && delim !== null && this.buf[0] === delim) {
          this.buf = this.buf.subarray(1)
          this.trim()
          return [concat(out), true]
        }
      }
      this.trim()
      return [concat(out), true]
    } catch (error) {
      await this.failed(error, out)
      throw error
    }
  }
}

/**
 * Standard input that the commands of one group, loop or shell read in
 * turn, as bash's all read one open descriptor.
 *
 * What one command reads the next does not see again: `read` takes its
 * line off `lines` and leaves the rest buffered there, and any other
 * command iterates this object for that rest, then for what the source
 * still holds. It has no `return`, so a command that stops early never
 * closes the source a later command may still read; whoever opened the
 * source closes it, and a failed line discards it.
 */
export class SharedInput implements AsyncIterableIterator<Uint8Array> {
  lines: AsyncLineIterator
  /**
   * The live pipe this reads while the substitution's command runs; when that
   * ends, its scope loads the rest for a descriptor the shell still holds
   * (`f() { exec 3<"$1"; }; f <(cmd)`) and clears the name.
   */
  pipe: PathSpec | null
  /**
   * The directory the descriptor opened, which every read of it fails on and
   * a command asks of what is attached as `fstat` answers.
   */
  readonly directory: DirectoryInput | null

  /** `source` is what the descriptor reads, or the line buffer of the
   * descriptor it duplicates, whose live pipe `pipe` names; one built over
   * a `PipeStream` takes that stream's. `seekable` says it reads a file;
   * `fstat` answers the stat of the file a redirect opened, asked only by a
   * command that wants it (`wc < file` sizes its output by it, `stat -`
   * reports it), as one asks `fstat`; `directory` is the directory it
   * opened, which one built over a `DirectoryInput` takes; `path` is the
   * file a redirect opened, its links resolved, which descriptor 0's own
   * link names, null for anything else. */
  constructor(
    source: ByteSource | AsyncLineIterator,
    pipe: PathSpec | null = null,
    readonly seekable = false,
    readonly fstat: FstatFn | null = null,
    directory: DirectoryInput | null = null,
    readonly path: string | null = null,
  ) {
    this.lines = source instanceof AsyncLineIterator ? source : new AsyncLineIterator(source)
    this.pipe = source instanceof PipeStream || source instanceof PipeInput ? source.path : pipe
    this.directory = source instanceof DirectoryInput ? source : directory
  }

  [Symbol.asyncIterator](): AsyncIterableIterator<Uint8Array> {
    return this
  }

  /** Another descriptor on the same open file, as `dup` makes: a read
   * through either moves the one offset. */
  dup(): SharedInput {
    return new SharedInput(
      this.lines,
      this.pipe,
      this.seekable,
      this.fstat,
      this.directory,
      this.path,
    )
  }

  async next(): Promise<IteratorResult<Uint8Array>> {
    const chunk = await this.lines.readChunk()
    if (chunk === null) return { done: true, value: undefined }
    return { done: false, value: chunk }
  }

  /** Close the source for good, for a line that failed reading it. */
  discard(): Promise<void> {
    return this.lines.discard()
  }

  /**
   * Where reading stands in the regular file a redirect opened and where
   * that file ends, as lseek and fstat tell GNU's tail and wc; null for
   * input that is no such file, or whose length its store does not vouch
   * for (`OpenedStat.size`): a pipe, a device, a file of no known length.
   * Mirrors Python's remaining.
   */
  async remaining(): Promise<readonly [number, number] | null> {
    if (!this.seekable || this.path === null) return null
    const opened = this.fstat as Partial<OpenedStat> | null
    if (opened?.size === undefined) return null
    const size = await opened.size()
    if (size === null) return null
    return [Math.min(this.lines.position, size), size]
  }

  /** Move the offset to `end` without reading up to it, for every
   * descriptor on this open file. Mirrors Python's seek_to. */
  seekTo(end: number): Promise<void> {
    return this.lines.seekTo(end)
  }

  /** The name the regular file a redirect opened has now, which a command
   * that reads it where it seeks reads it through (`tail < f`): the one it
   * was opened by, moved along a rename the line makes; null once the line
   * removed it or renamed another over it, and for input that is no such
   * file. Mirrors Python's named. */
  named(): string | null {
    if (this.path === null) return null
    const opened = this.fstat as Partial<OpenedStat> | null
    return opened?.named?.()?.virtual ?? null
  }
}

/**
 * The one descriptor a construct hands every command it runs. `< /dev/null`,
 * `< dir` and `<&-` stay as they are: none reads a byte, so there is no
 * position to share, and the type tells a command what is attached.
 */
export function share(stdin: ByteSource | null): ByteSource | null {
  if (
    stdin === null ||
    stdin instanceof SharedInput ||
    stdin instanceof DeviceInput ||
    stdin instanceof DirectoryInput ||
    stdin instanceof UnreadableInput
  ) {
    return stdin
  }
  return new SharedInput(stdin)
}

/**
 * The pipe a command's stdin reads, shared or not: one of a shell line, or a
 * `<( )`'s; null when it reads none. Mirrors Python's pipe_reader_of.
 */
export function pipeReaderOf(stdin: ByteSource | null): BytePipe | null {
  const given = stdin instanceof SharedInput ? stdin.lines.input : stdin
  return given instanceof PipeStream ? given.end.pipe : pipeReadBy(given)
}

/**
 * The line reader `read`, `mapfile` and `select` take input from: a
 * shared descriptor's own, so what they leave the next command reads,
 * else one over `stdin` alone.
 */
export function lineBuffer(stdin: ByteSource): AsyncLineIterator {
  return stdin instanceof SharedInput ? stdin.lines : new AsyncLineIterator(stdin)
}

/** How many bytes a UTF-8 character with this first byte takes, 1 for a byte
 * no character starts with. */
export function leadWidth(lead: number): number {
  if (lead < 0xc2 || lead >= 0xf5) return 1
  return lead < 0xe0 ? 2 : lead < 0xf0 ? 3 : 4
}

/**
 * How many bytes the character at `at` in `data` spans, decoded as UTF-8.
 *
 * Always at least one and never more than what is there, so a caller
 * stepping by this never splits a character and never stalls. Bytes that
 * decode to one replacement character answer 1, which is what a
 * fatal:false TextDecoder makes of them: a stray continuation byte, a
 * lead the encoding never uses, and a sequence cut short by a byte that
 * cannot continue it.
 */
export function charWidth(data: Uint8Array, at = 0): number {
  const limit = Math.min(leadWidth(data[at] ?? 0), data.byteLength - at)
  for (let i = 1; i < limit; i++) {
    const byte = data[at + i] ?? 0
    if (byte < 0x80 || byte >= 0xc0) return i
  }
  return limit
}

/** Close unreferenced cursors once, preserving duplicate descriptors. */
export async function releaseInputs(
  inputs: SharedInput[],
  keep: SharedInput[] = [],
): Promise<void> {
  const retained = new Set(keep.map((source) => source.lines))
  for (const source of inputs) {
    if (!retained.has(source.lines)) {
      retained.add(source.lines)
      await source.lines.release()
    }
  }
}

/**
 * Keep each reader a job inherits open until the job ends, as the
 * descriptor's: a write that replaces it hands the hold on.
 */
export function holdInputs(inputs: SharedInput[]): SharedInput[] {
  const held = [...new Map(inputs.map((source) => [source.lines, source])).values()]
  for (const source of held) source.lines.holders += 1
  return held
}

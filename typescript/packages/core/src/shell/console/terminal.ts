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

import { LineEnded, PipeClosed } from '../../io/errors.ts'
import type { BytePipe } from '../../io/pipe.ts'
import { concat } from '../../stdlib/bytes.ts'
import { keptOutputBytes } from '../../observe/observer.ts'
import { checkMemory, memoryRoom } from '../../io/memory.ts'
import { JobConsole, type Outside } from './job_console.ts'
import { Channel, type OwnedStream, type StreamOwner } from './types.ts'

/**
 * `pieces` in one array: the piece itself when no other holds anything, so a
 * big output is not copied again. Mirrors Python's `_joined`.
 */
export function joined(pieces: readonly Uint8Array[]): Uint8Array {
  const held = pieces.filter((piece) => piece.byteLength > 0)
  const [only] = held
  return held.length === 1 && only !== undefined ? only : concat(held)
}

/**
 * A shell's screen: what its lines and its background jobs wrote, in the
 * order it arrived, until a line takes it.
 *
 * A line writes here through the sink it runs with, a background job
 * through `jobs`, the line's own `JobOutput`. A job that writes while no
 * line runs waits here for the next one, as bash's job prints to the
 * terminal whenever it likes. With a reader attached (a caller streaming
 * the line), every chunk goes straight on to it; what it keeps must fit in
 * what the workspace's `max_memory` has left. A session has one (`tty`),
 * shared by every fork of it. `outside` is for a capture (`Capture`).
 */
export class Terminal extends JobConsole {
  chunks: [Channel, Uint8Array, boolean][] = []
  held = 0
  reader: JobConsole | null = null
  readonly jobs: JobOutput
  ended = 0
  attaching: Promise<void> | null = null
  private attached: () => void = () => undefined
  private prefix = new Uint8Array()
  private prefixSize = 0
  private errPrefix = new Uint8Array()
  private errPrefixSize = 0
  // What the line's record takes of each stream: its history's start,
  // and its span's when that is longer.
  private kept = 0
  // The chunks at the head of `chunks` the line's history entries took,
  // and the bytes of each channel they took in all.
  private taken = 0
  private marked: [number, number] = [0, 0]

  constructor(outside: Outside | null = null) {
    super()
    this.outside = outside
    this.jobs = new JobOutput(new JobSide(this))
  }

  /** A bounded prefix of stdout handed to the current line's reader. */
  get stdoutPrefix(): Uint8Array {
    return this.prefix.subarray(0, this.prefixSize)
  }

  /** A bounded prefix of stderr handed to the current line's reader. */
  get stderrPrefix(): Uint8Array {
    return this.errPrefix.subarray(0, this.errPrefixSize)
  }

  private remember(channel: Channel, data: Uint8Array): void {
    const stdout = channel === Channel.STDOUT
    const size = stdout ? this.prefixSize : this.errPrefixSize
    const part = data.subarray(0, this.kept - size)
    if (part.byteLength === 0) return
    let prefix = stdout ? this.prefix : this.errPrefix
    // Grown as output arrives, doubling up to `kept`, so a line that
    // writes little reserves little.
    if (size + part.byteLength > prefix.byteLength) {
      const grown = new Uint8Array(
        Math.min(this.kept, Math.max(size + part.byteLength, prefix.byteLength * 2)),
      )
      grown.set(prefix.subarray(0, size))
      prefix = grown
    }
    prefix.set(part, size)
    if (stdout) {
      this.prefix = prefix
      this.prefixSize = size + part.byteLength
    } else {
      this.errPrefix = prefix
      this.errPrefixSize = size + part.byteLength
    }
  }

  override pipeFor(channel: Channel): BytePipe | null {
    return this.reader?.pipeFor(channel) ?? null
  }

  override unread(channel: Channel): boolean {
    return this.reader?.unread(channel) === true
  }

  /** Take what the line wrote. */
  override async emit(channel: Channel, data: Uint8Array): Promise<void> {
    await this.put(channel, data, false)
  }

  /**
   * Pass a chunk to the reader, or keep it for the line; while a reader
   * takes what waited (`attach`), keep it and wait. What was handed back to
   * an attached reader (`handOver`) goes to it first. `job` says a job wrote it.
   * Throws `LineEnded` when the line ends, its reader with it, beneath the write.
   */
  async put(channel: Channel, data: Uint8Array, job: boolean): Promise<void> {
    if (data.byteLength === 0) return
    const reader = this.reader
    if (reader !== null && this.chunks.length === 0) {
      this.remember(channel, data)
      const ended = this.ended
      try {
        await reader.emit(channel, data)
      } catch (err) {
        if (!(err instanceof PipeClosed) || this.ended === ended) throw err
        throw new LineEnded(err.written)
      }
      return
    }
    checkMemory(this.held + data.byteLength)
    this.chunks.push([channel, data, job])
    this.held += data.byteLength
    if (reader !== null) {
      this.reader = null
      await this.pass(reader)
    } else if (this.attaching !== null) await this.attaching
  }

  /**
   * Start a line, handing a streaming caller (`reader`) what waited for it.
   *
   * The reader takes the chunks one at a time and becomes the line's only
   * once none is left. A job that writes meanwhile lands behind what waited
   * and waits until the reader is attached, so each writer adds at most one
   * chunk and a noisy job cannot hold the line back; a line ended before
   * that never attaches the reader.
   */
  async attach(reader: JobConsole | null): Promise<void> {
    this.kept = reader === null ? 0 : keptOutputBytes()
    this.prefix = new Uint8Array()
    this.prefixSize = 0
    this.errPrefix = new Uint8Array()
    this.errPrefixSize = 0
    this.taken = 0
    this.marked = [0, 0]
    if (reader === null) {
      this.reader = null
      return
    }
    await this.pass(reader)
  }

  /** Hand `reader` what waits, one chunk at a time, and make it the line's once none is left. */
  private async pass(reader: JobConsole): Promise<void> {
    const ended = this.ended
    let attached: () => void = () => undefined
    const attaching = new Promise<void>((resolve) => {
      attached = resolve
    })
    this.attaching = attaching
    this.attached = attached
    try {
      let chunk = this.chunks.shift()
      while (chunk !== undefined) {
        this.held -= chunk[1].byteLength
        this.taken = Math.max(0, this.taken - 1)
        this.remember(chunk[0], chunk[1])
        await reader.emit(chunk[0], chunk[1])
        if (this.ended !== ended) return
        chunk = this.chunks.shift()
      }
      this.reader = reader
    } finally {
      if (this.attaching === attaching) this.attaching = null
      attached()
    }
  }

  /**
   * Once its last line has ended, give `to` what is left here, ahead of what
   * reached it meanwhile, and send there what jobs write from now on. A
   * reader attached to `to` takes it before anything written after.
   */
  handOver(to: Terminal): void {
    to.chunks = [...this.chunks, ...to.chunks]
    to.held += this.held
    this.chunks = []
    this.held = 0
    this.kept = keptOutputBytes()
    this.prefix = new Uint8Array()
    this.prefixSize = 0
    this.errPrefix = new Uint8Array()
    this.errPrefixSize = 0
    this.reader = to.jobs
  }

  /** Whether draining now would mix background output into stdout. */
  get hasJobStdout(): boolean {
    return this.chunks.some(([c, , job]) => job && c === Channel.STDOUT)
  }

  /**
   * Keep a line of the host's own on stderr, after what the line wrote, unless
   * `max_memory` has no room left for it.
   */
  note(text: string): void {
    const data = new TextEncoder().encode(`${text}\n`)
    const room = memoryRoom()
    if (room !== null && this.held + data.byteLength > room) return
    this.chunks.push([Channel.STDERR, data, false])
    this.held += data.byteLength
  }

  /** What reached the terminal so far, taken out to be bounded and put back. */
  drain(): [Uint8Array, Uint8Array] {
    const chunks = this.chunks
    this.chunks = []
    this.held = 0
    this.taken = 0
    const out = joined(chunks.filter(([c]) => c === Channel.STDOUT).map(([, data]) => data))
    const err = joined(chunks.filter(([c]) => c === Channel.STDERR).map(([, data]) => data))
    return [out, err]
  }

  /**
   * What reached the terminal for one history entry of the line, since the
   * entry before it: a line bash's reader reads as several commands
   * records each with what it wrote. With a reader attached, what it was
   * handed, its prefix starting again for the next.
   */
  entry(): [Uint8Array, Uint8Array] {
    if (this.reader !== null) {
      const shown: [Uint8Array, Uint8Array] = [this.stdoutPrefix.slice(), this.stderrPrefix.slice()]
      this.prefixSize = 0
      this.errPrefixSize = 0
      return shown
    }
    const fresh = this.chunks.slice(this.taken)
    this.taken = this.chunks.length
    const out = concat(fresh.filter(([c]) => c === Channel.STDOUT).map(([, data]) => data))
    const err = concat(fresh.filter(([c]) => c === Channel.STDERR).map(([, data]) => data))
    this.marked = [this.marked[0] + out.byteLength, this.marked[1] + err.byteLength]
    return [out, err]
  }

  /**
   * Return drained output ahead of whatever arrived meanwhile, what the
   * line's history entries took of it first.
   */
  putBack(out: Uint8Array, err: Uint8Array): void {
    const from = Math.min(this.marked[0], out.byteLength)
    const fromErr = Math.min(this.marked[1], err.byteLength)
    const taken: [Channel, Uint8Array, boolean][] = [
      [Channel.STDOUT, out.subarray(0, from), false],
      [Channel.STDERR, err.subarray(0, fromErr), false],
    ]
    const rest: [Channel, Uint8Array, boolean][] = [
      [Channel.STDOUT, out.subarray(from), false],
      [Channel.STDERR, err.subarray(fromErr), false],
    ]
    const returned = [...taken, ...rest].filter(([, data]) => data.byteLength > 0)
    this.chunks = [...returned, ...this.chunks]
    this.held += out.byteLength + err.byteLength
    this.taken = taken.filter(([, data]) => data.byteLength > 0).length
    this.marked = [from, fromErr]
  }

  /** End a line: its stdout and stderr, jobs' output among them. */
  take(): [Uint8Array, Uint8Array] {
    this.end()
    return this.drain()
  }

  /** End an abandoned line: what it wrote goes, its jobs' stays. */
  dropLine(): void {
    this.chunks = this.chunks.filter(([, , job]) => job)
    this.held = this.chunks.reduce((size, [, data]) => size + data.byteLength, 0)
    this.end()
  }

  /** Detach the line's reader and let go the writers waiting on its attach. */
  private end(): void {
    this.reader = null
    this.prefix = new Uint8Array()
    this.prefixSize = 0
    this.errPrefix = new Uint8Array()
    this.errPrefixSize = 0
    this.taken = 0
    this.marked = [0, 0]
    this.ended += 1
    this.attaching = null
    this.attached()
  }
}

/**
 * What a command substitution writes, kept for its value.
 *
 * A value that goes whole into a variable may hold `limit` bytes, null for no
 * limit. Past them the variable would refuse it, so nothing more is kept: `full`
 * ends the substitution, as bash's ends once bash fails to allocate its value,
 * and what writes on finds its reader gone. `outside` is the streams the
 * substitution's shell was handed from around it, and where they go on.
 * `errors` writes to its shell's own stderr, which is its too; null keeps what
 * it says for its shell to write.
 */
export class Capture extends Terminal {
  /** Whether the value passed `limit`. */
  over = false
  // The value so far: the output less its NUL bytes and the newlines it ends
  // in, which count once anything follows them.
  private size = 0
  private newlines = 0
  // What went to `errors`, which its shell keeps as this keeps the rest.
  private said = 0

  constructor(
    readonly limit: number | null = null,
    private readonly full: () => void = () => undefined,
    outside: Outside | null = null,
    private readonly errors: ((data: Uint8Array) => Promise<void>) | null = null,
  ) {
    super(outside)
  }

  override async put(channel: Channel, data: Uint8Array, job: boolean): Promise<void> {
    if (channel === Channel.STDOUT && this.limit !== null) {
      if (!this.over && this.grown(data) > this.limit) {
        this.over = true
        this.chunks = this.chunks.filter(([c]) => c !== Channel.STDOUT)
        this.held = this.chunks.reduce((size, [, kept]) => size + kept.byteLength, 0)
        this.full()
      }
      if (this.over) throw new PipeClosed()
    }
    checkMemory(this.held + this.said + data.byteLength)
    if (channel === Channel.STDERR && this.errors !== null) {
      this.said += data.byteLength
      await this.errors(data)
    } else await super.put(channel, data, job)
  }

  /** The value's size with `data` at its end. */
  private grown(data: Uint8Array): number {
    let end = data.byteLength
    let newlines = 0
    for (; end > 0; end -= 1) {
      const byte = data[end - 1]
      if (byte === 0x0a /* \n */) newlines += 1
      else if (byte !== 0) break
    }
    if (end > 0) {
      this.size += this.newlines + end
      for (let at = data.indexOf(0); at !== -1 && at < end; at = data.indexOf(0, at + 1))
        this.size -= 1
      this.newlines = 0
    }
    this.newlines += newlines
    return this.size
  }
}

/** Where the background jobs write on a terminal. */
export class JobSide extends JobConsole {
  constructor(readonly terminal: Terminal) {
    super()
    this.outside = terminal.outside
  }

  /** Take what a job wrote. */
  override async emit(channel: Channel, data: Uint8Array): Promise<void> {
    await this.terminal.put(channel, data, true)
  }
}

/**
 * Where the background jobs one shell (a line, a subshell, a job, a
 * substitution, a pipe stage) starts write.
 *
 * Into the statement that shell is running, among what the statement
 * writes, so the two keep the order they were written in; when it runs
 * none (between statements, or once it has ended), on to where the shell
 * itself writes (`target`). A session's `jobOutput` is null in a typed
 * line, whose jobs write through its terminal's `jobs`.
 */
export class JobOutput extends JobConsole {
  recorder: JobConsole | null = null
  private readonly taken: JobConsole[] = []
  private tail: Promise<void> | null = null
  private turns = 0

  /**
   * `own` is the terminal of a forked shell. Its streams (`exec 3>&1`) are the
   * ones the shell was given, so past the shell they are its stdout and
   * stderr.
   */
  constructor(
    public target: JobConsole,
    public own: StreamOwner | null = null,
  ) {
    super()
  }

  /**
   * Keep what jobs write from now behind `after`, in the order they write:
   * a statement that stops recording them still lands what it recorded
   * first. Mirrors Python's hold_until.
   */
  holdUntil(after: Promise<void>): void {
    void this.turn(() => after)
  }

  /** Run `write` once every write queued before it has run. */
  private turn(write: () => Promise<void>): Promise<void> {
    const before = this.tail ?? Promise.resolve()
    this.turns += 1
    const done = before.then(write)
    this.tail = done.then(
      () => {
        this.turned()
      },
      () => {
        this.turned()
      },
    )
    return done
  }

  private turned(): void {
    this.turns -= 1
    if (this.turns === 0) this.tail = null
  }

  /**
   * Send what jobs write into `recorder` until the returned call puts back
   * what was there before. That call also ends every recording begun
   * inside this one: a run its caller abandoned (timeout's) can end after
   * the caller has, and then has nothing left to put back.
   */
  record(recorder: JobConsole): () => void {
    const held = this.recorder
    const depth = this.taken.push(recorder) - 1
    this.recorder = recorder
    return () => {
      if (this.taken[depth] !== recorder) return
      this.taken.length = depth
      this.recorder = held
    }
  }

  /** Write what a job wrote where it belongs now, behind what is held. */
  override async emit(channel: Channel, data: Uint8Array): Promise<void> {
    if (this.tail === null) await (this.recorder ?? this.target).emit(channel, data)
    else await this.turn(() => (this.recorder ?? this.target).emit(channel, data))
  }

  /** Write what a job wrote to a stream a level owns, keeping the stream. */
  override async emitTo(stream: OwnedStream, data: Uint8Array): Promise<void> {
    if (this.tail === null) await this.send(stream, data)
    else await this.turn(() => this.send(stream, data))
  }

  private async send(stream: OwnedStream, data: Uint8Array): Promise<void> {
    if (this.recorder === null && stream.owner === this.own)
      await this.target.emit(stream.channel, data)
    else await (this.recorder ?? this.target).emitTo(stream, data)
  }

  /**
   * Which of the writes of the shell this leads to (`target`), or the
   * streams above it, a job's streams reach: a shell passes them on, its
   * own (`own`) on their channel, a redirect (`JobRoute`) through its
   * descriptors.
   */
  passes(streams: ReadonlySet<Channel | OwnedStream>): Set<Channel | OwnedStream> {
    return new Set(
      [...streams].map((stream) =>
        typeof stream !== 'string' && stream.owner === this.own ? stream.channel : stream,
      ),
    )
  }
}

/**
 * A job's output, kept in its own console and copied to where the shell
 * that started it writes.
 */
export class Tee extends JobConsole {
  constructor(
    readonly console: JobConsole,
    readonly copy: JobConsole,
  ) {
    super()
  }

  /** Write to both. */
  override async emit(channel: Channel, data: Uint8Array): Promise<void> {
    await this.console.emit(channel, data)
    await this.copy.emit(channel, data)
  }

  /** Write to both, the copy keeping the stream. */
  override async emitTo(stream: OwnedStream, data: Uint8Array): Promise<void> {
    await this.console.emit(stream.channel, data)
    await this.copy.emitTo(stream, data)
  }
}

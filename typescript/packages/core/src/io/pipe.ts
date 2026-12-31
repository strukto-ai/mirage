import { asyncContextIsolatesTasks, createAsyncContext } from '../stdlib/contextvars.ts'
import { concat } from '../stdlib/bytes.ts'
import { SEALED } from './cooperative.ts'
import { PipeClosed } from './errors.ts'
import { runFirst } from './yield_budget.ts'
import { PIPE_CAPACITY, CHUNK_SIZE } from './constants.ts'
import { abortable, makeAbortError } from '../stdlib/asyncio.ts'

const READER_TURNS = 16

/** One reader and bounded asynchronous writes. Closing either endpoint wakes writers. */
export class BytePipe {
  /**
   * Commands read here in turn, through something that outlasts each of them
   * and calls `checkReader` and `noteReader` for them (an `AsyncLineIterator`,
   * a `<( )`).
   */
  shared = false
  /** The pipe the pipeline's stage reading here writes. */
  feeds: BytePipe | null = null
  /** That stage is the pipeline's last. */
  readLast = false
  /** Only the shell reads here, to pass it on. */
  passedOn = false
  /** The command reading here goes on once nobody reads what it writes (`tee -p`), which `asking` cannot see in a browser. */
  readsOn = false
  /** The pipe it passes it on to, if any. */
  onward: BytePipe | null = null
  /** Resolves once what the pipes that feed this one hold counts as written by the time the reader left. */
  settled: Promise<void> = Promise.resolve()
  /**
   * The pipes the writer may read: its stdin, the `<( )` files of the command
   * writing now and those open where the pipe was made.
   */
  readonly feeders: BytePipe[] = []
  /** The writer reads an input that is no pipe of a shell line, which may wait on anything. */
  fedUnsteadily = false
  /** The active reader committed to consuming stdin. */
  drainsToEof = false
  /** Space left while accounting for writes after reader exit, otherwise null. */
  runOnRoom: number | null = null
  // Whether nobody reads any more what the reader hands on, for a pipe that
  // relays a command's output: its writer is refused then, as one writing
  // there itself is.
  unread: (() => boolean) | null = null

  /** Stop a copy that cannot fit after its reader has left. Mirrors Python's check_remaining. */
  checkRemaining(remaining: number): void {
    if (this.runOnRoom !== null && remaining > this.runOnRoom) throw new PipeClosed()
  }

  /**
   * @param capacity The most bytes held before a write waits.
   * @param polled The two ends sit in different requests on an edge runtime,
   * where a wake from one request would run the waiter inside it, so a waiter
   * looks for a change on its own timer instead, every 10 ms.
   * @param gate Awaited before each write and read, to hold a paused job.
   * @param shell A pipe between two commands of a shell line, whose writer
   * may go on once its reader left (`runsOn`).
   */
  constructor(
    readonly capacity = PIPE_CAPACITY,
    private readonly polled = false,
    private readonly gate: (() => Promise<void> | null) | null = null,
    private readonly shell = false,
  ) {
    if (!Number.isSafeInteger(capacity) || capacity < CHUNK_SIZE)
      throw new Error('pipe capacity must be an integer from 16384 to 9007199254740991')
  }
  private reader: Writer | null = null
  private started = false
  private paced = 0
  private begun = 0
  private writing = 0
  private begunByThen: number | null = null
  private later: number | null = null
  private chunks: Uint8Array[] = []
  private bytes = 0
  private ended = false
  private readerClosed = false
  private left = false
  private reading = false
  private waiting = false
  private delivered = 0
  private given = 0
  private accepted = 0
  private failure: Error | undefined
  private wake: (() => void)[] = []

  get bufferedBytes(): number {
    return this.bytes
  }

  get closedReader(): boolean {
    if (!this.readerClosed && this.unread?.() === true) this.closeReader()
    return this.readerClosed
  }

  /**
   * The pipes that feed this one, directly or through others, each once:
   * nested pipelines share theirs. Mirrors Python's _upstream.
   */
  private upstream(): Set<BytePipe> {
    const seen = new Set(this.feeders)
    for (const pipe of seen) for (const feeder of pipe.feeders) seen.add(feeder)
    return seen
  }

  /**
   * Note a command starting to write here, `steady` when its output waits on
   * nothing but storage and its input (`OutputStream.steady`). `relayed` is
   * the pipe it passes on, whose writer it waits on instead. A write between
   * two of them (a loop's builtins, a job) counts as several new ones'.
   * Mirrors Python's begin_writer.
   */
  beginWriter(steady: boolean, relayed: BytePipe | null = null): void {
    this.begun += 1
    this.writing += 1
    if (relayed !== null) {
      this.feeders.push(relayed)
      relayed.onward = this
    } else if (!steady) this.paced += 1
  }

  /** Note that a command, begun with the same arguments, has written all it will. Mirrors Python's end_writer. */
  endWriter(steady: boolean, relayed: BytePipe | null = null): void {
    this.writing -= 1
    if (relayed !== null) this.feeders.splice(this.feeders.indexOf(relayed), 1)
    else if (!steady) this.paced -= 1
  }

  /**
   * Whether a steady command goes on writing here once the reader left
   * (`runOn`): on a shell's pipe, unless what it reads may wait on a program,
   * the network or an input that is no pipe. Mirrors Python's runs_on, but
   * for a host that cannot tell who reads a shared pipe (`asking`), where the
   * writer ends with its reader.
   */
  runsOn(): boolean {
    if (!this.shell || this.fedUnsteadily) return false
    if (!asyncContextIsolatesTasks && this.feeders.some((feeder) => feeder.shared)) return false
    for (const pipe of this.upstream()) if (pipe.paced > 0 || pipe.fedUnsteadily) return false
    return true
  }

  /**
   * Let the command writing here go on though its reader left, as a writer
   * process does into a kernel pipe's buffer. What was written by then was on
   * its way to it, so it ends with a broken pipe only once it passes the room
   * the buffer had, or was handed what came later (`handedLater`): at its next
   * write (`takeRoom`), or when it reads on without one (`checkReader`).
   * `ahead` is the bytes its reader was handed last, which count as unread.
   * Mirrors Python's run_on.
   */
  runOn(ahead: number): void {
    this.runOnRoom = this.capacity
    this.takeRoom(ahead)
  }

  /** Count `size` bytes written once the reader left against the room the buffer had, or refuse them. Mirrors Python's take_room. */
  takeRoom(size: number): void {
    this.checkRemaining(size)
    if (size > 0 && this.feeders.some((feeder) => feeder.handedLater())) throw new PipeClosed()
    if (this.runOnRoom !== null) this.runOnRoom -= size
  }

  /** End `runOn`, leaving what is left of its input to the next command. Mirrors Python's stop_run_on. */
  stopRunOn(): void {
    this.runOnRoom = null
  }

  /**
   * Note that the reader left: what the commands begun by now write into the
   * pipes that feed this one is told from what comes later. So is what they
   * write without waiting, for one turn from here while one of them is open:
   * processes would have written it before a reader could leave. A pipe
   * passed on loses its reader with the one it goes on to, which told them
   * first. Mirrors Python's _leave.
   */
  private leave(): void {
    if (this.left) return
    this.left = true
    if (this.ended || this.onward?.left === true) return
    this.settle()
    if ([...this.upstream()].every((pipe) => pipe.ended)) return
    this.settled = runFirst().then(() => {
      this.settle()
    })
  }

  /**
   * Count what has been written by now into the pipes that feed this one as
   * written by the time the reader left. Mirrors Python's settle.
   */
  private settle(): void {
    for (const pipe of this.upstream()) {
      pipe.begunByThen = pipe.begun
      pipe.later = null
      pipe.notify()
    }
  }

  /** Whether the reader was handed bytes that came after a reader further down the line left. Mirrors Python's handed_later. */
  handedLater(): boolean {
    return this.later !== null && this.given > this.later
  }

  /**
   * The command that asks, which reads here. A host whose tasks share one
   * context (a browser) knows it only where a stage's one command reads.
   */
  private asking(): Writer | null {
    if (asyncContextIsolatesTasks) return WRITER.getStore() ?? null
    const writes = this.shared || this.readsOn ? null : (this.onward ?? this.feeds)
    if (writes === null) return null
    return this.reader?.pipe === writes ? this.reader : { pipe: writes }
  }

  /**
   * Whether the command that asks, which reads here, goes on past its own
   * reader (`runOn`) and was handed bytes that came after it, so its next
   * write is refused. Mirrors Python's reader_ends.
   */
  readerEnds(): boolean {
    const room = this.asking()?.pipe?.runOnRoom ?? null
    return room !== null && this.handedLater()
  }

  /**
   * End the command that comes back to read here if it has come to its end
   * (`readerEnds`) without a write. Mirrors Python's check_reader.
   */
  checkReader(): void {
    if (this.readerEnds()) throw new PipeClosed()
  }

  /**
   * Note the command that takes what comes here next (`writesTo`), which may
   * have to wait for it. One that writes for nobody (`unheard`) tells whoever
   * waits for a job on a pipe up the line, too. Mirrors Python's note_reader.
   */
  noteReader(): void {
    const reader = this.asking()
    if (reader === this.reader) return
    this.reader = reader
    if (!this.unheard()) return
    this.notify()
    for (const pipe of this.upstream()) pipe.notify()
  }

  /** Whether whoever reads here waits for more to come. Mirrors Python's _idle. */
  private idle(): boolean {
    return this.waiting && this.chunks.length === 0
  }

  /**
   * Whether the command reading here writes for nobody: the reader of its
   * pipe, or one further down the line, left. Mirrors Python's _unheard.
   */
  private unheard(): boolean {
    const seen = new Set<BytePipe>()
    let pipe = this.reader?.pipe ?? null
    while (pipe !== null && !seen.has(pipe)) {
      if (pipe.left || pipe.closedReader) return true
      seen.add(pipe)
      pipe = pipe.reader?.pipe ?? null
    }
    return false
  }

  private notify(): void {
    for (const resolve of this.wake.splice(0)) resolve()
  }

  private changed(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted()
    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const changed = (): void => {
        signal?.removeEventListener('abort', aborted)
        resolve()
      }
      const aborted = (): void => {
        clearTimeout(timer)
        this.wake = this.wake.filter((wake) => wake !== changed)
        signal?.removeEventListener('abort', aborted)
        reject(makeAbortError(signal))
      }
      if (this.polled) timer = setTimeout(changed, 10)
      else this.wake.push(changed)
      signal?.addEventListener('abort', aborted, { once: true })
    })
  }

  /** This pipe and those down the line, up to one whose reader left. Mirrors Python's _downstream. */
  private downstream(): BytePipe[] {
    const line: BytePipe[] = [this]
    for (const pipe of line) {
      const next = pipe.left || pipe.closedReader ? null : (pipe.onward ?? pipe.feeds)
      if (next !== null) line.push(next)
    }
    return line
  }

  /** Whether every reader down the line waits for more to come, or left. Mirrors Python's _calm. */
  private calm(): boolean {
    return this.downstream().every((pipe) => pipe.left || pipe.readerClosed || pipe.idle())
  }

  /**
   * Let the readers down the line go first as a program that writes here
   * starts: a process takes longer to start than they take to read what was
   * written by then, and to leave, which closes their pipe. They start
   * themselves while the first program does, so it gives them one turn only,
   * unless the pipeline's last command reads here. The shell alone passing it
   * on to no pipe leaves nobody to wait for. `signal` stops the program.
   * Mirrors Python's readers_first.
   */
  async readersFirst(signal?: AbortSignal): Promise<void> {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    let read: BytePipe = this
    while (read.passedOn) {
      if (read.onward === null) return
      read = read.onward
    }
    const starting = !read.started && !read.readLast
    read.started = true
    for (let turns = starting ? 1 : READER_TURNS; turns > 0 && !this.calm(); turns--)
      await abortable(runFirst(), signal)
    // A stage still busy with what it was handed writes it in time, so the pipe
    // it writes closes here only once it waits for more.
    let busy = false
    for (const pipe of this.downstream()) {
      if (pipe.left && !busy) pipe.closeReader()
      busy = !pipe.idle()
    }
  }

  /** Accept bytes in bounded chunks, waiting for available capacity. */
  async write(data: Uint8Array, signal?: AbortSignal): Promise<void> {
    const held = this.gate?.() ?? null
    if (held !== null) await held
    if (this.writing === 0) this.begun += 2
    for (let start = 0; start < data.byteLength; start += CHUNK_SIZE) {
      signal?.throwIfAborted()
      if (this.closedReader) throw new PipeClosed(start)
      const length = Math.min(CHUNK_SIZE, data.byteLength - start)
      while (this.bytes + length > this.capacity && !this.readerClosed && !this.ended)
        await this.changed(signal)
      if (signal?.aborted === true) throw makeAbortError(signal)
      if (this.readerClosed || this.ended) throw new PipeClosed(start)
      const piece = data.subarray(start, start + length)
      const lent = SEALED.has(data.buffer) && data.buffer.byteLength <= 2 * this.capacity
      const chunk = lent ? piece : new Uint8Array(piece)
      if (
        this.later === null &&
        this.begunByThen !== null &&
        (this.begun > this.begunByThen || this.feeders.some((feeder) => feeder.handedLater()))
      )
        this.later = this.delivered
      this.chunks.push(chunk)
      this.bytes += length
      this.delivered += 1
      this.notify()
    }
  }

  private merged(taken: Uint8Array[]): Uint8Array {
    const [first, ...rest] = taken
    if (first === undefined) return new Uint8Array()
    if (rest.length === 0) return first
    let end = first.byteOffset + first.byteLength
    for (const chunk of rest) {
      if (chunk.buffer !== first.buffer || chunk.byteOffset !== end) return concat(taken)
      end += chunk.byteLength
    }
    return new Uint8Array(first.buffer, first.byteOffset, end - first.byteOffset)
  }

  /** Wait until the reader consumes accepted writes or closes. */
  async drain(): Promise<void> {
    while (this.accepted < this.delivered && !this.readerClosed) await this.changed()
  }

  /** Wait until the reader has been handed every accepted write, or closes: unlike `drain`, not until it comes back for more. */
  async handed(): Promise<void> {
    while (this.given < this.delivered && !this.readerClosed) await this.changed()
  }

  /** Close the writer, preserving buffered bytes and a late failure. */
  end(error?: unknown): void {
    if (this.ended) return
    if (error !== undefined)
      this.failure =
        error instanceof Error ? error : new Error('Pipeline producer failed', { cause: error })
    this.ended = true
    this.notify()
  }

  closeReader(): void {
    this.leave()
    this.readerClosed = true
    this.chunks = []
    this.bytes = 0
    this.notify()
  }

  /**
   * Match a kernel pipe: an unblocked writer may finish its current burst,
   * also one that gave its turn up for time alone, which a timer runs before.
   * The reader has left from here on, though, whatever that writer reads.
   */
  release(): void {
    this.leave()
    setTimeout(() => {
      if (this.ended) this.closeReader()
      else
        void runFirst().then(() => {
          this.closeReader()
        })
    }, 0)
  }

  /** Wait until the reader first asks for bytes or closes. */
  async asked(): Promise<void> {
    while (!this.reading && !this.readerClosed) await this.changed()
  }

  /**
   * Wait until nobody waits for a job left to write here: the reader closes,
   * or waits for more only to write it for nobody (`unheard`), and the job was
   * started beside more than one command that wrote. It may never end, nor
   * write, and a single command's reader waits as for any input. Mirrors
   * Python's reader_gone.
   */
  async readerGone(): Promise<void> {
    while (!this.readerClosed && !(this.begun > 1 && this.idle() && this.unheard()))
      await this.changed()
  }

  /**
   * Read once; abandoning the iterator closes its endpoint. Each read is one
   * chunk as written, unless `joined`: then it takes everything buffered, as
   * a kernel pipe's read does, for a reader that keeps no write boundaries,
   * which behind a writer that filled the pipe wakes once for the lot rather
   * than once per chunk. Chunks side by side in one buffer (a sealed write)
   * pass as one view of it; others are copied together.
   */
  stream(joined = false): AsyncGenerator<Uint8Array> {
    const reader = this.read(joined)
    const abandon = reader.return.bind(reader)
    // A read still waiting for bytes ends now: the generator would finish
    // only when the next chunk came, which may be never.
    reader.return = (value) => {
      if (this.waiting) this.closeReader()
      return abandon(value)
    }
    return reader
  }

  private async *read(joined: boolean): AsyncGenerator<Uint8Array> {
    if (this.reading) throw new Error('byte pipe already has a reader')
    this.reading = true
    this.notify()
    try {
      if (!this.shared) this.noteReader()
      while (!this.readerClosed) {
        // What came after a reader further down left is never joined to what
        // came before.
        const before = this.later === null ? 0 : this.later - this.given
        const count = !joined ? 1 : before > 0 ? before : this.chunks.length
        const taken = this.chunks.splice(0, count)
        if (taken.length > 0) {
          for (const chunk of taken) this.bytes -= chunk.byteLength
          this.notify()
          const held = this.gate?.() ?? null
          if (held !== null) await held
          this.given += taken.length
          this.notify()
          yield this.merged(taken)
          this.accepted += taken.length
          this.notify()
          if (!this.shared) {
            this.checkReader()
            this.noteReader()
          }
        } else if (this.ended) {
          if (this.failure !== undefined) throw this.failure
          return
        } else {
          this.waiting = true
          await this.changed()
          this.waiting = false
        }
      }
    } finally {
      this.release()
    }
  }
}

/** A command whose output is pulled into a pipe (`writesTo`). Mirrors Python's _Writer. */
interface Writer {
  /** The pipe, null once it was pulled for the last time. */
  pipe: BytePipe | null
}

// The command whose output is pulled by what runs now.
const WRITER = createAsyncContext<Writer | null>()

/**
 * Pull a command that writes to `pipe`, which the pipes it reads meanwhile
 * know it by (`BytePipe.readerEnds`): null for a command that writes to
 * none, or goes on once nobody reads it (`tee -p`). Mirrors Python's
 * writes_to.
 */
export async function writesTo<R>(pipe: BytePipe | null, pull: () => Promise<R>): Promise<R> {
  const writer: Writer | null = pipe === null ? null : { pipe }
  try {
    return await WRITER.run(writer, pull)
  } finally {
    if (writer !== null) writer.pipe = null
  }
}

// The pipe of a shell line each stage's stream reads, by the stream.
const READERS = new WeakMap<AsyncIterable<Uint8Array> | AsyncIterator<Uint8Array>, BytePipe>()

/**
 * Note the pipe of a shell line that `stream` reads: a stage's input, or what
 * passes it on (`inheritPipeReader`). Mirrors Python's reads_pipe.
 */
export function readsPipe(stream: AsyncIterable<Uint8Array>, pipe: BytePipe): void {
  READERS.set(stream, pipe)
}

/** The pipe of a shell line `stream` reads (`readsPipe`), null when it reads none. Mirrors Python's pipe_read_by. */
export function pipeReadBy(
  stream: Uint8Array | AsyncIterable<Uint8Array> | AsyncIterator<Uint8Array> | null,
): BytePipe | null {
  return stream === null || stream instanceof Uint8Array ? null : (READERS.get(stream) ?? null)
}

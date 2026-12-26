import { makeAbortError } from '../utils/abort.ts'
import { concat } from '../utils/bytes.ts'
import { CHUNK_SIZE } from './cooperative.ts'
import { PipeClosed } from './errors.ts'

export const CAPACITY = 4 * CHUNK_SIZE

/**
 * Buffers their producer never writes again, such as mirage-rs output copied
 * out of linear memory. A pipe keeps a chunk of one up to twice its capacity
 * as written, so a reader holding a few bytes never pins a much larger
 * buffer; it copies a chunk of any other buffer, in case the writer reuses it.
 */
export const SEALED = new WeakSet<ArrayBufferLike>()

/** One reader and bounded asynchronous writes. Closing either endpoint wakes writers. */
export class BytePipe {
  /**
   * The pipes the writer may read: its stdin, the `<( )` files of the command
   * writing now and those open where the pipe was made.
   */
  readonly feeders: BytePipe[] = []
  /** The writer reads an input that is no pipe of a shell line, which may wait on anything. */
  fedUnsteadily = false
  /** The writer started a job, which writes here too and may never end. */
  jobs = false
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
   * @param shell A pipe between two commands of a shell line, which a
   * steadily fed writer goes on filling once its reader left (`runsOn`), as a
   * writer process fills a kernel pipe.
   */
  constructor(
    readonly capacity = CAPACITY,
    private readonly polled = false,
    private readonly gate: (() => Promise<void> | null) | null = null,
    private readonly shell = false,
  ) {
    if (!Number.isSafeInteger(capacity) || capacity < CHUNK_SIZE)
      throw new Error('pipe capacity must be an integer from 16384 to 9007199254740991')
  }
  private steady = true
  private firstSteady = false
  private commands = 0
  private begun = 0
  private taken = 0
  private chunks: Uint8Array[] = []
  private bytes = 0
  private ended = false
  private readerClosed = false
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
   * Whether whoever reads this pipe can wait for more, as bash's reader does:
   * nothing that may never end writes here now (`beginWriter`), nor feeds what
   * does. A pipeline waits for each of its stages, and one that has written
   * nothing yet cannot tell that its reader left, so waiting for its first write
   * is free. It does not wait for a job, which can hold the pipe open for ever,
   * so beside one (`besideJob`) only the first command of each writer is waited
   * for. Mirrors Python's steadily_fed.
   */
  steadilyFed(): boolean {
    return this.fedSteadily(this.besideJob())
  }

  private fedSteadily(besideJob: boolean): boolean {
    const own = besideJob
      ? this.firstSteady
      : this.steady || (this.shell && this.delivered === this.begun)
    return (
      own && !this.fedUnsteadily && this.feeders.every((feeder) => feeder.fedSteadily(besideJob))
    )
  }

  /**
   * Whether a shell that writes here, or what it reads, has started a job
   * (`jobs`). Mirrors Python's beside_job.
   */
  private besideJob(): boolean {
    return this.jobs || this.feeders.some((feeder) => feeder.besideJob())
  }

  /**
   * Note a command starting to write here, until `endWriter`. `steady` says
   * that its output waits on no clock or program (`OutputStream.steady`).
   * Mirrors Python's begin_writer.
   */
  beginWriter(steady: boolean): void {
    this.steady = steady
    this.firstSteady = steady && this.commands === 0
    this.commands += 1
    this.begun = this.delivered
    this.taken = this.handedIn()
  }

  /** Note that the command writing here has ended. Mirrors Python's end_writer. */
  endWriter(): void {
    this.steady = true
  }

  private handedIn(): number {
    return this.feeders.reduce((total, feeder) => total + feeder.given, 0)
  }

  /**
   * Whether the writer goes on once the reader left, as a writer process does:
   * on a shell's pipe, steadily fed. The second command a writer runs, and each
   * after it, goes on only when it reads nothing (`OutputStream.eager`) or what
   * it is piped: the rest of a file nobody reads is not fetched. Mirrors
   * Python's runs_on.
   */
  runsOn(eager: boolean): boolean {
    return (
      this.shell &&
      this.steadilyFed() &&
      (this.commands === 1 || eager || this.handedIn() > this.taken)
    )
  }

  /**
   * Whether a stage that writes what this writer reads may have more to write
   * without waiting: it has not ended, and no job is about (`besideJob`).
   * Mirrors Python's fed_more_at_once.
   */
  fedMoreAtOnce(): boolean {
    return !this.besideJob() && this.feeders.some((feeder) => !feeder.ended)
  }

  /**
   * How many chunks have been written to each pipe the writer's input comes
   * through. Mirrors Python's fed_so_far.
   */
  fedSoFar(): Map<BytePipe, number> {
    const fed = new Map<BytePipe, number>()
    for (const feeder of this.feeders) {
      fed.set(feeder, feeder.delivered)
      for (const [pipe, delivered] of feeder.fedSoFar()) fed.set(pipe, delivered)
    }
    return fed
  }

  /**
   * Whether the writer has been handed what a shell that runs several commands
   * wrote after `before`, an earlier `fedSoFar`. A single command's output is
   * made as it is read here, where a process has written it by then, so that
   * never counts. Mirrors Python's fed_since.
   */
  fedSince(before: ReadonlyMap<BytePipe, number>): boolean {
    for (const [feeder, delivered] of before) {
      if (feeder.commands > 1 && feeder.given > delivered) return true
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

  /** Accept bytes in bounded chunks, waiting for available capacity. */
  async write(data: Uint8Array, signal?: AbortSignal): Promise<void> {
    const held = this.gate?.() ?? null
    if (held !== null) await held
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
    this.readerClosed = true
    this.chunks = []
    this.bytes = 0
    this.notify()
  }

  /** Match a kernel pipe: an unblocked writer may finish its current burst. */
  release(): void {
    setTimeout(() => {
      this.closeReader()
    }, 0)
  }

  /** Wait until the reader first asks for bytes or closes. */
  async asked(): Promise<void> {
    while (!this.reading && !this.readerClosed) await this.changed()
  }

  /** Wait until the reader closes. */
  async readerGone(): Promise<void> {
    while (!this.readerClosed) await this.changed()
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
      while (!this.readerClosed) {
        const taken = joined ? this.chunks.splice(0) : this.chunks.splice(0, 1)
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

import { OutputStream, closeQuietly } from './stream.ts'
import { chunks } from './cooperative.ts'
import { concat } from '../utils/bytes.ts'
import { checkMemory } from './memory.ts'
import type { ByteSource } from './types.ts'
import { SPOOL_MEMORY_LIMIT, IO_BUFFER_SIZE, CHUNK_SIZE } from './constants.ts'

export interface SpoolStore {
  write(offset: number, data: Uint8Array): Promise<void>
  read(offset: number, size: number): Promise<Uint8Array>
  close(): Promise<void>
  body?(kind: 'fetch' | 'sdk'): Promise<Blob | AsyncIterable<Uint8Array>>
}

export type SpoolFactory = () => Promise<SpoolStore>
let factory: SpoolFactory | null = null

/** Install the execution host's private scratch storage. */
export function setSpoolFactory(value: SpoolFactory | null): void {
  factory = value
}

/**
 * Retain replayable bytes, spilling through the host's scratch storage. An
 * append that fails leaves no telling which of its bytes were kept, so every
 * call after it fails too, rather than read bytes from where the append never
 * put them. Bytes count once the spool holds them, before they flush, as in
 * Python, where a cancelled append keeps the spool usable. Bytes waiting for
 * the store go at the offset they end up at, so a flush that failed writes
 * them there again rather than after what it got through. A reader that `hold`s
 * the spool keeps it open: a `close` while it is held takes effect at the last
 * `unhold`.
 */
export class ByteSpool {
  size = 0
  closed = false
  private memory: Uint8Array[] = []
  private store: SpoolStore | null = null
  private lost: { cause: unknown } | null = null
  private pendingSize = 0
  private stored = 0
  private holders = 0
  private closing = false
  private cache: Uint8Array = new Uint8Array()
  private cacheOffset = 0
  private turn: Promise<void> = Promise.resolve()

  constructor(
    readonly memoryLimit = SPOOL_MEMORY_LIMIT,
    readonly bufferSize = IO_BUFFER_SIZE,
  ) {
    if (!Number.isSafeInteger(memoryLimit) || memoryLimit < 0) {
      throw new RangeError('spool memory limit must be nonnegative')
    }
    if (!Number.isSafeInteger(bufferSize) || bufferSize <= 0) {
      throw new RangeError('spool buffer size must be positive')
    }
  }

  /** Whether every byte must stay in memory on this host. */
  get memoryOnly(): boolean {
    return this.store === null && factory === null
  }

  /** Run `fn` once every call before it has settled, as Python's lock holds them. */
  private locked<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.turn.then(fn)
    this.turn = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  append(data: Uint8Array): Promise<void> {
    return this.locked(async () => {
      this.usable()
      try {
        await this.appendNow(data)
      } catch (error) {
        this.lost = { cause: error }
        throw error
      }
    })
  }

  /** Overwrite an existing window without changing the spool length. */
  write(offset: number, data: Uint8Array): Promise<void> {
    return this.locked(async () => {
      this.usable()
      if (!Number.isSafeInteger(offset) || offset < 0 || offset + data.length > this.size)
        throw new RangeError('spool write must stay within its size')
      this.cache = new Uint8Array()
      try {
        if (this.store !== null) {
          await this.flush()
          await this.store.write(offset, data)
        } else {
          let written = 0
          while (written < data.length) {
            const position = offset + written
            const part = this.memory[Math.floor(position / CHUNK_SIZE)]
            if (part === undefined) throw new Error('spool lost a block')
            const start = position % CHUNK_SIZE
            const count = Math.min(part.length - start, data.length - written)
            part.set(data.subarray(written, written + count), start)
            written += count
          }
        }
      } catch (error) {
        this.lost = { cause: error }
        throw error
      }
    })
  }

  private usable(): void {
    if (this.closed) throw new Error('spool is closed')
    if (this.lost !== null) {
      throw Object.assign(new Error('spool lost a write', this.lost), { code: 'EIO' })
    }
  }

  private async appendNow(data: Uint8Array): Promise<void> {
    this.cache = new Uint8Array()
    // With no store to spill to, the spool holds every byte in memory, which
    // the workspace's max_memory bounds as it does any object a command builds.
    if (this.memoryOnly) checkMemory(this.size + data.length)
    if (this.store === null && this.size + data.length > this.memoryLimit && factory !== null) {
      this.store = await factory()
      for (const part of this.memory) {
        await this.store.write(this.stored, part)
        this.stored += part.length
      }
      this.memory = []
      this.pendingSize = 0
    }
    if (this.store !== null && this.pendingSize === 0 && data.length >= this.bufferSize) {
      // A full batch can go straight to scratch without staging and joining blocks.
      await this.store.write(this.stored, data)
      this.stored += data.length
      this.size += data.length
      return
    }
    let offset = 0
    while (offset < data.length) {
      const tail = this.memory.at(-1)
      if (tail !== undefined && tail.length < CHUNK_SIZE) {
        const count = Math.min(CHUNK_SIZE - tail.length, data.length - offset)
        const extended = new Uint8Array(tail.buffer, tail.byteOffset, tail.length + count)
        extended.set(data.subarray(offset, offset + count), tail.length)
        this.memory[this.memory.length - 1] = extended
        offset += count
      } else {
        const count = Math.min(CHUNK_SIZE, data.length - offset)
        const block = new Uint8Array(CHUNK_SIZE)
        block.set(data.subarray(offset, offset + count))
        this.memory.push(block.subarray(0, count))
        offset += count
      }
    }
    this.pendingSize += data.length
    this.size += data.length
    if (this.store !== null && this.pendingSize >= this.bufferSize) await this.flush()
  }

  private async flush(): Promise<void> {
    if (this.store !== null && this.pendingSize > 0) {
      await this.store.write(this.stored, concat(this.memory))
      this.stored += this.pendingSize
      this.memory = []
      this.pendingSize = 0
    }
  }

  async fill(source: ByteSource): Promise<void> {
    for await (const chunk of chunks(source)) await this.append(chunk)
  }

  async read(offset: number, size: number): Promise<Uint8Array> {
    if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(size) || offset < 0 || size < 0)
      throw new RangeError('spool window must be nonnegative')
    return this.locked(() => this.readNow(offset, size))
  }

  /**
   * Several windows' bytes, joined, read together past the cache: scattered
   * windows would each refill it.
   */
  async gather(windows: readonly (readonly [number, number])[]): Promise<Uint8Array> {
    return this.locked(async () => {
      this.usable()
      await this.flush()
      const store = this.store
      const parts = await Promise.all(
        windows.map(([offset, size]) =>
          store === null ? this.readNow(offset, size) : store.read(offset, size),
        ),
      )
      return concat(parts)
    })
  }

  private async readNow(offset: number, size: number): Promise<Uint8Array> {
    this.usable()
    if (this.store !== null) {
      await this.flush()
      if (size > CHUNK_SIZE) return this.store.read(offset, size)
      if (!(this.cacheOffset <= offset && offset + size <= this.cacheOffset + this.cache.length)) {
        const base = Math.floor(offset / IO_BUFFER_SIZE) * IO_BUFFER_SIZE
        this.cache = await this.store.read(base, Math.max(IO_BUFFER_SIZE, offset + size - base))
        this.cacheOffset = base
      }
      const start = offset - this.cacheOffset
      return this.cache.slice(start, start + size)
    }
    const result = new Uint8Array(Math.max(0, Math.min(size, this.size - offset)))
    let index = Math.floor(offset / CHUNK_SIZE)
    let start = offset - index * CHUNK_SIZE
    for (let written = 0; written < result.length; index++, start = 0) {
      const part = this.memory[index]
      if (part === undefined) break
      const count = Math.min(part.length - start, result.length - written)
      result.set(part.subarray(start, start + count), written)
      written += count
    }
    return result
  }

  /**
   * The spool's bytes from `offset`, `piece` bytes at a time: a bounded reader
   * keeps `CHUNK_SIZE`, a writer of the whole spool takes `IO_BUFFER_SIZE`,
   * one store read per step.
   */
  async *stream(offset = 0, size?: number, piece = CHUNK_SIZE): AsyncGenerator<Uint8Array> {
    const end = size === undefined ? this.size : Math.min(this.size, offset + size)
    while (offset < end) {
      const data = await this.read(offset, Math.min(piece, end - offset))
      if (data.length === 0) return
      offset += data.length
      yield data
    }
  }

  /**
   * Every byte once, then close. Each piece in memory is let go of as it is
   * handed on, so a reader that keeps them all never holds the spool's copy
   * too. Nothing else may use the spool meanwhile. Mirrors Python's drain.
   */
  async *drain(): AsyncGenerator<Uint8Array> {
    try {
      this.usable()
      if (this.store !== null) {
        yield* this.stream()
        return
      }
      this.memory.reverse()
      for (let part = this.memory.pop(); part !== undefined; part = this.memory.pop()) yield part
    } finally {
      await this.close()
    }
  }

  /**
   * Transfer the stored contents from `offset` (what comes before went out
   * already) to a reader that owns their lifetime, every write to scratch
   * storage done first, so one that fails fails here, with the spool closed.
   * Mirrors Python's output.
   */
  async output(offset = 0): Promise<ByteSource> {
    if (this.size - offset <= this.memoryLimit) {
      const data = await this.read(offset, this.size - offset)
      await this.close()
      return data
    }
    try {
      await this.locked(async () => {
        this.usable()
        await this.flush()
      })
    } catch (error) {
      await this.close()
      throw error
    }
    return new OutputStream(this.stream(offset, undefined, IO_BUFFER_SIZE), () => this.close())
  }

  body(kind: 'fetch' | 'sdk'): Promise<Uint8Array | Blob | AsyncIterable<Uint8Array>> {
    return this.locked(async () => {
      this.usable()
      await this.flush()
      if (this.store?.body !== undefined) return this.store.body(kind)
      if (this.store !== null) throw new Error('scratch storage cannot provide an upload body')
      return this.readNow(0, this.size)
    })
  }

  /** Keep the spool open until `unhold`, for a reader that took windows of it. */
  hold(): void {
    this.holders++
  }

  /** Let go of a `hold`; the last one runs a `close` it held off. */
  async unhold(): Promise<void> {
    this.holders--
    if (this.closing && this.holders === 0) await this.close()
  }

  close(): Promise<void> {
    if (this.holders > 0) {
      this.closing = true
      return Promise.resolve()
    }
    return this.locked(() => this.closeNow())
  }

  private async closeNow(): Promise<void> {
    this.closed = true
    this.memory = []
    this.cache = new Uint8Array()
    const store = this.store
    this.store = null
    if (store !== null) await store.close()
  }
}

/** The byte length of a payload held whole or in a spool. Mirrors Python's size_of. */
export function sizeOf(data: Uint8Array | ByteSpool): number {
  return data instanceof ByteSpool ? data.size : data.byteLength
}

/** `size` bytes of a payload from `start`, fewer at its end. Mirrors Python's slice_of. */
export async function sliceOf(
  data: Uint8Array | ByteSpool,
  start: number,
  size: number,
): Promise<Uint8Array> {
  return data instanceof ByteSpool ? data.read(start, size) : data.slice(start, start + size)
}

/**
 * Hold `source` in a spool: its bytes when they fit in memory, a stream that
 * owns the spool past that, null when it is empty. Mirrors Python's spooled.
 */
export async function spooled(source: ByteSource | null): Promise<ByteSource | null> {
  const store = new ByteSpool()
  try {
    await store.fill(source ?? new Uint8Array())
    if (store.size === 0) {
      await store.close()
      return null
    }
    return await store.output()
  } catch (error) {
    await store.close()
    throw error
  }
}

/**
 * `spooled` over both outputs of a run; when one fails, what the other holds
 * is closed. Mirrors Python's spooled_pair.
 */
export async function spooledPair(
  stdout: ByteSource | null,
  stderr: ByteSource | null,
): Promise<[ByteSource | null, ByteSource | null]> {
  let out: ByteSource | null
  try {
    out = await spooled(stdout)
  } catch (error) {
    await closeQuietly(stderr)
    throw error
  }
  try {
    return [out, await spooled(stderr)]
  } catch (error) {
    await closeQuietly(out)
    throw error
  }
}

/** A window of a spool, sized and sliced as the bytes it stands for. */
export class ByteSlice {
  constructor(
    readonly source: ByteSpool,
    readonly offset: number,
    readonly size: number,
  ) {}

  get byteLength(): number {
    return this.size
  }

  /** As `Uint8Array.subarray`, for the nonnegative bounds a buffer slices by. */
  subarray(start = 0, end = this.size): ByteSlice {
    const from = Math.min(start, this.size)
    return new ByteSlice(
      this.source,
      this.offset + from,
      Math.max(0, Math.min(end, this.size) - from),
    )
  }
  stream(): AsyncGenerator<Uint8Array> {
    return this.source.stream(this.offset, this.size)
  }
}

import { describe, expect, it, vi } from 'vitest'
import { SEALED } from './cooperative.ts'
import { PipeClosed } from './errors.ts'
import { BytePipe, writesTo } from './pipe.ts'
import { runFirst, turn } from './yield_budget.ts'
import { concat } from '../stdlib/bytes.ts'
import { CHUNK_SIZE, PIPE_CAPACITY } from './constants.ts'

describe('BytePipe', () => {
  it('wakes a polled reader on its own timer, never from the writer', async () => {
    vi.useFakeTimers()
    try {
      const pipe = new BytePipe(PIPE_CAPACITY, true)
      const reader = pipe.stream()
      let got: Uint8Array | undefined
      const reading = reader.next().then((next) => {
        got = next.value as Uint8Array
      })
      await pipe.write(new Uint8Array([1]))
      await vi.advanceTimersByTimeAsync(0)
      expect(got).toBeUndefined()
      await vi.advanceTimersByTimeAsync(10)
      await reading
      expect(got).toEqual(new Uint8Array([1]))
    } finally {
      vi.useRealTimers()
    }
  })

  it('stops a polled write on abort and leaves no timer', async () => {
    vi.useFakeTimers()
    try {
      const pipe = new BytePipe(CHUNK_SIZE, true)
      await pipe.write(new Uint8Array(CHUNK_SIZE))
      const abort = new AbortController()
      const writing = pipe.write(new Uint8Array(1), abort.signal)
      abort.abort()
      await expect(writing).rejects.toThrow()
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it.each(
    [CHUNK_SIZE, PIPE_CAPACITY, 262144].flatMap((capacity) =>
      [false, true].map((joined) => [capacity, joined] as const),
    ),
  )(
    'waits at capacity %i (joined %s) and preserves a large write in bounded reads',
    async (capacity, joined) => {
      const read = joined ? capacity : CHUNK_SIZE
      const pipe = new BytePipe(capacity)
      const data = new Uint8Array(capacity * 3 + 7).fill(97)
      let finished = false
      const writing = pipe.write(data).then(() => {
        finished = true
        pipe.end()
      })
      expect(pipe.bufferedBytes).toBe(capacity)
      expect(finished).toBe(false)
      const parts: Uint8Array[] = []
      for await (const part of pipe.stream(joined)) {
        expect(part.byteLength).toBeLessThanOrEqual(read)
        expect(pipe.bufferedBytes).toBeLessThanOrEqual(capacity)
        parts.push(part)
      }
      await writing
      expect(concat(parts)).toEqual(data)
      expect(parts[0]?.byteLength).toBe(read)
    },
    // At 262,144 bytes a case moves 786 KB through bounded reads and compares
    // it byte by byte, which coverage slows past the 5 s default on CI.
    30_000,
  )

  it.each(['reader', 'writer'])('closing the %s wakes a blocked writer', async (endpoint) => {
    const pipe = new BytePipe()
    await pipe.write(new Uint8Array(PIPE_CAPACITY))
    const writing = pipe.write(new Uint8Array(1))
    const refused = expect(writing).rejects.toBeInstanceOf(PipeClosed)
    if (endpoint === 'reader') pipe.closeReader()
    else pipe.end()
    await refused
  })

  it('reader close wakes a parked reader', async () => {
    const pipe = new BytePipe()
    const reading = pipe.stream().next()
    pipe.closeReader()
    expect((await reading).done).toBe(true)
  })

  it('delivers buffered output before a late failure', async () => {
    const pipe = new BytePipe()
    await pipe.write(new TextEncoder().encode('prefix'))
    pipe.end(new Error('late failure'))
    const source = pipe.stream()
    const first = await source.next()
    if (first.done === true) throw new Error('missing buffered prefix')
    expect(new TextDecoder().decode(first.value)).toBe('prefix')
    await expect(source.next()).rejects.toThrow('late failure')
  })

  it('early reader exit releases a blocked writer', async () => {
    const pipe = new BytePipe()
    const writing = pipe.write(new Uint8Array(2 * PIPE_CAPACITY))
    const refused = expect(writing).rejects.toBeInstanceOf(PipeClosed)
    const source = pipe.stream()
    const first = await source.next()
    if (first.done === true) throw new Error('missing buffered chunk')
    expect(first.value.byteLength).toBe(CHUNK_SIZE)
    await source.return(undefined)
    await refused
  })

  it('keeps a sealed write up to twice its capacity as written', async () => {
    for (const [size, kept] of [
      [PIPE_CAPACITY + 1, true],
      [2 * PIPE_CAPACITY + 1, false],
    ] as const) {
      const pipe = new BytePipe()
      const data = new Uint8Array(size)
      SEALED.add(data.buffer)
      const written = pipe.write(data).then(() => {
        pipe.end()
      })
      const parts: Uint8Array[] = []
      for await (const part of pipe.stream()) parts.push(part)
      await written
      expect(parts.map((part) => part.buffer === data.buffer)).toEqual(parts.map(() => kept))
    }
  })

  it('owns buffered bytes after accepting a mutable write', async () => {
    const pipe = new BytePipe()
    const data = new Uint8Array([1, 2, 3])
    await pipe.write(data)
    data.fill(0)
    pipe.end()
    expect((await pipe.stream().next()).value).toEqual(new Uint8Array([1, 2, 3]))
  })
})

it('cancels a blocked write without discarding accepted output', async () => {
  const pipe = new BytePipe(CHUNK_SIZE)
  await pipe.write(new Uint8Array(CHUNK_SIZE).fill(65))
  const abort = new AbortController()
  const blocked = pipe.write(new Uint8Array([66]), abort.signal)
  const refused = expect(blocked).rejects.toMatchObject({ name: 'AbortError' })
  abort.abort()
  await refused
  pipe.end()
  const got: Uint8Array[] = []
  for await (const chunk of pipe.stream()) got.push(chunk)
  expect(concat(got)).toEqual(new Uint8Array(CHUNK_SIZE).fill(65))
})

it('refuses a write nobody reads any more in a relay', async () => {
  const pipe = new BytePipe()
  const onward = new BytePipe()
  pipe.unread = () => onward.closedReader
  await pipe.write(new Uint8Array([65]))
  onward.closeReader()
  await expect(pipe.write(new Uint8Array([66]))).rejects.toThrow(PipeClosed)
  expect(pipe.closedReader).toBe(true)
})

function shellPipe(): BytePipe {
  return new BytePipe(PIPE_CAPACITY, false, null, true)
}

it('closes a pipe down the line early only behind a stage that waits', async () => {
  // A program starts ahead of a loop with a line left to read, whose own
  // reader is gone: what the loop writes for that line is still in time.
  vi.useFakeTimers({ toFake: ['setTimeout'] })
  try {
    const [read, written] = [shellPipe(), shellPipe()]
    read.feeds = written
    await read.write(new Uint8Array([1]))
    written.release()
    await read.readersFirst()
    expect(written.closedReader).toBe(false)
    const loop = read.stream()
    await loop.next()
    const more = loop.next()
    await read.readersFirst()
    expect(written.closedReader).toBe(true)
    read.end()
    expect((await more).done).toBe(true)
  } finally {
    vi.useRealTimers()
  }
})

// Mirrors python's test_a_reader_that_leaves_is_told_once_to_each_pipe_upstream.
it('tells each pipe upstream once that a reader left', () => {
  // Nested pipelines share the pipes that feed them: following every way
  // through these would take 2**40 steps.
  let pipe = shellPipe()
  for (let level = 0; level < 40; level++) {
    const fed = shellPipe()
    fed.feeders.push(pipe, pipe)
    pipe = fed
  }
  expect(pipe.runsOn()).toBe(true)
  pipe.closeReader()
})

// Mirrors python's test_a_command_goes_on_past_its_reader_unless_its_input_waits.
it('lets a command go on past its reader unless its input waits', () => {
  const [feed, passedOn, out] = [shellPipe(), shellPipe(), shellPipe()]
  out.feeders.push(feed)
  expect(out.runsOn()).toBe(true)
  feed.beginWriter(false)
  expect(out.runsOn()).toBe(false)
  feed.endWriter(false)
  feed.beginWriter(true, passedOn)
  expect(out.runsOn()).toBe(true)
  passedOn.beginWriter(false)
  expect(out.runsOn()).toBe(false)
  feed.endWriter(true, passedOn)
  expect(out.runsOn()).toBe(true)
  feed.fedUnsteadily = true
  expect(out.runsOn()).toBe(false)
})

// Mirrors python's test_a_reader_that_writes_for_nobody_frees_a_job_up_the_line.
it('frees a job up the line once a reader writes for nobody', async () => {
  // The stage between them waits already, so nothing else wakes the job's
  // shell when a command that lost its reader takes over at its pipe.
  const [job, passedOn, out] = [shellPipe(), shellPipe(), shellPipe()]
  passedOn.feeders.push(job)
  passedOn.shared = true
  for (let n = 0; n < 2; n++) {
    job.beginWriter(true)
    job.endWriter(true)
  }
  const reading = writesTo(passedOn, () => job.stream().next())
  let freed = false
  const waiting = job.readerGone().then(() => {
    freed = true
  })
  out.closeReader()
  await runFirst()
  await runFirst()
  expect(freed).toBe(false)
  await writesTo(out, async () => {
    passedOn.noteReader()
    await waiting
  })
  job.end()
  expect((await reading).done).toBe(true)
}, 5000)

it('closes only after a writer that gave its turn up for time has gone on', async () => {
  const pipe = shellPipe()
  const reader = pipe.stream()
  // From within a turn, a timer due by then runs before the next one.
  await turn()
  const writing = (async () => {
    await pipe.write(Uint8Array.of(1))
    await turn()
    await pipe.write(Uint8Array.of(2))
  })()
  await reader.next()
  await reader.return(undefined)
  const start = performance.now()
  while (performance.now() - start < 2);
  await writing
  while (!pipe.closedReader) await turn()
  await expect(pipe.write(Uint8Array.of(3))).rejects.toBeInstanceOf(PipeClosed)
})

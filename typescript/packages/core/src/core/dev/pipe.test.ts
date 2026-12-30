import { expect, it } from 'vitest'
import { DevicePipe } from './pipe.ts'
import { PipeClosed } from '../../io/errors.ts'
import { BytePipe, writesTo } from '../../io/pipe.ts'
import { PathSpec } from '../../types.ts'
import { PIPE_CAPACITY } from '../../io/constants.ts'

const PATH = PathSpec.fromStrPath('/dev/fd/63')
const ENC = new TextEncoder()
const DEC = new TextDecoder()

async function drain(endpoint: DevicePipe, seen: string[]): Promise<void> {
  for await (const chunk of endpoint.stream(PATH)) seen.push(DEC.decode(chunk))
}

it('preserves pending bytes and rejects the wrong direction', async () => {
  const endpoint = new DevicePipe(true)
  await endpoint.pipe.write(ENC.encode('abcdef'))
  endpoint.pipe.end()
  expect(DEC.decode(await endpoint.read(PATH, 2))).toBe('ab')
  let rest = ''
  for await (const chunk of endpoint.stream(PATH)) rest += DEC.decode(chunk)
  expect(rest).toBe('cdef')
  await expect(endpoint.write(new Uint8Array([1]), PATH)).rejects.toMatchObject({ code: 'EBADF' })
  await expect(new DevicePipe(false).read(PATH)).rejects.toMatchObject({ code: 'EBADF' })
})

it('concurrent readers take turns by chunk', async () => {
  const endpoint = new DevicePipe(true)
  const left: string[] = []
  const right: string[] = []
  const readers = Promise.all([drain(endpoint, left), drain(endpoint, right)])
  for (const chunk of ['one', 'two', 'three']) {
    await new Promise((resolve) => setTimeout(resolve, 0))
    await endpoint.pipe.write(ENC.encode(chunk))
  }
  endpoint.pipe.end()
  await readers
  expect([...left, ...right].sort()).toEqual(['one', 'three', 'two'])
})

it('abandoned reader keeps the read end open', async () => {
  const endpoint = new DevicePipe(true)
  await endpoint.pipe.write(ENC.encode('first'))
  await endpoint.pipe.write(ENC.encode('second'))
  endpoint.pipe.end()
  const stream = endpoint.stream(PATH)
  const first = await stream.next()
  expect(first.done === true ? '' : DEC.decode(first.value)).toBe('first')
  await stream.return(undefined)
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(endpoint.pipe.closedReader).toBe(false)
  expect(DEC.decode(await endpoint.read(PATH))).toBe('second')
})

it('cancelled reader leaves its chunk to the next reader', async () => {
  const endpoint = new DevicePipe(true)
  const abort = new AbortController()
  const waiting = endpoint.stream(PATH, abort.signal).next()
  await new Promise((resolve) => setTimeout(resolve, 0))
  abort.abort()
  await expect(waiting).rejects.toThrow()
  await endpoint.pipe.write(ENC.encode('data'))
  endpoint.pipe.end()
  expect(endpoint.pipe.closedReader).toBe(false)
  expect(DEC.decode(await endpoint.read(PATH))).toBe('data')
})

// Mirrors python's test_a_reader_past_its_own_leaves_the_rest_to_the_next.
it('a reader past its own leaves the rest to the next', async () => {
  const endpoint = new DevicePipe(true)
  await endpoint.pipe.write(ENC.encode('a'))
  const out = new BytePipe(PIPE_CAPACITY, false, null, true)
  out.feeders.push(endpoint.pipe)
  out.closeReader()
  await out.settled
  await endpoint.pipe.write(ENC.encode('b'))
  out.runOn(1)
  const stream = endpoint.stream(PATH)
  await writesTo(out, async () => {
    for (const word of ['a', 'b']) {
      const next = await stream.next()
      expect(next.done === true ? '' : DEC.decode(next.value)).toBe(word)
    }
    await expect(stream.next()).rejects.toBeInstanceOf(PipeClosed)
  })
  await endpoint.pipe.write(ENC.encode('c'))
  await endpoint.pipe.write(ENC.encode('d'))
  endpoint.pipe.end()
  expect(DEC.decode(await endpoint.read(PATH))).toBe('cd')
})

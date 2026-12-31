import { describe, expect, it, vi } from 'vitest'
import { ByteSpool } from '../io/spool.ts'
import type { ByteSource } from '../io/types.ts'
import { concat } from '../stdlib/bytes.ts'
import { comparePair } from './diff.ts'
import type { DiffOptions, InputFactory } from './diff_types.ts'
import { OpenStream } from './stream.ts'

const encoder = new TextEncoder()

const options: DiffOptions = {
  mode: 'normal',
  context: 3,
  ignore_case: false,
  ignore_all_space: false,
  ignore_space_change: false,
  ignore_tab_expansion: false,
  ignore_trailing_space: false,
  strip_trailing_cr: false,
  ignore_blank_lines: false,
  ignore_lines: [],
  function_lines: [],
  show_c_function: false,
  expand_tabs: false,
  initial_tab: false,
  widths: [],
  suppress_common: false,
  left_column: false,
  text: false,
  brief: false,
  minimal: false,
  utf8: false,
  old_label: 'a',
  new_label: 'b',
  old_header: '',
  new_header: '',
  tab_size: 8,
  line_formats: ['%l\n', '%l\n', '%l\n'],
  group_formats: ['%<', '%>', '%=', '%<%>'],
}
const empty: InputFactory = () => new Uint8Array()
function held(output: readonly ByteSource[]): Uint8Array[] {
  return output.map((part) => {
    if (!(part instanceof Uint8Array)) throw new Error('expected bytes held in memory')
    return part
  })
}
async function read(part: ByteSource): Promise<number> {
  if (part instanceof Uint8Array) return part.byteLength
  let size = 0
  for await (const chunk of part) size += chunk.byteLength
  return size
}
/** Lines so alike that a comparison of two such inputs takes long. */
function noise(seed: number): Uint8Array {
  let state = seed
  const lines: string[] = []
  for (let i = 0; i < 40_000; i += 1) {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0
    lines.push(String((state >>> 8) % 20))
  }
  return encoder.encode(lines.join('\n'))
}
function closable(
  text: string,
  close: () => Promise<IteratorResult<Uint8Array>>,
): AsyncIterableIterator<Uint8Array> {
  const pending = [new TextEncoder().encode(text), new TextEncoder().encode('more')]
  const iterator: AsyncIterableIterator<Uint8Array> = {
    next: () => {
      const value = pending.shift()
      return Promise.resolve(
        value === undefined ? { done: true, value: undefined } : { done: false, value },
      )
    },
    return: close,
    [Symbol.asyncIterator]: () => iterator,
  }
  return iterator
}

describe('comparePair', () => {
  it('preserves original bytes, statuses and bounded output', async () => {
    const old = new Uint8Array([0xff, 10, 65, 13, 10])
    const next = new Uint8Array([0xfe, 10, 66, 13, 10])
    const result = await comparePair(
      options,
      () => old,
      () => next,
    )
    expect(result.status).toBe(1)
    expect(result.outcome).toBe('different')
    expect(concat(held(result.output))).toEqual(
      new Uint8Array([
        ...encoder.encode('1,2c1,2\n< '),
        0xff,
        10,
        ...encoder.encode('< A\r\n---\n> '),
        0xfe,
        10,
        ...encoder.encode('> B\r\n'),
      ]),
    )
    const normalized = await comparePair(
      { ...options, ignore_case: true },
      () => encoder.encode('A\n'),
      () => encoder.encode('a\n'),
    )
    expect(normalized).toMatchObject({ status: 0, outcome: 'equal', output: [] })
    const huge = new Uint8Array(200_000).fill(65)
    const large = await comparePair({ ...options, text: true }, () => huge, empty)
    expect(large.output.length).toBeGreaterThan(1)
    expect(held(large.output).every((chunk) => chunk.byteLength <= 64 * 1024)).toBe(true)
    expect(concat(held(large.output)).byteLength).toBeGreaterThan(huge.byteLength)
  })

  it('leaves the host to its other work through a long comparison', async () => {
    let ticks = 0
    const timer = setInterval(() => {
      ticks += 1
    }, 1)
    const result = await comparePair(
      options,
      () => noise(1),
      () => noise(2),
    )
    clearInterval(timer)
    expect(result.status).toBe(1)
    expect(ticks).toBeGreaterThan(5)
  })

  it('stops where it is when aborted', async () => {
    const abort = new AbortController()
    let opened = 0
    const input = (seed: number) => () => {
      opened += 1
      if (opened === 2)
        setTimeout(() => {
          abort.abort()
        }, 1)
      return noise(seed)
    }
    await expect(comparePair(options, input(1), input(2), abort.signal)).rejects.toMatchObject({
      name: 'AbortError',
    })
    await expect(comparePair(options, empty, empty)).resolves.toMatchObject({ status: 0 })
  })

  it('reads nothing once aborted', async () => {
    const unread: InputFactory = () => {
      throw new Error('an aborted comparison read an input')
    }
    await expect(comparePair(options, unread, unread, AbortSignal.abort())).rejects.toMatchObject({
      name: 'AbortError',
    })
  })

  it('keeps what is past the kept size in a spool', async () => {
    const huge = new Uint8Array(17 * 1024 * 1024).fill(65)
    const result = await comparePair({ ...options, text: true }, () => huge, empty)
    const last = result.output[result.output.length - 1]
    if (last === undefined) throw new Error('no output')
    expect(last instanceof Uint8Array && last.byteLength <= 64 * 1024).toBe(false)
    let size = 0
    for (const part of result.output) size += await read(part)
    expect(size).toBeGreaterThan(huge.byteLength)
  })

  it('closes its engine when what it kept fails to close', async () => {
    const closed = vi.spyOn(OpenStream.prototype, 'close')
    vi.spyOn(ByteSpool.prototype, 'append').mockRejectedValue(new Error('the disk is full'))
    vi.spyOn(ByteSpool.prototype, 'close').mockRejectedValue(new Error('the disk is gone'))
    const huge = new Uint8Array(17 * 1024 * 1024).fill(65)
    try {
      await expect(comparePair({ ...options, text: true }, () => huge, empty)).rejects.toThrow(
        'the disk is gone',
      )
      expect(closed).toHaveBeenCalledTimes(1)
    } finally {
      vi.restoreAllMocks()
    }
  })

  it('closes both -q inputs when one close fails', async () => {
    let closed = false
    await expect(
      comparePair(
        { ...options, brief: true },
        () => closable('a\n', () => Promise.reject(new Error('close failed'))),
        () =>
          closable('b\n', () => {
            closed = true
            return Promise.resolve({ done: true, value: undefined })
          }),
      ),
    ).rejects.toThrow('close failed')
    expect(closed).toBe(true)
  })

  it('reports trouble with the diagnostics of an ed script', async () => {
    const result = await comparePair(
      { ...options, mode: 'ed' },
      () => encoder.encode('a'),
      () => encoder.encode('a'),
    )
    expect(result).toMatchObject({ outcome: 'equal', status: 2, output: [] })
    expect(new TextDecoder().decode(concat(result.stderr))).toBe(
      'diff: a: No newline at end of file\n\ndiff: b: No newline at end of file\n\n',
    )
  })

  it('takes a zero tab size, which the engine raises to one', async () => {
    await expect(comparePair({ ...options, tab_size: 0 }, empty, empty)).resolves.toMatchObject({
      status: 0,
    })
  })
})

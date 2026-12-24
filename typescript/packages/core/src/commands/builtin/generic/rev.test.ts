import { expect, it, vi } from 'vitest'
import { FileStat, FileType, PathSpec } from '../../../types.ts'
import { chunks } from '../../../io/cooperative.ts'
import { materialize } from '../../../io/types.ts'
import { revGeneric } from './rev.ts'

const INVALID_INPUT = 'rev: fgetwc() failed: Invalid or incomplete multibyte or wide character\n'

it('keeps the input failure when the reader closes', async () => {
  const unexpectedOperand = (): never => {
    throw new Error('unexpected file operand')
  }
  const [output, io] = await revGeneric(
    [],
    {
      cwd: PathSpec.fromStrPath('/'),
      flags: {},
      stdin: Uint8Array.of(0x61, 0x62, 0x0a, 0x41, 0xff),
      env: { LC_ALL: 'C' },
    },
    unexpectedOperand,
    unexpectedOperand,
  )
  if (output === null || output instanceof Uint8Array) throw new Error('rev did not stream output')
  const reader = output[Symbol.asyncIterator]()
  try {
    expect(await reader.next()).toEqual({ done: false, value: Uint8Array.of(0x62, 0x61, 0x0a) })
    expect(io.exitCode).toBe(1)
  } finally {
    await reader.return?.()
  }
  expect(io.exitCode).toBe(1)
  expect(new TextDecoder().decode(await io.materializeStderr())).toBe(INVALID_INPUT)
})

it('stops before reading metadata for a later operand', async () => {
  const bad = PathSpec.fromStrPath('/data/bad')
  const unavailable = PathSpec.fromStrPath('/data/unavailable')
  const stat = vi
    .fn<(path: PathSpec) => Promise<FileStat>>()
    .mockResolvedValueOnce(new FileStat({ name: 'bad', type: FileType.FILE }))
    .mockRejectedValueOnce(Object.assign(new Error('metadata unavailable'), { code: 'EIO' }))
  const [output, io] = await revGeneric(
    [bad, unavailable],
    { cwd: PathSpec.fromStrPath('/'), flags: {}, stdin: null, env: { LC_ALL: 'C' } },
    stat,
    () => chunks(Uint8Array.of(0x61, 0x62, 0x0a, 0x41, 0xff)),
  )
  expect(new TextDecoder().decode(await materialize(output))).toBe('ba\n')
  expect(io.exitCode).toBe(1)
  expect(new TextDecoder().decode(await io.materializeStderr())).toBe(INVALID_INPUT)
  expect(stat.mock.calls).toEqual([[bad]])
})

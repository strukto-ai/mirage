import { expect, it } from 'vitest'
import { PathSpec } from '../../../types.ts'
import { revGeneric } from './rev.ts'

it('keeps the input failure when the reader closes', async () => {
  const unexpectedOperand = (): never => {
    throw new Error('unexpected file operand')
  }
  const result = await revGeneric(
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
  if (result === null) throw new Error('rev returned no result')
  const [output, io] = result
  if (output === null || output instanceof Uint8Array) throw new Error('rev did not stream output')
  const reader = output[Symbol.asyncIterator]()
  try {
    expect(await reader.next()).toEqual({ done: false, value: Uint8Array.of(0x62, 0x61, 0x0a) })
    expect(io.exitCode).toBe(1)
  } finally {
    await reader.return?.()
  }
  expect(io.exitCode).toBe(1)
  expect(new TextDecoder().decode(await io.materializeStderr())).toBe(
    'rev: fgetwc() failed: Invalid or incomplete multibyte or wide character\n',
  )
})

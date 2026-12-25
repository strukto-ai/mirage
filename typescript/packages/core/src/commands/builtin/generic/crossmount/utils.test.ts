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

import { expect, it } from 'vitest'
import { eacces, enoent } from '../../../../errors/fs.ts'
import {
  CommandTimeoutError,
  GlobLimitError,
  SearchIndexError,
  StoreError,
  WalkLimitError,
} from '../../../../errors/types.ts'
import { CHUNK_SIZE } from '../../../../io/cooperative.ts'
import { MemoryExhausted } from '../../../../io/errors.ts'
import { IOResult, materialize } from '../../../../io/types.ts'
import { PolicyError } from '../../../../policy/errors.ts'
import { captureLogs } from '../../../../test-utils.ts'
import { PathSpec } from '../../../../types.ts'
import type { RunSingle } from './types.ts'
import type { DispatchFn } from '../../../../runtime/types.ts'
import { fileStreamOp, namingFailures, streamOperands } from './utils.ts'

const reporting: RunSingle = (_cmd, operands) => {
  const virtual = operands[0]?.virtual ?? ''
  async function* out(): AsyncGenerator<Uint8Array> {
    await Promise.resolve()
    yield new TextEncoder().encode(`${virtual}\n`)
    yield new TextEncoder().encode(`${virtual}/x\n`)
  }
  const io = new IOResult({
    stderr: new TextEncoder().encode("find: '/m1/c': Permission denied\n"),
    exitCode: 1,
  })
  return Promise.resolve([out(), io])
}

it('keeps what a run reported when its reader stops inside it', async () => {
  const scopes = [PathSpec.fromStrPath('/m1'), PathSpec.fromStrPath('/m2')]
  const [stream, io] = streamOperands(reporting, 'find', scopes, [], {})
  const output = (stream as AsyncIterable<Uint8Array>)[Symbol.asyncIterator]()
  const first = await output.next()
  expect(new TextDecoder().decode(first.value as Uint8Array)).toBe('/m1\n')
  await output.return?.()
  expect(new TextDecoder().decode(await materialize(io.stderr))).toBe(
    "find: '/m1/c': Permission denied\n",
  )
  expect(io.exitCode).toBe(1)
})

it('hands a store that answers with the whole file on in bounded pieces', async () => {
  const whole = new Uint8Array(CHUNK_SIZE * 2 + 1)
  const dispatch = (() => Promise.resolve([whole, new IOResult()])) as unknown as DispatchFn
  const sizes: number[] = []
  for await (const piece of fileStreamOp(dispatch)(PathSpec.fromStrPath('/m/f')))
    sizes.push(piece.byteLength)
  expect(sizes).toEqual([CHUNK_SIZE, CHUNK_SIZE, 1])
})

const FILE = PathSpec.fromStrPath('/m/f')

it("names a store's own failure at its path", async () => {
  const down = new Error('HTTP 500 from the service')
  async function* broken(): AsyncGenerator<Uint8Array> {
    yield await Promise.resolve(new TextEncoder().encode('first\n'))
    throw down
  }
  const dispatch = ((name: string) =>
    name === 'read'
      ? Promise.resolve([broken(), new IOResult()])
      : Promise.reject(down)) as unknown as DispatchFn
  const named = namingFailures(dispatch)
  const logs = captureLogs()
  try {
    const failure: unknown = await named('stat', FILE).catch((err: unknown) => err)
    expect(failure).toBeInstanceOf(StoreError)
    expect(failure).toMatchObject({ message: down.message, virtualPath: '/m/f', cause: down })
    const [stream] = await named('read', FILE)
    const output = (stream as AsyncIterable<Uint8Array>)[Symbol.asyncIterator]()
    expect((await output.next()).done).toBe(false)
    await expect(output.next()).rejects.toBeInstanceOf(StoreError)
    // The failure itself is for whoever runs the host.
    const logged = logs.records.filter(({ name }) => name.endsWith('crossmount.utils'))
    expect(logged.map(({ level, error }) => [level, error])).toEqual([
      ['debug', down],
      ['debug', down],
    ])
  } finally {
    logs.restore()
  }
})

it.each([
  enoent('/m/f'),
  eacces('/m/f'),
  new GlobLimitError('*', 1),
  new SearchIndexError('search a word of 3 or more letters'),
  new WalkLimitError(FILE, 1),
  new MemoryExhausted(),
  new PolicyError('broken'),
  new CommandTimeoutError('cat', 1),
])('leaves a failure with words of its own what it is: %s', async (failure) => {
  const dispatch = (() => Promise.reject(failure)) as unknown as DispatchFn
  await expect(namingFailures(dispatch)('stat', FILE)).rejects.toBe(failure)
})

it('keeps the words of a refused walk', async () => {
  const refusal = new Error('more than 2 files in scope; narrow the path')
  const dispatch = (() => Promise.reject(refusal)) as unknown as DispatchFn
  await expect(namingFailures(dispatch)('before_full_walk', FILE)).rejects.toBe(refusal)
})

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
import { IOResult, materialize } from '../../../../io/types.ts'
import type { DispatchFn } from '../../../../runtime/types.ts'
import { FileStat, FileType, PathSpec } from '../../../../types.ts'
import { runSearch } from './search.ts'
import type { RunSingle } from './types.ts'

const file: DispatchFn = (_op, path) =>
  Promise.resolve([new FileStat({ name: path.virtual, type: FileType.FILE }), new IOResult()])

function deferred<T>() {
  let resolve: (value: T) => void = () => undefined
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

it('keeps what a run reported when its reader stops inside it', async () => {
  const started: string[] = []
  let closed = false
  const reporting: RunSingle = (_cmd, operands) => {
    const virtual = operands[0]?.virtual ?? ''
    started.push(virtual)
    async function* out(): AsyncGenerator<Uint8Array> {
      try {
        await Promise.resolve()
        yield new TextEncoder().encode(`${virtual}:x\n`)
        yield new TextEncoder().encode(`${virtual}:xx\n`)
      } finally {
        closed = true
      }
    }
    const io = new IOResult({
      stderr: new TextEncoder().encode('grep: /m1/c: Permission denied\n'),
      exitCode: 2,
    })
    return Promise.resolve([out(), io])
  }
  const paths = [PathSpec.fromStrPath('/m1/a'), PathSpec.fromStrPath('/m2/b')]
  const [stream, io] = await runSearch(
    { name: 'grep', paths, texts: ['x'], flags: {} },
    {
      dispatch: file,
      runNative: reporting,
      files: undefined,
      cwd: '/',
      utf8: false,
      signal: undefined,
    },
  )
  const output = (stream as AsyncIterable<Uint8Array>)[Symbol.asyncIterator]()
  const first = await output.next()
  expect(new TextDecoder().decode(first.value as Uint8Array)).toBe('/m1/a:x\n')
  await output.return?.()
  expect(new TextDecoder().decode(await materialize(io.stderr))).toBe(
    'grep: /m1/c: Permission denied\n',
  )
  expect(io.exitCode).toBe(2)
  expect(closed).toBe(true)
  expect(started).toEqual(['/m1/a'])
})

it('releases a native pull that stalls while rg buffers its footer', async () => {
  const controller = new AbortController()
  const pulling = deferred<undefined>()
  const closed = deferred<undefined>()
  const pending = deferred<IteratorResult<Uint8Array>>()
  const started: string[] = []
  let signal: AbortSignal | undefined
  const native: RunSingle = (_cmd, operands, _words, _flags, opts) => {
    started.push(operands[0]?.virtual ?? '')
    signal = opts?.signal
    const output: AsyncIterable<Uint8Array> = {
      [Symbol.asyncIterator]() {
        return {
          next() {
            pulling.resolve(undefined)
            return pending.promise
          },
          return() {
            const done = { done: true, value: undefined } satisfies IteratorResult<Uint8Array>
            pending.resolve(done)
            closed.resolve(undefined)
            return Promise.resolve(done)
          },
        }
      },
    }
    return Promise.resolve([
      output,
      new IOResult({ exitCode: 2, stderr: new TextEncoder().encode('prior diagnostic\n') }),
    ])
  }
  const paths = [PathSpec.fromStrPath('/m1/a'), PathSpec.fromStrPath('/m2/b')]
  const [stream, io] = await runSearch(
    { name: 'rg', paths, texts: ['x'], flags: { stats: true } },
    {
      dispatch: file,
      runNative: native,
      files: undefined,
      cwd: '/',
      utf8: false,
      signal: controller.signal,
    },
  )
  if (stream === null || stream instanceof Uint8Array) throw new Error('expected streaming search')
  const reading = stream[Symbol.asyncIterator]().next()
  await pulling.promise
  controller.abort()
  await expect(reading).rejects.toMatchObject({ name: 'AbortError' })
  await closed.promise
  expect(signal).toBe(controller.signal)
  expect(started).toEqual(['/m1/a'])
  expect(new TextDecoder().decode(await materialize(io.stderr))).toBe('prior diagnostic\n')
  expect(io.exitCode).toBe(2)
})

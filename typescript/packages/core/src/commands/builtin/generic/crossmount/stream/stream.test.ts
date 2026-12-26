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

import { describe, expect, it } from 'vitest'

import { closeQuietly } from '../../../../../io/stream.ts'
import { IOResult, materialize } from '../../../../../io/types.ts'
import { PathSpec } from '../../../../../types.ts'
import type { FlagValue } from '../../../../spec/types.ts'
import { Cmd, type RunSingle } from '../types.ts'
import { runStream } from './stream.ts'

const ENC = new TextEncoder()
const DEC = new TextDecoder()

interface Call {
  cmd: string
  flags: Record<string, FlagValue>
}

// Serves bytes for some operands and a cat-voiced failure for others, and
// records what the run over the merged stream was handed. Mirrors
// FetchFailures in test_stream.py.
class Fetches {
  readonly calls: Call[] = []
  finalStdin: Uint8Array | null = null

  constructor(
    private readonly files: Record<string, string>,
    private readonly failures: Record<string, string> = {},
  ) {}

  readonly run: RunSingle = async (cmd, paths, _texts, flags, extra) => {
    this.calls.push({ cmd, flags: { ...flags } })
    const path = paths[0]?.virtual
    if (cmd === 'cat' && path !== undefined) {
      const failure = this.failures[path]
      if (failure !== undefined) {
        return [
          null,
          new IOResult({ exitCode: 1, stderr: ENC.encode(`cat: ${path}: ${failure}\n`) }),
        ]
      }
      return [ENC.encode(this.files[path] ?? ''), new IOResult()]
    }
    const stdin = extra?.stdin ?? null
    this.finalStdin = stdin === null ? null : await materialize(stdin)
    return [ENC.encode('FINAL'), new IOResult()]
  }
}

/** Yields its bytes once, then waits until it is closed, once. */
class HeldSource implements AsyncIterableIterator<Uint8Array> {
  private sent = false
  private closed = false
  private release: (() => void) | null = null

  constructor(
    private readonly data: Uint8Array,
    private readonly onClose: () => void,
  ) {}

  [Symbol.asyncIterator](): AsyncIterableIterator<Uint8Array> {
    return this
  }

  async next(): Promise<IteratorResult<Uint8Array>> {
    if (!this.sent) {
      this.sent = true
      return { done: false, value: this.data }
    }
    if (!this.closed) {
      await new Promise<void>((resolve) => {
        this.release = resolve
      })
    }
    return { done: true, value: undefined }
  }

  return(): Promise<IteratorResult<Uint8Array>> {
    if (!this.closed) {
      this.closed = true
      this.onClose()
    }
    this.release?.()
    return Promise.resolve({ done: true, value: undefined })
  }
}

function scopes(...virtuals: string[]): PathSpec[] {
  return virtuals.map((virtual) => PathSpec.fromStrPath(virtual))
}

describe('runStream', () => {
  it('ends a line reader file at its boundary and keeps cat bytewise', async () => {
    const fetches = new Fetches({ '/a/x': 'ab', '/b/y': 'cd' })
    await runStream(Cmd.CUT, scopes('/a/x', '/b/y'), [], {}, fetches.run)
    expect(DEC.decode(fetches.finalStdin ?? undefined)).toBe('ab\ncd')
    await runStream(Cmd.CAT, scopes('/a/x', '/b/y'), [], { n: true }, fetches.run)
    expect(DEC.decode(fetches.finalStdin ?? undefined)).toBe('abcd')
  })
})

it('drains an owned failed fetch before merging stderr and skips its stdout', async () => {
  const run: RunSingle = (_cmd, paths) =>
    Promise.resolve(
      paths[0]?.virtual === '/b/missing'
        ? [
            ENC.encode('discarded'),
            new IOResult({
              stderr: ENC.encode('cat: /b/missing: No such file or directory\n'),
              exitCode: 1,
            }),
          ]
        : [ENC.encode('kept\n'), new IOResult()],
    )
  const [out, io] = await runStream(Cmd.CAT, scopes('/a/file', '/b/missing'), [], {}, run)
  expect(DEC.decode(await materialize(out))).toBe('kept\n')
  expect(await io.stderrStr()).toBe('cat: /b/missing: No such file or directory\n')
  expect(io.exitCode).toBe(1)
})

it('reports a failed fetch by the bytes of its name', async () => {
  const run: RunSingle = (_cmd, paths) =>
    Promise.resolve(
      paths[0]?.virtual === '/b/no\udcff'
        ? [
            null,
            new IOResult({
              exitCode: 1,
              stderr: Buffer.from('cat: /b/no\xff: No such file or directory\n', 'latin1'),
            }),
          ]
        : [ENC.encode('kept\n'), new IOResult()],
    )
  const paths = ['/a/x', '/b/no\udcff'].map((path) => PathSpec.fromStrPath(path))
  const [out, io] = await runStream(Cmd.SED, paths, [], {}, run)
  expect(DEC.decode(await materialize(out))).toBe('kept\n')
  expect(Buffer.from(await materialize(io.stderr)).toString('latin1')).toBe(
    "sed: can't read /b/no\xff: No such file or directory\n",
  )
})

it('merges late fetch diagnostics in operand order', async () => {
  const run: RunSingle = (_cmd, paths) => {
    const path = paths[0]?.virtual ?? ''
    const io = new IOResult()
    async function* source(): AsyncGenerator<Uint8Array> {
      yield await Promise.resolve(ENC.encode(`${path}\n`))
      io.stderr = ENC.encode(`cat: ${path}: late diagnostic\n`)
      io.exitCode = 1
    }
    return Promise.resolve([source(), io])
  }
  const [out, io] = await runStream(Cmd.CAT, scopes('/a/x', '/b/y'), [], {}, run)
  expect(DEC.decode(await materialize(out))).toBe('/a/x\n/b/y\n')
  expect(await io.stderrStr()).toBe('cat: /a/x: late diagnostic\ncat: /b/y: late diagnostic\n')
  expect(io.exitCode).toBe(1)
})

it('keeps the final command late diagnostic and status', async () => {
  const run: RunSingle = (_cmd, paths, _texts, _flags, extra) => {
    const io = new IOResult()
    async function* source(): AsyncGenerator<Uint8Array> {
      yield await materialize(extra?.stdin ?? null)
      io.stderr = ENC.encode('cut: late diagnostic\n')
      io.exitCode = 7
    }
    return Promise.resolve([paths.length > 0 ? ENC.encode('kept\n') : source(), io])
  }
  const [out, io] = await runStream(Cmd.CUT, scopes('/a/x'), [], {}, run)
  expect(DEC.decode(await materialize(out))).toBe('kept\n')
  expect(await io.stderrStr()).toBe('cut: late diagnostic\n')
  expect(io.exitCode).toBe(7)
})

it('closes every owned fetch before the first output pull', async () => {
  const closed: string[] = []
  const run: RunSingle = (_cmd, paths) => {
    const path = paths[0]?.virtual ?? ''
    return Promise.resolve([
      new HeldSource(ENC.encode('ready'), () => closed.push(path)),
      new IOResult(),
    ])
  }
  const [out] = await runStream(Cmd.CAT, scopes('/a/x', '/b/y'), [], {}, run)
  await closeQuietly(out)
  expect(closed).toEqual(['/a/x', '/b/y'])
})

it('closes an unread fetch when sort fails and respells the diagnostic', async () => {
  let closed = false
  const run: RunSingle = (_cmd, paths) =>
    Promise.resolve(
      paths[0]?.virtual === '/b/missing'
        ? [
            null,
            new IOResult({
              stderr: ENC.encode('cat: /b/missing: No such file or directory\n'),
              exitCode: 1,
            }),
          ]
        : [
            new HeldSource(ENC.encode('unread'), () => {
              closed = true
            }),
            new IOResult(),
          ],
    )
  const [out, io] = await runStream(Cmd.SORT, scopes('/a/x', '/b/missing'), [], {}, run)
  expect(out).toBeNull()
  expect(closed).toBe(true)
  expect(io.exitCode).toBe(2)
  expect(await io.stderrStr()).toBe('sort: /b/missing: No such file or directory\n')
})

it('closes while the next fetch pull is pending', async () => {
  const closed: string[] = []
  const run: RunSingle = (_cmd, paths) => {
    const path = paths[0]?.virtual ?? ''
    return Promise.resolve([
      new HeldSource(ENC.encode(path), () => closed.push(path)),
      new IOResult(),
    ])
  }
  const [out] = await runStream(Cmd.CAT, scopes('/a/x', '/b/y'), [], {}, run)
  if (out === null || out instanceof Uint8Array) throw new Error('missing stream')
  const iterator = out[Symbol.asyncIterator]()
  expect(await iterator.next()).toEqual({ done: false, value: ENC.encode('/a/x') })
  const pending = iterator.next()
  const settled = pending.catch(() => undefined)
  await Promise.resolve()
  await closeQuietly(out)
  await settled
  expect(closed.sort()).toEqual(['/a/x', '/b/y'])
})

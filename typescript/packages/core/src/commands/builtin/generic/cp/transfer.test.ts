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

import {
  specOf,
  makePrimitive,
  runPrimitive,
} from '../../../../../tests/fixtures/copy_strategies.ts'
import { ensureStream } from '../../../../io/stream.ts'
import { type ByteSource } from '../../../../io/types.ts'
import { describe, expect, it } from 'vitest'
import { type PathSpec } from '../../../../types.ts'
import { eacces, enotsup } from '../../../../errors/fs.ts'
import { transferFile } from './transfer.ts'
import { cpFlags } from './types.ts'

const DEC = new TextDecoder()

const ENC = new TextEncoder()

describe('transferFile', () => {
  it('moves the bytes when the store has no copy of its own', async () => {
    // Mirrors test_a_store_with_no_copy_moves_the_bytes.
    const files = new Map([['/src/a.txt', new Uint8Array([65, 65, 65])]])
    const { strategy } = makePrimitive(files, new Set(['/src', '/d']), {})
    const errors: string[] = []
    const copied = await transferFile(
      {
        ...strategy,
        copy: (_src, dst) => Promise.reject(enotsup('tidb_filesystem', 'copy', dst)),
      },
      specOf('/src/a.txt'),
      specOf('/d/a.txt'),
      'cp',
      errors,
    )
    expect(copied).toBe(true)
    expect(errors).toEqual([])
    expect(files.get('/d/a.txt')).toEqual(new Uint8Array([65, 65, 65]))
  })

  it('writes a forced copy of standard input as it arrives', async () => {
    // Mirrors test_a_forced_copy_of_standard_input_writes_as_it_arrives. The
    // source sends its second piece only once the destination took the first:
    // a copy that read standard input to its end before its first write would
    // wait on it for good.
    const files = new Map<string, Uint8Array>()
    const { strategy } = makePrimitive(files, new Set(['/d']), {})
    let took: () => void = () => undefined
    const taken = new Promise<void>((resolve) => {
      took = resolve
    })
    async function* read(): AsyncGenerator<Uint8Array> {
      yield ENC.encode('one')
      await taken
      yield ENC.encode('two')
    }
    const write = async (p: PathSpec, data: ByteSource): Promise<void> => {
      let got = ''
      for await (const chunk of ensureStream(data)) {
        got += DEC.decode(chunk)
        took()
      }
      files.set(p.virtual, ENC.encode(got))
    }
    const errors: string[] = []
    const copied = await transferFile(
      { ...strategy, read, write },
      specOf('/dev/stdin'),
      specOf('/d/out'),
      'cp',
      errors,
      (path) => Promise.reject(new Error(`nothing refused ${path.virtual}`)),
    )
    expect(copied).toBe(true)
    expect(errors).toEqual([])
    expect(DEC.decode(files.get('/d/out'))).toBe('onetwo')
  })

  it('gives the second try of a forced copy what the first took', async () => {
    // Mirrors test_a_forced_copy_gives_its_second_try_what_the_first_took.
    const files = new Map<string, Uint8Array>()
    const { strategy } = makePrimitive(files, new Set(['/d']), {})
    const opened: string[] = []
    const tries: string[] = []
    const removed: string[] = []
    async function* read(p: PathSpec): AsyncGenerator<Uint8Array> {
      opened.push(p.virtual)
      yield await Promise.resolve(ENC.encode('one'))
      yield ENC.encode('two')
    }
    const write = async (p: PathSpec, data: ByteSource): Promise<void> => {
      let got = ''
      for await (const chunk of ensureStream(data)) {
        got += DEC.decode(chunk)
        if (tries.length === 0) {
          tries.push(got)
          throw eacces(p)
        }
      }
      tries.push(got)
      files.set(p.virtual, ENC.encode(got))
    }
    const errors: string[] = []
    const copied = await transferFile(
      { ...strategy, read, write },
      specOf('/dev/stdin'),
      specOf('/d/out'),
      'cp',
      errors,
      (path) => {
        removed.push(path.virtual)
        return Promise.resolve()
      },
    )
    expect(copied).toBe(true)
    expect(errors).toEqual([])
    expect(opened, 'standard input is read once').toEqual(['/dev/stdin'])
    expect(tries).toEqual(['one', 'onetwo'])
    expect(removed).toEqual(['/d/out'])
    expect(DEC.decode(files.get('/d/out'))).toBe('onetwo')
  })
})

describe('cpGeneric primitive transfer errors', () => {
  it('a refused destination probe skips only its own tree', async () => {
    // A merge stats each destination it may find taken; one the backend
    // refuses is that directory's error, and the next source still copies.
    // Mirrors test_primitive_refused_destination_probe_skips_only_its_tree.
    const files = new Map([
      ['/src/t/sub/x', new Uint8Array([1])],
      ['/src/u/y', new Uint8Array([2])],
    ])
    const [, io] = await runPrimitive(
      files,
      new Set(['/src', '/src/t', '/src/t/sub', '/src/u', '/d', '/d/t']),
      ['/src/t', '/src/u', '/d'],
      { statFails: new Map([['/d/t/sub', eacces('/d/t/sub')]]) },
      cpFlags({ recursive: true }),
    )
    expect(io.exitCode).toBe(1)
    expect(await io.stderrStr()).toBe("cp: cannot create directory '/d/t/sub': Permission denied\n")
    expect(files.has('/d/t/sub/x')).toBe(false)
    expect(files.get('/d/u/y')).toEqual(new Uint8Array([2]))
  })

  // POSIX cp step 3(c) continues after a destination open fails. Apply the
  // same per-file rule when -n cannot read the destination's metadata.
  it.each([
    { failure: eacces('/dst/a'), message: 'Permission denied' },
    { failure: new Error('malformed metadata'), message: 'malformed metadata' },
  ])(
    'recursive no-clobber copy reports an unreadable destination and copies a later sibling ($message)',
    async ({ failure, message }) => {
      const files = new Map([
        ['/src/a', new Uint8Array([1])],
        ['/src/b', new Uint8Array([2])],
        ['/dst/a', new Uint8Array([3])],
      ])
      const [, io] = await runPrimitive(
        files,
        new Set(['/src', '/dst']),
        ['/src', '/dst'],
        { statFails: new Map([['/dst/a', failure]]) },
        cpFlags({ recursive: true, noClobber: true, noTargetDir: true }),
      )
      expect(io.exitCode).toBe(1)
      expect(files.get('/dst/a')).toEqual(new Uint8Array([3]))
      expect(files.get('/dst/b')).toEqual(new Uint8Array([2]))
      expect(await io.stderrStr()).toBe(`cp: cannot stat '/dst/a': ${message}\n`)
    },
  )

  it('read failure reports cannot open and continues remaining sources', async () => {
    const files = new Map([
      ['/src/a.txt', new Uint8Array([1])],
      ['/src/b.txt', new Uint8Array([2])],
      ['/d/keep', new Uint8Array([9])],
    ])
    const [, io] = await runPrimitive(
      files,
      new Set(['/src', '/d']),
      ['/src/a.txt', '/src/b.txt', '/d'],
      { readFails: new Map([['/src/a.txt', eacces('/src/a.txt')]]) },
    )
    expect(io.exitCode).toBe(1)
    expect(await io.stderrStr()).toBe(
      "cp: cannot open '/src/a.txt' for reading: Permission denied\n",
    )
    expect(files.has('/d/a.txt')).toBe(false)
    expect(files.get('/d/b.txt')).toEqual(new Uint8Array([2]))
  })

  it('write failure reports cannot create regular file', async () => {
    const files = new Map([
      ['/src/a.txt', new Uint8Array([1])],
      ['/d/keep', new Uint8Array([9])],
    ])
    const [, io] = await runPrimitive(files, new Set(['/src', '/d']), ['/src/a.txt', '/d'], {
      writeFails: new Map([['/d/a.txt', enotsup('notion', 'write', '/d/a.txt')]]),
    })
    expect(io.exitCode).toBe(1)
    expect(await io.stderrStr()).toBe(
      "cp: cannot create regular file '/d/a.txt': Operation not supported\n",
    )
    expect(files.get('/src/a.txt')).toEqual(new Uint8Array([1]))
  })

  it('recursive read failure still copies the rest of the tree', async () => {
    const files = new Map([
      ['/src/t/a.txt', new Uint8Array([1])],
      ['/src/t/nr.txt', new Uint8Array([2])],
    ])
    const dirs = new Set(['/src', '/src/t', '/d'])
    const [, io] = await runPrimitive(
      files,
      dirs,
      ['/src/t', '/d/t'],
      { readFails: new Map([['/src/t/nr.txt', eacces('/src/t/nr.txt')]]) },
      cpFlags({ recursive: true }),
    )
    expect(io.exitCode).toBe(1)
    expect(await io.stderrStr()).toBe(
      "cp: cannot open '/src/t/nr.txt' for reading: Permission denied\n",
    )
    expect(files.get('/d/t/a.txt')).toEqual(new Uint8Array([1]))
    expect(files.has('/d/t/nr.txt')).toBe(false)
  })
})

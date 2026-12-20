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
import { failed, ok, ScriptedMachine } from '../../../../tests/fixtures/machine.ts'
import { bound, spec } from '../../../../tests/fixtures/machine_files.ts'
import { CHUNK_SIZE } from '../../../io/cooperative.ts'
import { create } from './create.ts'
import { pwrite } from './pwrite.ts'
import { truncate } from './truncate.ts'
import { write, writeCommand } from './write.ts'

const ENC = new TextEncoder()
const DEC = new TextDecoder()

describe('writeCommand', () => {
  it('replaces, appends or stages', () => {
    expect(writeCommand('/tmp/x', false, false)).toBe("cat > '/tmp/x'")
    expect(writeCommand('/tmp/x', true, false)).toBe("cat >> '/tmp/x'")
    const staged = writeCommand('/tmp/x', false, true)
    const name = staged.split(' ')[2] ?? ''
    expect(name.startsWith("'/tmp/x.mirage-")).toBe(true)
    expect(staged).toBe(
      `cat > ${name} && mv -f -- ${name} '/tmp/x' || { rm -f -- ${name}; exit 1; }`,
    )
  })

  it('reads a known size and no more', () => {
    expect(writeCommand('/tmp/x', false, false, 5)).toBe("head -c 5 > '/tmp/x'")
    expect(writeCommand('/tmp/x', true, false, 0)).toBe("head -c 0 >> '/tmp/x'")
    const staged = writeCommand('/tmp/x', false, true, 7)
    const name = staged.split(' ')[4] ?? ''
    expect(staged).toBe(
      `head -c 7 > ${name} && mv -f -- ${name} '/tmp/x' || { rm -f -- ${name}; exit 1; }`,
    )
  })
})

async function* stream(...parts: string[]): AsyncIterable<Uint8Array> {
  for (const part of parts) yield await Promise.resolve(ENC.encode(part))
}

function fed(machine: ScriptedMachine): (string | null)[] {
  return machine.fed.map((d) => (d === null ? null : DEC.decode(d)))
}

describe('write', () => {
  it('counts bytes, so the machine waits for no end', async () => {
    const machine = new ScriptedMachine('box', () => ok())
    const long = 'x'.repeat(CHUNK_SIZE + 1)
    await write(bound([machine]), 'box', spec('/x'), ENC.encode('hello'))
    await write(bound([machine]), 'box', spec('/x'), ENC.encode(long))
    expect(machine.lines).toEqual([
      "head -c 5 > '/tmp/x'",
      `head -c ${String(CHUNK_SIZE + 1)} > '/tmp/x'`,
    ])
    expect(fed(machine)).toEqual(['hello', long])
  })

  it('counts a stream that ends with its first chunk', async () => {
    const machine = new ScriptedMachine('box', () => ok())
    await write(bound([machine]), 'box', spec('/x'), stream('hello'))
    await write(bound([machine]), 'box', spec('/x'), stream(), true)
    expect(machine.lines).toEqual(["head -c 5 > '/tmp/x'", "head -c 0 >> '/tmp/x'"])
    expect(fed(machine)).toEqual(['hello', ''])
  })

  it('streams a longer stream to cat in order', async () => {
    const machine = new ScriptedMachine('box', () => ok())
    await write(bound([machine]), 'box', spec('/x'), stream('a', 'b', 'c'))
    expect(machine.lines).toEqual(["cat > '/tmp/x'"])
    expect(fed(machine)).toEqual(['abc'])
  })

  it('starts no write for a stream that fails as it is read ahead', async () => {
    async function* broken(): AsyncIterable<Uint8Array> {
      yield await Promise.resolve(ENC.encode('a'))
      throw new Error('source gone')
    }
    const machine = new ScriptedMachine('box', () => ok())
    await expect(write(bound([machine]), 'box', spec('/x'), broken())).rejects.toThrow(
      'source gone',
    )
    expect(machine.lines).toEqual([])
  })

  it('closes a stream it read ahead when the machine never takes it', async () => {
    class Unreachable extends ScriptedMachine {
      override connect(): Promise<void> {
        return Promise.reject(new Error('no route'))
      }
    }
    let closed = false
    async function* parts(): AsyncGenerator<Uint8Array> {
      try {
        for (const part of ['a', 'b', 'c']) yield await Promise.resolve(ENC.encode(part))
      } finally {
        closed = true
      }
    }
    const source: AsyncIterable<Uint8Array> = { [Symbol.asyncIterator]: () => parts() }
    const machine = new Unreachable('box', () => ok())
    await expect(write(bound([machine]), 'box', spec('/x'), source)).rejects.toThrow('no route')
    expect(closed).toBe(true)
  })

  it('raises the error a machine refusing it gives', async () => {
    const machine = new ScriptedMachine('box', () =>
      failed('sh: 1: cannot create /tmp/d: Is a directory\n', 2),
    )
    await expect(write(bound([machine]), 'box', spec('/d'), ENC.encode('x'))).rejects.toMatchObject(
      { code: 'EISDIR' },
    )
  })

  it('is refused on a machine without input', async () => {
    const machine = new ScriptedMachine('box', () => ok(), false)
    const accessor = bound([machine])
    await expect(write(accessor, 'box', spec('/x'), ENC.encode('new'))).rejects.toMatchObject({
      code: 'ENOTSUP',
    })
    await expect(pwrite(accessor, 'box', spec('/z'), ENC.encode('AB'), 5)).rejects.toMatchObject({
      code: 'ENOTSUP',
    })
    expect(machine.lines).toEqual([])
  })
})

describe('pwrite, create and truncate', () => {
  it('run one line each', async () => {
    const machine = new ScriptedMachine('box', () => ok())
    const accessor = bound([machine])
    await pwrite(accessor, 'box', spec('/x'), ENC.encode('ab'), 7)
    await create(accessor, 'box', spec('/x'))
    await truncate(accessor, 'box', spec('/x'), 4, true)
    expect(machine.lines).toEqual([
      "head -c 2 | dd of='/tmp/x' seek=7 oflag=seek_bytes conv=notrunc status=none",
      ": >> '/tmp/x'",
      "truncate -c -s 4 -- '/tmp/x'",
    ])
  })

  it('refuse an offset or length that is not a number', async () => {
    const machine = new ScriptedMachine('box', () => ok())
    const accessor = bound([machine])
    const text = '1; touch /tmp/owned' as unknown as number
    await expect(pwrite(accessor, 'box', spec('/x'), ENC.encode('ab'), text)).rejects.toThrow(
      TypeError,
    )
    await expect(truncate(accessor, 'box', spec('/x'), text)).rejects.toThrow(TypeError)
    expect(() => writeCommand('/tmp/x', false, false, text)).toThrow(TypeError)
    expect(machine.lines).toEqual([])
  })
})

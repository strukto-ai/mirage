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

import { runRamCommand } from '../../../tests/fixtures/ram_command.ts'
import { describe, expect, it } from 'vitest'
import { RAMVFS } from './ram.ts'
import { PathSpec } from '../../types.ts'

const ENC = new TextEncoder()
const DEC = new TextDecoder()

async function runUniq(
  vfs: RAMVFS,
  paths: PathSpec[],
  flags: Record<string, string | boolean | number | string[]> = {},
  stdin: Uint8Array | null = null,
): Promise<{ lines: string[]; exitCode: number; stderr: string }> {
  const io = await runRamCommand('uniq', vfs, { paths, flags, stdin })
  const text = await io.stdoutStr()
  const stripped = text.endsWith('\n') ? text.slice(0, -1) : text
  const lines = stripped === '' ? [] : stripped.split('\n')
  const stderr = await io.stderrStr()
  return { lines, exitCode: io.exitCode, stderr }
}

describe('uniq', () => {
  it('removes consecutive duplicate lines', async () => {
    const vfs = new RAMVFS()
    vfs.store.files.set('/tmp/f.txt', ENC.encode('aaa\naaa\nbbb\nccc\nccc'))
    const r = await runUniq(vfs, [PathSpec.fromStrPath('/tmp/f.txt')])
    expect(r.exitCode).toBe(0)
    expect(r.lines).toEqual(['aaa', 'bbb', 'ccc'])
  })

  it('-c prefixes each line with count', async () => {
    const vfs = new RAMVFS()
    vfs.store.files.set('/tmp/f.txt', ENC.encode('aaa\naaa\nbbb\nccc\nccc\nccc'))
    const r = await runUniq(vfs, [PathSpec.fromStrPath('/tmp/f.txt')], { count: true })
    expect(r.lines).toEqual(['      2 aaa', '      1 bbb', '      3 ccc'])
  })

  it('-d shows only duplicated lines', async () => {
    const vfs = new RAMVFS()
    vfs.store.files.set('/tmp/f.txt', ENC.encode('aaa\naaa\nbbb\nccc\nccc'))
    const r = await runUniq(vfs, [PathSpec.fromStrPath('/tmp/f.txt')], { repeated: true })
    expect(r.lines).toEqual(['aaa', 'ccc'])
  })

  it('-d with no duplicates produces empty output', async () => {
    const vfs = new RAMVFS()
    vfs.store.files.set('/tmp/f.txt', ENC.encode('aaa\nbbb\nccc'))
    const r = await runUniq(vfs, [PathSpec.fromStrPath('/tmp/f.txt')], { repeated: true })
    expect(r.lines).toEqual([])
  })

  it('-u shows only unique lines', async () => {
    const vfs = new RAMVFS()
    vfs.store.files.set('/tmp/f.txt', ENC.encode('aaa\naaa\nbbb\nccc\nccc'))
    const r = await runUniq(vfs, [PathSpec.fromStrPath('/tmp/f.txt')], { unique: true })
    expect(r.lines).toEqual(['bbb'])
  })

  it('-c -d combined', async () => {
    const vfs = new RAMVFS()
    vfs.store.files.set('/tmp/f.txt', ENC.encode('aaa\naaa\nbbb\nccc\nccc\nccc'))
    const r = await runUniq(vfs, [PathSpec.fromStrPath('/tmp/f.txt')], {
      count: true,
      repeated: true,
    })
    expect(r.lines).toEqual(['      2 aaa', '      3 ccc'])
  })

  it('empty file produces empty output', async () => {
    const vfs = new RAMVFS()
    vfs.store.files.set('/tmp/f.txt', new Uint8Array())
    const r = await runUniq(vfs, [PathSpec.fromStrPath('/tmp/f.txt')])
    expect(r.lines).toEqual([])
  })

  it('single line is passed through', async () => {
    const vfs = new RAMVFS()
    vfs.store.files.set('/tmp/f.txt', ENC.encode('hello'))
    const r = await runUniq(vfs, [PathSpec.fromStrPath('/tmp/f.txt')])
    expect(r.lines).toEqual(['hello'])
  })

  it('missing stdin and no path uses empty standard input', async () => {
    const vfs = new RAMVFS()
    const r = await runUniq(vfs, [])
    expect(r.exitCode).toBe(0)
    expect(r.lines).toEqual([])
  })

  it('refuses a third operand in a call without a tape', async () => {
    const vfs = new RAMVFS()
    for (const name of ['a', 'b', 'c']) vfs.store.files.set(`/tmp/${name}`, ENC.encode(`${name}\n`))
    const r = await runUniq(
      vfs,
      ['a', 'b', 'c'].map((name) => PathSpec.fromStrPath(`/tmp/${name}`)),
    )
    expect(r.exitCode).toBe(1)
    expect(r.stderr.startsWith("uniq: extra operand '/tmp/c'\n")).toBe(true)
    expect(DEC.decode(vfs.store.files.get('/tmp/b'))).toBe('b\n')
  })

  it('rejects trailing text in numeric options', async () => {
    const vfs = new RAMVFS()
    const r = await runUniq(vfs, [], { skip_fields: '2junk' })
    expect(r.exitCode).toBe(1)
    expect(r.stderr).toBe('uniq: 2junk: invalid number of fields to skip\n')
  })
})

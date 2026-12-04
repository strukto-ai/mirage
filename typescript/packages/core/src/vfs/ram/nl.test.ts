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

import { runRamCommand, runTextCommand } from '../../../tests/fixtures/ram_command.ts'
import { describe, expect, it } from 'vitest'
import { RAMVFS } from './ram.ts'
import { PathSpec } from '../../types.ts'

const ENC = new TextEncoder()

function runNl(
  vfs: RAMVFS,
  paths: PathSpec[],
  flags: Record<string, string | boolean | number | string[]> = {},
  stdin: Uint8Array | null = null,
): Promise<{ out: string; exitCode: number }> {
  return runTextCommand('nl', vfs, { paths, flags, stdin })
}

describe('nl', () => {
  it('numbers non-empty lines by default', async () => {
    const vfs = new RAMVFS()
    vfs.store.files.set('/tmp/f.txt', ENC.encode('hello\n\nworld\n'))
    const r = await runNl(vfs, [PathSpec.fromStrPath('/tmp/f.txt')])
    expect(r.exitCode).toBe(0)
    const lines = r.out.split('\n')
    expect(lines[0]).toContain('1')
    expect(lines[0]).toContain('hello')
    expect(lines[1]?.trim()).toBe('')
    expect(lines[2]).toContain('2')
    expect(lines[2]).toContain('world')
  })

  it('-b a numbers all lines including empty', async () => {
    const vfs = new RAMVFS()
    vfs.store.files.set('/tmp/f.txt', ENC.encode('hello\n\nworld\n'))
    const r = await runNl(vfs, [PathSpec.fromStrPath('/tmp/f.txt')], { body_numbering: 'a' })
    const lines = r.out.split('\n')
    expect(lines[0]).toContain('1')
    expect(lines[1]).toContain('2')
    expect(lines[2]).toContain('3')
  })

  it('-b n emits no line numbers', async () => {
    const vfs = new RAMVFS()
    vfs.store.files.set('/tmp/f.txt', ENC.encode('hello\nworld\n'))
    const r = await runNl(vfs, [PathSpec.fromStrPath('/tmp/f.txt')], { body_numbering: 'n' })
    const lines = r.out.split('\n')
    for (const line of lines) {
      if (line === '') continue
      expect(line.trimStart().startsWith('hello') || line.trimStart().startsWith('world')).toBe(
        true,
      )
    }
  })

  it('-w width and -s separator', async () => {
    const vfs = new RAMVFS()
    vfs.store.files.set('/tmp/f.txt', ENC.encode('hello\n'))
    const r = await runNl(vfs, [PathSpec.fromStrPath('/tmp/f.txt')], {
      number_width: '3',
      number_separator: ':',
    })
    expect(r.out).toContain('  1:hello')
  })

  it('-v start and -i increment', async () => {
    const vfs = new RAMVFS()
    vfs.store.files.set('/tmp/f.txt', ENC.encode('a\nb\nc\n'))
    const r = await runNl(vfs, [PathSpec.fromStrPath('/tmp/f.txt')], {
      starting_line_number: '10',
      line_increment: '5',
    })
    const lines = r.out.split('\n')
    expect(lines[0]).toContain('10')
    expect(lines[1]).toContain('15')
    expect(lines[2]).toContain('20')
  })

  it('reads from stdin when no path', async () => {
    const vfs = new RAMVFS()
    const r = await runNl(vfs, [], {}, ENC.encode('x\ny\n'))
    expect(r.exitCode).toBe(0)
    const lines = r.out.split('\n')
    expect(lines[0]).toContain('1')
    expect(lines[0]).toContain('x')
    expect(lines[1]).toContain('2')
    expect(lines[1]).toContain('y')
  })

  it('no stdin with no path reads empty input', async () => {
    const vfs = new RAMVFS()
    const io = await runRamCommand('nl', vfs)
    expect(io.exitCode).toBe(0)
    expect((await io.materializeStdout()).length).toBe(0)
  })
})

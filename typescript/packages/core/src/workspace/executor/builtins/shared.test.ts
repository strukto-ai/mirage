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
import { IOResult } from '../../../io/types.ts'
import { RAMVFS } from '../../../vfs/ram/ram.ts'
import { MountMode, PathSpec } from '../../../types.ts'
import { Workspace } from '../../workspace/workspace.ts'
import { PolicyDenied } from '../../../policy/errors.ts'
import { SessionState } from '../../session/session.ts'
import { sessionView } from '../../session/state.ts'
import { IDENTIFIER_RE } from './constants.ts'
import {
  absPath,
  countOperand,
  expandOperands,
  fail,
  finish,
  isCountWord,
  isValidName,
  ok,
  readonlyRefusal,
  recordDelimiter,
  refusal,
  requireView,
  standardAnswer,
} from './shared.ts'

const DEC = new TextDecoder()

function stderrOf(io: IOResult): string {
  return io.stderr === null ? '' : DEC.decode(io.stderr as Uint8Array)
}

describe('builtins/shared: the result triple', () => {
  it('ok carries stdout and a clean node', () => {
    const [out, io, node] = ok('ln', new TextEncoder().encode('x\n'))
    expect(out === null ? '' : DEC.decode(out as Uint8Array)).toBe('x\n')
    expect(io.exitCode).toBe(0)
    expect(node.command).toBe('ln')
    expect(node.exitCode).toBe(0)
    expect(node.stderr).toEqual(new Uint8Array())
  })

  it('fail puts the message on both the IOResult and the node', () => {
    const [out, io, node] = fail('chmod', 'chmod: missing operand\n', 2)
    expect(out).toBeNull()
    expect(io.exitCode).toBe(2)
    expect(stderrOf(io)).toBe('chmod: missing operand\n')
    expect(node.exitCode).toBe(2)
    expect(DEC.decode(node.stderr)).toBe('chmod: missing operand\n')
  })

  it('finish with no errors keeps the carried result and exits 0', () => {
    const counted = { path: PathSpec.fromStrPath('/data/f.txt'), run: 0, values: [1] }
    const io = new IOResult({ records: [counted] })
    const [out, resultIo, node] = finish('touch', [], io)
    expect(out).toBeNull()
    expect(resultIo.exitCode).toBe(0)
    expect(resultIo.records).toEqual([counted])
    expect(node.exitCode).toBe(0)
    expect(node.stderr).toEqual(new Uint8Array())
  })

  it('finish joins the operand errors and exits 1', () => {
    const [, io, node] = finish('chown', ['a\n', 'b\n'])
    expect(io.exitCode).toBe(1)
    expect(stderrOf(io)).toBe('a\nb\n')
    expect(DEC.decode(node.stderr)).toBe('a\nb\n')
  })
})

describe('builtins/shared: standardAnswer', () => {
  // GNU chown answers --help before it reads an operand, but an unknown
  // option ahead of it is refused first, as getopt reaches that one first.
  it('answers a help request unless an option error comes first', () => {
    const asked = standardAnswer('chown', ['--help'])
    expect(asked).not.toBeNull()
    const [out, io] = asked ?? [null, new IOResult({ exitCode: 1 })]
    expect(io.exitCode).toBe(0)
    expect(DEC.decode(out as Uint8Array)).toContain('chown')
    expect(standardAnswer('chown', ['--bogus', '--help'])).toBeNull()
    expect(standardAnswer('chown', ['0', '/f'])).toBeNull()
  })
})

describe('builtins/shared: operands and flags', () => {
  it('absPath resolves a relative operand against the cwd', () => {
    expect(absPath(PathSpec.fromStrPath('/data/f.txt'), '/tmp')).toBe('/data/f.txt')
    expect(absPath('f.txt', '/data')).toBe('/data/f.txt')
  })
})

describe('builtins/shared: expandOperands', () => {
  it('expands a pattern per mount and passes a plain path through', async () => {
    const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
    await ws.shell('echo a > /data/a.txt && echo b > /data/b.txt')
    const globSpec = new PathSpec({
      virtual: '/data/*.txt',
      directory: '/data/',
      pattern: '*.txt',
      resolved: false,
      vfsPath: '*.txt',
    })
    const dispatch = ws.registry.dispatch
    if (dispatch === null) throw new Error('no dispatcher wired')
    const expanded = await expandOperands(ws.namespace, dispatch, [globSpec, '/data/c.md'])
    expect(expanded.map((p) => p.virtual).sort()).toEqual([
      '/data/a.txt',
      '/data/b.txt',
      '/data/c.md',
    ])
    await ws.close()
  })
})

describe('builtins/shared: the session helpers', () => {
  it('requireView returns the threaded view', () => {
    const session = new SessionState({ sessionId: 's1' })
    const view = sessionView(session)
    expect(requireView(view)).toBe(view)
  })

  it('requireView refuses a missing view', () => {
    expect(() => requireView(null)).toThrow(/gated session view/)
  })

  it('refusal speaks in the builtin voice', () => {
    const [out, io, node] = refusal('export', new PolicyDenied('X: refused', 'X'))
    expect(out).toBeNull()
    expect(io.exitCode).toBe(1)
    expect(stderrOf(io)).toBe('X: refused\n')
    expect(node.command).toBe('export')
  })

  it('readonlyRefusal names the variable', () => {
    const [out, io, node] = readonlyRefusal('read', 'X')
    expect(out).toBeNull()
    expect(io.exitCode).toBe(1)
    expect(stderrOf(io)).toBe('bash: X: readonly variable\n')
    expect(node.command).toBe('read')
  })

  it('isValidName / isCountWord', () => {
    expect(isValidName('_x9')).toBe(true)
    expect(isValidName('9x')).toBe(false)
    expect(isValidName('a-b')).toBe(false)
    expect(isValidName('')).toBe(false)
    expect(IDENTIFIER_RE.test('abc')).toBe(true)
    expect(isCountWord('3')).toBe(true)
    expect(isCountWord('-3')).toBe(true)
    expect(isCountWord('+3')).toBe(true)
    expect(isCountWord('x')).toBe(false)
    expect(isCountWord('-')).toBe(false)
  })
})

// bash 5.2 stops `read -d` and `mapfile -d` at the first byte of the argument,
// not its first character. Mirrors test_shared.py.
it.each([
  [null, 10],
  ['', 0],
  [':', 0x3a],
  ['ab', 0x61],
  [String.fromCharCode(0xdcff), 0xff],
  [String.fromCharCode(0xe9), 0xc3],
])('record delimiter of %j is its first byte', (text, delimiter) => {
  expect(recordDelimiter(text)).toBe(delimiter)
})

// A count option takes a run of ASCII digits and nothing else. Mirrors test_shared.py.
it.each([
  ['0', 0],
  ['12', 12],
  ['', null],
  ['-1', null],
  ['+3', null],
  [' 3', null],
  [String.fromCharCode(0x663), null],
  [String.fromCharCode(0xb2), null],
])('count operand of %j is %j', (text, count) => {
  expect(countOperand(text)).toBe(count)
})

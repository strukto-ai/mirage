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

// Pinned against bash 5.2.37. Mirrors
// python/tests/workspace/executor/builtins/alias/test_alias.py.

import { describe, expect, it } from 'vitest'
import { RAMVFS } from '../../../../vfs/ram/ram.ts'
import { MountMode } from '../../../../types.ts'
import { stderrStr, stdoutStr } from '../../../../../tests/workspace/fixtures/workspace_fixture.ts'
import { Workspace } from '../../../workspace/workspace.ts'
import { applyStateDict, toStateDict } from '../../../snapshot/state.ts'

describe('alias', () => {
  // Pinned against bash 5.2.37: an alias is tried before a reserved word where
  // a command starts, but inside its own text, which it never expands again,
  // its name is the reserved word.
  it.each([
    ["fi='echo F'", 'fi', 'F\n', 0],
    ["fi='echo F; fi'", 'fi', '', 2],
    ["fi='echo ☕; fi'", 'fi', '', 2],
    ["c='echo C; fi ' fi='echo F'", 'c fi', 'C\nF echo F\n', 0],
    ["c='echo C; ' fi='echo F; fi'", 'c fi', '', 2],
    ["c='echo A; \\\n ' fi='fi; echo F'", 'c fi', '', 2],
    ["fi='echo SAFE; : <<EOF; fi ' x=$':\\nbody\\nEOF\\n'", 'fi x', '', 2],
  ])('runs alias %s as %j spelled as a reserved word', async (aliases, line, out, code) => {
    const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
    await ws.shell(`shopt -s expand_aliases; alias ${aliases}`)
    const io = await ws.shell(line)
    expect([stdoutStr(io), io.exitCode]).toEqual([out, code])
  })

  // Pinned against bash 5.2.37: only a definition checks the name.
  it.each([
    ["alias 'a b=1'", '', "bash: line 1: alias: `a b': invalid alias name\n", 1],
    [
      "alias 'a b' 'a/b'",
      '',
      'bash: line 1: alias: a b: not found\nbash: line 1: alias: a/b: not found\n',
      1,
    ],
    ["alias x=1; alias 'a b' x", "alias x='1'\n", 'bash: line 1: alias: a b: not found\n', 1],
  ])(
    'calls a bad name invalid when defined and only missing when looked up: %s',
    async (line, out, err, code) => {
      const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
      const io = await ws.shell(line)
      expect([stdoutStr(io), stderrStr(io), io.exitCode]).toEqual([out, err, code])
      await ws.close()
    },
  )

  // Pinned against bash 5.2.37: `-p` over an empty table is done before its
  // operands, so it neither defines `k` nor misses `nope`; with one alias
  // defined it lists, then reads them.
  it.each([
    ['alias -p k=1; alias', '', '', 0],
    ['alias -p nope', '', '', 0],
    ['alias x=1; alias -p k=2; alias', "alias x='1'\nalias k='2'\nalias x='1'\n", '', 0],
    ['alias x=1; alias -p nope', "alias x='1'\n", 'bash: line 1: alias: nope: not found\n', 1],
  ])('reads no operand under -p with no alias defined: %s', async (line, out, err, code) => {
    const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
    const io = await ws.shell(line)
    expect([stdoutStr(io), stderrStr(io), io.exitCode]).toEqual([out, err, code])
    await ws.close()
  })

  it('keeps the arguments of an alias after a non-ASCII assignment', async () => {
    const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
    await ws.shell("shopt -s expand_aliases; alias e='echo E'")
    const io = await ws.shell('X=☕ e arg')
    expect([stdoutStr(io), io.exitCode]).toEqual(['E arg\n', 0])
  })

  // Pinned against bash 5.2.37: the body is read when the function is
  // defined, so an alias from the same row stays a plain word.
  it.each([
    [["alias a='echo works'\nf() { a; }\nf"], 'works\n', 0],
    [["alias a='echo x'; f() { a; }; f"], '', 127],
    [["alias a='echo x'; f() { a; }", 'f'], '', 127],
    [["alias a='echo nested'\ng() { a; }\nf() { g; }\nf"], 'nested\n', 0],
  ])('reads aliases where a function was defined: %j', async (lines, out, code) => {
    const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
    await ws.shell('shopt -s expand_aliases')
    let io = await ws.shell(':')
    for (const line of lines) io = await ws.shell(line)
    expect([stdoutStr(io), io.exitCode]).toEqual([out, code])
  })

  // A call with overrides runs on a fork, which carries the parse count,
  // the alias marks and where each function was defined, so it reads the
  // aliases a plain call reads.
  it.each([
    [["alias a='echo works'", 'f() { a; }'], 'works\n', 0],
    [["alias a='echo x'; f() { a; }"], '', 127],
  ])('reads the same aliases in a call with its own env or cwd: %j', async (lines, out, code) => {
    const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
    await ws.shell('shopt -s expand_aliases')
    for (const line of lines) await ws.shell(line)
    for (const opts of [{}, { env: {} }, { cwd: '/data' }]) {
      const io = await ws.shell('f', opts)
      expect([stdoutStr(io), io.exitCode]).toEqual([out, code])
    }
  })

  // A function expands the aliases its definition saw; `$( )` reads them as
  // they are when it runs.
  it('keeps the aliases a function definition saw', async () => {
    const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
    await ws.shell("shopt -s expand_aliases; alias a='echo 1'")
    await ws.shell('f() { a; }; g() { x=$(a); echo "[$x]"; }')
    await ws.shell("alias a='echo 2'")
    let io = await ws.shell('f; g')
    expect([stdoutStr(io), io.exitCode]).toEqual(['1\n[2]\n', 0])
    io = await ws.shell('unalias a; f')
    expect([stdoutStr(io), io.exitCode]).toEqual(['1\n', 0])
    // What a read kept of the aliases it changed ends with the line.
    expect(ws.getSession(ws.sessionManager.defaultId).aliasMarks.size).toBe(0)
  })

  // Checkout restores the table but not where the live definitions were
  // made, so a restored body runs as a parse of its own and reads the
  // aliases as they are, even after the same text was defined again.
  // Checkout restores the aliases and each definition's alias view, not the
  // live sites: a restored body runs the aliases its definition saw, even
  // after the same text was defined again under others.
  it('does not read the replaced site after a checkout', async () => {
    const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
    for (const line of ['shopt -s expand_aliases', "alias a='echo 1'", 'f() { a; }'])
      await ws.shell(line)
    const state = await toStateDict(ws)
    for (const line of ["alias a='echo 2'", 'f() { a; }', "alias a='echo 3'"]) await ws.shell(line)
    await applyStateDict(ws, state)
    const io = await ws.shell('f')
    expect([stdoutStr(io), io.exitCode]).toEqual(['1\n', 0])
  })
})

it('ends alias guards after a failed invocation', async () => {
  const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
  try {
    await ws.shell("shopt -s expand_aliases; alias e='echo A; e' fi='fi'")
    expect((await ws.shell('e')).exitCode).toBe(127)
    expect((await ws.shell('fi')).exitCode).toBe(2)
    await ws.shell("alias e='echo OK;' fi='echo F;'")
    for (const [line, out] of [
      ['e e', 'OK\nOK\n'],
      ['fi fi', 'F\nF\n'],
    ] as const) {
      const io = await ws.shell(line)
      expect([stdoutStr(io), io.exitCode]).toEqual([out, 0])
    }
  } finally {
    await ws.close()
  }
})

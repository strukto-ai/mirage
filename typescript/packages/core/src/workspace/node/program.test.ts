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

import { afterEach, describe, expect, it, vi } from 'vitest'
import { RAMVFS } from '../../vfs/ram/ram.ts'
import { MountMode } from '../../types.ts'
import { stderrStr } from '../../../tests/workspace/fixtures/workspace_fixture.ts'
import { Workspace } from '../workspace/workspace.ts'
import { Shell } from '../../rs/wasm/shell.ts'

async function makeWs(): Promise<Workspace> {
  const ws = new Workspace({ '/': new RAMVFS() }, { mode: MountMode.WRITE })
  await ws.shell('mkdir -p /data/sub')
  await ws.shell('echo hi > /data/sub/x.txt')
  await ws.shell('cd /data')
  return ws
}

describe('drain error spelling', () => {
  it('respells a relative operand as typed', async () => {
    // cat of a directory errors on the first lazy pull, past the eager
    // chokepoint; the drain must still report the operand as typed.
    const ws = await makeWs()
    const io = await ws.shell('cat sub')
    expect(io.exitCode).toBe(1)
    expect(stderrStr(io)).toMatch(/^cat: sub: /)
  })

  it('keeps an absolute operand absolute', async () => {
    const ws = await makeWs()
    const io = await ws.shell('cat /data/sub')
    expect(io.exitCode).toBe(1)
    expect(stderrStr(io)).toMatch(/^cat: \/data\/sub: /)
  })

  it('eager errors respell the relative operand', async () => {
    const ws = await makeWs()
    const io = await ws.shell('cat sub/missing.txt')
    expect(io.exitCode).toBe(1)
    expect(stderrStr(io)).toBe('cat: sub/missing.txt: No such file or directory\n')
  })
})

describe('a line on the shell', () => {
  const dec = (bytes: Uint8Array | null | undefined): string =>
    new TextDecoder().decode(bytes ?? new Uint8Array())

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('runs a quick line on the shell and hands back what it cannot', async () => {
    // A line of quick statements runs on the shell; `read` with no line ready
    // goes back mid-line, and the line's own loop runs on from it, what ran
    // before kept in its place.
    const runs = vi.spyOn(Shell.prototype, 'runList')
    const ws = new Workspace({ '/': new RAMVFS() }, { mode: MountMode.WRITE })
    try {
      const whole = await ws.shell('x=1; echo "a$x"; [ $x = 1 ]; echo $?')
      const part = await ws.shell('echo b; read r; echo c$? $x')
      expect(runs).toHaveBeenCalledTimes(2)
      expect([dec(whole.stdout), whole.exitCode]).toEqual(['a1\n0\n', 0])
      expect([dec(part.stdout), part.exitCode]).toEqual(['b\nc1 1\n', 0])
    } finally {
      await ws.close()
    }
  })

  it('runs the head of a line run as a program as the program', async () => {
    // `env` and `xargs` exec their command, so the line they run is no
    // shell's: printf there is the program, which warns of what is left.
    const ws = new Workspace({ '/': new RAMVFS() }, { mode: MountMode.WRITE })
    try {
      for (const line of ["env printf 'x\\n' a", "echo a | xargs printf 'x\\n'"]) {
        const io = await ws.shell(line)
        expect(dec(io.stdout), line).toBe('x\n')
        expect(stderrStr(io), line).toContain('excess arguments')
      }
    } finally {
      await ws.close()
    }
  })

  it('runs a line statement by statement while a signal waits', async () => {
    // A signal that arrived before the line waits for its first statement to
    // end, so the shell does not take the line: the action's `exit` ends it
    // there, `b` never runs, and the EXIT action does.
    const ws = new Workspace({ '/': new RAMVFS() }, { mode: MountMode.WRITE })
    try {
      await ws.shell("trap 'exit 7' USR1; trap 'echo EXIT' EXIT")
      ws.getSession(ws.defaultSessionId).pendingSignals.add(10)
      const io = await ws.shell('echo a; echo b')
      expect([dec(io.stdout), stderrStr(io), io.exitCode]).toEqual(['a\nEXIT\n', '', 7])
    } finally {
      await ws.close()
    }
  })

  it('ends the shell on an exit in a trap after a line on the shell', async () => {
    // A signal that arrives while the shell runs the line has its action run
    // once the shell hands the line back; an `exit` there ends the shell as
    // it does after any statement, the EXIT action included.
    const ws = new Workspace({ '/': new RAMVFS() }, { mode: MountMode.WRITE })
    try {
      await ws.shell("trap 'exit 7' USR1; trap 'echo EXIT' EXIT")
      const session = ws.getSession(ws.defaultSessionId)
      // eslint-disable-next-line @typescript-eslint/unbound-method
      const runList = Shell.prototype.runList
      vi.spyOn(Shell.prototype, 'runList').mockImplementation(function (this: Shell, statements) {
        session.pendingSignals.add(10)
        return runList.call(this, statements)
      })
      const io = await ws.shell('echo a; echo b')
      expect([dec(io.stdout), stderrStr(io), io.exitCode]).toEqual(['a\nb\nEXIT\n', '', 7])
    } finally {
      await ws.close()
    }
  })
})

describe('an exit and the EXIT action', () => {
  it.each([
    [
      "trap 'echo T; exit 7' USR1; trap 'echo EXIT' EXIT; kill -USR1 $$; echo a",
      'T\nEXIT\n',
      '',
      7,
    ],
    [
      "trap 'echo T >&2; exit 7' USR1; trap 'echo EXIT >&2' EXIT; kill -USR1 $$",
      '',
      'T\nEXIT\n',
      7,
    ],
    [
      "trap 'echo E >&2' EXIT; exit foo",
      '',
      'bash: line 1: exit: foo: numeric argument required\nE\n',
      2,
    ],
    [
      "(trap 'echo E >&2' EXIT; exit foo) 2>&1",
      'bash: line 1: exit: foo: numeric argument required\nE\n',
      '',
      2,
    ],
    [
      "(trap 'echo T >&2; exit 7' USR1; trap 'echo EXIT >&2' EXIT; kill -USR1 $BASHPID) 2>&1",
      'T\nEXIT\n',
      '',
      7,
    ],
  ])(
    'lands what the exit wrote before the EXIT action runs: %s',
    async (line, out, err, status) => {
      // A trap action's output and exit's own diagnostic go out first, then
      // the EXIT action writes, as bash orders them.
      const ws = new Workspace({ '/': new RAMVFS() }, { mode: MountMode.WRITE })
      try {
        const result = await ws.shell(line)
        expect(result.stdoutText).toBe(out)
        expect(result.stderrText).toBe(err)
        expect(result.exitCode).toBe(status)
      } finally {
        await ws.close()
      }
    },
  )
})

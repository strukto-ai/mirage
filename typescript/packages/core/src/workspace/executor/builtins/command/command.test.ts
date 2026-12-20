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

import { describe, expect, it, vi } from 'vitest'
import { CallStack } from '../../../../shell/call_stack.ts'
import { JobConsole } from '../../../../shell/console/job_console.ts'
import { IOResult, materialize } from '../../../../io/types.ts'
import type { ByteSource } from '../../../../io/types.ts'
import { ToolRegistry } from '../../../tools/registry.ts'
import type { MountRegistry } from '../../../mount/registry.ts'
import { SessionState } from '../../../session/session.ts'
import { handleCommandBuiltin } from './command.ts'
import type { FileStat, PathSpec } from '../../../../types.ts'
import { MountMode } from '../../../../types.ts'
import { RAMVFS } from '../../../../vfs/ram/ram.ts'
import { Workspace } from '../../../workspace/workspace.ts'
import { stdoutStr } from '../../../../../tests/workspace/fixtures/workspace_fixture.ts'

const MOUNT_COMMANDS = new Set(['cat', 'grep', 'ls', 'jq'])

function makeRegistry(): MountRegistry {
  return {
    runtimeEntries: [],
    runtimeBindings: {},
    mountForCommand: (name: string): unknown => (MOUNT_COMMANDS.has(name) ? {} : null),
    tools: new ToolRegistry(),
  } as unknown as MountRegistry
}

function makeSession(): SessionState {
  return new SessionState({ sessionId: 's1' })
}

async function body(out: ByteSource | null): Promise<string> {
  if (out === null) return ''
  const buf = out instanceof Uint8Array ? out : await materialize(out as AsyncIterable<Uint8Array>)
  return new TextDecoder().decode(buf)
}

function decode(b: Uint8Array | null): string {
  return b === null ? '' : new TextDecoder().decode(b)
}

describe('command option handling', () => {
  it.each([
    [['-vV', 'cd'], 'cd is a shell builtin\n'],
    [['-Vv', 'cd'], 'cd\n'],
    [['-pv', 'cd'], 'cd\n'],
  ])('last of -v/-V wins and -p is inert: %s', async (args, expected) => {
    const [out] = await handleCommandBuiltin(vi.fn(), args, makeSession(), makeRegistry())
    expect(await body(out)).toBe(expected)
  })

  it('leaves a flag after the target name to the target', async () => {
    const shell = vi.fn(() => Promise.resolve(new IOResult()))
    await handleCommandBuiltin(shell, ['ls', '-l'], makeSession(), makeRegistry())
    expect(shell).toHaveBeenCalledWith('ls -l', expect.anything())
  })
})

describe('handleCommandBuiltin -v/-V', () => {
  it('-v prints a program file and a builtin bare', async () => {
    // bash 5.2: the file PATH finds, and the bare name for one of bash's
    // builtins, echo included though it has a file too.
    const [out, io] = await handleCommandBuiltin(
      vi.fn(),
      ['-v', 'cat', 'cd', 'echo'],
      makeSession(),
      makeRegistry(),
    )
    expect(await body(out)).toBe('/usr/bin/cat\ncd\necho\n')
    expect(io.exitCode).toBe(0)
  })

  it('-v on a keyword prints the keyword', async () => {
    const [out, io] = await handleCommandBuiltin(
      vi.fn(),
      ['-v', 'if'],
      makeSession(),
      makeRegistry(),
    )
    expect(await body(out)).toBe('if\n')
    expect(io.exitCode).toBe(0)
  })

  it('-v not-found is silent with rc 1', async () => {
    const [out, io] = await handleCommandBuiltin(
      vi.fn(),
      ['-v', 'nope_xyz'],
      makeSession(),
      makeRegistry(),
    )
    expect(out).toBeNull()
    expect(io.exitCode).toBe(1)
    expect(decode(await materialize(io.stderr))).toBe('')
  })

  it('-v multi-name exits 0 if any found', async () => {
    const [out, io] = await handleCommandBuiltin(
      vi.fn(),
      ['-v', 'ls', 'nope_xyz', 'cat'],
      makeSession(),
      makeRegistry(),
    )
    expect(await body(out)).toBe('/usr/bin/ls\n/usr/bin/cat\n')
    expect(io.exitCode).toBe(0)
  })

  it('-v multi-name exits 1 if none found', async () => {
    const [, io] = await handleCommandBuiltin(
      vi.fn(),
      ['-v', 'nope1', 'nope2'],
      makeSession(),
      makeRegistry(),
    )
    expect(io.exitCode).toBe(1)
  })

  it('-V verbose line for a builtin', async () => {
    const [out, io] = await handleCommandBuiltin(
      vi.fn(),
      ['-V', 'cd'],
      makeSession(),
      makeRegistry(),
    )
    expect(await body(out)).toBe('cd is a shell builtin\n')
    expect(io.exitCode).toBe(0)
  })

  it('-V verbose line for a keyword', async () => {
    const [out] = await handleCommandBuiltin(vi.fn(), ['-V', 'if'], makeSession(), makeRegistry())
    expect(await body(out)).toBe('if is a shell keyword\n')
  })

  it('-V not-found warns on stderr with rc 1', async () => {
    const [out, io] = await handleCommandBuiltin(
      vi.fn(),
      ['-V', 'nope_xyz'],
      makeSession(),
      makeRegistry(),
    )
    expect(out).toBeNull()
    expect(decode(await materialize(io.stderr))).toBe('bash: command: nope_xyz: not found\n')
    expect(io.exitCode).toBe(1)
  })

  it('-V warns for a missing name while exiting 0', async () => {
    // bash prints the diagnostic and still exits 0 when another name
    // resolved: the status and the stderr are independent.
    const [out, io] = await handleCommandBuiltin(
      vi.fn(),
      ['-V', 'cd', 'nope_xyz'],
      makeSession(),
      makeRegistry(),
    )
    expect(await body(out)).toBe('cd is a shell builtin\n')
    expect(decode(await materialize(io.stderr))).toBe('bash: command: nope_xyz: not found\n')
    expect(io.exitCode).toBe(0)
  })

  it('last of -vV/-Vv wins for output shape', async () => {
    const [vOut] = await handleCommandBuiltin(
      vi.fn(),
      ['-Vv', 'cat'],
      makeSession(),
      makeRegistry(),
    )
    expect(await body(vOut)).toBe('/usr/bin/cat\n')
    const [bigVOut] = await handleCommandBuiltin(
      vi.fn(),
      ['-vV', 'cat'],
      makeSession(),
      makeRegistry(),
    )
    expect(await body(bigVOut)).toBe('cat is /usr/bin/cat\n')
  })
})

describe('handleCommandBuiltin errors and no-op', () => {
  it('invalid option exits 2 with usage', async () => {
    const [, io] = await handleCommandBuiltin(vi.fn(), ['-x', 'ls'], makeSession(), makeRegistry())
    expect(io.exitCode).toBe(2)
    expect(decode(await materialize(io.stderr))).toBe(
      'bash: command: -x: invalid option\ncommand: usage: command [-pVv] command [arg ...]\n',
    )
  })

  it('no args exits 0', async () => {
    const [, io] = await handleCommandBuiltin(vi.fn(), [], makeSession(), makeRegistry())
    expect(io.exitCode).toBe(0)
  })

  it('-v with no name exits 0', async () => {
    const [, io] = await handleCommandBuiltin(vi.fn(), ['-v'], makeSession(), makeRegistry())
    expect(io.exitCode).toBe(0)
  })
})

describe('handleCommandBuiltin run mode', () => {
  it('joins operands and runs them', async () => {
    const shell = vi.fn(() =>
      Promise.resolve(new IOResult({ stdout: new TextEncoder().encode('hello\n') })),
    )
    const [out, io] = await handleCommandBuiltin(
      shell,
      ['echo', 'hello'],
      makeSession(),
      makeRegistry(),
    )
    expect(shell).toHaveBeenCalledWith('echo hello', expect.objectContaining({ sessionId: 's1' }))
    expect(io.exitCode).toBe(0)
    expect(await body(out)).toBe('hello\n')
  })

  it('shell-quotes operands so they survive re-parsing', async () => {
    const shell = vi.fn(() => Promise.resolve(new IOResult()))
    await handleCommandBuiltin(shell, ['echo', 'a b', '$x'], makeSession(), makeRegistry())
    expect(shell).toHaveBeenCalledWith("echo 'a b' '$x'", expect.anything())
  })

  it('quotes a head an alias would expand', async () => {
    const shell = vi.fn(() => Promise.resolve(new IOResult()))
    const session = makeSession()
    session.aliases.echo = 'echo E'
    await handleCommandBuiltin(shell, ['echo', 'x'], session, makeRegistry())
    session.shopts.expand_aliases = true
    await handleCommandBuiltin(shell, ['echo', 'x'], session, makeRegistry())
    expect(shell).toHaveBeenNthCalledWith(1, 'echo x', expect.anything())
    expect(shell).toHaveBeenNthCalledWith(2, "'echo' x", expect.anything())
    expect(session.aliases).toEqual({ echo: 'echo E' })
  })

  it('forwards pipe stdin to the inner command', async () => {
    const shell = vi.fn(() => Promise.resolve(new IOResult()))
    const piped = new TextEncoder().encode('piped\n')
    await handleCommandBuiltin(shell, ['cat'], makeSession(), makeRegistry(), piped)
    expect(shell).toHaveBeenCalledWith('cat', expect.objectContaining({ stdin: piped }))
  })

  it('writes where the statement writes', async () => {
    // The target writes into the statement's sink as it runs, as eval's line
    // does, so `command yes | head -n1` ends once head has its line.
    const shell = vi.fn(() => Promise.resolve(new IOResult()))
    const sink = new JobConsole()
    await handleCommandBuiltin(
      shell,
      ['cat'],
      makeSession(),
      makeRegistry(),
      null,
      null,
      undefined,
      new Map(),
      new Map(),
      sink,
    )
    expect(shell).toHaveBeenCalledWith('cat', expect.objectContaining({ sink }))
  })

  it("runs the target in the caller's frames", async () => {
    const shell = vi.fn(() => Promise.resolve(new IOResult()))
    const frames = new CallStack()
    await handleCommandBuiltin(
      shell,
      ['eval', 'exit 7'],
      makeSession(),
      makeRegistry(),
      null,
      frames,
    )
    expect(shell).toHaveBeenCalledWith(
      "eval 'exit 7'",
      expect.objectContaining({ callStack: frames }),
    )
  })

  it('masks a shadowing function for the inner run and restores it', async () => {
    const session = makeSession()
    const fnBody = 'cat() { :; }'
    session.functions.cat = fnBody
    let maskedDuringCall = false
    const shell = vi.fn(() => {
      maskedDuringCall = !('cat' in session.functions)
      return Promise.resolve(new IOResult())
    })
    await handleCommandBuiltin(shell, ['cat'], session, makeRegistry())
    expect(maskedDuringCall).toBe(true)
    expect(session.functions.cat).toBe(fnBody)
  })

  it.each([
    ['echo', true],
    ['timeout', true],
    ['cd', false],
    ['unset', false],
  ] as const)('masks a %s function where it shadows the builtin: %s', async (name, masked) => {
    const session = makeSession()
    const fnBody = `${name}() { :; }`
    session.functions[name] = fnBody
    let maskedDuringCall = false
    const shell = vi.fn(() => {
      maskedDuringCall = !(name in session.functions)
      return Promise.resolve(new IOResult())
    })
    await handleCommandBuiltin(shell, [name], session, makeRegistry())
    expect(maskedDuringCall).toBe(masked)
    expect(session.functions[name]).toBe(fnBody)
  })
})

/** A store that records each path it is asked to stat. */
class Seen extends RAMVFS {
  readonly statted: string[] = []

  override stat(path: PathSpec): Promise<FileStat> {
    this.statted.push(path.virtual)
    return super.stat(path)
  }
}

// `command -p name args` searches the standard PATH for the name alone: its
// arguments are not commands. Mirrors python's test_command.py.
describe('command -p', () => {
  it('searches the standard PATH for the name only', async () => {
    const bin = new Seen()
    const ws = new Workspace({ '/bin': bin, '/data': new RAMVFS() }, { mode: MountMode.EXEC })
    await ws.shell('echo hi > /data/setup.py')
    bin.statted.length = 0
    const io = await ws.shell('cd /data && command -p cat setup.py')
    expect([stdoutStr(io), io.exitCode]).toEqual(['hi\n', 0])
    expect(bin.statted).not.toContain('/bin/setup.py')
    expect(bin.statted).toContain('/bin/cat')
    await ws.close()
  })
})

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
import { CommandSpec } from '../commands/spec/types.ts'
import { CLIHandler } from '../commands/cli/types.ts'

import { describe, expect, it } from 'vitest'
import { CLI } from '../commands/cli/types.ts'
import { IOResult } from '../io/types.ts'
import { RAMVFS } from '../vfs/ram/ram.ts'
import { Limit, MountMode, OnExceed } from '../types.ts'
import { Mount } from './mount/spec.ts'
import { SessionState } from './session/session.ts'
import { Workspace } from './workspace/workspace.ts'

const DEC = new TextDecoder()
const ENC = new TextEncoder()

function buildWs(nLines: number): Workspace {
  const ram = new RAMVFS()
  const body = Array.from({ length: nLines }, (_, i) => `line${String(i)}\n`).join('')
  ram.store.files.set('/big.txt', ENC.encode(body))
  return new Workspace({ '/': ram }, { mode: MountMode.WRITE })
}

function overrideLimit(ws: Workspace, name: string, sg: Limit): void {
  for (const m of ws.registry.allMounts()) m.commandLimits.set(name, sg)
}

async function runCmd(
  ws: Workspace,
  cmd: string,
): Promise<{ code: number; out: string; err: string }> {
  try {
    const res = await ws.shell(cmd)
    return { code: res.exitCode, out: DEC.decode(res.stdout), err: DEC.decode(res.stderr) }
  } finally {
    await ws.close()
  }
}

describe('Workspace command limit', () => {
  it('cat truncates at default 2000 lines', async () => {
    const ws = buildWs(2500)
    const { code, out, err } = await runCmd(ws, 'cat /big.txt')
    expect(code).toBe(0)
    expect(out.split('\n').length - 1).toBe(2000)
    expect(out.startsWith('line0\n')).toBe(true)
    expect(out).toContain('line1999\n')
    expect(out).not.toContain('line2000')
    expect(err).toContain('truncated')
  })

  it('intermediate pipe stage stays uncapped', async () => {
    const ws = buildWs(2500)
    const { code, out } = await runCmd(ws, 'cat /big.txt | wc -l')
    expect(code).toBe(0)
    expect(out.trim()).toBe('2500')
  })

  it('terminal pipe under limit emits no notice', async () => {
    const ws = buildWs(2500)
    const { code, out, err } = await runCmd(ws, 'cat /big.txt | tail -n 3')
    expect(code).toBe(0)
    expect(out).toBe('line2497\nline2498\nline2499\n')
    expect(err).not.toContain('truncated')
  })

  it('mount override caps below default', async () => {
    const ws = buildWs(5)
    overrideLimit(ws, 'cat', new Limit({ maxLines: 3 }))
    const { code, out, err } = await runCmd(ws, 'cat /big.txt')
    expect(code).toBe(0)
    expect(out).toBe('line0\nline1\nline2\n')
    expect(err).toContain('truncated')
  })

  it('commandLimits constructor option caps below default', async () => {
    const ram = new RAMVFS()
    ram.store.files.set('/big.txt', ENC.encode('line0\nline1\nline2\nline3\nline4\n'))
    const ws = new Workspace(
      { '/': ram },
      {
        mode: MountMode.WRITE,
        commandLimits: { cat: new Limit({ maxLines: 3 }) },
      },
    )
    const { code, out, err } = await runCmd(ws, 'cat /big.txt')
    expect(code).toBe(0)
    expect(out).toBe('line0\nline1\nline2\n')
    expect(err).toContain('truncated')
  })

  it.each([
    [
      'a Mount',
      (ram: RAMVFS, limits: Record<string, Limit>) => new Mount(ram, { commandLimits: limits }),
    ],
    ['a tuple', (ram: RAMVFS, limits: Record<string, Limit>) => [ram, MountMode.WRITE, limits]],
  ])('merges %s over the workspace-level limits per command', (_name, spell) => {
    // The two sources used to be spread one whole record over the
    // other, so whichever lost dropped every command it named: the
    // workspace-level `ls` limit here vanished the moment the mount
    // declared a `cat` one. Python reaches the merged shape through
    // `entry.command_limits.update()`.
    const ram = new RAMVFS()
    const ws = new Workspace(
      { '/': spell(ram, { cat: new Limit({ maxLines: 3 }) }) as never },
      {
        mode: MountMode.WRITE,
        commandLimits: { cat: new Limit({ maxLines: 9 }), ls: new Limit({ maxLines: 7 }) },
      },
    )
    const mount = ws.registry.mountForPrefix('/')
    // The mount's own declaration wins, as it does for `mode` and `read`.
    expect(mount.commandLimits.get('cat')?.maxLines).toBe(3)
    expect(ws.registry.commandLimits.ls?.maxLines).toBe(7)
  })

  it('onExceed=ERROR drops stdout + exits 1', async () => {
    const ws = buildWs(5)
    overrideLimit(ws, 'cat', new Limit({ maxLines: 3, onExceed: OnExceed.ERROR }))
    const { code, out, err } = await runCmd(ws, 'cat /big.txt')
    expect(code).toBe(1)
    expect(out).toBe('')
    expect(err).toContain('truncated')
  })

  it('below limit leaves output untouched', async () => {
    const ws = buildWs(5)
    const { code, out, err } = await runCmd(ws, 'cat /big.txt')
    expect(code).toBe(0)
    expect(out).toBe('line0\nline1\nline2\nline3\nline4\n')
    expect(err).not.toContain('truncated')
  })
})

it.each([
  ['cp', '-t /dst/out'],
  ['mv', '-t/dst/out'],
  ['cp', '--target-directory=/src/link'],
  ['mv', '-t /src/link'],
])('limits cross-mount output at the target directory of %s %s', async (command, target) => {
  const limit = new Limit({ maxLines: 1, onExceed: OnExceed.ERROR })
  const ws = new Workspace(
    { '/src': new RAMVFS(), '/dst': [new RAMVFS(), MountMode.WRITE, { [command]: limit }] },
    { mode: MountMode.WRITE },
  )
  try {
    await ws.shell('echo a > /src/a; echo b > /src/b; mkdir /dst/out; ln -s /dst/out /src/link')
    const result = await ws.shell(`${command} -v ${target} /src/a /src/b`)
    expect(result.exitCode).toBe(1)
    expect(result.stdoutText).toBe('')
    expect(result.stderrText.startsWith(`${command}: output truncated`)).toBe(true)
    const copied = await ws.shell('cat /dst/out/a /dst/out/b')
    expect(copied.stdoutText).toBe('a\nb\n')
  } finally {
    await ws.close()
  }
})

it.each([
  ['seq 1 5; echo end | head -1', '1\n2\n3\n4\n5\nend\n', false],
  ['cat /data/n; echo end', '1\n2\nend\n', true],
  ['cat /data/n | wc -l', '5\n', false],
  ['cat /data/n | head -n 4', '1\n2\n3\n', true],
  ['head -n 3 /data/n', '1\n2\n3\n', false],
  ['{ cat /data/n; echo end; }', '1\n2\nend\n', true],
  ['f(){ cat /data/n; echo end; }; f', '1\n2\nend\n', true],
  ['{ cat /data/n; echo end; } | wc -l', '6\n', false],
  ['cat /data/n > /data/out; wc -l < /data/out', '5\n', false],
  ['{ cat /data/n; echo end; } > /data/out; wc -l < /data/out', '6\n', false],
  ['( cat /data/n; echo end )', '1\n2\nend\n', true],
  ['cat /data/n | { head -n 4; echo end; }', '1\n2\n3\nend\n', true],
  ['grep absent /data/n || echo missing', 'missing\n', false],
])('output boundary: %s', async (command, expected, truncated) => {
  const ws = new Workspace(
    { '/data': new RAMVFS() },
    {
      mode: MountMode.EXEC,
      commandLimits: {
        cat: new Limit({ maxLines: 2 }),
        head: new Limit({ maxLines: 3 }),
        grep: new Limit({ maxLines: 2 }),
      },
    },
  )
  try {
    await ws.shell('seq 1 5 > /data/n')
    const result = await ws.shell(command)
    expect(DEC.decode(result.stdout)).toBe(expected)
    expect(DEC.decode(result.stderr).includes('truncated')).toBe(truncated)
    expect(result.exitCode).toBe(0)
  } finally {
    await ws.close()
  }
})

it.each([
  ['cat /data/n && echo success', '', 1],
  ['cat /data/n || echo recovery', 'recovery\n', 0],
  ['cat /data/n; echo $?', '1\n', 0],
  ['seq 1 5 | cat; echo ${PIPESTATUS[@]}', '0 1\n', 0],
] as const)('error limit before control flow: %s', async (command, expected, code) => {
  const ws = new Workspace(
    { '/data': new RAMVFS() },
    {
      mode: MountMode.EXEC,
      commandLimits: { cat: new Limit({ maxLines: 2, onExceed: OnExceed.ERROR }) },
    },
  )
  try {
    await ws.shell('seq 1 5 > /data/n')
    const result = await ws.shell(command)
    expect(DEC.decode(result.stdout)).toBe(expected)
    expect(result.exitCode).toBe(code)
    expect(DEC.decode(result.stderr)).toContain('cat: output truncated')
  } finally {
    await ws.close()
  }
})

// Mirage's limit is no reader that left: what the search selected decides its
// status, and the notice outlives the search's own stderr.
it.each([
  ['rg 1 /a/n', 0],
  ['rg -v zzz /a/n', 0],
  ['rg --json 1 /a/n', 0],
  ['rg 1 /a', 0],
  ['rg -j1 1 /a', 0],
  ['rg -j1 1 /a/n /a/nosuch', 0],
  ['rg -j1 1 /a/nosuch /a/n', 2],
  ['rg --passthru zzz /a/n', 1],
  ['rg 1 /a/n /b/n', 0],
  ['rg 1 /a /b', 0],
  ['rg 1 /a/n && true', 0],
  ['seq 200000 | rg 1', 0],
  ['echo /a/n | xargs rg 1', 0],
  ['find /a/n -exec rg 1 {} +', 0],
  ['grep 1 /a/n', 0],
  ['grep 1 /a/n /b/n', 0],
])('a search cut at its limit says so and keeps its status: %s', async (line, code) => {
  const limits = { rg: new Limit({ maxLines: 2 }), grep: new Limit({ maxLines: 2 }) }
  const ws = new Workspace(
    { '/a': new RAMVFS(), '/b': new RAMVFS() },
    { mode: MountMode.WRITE, commandLimits: limits },
  )
  try {
    await ws.shell('seq 200000 | tee /a/n > /b/n')
    const result = await ws.shell(line)
    expect(DEC.decode(result.stdout).split('\n')).toHaveLength(3)
    expect(DEC.decode(result.stderr).split('output truncated')).toHaveLength(2)
    expect(result.exitCode).toBe(code)
  } finally {
    await ws.close()
  }
})

/** A store whose reads fail. */
class LostVFS extends RAMVFS {
  override read(): ReturnType<RAMVFS['read']> {
    return Promise.reject(new Error('store unreachable'))
  }
}

it.each(['rg', 'rg -j1', 'grep'])(
  'a cut search still reports a store that failed: %s',
  async (name) => {
    const limits = { rg: new Limit({ maxLines: 2 }), grep: new Limit({ maxLines: 2 }) }
    const ws = new Workspace(
      { '/far': new LostVFS(), '/ok': new RAMVFS() },
      { mode: MountMode.WRITE, commandLimits: limits },
    )
    try {
      await ws.shell('echo 1 > /far/a; seq 200000 > /ok/n')
      const result = await ws.shell(`${name} 1 /far/a /ok/n`)
      expect(DEC.decode(result.stdout).split('\n')).toHaveLength(3)
      expect(DEC.decode(result.stderr)).toContain('store unreachable')
      expect(result.exitCode).toBe(2)
    } finally {
      await ws.close()
    }
  },
)

/** A store that fails to read the files named `lost`. */
class PartlyLostVFS extends RAMVFS {
  override read(...args: Parameters<RAMVFS['read']>): ReturnType<RAMVFS['read']> {
    if (args[0].virtual.endsWith('/lost')) return Promise.reject(new Error('store unreachable'))
    return super.read(...args)
  }
}

// The caller already has all it takes: nothing past the cut failed it.
it.each(['rg 1 /a', 'rg -j1 1 /a', 'rg 1 /a/f /a/lost', 'grep -r 1 /a'])(
  'a cut search leaves out a failure past its cut: %s',
  async (line) => {
    const limits = { rg: new Limit({ maxLines: 2 }), grep: new Limit({ maxLines: 2 }) }
    const ws = new Workspace(
      { '/a': new PartlyLostVFS() },
      { mode: MountMode.WRITE, commandLimits: limits },
    )
    try {
      await ws.shell('seq 11 19 > /a/f; echo 1 > /a/lost')
      const result = await ws.shell(line)
      expect(DEC.decode(result.stdout).split('\n')).toHaveLength(3)
      expect(DEC.decode(result.stderr)).toMatch(/^(rg|grep): output truncated/)
      expect(result.exitCode).toBe(0)
    } finally {
      await ws.close()
    }
  },
)

it('keeps profile limits on the session across storage and forks', async () => {
  const ws = new Workspace(
    { '/data': [new RAMVFS(), MountMode.EXEC, { head: new Limit({ maxLines: 1 }) }] },
    {
      commandLimits: { head: new Limit({ maxLines: 3 }) },
      profiles: {
        small: { commandLimits: { head: new Limit({ maxLines: 2 }) } },
        large: { commandLimits: { head: new Limit({ maxLines: null }) } },
      },
    },
  )
  try {
    await ws.shell('seq 1 5 > /data/n')
    const small = ws.createSession('small', { profile: 'small' })
    ws.createSession('large', { profile: 'large' })
    for (const [sessionId, count] of [
      [undefined, 3],
      ['small', 2],
      ['large', 4],
    ] as const) {
      const result = await ws.shell(
        'cat /data/n | head -n 4',
        sessionId === undefined ? {} : { sessionId },
      )
      expect(DEC.decode(result.stdout).trim().split('\n')).toHaveLength(count)
    }
    const result = await ws.shell('head -n 4 /data/n', { sessionId: 'large' })
    expect(DEC.decode(result.stdout).trim().split('\n')).toHaveLength(4)
    const restored = SessionState.fromDict({ ...small.toDict(), session_id: small.sessionId })
    expect(restored.commandLimits.head?.maxLines).toBe(2)
    expect(restored.fork().commandLimits.head?.maxLines).toBe(2)
    expect(small.toDict()).not.toHaveProperty('terminalOutput')
  } finally {
    await ws.close()
  }
})

it('keeps workspace limits on a copy', async () => {
  const ws = new Workspace(
    { '/data': new RAMVFS() },
    {
      mode: MountMode.WRITE,
      commandLimits: { cat: new Limit({ maxLines: 2 }) },
    },
  )
  const copy = await ws.copy()
  try {
    await copy.shell('seq 1 5 > /data/n')
    expect(DEC.decode((await copy.shell('cat /data/n')).stdout)).toBe('1\n2\n')
  } finally {
    await copy.close()
    await ws.close()
  }
})

it("lets a profile raise the workspace's line deadline", async () => {
  const ws = new Workspace(
    { '/data': new RAMVFS() },
    {
      mode: MountMode.EXEC,
      commandLimits: { '@line': new Limit({ timeoutSeconds: 0.005 }) },
      profiles: { relaxed: { commandLimits: { '@line': new Limit({ timeoutSeconds: 1 }) } } },
    },
  )
  try {
    ws.createSession('relaxed', { profile: 'relaxed' })
    const cut = await ws.shell('sleep .02')
    expect(cut.exitCode).toBe(124)
    expect(DEC.decode(cut.stderr)).toBe('line: timed out after 0.005s\n')
    expect((await ws.shell('sleep .02', { sessionId: 'relaxed' })).exitCode).toBe(0)
  } finally {
    await ws.close()
  }
})

it('cuts a registered CLI that ignores its abort at the line deadline', async () => {
  const ws = new Workspace(
    { '/data': new RAMVFS() },
    { commandLimits: { '@line': new Limit({ timeoutSeconds: 0.01 }) } },
  )
  const spec = new CLI({
    spec: new CommandSpec({ name: 'prog' }),
    handlers: {
      '': new CLIHandler({
        fn: async () => {
          await new Promise((resolve) => setTimeout(resolve, 2000))
          return [null, new IOResult()]
        },
      }),
    },
  })
  try {
    ws.registerCli('prog', spec)
    const started = Date.now()
    const r = await ws.shell('prog')
    expect(r.exitCode).toBe(124)
    expect(DEC.decode(r.stderr)).toBe('line: timed out after 0.01s\n')
    expect(Date.now() - started).toBeLessThan(1500)
  } finally {
    await ws.close()
  }
})

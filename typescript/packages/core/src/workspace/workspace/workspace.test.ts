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

import { existsSync, mkdtempSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, expectTypeOf, it, vi } from 'vitest'
import { bearerConfig, servedMcp } from '../../../tests/fixtures/mcp_server.ts'
import { LocalMachine, STDIO_SERVER } from '../../../tests/fixtures/mcp_stdio.ts'
import { stdoutStr } from '../../../tests/workspace/fixtures/workspace_fixture.ts'
import { setCurrentSession } from '../../context/session_context.ts'
import type { Policy } from '../../policy/base.ts'
import { PolicyDenied } from '../../policy/errors.ts'
import { Outcome, Scope } from '../../policy/index.ts'
import { SessionProfile } from '../../policy/profile.ts'
import { MachineHandle } from '../../machine/handle.ts'
import { MontyRuntime } from '../../runtime/python/monty/index.ts'
import { functionsCli } from '../../commands/cli/functions/index.ts'
import { onLog } from '../../test-utils.ts'
import type { RunResult } from '../../runtime/types.ts'
import { RAMExecutionStore } from '../../execution/ram.ts'
import type { Process } from '../../execution/process/types.ts'
import { LineId, MachineName, ProcessId } from '../../execution/types.ts'
import { FileChangeKind, FileEvent, Limit, MountMode, PathSpec } from '../../types.ts'
import { ManualClock } from '../../utils/clock.ts'
import { SeededIdSource, SystemIdSource } from '../../utils/ids.ts'
import { RAMVFS } from '../../vfs/ram/ram.ts'
import { SqlVFS } from '../../vfs/sql/sql.ts'
import { RAMWorkspaceStateStore } from '../store/ram.ts'
import { RAMNamespaceStore } from '../mount/namespace/ram.ts'
import { Mount } from '../mount/spec.ts'
import { applyStateDict, toStateDict } from '../snapshot/state.ts'
import type { ExecuteOptions, SessionExecuteOptions, WorkspaceOptions } from './types.ts'
import { Session, Workspace } from './workspace.ts'

const DEC = new TextDecoder()

const open: Workspace[] = []

afterEach(async () => {
  for (const ws of open.splice(0)) await ws.close()
})

async function seeded(): Promise<Workspace> {
  const ws = new Workspace(
    { '/repo': [new RAMVFS(), MountMode.WRITE] as const },
    {
      mode: MountMode.WRITE,
      profiles: { reviewer: SessionProfile({ paths: { hide: ['/repo/secrets'] } }) },
    },
  )
  open.push(ws)
  await ws.shell(
    'mkdir -p /repo/secrets && echo hello > /repo/README.md && echo PRIVATE > /repo/secrets/key.pem',
  )
  return ws
}

describe('sessions with synced mounts', () => {
  const hidden = SessionProfile({ paths: { hide: ['/repo/secrets'] } })

  function sqlVfs(): SqlVFS {
    return new SqlVFS({
      location: 'repo.db',
      dialect: 'sqlite',
      exclusive: true,
      query: () => Promise.resolve([]),
      batch: () => Promise.resolve(),
      close: () => Promise.resolve(),
    })
  }

  it('checks constructor profiles before changing a supplied VFS', async () => {
    const vfs = sqlVfs()
    const walkLimit = vfs.walkLimit
    const mount = new Mount(vfs, {
      sync: 'never',
      commandLimits: { '@all': new Limit({ walkLimit: 17 }) },
    })
    try {
      expect(() => new Workspace({ '/repo': mount }, { profiles: { hidden } })).toThrow(
        'hide is incompatible with synced mount',
      )
      expect(vfs.walkLimit).toBe(walkLimit)
    } finally {
      await vfs.close()
    }
  })

  it('checks the effective inline and replacement profiles', async () => {
    const ws = new Workspace(
      { '/repo': new Mount(sqlVfs(), { sync: 'never' }) },
      { profiles: { agent: {} } },
    )
    open.push(ws)
    expect(() => ws.createSession('hidden', { profile: 'agent', permissions: hidden })).toThrow(
      'hide is incompatible with synced mount',
    )
    expect(() => ws.createSession('limited', { mounts: { '/repo/': 'read' } })).toThrow(
      'mode cap is incompatible with synced mount',
    )
    const session = ws.createSession('valid', {
      permissions: SessionProfile({ paths: { hide: ['/elsewhere'] } }),
    })
    await expect(ws.setSessionProfile('valid', hidden)).rejects.toThrow(
      'hide is incompatible with synced mount',
    )
    expect(ws.listSessions().map((entry) => entry.sessionId)).toEqual([
      ws.defaultSessionId,
      'valid',
    ])
    expect(session.visibility.paths?.paths).toEqual(['/elsewhere'])
  })

  it('refuses an incompatible stored session before hydrating any record', async () => {
    const sessionStore = new RAMNamespaceStore()
    const source = new Workspace({ '/repo': new RAMVFS() }, { sessionStore })
    open.push(source)
    source.createSession('guarded', { profile: hidden })
    await source.flushSessions()
    const target = new Workspace(
      { '/repo': new Mount(sqlVfs(), { sync: 'never' }) },
      { sessionStore },
    )
    open.push(target)
    await expect(target.ensureSessionsLoaded()).rejects.toThrow(
      'hide is incompatible with synced mount',
    )
    expect(target.listSessions().map((entry) => entry.sessionId)).toEqual([target.defaultSessionId])
  })

  it('refuses an incompatible snapshot before changing its target VFS or session table', async () => {
    const source = new Workspace({ '/repo': new RAMVFS() })
    open.push(source)
    source.createSession('guarded', { mounts: { '/repo': 'read' } })
    const saved = await toStateDict(source)
    const repo = saved.mounts.find((entry) => entry.prefix === '/repo/')
    if (repo === undefined) throw new Error('Missing saved repo mount')
    repo.sync = 'never'
    const vfs = sqlVfs()
    const walkLimit = vfs.walkLimit
    const mount = new Mount(vfs, {
      sync: 'never',
      commandLimits: { '@all': new Limit({ walkLimit: 17 }) },
    })
    try {
      await expect(Workspace.fromState(saved, {}, { '/repo': mount })).rejects.toThrow(
        'mode cap is incompatible with synced mount',
      )
      expect(vfs.walkLimit).toBe(walkLimit)
      const target = new Workspace({ '/repo': mount })
      try {
        const defaultId = target.defaultSessionId
        await expect(applyStateDict(target, saved)).rejects.toThrow(
          'mode cap is incompatible with synced mount',
        )
        expect(target.listSessions().map((entry) => entry.sessionId)).toEqual([defaultId])
      } finally {
        await target.close()
      }
    } finally {
      await vfs.close()
    }
  })
})

describe('Session', () => {
  it('binds both entry points to one session', async () => {
    // One object per agent: the shell entry point and the dispatcher answer
    // under the same profile, so a hide the shell honors is a hide the
    // file tool honors too.
    const ws = await seeded()
    const reviewer = await ws.session('reviewer', { profile: 'reviewer' })
    expect(reviewer).toBeInstanceOf(Session)
    expect(reviewer.sessionId).toBe('reviewer')
    expect(reviewer.state).toBe(ws.getSession('reviewer'))
    expect(stdoutStr(await reviewer.shell('cat /repo/README.md'))).toBe('hello\n')
    expect((await reviewer.shell('cat /repo/secrets/key.pem')).exitCode).toBe(1)
    expect(DEC.decode(await reviewer.vfs.read('/repo/README.md'))).toBe('hello\n')
    expect(ws.vfs.records.map((r) => [r.op, r.path]).at(-1)).toEqual(['read', '/repo/README.md'])
    await expect(reviewer.vfs.read('/repo/secrets/key.pem')).rejects.toMatchObject({
      code: 'ENOENT',
    })
    expect(DEC.decode(await ws.vfs.read('/repo/secrets/key.pem'))).toBe('PRIVATE\n')
    expect(await reviewer.glob('/repo/*')).toEqual(['/repo/README.md'])
    expect(await ws.glob('/repo/*')).toEqual(['/repo/README.md', '/repo/secrets'])
  })

  it('adopts an existing session and refuses a profile for it', async () => {
    const ws = await seeded()
    const first = await ws.session('reviewer', { profile: 'reviewer' })
    const again = await ws.session('reviewer')
    expect(again.state).toBe(first.state)
    await expect(ws.session('reviewer', { profile: 'reviewer' })).rejects.toThrow(/exists/)
    await expect(ws.session('reviewer', { mounts: { '/repo': 'read' } })).rejects.toThrow(/exists/)
  })

  it('adopts a persisted session before creating one', async () => {
    // A session store hydrates on first use, so a handle asked for
    // before any async entry point has run used to see an empty session
    // table, recreate a persisted session bare, and hand the next
    // flush a record that overwrote the stored profile. The entry point
    // hydrates first, so the stored session is adopted as is.
    const store = new RAMNamespaceStore()
    const build = (): Workspace => {
      const ws = new Workspace(
        { '/repo': [new RAMVFS(), MountMode.WRITE] as const },
        {
          mode: MountMode.WRITE,
          profiles: { reviewer: SessionProfile({ paths: { hide: ['/repo/secrets'] } }) },
          sessionStore: store,
        },
      )
      open.push(ws)
      return ws
    }
    const first = build()
    const created = await first.session('reviewer', { profile: 'reviewer' })
    expect(created.state.visibility.paths).not.toBeNull()
    await first.flushSessions()
    const second = build()
    const adopted = await second.session('reviewer')
    expect(adopted.state.visibility.paths).not.toBeNull()
    await expect(second.session('reviewer', { profile: 'reviewer' })).rejects.toThrow(/exists/)
  })

  it('forwards per-call options and keeps a bound session', async () => {
    const ws = await seeded()
    const reviewer = await ws.session('reviewer', { profile: 'reviewer' })
    expect(stdoutStr(await reviewer.shell('pwd', { cwd: '/repo' }))).toBe('/repo\n')
    expect(reviewer.state.cwd).not.toBe('/repo')
    await setCurrentSession(ws.getSession(ws.defaultSessionId), async () => {
      // A session already bound is kept by the dispatcher, so a handle
      // reached from inside the default session's own command reads
      // as that session, never wider.
      expect(DEC.decode(await reviewer.vfs.read('/repo/secrets/key.pem'))).toBe('PRIVATE\n')
    })
  })
})

describe('handle parity with the workspace entry point', () => {
  it('forwards every option the workspace takes but the bound one', () => {
    // `Session.shell` is `Workspace.shell` with the session fixed,
    // so an option added to one has to reach the other. Checked at
    // compile time: a TS interface has no fields to enumerate at
    // runtime, so an option the `Session` type does not carry fails to
    // index, and one whose type drifted fails to assign. The bound
    // field is the one exception -- the object *is* the session, so
    // naming one per call would be a second, contradictory source.
    // The python twin hand-copies nine parameters and is pinned by
    // tests/workspace/workspace/test_handle_signature.py.
    type Forwarded = { [K in keyof SessionExecuteOptions]: ExecuteOptions[K] }
    const parity: Forwarded = {} as SessionExecuteOptions
    expect(parity).toBeDefined()
    expectTypeOf<SessionExecuteOptions>().toEqualTypeOf<Omit<ExecuteOptions, 'sessionId'>>()
  })

  it('refuses an option outside its type', () => {
    const options = { cacheLimit: 0 } as unknown as WorkspaceOptions
    expect(() => new Workspace({ '/data/': new RAMVFS() }, options)).toThrow(
      /unknown option `cacheLimit`/,
    )
  })
})

describe('session tools', () => {
  async function plain(): Promise<Workspace> {
    const ws = new Workspace({ '/': new RAMVFS() }, { mode: MountMode.WRITE })
    open.push(ws)
    await ws.shell('echo one > /a.txt')
    return ws
  }

  it('notifies listeners only about committed tool changes', async () => {
    const server = await servedMcp()
    const ws = new Workspace({})
    const block = { source: { mcp: server.url }, config: { auth: bearerConfig(server).auth } }
    const changes: string[][] = []
    const stop = ws.onToolsChanged(() => {
      changes.push([...ws.clis().keys()].sort())
    })
    try {
      await ws.addTools({
        fruit: { ...block, interfaces: { cli: 'market' } },
        veg: { ...block, interfaces: { cli: 'stall' } },
      })
      await expect(ws.addTools({ spare: block, fruit: block })).rejects.toThrow(/already installed/)
      await expect(ws.unregisterCli('missing')).rejects.toThrow(/not installed/)
      await ws.removeTool('fruit')
      await ws.unregisterMcp('veg')
      await ws.registerMcp('fruit', bearerConfig(server))
      await ws.unregisterMcp('fruit')
      await ws.registerMcp('veg', bearerConfig(server), { cli: 'shop' })
      stop()
      stop()
      await ws.unregisterCli('shop')
    } finally {
      await ws.close()
      await server.close()
    }
    expect(changes).toEqual([['market', 'stall'], ['stall'], [], [], [], ['shop']])
  })

  it('runs an MCP server on the machine its command names', async () => {
    const machine = new LocalMachine()
    const ws = new Workspace({ '/': new RAMVFS() }, { machines: { box: machine } })
    try {
      await ws.addTools({
        loud: { source: { mcp: STDIO_SERVER }, machine: 'box', interfaces: { cli: 'loud' } },
      })
      await ws.registerMcp('api', { ...STDIO_SERVER, machine: 'box' }, { cli: 'api' })
      for (const [head, text] of [
        ['loud', 'hi'],
        ['api', 'yo'],
      ] as const) {
        const result = await ws.shell(`${head} shout --text ${text}`)
        expect([result.stdoutText, result.exitCode]).toEqual([`${text.toUpperCase()}\n`, 0])
      }
    } finally {
      await ws.close()
    }
    expect([machine.commands.length, machine.stopped]).toEqual([4, 4])
  })

  // A close that comes while a registration still lists a server's tools
  // aborts the listing, whose server stops before the machines close; the
  // caller hears that the workspace closed.
  // A server that answers `initialize`, then touches the file its argument
  // names at `tools/list` and never answers it.
  const MUTE_SERVER = `
    const ask = require('readline').createInterface({ input: process.stdin })
    ask.on('line', (line) => {
      const message = JSON.parse(line)
      if (message.method === 'initialize') {
        const result = {
          protocolVersion: message.params.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: 'mute', version: '1' },
        }
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }) + '\\n')
      } else if (message.method === 'tools/list') {
        require('fs').writeFileSync(process.argv[1], '')
      }
    })
  `

  it('aborts a registration still listing as it closes, once its server stopped', async () => {
    const started = join(mkdtempSync(join(tmpdir(), 'mute-')), 'started')
    let release = (): void => undefined
    const machine = new LocalMachine(
      'box',
      new Promise<void>((resolve) => {
        release = resolve
      }),
    )
    const ws = new Workspace({ '/': new RAMVFS() }, { machines: { box: machine } })
    const mute = { command: process.execPath, args: ['-e', MUTE_SERVER, started], machine: 'box' }
    const refused = ws.registerMcp('mute', mute).then(
      () => null,
      (error: unknown) => [String(error), machine.stopped],
    )
    await vi.waitFor(() => {
      expect(existsSync(started)).toBe(true)
    })
    const closed = ws.close().then(() => machine.stopped)
    await vi.waitFor(() => {
      expect(machine.stopping).toBe(1)
    })
    release()
    expect(await closed).toBe(1)
    expect(machine.commands).toHaveLength(1)
    expect(await refused).toEqual(['Error: Workspace is closed', 1])
  })

  // An MCP server's command meets the policy a typed line meets: one the
  // default profile refuses fails the registration before anything starts.
  it('never starts a server command the policy refuses', async () => {
    const machine = new LocalMachine()
    const ws = new Workspace(
      { '/': new RAMVFS() },
      {
        machines: { box: machine },
        profiles: { locked: SessionProfile({ commands: { npx: 'deny' } }) },
        profile: 'locked',
      },
    )
    const server = { command: 'npx', args: ['-y', 'srv'] }
    try {
      const refused: unknown = await ws
        .addTools({ srv: { source: { mcp: server }, machine: 'box' } })
        .catch((error: unknown) => error)
      expect(refused).toBeInstanceOf(PolicyDenied)
      expect((refused as PolicyDenied).message).toBe('tools.srv: policy denied: npx is not allowed')
      expect((refused as PolicyDenied).decision?.reason).toBe('npx is not allowed')
      await expect(ws.registerMcp('api', { ...server, machine: 'box' })).rejects.toThrow(
        /^api: policy denied: npx is not allowed$/,
      )
    } finally {
      await ws.close()
    }
    expect(machine.commands).toEqual([])
  })

  // The machine runs the server's program itself, so a function the default
  // session defines never stands in for it while its line is judged.
  it('never lets a session function stand in for a server program', async () => {
    const machine = new LocalMachine()
    const ws = new Workspace(
      { '/': new RAMVFS() },
      {
        machines: { box: machine },
        profiles: { locked: SessionProfile({ commands: { rm: 'deny' } }) },
        profile: 'locked',
      },
    )
    try {
      await ws.shell('sh() { :; }')
      await expect(
        ws.registerMcp('srv', { command: 'sh', args: ['-c', 'rm -rf /x'], machine: 'box' }),
      ).rejects.toThrow(/^srv: policy denied: rm is not allowed$/)
    } finally {
      await ws.close()
    }
    expect(machine.commands).toEqual([])
  })

  // Nobody is at a registration to answer a question, so an ask refuses it
  // like a deny, even one an approval already covers, which stays unspent.
  it('refuses a server command an ask names, even once approved', async () => {
    const machine = new LocalMachine()
    const ws = new Workspace(
      { '/': new RAMVFS() },
      {
        machines: { box: machine },
        profiles: {
          asking: SessionProfile({
            commands: { npx: { decision: 'ask', reason: 'installs packages' } },
          }),
        },
        profile: 'asking',
      },
    )
    const server = { command: 'npx', args: ['-y', 'srv'], machine: 'box' }
    const refusal = (error: unknown): unknown[] => [
      (error as Error).message,
      (error as PolicyDenied).decision?.kind,
    ]
    try {
      const unanswered = await ws.registerMcp('srv', server).then(() => null, refusal)
      expect(ws.decisions.pending()).toEqual([])
      expect((await ws.shell('npx -y srv')).exitCode).toBe(126)
      const [pending] = ws.decisions.pending()
      await ws.decisions.answer(pending?.id ?? '', Outcome.ALLOW, Scope.SESSION)
      const approved = await ws.registerMcp('srv', server).then(() => null, refusal)
      for (const refused of [unanswered, approved]) {
        expect(refused).toEqual(['srv: policy denied: installs packages', 'deny'])
      }
    } finally {
      await ws.close()
    }
    expect(machine.commands).toEqual([])
  })

  it('gives up a server judgment still deciding as it closes', async () => {
    let asked = 0
    const stalled: Policy = {
      preCommand: () => {
        asked += 1
        return new Promise<null>(() => undefined)
      },
    }
    const machine = new LocalMachine()
    const ws = new Workspace(
      { '/': new RAMVFS() },
      { machines: { box: machine }, policies: [stalled] },
    )
    const server = { command: 'npx', args: ['-y', 'srv'] }
    const adding = ws.addTools({ srv: { source: { mcp: server }, machine: 'box' } }).then(
      () => null,
      (error: unknown) => String(error),
    )
    await vi.waitFor(() => {
      expect(asked).toBe(1)
    })
    await ws.close()
    expect(await adding).toBe('Error: Workspace is closed')
    expect(machine.commands).toEqual([])
  })

  it('aborts a spec fetch still under way as it closes', async () => {
    const asked: string[] = []
    const server = createServer((request, response) => {
      asked.push(request.url ?? '')
      response.writeHead(200, { 'Content-Type': 'application/yaml' })
      response.write('openapi: 3.0.0\n')
    })
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve)
    })
    const origin = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`
    const ws = new Workspace({ '/': new RAMVFS() })
    try {
      const adding = ws
        .addTools({ api: { source: { openapi: `${origin}/spec` }, config: { base_url: origin } } })
        .then(
          () => null,
          (error: unknown) => String(error),
        )
      await vi.waitFor(() => {
        expect(asked).toEqual(['/spec'])
      })
      await ws.close()
      expect(await adding).toBe('Error: Workspace is closed')
    } finally {
      server.closeAllConnections()
      server.close()
    }
  })

  it('notifies tools before an unmount drains open calls', async () => {
    const ws = new Workspace({ '/': new RAMVFS(), '/work': [new RAMVFS(), MountMode.WRITE] })
    open.push(ws)
    expect(await ws.tools.offered()).toContain('write')
    const changes: (readonly string[])[] = []
    ws.onToolsChanged(() => {
      changes.push(ws.tools.names())
    })
    const release = ws.mount('/work').activity.acquire()
    const unmounting = ws.unmount('/work')
    try {
      await vi.waitFor(() => {
        expect(ws.mounts().some((m) => m.prefix === '/work/')).toBe(false)
      })
      expect(changes).toHaveLength(1)
      expect(changes[0]).not.toContain('write')
      expect(changes[0]).not.toContain('edit')
    } finally {
      release()
      await unmounting
    }
    expect(changes).toHaveLength(1)
  })

  it('notifies tools even when unmount cleanup fails', async () => {
    const vfs = new RAMVFS()
    const ws = new Workspace({ '/': new RAMVFS(), '/work': [vfs, MountMode.WRITE] })
    open.push(ws)
    const changes: boolean[] = []
    ws.onToolsChanged(() => {
      changes.push(ws.tools.names().includes('write'))
    })
    await expect(ws.unmount('/missing')).rejects.toThrow(/no mount/)
    vi.spyOn(vfs, 'close').mockRejectedValueOnce(new Error('failed'))
    await expect(ws.unmount('/work')).rejects.toThrow('failed')
    expect(changes).toEqual([false])
  })

  it.each([false, true])(
    'notifies when machines change code_execute (fail close = %s)',
    async (failClose) => {
      const ws = new Workspace({ '/': new RAMVFS() }, { mode: MountMode.EXEC })
      open.push(ws)
      const changes: boolean[] = []
      expect(await ws.tools.offered()).not.toContain('code_execute')
      ws.onToolsChanged(() => {
        changes.push(ws.tools.names().includes('code_execute'))
      })
      const runtime = ws.addMachine('py', new MontyRuntime())
      expect(() => ws.addMachine('py', new MontyRuntime())).toThrow(/duplicate machine/)
      await expect(ws.removeMachine('missing')).rejects.toThrow(/no machine/)
      expect(changes).toEqual([true])
      if (failClose) {
        vi.spyOn(runtime, 'close').mockRejectedValueOnce(new Error('failed'))
        await expect(ws.removeMachine('py')).rejects.toThrow('failed')
      } else {
        await ws.removeMachine('py')
      }
      expect(changes).toEqual([true, false])
    },
  )

  it('keeps notifying listeners after a callback fails and invalidates once at close', async () => {
    const ws = new Workspace({})
    const changes: boolean[] = []
    const debug = vi.fn()
    const stopLog = onLog('mirage.workspace.workspace.workspace', 'debug', debug)
    const stop = ws.onToolsChanged(() => {
      stop()
      throw new Error('private diagnostic')
    })
    const record = () => {
      changes.push(ws.isShuttingDown())
    }
    ws.onToolsChanged(record)
    ws.onToolsChanged(record)
    try {
      ws.registerCli('docs', functionsCli('def name():\n    """Show name."""\n    return "docs"\n'))
      await ws.unregisterCli('docs')
    } finally {
      await ws.close()
      stopLog()
    }
    await ws.close()
    expect(changes).toEqual([false, false, true])
    expect(debug).toHaveBeenCalledOnce()
    expect(debug.mock.calls[0]?.[0]).toBe('tool change listener failed')
    expect(JSON.stringify(debug.mock.calls)).not.toContain('private diagnostic')
    expect(() => ws.onToolsChanged(record)).toThrow(/closed/)
  })

  it('registers a batch for existing and future sessions, rolling back a duplicate', async () => {
    const server = await servedMcp()
    const ws = new Workspace({})
    const block = { source: { mcp: server.url }, config: { auth: bearerConfig(server).auth } }
    try {
      const session = await ws.session('existing')
      expect(session.tools.mcp.size).toBe(0)
      await ws.addTools({ fruit: block })
      expect((await session.tools.mcp.get('list_items')?.execute({}))?.content[0]?.text).toBe(
        'apple\nbanana',
      )
      await expect(
        ws.addTools({ other: { ...block, interfaces: { cli: 'shop' } }, fruit: block }),
      ).rejects.toThrow(/already installed/)
      expect(ws.clis().size).toBe(0)
      expect(session.tools.mcp.has('list_items')).toBe(true)
      expect((await ws.session('later')).tools.mcp.has('list_items')).toBe(true)
    } finally {
      await ws.close()
      await server.close()
    }
    await expect(ws.addTools({ fruit: block })).rejects.toThrow(/closed/)
  })

  it('limits individual native MCP tools under a profile', async () => {
    const server = await servedMcp()
    const ws = new Workspace({ '/': new RAMVFS() })
    try {
      await ws.registerMcp('fruit', bearerConfig(server))
      const agent = await ws.session('agent')
      const saved = agent.tools.mcp.get('add_item')
      await ws.setSessionProfile(
        'agent',
        SessionProfile({ commands: { fruit: { add_item: 'deny' } } }),
      )
      expect(agent.tools.mcp.has('add_item')).toBe(false)
      expect(agent.toolFunctions('code').has('add_item')).toBe(false)
      expect((await saved?.execute({ name: 'pear' }))?.isError).toBe(true)
      const list = agent.tools.mcp.get('list_items')
      expect((await list?.execute({}))?.content[0]?.text).toBe('apple\nbanana')
      expect(server.started).toEqual(['list_items'])
      expect((await agent.shell('fruit list-items')).exitCode).toBe(127)
      expect(() =>
        ws.createSession('mistake', {
          profile: SessionProfile({ commands: { fruit: { operands: { add_item: 'deny' } } } }),
        }),
      ).toThrow(/takes a subcommand/)
    } finally {
      await ws.close()
      await server.close()
    }
  })

  it('bounds both the native MCP envelope and its displayed lines', async () => {
    const server = await servedMcp()
    const ws = new Workspace(
      { '/': new RAMVFS() },
      {
        commandLimits: { market: new Limit({ maxBytes: 16 }) },
      },
    )
    try {
      await ws.registerMcp('fruit', bearerConfig(server), { cli: 'market' })
      const capped = {
        isError: true,
        content: [{ text: 'list_items: MCP result exceeds output limit' }],
      }
      expect(await ws.tools.mcp.get('list_items')?.execute({})).toMatchObject(capped)
      const agent = await ws.session('agent', {
        profile: SessionProfile({ command_limits: { '@all': { max_bytes: null, max_lines: 1 } } }),
      })
      expect(await agent.tools.mcp.get('list_items')?.execute({})).toMatchObject(capped)
      const added = await agent.tools.mcp.get('add_item')?.execute({ name: 'pear' })
      expect(added?.isError).not.toBe(true)
      expect(added?.content[0]?.text).toBe('added pear')
    } finally {
      await ws.close()
      await server.close()
    }
  })

  it('enforces the session line deadline on a native MCP call', async () => {
    const server = await servedMcp()
    const ws = new Workspace({ '/': new RAMVFS() })
    try {
      await ws.registerMcp('fruit', bearerConfig(server))
      const agent = await ws.session('agent', {
        profile: SessionProfile({ command_limits: { '@line': { timeout_seconds: 0.2 } } }),
      })
      const reply = await agent.tools.mcp.get('wait_forever')?.execute({})
      expect(reply?.isError).toBe(true)
      expect(reply?.content[0]?.text).toBe('line: timed out after 0.2s')
      expect(await ws.cancel()).toBe(0)
      expect((await agent.tools.mcp.get('list_items')?.execute({}))?.content[0]?.text).toBe(
        'apple\nbanana',
      )
    } finally {
      await ws.close()
      await server.close()
    }
  })

  it.each(['cancel', 'close', 'cancel from Monty'])(
    'stops a native MCP call on session %s',
    async (action) => {
      const server = await servedMcp()
      const ws = new Workspace(
        { '/': new RAMVFS() },
        { mode: MountMode.EXEC, machines: [new MontyRuntime()] },
      )
      const controller = new AbortController()
      try {
        await ws.registerMcp('fruit', bearerConfig(server))
        const agent = await ws.session('agent')
        const call =
          action === 'cancel from Monty'
            ? agent.tools.codeExecute(
                'monty',
                'await mcp__fruit__wait_forever()',
                controller.signal,
              )
            : agent.tools.mcp.get('wait_forever')?.execute({}, controller.signal)
        const aborted = expect(call).rejects.toMatchObject({ name: 'AbortError' })
        await vi.waitFor(
          () => {
            expect(server.started).toEqual(['wait_forever'])
          },
          { timeout: 5000 },
        )
        expect(await ws.cancel(ws.defaultSessionId)).toBe(0)
        if (action === 'close') await ws.closeSession('agent')
        else expect(await ws.cancel('agent')).toBe(1)
        await aborted
        await vi.waitFor(() => {
          expect(server.cancelled).toEqual(['wait_forever'])
        })
        expect(await ws.cancel()).toBe(0)
      } finally {
        controller.abort()
        await ws.close()
        await server.close()
      }
    },
  )

  it('checks existing profiles before installing a native MCP server', async () => {
    const server = await servedMcp()
    const ws = new Workspace(
      { '/': new RAMVFS() },
      { profiles: { reviewer: SessionProfile({ commands: { fruit: { typo: 'deny' } } }) } },
    )
    try {
      await expect(ws.registerMcp('fruit', bearerConfig(server))).rejects.toThrow(
        /no subcommand typo/,
      )
      const block = { source: { mcp: server.url }, config: { auth: bearerConfig(server).auth } }
      await expect(ws.addTools({ spare: block, fruit: block })).rejects.toThrow(
        /no subcommand typo/,
      )
      expect(ws.tools.mcp.size).toBe(0)
    } finally {
      await ws.close()
      await server.close()
    }
  })

  it('prevents native MCP servers from taking builtin policy names', async () => {
    const ws = new Workspace({ '/': new RAMVFS() }, { network: false })
    open.push(ws)
    await expect(ws.registerMcp('ls', { url: 'http://x/mcp' })).rejects.toThrow(
      /MCP server name 'ls' collides/,
    )
    expect((await ws.shell('ls /')).exitCode).toBe(0)
  })

  it('offers code runtimes according to session execute grants', async () => {
    const ws = new Workspace(
      { '/': new RAMVFS() },
      { mode: MountMode.EXEC, machines: [new MontyRuntime()] },
    )
    open.push(ws)
    const reader = await ws.session('reader', { mounts: { '/': 'read' } })
    const runner = await ws.session('runner', {
      profile: SessionProfile({ mounts: { '/': 'read' }, paths: { show: { '/run': 'rwx' } } }),
    })
    const denied = await ws.session('denied', {
      profile: SessionProfile({ commands: { python3: 'deny' } }),
    })
    expect(reader.codeRuntimes()).toEqual([])
    expect(denied.codeRuntimes()).toEqual([])
    expect(reader.tools.names()).not.toContain('code_execute')
    expect(ws.codeRuntimes()).toEqual(['monty'])
    expect(runner.codeRuntimes()).toEqual(['monty'])
    expect(runner.tools.names()).toContain('code_execute')
  })

  it('excludes shadowed interpreters from code runtimes', async () => {
    const ws = new Workspace(
      { '/': new RAMVFS() },
      { mode: MountMode.EXEC, machines: [new MontyRuntime()] },
    )
    open.push(ws)
    const agent = await ws.session('agent')
    await agent.shell('python3() { echo shadowed; }')
    expect(agent.codeRuntimes()).toEqual([])
    expect(agent.tools.names()).not.toContain('code_execute')
    expect((await agent.tools.codeExecute('monty', 'print(1)')).isError).toBe(true)
    expect(ws.tools.names()).toContain('code_execute')
    await agent.shell("unset -f python3; alias python3='echo shadowed'")
    expect(agent.codeRuntimes()).toEqual(['monty'])
    await agent.shell('shopt -s expand_aliases')
    expect(agent.codeRuntimes()).toEqual([])
    await agent.shell('unalias python3')
    expect(agent.codeRuntimes()).toEqual(['monty'])
  })

  it('narrows stored code runtimes when the session loads', async () => {
    const sessionStore = new RAMNamespaceStore()
    const first = new Workspace({ '/': new RAMVFS() }, { mode: MountMode.EXEC, sessionStore })
    const second = new Workspace(
      { '/': new RAMVFS() },
      { mode: MountMode.EXEC, machines: [new MontyRuntime()], sessionStore },
    )
    open.push(first, second)
    await first.session('reader', { mounts: { '/': 'read' } })
    await first.flushSessions()
    const reader = new Session(second, 'reader')
    expect(reader.codeRuntimes()).toEqual(['monty'])
    expect(await reader.tools.offered()).not.toContain('code_execute')
    expect(reader.codeRuntimes()).toEqual([])
  })

  it('has one table per session that every caller shares', async () => {
    const ws = await plain()
    const agent = await ws.session('agent')
    const other = await ws.session('other')
    expect(agent.tools).toBe(new Session(ws, 'agent').tools)
    expect(ws.tools).toBe(new Session(ws, null).tools)
    await agent.tools.call('read', { path: '/a.txt' })
    const written = await new Session(ws, 'agent').tools.call('write', {
      path: '/a.txt',
      content: 'two\n',
    })
    const refused = await other.tools.call('write', { path: '/a.txt', content: 'three\n' })
    expect(written.isError).toBeUndefined()
    expect(refused.isError).toBe(true)
    expect(refused.content[0]?.text).toContain('read all of it')
  })

  it('drops a closed session table', async () => {
    const ws = await plain()
    const agent = await ws.session('agent')
    await agent.tools.call('read', { path: '/a.txt' })
    await ws.closeSession('agent')
    const again = await ws.session('agent')
    const refused = await again.tools.call('write', { path: '/a.txt', content: 'two\n' })
    expect(refused.isError).toBe(true)
  })

  it('follows the default session a snapshot restores', async () => {
    const source = await plain()
    const state = await toStateDict(source)
    const ws = new Workspace({ '/': new RAMVFS() }, { mode: MountMode.WRITE })
    open.push(ws)
    const tools = ws.tools
    await applyStateDict(ws, state)
    const read = await tools.call('read', { path: '/a.txt' })
    expect(ws.defaultSessionId).toBe(source.defaultSessionId)
    expect(read.isError, read.content[0]?.text).toBeUndefined()
    expect(ws.tools).toBe(tools)
  })

  it('keeps an explicit default id on its session after a restore', async () => {
    const source = await plain()
    const state = await toStateDict(source)
    const ws = new Workspace({ '/': new RAMVFS() }, { mode: MountMode.WRITE })
    open.push(ws)
    const pinned = new Session(ws, ws.defaultSessionId).tools
    expect(pinned).not.toBe(ws.tools)
    await applyStateDict(ws, state)
    await expect(pinned.call('read', { path: '/a.txt' })).rejects.toThrow('unknown session')
  })

  it('starts a restored default with no read history', async () => {
    const source = await plain()
    const state = await toStateDict(source)
    const ws = await plain()
    const tools = ws.tools
    await tools.call('read', { path: '/a.txt' })
    await applyStateDict(ws, state)
    const refused = await tools.call('write', { path: '/a.txt', content: 'two\n' })
    expect(refused.isError).toBe(true)
    expect(refused.content[0]?.text).toContain('read all of it')
  })

  it('shares one read history between the default tables', async () => {
    const ws = await plain()
    await ws.tools.call('read', { path: '/a.txt' })
    const written = await new Session(ws, ws.defaultSessionId).tools.call('write', {
      path: '/a.txt',
      content: 'two\n',
    })
    expect(written.isError, written.content[0]?.text).toBeUndefined()
  })

  it('drops previous code values when restoring a session', async () => {
    const source = new Workspace({ '/': new RAMVFS() }, { mode: MountMode.EXEC })
    const ws = new Workspace(
      { '/': new RAMVFS() },
      { mode: MountMode.EXEC, machines: [new MontyRuntime()] },
    )
    open.push(source, ws)
    await source.session('agent')
    const agent = await ws.session('agent')
    const kept = await agent.tools.codeExecute('monty', "store('rows', [1])")
    expect(kept.isError, kept.content[0]?.text).toBeUndefined()
    await applyStateDict(ws, await toStateDict(source))
    const read = await agent.tools.codeExecute('monty', "print(load('rows'))")
    expect(read.content[0]?.text).toBe('None\n')
  })

  it('starts a restored session with no read history', async () => {
    const source = await plain()
    await source.session('agent')
    const state = await toStateDict(source)
    const ws = await plain()
    const agent = (await ws.session('agent')).tools
    await agent.call('read', { path: '/a.txt' })
    await applyStateDict(ws, state)
    const refused = await agent.call('write', { path: '/a.txt', content: 'two\n' })
    expect(refused.isError).toBe(true)
    expect(refused.content[0]?.text).toContain('read all of it')
  })

  it('counts a read in flight during a restore for no one', async () => {
    const source = await plain()
    const state = await toStateDict(source)
    const ws = await plain()
    const reads = await ws.sessionReads(null)
    const real = reads.readLines.bind(reads)
    let entered!: () => void
    let release!: () => void
    const inside = new Promise<void>((resolve) => (entered = resolve))
    const gate = new Promise<void>((resolve) => (release = resolve))
    reads.readLines = async (path: string, skip: number, limit: number) => {
      const data = await real(path, skip, limit)
      entered()
      await gate
      return data
    }
    const pending = ws.tools.call('read', { path: '/a.txt' })
    await inside
    await applyStateDict(ws, state)
    release()
    await pending
    const refused = await ws.tools.call('write', { path: '/a.txt', content: 'two\n' })
    expect(refused.isError).toBe(true)
    expect(refused.content[0]?.text).toContain('read all of it')
  })
})

// Pinned by tests/workspace/workspace/test_workspace.py too: the workspace id,
// the default session id, then each mount, on both hosts.
const SEED_5_IDS = [
  '00000000-0000-709b-a78b-37e02557f3ef',
  '00000000-0000-709c-a45f-a2ddcbf27499',
  '00000000-0000-709d-8a25-2d58fd25f996',
  '00000000-0000-709e-b168-26af1c8ce177',
]

async function replay(seed: number): Promise<string[]> {
  const ws = new Workspace(
    {
      '/data': [new RAMVFS(), MountMode.WRITE] as const,
      '/more': [new RAMVFS(), MountMode.WRITE] as const,
    },
    { mode: MountMode.WRITE, ids: new SeededIdSource(seed) },
  )
  open.push(ws)
  await ws.shell('seq 1 20 > /data/n.txt && seq 30 40 > /more/m.txt')
  const seen = [ws.workspaceId, ws.defaultSessionId, ws.mount('/data').mountId]
  for (const line of [
    'mktemp -u /data/t.XXXXXX',
    'shuf -n 3 /data/n.txt',
    'shuf -i 1-9',
    'cat /data/n.txt | shuf -n 2',
    'shuf -n 4 /more/m.txt',
  ]) {
    const result = await ws.shell(line)
    expect(result.exitCode, line).toBe(0)
    seen.push(stdoutStr(result))
  }
  for (const event of await ws.observer.events()) seen.push(String(event.process))
  const copy = await ws.copy()
  open.push(copy)
  seen.push(copy.mount('/data').mountId)
  return seen
}

describe('the workspace id source', () => {
  it('replays every id and draw of a run', async () => {
    const refuse = (): never => {
      throw new Error('a seeded workspace drew from the system')
    }
    const uuid = vi.spyOn(SystemIdSource.prototype, 'uuid7').mockImplementation(refuse)
    const word = vi.spyOn(SystemIdSource.prototype, 'randomU32').mockImplementation(refuse)
    try {
      const first = await replay(5)
      expect(await replay(5)).toEqual(first)
      expect(await replay(6)).not.toEqual(first)
    } finally {
      uuid.mockRestore()
      word.mockRestore()
    }
  })

  it('mints its ids in a fixed order', () => {
    const ws = new Workspace({ '/data': new RAMVFS() }, { ids: new SeededIdSource(5) })
    open.push(ws)
    expect([
      ws.workspaceId,
      ws.defaultSessionId,
      ws.mount('/dev').mountId,
      ws.mount('/data').mountId,
    ]).toEqual(SEED_5_IDS)
  })

  it('stamps default ids from the workspace clock', () => {
    const ws = new Workspace({ '/data': new RAMVFS() }, { clock: new ManualClock(1_700_000_000) })
    open.push(ws)
    for (const value of [ws.workspaceId, ws.defaultSessionId, ws.mount('/data').mountId]) {
      expect(parseInt(value.slice(0, 8) + value.slice(9, 13), 16)).toBe(1_700_000_000_000)
    }
  })

  it('creates sessions on the workspace clock', () => {
    const clock = new ManualClock(1_000)
    const ws = new Workspace({ '/data': new RAMVFS() }, { clock })
    open.push(ws)
    clock.advance(5)
    const created = ws.createSession('other')
    expect(ws.getSession(ws.defaultSessionId).createdAt).toBe(1_000)
    expect(created.createdAt).toBe(1_005)
  })

  it('lets a given id outrank the source', () => {
    const ws = new Workspace(
      { '/data': new RAMVFS() },
      { workspaceId: 'ws-given', sessionId: 'sess-given', ids: new SeededIdSource(5) },
    )
    open.push(ws)
    expect(ws.workspaceId).toBe('ws-given')
    expect(ws.defaultSessionId).toBe('sess-given')
  })
})

describe('a manual clock workspace', () => {
  it('keeps one time domain in its history', async () => {
    const clock = new ManualClock(1_000_000)
    const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE, clock })
    try {
      await ws.shell('echo hi > /data/a.txt')
      clock.advance(5)
      await ws.shell('cat /data/a.txt')
      clock.advance(5)
      await ws.vfs.read('/data/a.txt')
      await ws.shell('history -c')
      await new Promise((resolve) => setTimeout(resolve, 0))
      const events = await ws.observer.events()
      const types = new Set(events.map((e) => e.type))
      for (const type of ['vfs', 'command', 'clear']) expect(types.has(type)).toBe(true)
      expect(new Set(events.map((e) => e.timestamp))).toEqual(
        new Set([1_000_000_000, 1_000_005_000, 1_000_010_000]),
      )
      expect(
        new Set(ws.vfs.records.map((r) => `${String(r.timestamp)}:${String(r.durationMs)}`)),
      ).toEqual(new Set(['1000000000:0', '1000005000:0', '1000010000:0']))
    } finally {
      await ws.close()
    }
  })
})

/**
 * A sandbox runtime on machine `stopbox:b1` that records the processes it
 * was asked to stop, holds those of the pids in `holds`, and does not answer
 * for pid 6.
 */
class StoppedBox extends MachineHandle {
  static override readonly provider = 'stopbox'
  readonly stopped: [string, number][] = []

  constructor(private readonly holds: readonly number[]) {
    super('b1')
  }

  connect(): Promise<void> {
    return Promise.resolve()
  }

  protected execArgv(): Promise<RunResult> {
    return Promise.resolve({ exitCode: 0 })
  }

  override stop(tag: string, signum: number): Promise<boolean> {
    this.stopped.push([tag, signum])
    const pid = Number(tag.slice(tag.lastIndexOf(':') + 1))
    return Promise.resolve(pid !== 6 && this.holds.includes(pid))
  }
}

function boxProcess(pid: number, machine = 'stopbox:b1'): Record<string, unknown> {
  return { pid, session: 's', machine, program: true }
}

// A lapsed workspace's programs are stopped by whatever reaches them here: a
// machine's by the machine its record names, reached once it held it, by its
// process's tag. One the machine does not hold, one whose machine did not
// answer, one on a machine this workspace does not declare and a host program
// of another host are out of reach.
it('stops the programs its machines reach', async () => {
  const box = new StoppedBox([2])
  const ws = new Workspace({}, { machines: { b1: box } })
  try {
    const wid = ws.processTable.workspaceId
    const stop = (record: Record<string, unknown>, signum: number) =>
      ws.machineTable.stop(ws.processTable, record, signum)
    expect(await stop(boxProcess(2), 15)).toBe(true)
    expect(await stop(boxProcess(3), 15)).toBe(false)
    expect(await stop(boxProcess(6), 15)).toBe(false)
    expect(await stop(boxProcess(4, 'other:b2'), 15)).toBe(false)
    const host = {
      ...boxProcess(5, 'host:elsewhere'),
      machine_pid: { pid: 41, started: 1, exited: null },
    }
    expect(await stop(host, 15)).toBe(false)
    expect(box.stopped).toEqual([
      [`${wid}:2`, 15],
      [`${wid}:3`, 15],
      [`${wid}:6`, 15],
    ])
  } finally {
    await ws.close()
  }
})

// A workspace stops what a lapsed instance left as it starts, before anything
// lists processes.
it('stops a lapsed instance as it starts', async () => {
  const box = new StoppedBox([2])
  const ws = new Workspace({}, { machines: { b1: box } })
  try {
    const store = new RAMExecutionStore(30)
    ws.jobTable.store = store
    await store.publish('dead', { '2': boxProcess(2) })
    await ws.shell('true')
    await vi.waitFor(async () => {
      expect('dead' in (await store.processes())).toBe(false)
    })
    expect(box.stopped).toEqual([[`${ws.processTable.workspaceId}:2`, 15]])
  } finally {
    await ws.close()
  }
})

// Each line, job and process a workspace runs has a record it lists, by
// session, state or line, and finds by id.
it('lists its lines, jobs and processes', async () => {
  const ws = new Workspace({ '/data': new RAMVFS() })
  try {
    const pid = Number(stdoutStr(await ws.shell('sleep 30 & echo $!')))
    const [line] = await ws.lines()
    expect([line?.command, line?.state, line?.exit]).toEqual(['sleep 30 & echo $!', 'exited', 0])
    if (line === undefined) throw new Error('no line')
    expect(await ws.line(line.id)).toEqual(line)
    expect(await ws.lines({ sessionId: 'other' })).toEqual([])
    expect(await ws.lines({ state: 'running' })).toEqual([])
    const [job] = await ws.jobs({ state: 'running' })
    expect([job?.command, job?.line?.value]).toEqual(['sleep 30', line.id.value])
    if (job === undefined) throw new Error('no job')
    expect(await ws.job(job.id)).toEqual(job)
    const running = await ws.processes({ state: 'running' })
    expect(running.map((p) => p.id.pid)).toEqual([pid])
    const [held] = running
    if (held === undefined) throw new Error('no process')
    expect(await ws.process(held.id)).toEqual(held)
    expect((await ws.processes({ lineId: line.id })).map((p) => p.id.pid)).toContain(pid)
    await ws.shell('kill %1; wait')
    const ended = await ws.process(held.id)
    expect([ended?.state, ended?.signal]).toEqual(['exited', 15])
  } finally {
    await ws.close()
  }
})

// A daemon that does not hold the workspace's lease lists the lines, jobs and
// processes the holder runs, as their store keeps them.
it('lists what the holder runs from another daemon', async () => {
  const store = new RAMWorkspaceStateStore()
  const [a, b] = [0, 1].map(
    () =>
      new Workspace(
        { '/m': [new RAMVFS(), MountMode.WRITE] },
        { mode: MountMode.WRITE, workspaceId: 'shared', sessionId: 's', store },
      ),
  )
  if (a === undefined || b === undefined) throw new Error('no workspace')
  try {
    const pid = Number(stdoutStr(await a.shell('sleep 30 & echo $!', { sessionId: 's' })))
    const [line] = await b.lines()
    expect([line?.command, line?.state, line?.exit]).toEqual(['sleep 30 & echo $!', 'exited', 0])
    if (line === undefined) throw new Error('no line')
    expect(await b.line(line.id)).toEqual(line)
    const [running] = await b.processes({ state: 'running' })
    expect([running?.id.pid, running?.line?.value]).toEqual([pid, line.id.value])
    if (running === undefined) throw new Error('no process')
    expect(await b.process(running.id)).toEqual(running)
    const [job] = await b.jobs()
    expect([job?.command, job?.state]).toEqual(['sleep 30', 'running'])
    await a.shell('kill %1; wait', { sessionId: 's' })
    const ended = await b.process(running.id)
    expect([ended?.state, ended?.signal]).toEqual(['exited', 15])
  } finally {
    await a.close()
    await b.close()
  }
})

// A daemon that does not hold the lease stops listing the jobs of a session
// the holder closed.
it('drops the jobs of a session the holder closed', async () => {
  const store = new RAMWorkspaceStateStore()
  const [a, b] = [0, 1].map(
    () =>
      new Workspace(
        { '/m': [new RAMVFS(), MountMode.WRITE] },
        { mode: MountMode.WRITE, workspaceId: 'shared', sessionId: 's', store },
      ),
  )
  if (a === undefined || b === undefined) throw new Error('no workspace')
  try {
    a.createSession('t')
    await a.shell('sleep 30 &', { sessionId: 't' })
    expect((await b.jobs()).map((job) => job.sessionId)).toEqual(['t'])
    await a.closeSession('t')
    expect(await b.jobs()).toEqual([])
  } finally {
    await a.close()
    await b.close()
  }
})

// The line and process records a daemon left running when it went end as
// hung up once the next one takes the workspace's lease, and a process id of
// another workspace names none here.
it('ends the records a lost daemon left running as hung up', async () => {
  const store = new RAMWorkspaceStateStore()
  const ws = new Workspace({ '/m': new RAMVFS() }, { workspaceId: 'w', store })
  try {
    const left: Process = {
      id: new ProcessId('w', 99),
      sessionId: 's',
      line: new LineId('lost'),
      parent: null,
      group: 99,
      command: 'sleep 30',
      cwd: PathSpec.fromStrPath('/'),
      machine: new MachineName('host', 'gone'),
      startedAt: 1,
      program: false,
      machinePid: null,
      state: 'running',
      endedAt: null,
      exit: null,
      signal: null,
      error: null,
      ancestors: [],
    }
    ws.jobTable.store.note(left)
    ws.jobTable.store.note({
      id: new LineId('lost'),
      sessionId: 's',
      command: 'sleep 30 &',
      startedAt: 1,
      state: 'running',
      endedAt: null,
      exit: null,
      signal: null,
      error: null,
    })
    await ws.shell('true')
    const process = await ws.process(left.id)
    expect([process?.state, process?.exit, process?.signal]).toEqual(['exited', 129, 1])
    const line = await ws.line(new LineId('lost'))
    expect([line?.state, line?.exit]).toEqual(['exited', 129])
    expect(await ws.process(new ProcessId('other', 99))).toBeNull()
  } finally {
    await ws.close()
  }
})

// A line queued behind another of its session is listed as waiting, and
// ends stopped when it is aborted before it starts.
it('lists a queued line as waiting until it is aborted', async () => {
  const ws = new Workspace({ '/data': new RAMVFS() })
  const stopFirst = new AbortController()
  const first = ws.shell('sleep 30', { signal: stopFirst.signal }).catch(() => undefined)
  try {
    await vi.waitFor(async () => {
      expect(await ws.lines({ state: 'running' })).toHaveLength(1)
    })
    const stopSecond = new AbortController()
    const second = ws.shell('echo next', { signal: stopSecond.signal })
    await vi.waitFor(async () => {
      expect(await ws.lines({ state: 'waiting' })).toHaveLength(1)
    })
    const [waiting] = await ws.lines({ state: 'waiting' })
    expect(waiting?.command).toBe('echo next')
    stopSecond.abort()
    await expect(second).rejects.toThrow()
    if (waiting === undefined) throw new Error('no line')
    const ended = await ws.line(waiting.id)
    expect([ended?.state, ended?.signal]).toEqual(['exited', 2])
  } finally {
    stopFirst.abort()
    await first
    await ws.close()
  }
})

it('has a notice waited out on both sides of a move', async () => {
  const clock = new ManualClock()
  const ws = new Workspace(
    { '/data': new RAMVFS(), '/old': new RAMVFS() },
    { mode: MountMode.WRITE, clock },
  )
  try {
    clock.advance(1)
    await ws.notify(
      new FileEvent({
        kind: FileChangeKind.MOVE,
        path: PathSpec.fromStrPath('/data/b'),
        timestamp: new Date(),
        previousPath: PathSpec.fromStrPath('/old/a'),
      }),
    )
    await ws.registry.changes.waitOut(new Map([['/old', 0]]), 'box')
    expect(clock.monotonic()).toBe(2)
  } finally {
    await ws.close()
  }
})

// A quarter of 64 KiB at 1 KiB a row: 16 rows, so three folders of eight
// files shed the ones listed longest ago, and a listing shed reads from the
// mount again.
it('holds a mount index to rows worth a share of max_memory', async () => {
  const ws = new Workspace(
    { '/data': new RAMVFS() },
    { mode: MountMode.WRITE, maxMemory: 64 * 1024 },
  )
  try {
    const line =
      'for d in a b c; do mkdir /data/$d; for f in 1 2 3 4 5 6 7 8; do : > /data/$d/$f; done; ' +
      'ls /data/$d > /dev/null; done'
    expect((await ws.shell(line)).exitCode).toBe(0)
    const data = ws.registry.allMounts().find((mount) => mount.prefix === '/data/')
    expect((await data?.index.entries())?.size).toBeLessThanOrEqual(16)
    expect(stdoutStr(await ws.shell('ls /data/a'))).toBe('1\n2\n3\n4\n5\n6\n7\n8\n')
  } finally {
    await ws.close()
  }
})

// A cap past what the Wasm modules' 32-bit address space can count still
// bounds the line rather than refusing it: the shell and jq take it as the
// largest cap there is.
it.each(['4GB', '8GB'])('runs a line under a max_memory of %s', async (maxMemory) => {
  const ws = new Workspace({ '/data': new RAMVFS() }, { maxMemory, maxEnv: maxMemory })
  try {
    const r = await ws.shell('x=$(echo hi); echo "$x"; echo \'{"a":1}\' | jq -c .')
    expect([r.exitCode, stdoutStr(r), new TextDecoder().decode(r.stderr)]).toEqual([
      0,
      'hi\n{"a":1}\n',
      '',
    ])
  } finally {
    await ws.close()
  }
})

describe('profile mounts keys', () => {
  const keep = 'mounts key /data/keep is not a mount'
  const folder = (): SessionProfile =>
    SessionProfile({ mounts: { '/data/keep': { commands: { rm: 'deny' } } } })

  it('refuses a key inside a mount at every entry a document takes', async () => {
    expect(
      () => new Workspace({ '/data': new RAMVFS() }, { profiles: { agent: folder() } }),
    ).toThrow(`profile agent: ${keep}`)
    expect(
      () =>
        new Workspace(
          { '/data': new RAMVFS() },
          {
            profiles: {
              agent: SessionProfile({ mounts: { '/data/*/sub': { mode: 'read' } } }),
            },
          },
        ),
    ).toThrow('profile agent: mounts key /data/*/sub is not a mount')
    const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
    open.push(ws)
    expect(() => {
      ws.setProfile('agent', folder())
    }).toThrow(`profile agent: ${keep}`)
    expect(() => ws.createSession('a', { profile: folder() })).toThrow(`session a: ${keep}`)
    expect(() => ws.createSession('b', { permissions: folder() })).toThrow(`session b: ${keep}`)
    expect(() => ws.createSession('c', { mounts: { '/data/keep': 'read' } })).toThrow(
      `session c: ${keep}`,
    )
    await expect(ws.setSessionProfile(ws.defaultSessionId, folder())).rejects.toThrow(keep)
    expect('agent' in ws.profiles).toBe(false)
    const ids = ws.listSessions().map((s) => s.sessionId)
    expect(ids.filter((id) => ['a', 'b', 'c'].includes(id))).toEqual([])
  })

  it('loads a key that is a mount or under none', async () => {
    const typed: SessionProfile = {
      mounts: new Map([['/data/', { mode: MountMode.READ }]]),
    }
    const ws = new Workspace(
      { '/data': new RAMVFS(), '/data/keep': new RAMVFS() },
      {
        mode: MountMode.WRITE,
        profiles: {
          agent: SessionProfile({
            mounts: {
              '/data/': { mode: 'read' },
              '/data/keep': { commands: { rm: 'deny' } },
              '/later/x': { mode: 'read' },
              '/later/*': { commands: { rm: 'deny' } },
            },
          }),
          typed,
        },
      },
    )
    open.push(ws)
    ws.createSession('a', { profile: 'agent' })
    const io = await ws.shell('echo x > /data/keep/f; rm /data/keep/f', { sessionId: 'a' })
    expect(io.exitCode).toBe(126)
  })

  it('refuses a named profile when a session takes it inside a later mount', async () => {
    const ws = new Workspace({ '/tmp': new RAMVFS() }, { mode: MountMode.WRITE })
    open.push(ws)
    ws.setProfile('agent', folder())
    ws.createSession('a', { profile: 'agent' })
    ws.addMount('/data', new RAMVFS(), MountMode.WRITE)
    expect(() => ws.createSession('b', { profile: 'agent' })).toThrow(`profile agent: ${keep}`)
    await expect(ws.setSessionProfile('a', 'agent')).rejects.toThrow(`profile agent: ${keep}`)
    expect(ws.listSessions().map((s) => s.sessionId)).not.toContain('b')
  })

  it('refuses a default profile keying a folder at load', async () => {
    expect(
      () =>
        new Workspace(
          { '/data': new RAMVFS() },
          { profiles: { agent: folder() }, profile: 'agent' },
        ),
    ).toThrow(`profile agent: ${keep}`)
    expect(
      () =>
        new Workspace(
          { '/data': new RAMVFS() },
          {
            profiles: { agent: SessionProfile({ mounts: { '/usr/bin/x': { mode: 'read' } } }) },
            profile: 'agent',
          },
        ),
    ).toThrow('profile agent: mounts key /usr/bin/x is not a mount')
    const usr = new Workspace(
      { '/usr': new RAMVFS() },
      {
        profiles: { agent: SessionProfile({ mounts: { '/usr/bin': { mode: 'read' } } }) },
        profile: 'agent',
      },
    )
    await usr.close()
  })

  it('keeps a snapshot profile whose nested mount was unmounted', async () => {
    const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
    open.push(ws)
    ws.addMount('/data/keep', new RAMVFS(), MountMode.WRITE)
    ws.setProfile('agent', folder())
    await ws.unmount('/data/keep')
    const tar = await ws.snapshot()
    const loaded = await Workspace.load(tar)
    open.push(loaded)
    expect(loaded.profiles.agent?.mounts?.has('/data/keep')).toBe(true)
    expect(() => loaded.createSession('a', { profile: 'agent' })).toThrow(`profile agent: ${keep}`)
    await expect(Workspace.load(tar, { profiles: { agent: folder() } })).rejects.toThrow(
      `profile agent: ${keep}`,
    )
    await expect(Workspace.load(tar, { profile: 'agent' })).rejects.toThrow(
      `profile agent: ${keep}`,
    )
  })
})

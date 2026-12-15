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

import { mcpCli } from '@struktoai/mirage-core/commands/cli/mcp/build'
import { CLI, CLIHandler } from '@struktoai/mirage-core/commands/cli/types'
import { CommandSpec } from '@struktoai/mirage-core/commands/spec/types'
import { runWithEgress } from '@struktoai/mirage-core/io/gateway'
import type { NetworkSetting } from '@struktoai/mirage-core/io/network'
import { IOResult } from '@struktoai/mirage-core/io/types'
import type { Policy } from '@struktoai/mirage-core/policy/base'
import { SessionProfile } from '@struktoai/mirage-core/policy/profile'
import type {
  Deny,
  NetworkContext,
  NetworkResultContext,
} from '@struktoai/mirage-core/policy/types'
import { ScriptSource } from '@struktoai/mirage-core/runtime/types'
import { type FileStat, Limit, MountMode, type PathSpec } from '@struktoai/mirage-core/types'
import { RAMVFS } from '@struktoai/mirage-core/vfs/ram/ram'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { type LookupFunction, connect as netConnect, Socket } from 'node:net'
import { resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Workspace } from '../workspace.ts'
import { rulePool } from './network.ts'

// Refuses the addresses it is given, counts what is open, keeps what each
// method saw.
class Watch implements Policy {
  open = 0
  readonly asked: NetworkContext[] = []
  readonly ended: NetworkResultContext[] = []
  constructor(
    private readonly refused: readonly string[] = [],
    private readonly limit: Limit | null = null,
  ) {}

  preNetwork(ctx: NetworkContext): Deny | Limit | null {
    this.asked.push(ctx)
    if (this.refused.includes(ctx.address)) {
      return { kind: 'deny', reason: `${ctx.address} is not for this tenant` }
    }
    this.open += 1
    return this.limit
  }

  postNetwork(ctx: NetworkResultContext): null {
    this.ended.push(ctx)
    this.open -= 1
    return null
  }
}

async function held(
  line: string,
  policies: Policy[],
  network: NetworkSetting = true,
): Promise<number> {
  const ws = new Workspace({ '/data': [new RAMVFS(), MountMode.WRITE] as const }, { network })
  for (const policy of policies) ws.policies.add(policy)
  try {
    return (await ws.shell(line)).exitCode
  } finally {
    await ws.close()
  }
}

// Waits for the gateway to hand a connection's end to postNetwork.
async function settled(watch: Watch, count: number): Promise<void> {
  for (let i = 0; i < 100 && watch.ended.length < count; i++) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

// Asks the server once, as a remote client would before it answers.
async function ask(at: number): Promise<void> {
  const socket = netConnect({ host: '127.0.0.1', port: at })
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', () => {
      socket.end('GET / HTTP/1.1\r\nHost: remote\r\n\r\n')
    })
    socket.on('data', () => undefined)
    socket.once('close', () => {
      resolve()
    })
    socket.once('error', reject)
  })
}

// Reads what a socket the CLI opened brings back before it ends.
function drained(socket: Socket): Promise<string> {
  return new Promise((resolve) => {
    let got = ''
    socket.on('data', (chunk: Buffer) => {
      got += chunk.toString()
    })
    socket.once('connect', () => {
      socket.write('GET / HTTP/1.1\r\nHost: x\r\n\r\n')
    })
    socket.once('close', () => {
      resolve(got)
    })
    socket.once('error', () => undefined)
  })
}

// A workspace with one CLI, `probe`, whose run is `fn`.
async function probed(fn: () => Promise<string>, policy: Policy): Promise<string> {
  const ws = new Workspace({ '/data': new RAMVFS() })
  ws.registerCli(
    'probe',
    new CLI({
      spec: new CommandSpec({ name: 'probe' }),
      handlers: {
        '': new CLIHandler({
          fn: async () => [new TextEncoder().encode(await fn()), new IOResult()],
        }),
      },
    }),
  )
  ws.policies.add(policy)
  try {
    return new TextDecoder().decode((await ws.shell('probe')).stdout)
  } finally {
    await ws.close()
  }
}

// curl's exit code for `url` from a workspace held to `network`.
async function fetched(network: NetworkSetting, url: string): Promise<number> {
  const ws = new Workspace({ '/data': new RAMVFS() }, { network })
  try {
    return (await ws.shell(`curl -sS ${url}`)).exitCode
  } finally {
    await ws.close()
  }
}

// What `localhost:5003` answers a workspace.
async function read5003(ws: Workspace): Promise<string> {
  return new TextDecoder().decode((await ws.shell('curl -sS http://localhost:5003/')).stdout)
}

describe('a workspace network rule', () => {
  let server: Server
  let port = 0

  beforeAll(async () => {
    server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain', connection: 'close' })
      res.end('ok\n')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    port = (server.address() as AddressInfo).port
  })

  afterAll(async () => {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  })

  async function curl(network: NetworkSetting | undefined, host = '127.0.0.1'): Promise<number> {
    const ws = new Workspace({ '/data': new RAMVFS() }, network === undefined ? {} : { network })
    try {
      return (await ws.shell(`curl -sS http://${host}:${String(port)}/`)).exitCode
    } finally {
      await ws.close()
    }
  }

  it.each<[string, NetworkSetting | undefined, number]>([
    ['unset', undefined, 0],
    ['true', true, 0],
    ['an allowed range', { allowed_domains: ['127.0.0.0/8'] }, 0],
    ['false', false, 7],
    ['another host only', { allowed_domains: ['example.com'] }, 7],
    ['a denied range', { denied_domains: ['127.0.0.0/8'] }, 7],
    ['every host but a denied one', { allowed_domains: ['*'], denied_domains: ['127.0.0.1'] }, 7],
  ])('%s', async (_name, network, exitCode) => {
    expect(await curl(network)).toBe(exitCode)
  })

  it('judges a name by the host it was asked for', async () => {
    expect(await curl({ allowed_domains: ['localhost'] }, 'localhost')).toBe(0)
    expect(await curl({ allowed_domains: ['example.com'] }, 'localhost')).toBe(7)
  })

  it('holds an entry to the one port it names', async () => {
    expect(await curl({ allowed_domains: [`127.0.0.1:${String(port)}`] })).toBe(0)
    expect(await curl({ allowed_domains: ['127.0.0.1:1'] })).toBe(7)
    expect(await curl({ denied_domains: [`*:${String(port)}`] })).toBe(7)
    expect(await curl({ allowed_domains: [`localhost:${String(port)}`] }, 'localhost')).toBe(0)
    expect(await curl({ allowed_domains: ['localhost:1'] }, 'localhost')).toBe(7)
  })

  it('never lends one workspace a socket another opened', async () => {
    const open = new Workspace(
      { '/data': new RAMVFS() },
      { network: { allowed_domains: ['127.0.0.1'] } },
    )
    const shut = new Workspace({ '/data': new RAMVFS() }, { network: false })
    try {
      const url = `http://127.0.0.1:${String(port)}/`
      expect((await open.shell(`curl -sS ${url}`)).exitCode).toBe(0)
      expect((await shut.shell(`curl -sS ${url}`)).exitCode).toBe(7)
      expect((await open.shell(`curl -sS ${url}`)).exitCode).toBe(0)
    } finally {
      await open.close()
      await shut.close()
    }
  })

  it('closes the pools a workspace opened as it closes', async () => {
    const ws = new Workspace(
      { '/data': new RAMVFS() },
      { network: { allowed_domains: ['127.0.0.1'] } },
    )
    const rule = ws.registry.network
    expect(rule).not.toBeNull()
    if (rule === null) return
    const url = `http://127.0.0.1:${String(port)}/`
    expect((await ws.shell(`curl -sS ${url}`)).exitCode).toBe(0)
    const pool = rulePool(rule)
    await ws.close()
    expect(pool.closed).toBe(true)
    expect(rulePool(rule)).not.toBe(pool)
  })

  it('refuses a connection preNetwork denies as a closed port', async () => {
    const watch = new Watch(['127.0.0.1'])
    const url = `http://127.0.0.1:${String(port)}/a`
    expect(await held(`curl -sS ${url}`, [watch])).toBe(7)
    expect(await held(`wget -q -O - ${url}`, [watch])).toBe(4)
    const [asked] = watch.asked
    expect([asked?.address, asked?.port, asked?.command, asked?.program]).toEqual([
      '127.0.0.1',
      port,
      'curl',
      ['curl'],
    ])
    expect(asked?.line).toBe(`curl -sS ${url}`)
    expect(asked?.words?.map((word) => word.text)).toEqual(['curl', '-sS', url])
    expect(watch.asked.map((ctx) => ctx.command)).toEqual(['curl', 'wget'])
    expect(watch.ended).toEqual([])
  })

  it('hands a name to the hooks as its host', async () => {
    const watch = new Watch()
    expect(await held(`curl -sS http://localhost:${String(port)}/`, [watch])).toBe(0)
    expect([watch.asked[0]?.host, watch.asked[0]?.port]).toEqual(['localhost', port])
  })

  it('shows postNetwork how each connection went', async () => {
    const watch = new Watch()
    const url = `http://127.0.0.1:${String(port)}/`
    expect(await held(`curl -sS ${url} > /data/a; curl -sS -o /data/b ${url}`, [watch])).toBe(0)
    await settled(watch, 2)
    expect(watch.ended.map((ctx) => ctx.ended)).toEqual(['closed', 'closed'])
    expect(watch.ended.every((ctx) => ctx.bytesSent > 0 && ctx.bytesReceived > 0)).toBe(true)
    expect(watch.open).toBe(0)
  })

  it("judges each line's request on a server that keeps its sockets alive", async () => {
    const alive = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end('ok\n')
    })
    await new Promise<void>((resolve) => alive.listen(0, '127.0.0.1', resolve))
    const url = `http://127.0.0.1:${String((alive.address() as AddressInfo).port)}/`
    const offline: Policy = {
      preNetwork: (ctx: NetworkContext): Deny | null =>
        ctx.line?.includes('offline') === true ? { kind: 'deny', reason: 'offline' } : null,
    }
    try {
      for (const network of [true, { allowed_domains: ['127.0.0.1'] }] as const) {
        const ws = new Workspace({ '/data': new RAMVFS() }, { network })
        ws.policies.add(offline)
        try {
          expect((await ws.shell(`curl -sS ${url}`)).exitCode).toBe(0)
          expect((await ws.shell(`echo offline >/dev/null; curl -sS ${url}`)).exitCode).toBe(7)
        } finally {
          await ws.close()
        }
      }
    } finally {
      alive.closeAllConnections()
      await new Promise((resolve) => alive.close(resolve))
    }
  })

  it('refuses through the lists before any hook', async () => {
    const watch = new Watch()
    expect(await held(`curl -sS http://127.0.0.1:${String(port)}/`, [watch], false)).toBe(7)
    expect([watch.asked, watch.ended]).toEqual([[], []])
  })

  it('shows postNetwork to each policy that let a connection through', async () => {
    const counted = new Watch()
    const refusing = new Watch(['127.0.0.1'])
    expect(await held(`curl -sS http://127.0.0.1:${String(port)}/`, [counted, refusing])).toBe(7)
    expect(counted.ended.map((ctx) => ctx.ended)).toEqual(['refused'])
    expect([counted.open, refusing.open, refusing.ended]).toEqual([0, 0, []])
  })

  it('lets a connection through on an empty answer and tells it how it ended', async () => {
    const ended: NetworkResultContext[] = []
    const quiet: Policy = {
      preNetwork: () => [],
      postNetwork: (ctx) => {
        ended.push(ctx)
        return null
      },
    }
    expect(await held(`curl -sS http://127.0.0.1:${String(port)}/`, [quiet])).toBe(0)
    for (let i = 0; i < 100 && ended.length === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    expect(ended.map((ctx) => ctx.ended)).toEqual(['closed'])
  })

  it('cuts a connection past its Limit with a reset', async () => {
    const watch = new Watch([], new Limit({ maxBytes: 40 }))
    expect(await held(`curl -sS http://127.0.0.1:${String(port)}/`, [watch])).not.toBe(0)
    await settled(watch, 1)
    expect(watch.ended.map((ctx) => ctx.ended)).toEqual(['limit'])
    expect((watch.ended[0]?.bytesSent ?? 0) + (watch.ended[0]?.bytesReceived ?? 0)).toBe(40)
  })

  it('ends a connection a timeout cuts short', async () => {
    const silent = createServer(() => undefined)
    await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', resolve))
    const counted = new Watch()
    try {
      const at = (silent.address() as AddressInfo).port
      expect(await held(`timeout 0.3 curl -sS http://127.0.0.1:${String(at)}/`, [counted])).toBe(
        124,
      )
      silent.closeAllConnections()
      await settled(counted, 1)
    } finally {
      await new Promise((resolve) => silent.close(resolve))
    }
    expect(counted.ended).toHaveLength(1)
    expect(counted.open).toBe(0)
  })

  // A RAM mount whose listing first asks a server, as a remote VFS's client
  // would.
  class Remote extends RAMVFS {
    override async readdir(path: PathSpec): Promise<FileStat[]> {
      await ask(port)
      return super.readdir(path)
    }
  }

  it('names the command a mount connection opens for', async () => {
    const watch = new Watch()
    const ws = new Workspace({ '/remote': new Remote() })
    ws.policies.add(watch)
    try {
      expect((await ws.shell('ls /remote')).exitCode).toBe(0)
      await settled(watch, 1)
    } finally {
      await ws.close()
    }
    expect(watch.asked.map((ctx) => [ctx.command, ctx.port])).toEqual([['ls', port]])
    expect(watch.ended.map((ctx) => ctx.ended)).toEqual(['closed'])
  })

  it("names a CLI's program and words for a connection it opens", async () => {
    const watch = new Watch()
    const ws = new Workspace({ '/data': new RAMVFS() })
    ws.registerCli(
      'acme',
      new CLI({
        spec: new CommandSpec({ name: 'acme', subcommands: [new CommandSpec({ name: 'deploy' })] }),
        handlers: {
          deploy: new CLIHandler({
            fn: async () => {
              await ask(port)
              return [null, new IOResult()]
            },
          }),
        },
      }),
    )
    ws.policies.add(watch)
    try {
      expect((await ws.shell('acme deploy')).exitCode).toBe(0)
    } finally {
      await ws.close()
    }
    const [asked] = watch.asked
    expect([asked?.command, asked?.program, asked?.line]).toEqual([
      'acme',
      ['acme', 'deploy'],
      'acme deploy',
    ])
    expect(asked?.words?.map((word) => word.text)).toEqual(['acme', 'deploy'])
  })

  it('judges a positional connect as any other', async () => {
    const watch = new Watch(['127.0.0.1'])
    const got = await probed(() => drained(new Socket().connect(port, '127.0.0.1')), watch)
    expect(got).toBe('')
    expect(watch.asked.map((ctx) => [ctx.address, ctx.port])).toEqual([['127.0.0.1', port]])
  })

  it("judges each address a connection falls back to, through the program's own lookup", async () => {
    const watch = new Watch(['10.255.255.1'])
    const lookup = ((
      _host: string,
      _options: unknown,
      done: (err: null, addresses: { address: string; family: number }[]) => void,
    ) => {
      done(null, [
        { address: '10.255.255.1', family: 4 },
        { address: '127.0.0.1', family: 4 },
      ])
    }) as unknown as LookupFunction
    const got = await probed(() => drained(netConnect({ host: 'two.test', port, lookup })), watch)
    expect(got).toContain('ok')
    expect(watch.asked.map((ctx) => [ctx.host, ctx.address])).toEqual([
      ['two.test', '10.255.255.1'],
      ['two.test', '127.0.0.1'],
    ])
    await settled(watch, 1)
    expect(watch.ended.map((ctx) => [ctx.address, ctx.ended])).toEqual([['127.0.0.1', 'closed']])
  })

  // A RAM mount whose read asks a server between its two chunks, as a
  // remote VFS's client fetches the rest of a file.
  class Streaming extends RAMVFS {
    override read(): AsyncIterable<Uint8Array> {
      const at = port
      return (async function* () {
        yield new TextEncoder().encode('a')
        await ask(at)
        yield new TextEncoder().encode('b')
      })()
    }
  }

  it('keeps a file stream under its egress past the op', async () => {
    const watch = new Watch()
    const ws = new Workspace({ '/remote': new Streaming() })
    ws.policies.add(watch)
    try {
      const stream = await ws.vfs.read('/remote/f', { stream: true })
      let got = ''
      for await (const chunk of stream) got += new TextDecoder().decode(chunk)
      expect(got).toBe('ab')
    } finally {
      await ws.close()
    }
    expect(watch.asked.map((ctx) => ctx.port)).toEqual([port])
  })

  it('lets a mount go when its file stream is closed unread', async () => {
    const ws = new Workspace({ '/remote': new Streaming() })
    ws.policies.add(new Watch())
    try {
      const stream = await ws.vfs.read('/remote/f', { stream: true })
      await stream[Symbol.asyncIterator]().return?.()
      await Promise.race([
        ws.unmount('/remote'),
        new Promise((_, reject) =>
          setTimeout(() => {
            reject(new Error('unmount waited'))
          }, 5000),
        ),
      ])
    } finally {
      await ws.close()
    }
  })

  it('keeps a saved process substitution under a rule', async () => {
    const ws = new Workspace({ '/data': new RAMVFS() }, { network: false })
    try {
      const line = 'f() { exec 3<"$1"; }; f <(printf \'a\\nb\\n\'); cat <&3'
      expect(new TextDecoder().decode((await ws.shell(line)).stdout)).toBe('a\nb\n')
    } finally {
      await ws.close()
    }
  })

  // A RAM mount whose follow asks a server between two lines, as a remote
  // VFS's change stream polls for what is new.
  class Following extends RAMVFS {
    override follow(): Promise<AsyncIterable<Uint8Array> | null> {
      const at = port
      return Promise.resolve(
        (async function* () {
          yield new TextEncoder().encode('a\n')
          await ask(at)
          yield new TextEncoder().encode('b\n')
        })(),
      )
    }
  }

  it('keeps a follow stream under its egress past the op', async () => {
    const watch = new Watch()
    const ws = new Workspace({ '/remote': [new Following(), MountMode.WRITE] as const })
    ws.policies.add(watch)
    try {
      await ws.shell('echo x > /remote/f')
      const stream = (await ws.dispatch('follow', '/remote/f', [1, 1])) as AsyncIterable<Uint8Array>
      let got = ''
      for await (const chunk of stream) got += new TextDecoder().decode(chunk)
      expect(got).toBe('a\nb\n')
    } finally {
      await ws.close()
    }
    expect(watch.asked.map((ctx) => ctx.port)).toEqual([port])
  })

  // A RAM mount whose follow hands out a separate iterator whose close tells
  // the server it is done, as a change stream drops its cursor.
  class Unsubscribing extends RAMVFS {
    override follow(): Promise<AsyncIterable<Uint8Array> | null> {
      const at = port
      return Promise.resolve({
        [Symbol.asyncIterator]: () => ({
          next: (): Promise<IteratorResult<Uint8Array>> =>
            Promise.resolve({ value: undefined, done: true }),
          return: async (): Promise<IteratorResult<Uint8Array>> => {
            await ask(at)
            return { value: undefined, done: true }
          },
        }),
      })
    }
  }

  it('closes a follow stream as its owner', async () => {
    const watch = new Watch()
    const ws = new Workspace({ '/remote': [new Unsubscribing(), MountMode.WRITE] as const })
    ws.policies.add(watch)
    try {
      await ws.shell('echo x > /remote/f')
      const stream = (await ws.dispatch('follow', '/remote/f', [1, 1])) as AsyncIterable<Uint8Array>
      await stream[Symbol.asyncIterator]().return?.()
    } finally {
      await ws.close()
    }
    expect(watch.asked.map((ctx) => ctx.port)).toEqual([port])
  })

  it('holds each session to its profile network besides the workspace one', async () => {
    const held = { allowed_domains: [`127.0.0.1:${String(port)}`] }
    const ws = new Workspace(
      { '/data': new RAMVFS() },
      {
        network: { denied_domains: ['10.0.0.0/8'] },
        profiles: {
          agent: SessionProfile({ network: held }),
          review: SessionProfile({ network: false }),
          wide: SessionProfile({ network: true }),
        },
      },
    )
    ws.createSession('a', { profile: 'agent' })
    ws.createSession('r', { profile: 'review' })
    ws.createSession('w', { profile: 'wide' })
    const line = `curl -sS http://127.0.0.1:${String(port)}/`
    try {
      for (const [sessionId, exitCode] of [
        ['a', 0],
        ['r', 7],
        ['w', 0],
      ] as const) {
        expect((await ws.shell(line, { sessionId })).exitCode, sessionId).toBe(exitCode)
      }
      expect(ws.registry.networkOf(held)).toBe(ws.registry.networkOf(held))
      expect(ws.registry.networkOf(null)).toBe(ws.registry.network)
      expect(ws.registry.narrowedNetworks()).toHaveLength(2)
    } finally {
      await ws.close()
    }
  })

  it('sends a routed connection where its route names, judged there', async () => {
    const to = `127.0.0.1:${String(port)}`
    expect(await fetched({ routes: { 'svc.test:5003': to } }, 'http://svc.test:5003/')).toBe(0)
    expect(await fetched({ routes: { 'SVC.test.:5003': to } }, 'http://svc.test:5003/')).toBe(0)
    const held = { allowed_domains: [to], routes: { 'localhost:5003': to } }
    expect(await fetched(held, 'http://localhost:5003/')).toBe(0)
    expect(await fetched(held, 'http://localhost:5004/')).toBe(7)
    expect(await fetched(held, `http://127.0.0.1:${String(port + 1)}/`)).toBe(7)
    const target = { allowed_domains: ['localhost'], routes: { 'localhost:5003': to } }
    expect(await fetched(target, 'http://localhost:5003/')).toBe(7)
  })

  it("sends each workspace's same address to its own end", async () => {
    const other = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain', connection: 'close' })
      res.end('other\n')
    })
    await new Promise<void>((resolve) => other.listen(0, '127.0.0.1', resolve))
    const at = (other.address() as AddressInfo).port
    const t1 = new Workspace(
      { '/data': new RAMVFS() },
      { network: { routes: { 'localhost:5003': `127.0.0.1:${String(port)}` } } },
    )
    const t2 = new Workspace(
      { '/data': new RAMVFS() },
      { network: { routes: { 'localhost:5003': `127.0.0.1:${String(at)}` } } },
    )
    try {
      expect(await Promise.all([read5003(t1), read5003(t2), read5003(t1)])).toEqual([
        'ok\n',
        'other\n',
        'ok\n',
      ])
    } finally {
      await t1.close()
      await t2.close()
      other.closeAllConnections()
      await new Promise((resolve) => other.close(resolve))
    }
  })

  it('hands the hooks the end a route names', async () => {
    const watch = new Watch()
    const network = { routes: { 'svc.test:5003': `127.0.0.1:${String(port)}` } }
    expect(await held('curl -sS http://svc.test:5003/', [watch], network)).toBe(0)
    expect([watch.asked[0]?.address, watch.asked[0]?.port]).toEqual(['127.0.0.1', port])
  })

  it("routes each session by its profile's routes over the workspace's", async () => {
    const ws = new Workspace(
      { '/data': new RAMVFS() },
      {
        network: { routes: { 'svc.test:5003': '127.0.0.1:1' } },
        profiles: {
          agent: SessionProfile({
            network: { routes: { 'svc.test:5003': `127.0.0.1:${String(port)}` } },
          }),
        },
      },
    )
    ws.createSession('a', { profile: 'agent' })
    try {
      expect((await ws.shell('curl -sS http://svc.test:5003/', { sessionId: 'a' })).exitCode).toBe(
        0,
      )
      expect((await ws.shell('curl -sS http://svc.test:5003/')).exitCode).toBe(7)
    } finally {
      await ws.close()
    }
  })

  it('refuses a profile network that is not a setting', () => {
    expect(() => SessionProfile({ network: { allow: ['a.com'] } })).toThrow(
      /network is true, false or/,
    )
    expect(() => SessionProfile({ network: { denied_domains: ['10.0.0.0/33'] } })).toThrow(
      /is not an address, a range/,
    )
  })
})

// Mirrors test_mcp.py's network refusal; the fixture is outside rootDir, so it is imported by URL.
describe('an MCP CLI', () => {
  interface Fixture {
    TOKEN: string
    servedMcp: () => Promise<{ url: string; requests: unknown[]; close: () => Promise<void> }>
  }
  const FIXTURE = pathToFileURL(
    resolve(fileURLToPath(import.meta.url), '../../../../core/tests/fixtures/mcp_server.ts'),
  ).href

  it("checks a native tool against the calling session's network policy", async () => {
    const { TOKEN, servedMcp } = (await import(FIXTURE)) as Fixture
    const fake = await servedMcp()
    const ws = new Workspace({})
    const script = new ScriptSource(`
def pre_network(ctx):
    if (ctx["session_id"] == "limited" and ctx["command"] == "fruit"
            and ctx["program"] == ["fruit", "list_items"]):
        return {"kind": "deny", "reason": "offline"}
`)
    try {
      await ws.registerMcp('fruit', { url: fake.url, auth: { type: 'bearer', token: TOKEN } })
      const limited = await ws.session('limited', {
        profile: SessionProfile({ policy: { pre_network: [{ script }] } }),
      })
      const list = ws.tools.mcp.get('list_items')
      expect((await list?.execute({}))?.content[0]?.text).toBe('apple\nbanana')
      fake.requests.length = 0
      const tool = limited.tools.mcp.get('list_items')
      if (!tool) throw new Error('missing native tool')
      expect((await tool.execute({})).isError).toBe(true)
      const nested = await runWithEgress(
        null,
        ws.policies,
        () => tool.execute({}),
        ws.defaultSessionId,
      )
      expect(nested.isError).toBe(true)
      expect(fake.requests).toEqual([])
      const echo = await limited.tools.mcp.get('echo_args')?.execute({})
      expect(echo?.content[0]?.text).toBe('{}')
      expect((await list?.execute({}))?.content[0]?.text).toBe('apple\nbanana')
    } finally {
      await ws.close()
      await fake.close()
    }
  })

  it.each(['policy', 'network'])('never reaches a server the %s refuses', async (refusal) => {
    const { TOKEN, servedMcp } = (await import(FIXTURE)) as Fixture
    const fake = await servedMcp()
    const config = { url: fake.url, auth: { type: 'bearer', token: TOKEN } }
    const cli = await mcpCli(config)
    fake.requests.length = 0
    const ws = new Workspace({ '/data': new RAMVFS() }, { network: refusal !== 'network' })
    if (refusal === 'policy') {
      ws.policies.add({ preNetwork: (): Deny => ({ kind: 'deny', reason: 'not for this tenant' }) })
    }
    try {
      ws.registerCli('fx', cli, config)
      expect((await ws.shell('fx list-items')).exitCode).toBe(1)
      expect(fake.requests).toEqual([])
    } finally {
      await ws.close()
      await fake.close()
    }
  })
  it.each([
    ['a listening policy', 'echo offline >/dev/null; fx list-items', null],
    ['a narrower session rule', 'fx list-items', 'closed'],
  ])('never lets %s ride the kept client', async (_name, line, session) => {
    const { TOKEN, servedMcp } = (await import(FIXTURE)) as Fixture
    const fake = await servedMcp()
    const config = { url: fake.url, auth: { type: 'bearer', token: TOKEN } }
    const ws = new Workspace({ '/data': new RAMVFS() })
    ws.policies.add({
      preNetwork: (ctx: NetworkContext): Deny | null =>
        ctx.line?.includes('offline') === true ? { kind: 'deny', reason: 'offline' } : null,
    })
    try {
      ws.registerCli('fx', await mcpCli(config), config)
      expect((await ws.shell('fx list-items')).exitCode).toBe(0)
      ws.createSession('closed', { profile: SessionProfile({ network: false }) })
      fake.requests.length = 0
      expect((await ws.shell(line, session === null ? {} : { sessionId: session })).exitCode).toBe(
        1,
      )
      expect(fake.requests).toEqual([])
    } finally {
      await ws.close()
      await fake.close()
    }
  })
})

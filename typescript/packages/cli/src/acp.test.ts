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

import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Command } from 'commander'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type CliRun, runCli } from '../tests/fixtures/run_cli.ts'
import { mcpServer, registerAcpCommand, workspaceOf } from './acp.ts'

describe('workspaceOf', () => {
  it.each([
    ['http://127.0.0.1:8765/v1/workspaces/demo/rpc', 'demo'],
    ['https://h.example/base/v1/workspaces/a%2Fb/rpc?session_id=s', 'a/b'],
  ])('reads %s', (url, expected) => {
    expect(workspaceOf(url)).toBe(expected)
  })
})

describe('mcpServer', () => {
  it('runs mirage mcp on the same session', () => {
    expect(mcpServer('demo', 'agent')).toEqual({
      name: 'mirage',
      command: process.execPath,
      args: [process.argv[1], 'mcp', '--workspace', 'demo', '--session', 'agent'],
      env: [],
    })
    expect(mcpServer('demo', undefined).args).not.toContain('--session')
  })
})

describe('registerAcpCommand', () => {
  it.each([
    [
      ['-w', 'demo', 'agent', '--config', 'agent.yaml'],
      ['agent', '--config', 'agent.yaml'],
    ],
    [
      ['-w', 'demo', '--', 'agent', '-w', 'x'],
      ['agent', '-w', 'x'],
    ],
  ])('leaves the options after the agent to the agent (%j)', async (argv, agent) => {
    const program = new Command().enablePositionalOptions()
    registerAcpCommand(program)
    const seen: [string[], Record<string, string | undefined>][] = []
    program.commands
      .find((command) => command.name() === 'acp')
      ?.action((given: string[], options: Record<string, string | undefined>) => {
        seen.push([given, options])
      })
    await program.parseAsync(['acp', ...argv], { from: 'user' })
    expect(seen).toEqual([[agent, { workspace: 'demo', root: '/' }]])
  })
})

// The agent's relay carries stdio, which an in-process run does not own: it
// is stood in for by one that keeps what it was handed and answers
// `relay.answer`, an exit status or an error to throw.
const relay = vi.hoisted(() => ({ answer: 0 as number | Error, seen: [] as unknown[][] }))

vi.mock('@struktoai/mirage-server/acp', () => ({
  relayStdio: async (
    agent: string[],
    url: string,
    token: () => Promise<string>,
    server: unknown,
    root: string,
  ): Promise<number> => {
    relay.seen.push([agent, url, await token(), server, root])
    if (relay.answer instanceof Error) throw relay.answer
    return relay.answer
  },
}))

describe('mirage acp', () => {
  let home = ''
  let server: Server | undefined

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'mirage-acp-'))
    relay.seen.splice(0)
  })

  afterEach(() => {
    server?.close()
    server = undefined
    rmSync(home, { recursive: true, force: true })
  })

  /** A daemon holding `ws_1`, whose one session is `agent`. */
  async function daemon(): Promise<string> {
    server = createServer((req, res) => {
      const body =
        req.url?.endsWith('/sessions') === true ? { items: [{ session_id: 'agent' }] } : {}
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body))
    })
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve))
    return `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`
  }

  function acp(url: string, args: string[], answer: number | Error = 0): Promise<CliRun> {
    relay.answer = answer
    return runCli(['acp', ...args], {
      MIRAGE_HOME: home,
      MIRAGE_CONTEXT: '',
      MIRAGE_DAEMON_URL: url,
      MIRAGE_TOKEN: 'tk',
    })
  }

  const AGENT = ['-w', 'ws_1', '-s', 'agent', '--root', '/proj', '--', 'my-agent', '--flag']

  it('runs the agent on the workspace session and its root', async () => {
    const url = await daemon()
    expect((await acp(url, AGENT)).code).toBe(0)
    expect(relay.seen).toEqual([
      [
        ['my-agent', '--flag'],
        `${url}/v1/workspaces/ws_1/rpc?session_id=agent`,
        'tk',
        mcpServer('ws_1', 'agent'),
        '/proj',
      ],
    ])
  })

  it("exits with the agent's status, and 127 for an agent not installed", async () => {
    const url = await daemon()
    expect((await acp(url, AGENT, 3)).code).toBe(3)
    const gone = Object.assign(new Error('spawn my-agent ENOENT'), { code: 'ENOENT' })
    const missing = await acp(url, AGENT, gone)
    expect(missing.code).toBe(127)
    expect(missing.stderr).toBe('acp: my-agent: command not found\n')
    const broke = await acp(url, AGENT, new Error('the relay broke'))
    expect(broke.code).toBe(1)
    expect(broke.stderr).toContain('the relay broke')
  })

  it.each([
    [['-c', 'a.yaml', '-w', 'ws_1', '--', 'agent'], 'pass --config or --workspace, not both'],
    [['-w', 'ws_1', '--root', 'p', 'agent'], '--root takes an absolute workspace path'],
    [['-c', 'missing.yaml', 'agent'], 'missing.yaml'],
  ])('refuses %j with exit 2', async (args, message) => {
    const r = await acp('http://127.0.0.1:9', args)
    expect(r.code).toBe(2)
    expect(r.stderr).toContain(message)
    expect(relay.seen).toEqual([])
  })
})

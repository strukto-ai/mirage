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
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type CliRun, runCli } from '../tests/fixtures/run_cli.ts'
import { RPC_ENV_NAMES } from './rpc.ts'

// The relay itself carries stdio, which an in-process run does not own:
// it is stood in for by one that keeps the URL and token it was handed.
const relayed = vi.hoisted(() => [] as string[])

vi.mock('@struktoai/mirage-server/rpc', () => ({
  relayStdio: async (url: string, token: () => Promise<string>): Promise<void> => {
    relayed.push(`${url} ${await token()}`)
  },
}))

let home = ''
let server: Server | undefined

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'mirage-rpc-'))
  relayed.splice(0)
})

afterEach(() => {
  server?.close()
  server = undefined
  rmSync(home, { recursive: true, force: true })
})

/** A daemon holding `ws_1`, whose one session is `agent`; keeps each call. */
async function daemon(): Promise<{ url: string; calls: string[] }> {
  const calls: string[] = []
  server = createServer((req, res) => {
    if (req.url !== '/v1/health') calls.push(`${req.method ?? ''} ${req.url ?? ''}`)
    const body = req.url?.endsWith('/sessions') === true ? { items: [{ session_id: 'agent' }] } : {}
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body))
  })
  await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  return { url: `http://127.0.0.1:${String(port)}`, calls }
}

function mirage(url: string, args: string[]): Promise<CliRun> {
  return runCli(['rpc', ...args], {
    MIRAGE_HOME: home,
    MIRAGE_CONTEXT: '',
    MIRAGE_DAEMON_URL: url,
    MIRAGE_TOKEN: 'tk',
  })
}

describe('mirage rpc', () => {
  it('reads the rpc config names first', () => {
    expect(RPC_ENV_NAMES).toEqual(['MIRAGE_RPC_CONFIG', 'MIRAGE_CONFIG'])
  })

  it("relays a daemon workspace's session to its rpc endpoint", async () => {
    const { url, calls } = await daemon()
    expect((await mirage(url, ['-w', 'ws_1', '-s', 'agent'])).code).toBe(0)
    expect(relayed).toEqual([`${url}/v1/workspaces/ws_1/rpc?session_id=agent tk`])
    expect(calls).toEqual(['GET /v1/workspaces/ws_1', 'GET /v1/workspaces/ws_1/sessions'])
  })

  it('takes a config or a workspace, not both, and a config that exists', async () => {
    const both = await mirage('http://127.0.0.1:9', ['cfg.yaml', '-w', 'ws_1'])
    expect(both.code).toBe(2)
    expect(both.stderr).toContain('pass a config or --workspace, not both')
    expect((await mirage('http://127.0.0.1:9', [join(home, 'missing.yaml')])).code).toBe(2)
    expect(relayed).toEqual([])
  })
})

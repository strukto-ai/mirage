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

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { type CliRun, runCli } from '../tests/fixtures/run_cli.ts'
import { DaemonClient } from './client.ts'
import { readLogin, removeLogin, writeContext, writeLogin, type Login } from './credentials.ts'
import { ENV_DAEMON_URL, ENV_TOKEN } from './env.ts'
import { MCP_ENV_NAMES, relayWorkspace } from './mcp.ts'

const tempDirs: string[] = []

function mkTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'mirage-mcp-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('mirage mcp', () => {
  it('reads the mcp config names first', () => {
    expect(MCP_ENV_NAMES).toEqual(['MIRAGE_MCP_CONFIG', 'MIRAGE_CONFIG'])
  })
})

const TOKEN = 'mcp-test-token'

// The relay itself carries stdio, which an in-process run does not own:
// it is stood in for by one that keeps the URL and token it was handed.
const relayed = vi.hoisted(() => [] as string[])

vi.mock('@struktoai/mirage-server/mcp', () => ({
  relayStdio: async (url: string, token: () => Promise<string>): Promise<void> => {
    relayed.push(`${url} ${await token()}`)
  },
}))

interface McpDaemon {
  url: string
  calls: string[]
  posted: unknown[]
  close: () => Promise<void>
}

/**
 * The daemon `mirage mcp` reaches. It creates `minted`, answers the session
 * list with `sessions` (a status and a body) and a delete with `deleted`,
 * and every other call with `{ id: 'minted' }`; it keeps every call but the
 * health check, and the bodies of the creates.
 */
async function mcpDaemon(
  sessions: [number, unknown] = [200, { items: [] }],
  deleted = 200,
): Promise<McpDaemon> {
  const calls: string[] = []
  const posted: unknown[] = []
  const stub = createHttpServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const call = `${req.method ?? ''} ${req.url ?? ''}`
      if (req.url !== '/v1/health') calls.push(call)
      if (call === 'POST /v1/workspaces') {
        posted.push(JSON.parse(Buffer.concat(chunks).toString('utf-8')))
      }
      const [status, body] =
        req.url?.endsWith('/sessions') === true
          ? sessions
          : req.method === 'DELETE'
            ? [deleted, {}]
            : [req.method === 'POST' ? 201 : 200, { id: 'minted' }]
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
    })
  })
  await new Promise<void>((resolve) => stub.listen(0, '127.0.0.1', resolve))
  return {
    url: `http://127.0.0.1:${String((stub.address() as AddressInfo).port)}`,
    calls,
    posted,
    close: () =>
      new Promise((resolve) =>
        stub.close(() => {
          resolve()
        }),
      ),
  }
}

function mirage(url: string, args: string[]): Promise<CliRun> {
  return runCli(args, {
    MIRAGE_HOME: mkTempDir(),
    MIRAGE_CONTEXT: '',
    [ENV_DAEMON_URL]: url,
    [ENV_TOKEN]: TOKEN,
  })
}

function writeConfig(text = 'mounts:\n  /:\n    vfs: ram\n    mode: WRITE\n'): string {
  const path = join(mkTempDir(), 'workspace.yaml')
  writeFileSync(path, text)
  return path
}

describe('mirage mcp over stdio', () => {
  beforeEach(() => {
    relayed.splice(0)
  })

  it('relays a minted workspace as its session, then deletes it', async () => {
    const daemon = await mcpDaemon([200, { items: [{ session_id: 'agent', cwd: '/' }] }])
    try {
      const r = await mirage(daemon.url, ['mcp', writeConfig(), '-s', 'agent', '--all-calls'])
      expect(r.code).toBe(0)
      expect(relayed).toEqual([
        `${daemon.url}/v1/workspaces/minted/mcp?session_id=agent&calls=all ${TOKEN}`,
      ])
      expect(daemon.calls).toEqual([
        'POST /v1/workspaces',
        'GET /v1/workspaces/minted/sessions',
        'DELETE /v1/workspaces/minted',
      ])
    } finally {
      await daemon.close()
    }
  })

  it('serves a daemon workspace or a named config, and leaves either', async () => {
    const daemon = await mcpDaemon()
    try {
      expect((await mirage(daemon.url, ['mcp', '-w', 'ws_1'])).code).toBe(0)
      const named = writeConfig('workspace_id: named\nmounts:\n  /:\n    vfs: ram\n')
      expect((await mirage(daemon.url, ['mcp', named])).code).toBe(0)
      expect(relayed).toEqual([
        `${daemon.url}/v1/workspaces/ws_1/mcp ${TOKEN}`,
        `${daemon.url}/v1/workspaces/minted/mcp ${TOKEN}`,
      ])
      expect(daemon.calls).toEqual(['GET /v1/workspaces/ws_1', 'POST /v1/workspaces'])
    } finally {
      await daemon.close()
    }
  })

  it.each([
    [
      [500, { error: { code: 'internal', message: 'sessions on fire' } }],
      'error 500: sessions on fire',
    ],
    [[200, [{ session_id: 'agent', cwd: '/' }]], 'the server answered no list'],
    [[200, { items: [{ session_id: 'other', cwd: '/' }] }], 'session not found: agent'],
  ] as [[number, unknown], string][])(
    'deletes its workspace and exits 2 for the session answer %j',
    async (sessions, message) => {
      const daemon = await mcpDaemon(sessions)
      try {
        const r = await mirage(daemon.url, ['mcp', writeConfig(), '-s', 'agent'])
        expect(r.code).toBe(2)
        expect(r.stderr).toBe(`${message}\n`)
        expect(relayed).toEqual([])
        expect(daemon.calls).toContain('DELETE /v1/workspaces/minted')
      } finally {
        await daemon.close()
      }
    },
  )

  it('reports a delete the server refuses', async () => {
    const daemon = await mcpDaemon([200, { items: [] }], 500)
    try {
      const r = await mirage(daemon.url, ['mcp', writeConfig()])
      expect(r.code).toBe(0)
      expect(r.stderr).toBe('could not delete workspace minted: error 500\n')
    } finally {
      await daemon.close()
    }
  })

  it('sends a saved policy name in its config as written', async () => {
    const daemon = await mcpDaemon()
    try {
      const config = writeConfig(
        'mounts:\n  /:\n    vfs: ram\n' +
          'profiles:\n  reviewer:\n    policy:\n      pre_command:\n        - script: guard.py\n',
      )
      expect((await mirage(daemon.url, ['mcp', config])).code).toBe(0)
      expect(daemon.posted).toHaveLength(1)
      expect(daemon.posted[0]).toMatchObject({
        config: { profiles: { reviewer: { policy: { pre_command: [{ script: 'guard.py' }] } } } },
      })
    } finally {
      await daemon.close()
    }
  })

  it('takes a config or a workspace, not both, and a config that exists', async () => {
    const both = await mirage('http://127.0.0.1:9', ['mcp', writeConfig(), '-w', 'ws_1'])
    expect(both.code).toBe(2)
    expect(both.stderr).toContain('pass a config or --workspace, not both')
    const missing = join(mkTempDir(), 'missing.yaml')
    expect((await mirage('http://127.0.0.1:9', ['mcp', missing])).code).toBe(2)
  })
})

async function stubDaemon(refused: readonly string[] = []): Promise<{
  url: string
  calls: string[]
  teams: (string | string[] | undefined)[]
  close: () => Promise<void>
}> {
  const calls: string[] = []
  const teams: (string | string[] | undefined)[] = []
  const stub = createHttpServer((req, res) => {
    const sent = req.headers.authorization ?? ''
    calls.push(`${req.method ?? ''} ${req.url ?? ''} ${sent}`)
    teams.push(req.headers['x-strukto-team'])
    const refresh = req.url === '/oauth/token'
    const refuse = req.method === 'DELETE' && refused.includes(sent)
    res.writeHead(refuse ? 401 : req.method === 'POST' && !refresh ? 201 : 200, {
      'content-type': 'application/json',
    })
    res.end(
      JSON.stringify(refresh ? { access_token: 'fresh', expires_in: 86400 } : { id: 'minted' }),
    )
  })
  await new Promise<void>((resolve) => stub.listen(0, '127.0.0.1', resolve))
  return {
    url: `http://127.0.0.1:${String((stub.address() as AddressInfo).port)}`,
    calls,
    teams,
    close: () => {
      const closed = stub[Symbol.asyncDispose]()
      stub.closeAllConnections()
      return closed
    },
  }
}

function loggedIn(url: string, fields: Partial<Login> = {}): Login {
  vi.stubEnv('MIRAGE_HOME', mkTempDir())
  vi.stubEnv(ENV_DAEMON_URL, url)
  vi.stubEnv(ENV_TOKEN, undefined)
  const login: Login = {
    url,
    access_token: 'from-login',
    logged_in_at: Date.now() / 1000,
    refresh_token: null,
    expires_at: null,
    client_id: null,
    token_endpoint: null,
    ...fields,
  }
  writeLogin(login)
  return login
}

describe('relayWorkspace', () => {
  // relayWorkspace checks a config with @struktoai/mirage-node/config, which
  // loads Mirage's core: about 2 s cold, past 5 s on a busy runner. Loaded
  // once here, so the first test's 5 s isn't spent on it.
  beforeAll(async () => {
    await import('@struktoai/mirage-node/config')
  }, 60_000)

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('deletes its workspace with its own token after its login ended', async () => {
    const daemon = await stubDaemon()
    try {
      loggedIn(daemon.url)
      await relayWorkspace(writeConfig(), undefined, undefined, 'mcp', async (_url, token) => {
        expect(await token()).toBe('from-login')
        removeLogin()
      })
    } finally {
      await daemon.close()
    }
    expect(daemon.calls).toContain('DELETE /v1/workspaces/minted Bearer from-login')
    expect(readLogin()).toBeNull()
  })

  it("acts in its login's team, the relay and the delete as well", async () => {
    const daemon = await stubDaemon()
    try {
      loggedIn(daemon.url)
      writeContext('local', { url: '', team: 'team_acme' })
      await relayWorkspace(writeConfig(), undefined, undefined, 'mcp', (_url, _token, headers) => {
        expect(headers).toEqual({ 'x-strukto-team': 'team_acme' })
        return Promise.resolve()
      })
    } finally {
      await daemon.close()
    }
    expect(daemon.calls).toContain('DELETE /v1/workspaces/minted Bearer from-login')
    expect(daemon.teams.length).toBeGreaterThan(1)
    expect(daemon.teams.every((team) => team === 'team_acme')).toBe(true)
  })

  it('deletes its workspace on its own server', async () => {
    const daemon = await stubDaemon()
    const other = await stubDaemon()
    try {
      loggedIn(daemon.url)
      await relayWorkspace(writeConfig(), undefined, undefined, 'mcp', async (_url, token) => {
        await token()
        vi.stubEnv(ENV_DAEMON_URL, other.url)
      })
    } finally {
      await daemon.close()
      await other.close()
    }
    expect(daemon.calls).toContain('DELETE /v1/workspaces/minted Bearer from-login')
    expect(other.calls).toEqual([])
  })

  it('refreshes an ended token to delete its workspace', async () => {
    const daemon = await stubDaemon(['Bearer from-login'])
    try {
      const login = loggedIn(daemon.url, {
        refresh_token: 'r1',
        expires_at: Date.now() / 1000 + 3600,
        client_id: 'client_cli',
        token_endpoint: `${daemon.url}/oauth/token`,
      })
      await relayWorkspace(writeConfig(), undefined, undefined, 'mcp', async (_url, token) => {
        expect(await token()).toBe('from-login')
        writeLogin({ ...login, expires_at: Date.now() / 1000 - 1 })
      })
    } finally {
      await daemon.close()
    }
    expect(daemon.calls).toContain('DELETE /v1/workspaces/minted Bearer fresh')
  })

  it('deletes its workspace without waiting on a refresh', async () => {
    const daemon = await stubDaemon()
    try {
      const login = loggedIn(daemon.url, {
        refresh_token: 'r1',
        expires_at: Date.now() / 1000 + 3600,
        client_id: 'client_cli',
        token_endpoint: 'http://127.0.0.1:1/oauth/token',
      })
      await relayWorkspace(writeConfig(), undefined, undefined, 'mcp', async (_url, token) => {
        expect(await token()).toBe('from-login')
        writeLogin({ ...login, expires_at: Date.now() / 1000 + 10 })
      })
    } finally {
      await daemon.close()
    }
    expect(daemon.calls).toContain('DELETE /v1/workspaces/minted Bearer from-login')
  })

  it('reports a delete it cannot refresh a token for', async () => {
    const daemon = await stubDaemon(['Bearer from-login'])
    const stderr: string[] = []
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderr.push(String(chunk))
      return true
    })
    try {
      const login = loggedIn(daemon.url, { expires_at: Date.now() / 1000 + 3600 })
      await relayWorkspace(writeConfig(), undefined, undefined, 'mcp', async (_url, token) => {
        expect(await token()).toBe('from-login')
        writeLogin({ ...login, expires_at: Date.now() / 1000 - 1 })
      })
    } finally {
      vi.restoreAllMocks()
      await daemon.close()
    }
    expect(daemon.calls.at(-1)).toBe('DELETE /v1/workspaces/minted Bearer from-login')
    expect(stderr.join('')).toContain('could not delete workspace minted: the token has expired')
  })
})

describe('mirage mcp with no daemon', () => {
  it('fails before any request', async () => {
    vi.spyOn(DaemonClient.prototype, 'ensureRunning').mockRejectedValueOnce(
      new Error('daemon not reachable at the url'),
    )
    try {
      const r = await mirage('http://127.0.0.1:9', ['mcp', '-w', 'ws_1'])
      expect(r.code).toBe(1)
      expect(r.stderr).toBe('daemon not reachable at the url\n')
    } finally {
      vi.restoreAllMocks()
    }
  })
})

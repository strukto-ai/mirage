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
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { type CliRun, runCli } from '../tests/fixtures/run_cli.ts'
import { parseMountModes } from './session.ts'

describe('parseMountModes', () => {
  it('parses mode suffixes and defaults bare prefixes to exec', () => {
    expect(parseMountModes(['/data:read', '/scratch:write', '/tools'])).toEqual({
      '/data': 'read',
      '/scratch': 'write',
      '/tools': 'exec',
    })
  })

  it('parses filesystem alias mode suffixes', () => {
    expect(parseMountModes(['/data:r', '/scratch:rw', '/bin:rwx'])).toEqual({
      '/data': 'r',
      '/scratch': 'rw',
      '/bin': 'rwx',
    })
  })

  it('keeps colons that are not mode suffixes in the prefix', () => {
    expect(parseMountModes(['/weird:name'])).toEqual({ '/weird:name': 'exec' })
  })
})

interface Call {
  method: string
  url: string
  body: unknown
}

/** The daemon's session routes: answers every call, keeping each one. */
async function sessionRoutes(): Promise<{ url: string; calls: Call[]; server: Server }> {
  const calls: Call[] = []
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      if (req.url === '/v1/health') {
        res.writeHead(200, { 'content-type': 'application/json' }).end('{}')
        return
      }
      const text = Buffer.concat(chunks).toString()
      calls.push({
        method: req.method ?? '',
        url: req.url ?? '',
        body: text === '' ? undefined : JSON.parse(text),
      })
      const answer = req.method === 'GET' ? { items: [{ session_id: 'agent' }] } : { id: 'agent' }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(answer))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  return { url: `http://127.0.0.1:${String(port)}`, calls, server }
}

describe('mirage workspace session', () => {
  const dirs: string[] = []
  let routes: Awaited<ReturnType<typeof sessionRoutes>>

  beforeEach(async () => {
    routes = await sessionRoutes()
  })

  afterEach(() => {
    routes.server.close()
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  function session(...args: string[]): Promise<CliRun> {
    const home = mkdtempSync(join(tmpdir(), 'mirage-session-'))
    dirs.push(home)
    return runCli(['workspace', 'session', ...args, '-w', 'w'], {
      MIRAGE_HOME: home,
      MIRAGE_CONTEXT: '',
      MIRAGE_WORKSPACE: '',
      MIRAGE_DAEMON_URL: routes.url,
    })
  }

  it('create, list, delete, cancel and kill send their routes', async () => {
    expect((await session('create', '-s', 'agent', '-m', '/data:read', '-p', 'reader')).code).toBe(
      0,
    )
    expect(JSON.parse((await session('list')).stdout)).toEqual([{ session_id: 'agent' }])
    for (const verb of ['delete', 'cancel', 'kill']) {
      expect((await session(verb, '-s', 'agent')).code).toBe(0)
    }
    expect(routes.calls).toEqual([
      {
        method: 'POST',
        url: '/v1/workspaces/w/sessions',
        body: { session_id: 'agent', mounts: { '/data': 'read' }, profile: 'reader' },
      },
      { method: 'GET', url: '/v1/workspaces/w/sessions', body: undefined },
      { method: 'DELETE', url: '/v1/workspaces/w/sessions/agent', body: undefined },
      { method: 'POST', url: '/v1/workspaces/w/sessions/agent/cancel', body: undefined },
      { method: 'POST', url: '/v1/workspaces/w/sessions/agent/kill', body: undefined },
    ])
  })

  it('update sends the profile it was given by name, by file or as the default', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mirage-profile-'))
    dirs.push(dir)
    const file = join(dir, 'reader.yaml')
    writeFileSync(file, 'policy:\n  pre_command:\n    - script: ./guard.py\n')
    expect((await session('update', '-s', 'agent', '-p', 'reader')).code).toBe(0)
    expect((await session('update', '-s', 'agent', '--profile-file', file)).code).toBe(0)
    expect((await session('update', '-s', 'agent', '--default-profile')).code).toBe(0)
    expect(routes.calls.map((c) => [c.method, c.url, c.body])).toEqual([
      ['PATCH', '/v1/workspaces/w/sessions/agent', { profile: 'reader' }],
      [
        'PATCH',
        '/v1/workspaces/w/sessions/agent',
        { profile: { policy: { pre_command: [{ script: join(dir, 'guard.py') }] } } },
      ],
      ['PATCH', '/v1/workspaces/w/sessions/agent', { profile: null }],
    ])
  })

  it.each([[[]], [['-p', 'reader', '--default-profile']]])(
    'update refuses %j, which is not one profile',
    async (given) => {
      const r = await session('update', '-s', 'agent', ...given)
      expect(r.code).toBe(2)
      expect(r.stderr).toContain('choose --profile, --profile-file or --default-profile')
      expect(routes.calls).toEqual([])
    },
  )
})

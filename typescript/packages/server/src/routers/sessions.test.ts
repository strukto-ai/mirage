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

import { describe, expect, it } from 'vitest'
import { buildApp } from '../app.ts'

async function createWs(app: ReturnType<typeof buildApp>, id: string): Promise<void> {
  await app.inject({
    method: 'POST',
    url: '/v1/workspaces',
    payload: { id, config: { mounts: { '/': { vfs: 'ram', mode: 'write' } } } },
  })
}

describe('sessions router', () => {
  it('POST creates a session, GET lists, DELETE removes', async () => {
    const app = buildApp()
    await createWs(app, 'sw')
    const created = await app.inject({
      method: 'POST',
      url: '/v1/workspaces/sw/sessions',
      payload: { session_id: 'agent_a' },
    })
    expect(created.statusCode).toBe(201)
    const list = await app.inject({ method: 'GET', url: '/v1/workspaces/sw/sessions' })
    const sessions = list.json<{ items: { session_id: string; cwd: string }[] }>().items
    expect(sessions.some((s) => s.session_id === 'agent_a')).toBe(true)
    const del = await app.inject({
      method: 'DELETE',
      url: '/v1/workspaces/sw/sessions/agent_a',
    })
    expect(del.statusCode).toBe(200)
    await app.close()
  })

  it('accepts a mount mode mapping and refuses a bare list', async () => {
    // A list of prefixes used to mean "only these mounts". A profile now
    // narrows the mounts it names and never decides whether one exists,
    // so the list would be a silent no-op that still reads like
    // confinement: the entry point refuses it instead.
    const app = buildApp()
    await createWs(app, 'grants-ws')
    const created = await app.inject({
      method: 'POST',
      url: '/v1/workspaces/grants-ws/sessions',
      payload: { session_id: 'agent_r', mounts: { '/': 'read' } },
    })
    expect(created.statusCode).toBe(201)
    const listForm = await app.inject({
      method: 'POST',
      url: '/v1/workspaces/grants-ws/sessions',
      payload: { session_id: 'agent_l', mounts: ['/'] },
    })
    expect(listForm.statusCode).toBe(400)
    const bad = await app.inject({
      method: 'POST',
      url: '/v1/workspaces/grants-ws/sessions',
      payload: { session_id: 'agent_x', mounts: { '/': 'admin' } },
    })
    expect(bad.statusCode).toBe(400)
    const unknownRole = await app.inject({
      method: 'POST',
      url: '/v1/workspaces/grants-ws/sessions',
      payload: { session_id: 'agent_p', profile: 'nope' },
    })
    expect(unknownRole.statusCode).toBe(400)
    await app.close()
  })

  it('names a session whose id is empty or null, as Python does', async () => {
    const app = buildApp()
    await createWs(app, 'sw-empty')
    for (const sessionId of ['', null]) {
      const created = await app.inject({
        method: 'POST',
        url: '/v1/workspaces/sw-empty/sessions',
        payload: { session_id: sessionId },
      })
      expect(created.statusCode).toBe(201)
      expect(created.json<{ session_id: string }>().session_id).toMatch(/^sess_[0-9a-f]{12}$/)
    }
    await app.close()
  })

  it('answers a bad body 400 with one error, before the workspace', async () => {
    const app = buildApp()
    await createWs(app, 'sw-bad')
    const cases: [string, string, unknown, Record<string, string>][] = [
      [
        'POST',
        'sw-bad/sessions',
        { session_id: 5 },
        { code: 'invalid_value', message: 'session_id must be a string', param: 'session_id' },
      ],
      [
        'POST',
        'nope/sessions',
        { mounts: ['/'] },
        { code: 'invalid_value', message: 'mounts must be an object', param: 'mounts' },
      ],
      [
        'PATCH',
        'sw-bad/sessions/nope',
        {},
        { code: 'missing_field', message: 'profile is required', param: 'profile' },
      ],
      [
        'PATCH',
        'nope/sessions/nope',
        { profile: null, x: 1 },
        { code: 'unknown_field', message: 'x is not a known field', param: 'x' },
      ],
      [
        'PATCH',
        'sw-bad/sessions/nope',
        { profile: 42 },
        { code: 'invalid_value', message: 'profile is not valid', param: 'profile' },
      ],
    ]
    for (const [method, path, payload, error] of cases) {
      const res = await app.inject({
        method: method as 'POST' | 'PATCH',
        url: `/v1/workspaces/${path}`,
        payload: payload as Record<string, unknown>,
      })
      expect([res.statusCode, res.json()], path).toEqual([400, { error }])
    }
    await app.close()
  })

  it('returns 409 on duplicate session id', async () => {
    const app = buildApp()
    await createWs(app, 'dup-ws')
    await app.inject({
      method: 'POST',
      url: '/v1/workspaces/dup-ws/sessions',
      payload: { session_id: 'dup' },
    })
    const res = await app.inject({
      method: 'POST',
      url: '/v1/workspaces/dup-ws/sessions',
      payload: { session_id: 'dup' },
    })
    expect(res.statusCode).toBe(409)
    await app.close()
  })

  it('returns 404 for unknown workspace', async () => {
    const app = buildApp()
    const res = await app.inject({
      method: 'POST',
      url: '/v1/workspaces/missing/sessions',
      payload: {},
    })
    expect(res.statusCode).toBe(404)
    await app.close()
  })
})

describe('session cancel and kill', () => {
  /** The session's job once it reaches `status`. */
  async function waitStatus(
    app: ReturnType<typeof buildApp>,
    sessionId: string,
    status: string,
  ): Promise<void> {
    const table = app.registry.get('cw').runner.ws.lineTable
    for (let i = 0; i < 500; i += 1) {
      const reached = table
        .lines()
        .some(
          (line) =>
            line.sessionId === sessionId &&
            (status === 'canceled' ? line.signal !== null : line.state === 'running'),
        )
      if (reached) return
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    throw new Error(`session ${sessionId}'s line never reached ${status}`)
  }

  it('cancel stops the jobs of the session and spares the others', async () => {
    const app = buildApp()
    try {
      await createWs(app, 'cw')
      for (const sid of ['a', 'b']) {
        await app.inject({
          method: 'POST',
          url: '/v1/workspaces/cw/sessions',
          payload: { session_id: sid },
        })
        void app.inject({
          method: 'POST',
          url: `/v1/workspaces/cw/shell?session_id=${sid}`,
          payload: { command: 'sleep 30' },
        })
        await waitStatus(app, sid, 'running')
      }
      const r = await app.inject({ method: 'POST', url: '/v1/workspaces/cw/sessions/a/cancel' })
      expect(r.statusCode).toBe(200)
      expect(r.json()).toEqual({ canceled: 1 })
      await waitStatus(app, 'a', 'canceled')
      await waitStatus(app, 'b', 'running')
      const missing = await app.inject({
        method: 'POST',
        url: '/v1/workspaces/cw/sessions/nope/cancel',
      })
      expect(missing.statusCode).toBe(404)
    } finally {
      await app.close()
    }
  })

  it('kill stops background jobs and keeps the session', async () => {
    const app = buildApp()
    try {
      await createWs(app, 'kw')
      await app.inject({
        method: 'POST',
        url: '/v1/workspaces/kw/sessions',
        payload: { session_id: 'a' },
      })
      await app.inject({
        method: 'POST',
        url: '/v1/workspaces/kw/shell?session_id=a',
        payload: { command: 'sleep 30 &' },
      })
      const r = await app.inject({ method: 'POST', url: '/v1/workspaces/kw/sessions/a/kill' })
      expect(r.json()).toEqual({ killed: 1 })
      const after = await app.inject({
        method: 'POST',
        url: '/v1/workspaces/kw/shell?session_id=a',
        payload: { command: 'jobs; echo alive' },
      })
      expect(after.json<{ stdout: string }>().stdout).toContain('alive')
    } finally {
      await app.close()
    }
  })

  it('PATCH takes a profile document, which runs without a name', async () => {
    const app = buildApp()
    try {
      const create = await app.inject({
        method: 'POST',
        url: '/v1/workspaces',
        payload: { config: { mounts: { '/': { vfs: 'ram', mode: 'write' } } } },
      })
      const id = create.json<{ id: string }>().id
      await app.inject({
        method: 'POST',
        url: `/v1/workspaces/${id}/sessions`,
        payload: { session_id: 'a' },
      })
      const moved = await app.inject({
        method: 'PATCH',
        url: `/v1/workspaces/${id}/sessions/a`,
        payload: { profile: { commands: { '*': 'deny', whoami: 'allow' } } },
      })
      expect(moved.statusCode).toBe(200)
      const run = await app.inject({
        method: 'POST',
        url: `/v1/workspaces/${id}/shell?session_id=a`,
        payload: { command: 'whoami' },
      })
      expect(run.json<{ stderr: string }>().stderr).toBe(
        'whoami: cannot find name for user ID 1000\n',
      )
      const refused = await app.inject({
        method: 'PATCH',
        url: `/v1/workspaces/${id}/sessions/a`,
        payload: { profile: { command: 'bogus', paths: [] } },
      })
      expect(refused.statusCode).toBe(400)
    } finally {
      await app.close()
    }
  })
})

describe('max sessions', () => {
  it('refuses a session past the cap', async () => {
    const app = buildApp({ maxSessions: 2 })
    await createWs(app, 'cap')
    const create = (sid: string) =>
      app.inject({
        method: 'POST',
        url: '/v1/workspaces/cap/sessions',
        payload: { session_id: sid },
      })
    expect((await create('a')).statusCode).toBe(201)
    const refused = await create('b')
    expect(refused.statusCode).toBe(429)
    expect(refused.json()).toEqual({
      error: {
        code: 'session_limit',
        message: 'workspace is at max_sessions (2)',
        fix: 'close a session, or raise max_sessions',
      },
    })
    await app.inject({ method: 'DELETE', url: '/v1/workspaces/cap/sessions/a' })
    expect((await create('b')).statusCode).toBe(201)
    await app.close()
  })

  it("holds a tenant's lifted limits to the host's ceilings", async () => {
    const app = buildApp({ maxMemory: '1MB', maxProcesses: 8, maxLineSeconds: 1.5 })
    try {
      const created = await app.inject({
        method: 'POST',
        url: '/v1/workspaces',
        payload: {
          id: 'lifted',
          config: {
            mounts: { '/': { vfs: 'ram', mode: 'write' } },
            max_memory: null,
            processes: { max: null },
            command_limits: { '@line': { timeout_seconds: 0 } },
          },
        },
      })
      expect(created.statusCode).toBe(201)
      await app.inject({
        method: 'POST',
        url: '/v1/workspaces/lifted/sessions',
        payload: { session_id: 'agent' },
      })
      const patched = await app.inject({
        method: 'PATCH',
        url: '/v1/workspaces/lifted/sessions/agent',
        payload: { profile: { processes: { max: 1000 } } },
      })
      expect(patched.statusCode).toBe(200)
      const ws = app.registry.get('lifted').runner.ws
      expect(ws.registry.memory?.limit).toBe(1 << 20)
      expect(ws.processTable.ceiling).toBe(8)
      const ran = await app.inject({
        method: 'POST',
        url: '/v1/workspaces/lifted/shell?session_id=agent',
        payload: { command: 'sleep 5; echo no' },
      })
      expect(ran.json<{ exit_code: number }>().exit_code).toBe(124)
    } finally {
      await app.close()
    }
  }, 30000)
})

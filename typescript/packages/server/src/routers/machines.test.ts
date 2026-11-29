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

import { expect, it } from 'vitest'
import { buildApp } from '../app.ts'

interface Machine {
  type: string
  name: string
  id: string
  state: string
  processes?: { command: string }[]
}

it('lists the host and reads it with its processes', async () => {
  const app = buildApp()
  try {
    const made = await app.inject({
      method: 'POST',
      url: '/v1/workspaces',
      payload: { id: 'w', config: { mounts: { '/': { vfs: 'ram' } } } },
    })
    expect(made.statusCode).toBe(201)
    const ran = await app.inject({
      method: 'POST',
      url: '/v1/workspaces/w/shell',
      payload: { command: 'sleep 30 &' },
    })
    expect(ran.statusCode).toBe(200)
    const listed = await app.inject({ method: 'GET', url: '/v1/workspaces/w/machines' })
    expect(listed.statusCode).toBe(200)
    const [host] = listed.json<{ items: Machine[] }>().items
    expect([host?.type, host?.id, host?.state]).toEqual(['host', host?.name, 'managed'])
    const one = await app.inject({
      method: 'GET',
      url: `/v1/workspaces/w/machines/${encodeURIComponent(`host:${host?.name ?? ''}`)}`,
    })
    expect(one.statusCode).toBe(200)
    expect(one.json<Machine>().processes?.map((p) => p.command)).toContain('sleep 30')
    const none = await app.inject({ method: 'GET', url: '/v1/workspaces/w/machines/docker:none' })
    expect(none.statusCode).toBe(404)
    const bad = await app.inject({ method: 'GET', url: '/v1/workspaces/w/machines/plain' })
    expect(bad.statusCode).toBe(400)
  } finally {
    await app.close()
  }
})

interface Finding {
  machine: string
  check: string
  state: string
  detail: string
  fix: string | null
}

// The doctor reads each machine and changes nothing: the host is the
// workspace's own, and a machine on a closed port did not answer. A machine
// named alone narrows it; a name with no provider is refused.
it('reads each machine with the doctor, or the one named', async () => {
  const app = buildApp()
  try {
    const box = { provider: 'ssh', host: '127.0.0.1', port: 1, username: 'nobody', timeout: 5 }
    const made = await app.inject({
      method: 'POST',
      url: '/v1/workspaces',
      payload: { id: 'w', config: { mounts: { '/': { vfs: 'ram' } }, machines: { box } } },
    })
    expect(made.statusCode).toBe(201)
    const read = await app.inject({ method: 'GET', url: '/v1/workspaces/w/doctor' })
    expect(read.statusCode).toBe(200)
    const found = read.json<{ items: Finding[] }>().items
    expect(found.map((f) => [f.machine.split(':')[0], f.check, f.state])).toEqual([
      ['host', 'reachable', 'ok'],
      ['ssh', 'reachable', 'failed'],
    ])
    expect(found[0]).toEqual({
      machine: found[0]?.machine,
      check: 'reachable',
      state: 'ok',
      detail: "the workspace's own host",
      fix: null,
    })
    const one = await app.inject({ method: 'GET', url: '/v1/workspaces/w/doctor?machine=ssh:box' })
    expect(one.json<{ items: Finding[] }>().items.map((f) => f.machine)).toEqual(['ssh:box'])
    const bad = await app.inject({ method: 'GET', url: '/v1/workspaces/w/doctor?machine=plain' })
    expect(bad.statusCode).toBe(400)
  } finally {
    await app.close()
  }
})

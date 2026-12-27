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

import { expect, it, vi } from 'vitest'
import { GitHubClient } from '../core/github/client.ts'
import '../clis/gh.ts'
import * as app from './github_app.ts'
import { toStateDict } from '../workspace/snapshot/state.ts'
import { Workspace } from '../workspace/workspace/workspace.ts'
import { ConnectionRegistry } from './registry.ts'
import type { Connection } from './types.ts'

const token = 'initial-token'
const gh = { source: { cli: 'gh' }, connection: 'work' }

it('releases private copies of credentials', () => {
  const repos = ['one']
  const work = {
    type: 'github',
    fields: {
      'app.app_id': 7,
      'app.installation_id': 42,
      'app.private_key': token,
      'app.repositories': repos,
    },
  }
  const registry = new ConnectionRegistry({ work })
  repos.push('two')
  expect(JSON.stringify(registry)).not.toContain(token)
  expect(registry.forRegistration(undefined).work?.fields['app.repositories']).toEqual(['one'])
  registry.close()
  expect(registry.forRegistration(undefined)).toEqual({})
})

it.each([
  { accounts: [] },
  { accounts: { '/invalid': { type: 'github', fields: { token } } } },
  { accounts: { work: { token } } },
  { accounts: { work: { type: 'github', fields: { token: token + '\n' } } } },
])('rejects invalid credentials without quoting them', ({ accounts }) => {
  const init = () =>
    new Workspace({}, { connections: accounts as unknown as Record<string, Connection> })
  expect(init).toThrow(/connection/)
  expect(init).not.toThrow(token)
})

it('distinguishes registration and workspace credentials', async () => {
  const work = { type: 'github', fields: { token } }
  const extra = { once: { type: 'github', fields: { token: 'second-token' } } }
  const ws = new Workspace({}, { connections: { work } })
  work.fields.token = 'changed'
  const once = { ...gh, connection: 'once' }
  try {
    await expect(ws.addTools({ gh }, { connections: { work: extra.once } })).rejects.toThrow(
      /duplicate connection/,
    )
    expect(ws.clis().size).toBe(0)
    await ws.addTools({ gh, other: once }, { connections: extra })
    expect(ws.clis().get('gh')?.config).toHaveProperty('token', token)
    expect(ws.clis().get('other')?.config).toHaveProperty('token', 'second-token')
    const state = await toStateDict(ws)
    expect(state).not.toHaveProperty('connections')
    expect(JSON.stringify(state)).not.toContain(token)
    expect(JSON.stringify(state)).not.toContain('second-token')
    await ws.removeTool('other')
    await ws.removeTool('gh')
    await expect(ws.addTools({ other: once })).rejects.toThrow(/unknown connection/)
    await ws.addTools({ gh })
  } finally {
    await ws.close()
  }
})

it('keeps workspace accounts private from copies', async () => {
  const ws = new Workspace({}, { connections: { work: { type: 'github', fields: { token } } } })
  try {
    const copy = await ws.copy()
    try {
      await expect(copy.addTools({ gh })).rejects.toThrow(/unknown connection/)
    } finally {
      await copy.close()
    }
    const work = { type: 'github', fields: { token: 'copy-token' } }
    const sibling = await ws.copy({ connections: { work } })
    try {
      await sibling.addTools({ gh })
      await ws.addTools({ gh })
      expect(sibling.clis().get('gh')?.config).toHaveProperty('token', 'copy-token')
      expect(ws.clis().get('gh')?.config).toHaveProperty('token', token)
    } finally {
      await sibling.close()
    }
  } finally {
    await ws.close()
  }
})

it('renews one App token across live tools', async () => {
  const mint = vi
    .fn<() => Promise<app.MintedToken>>()
    .mockResolvedValueOnce(['expired', 0])
    .mockResolvedValueOnce(['renewed', Date.now() / 1000 + 3600])
  const minter = vi.spyOn(app, 'appMinter').mockReturnValue(mint)
  const fields = { 'app.app_id': 7, 'app.installation_id': 42, 'app.private_key': token }
  const ws = new Workspace({}, { connections: { work: { type: 'github', fields } } })
  try {
    await ws.addTools({ one: gh, two: gh })
    await ws.addTools({ gh })
    const first = ws.clis().get('one')?.client
    const second = ws.clis().get('two')?.client
    const cli = ws.clis().get('gh')?.client
    if (
      !(
        first instanceof GitHubClient &&
        second instanceof GitHubClient &&
        cli instanceof GitHubClient
      )
    )
      throw new Error('expected three GitHub CLI installs')
    expect(await first.transport.token?.()).toBe('expired')
    expect(await Promise.all([second.transport.token?.(), cli.transport.token?.()])).toEqual([
      'renewed',
      'renewed',
    ])
    expect(await first.transport.token?.()).toBe('renewed')
    expect(mint).toHaveBeenCalledTimes(2)
    const state = JSON.stringify(await toStateDict(ws))
    expect(state).not.toContain(token)
    expect(state).not.toContain('renewed')
  } finally {
    minter.mockRestore()
    await ws.close()
  }
})

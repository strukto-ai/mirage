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
import * as z from 'zod'
import { loadWorkspaceConfig } from '../config.ts'
import { registerSecrets } from '../secrets/registry.ts'
import { bindMount, bindTool } from './bindings.ts'
import { resolveConnections } from './config.ts'

it.each(
  [
    null,
    [],
    { 'not a name': { type: 'github', token: 'hidden-token' } },
    { work: 'hidden-token' },
    { work: { type: 'unknown', token: 'hidden-token' } },
    { work: { token: 'hidden-token' } },
    { work: { type: 'github', token: 'hidden-token', repo: 'not-an-account-field' } },
    { work: { type: 'github', token: { from: 'env', key: 'TOKEN', extra: true } } },
    { work: { type: 'mcp', url: { from: 'env', key: 'URL' }, token: 'hidden-token' } },
  ].map((connections) => ({ connections })),
)('rejects invalid declarations without quoting credentials %#', ({ connections }) => {
  expect(() => loadWorkspaceConfig({ connections, mounts: {} })).toThrow(/^(?!.*hidden-token).+$/)
})

it('still requires a vfs for a plain mount', () => {
  expect(() => loadWorkspaceConfig({ mounts: { '/repo': {} } })).toThrow(
    'mount requires vfs or connection',
  )
})

it('resolves one local MCP credential for files and tools', async () => {
  let reads = 0
  registerSecrets('issues-key-test', z.strictObject({}), () => {
    reads++
    return Promise.resolve({ fields: { ISSUES_API_KEY: 'private-material' } })
  })
  const cfg = loadWorkspaceConfig({
    connections: {
      issues: {
        type: 'mcp',
        url: 'https://issues.example.com/mcp',
        'auth.type': 'header',
        'auth.name': 'X-API-Key',
        token: { from: 'issues-key-test', key: 'ISSUES_API_KEY' },
      },
    },
    mounts: { '/issues': { connection: 'issues' } },
    tools: { tracker: { source: 'mcp', connection: 'issues' } },
  })
  const accounts = await resolveConnections(cfg.connections ?? {}, undefined, undefined)
  const auth = { type: 'header', name: 'X-API-Key', token: 'private-material' }
  expect(bindMount('issues', accounts, undefined).config.auth).toEqual(auth)
  expect(bindTool('issues', accounts, 'mcp').config.auth).toEqual(auth)
  expect(reads).toBe(1)
  expect(JSON.stringify(cfg)).not.toContain('private-material')
})

it('resolves the app key from the declared source once', async () => {
  let reads = 0
  registerSecrets('app-keys-test', z.strictObject({}), () => {
    reads++
    return Promise.resolve({ fields: { APP_KEY: 'private-material' } })
  })
  const cfg = loadWorkspaceConfig({
    connections: {
      work: {
        type: 'github',
        'app.app_id': 1,
        'app.installation_id': 2,
        'app.private_key': { from: 'app-keys-test', key: 'APP_KEY' },
      },
    },
    mounts: {},
  })
  const accounts = await resolveConnections(cfg.connections ?? {}, undefined, undefined)
  expect(accounts.work?.fields['app.private_key']).toEqual('private-material')
  expect(reads).toEqual(1)
})

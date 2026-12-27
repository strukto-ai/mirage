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
import { BackendClient } from '../api/base.ts'
import { GitHubClient } from './client.ts'

it('keeps a custom transport separate when its credentials cannot be verified', () => {
  const config = { token: 't' }
  const custom = {
    get: () => Promise.resolve({}),
    requestRaw: () => Promise.reject(new Error('unused')),
    token: () => Promise.resolve('t'),
  }
  const account = new GitHubClient(config)
  const peer = new GitHubClient(config, custom)
  account.join([peer])
  peer.join([account])
  expect(account.transport).not.toBe(custom)
  expect(peer.transport).toBe(custom)
})

it('only the original app scope can share a transport', () => {
  const app = {
    appId: 7,
    privateKey: 'key',
    installationId: 42,
    repositories: ['r'],
    permissions: { contents: 'read', issues: 'read' },
  }
  const original = structuredClone(app)
  const account = new GitHubClient({ app })
  app.repositories.push('another')
  const broader = new GitHubClient({ app })
  broader.join([account])
  expect(broader.transport).not.toBe(account.transport)
  app.repositories.pop()
  app.permissions.contents = 'write'
  const writer = new GitHubClient({ app })
  writer.join([account])
  expect(writer.transport).not.toBe(account.transport)
  original.permissions = { issues: 'read', contents: 'read' }
  const peer = new GitHubClient({ app: original })
  peer.join([account])
  expect(peer.transport).toBe(account.transport)
})

it('shares only with matching credentials and API base', () => {
  const account = new GitHubClient({ token: 't' })
  const peer = new GitHubClient({ token: 't', baseUrl: 'https://api.github.com/' })
  const other = new GitHubClient({ token: 'u' })
  const enterprise = new GitHubClient({ token: 't', baseUrl: 'https://ghe.test/api' })
  for (const client of [peer, other, enterprise]) client.join([account])
  expect(account.reaches(peer)).toBe(true)
  expect(account.reaches(other)).toBe(true)
  expect(account.reaches(enterprise)).toBe(false)
  expect(account.reaches(new BackendClient())).toBe(false)
  expect(peer.transport).toBe(account.transport)
  expect(other.transport).not.toBe(account.transport)
  expect(enterprise.transport).not.toBe(account.transport)
})

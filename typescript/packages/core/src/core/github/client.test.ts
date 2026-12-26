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
import { BLOBS, GitHubRepo } from '../../../tests/core/github/repo.ts'
import { serve } from '../../../tests/fixtures/simworld_server.ts'
import '../../clis/gh.ts'
import { GH } from '../../commands/cli/builtin/gh/index.ts'
import { buildVfs } from '../../vfs/registry.ts'
import { ToolRegistry } from '../../workspace/tools/registry.ts'
import { Workspace } from '../../workspace/workspace/workspace.ts'
import { RAW_BASE } from './constants.ts'
import { BackendClient } from '../api/base.ts'
import { GitHubRepository, GitHubClient } from './client.ts'

it('a gh install rides the github mount transport on one token', async () => {
  const repo = new GitHubRepo(await serve('github'))
  await repo.create({ note: 'hello' }, true)
  await repo.run.recordRequests('authorization')
  const config = { base_url: repo.run.url }
  const reader = { type: 'token', token: 'reader' } as const
  const writer = { type: 'token', token: 'writer' } as const
  const vfs = await buildVfs('github', {
    ...config,
    owner: repo.owner,
    repo: repo.name,
    auth: reader,
  })
  const ws = new Workspace({ '/gh': vfs })
  try {
    const tool = { source: { cli: 'gh' }, config }
    await ws.addTools({ gh: { ...tool, auth: reader }, w: { ...tool, auth: writer } })
    const account = (vfs.client as GitHubRepository).account
    const same = ws.clis().get('gh')?.client as GitHubClient
    const other = ws.clis().get('w')?.client as GitHubClient
    expect(same.transport).toBe(account.transport)
    expect(other.transport).not.toBe(account.transport)
    for (const command of ['gh api user', 'w api user'])
      expect((await ws.shell(command)).exitCode).toBe(0)
    await ws.unregisterCli('gh')
    expect((await ws.shell('cat /gh/note')).stdoutText).toBe('hello')
    expect(await repo.run.headers('GET', '/user')).toEqual([
      { authorization: 'token reader' },
      { authorization: 'token writer' },
    ])
    expect(await repo.run.headers('GET', BLOBS)).toEqual([{ authorization: 'token reader' }])
  } finally {
    await ws.close()
    await repo.run.close()
  }
})

it('keeps a custom transport separate when its credentials cannot be verified', () => {
  const config = { token: 't' }
  const custom = {
    get: () => Promise.resolve({}),
    request: () => Promise.resolve({}),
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

it('a gh write reaches github mounts on its API base alone', () => {
  // Whatever token a mount reads with: two tokens can reach one repository,
  // so narrowing by token would leave a mount stale.
  const repo = (account: GitHubClient): GitHubRepository =>
    new GitHubRepository({ account, owner: 'o', repo: 'r', ref: 'm', defaultBranch: 'm' })
  const mine = repo(new GitHubClient({ token: 't' }))
  const theirs = repo(new GitHubClient({ token: 'u' }))
  const elsewhere = repo(new GitHubClient({ token: 't', baseUrl: 'https://ghe.test/api' }))
  const gh = new GitHubClient({ token: 't' })
  expect(gh.reaches(mine) && gh.reaches(theirs)).toBe(true)
  expect(gh.reaches(elsewhere)).toBe(false)
  expect(gh.reaches(new BackendClient())).toBe(false)
})

it('an explicit github API base is the default one', () => {
  // A gh install naming github.com's API reaches, and shares with, a mount
  // that leaves the base unset: both call the same API.
  const account = new GitHubClient({ token: 't' })
  const mount = new GitHubRepository({
    account,
    owner: 'o',
    repo: 'r',
    ref: 'm',
    defaultBranch: 'm',
  })
  const clis = new ToolRegistry(() => [mount])
  const gh = clis.install('gh', GH, { token: 't', baseUrl: 'https://api.github.com/' })
    .client as GitHubClient
  expect(gh.reaches(mount)).toBe(true)
  expect(gh.transport).toBe(account.transport)
})

it('forget drops the tree so the next listing fetches it', () => {
  const account = new GitHubClient({ token: 't' })
  const mount = new GitHubRepository({
    account,
    owner: 'o',
    repo: 'r',
    ref: 'm',
    defaultBranch: 'm',
  })
  mount.tree = { 'a.txt': { path: 'a.txt', type: 'blob', sha: 's', size: 1 } }
  mount.truncated = true
  mount.head = 'c0ffee'
  mount.forget()
  expect([mount.tree, mount.truncated, mount.head]).toEqual([{}, false, null])
})

// Only an anonymous account on github.com downloads files: a credential reads
// blobs as before, and an Enterprise host has no raw host to ask.
it.each<[{ token?: string; baseUrl?: string }, boolean, string | null]>([
  [{}, true, RAW_BASE],
  [{ baseUrl: 'https://api.github.com/' }, true, RAW_BASE],
  [{ baseUrl: 'https://ghe.test/api/v3' }, true, null],
  [{ token: 't' }, false, null],
])('only an anonymous account on github.com downloads files (%j)', (config, anonymous, rawBase) => {
  const account = new GitHubClient(config)
  expect([account.anonymous, account.rawBase]).toEqual([anonymous, rawBase])
})

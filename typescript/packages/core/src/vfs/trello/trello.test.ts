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

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { TrelloConfig } from '../../core/trello/config.ts'
import { ops } from '../../test-utils.ts'
import { PathSpec, VFSName } from '../../types.ts'
import { TrelloAccount, WORKSPACES } from '../../../tests/core/trello/account.ts'
import { serve } from '../../../tests/fixtures/simworld_server.ts'
import { redactedConfigDump } from '../secrets.ts'
import { TRELLO_VFS_MD, TrelloVFS } from './trello.ts'

const WORKSPACES_DIR = new PathSpec({
  virtual: '/workspaces',
  directory: '/workspaces',
  vfsPath: 'workspaces',
})

describe('TrelloVFS', () => {
  let origin = ''
  let trello: TrelloAccount

  beforeAll(async () => {
    origin = await serve('trello')
  })

  beforeEach(async () => {
    trello = new TrelloAccount(origin)
    await trello.reset()
  })

  afterEach(async () => {
    await trello.close()
  })

  it('constructs with apiKey/apiToken and exposes expected fields', () => {
    const r = new TrelloVFS({ apiKey: 'k', apiToken: 't' })
    expect(r.name).toBe(VFSName.TRELLO)
    expect(r.cachesReads).toBe(true)
    expect(r.indexTtl).toBe(600)
    expect(r.config).toEqual({ apiKey: 'k', apiToken: 't' })
    expect(typeof r.vfsMd).toBe('string')
  })

  it('getState() redacts apiKey/apiToken', async () => {
    const r = new TrelloVFS({ apiKey: 'k', apiToken: 't', workspaceId: 'w1' })
    const state = await r.getState()
    expect(state.type).toBe(VFSName.TRELLO)
    expect(state).not.toHaveProperty('needsOverride')
    expect(state).not.toHaveProperty('redactedFields')
    expect(state.config).toEqual({
      apiKey: '<REDACTED>',
      apiToken: '<REDACTED>',
      workspaceId: 'w1',
    })
  })

  it('readdir(/workspaces) lists the workspaces with key+token in the URL', async () => {
    const out = await ops(new TrelloVFS(trello.config())).readdir(WORKSPACES_DIR)
    expect(out).toEqual(['/workspaces/Acme__w1', '/workspaces/Beta__w2'])
    const [asked] = await trello.run.params('GET', WORKSPACES)
    expect(asked).toMatchObject({ key: 'unit-key', token: 'unit-token' })
  })

  // Nothing local answers at api.trello.com, so the default root is checked
  // on the URL the first request is sent to, and that request goes nowhere.
  it('calls api.trello.com by default', async () => {
    const fetchMock = vi.fn(() =>
      Promise.resolve(new Response('[]', { headers: { 'content-type': 'application/json' } })),
    )
    vi.stubGlobal('fetch', fetchMock)
    try {
      await ops(new TrelloVFS({ apiKey: 'KEY', apiToken: 'TOK' })).readdir(WORKSPACES_DIR)
    } finally {
      vi.unstubAllGlobals()
    }
    const firstArg = (fetchMock.mock.calls[0] as unknown[])[0]
    const firstUrl =
      firstArg instanceof URL
        ? firstArg.href
        : firstArg instanceof Request
          ? firstArg.url
          : String(firstArg)
    expect(firstUrl).toContain('https://api.trello.com/1/members/me/organizations')
    expect(firstUrl).toContain('key=KEY')
    expect(firstUrl).toContain('token=TOK')
  })

  it('honors custom baseUrl override', async () => {
    await ops(new TrelloVFS(trello.config())).readdir(WORKSPACES_DIR)
    expect(await trello.count(WORKSPACES)).toBe(1)
  })

  it('applies workspaceId filter', async () => {
    const out = await ops(new TrelloVFS(trello.config({ workspaceId: 'w2' }))).readdir(
      WORKSPACES_DIR,
    )
    expect(out).toEqual(['/workspaces/Beta__w2'])
  })
})

describe('TrelloConfig redaction', () => {
  it('redacts apiKey/apiToken, keeps workspace metadata', () => {
    expect(redactedConfigDump(TrelloConfig, { apiKey: 'k', apiToken: 't' })).toEqual({
      apiKey: '<REDACTED>',
      apiToken: '<REDACTED>',
    })
    expect(
      redactedConfigDump(TrelloConfig, {
        apiKey: 'k',
        apiToken: 't',
        workspaceId: 'w1',
        boardIds: ['b1'],
        baseUrl: 'https://x',
      }),
    ).toEqual({
      apiKey: '<REDACTED>',
      apiToken: '<REDACTED>',
      workspaceId: 'w1',
      boardIds: ['b1'],
      baseUrl: 'https://x',
    })
  })
})

describe('trello VFS_MD', () => {
  it('points at the CLI', () => {
    expect(TRELLO_VFS_MD).toContain('`{cli}` CLI (`{cli} --help`)')
  })
})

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

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { SecretsError } from '@struktoai/mirage-core/secrets/errors'

import { OnePasswordConfig } from '@struktoai/mirage-core/secrets/config'
import { TOKEN_VAR } from '@struktoai/mirage-core/secrets/onepassword'
import { fetchOnepassword, onepasswordClient } from './onepassword.ts'
import { VERSION } from '../version.ts'

interface Overview {
  id: string
  title: string
}

interface Field {
  title: string
  value: string
}

interface FakeState {
  auths: { auth: string; integrationName: string; integrationVersion: string }[]
  vaults: Overview[]
  vaultCalls: number
  overviews: Record<string, Overview[]>
  items: Record<string, { fields: Field[]; notes: string }>
  gets: [string, string][]
  values: Record<string, string>
  resolved: string[]
}

const state: FakeState = {
  auths: [],
  vaults: [],
  vaultCalls: 0,
  overviews: {},
  items: {},
  gets: [],
  values: {},
  resolved: [],
}

vi.mock('@1password/sdk', () => ({
  createClient: (config: { auth: string; integrationName: string; integrationVersion: string }) => {
    state.auths.push(config)
    return Promise.resolve({
      secrets: {
        resolve: (ref: string) => {
          state.resolved.push(ref)
          return Promise.resolve(state.values[ref] ?? '')
        },
      },
      vaults: {
        list: () => {
          state.vaultCalls += 1
          return Promise.resolve(state.vaults)
        },
      },
      items: {
        list: (vaultId: string) => Promise.resolve(state.overviews[vaultId] ?? []),
        get: (vaultId: string, itemId: string) => {
          state.gets.push([vaultId, itemId])
          return Promise.resolve(state.items[itemId])
        },
      },
    })
  },
}))

const config = OnePasswordConfig.parse({ token: 'ops_test' })

describe('fetchOnepassword', () => {
  beforeEach(() => {
    state.auths = []
    state.vaults = [{ id: 'v1', title: 'mirage' }]
    state.vaultCalls = 0
    state.overviews = { v1: [{ id: 'i1', title: 'aws' }] }
    state.items = {
      i1: {
        fields: [
          { title: 'access_key_id', value: 'AKIA' },
          { title: 'secret_access_key', value: 'shh' },
        ],
        notes: '',
      },
    }
    state.gets = []
    state.values = {}
    state.resolved = []
  })

  afterEach(() => {
    Reflect.deleteProperty(process.env, TOKEN_VAR)
  })

  it('reads every field of an item ref on one get', async () => {
    const secret = await fetchOnepassword(config, 'op://mirage/aws')
    expect(secret.fields).toEqual({ access_key_id: 'AKIA', secret_access_key: 'shh' })
    expect(secret.expiresAt).toBeUndefined()
    expect(state.gets).toEqual([['v1', 'i1']])
    expect(state.resolved).toEqual([])
  })

  it('matches a vault and an item by id', async () => {
    const secret = await fetchOnepassword(config, 'op://v1/i1')
    expect(secret.fields).toEqual({ access_key_id: 'AKIA', secret_access_key: 'shh' })
  })

  it('resolves a field ref without listing anything', async () => {
    const ref = 'op://mirage/tok/credential'
    state.values = { [ref]: 'shh' }
    const secret = await fetchOnepassword(config, ref)
    expect(secret.fields).toEqual({ credential: 'shh' })
    expect(state.resolved).toEqual([ref])
    expect(state.vaultCalls).toBe(0)
    expect(state.gets).toEqual([])
  })

  it('refuses an unknown vault', async () => {
    state.vaults = [{ id: 'v1', title: 'other' }]
    await expect(fetchOnepassword(config, 'op://mirage/aws')).rejects.toThrow(
      /vault 'mirage' not found/,
    )
  })

  it('refuses an unknown item', async () => {
    state.overviews = { v1: [{ id: 'i1', title: 'other' }] }
    await expect(fetchOnepassword(config, 'op://mirage/aws')).rejects.toThrow(
      /item 'aws' not found/,
    )
  })

  it('uses the configured token over the env one', async () => {
    process.env[TOKEN_VAR] = 'ops_from_env'
    await onepasswordClient(config)
    expect(state.auths).toEqual([
      { auth: 'ops_test', integrationName: 'mirage', integrationVersion: VERSION },
    ])
  })

  it('falls back to the env token', async () => {
    process.env[TOKEN_VAR] = 'ops_from_env'
    await onepasswordClient(OnePasswordConfig.parse({}))
    expect(state.auths).toEqual([
      { auth: 'ops_from_env', integrationName: 'mirage', integrationVersion: VERSION },
    ])
  })

  it('refuses a missing token before loading the SDK', async () => {
    Reflect.deleteProperty(process.env, TOKEN_VAR)
    await expect(onepasswordClient(OnePasswordConfig.parse({}))).rejects.toThrow(SecretsError)
    await expect(onepasswordClient(OnePasswordConfig.parse({}))).rejects.toThrow(TOKEN_VAR)
    expect(state.auths).toEqual([])
  })
})

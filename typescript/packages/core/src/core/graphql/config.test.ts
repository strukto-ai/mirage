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
import { parseConfigWithSchema, redactedConfigDump } from '../../vfs/secrets.ts'
import { GraphQLConfig } from './config.ts'

const ENDPOINT = 'https://example.org/api/graphql'
const AUTH = { type: 'bearer', token: 'secret-token' }

describe('GraphQLConfig', () => {
  it('keeps the full endpoint and credentials separate', () => {
    const config = parseConfigWithSchema(GraphQLConfig, {
      base_url: ENDPOINT,
      auth: AUTH,
      headers: { 'X-Key': 'secret-header' },
    })
    expect(config.baseUrl).toBe(ENDPOINT)
    expect(JSON.stringify(redactedConfigDump(GraphQLConfig, config))).not.toContain('secret-')
  })

  it.each([
    { document: 'query NotInstalled { user }' },
    { operations: ['NotInstalled'] },
    { base_url: 'https://example.org:/graphql' },
    { base_url: 'https://example.org:0/graphql' },
    { base_url: 'https://example.org:65536/graphql' },
    { base_url: 'https://example.org:bad/graphql' },
    { base_url: 'https://@example.org/graphql' },
    { base_url: 'https:example.org/graphql' },
    { base_url: 'https://example.org/graph ql' },
    { base_url: 'https://example.org/graph\nql' },
    { base_url: 'https://example.org/graphql?' },
    { base_url: 'https://example.org/graphql#' },
    { base_url: 'https://example.org/graphql?query=x' },
    { base_url: 'https://example.org/graphql#fragment' },
    { base_url: 'https://user:token@example.org/graphql' },
    { base_url: 'http://example.org/graphql', auth: AUTH },
    { base_url: 'http://example.org/graphql', headers: { 'X-Key': 'k' } },
    { headers: { 'X-Key': 'k\r\nOther: injected' } },
    { oauth: { client_id: 'c' } },
    { oauth: { client_id: 'c', refresh_token: 't', token_url: 'http://example.org/token' } },
    { auth: AUTH, oauth: { client_id: 'c', client_secret: 's' } },
  ])('refuses %j', (fields) => {
    expect(() => parseConfigWithSchema(GraphQLConfig, { base_url: ENDPOINT, ...fields })).toThrow()
  })
})

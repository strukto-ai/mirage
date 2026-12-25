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
import { parseConfigWithSchema, redactedConfigDump, REDACTED_SECRET } from '../../vfs/secrets.ts'
import { GoogleConfig } from './config.ts'

describe('GoogleConfig', () => {
  it('accepts the refresh-token grant from snake_case', () => {
    const config = parseConfigWithSchema(GoogleConfig, {
      client_id: 'id',
      client_secret: 'secret',
      refresh_token: 'token',
    })
    expect(config).toEqual({ clientId: 'id', clientSecret: 'secret', refreshToken: 'token' })
  })

  it('omits the client secret for a PKCE flow', () => {
    const config = parseConfigWithSchema(GoogleConfig, {
      client_id: 'id',
      refresh_token: 'token',
    })
    expect(config.clientSecret).toBeUndefined()
  })

  // A service account can mint an access token but has no refresh token,
  // so before this the only way in was to monkeypatch the refresh grant.
  it('accepts a standalone access token, literal or provider', () => {
    expect(parseConfigWithSchema(GoogleConfig, { access_token: 'sa-token' }).accessToken).toBe(
      'sa-token',
    )
    const provider = (): string => 'sa-token'
    expect(parseConfigWithSchema(GoogleConfig, { access_token: provider }).accessToken).toBe(
      provider,
    )
  })

  // Mirrors python's `_one_credential`: refused at construction, not on the
  // first read.
  it('refuses a config naming no credential', () => {
    expect(() => parseConfigWithSchema(GoogleConfig, { api_base: 'http://localhost:1' })).toThrow(
      'GoogleConfig needs either accessToken',
    )
  })

  it('refuses a wrong-typed field instead of casting it through', () => {
    expect(() =>
      parseConfigWithSchema(GoogleConfig, { client_id: 7, refresh_token: 'token' }),
    ).toThrow(/clientId/)
  })

  it('keeps refreshFn through parse and redacts it with the other secrets', () => {
    const refreshFn = (): Promise<{ accessToken: string; expiresIn: number }> =>
      Promise.resolve({ accessToken: 'proxy-tok', expiresIn: 3600 })
    const config = parseConfigWithSchema(GoogleConfig, {
      client_id: 'id',
      refresh_token: 'token',
      refreshFn,
    })
    expect(config.refreshFn).toBe(refreshFn)
    expect(redactedConfigDump(GoogleConfig, config)).toEqual({
      clientId: 'id',
      refreshToken: REDACTED_SECRET,
      refreshFn: REDACTED_SECRET,
    })
  })

  it('redacts a provider the same as a literal token', () => {
    expect(redactedConfigDump(GoogleConfig, { accessToken: () => 'tok' }).accessToken).toBe(
      REDACTED_SECRET,
    )
    expect(redactedConfigDump(GoogleConfig, { accessToken: 'tok' }).accessToken).toBe(
      REDACTED_SECRET,
    )
  })
})

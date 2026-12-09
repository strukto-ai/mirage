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
import { parseOpenAPIConfig } from './config.ts'

const BASE = { spec: 'https://x/openapi.json', base_url: 'https://x' }

describe('OpenAPIConfig', () => {
  it('keeps flags on unless set, and takes only a boolean', () => {
    expect(parseOpenAPIConfig(BASE).flags).toBe(true)
    expect(parseOpenAPIConfig({ ...BASE, flags: false }).flags).toBe(false)
    expect(() => parseOpenAPIConfig({ ...BASE, flags: 'maybe' })).toThrow()
  })

  it('takes selection and auth as optional', () => {
    const config = parseOpenAPIConfig(BASE)
    expect([config.tags ?? null, config.operations ?? null, config.auth ?? null]).toEqual([
      null,
      null,
      null,
    ])
  })

  it.each([
    { type: 'bearer', token: 't' },
    { type: 'header', name: 'x-api-key', token: 't' },
    { type: 'query', name: 'api_key', token: 't' },
    { type: 'basic', username: 'AC1', token: 't' },
  ])('takes %j', (auth) => {
    expect(parseOpenAPIConfig({ ...BASE, auth }).auth?.type).toBe(auth.type)
  })

  it.each([
    { type: 'bearer', token: 't', name: 'x' },
    { type: 'header', token: 't' },
    { type: 'header', name: 'x\r\nevil: 1', token: 't' },
    { type: 'query', token: 't' },
    { type: 'basic', token: 't' },
    { type: 'basic', username: 'a:b', token: 't' },
    { type: 'bearer', token: 't', username: 'u' },
    { type: 'bearer', token: 's3cr3t\n' },
    { type: 'oauth2', token: 't' },
    { type: 'bearer', token: 't', extra: 1 },
  ])('refuses %j', (auth) => {
    expect(() => parseOpenAPIConfig({ ...BASE, auth })).toThrow()
  })

  it('refuses unknown fields', () => {
    expect(() => parseOpenAPIConfig({ ...BASE, servers: ['https://evil'] })).toThrow()
  })

  it.each([
    'api.example.com',
    'ftp://api.example.com',
    'https://api.example.com/v1?k=1',
    'https://api.example.com/#f',
    'https://user:pass@api.example.com',
    'https://',
  ])('refuses the base_url %s', (baseUrl) => {
    expect(() => parseOpenAPIConfig({ spec: 'https://x/o.json', base_url: baseUrl })).toThrow()
  })

  it('takes a base_url with a path', () => {
    expect(parseOpenAPIConfig({ spec: 'x', base_url: 'https://api.example.com/v1/' }).baseUrl).toBe(
      'https://api.example.com/v1/',
    )
  })

  it('takes headers with secret values', () => {
    const config = parseOpenAPIConfig({
      ...BASE,
      headers: { 'User-Agent': 'agent/1.0 (ops@example.com)' },
    })
    expect(config.headers?.['User-Agent']).toBe('agent/1.0 (ops@example.com)')
  })

  it.each([{ 'bad name:': 'x' }, { 'X-Tenant': 'a\r\nX-Evil: 1' }])(
    'refuses the headers %j',
    (headers) => {
      expect(() => parseOpenAPIConfig({ ...BASE, headers })).toThrow()
    },
  )

  it.each([{ auth: { type: 'bearer', token: 't' } }, { headers: { 'X-Api-Key': 'k' } }])(
    'refuses credentials over plain http to a remote host (%j)',
    (extra) => {
      expect(() =>
        parseOpenAPIConfig({ spec: 'x', base_url: 'http://api.example.com', ...extra }),
      ).toThrow()
    },
  )

  it.each(['http://127.0.0.1:8000', 'http://localhost', 'http://[::1]'])(
    'keeps credentials over plain http to %s',
    (baseUrl) => {
      const config = parseOpenAPIConfig({
        spec: 'x',
        base_url: baseUrl,
        auth: { type: 'bearer', token: 't' },
      })
      expect(config.baseUrl).toBe(baseUrl)
    },
  )
})

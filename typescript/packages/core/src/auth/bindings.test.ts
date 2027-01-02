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

import { graphqlSync } from 'graphql/graphql.js'
import { buildSchema } from 'graphql/utilities/buildASTSchema.js'
import { getIntrospectionQuery } from 'graphql/utilities/getIntrospectionQuery.js'
import { expect, it, vi } from 'vitest'
import { GraphQLClient } from '../core/graphql/client.ts'
import { OpenAPIClient } from '../core/openapi/client.ts'
import '../clis/gh.ts'
import { loadWorkspaceConfig } from '../config.ts'
import type { JsonValue } from '../types.ts'
import { Workspace } from '../workspace/workspace/workspace.ts'
import { bindMount, bindTool, inferVfs } from './bindings.ts'
import { connectionRefs } from '../resources/refs.ts'

const token = 'test-credential'
const mcp = 'https://tools.example.org/mcp'
const spec = 'https://orders.example.org/openapi.json'
const base = 'https://orders.example.org/api'
const query = 'query Orders { orders { total } }'
const schema = 'type Query { orders: [Order!]! } type Order { total: Int! }'
const connections = {
  reports: { type: 'graphql', fields: { base_url: base, token } },
  wiki: { type: 'mcp', fields: { url: mcp, token } },
  orders: { type: 'openapi', fields: { spec, base_url: base, token } },
  work: { type: 'github', fields: { token } },
  notes: { type: 'notion', fields: { api_key: token } },
}

it.each(['airtable', 'discord', 'mcp', 'notion', 'slack'])(
  'infers the VFS for mountable provider %s',
  (kind) => {
    expect(inferVfs(kind)).toBe(kind)
  },
)

it.each(['github', 'graphql', 'linear', 'openapi', 'unknown'])(
  'refuses to infer a VFS for %s',
  (kind) => {
    expect(() => inferVfs(kind)).toThrow(/no default VFS/)
  },
)

it.each([
  { type: 'bearer' },
  { type: 'header', name: 'X-API-Key' },
  { type: 'basic', username: 'agent' },
])('binds the same remote %j authentication to files and tools', (auth) => {
  const fields = Object.fromEntries(Object.entries(auth).map(([k, v]) => ['auth.' + k, v]))
  const expected = { ...auth, token }
  for (const [name, source] of [
    ['wiki', 'mcp'],
    ['orders', 'openapi'],
    ['reports', { graphql: query }],
  ] as const) {
    const account = connections[name]
    const entries = { [name]: { type: account.type, fields: { ...account.fields, ...fields } } }
    const bound = bindTool(name, entries, source)
    expect(bound.config.auth).toEqual(expected)
    if (name === 'wiki') {
      Object.assign(bound.config.auth as Record<string, string>, { token: 'changed' })
      expect(bindMount(name, entries, undefined).config).toEqual({ url: mcp, auth: expected })
    }
  }
})

it.each([
  { 'auth.type': 'query' },
  { 'auth.type': null },
  { 'auth.name': 'X-API-Key' },
  { 'auth.type': 'basic' },
  { 'auth.type': 'basic', 'auth.username': 'a:b' },
  { 'auth.type': 'basic', 'auth.username': 'a\nb' },
  { 'auth.type': 'basic', 'auth.username': { from: 'env', key: 'USER' } },
  { 'auth.type': 'header' },
  { 'auth.type': 'header', 'auth.name': 'X-Key', 'auth.username': 'a' },
  { 'auth.type': 'bearer', 'auth.token': 'other' },
  ...[
    'Bad Header',
    'hoST',
    'Content-Length',
    'Content_Length',
    '__proto__',
    'Mcp-Session-Id',
    'Authorization',
    'X-Forwarded-Host',
    'Proxy-Authorization',
    'Cookie',
    'Transfer-Encoding',
    'Sec-Fetch-Mode',
    'X-Key\n',
  ].map((name) => ({ 'auth.type': 'header', 'auth.name': name })),
])('refuses unsafe or irrelevant connection auth fields %j', (settings) => {
  const fields = { url: mcp, token, ...settings }
  expect(() => bindMount('wiki', { wiki: { type: 'mcp', fields } }, undefined)).toThrow(
    /^(?!.*test-credential).+$/,
  )
})

it('keeps the native credential on account providers', () => {
  const fields = { api_key: token, 'auth.type': 'header', 'auth.name': 'X-Key' }
  expect(() => bindTool('notes', { notes: { type: 'notion', fields } }, { cli: 'ntn' })).toThrow(
    /invalid connection fields/,
  )
})

it('binds an MCP mount and two tools without changing the document', () => {
  const document = {
    mounts: { '/wiki': { vfs: 'mcp', connection: 'wiki', config: { view: 'skills' } } },
    tools: {
      search: { source: { mcp }, connection: 'wiki' },
      orders: { source: { openapi: spec }, connection: 'orders', config: { tags: ['read'] } },
    },
  }
  const cfg = loadWorkspaceConfig(document)
  expect(connectionRefs(cfg)).toEqual(['wiki', 'orders'])
  const auth = { type: 'bearer', token }
  expect(bindMount('wiki', connections, undefined, document.mounts['/wiki'].config).config).toEqual(
    {
      url: mcp,
      auth,
      view: 'skills',
    },
  )
  expect(bindTool('wiki', connections, document.tools.search.source).config).toEqual({ auth })
  expect(
    bindTool('orders', connections, document.tools.orders.source, document.tools.orders.config)
      .config,
  ).toEqual({
    auth,
    base_url: base,
    tags: ['read'],
  })
  expect(JSON.stringify(cfg)).not.toContain(token)
})

it.each([
  { source: 'mcp' },
  { source: 'openapi' },
  { source: 'graphql' },
  { source: 'gh', connection: 'work' },
])('requires a named remote connection for source shorthand %j', (block) => {
  expect(() => loadWorkspaceConfig({ mounts: {}, tools: { api: block } })).toThrow(/source/)
})

it.each([
  { source: 'mcp', connection: 'work' },
  { source: 'openapi', connection: 'wiki' },
  { source: 'graphql', connection: 'wiki' },
  { source: 'mcp', connection: 'wiki', config: { headers: { Host: 'other' } } },
  { source: 'openapi', connection: 'orders', config: { base_url: mcp } },
  { source: 'graphql', connection: 'reports', config: { base_url: mcp } },
] as const)('keeps connection restrictions for source shorthand %j', async (block) => {
  const ws = new Workspace({})
  try {
    await expect(ws.addTools({ api: block }, { connections })).rejects.toThrow(/connection/)
    expect(ws.clis().size).toBe(0)
  } finally {
    await ws.close()
  }
})

it('installs live OpenAPI shorthand with the approved spec', async () => {
  const document = {
    openapi: '3.0.0',
    paths: { '/orders': { get: { operationId: 'list', summary: 'List orders' } } },
  }
  const fetch = vi
    .spyOn(OpenAPIClient.prototype, 'fetchSpec')
    .mockResolvedValue(JSON.stringify(document))
  const ws = new Workspace({})
  const tool = { source: 'openapi', connection: 'orders' } as const
  try {
    await ws.addTools({ api: tool }, { connections })
    expect(fetch).toHaveBeenCalledOnce()
    expect(ws.clis().get('api')?.config).toMatchObject({ spec, baseUrl: base })
    expect(tool).toEqual({ source: 'openapi', connection: 'orders' })
  } finally {
    fetch.mockRestore()
    await ws.close()
  }
})

it('installs live GraphQL shorthand with the operations its endpoint has', async () => {
  const { data } = graphqlSync({ schema: buildSchema(schema), source: getIntrospectionQuery() })
  const query = vi
    .spyOn(GraphQLClient.prototype, 'query')
    .mockResolvedValue({ data: { ...data } as Record<string, JsonValue>, errors: null })
  const ws = new Workspace({})
  const tool = { source: 'graphql', connection: 'reports' } as const
  try {
    expect(bindTool('reports', connections, { graphql: base }).source).toEqual({ graphql: base })
    await ws.addTools({ api: tool }, { connections })
    expect(query).toHaveBeenCalledOnce()
    const api = ws.clis().get('api')
    expect(api?.config).toMatchObject({ baseUrl: base })
    expect(Object.keys(api?.cli.handlers ?? {})).toEqual(['orders'])
    expect(tool).toEqual({ source: 'graphql', connection: 'reports' })
  } finally {
    query.mockRestore()
    await ws.close()
  }
})

it('keeps the host document and typed results on a managed GraphQL connection', async () => {
  const source = { graphql: query }
  const config = { schema_sdl: schema }
  const tool = { source, connection: 'reports', config }
  const bound = bindTool('reports', connections, source, config)
  expect(bound.config).toEqual({
    base_url: base,
    auth: { type: 'bearer', token },
    schema_sdl: schema,
  })
  const ws = new Workspace({})
  try {
    await ws.addTools({ api: tool }, { connections })
    source.graphql = 'query Other { items }'
    expect(bound.source).toEqual({ graphql: query })
    const hits = await ws.tools.search('Orders')
    expect(hits).toMatchObject([
      {
        outputSchema: {
          properties: {
            orders: {
              type: 'array',
              items: { properties: { total: { type: 'integer' } } },
            },
          },
        },
      },
    ])
    expect(JSON.stringify(hits)).not.toContain(token)
    expect(config).toEqual({ schema_sdl: schema })
  } finally {
    await ws.close()
  }
})

it.each([
  ['notes', { branch: 'main' }],
  ['notes', { api_key: 'other' }],
  ['wiki', { url: mcp + '/other' }],
  ['wiki', { auth: { type: 'bearer', token: 'other' } }],
] as const)('refuses tool settings and account overrides on a %s mount %j', (name, config) => {
  expect(() => bindMount(name, connections, undefined, config)).toThrow(
    /^unsupported connection setting$/,
  )
})

it.each([
  ['reports', { graphql: query }, { base_url: mcp }],
  ['reports', { graphql: query }, { auth: {} }],
  ['reports', { graphql: query }, { oauth: {} }],
  ['reports', { graphql: query }, { headers: { Host: 'other' } }],
  ['reports', { graphql: query, cli: 'gh' }, {}],
  ['reports', { graphql: ' ' }, {}],
  ['reports', { graphql: mcp }, {}],
  ['reports', { openapi: spec }, {}],
  ['orders', { graphql: query }, {}],
  ['notes', { cli: 'ntn' }, { api_key: 'other' }],
  ['notes', { cli: 'ntn' }, { base_url: base }],
  ['notes', { cli: 'linear' }, {}],
  ['work', { cli: 'gh' }, { base_url: base }],
  ['work', { cli: 'gh' }, { ref: 'main' }],
  ['work', { functions: 'script.py' }, {}],
  ['work', { script: 'script.py' }, {}],
  ['work', { cli: 'git' }, {}],
  ['wiki', { mcp: mcp + '/other' }, {}],
  ['wiki', { mcp }, { headers: { Host: 'other' } }],
  ['wiki', { mcp }, { auth: { type: 'bearer', token: 'other' } }],
  ['orders', { openapi: spec }, { base_url: mcp }],
  ['orders', { openapi: mcp }, {}],
  ['orders', { openapi: spec }, { oauth: {} }],
] as const)('refuses redirects and credential overrides for %s %j', (name, source, config) => {
  expect(() => bindTool(name, connections, source, config)).toThrow(/connection/)
})

it.each(['', '../other', 'space here', 1])('rejects an invalid name %j', (connection) => {
  expect(() =>
    loadWorkspaceConfig({ mounts: { '/notes': { vfs: 'notion', connection } } }),
  ).toThrow(/connection/)
  expect(() =>
    loadWorkspaceConfig({ mounts: {}, tools: { gh: { source: { cli: 'gh' }, connection } } }),
  ).toThrow(/connection/)
})

it('keeps the approved source when the caller edits its input during registration', async () => {
  const ws = new Workspace({})
  const source = { cli: 'gh' }
  try {
    const adding = ws.addTools({ gh: { source, connection: 'work' } }, { connections })
    source.cli = 'other'
    await adding
    expect(ws.clis().get('gh')?.config).toHaveProperty('token', token)
  } finally {
    await ws.close()
  }
})

it('requires a mapping for a bound mount config', () => {
  for (const config of [null, []]) {
    const mount = { vfs: 'mcp', connection: 'wiki', config }
    expect(() => loadWorkspaceConfig({ mounts: { '/wiki': mount } })).toThrow(/config/)
  }
})

it.each([
  'HTTPS://example.org/spec',
  'http://localhost/spec',
  'https://@example.org/spec',
  'https://%65xample.org/spec',
  'https://example.org/spec?',
  'https://example.org/spec#',
  'https://example.org/a\\b',
  'https://bad^host/spec',
  'https://example.org:/spec',
  'https://[::1]:',
])('refuses an OpenAPI spec that cannot be fetched as an HTTPS URL: %s', (url) => {
  const fields = { spec: url, base_url: base, token }
  const host = { orders: { type: 'openapi', fields } }
  expect(() => bindTool('orders', host, { openapi: url })).toThrow(
    /^spec must be an HTTPS URL without credentials, query or fragment$/,
  )
})

it('allows escapes and at signs in the provider path', () => {
  const url = 'https://example.org:8443/team%20docs/@me'
  const host = { wiki: { type: 'mcp', fields: { url, token } } }
  expect(bindMount('wiki', host, undefined).config).toHaveProperty('url', url)
})

it('validates host values before use', () => {
  expect(() => bindTool('work', connections, { cli: 'gh', mcp })).toThrow(/does not match/)
  expect(() => bindMount('wiki', connections, 'notion')).toThrow(/does not match/)
  expect(() => bindMount('orders', connections, undefined)).toThrow(/no default VFS/)
  const invalid = { wiki: { type: 'mcp', fields: { url: mcp, token: token + '\n' } } }
  expect(() => bindMount('wiki', invalid, 'mcp')).toThrow(/^invalid connection token$/)
})

it('keeps the App installation and repository scope', () => {
  const app = { app_id: '42', installation_id: 12, private_key: 'key', repositories: ['project'] }
  const fields = Object.fromEntries(Object.entries(app).map(([k, v]) => ['app.' + k, v]))
  const host = { app: { type: 'github', fields } }
  expect(() => bindMount('app', host, undefined)).toThrow(/no default VFS/)
  const bound = bindTool('app', host, { cli: 'gh' }).config
  expect(bound).toEqual({ app })
  app.repositories.push('other')
  expect(bound).toHaveProperty('app.repositories', ['project'])
})

it('refuses the entire registration on mismatch', async () => {
  const ws = new Workspace({})
  const gh = { source: { cli: 'gh' }, connection: 'work' }
  try {
    await expect(ws.addTools({ gh })).rejects.toThrow(/unknown connection/)
    await expect(
      ws.addTools({ gh, bad: { source: { mcp }, connection: 'work' } }, { connections }),
    ).rejects.toThrow(/connection/)
    expect(ws.clis().has('gh')).toBe(false)
    await ws.addTools({ gh }, { connections })
    expect(ws.clis().has('gh')).toBe(true)
  } finally {
    await ws.close()
  }
})

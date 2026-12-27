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

import { assert, expect, it } from 'vitest'
import * as z from 'zod'
import '../clis/gh.ts'
import { MCPConfig } from '../core/mcp/config.ts'
import { registerSecrets } from '../secrets/registry.ts'
import { CLITool, GraphQLTool, MCPTool } from '../tools/sources.ts'
import { VFS } from '../vfs/base.ts'
import { DiscordVFS } from '../vfs/direct/discord.ts'
import { MCPVFS } from '../vfs/direct/mcp.ts'
import { SlackVFS } from '../vfs/direct/slack.ts'
import { GitHubVFS } from '../vfs/github/github.ts'
import { buildVfs, buildVfsFrom, DIRECT_REGISTRY } from '../vfs/registry.ts'
import { Workspace } from '../workspace/workspace/workspace.ts'
import { toolInput, vfsInput } from './input.ts'
import type { Auth } from './types.ts'

const token = 'private-test-credential'
const repo = { owner: 'org', repo: 'private' }
const auth = { type: 'token', token } satisfies Auth
const gh = { source: { cli: 'gh' }, auth }
const url = 'https://example.org/api'

it('constructs a GitHub mount with resolved credentials offline', async () => {
  expect(new GitHubVFS(repo).client.account.anonymous).toBe(true)
  const github = new GitHubVFS({ ...repo, auth })
  expect(github).toBeInstanceOf(VFS)
  expect(github.client.account.config.token).toBe(token)
  expect(JSON.stringify(await github.getState())).not.toContain(token)
  const app = {
    type: 'github_app',
    app_id: 'Iv1.id',
    installation_id: 3,
    private_key: token,
    permissions: { contents: 'read' },
  } satisfies Auth
  const settings = { ...repo, baseUrl: url, timeout: 12, ref: 'dev', auth: app }
  const mounted = new GitHubVFS(settings)
  expect(mounted.client.ref).toBe('dev')
  expect(mounted.client.account.config).toMatchObject({
    baseUrl: url,
    timeout: 12,
    app: { privateKey: token, permissions: { contents: 'read' } },
  })
  expect(JSON.stringify(await mounted.getState())).not.toContain(token)
  expect(settings).not.toHaveProperty('app')
})

it('refuses ambiguous or unresolved auth in the GitHub constructor', () => {
  expect(() => new GitHubVFS({ ...repo, auth, token: 'other' })).toThrow('cannot be combined')
  expect(() => new GitHubVFS({ ...repo, auth: { type: 'api_key', api_key: token } })).toThrow(
    'auth type',
  )
  const ref = { from: 'env', key: 'GITHUB_TOKEN' }
  expect(() => new GitHubVFS({ ...repo, auth: { type: 'token', token: ref } })).toThrow(
    'invalid connection token',
  )
  expect(
    () =>
      new GitHubVFS({
        ...repo,
        auth: { type: 'github_app', app_id: 'Iv1.id', installation_id: 3, private_key: ref },
      }),
  ).toThrow('invalid GitHub App')
})

it.each([SlackVFS, DiscordVFS])('%s requires one resolved token', async (Backend) => {
  const mount = new Backend({ auth })
  expect(mount.config.token).toBe(token)
  expect(JSON.stringify(await mount.getState())).not.toContain(token)
  expect(() => new Backend({ ...mount.config, auth })).toThrow('cannot be combined')
  expect(() => new Backend({ auth: { type: 'api_key', api_key: token } })).toThrow('auth type')
  const ref = { from: 'env', key: 'TOKEN' }
  expect(() => new Backend({ auth: { type: 'token', token: ref } })).toThrow(
    'invalid connection token',
  )
})

it('accepts mount auth and preserves raw inputs', async () => {
  const settings = { ...repo, auth }
  for (const config of [settings, { ...repo, token }]) {
    const github = await buildVfs('github', config)
    expect(github).toHaveProperty('config.token', token)
    expect(JSON.stringify(await github.getState())).not.toContain(token)
  }
  expect(settings).toEqual({ ...repo, auth })
  const key = { type: 'api_key', api_key: token } as const
  expect(vfsInput('notion', { auth: key })).toEqual({ api_key: token })
  expect(toolInput({ source: { cli: 'ntn' }, auth: key })).toHaveProperty('config', {
    api_key: token,
  })
})

it('leaves credential requirements to the source schema for null auth', async () => {
  const settings = { ...repo, auth: null }
  const github = await buildVfs('github', settings)
  expect(github).not.toHaveProperty('config.token')
  expect(settings).toEqual({ ...repo, auth: null })
  await expect(buildVfs('airtable', { auth: null })).rejects.toThrow(/token/i)
  const block = {
    source: { graphql: 'query Orders { orders { total } }' },
    auth: null,
    config: { base_url: url },
  }
  const ws = new Workspace({})
  try {
    await ws.addTools({ api: block })
    expect(ws.clis().get('api')?.config).toHaveProperty('baseUrl', url)
    expect(ws.clis().get('api')?.config).not.toHaveProperty('auth')
    expect(block.auth).toBeNull()
    await expect(ws.addTools({ gh: { ...gh, auth: null } })).rejects.toThrow(/CLI 'gh': config/)
    expect(ws.clis().has('gh')).toBe(false)
  } finally {
    await ws.close()
  }
})

it('resolves GitHub App and CLI secret references', async () => {
  registerSecrets('auth-input-key', z.strictObject({}), () =>
    Promise.resolve({ fields: { KEY: token } }),
  )
  const ref = { from: 'auth-input-key', key: 'KEY' }
  const app = {
    app_id: 'Iv1.id',
    installation_id: 3,
    private_key: ref,
    permissions: { contents: 'read' },
  }
  const config = { ...repo, auth: { type: 'github_app', ...app } }
  const github = await buildVfs('github', config)
  expect(github).toHaveProperty('config.app.privateKey', token)
  expect(github).toHaveProperty('config.app.permissions', { contents: 'read' })
  expect(JSON.stringify(await github.getState())).not.toContain(token)
  expect(config.auth.private_key).toEqual(ref)
  const block = { ...gh, auth: { type: 'token', token: ref } } as const
  const ws = new Workspace({})
  try {
    await ws.addTools({ gh: block })
    expect(ws.clis().get('gh')?.config).toHaveProperty('token', token)
    expect(block).not.toHaveProperty('config')
  } finally {
    await ws.close()
  }
})

it.each(['mcp', 'openapi', 'graphql'])('uses the shared HTTP transport config for %s', (kind) => {
  const source = { [kind]: kind === 'graphql' ? 'query List { items }' : url }
  for (const fields of [
    { type: 'bearer' },
    { type: 'header', name: 'X-Key' },
    { type: 'basic', username: 'user' },
  ] as const) {
    const http = { ...fields, token: fields.type === 'basic' ? 'päss' : token }
    expect(toolInput({ source, auth: http })).toHaveProperty('config', { auth: http })
  }
  const oauth = {
    client_id: 'client',
    refresh_token: { from: 'env', key: 'REFRESH' },
    token_url: url,
  }
  const grant = { type: 'oauth2', ...oauth } as const
  expect(toolInput({ source, auth: grant })).toHaveProperty('config', { oauth })
  expect(vfsInput('mcp', { url, auth: grant })).toEqual({ url, oauth })
})

it('encodes a Basic password after secret resolution', async () => {
  registerSecrets('auth-input-password', z.strictObject({}), () =>
    Promise.resolve({ fields: { KEY: 'päss' } }),
  )
  const ref = { from: 'auth-input-password', key: 'KEY' }
  const basic = { type: 'basic', username: 'user', token: ref } satisfies Auth
  const literal = { ...basic, token: 'päss' }
  for (const mcp of [
    new MCPVFS({ url, auth: literal }),
    await buildVfsFrom(DIRECT_REGISTRY, {}, 'mcp', { url, auth: basic }),
  ]) {
    assert(mcp instanceof MCPVFS)
    expect(mcp.client.headers().Authorization).toBe('Basic dXNlcjpww6Rzcw==')
    expect(JSON.stringify(await mcp.getState())).not.toContain('päss')
  }
  expect(() => new MCPVFS({ url, auth: basic })).toThrow('invalid connection token')
  const ws = new Workspace({})
  try {
    await ws.addTools({
      api: new GraphQLTool('query List { items }', { auth: basic, config: { base_url: url } }),
    })
    expect(ws.clis().get('api')?.config).toHaveProperty('auth.token', 'päss')
    await expect(
      ws.addTools({
        wiki: new MCPTool(url, { auth: { type: 'bearer', token: ref } }),
      }),
    ).rejects.toThrow('invalid connection token')
  } finally {
    await ws.close()
  }
})

it('refuses blank secret references for mounts and tools', async () => {
  registerSecrets('auth-input-blank', z.strictObject({}), () =>
    Promise.resolve({ fields: { KEY: '  ' } }),
  )
  const ref = { from: 'auth-input-blank', key: 'KEY' }
  for (const [auth, message] of [
    [{ type: 'token', token: ref }, 'invalid connection token'],
    [
      { type: 'github_app', app_id: 'Iv1.id', installation_id: 3, private_key: ref },
      'invalid GitHub App credentials',
    ],
  ] as const) {
    await expect(buildVfs('github', { ...repo, auth })).rejects.toThrow(message)
    const ws = new Workspace({})
    try {
      await expect(ws.addTools({ gh: new CLITool('gh', { auth }) })).rejects.toThrow(message)
      expect(ws.clis().size).toBe(0)
    } finally {
      await ws.close()
    }
  }
})

it('requires secure MCP transport for credentials on tools and mounts', async () => {
  const mount = (settings: Record<string, unknown>) =>
    buildVfsFrom(DIRECT_REGISTRY, {}, 'mcp', settings)
  const remote = 'http://remote.example/mcp'
  const local = 'http://127.0.0.1:9000/mcp'
  const bearer = { type: 'bearer', token } as const
  expect(MCPConfig.parse({ url: remote }).auth).toBeUndefined()
  expect(await mount({ url: remote })).not.toHaveProperty('config.auth')
  expect(new MCPVFS({ url: remote }).config.view).toBe('all')
  expect(() => new MCPVFS({ url: remote, auth: bearer })).toThrow(/^mcp: config: custom$/)
  const ws = new Workspace({})
  try {
    await expect(ws.addTools({ demo: new MCPTool(remote, { auth: bearer }) })).rejects.toThrow(
      /HTTPS/,
    )
  } finally {
    await ws.close()
  }
  for (const credentials of [
    { auth: bearer },
    { headers: { 'X-Key': token } },
    { oauth: { client_id: 'client', client_secret: token } },
  ]) {
    expect(() => MCPConfig.parse({ url: remote, ...credentials })).toThrow(/HTTPS/)
    await expect(mount({ url: remote, ...credentials })).rejects.toThrow()
    expect(MCPConfig.parse({ url: local, ...credentials }).url).toBe(local)
    expect(await mount({ url: local, ...credentials })).toHaveProperty('config.url', local)
  }
})

it('installs GraphQL over OAuth with a public document', async () => {
  registerSecrets('auth-input-refresh', z.strictObject({}), () =>
    Promise.resolve({ fields: { KEY: token } }),
  )
  const grant = {
    type: 'oauth2',
    client_id: 'client',
    refresh_token: { from: 'auth-input-refresh', key: 'KEY' },
    token_url: url,
  } as const
  const block = {
    source: { graphql: 'query Orders { orders { total } }' },
    auth: grant,
    config: { base_url: url },
  }
  const ws = new Workspace({})
  try {
    await ws.addTools({ api: block })
    expect(ws.clis().get('api')?.config).toHaveProperty('oauth.refresh_token', token)
    expect(JSON.stringify(await ws.tools.search('Orders'))).not.toContain(token)
  } finally {
    await ws.close()
  }
  expect(block.config).toEqual({ base_url: url })
})

it.each([
  { ...gh, connection: 'work' },
  { ...gh, config: { token: 'raw' } },
  { ...gh, config: { app: {} } },
  { ...gh, auth: false, config: { token } },
  { ...gh, auth: { type: 'token', token: null } },
  { ...gh, auth: { type: 'token', other: token } },
  { ...gh, source: { cli: 'linear' } },
  { ...gh, source: { script: './script.py' } },
  { ...gh, source: { mcp: { command: 'run' } }, machine: 'box' },
  { ...gh, source: { mcp: url } },
  { source: { mcp: url }, auth: { type: 'header', name: 'Host', token } },
  {
    source: { graphql: 'query List { items }' },
    config: { base_url: url, auth: { type: 'header', name: 'Host', token } },
  },
  { source: { openapi: url }, auth: { type: 'oauth2', client_id: 'a', client_secret: token } },
  { source: { mcp: url }, auth: { type: 'oauth2', client_id: 'a', other: token } },
  { source: { mcp: url }, auth: { type: 'oauth2', client_id: 'a', refresh_token: ' ' } },
  {
    source: { graphql: 'query List { items }' },
    config: { base_url: url },
    auth: {
      type: 'oauth2',
      client_id: 'a',
      client_secret: token,
      token_url: 'https://example.org:invalid/token',
    },
  },
])('rejects incompatible SDK auth before installation %#', async (block) => {
  const ws = new Workspace({})
  try {
    await expect(ws.addTools({ first: gh, second: block as never })).rejects.toThrow(
      /^(?!.*private-test-credential).+$/,
    )
    expect(ws.clis().size).toBe(0)
  } finally {
    await ws.close()
  }
})

it('keeps secret references out of public HTTP settings', async () => {
  const ref = { from: 'auth-input-unread', key: 'KEY' }
  const settings = [
    { auth: { type: 'basic', username: ref, token } },
    { auth: { type: 'header', name: ref, token } },
    { auth: { type: ref, token } },
    { oauth: { client_id: ref, refresh_token: token } },
    { oauth: { client_id: 'id', token_url: ref, client_secret: token } },
    { oauth: { client_id: 'id', scope: ref, client_secret: token } },
  ]
  for (const fields of [...settings, { url: ref }]) {
    await expect(buildVfsFrom(DIRECT_REGISTRY, {}, 'mcp', { url, ...fields })).rejects.toThrow(
      'must be public',
    )
  }
  const ws = new Workspace({})
  try {
    for (const source of [{ mcp: url }, { openapi: url }, { graphql: 'query Q { items }' }]) {
      for (const config of settings) {
        await expect(ws.addTools({ api: { source, config } })).rejects.toThrow('must be public')
      }
    }
    expect(ws.clis().size).toBe(0)
  } finally {
    await ws.close()
  }
})

it('requires an OAuth client ID in native and SDK settings', () => {
  const oauth = { client_id: '  ', refresh_token: token }
  expect(() => MCPConfig.parse({ url, oauth })).toThrow('client_id must not be blank')
  expect(() => vfsInput('mcp', { url, auth: { type: 'oauth2', ...oauth } })).toThrow(
    'invalid OAuth 2 credentials',
  )
})

it('refuses a second credential on a mount', async () => {
  await expect(buildVfs('github', { ...repo, auth, token })).rejects.toThrow(/combined/)
})

it('refuses unresolved or conflicting credentials in the MCP constructor', () => {
  const ref = { from: 'env', key: 'MCP_TOKEN' }
  expect(() => new MCPVFS({ url, auth: { type: 'bearer', token: ref } })).toThrow(
    'invalid connection token',
  )
  expect(
    () => new MCPVFS({ url, auth: { type: 'oauth2', client_id: 'id', refresh_token: ref } }),
  ).toThrow(/^mcp: oauth\.refresh_token:/)
  const oauth = { client_id: 'id', client_secret: token }
  expect(() => new MCPVFS({ url, oauth, auth: { type: 'bearer', token } })).toThrow(
    /^mcp: config: custom$/,
  )
})

it('uses OAuth discovery on MCP mounts and preserves raw MCP auth', async () => {
  const mount = (settings: Record<string, unknown>) =>
    buildVfsFrom(DIRECT_REGISTRY, {}, 'mcp', settings)
  const grant = { type: 'oauth2', client_id: 'client', client_secret: token } satisfies Auth
  for (const mcp of [
    await mount({ url, auth: grant }),
    new MCPVFS({ url, auth: grant, view: 'skills' }),
  ]) {
    expect(mcp).toHaveProperty('client.config.oauth.client_secret', token)
    expect(JSON.stringify(await mcp.getState())).not.toContain(token)
  }
  await expect(mount({ url: 'http://remote.example/mcp', auth: grant })).rejects.toThrow(/HTTPS/)
  const header = { type: 'header', name: 'X-Key', token }
  const raw = { url, auth: header, headers: { 'X-Team': 'one' } }
  expect(await mount(raw)).toHaveProperty('client.config.auth.name', 'X-Key')
  await expect(mount({ ...raw, auth: { ...header, name: 'Host' } })).rejects.toThrow(
    /safe auth.name/,
  )
})

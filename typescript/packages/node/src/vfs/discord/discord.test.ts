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

import { ops } from '@struktoai/mirage-core/test-utils'
import { PathSpec, VFSName } from '@struktoai/mirage-core/types'
import { mountKey } from '@struktoai/mirage-core/utils/key_prefix'
import { DiscordConfig } from '@struktoai/mirage-core/vfs/discord/config'
import { parseConfigWithSchema, redactedConfigDump } from '@struktoai/mirage-core/vfs/secrets'
import { backendCommands } from '@struktoai/mirage-core/workspace/mount/backends'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { buildVfs } from '../registry.ts'
import { DiscordVFS } from '@struktoai/mirage-core/vfs/direct/discord'
import { serve } from '../../../../core/tests/fixtures/simworld_server.ts'
import { CHANNELS, DiscordGuild, GUILDS } from '../../../../core/tests/fixtures/discord_guild.ts'

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    headers: { 'content-type': 'application/json' },
  })
}

function urlOf(arg: unknown): string {
  if (arg instanceof URL) return arg.href
  if (arg instanceof Request) return arg.url
  return String(arg)
}

describe('DiscordVFS (node)', () => {
  let origin: string

  beforeAll(async () => {
    origin = await serve('discord')
  })

  it('constructs with token and exposes expected fields', () => {
    const r = new DiscordVFS({ token: 'bot-test' })
    expect(r.name).toBe(VFSName.DISCORD)
    expect(r.cachesReads).toBe(true)
    expect(r.indexTtl).toBe(600)
    expect(r.config).toEqual({ token: 'bot-test' })
    expect(typeof r.vfsMd).toBe('string')
  })

  it('serves only the generic commands', () => {
    const r = new DiscordVFS({ token: 'bot-test' })
    expect(backendCommands(r)).toEqual([])
  })

  it('getState() redacts token', async () => {
    const r = new DiscordVFS({ token: 'bot-secret' })
    const state = await r.getState()
    expect(state.type).toBe(VFSName.DISCORD)
    expect(state).not.toHaveProperty('needsOverride')
    expect(state).not.toHaveProperty('redactedFields')
    expect(state.config).toEqual({ token: '<REDACTED>' })
  })

  it('readdir(/<guild>/channels) calls /users/@me/guilds then /guilds/<gid>/channels', async () => {
    const guild = new DiscordGuild(origin)
    try {
      await guild.reset()
      const out = await ops(new DiscordVFS(guild.config())).readdir(
        new PathSpec({
          virtual: '/My Server__111/channels',
          directory: '/My Server__111/channels',
          vfsPath: 'My Server__111/channels',
        }),
      )
      expect(out).toEqual([
        '/My Server__111/channels/general__211',
        '/My Server__111/channels/random__212',
      ])
      expect([await guild.count(GUILDS), await guild.count(CHANNELS)]).toEqual([1, 1])
    } finally {
      await guild.close()
    }
  })

  it('reaches discord.com/api when no base URL is set', async () => {
    // Only the URL is checked, so the answer names no guild.
    const originalFetch = globalThis.fetch
    const fetchMock = vi.fn((_url: string | URL | Request) => Promise.resolve(jsonResponse([])))
    globalThis.fetch = fetchMock as unknown as typeof fetch
    try {
      await ops(new DiscordVFS({ token: 'bot-test' })).readdir(
        new PathSpec({ virtual: '/', directory: '/', vfsPath: '' }),
      )
    } finally {
      globalThis.fetch = originalFetch
    }
    const calls = fetchMock.mock.calls.map((c) => urlOf((c as unknown[])[0]))
    expect(calls).toEqual(['https://discord.com/api/v10/users/@me/guilds?after=0&limit=200'])
  })

  it('sends Authorization: Bot <token> header', async () => {
    const guild = new DiscordGuild(origin)
    try {
      await guild.reset()
      await guild.run.recordRequests('authorization')
      await ops(new DiscordVFS(guild.config())).readdir(
        new PathSpec({
          virtual: '/mnt/discord',
          directory: '/mnt/discord',
          vfsPath: mountKey('/mnt/discord', '/mnt/discord'),
        }),
      )
      expect(await guild.run.headers('GET', GUILDS)).toEqual([
        { authorization: `Bot ${guild.config().token}` },
      ])
    } finally {
      await guild.close()
    }
  })
})

describe('DiscordConfig redaction (node)', () => {
  it('always redacts token', () => {
    expect(redactedConfigDump(DiscordConfig, { token: 'a' })).toEqual({
      token: '<REDACTED>',
    })
  })
})

describe('DiscordConfig parsing', () => {
  it('passes token through unchanged', () => {
    expect(parseConfigWithSchema(DiscordConfig, { token: 'a' })).toEqual({ token: 'a' })
  })

  it('maps the python-parity base_url key onto baseUrl', () => {
    // normalizeFields snake-to-camels every key by default, so no explicit
    // rename is needed. Pinned because a silent miss here would send YAML
    // and registry configs to the public API instead of the configured one.
    expect(
      parseConfigWithSchema(DiscordConfig, { token: 'a', base_url: 'http://127.0.0.1:5099' }),
    ).toEqual({
      token: 'a',
      baseUrl: 'http://127.0.0.1:5099',
    })
  })

  it('reaches the VFS through the registry', async () => {
    const r = (await buildVfs('discord', {
      token: 'bot-x',
      base_url: 'http://127.0.0.1:5099',
    })) as DiscordVFS
    expect(r.config.baseUrl).toBe('http://127.0.0.1:5099')
  })
})

describe('node registry: discord', () => {
  it('builds discord VFS with token', async () => {
    const r = await buildVfs('discord', { token: 'bot-x' })
    expect(r.name).toBe(VFSName.DISCORD)
    expect(r).toBeInstanceOf(DiscordVFS)
  })
})

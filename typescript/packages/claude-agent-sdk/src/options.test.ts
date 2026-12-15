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
import { RAMVFS } from '@struktoai/mirage-core/vfs/ram/ram'
import { MountMode } from '@struktoai/mirage-core/types'
import { RAMNamespaceStore } from '@struktoai/mirage-core/workspace/mount/namespace/ram'
import { SessionProfile, Workspace } from '@struktoai/mirage-node'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { buildOptions } from './options.ts'

function mkWs(): Workspace {
  const ram = new RAMVFS()
  return new Workspace({ '/': ram }, { mode: MountMode.WRITE })
}

describe('buildOptions', () => {
  it('registers the mirage MCP server', async () => {
    const options = await buildOptions(mkWs())
    expect(options.mcpServers).toBeDefined()
    expect(options.mcpServers?.mirage).toBeDefined()
  })

  it('loads a stored profile before advertising code execution with a custom prompt', async () => {
    const sessionStore = new RAMNamespaceStore()
    const build = () =>
      new Workspace(
        { '/': new RAMVFS() },
        {
          mode: MountMode.EXEC,
          machines: { py: { provider: 'in_process', runtime: 'monty' } },
          sessionStore,
        },
      )
    const first = build()
    await first.session('plain', { profile: SessionProfile({ commands: { python3: 'deny' } }) })
    await first.flushSessions()
    await first.close()
    const restored = build()
    const client = new Client({ name: 'mirage-test', version: '1.0.0' })
    try {
      const options = await buildOptions(restored, { sessionId: 'plain', systemPrompt: 'custom' })
      const server = options.mcpServers?.mirage
      if (server?.type !== 'sdk') throw new Error('missing SDK server')
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
      await server.instance.connect(serverTransport)
      await client.connect(clientTransport)
      expect((await client.listTools()).tools.map((tool) => tool.name)).not.toContain(
        'code_execute',
      )
    } finally {
      await client.close()
      await restored.close()
    }
  })

  it('allows only mirage tools', async () => {
    const options = await buildOptions(mkWs())
    expect(options.allowedTools).toContain('mcp__mirage__*')
  })

  it('disables the built-in tools', async () => {
    const options = await buildOptions(mkWs())
    expect(options.tools).toEqual([])
  })

  it('uses the default system prompt', async () => {
    const options = await buildOptions(mkWs())
    expect(typeof options.systemPrompt).toBe('string')
    expect((options.systemPrompt as string).length).toBeGreaterThan(0)
  })

  it('honors a custom system prompt', async () => {
    const options = await buildOptions(mkWs(), { systemPrompt: 'custom prompt' })
    expect(options.systemPrompt).toBe('custom prompt')
  })
})

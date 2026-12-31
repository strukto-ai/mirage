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

import type { OAuthClientProvider, Client } from '@modelcontextprotocol/client'
import { isRecord } from '../../utils/records.ts'
import { getLogger } from '../../utils/log.ts'
import type { NotionTransport } from './transport.ts'

const logger = getLogger('mirage.core.notion.client_browser')

export class NotionMCPError extends Error {
  readonly code: string | null
  readonly raw: unknown
  constructor(message: string, opts?: { code?: string | null; raw?: unknown }) {
    super(message)
    this.name = 'NotionMCPError'
    this.code = opts?.code ?? null
    this.raw = opts?.raw
  }
}

export interface MCPNotionTransportOptions {
  authProvider: OAuthClientProvider
  serverUrl?: string
}

function firstTextContent(content: unknown): string | null {
  if (!Array.isArray(content) || content.length === 0) return null
  const first: unknown = content[0]
  if (!isRecord(first)) return null
  if (first.type !== 'text') return null
  const text = first.text
  return typeof text === 'string' ? text : null
}

export class MCPNotionTransport implements NotionTransport {
  protected client: Client | null = null
  private connectPromise: Promise<void> | null = null
  private readonly authProvider: OAuthClientProvider
  private readonly serverUrl: string

  constructor(opts: MCPNotionTransportOptions) {
    this.authProvider = opts.authProvider
    this.serverUrl = opts.serverUrl ?? 'https://mcp.notion.com/mcp'
  }

  private async connect(): Promise<void> {
    const { Client, StreamableHTTPClientTransport } = await import('@modelcontextprotocol/client')
    const client = this.client ?? new Client({ name: 'mirage-notion', version: '0.0.0' })
    this.client = client
    const transport = new StreamableHTTPClientTransport(new URL(this.serverUrl), {
      authProvider: this.authProvider,
    })
    try {
      await client.connect(transport)
    } catch (error) {
      try {
        await (client as unknown as { close?: () => Promise<void> }).close?.()
      } catch (closeError) {
        logger.debug?.(`MCP client close failed: ${String(closeError)}`)
      } finally {
        this.client = null
      }
      throw error
    }
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    this.connectPromise ??= this.connect().catch((error: unknown) => {
      this.connectPromise = null
      throw error
    })
    await this.connectPromise
    if (this.client === null) {
      throw new NotionMCPError('client was not initialized')
    }
    const callable = this.client as unknown as {
      callTool(p: {
        name: string
        arguments: Record<string, unknown>
      }): Promise<{ content?: unknown; isError?: boolean; structuredContent?: unknown }>
    }
    const result = await callable.callTool({ name, arguments: args })
    if (result.isError === true) {
      const text = firstTextContent(result.content) ?? 'tool returned error'
      throw new NotionMCPError(`Notion MCP tool error: ${text}`, { raw: result })
    }
    if (isRecord(result.structuredContent)) return result.structuredContent
    if (!Array.isArray(result.content) || result.content.length === 0) {
      throw new NotionMCPError('empty tool result', { raw: result })
    }
    const text = firstTextContent(result.content)
    if (text === null) {
      throw new NotionMCPError('empty tool result', { raw: result })
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      throw new NotionMCPError('failed to parse tool result', { raw: text })
    }
    if (!isRecord(parsed)) {
      throw new NotionMCPError('failed to parse tool result', { raw: text })
    }
    return parsed
  }
}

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

import { once } from 'node:events'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { text } from 'node:stream/consumers'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

import { createMcpHandler, McpServer } from '@modelcontextprotocol/server'
import { MountMode, Workspace, codeMode } from '@struktoai/mirage-node'
import * as z from 'zod'

function weatherServer() {
  const server = new McpServer({ name: 'weather', version: '1.0.0' })
  server.registerTool(
    'get_weather',
    {
      description: 'Return a sample temperature for Tokyo or Paris.',
      inputSchema: z.object({ city: z.enum(['Tokyo', 'Paris']) }),
    },
    ({ city }) => {
      const reading = { city, celsius: { Tokyo: 23, Paris: 17 }[city] }
      return {
        content: [{ type: 'text', text: JSON.stringify(reading) }],
        structuredContent: reading,
      }
    },
  )
  return server
}

/** Serve the example MCP tool on a temporary loopback port. */
export async function serveWeather() {
  const handler = createMcpHandler(weatherServer)
  const http = createServer((req, res) => {
    respond(req, res).catch((error: Error) => res.destroy(error))
  })
  await once(http.listen(0, '127.0.0.1'), 'listening')
  const address = http.address()
  if (!address || typeof address === 'string') throw new Error('Missing weather server port')
  const url = `http://127.0.0.1:${address.port}/mcp`

  async function respond(req: IncomingMessage, res: ServerResponse) {
    const headers = new Headers()
    for (const [name, value] of Object.entries(req.headers)) {
      if (typeof value === 'string') headers.set(name, value)
    }
    const body = req.method === 'POST' ? await text(req) : undefined
    const reply = await handler.fetch(new Request(url, { method: req.method, headers, body }))
    res.writeHead(reply.status, Object.fromEntries(reply.headers))
    res.end(await reply.text())
  }

  return {
    url,
    async close() {
      await Promise.all([handler.close(), http[Symbol.asyncDispose]()])
    },
  }
}

const COLLECT = `
const weather = ALL_TOOLS.find(t => t.name.endsWith('__get_weather'))
if (!weather) throw new Error('Weather tool unavailable')
const readings = await Promise.all(['Tokyo', 'Paris'].map(async city => {
  const result = await tools[weather.name]({ city })
  if (result.isError) throw new Error(result.content[0].text)
  return result.structuredContent ?? JSON.parse(result.content[0].text)
}))
store('readings', readings)
text('Saved ' + readings.length + ' readings')
`

const COMPARE = `
const [a, b] = load('readings')
text(a.city + ' minus ' + b.city + ' = ' + (a.celsius - b.celsius) + ' °C')
`

const WIKI = `
const wiki = ALL_TOOLS.find(t => t.name.endsWith('__read_wiki_structure'))
if (!wiki) throw new Error('DeepWiki tool unavailable')
const result = await tools[wiki.name]({ repoName: 'openai/openai-agents-python' })
const body = result.content[0].text
if (result.isError) throw new Error(body)
text(body.split('\\n').slice(0, 5).join('\\n'))
`

async function main() {
  const { values } = parseArgs({ options: { deepwiki: { type: 'boolean' } } })
  const home =
    process.env.MIRAGE_QUICKJS_HOME ??
    fileURLToPath(new URL('../../../.cache/quickjs', import.meta.url))
  const ws = new Workspace(
    {},
    {
      mode: MountMode.EXEC,
      machines: { js: { provider: 'in_process', runtime: 'quickjs', home } },
    },
  )
  const weather = await serveWeather()
  try {
    await ws.registerMcp('weather', { url: weather.url })
    if (values.deepwiki) await ws.registerMcp('deepwiki', { url: 'https://mcp.deepwiki.com/mcp' })
    const session = await ws.session('demo')
    for (const [name, tool] of session.tools.mcp) {
      console.log(name, Object.keys(tool.inputSchema.properties ?? {}))
    }
    const tool = codeMode(session)
    const programs = [COLLECT, COMPARE]
    if (values.deepwiki) programs.push(WIKI)
    for (const code of programs) {
      const result = await tool.execute({ code })
      const output = result.content[0]?.text ?? ''
      if (result.isError) throw new Error(output)
      process.stdout.write(output)
    }
  } finally {
    await Promise.all([ws.close(), weather.close()])
  }
}

if (import.meta.main) await main()

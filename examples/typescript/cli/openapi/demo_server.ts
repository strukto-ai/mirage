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

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { pathToFileURL } from 'node:url'

// A small notes API and its OpenAPI spec, served at /openapi.json; mirrors
// demo_server.py. Run from examples/typescript:
//
//   npx tsx cli/openapi/demo_server.ts --port 8000

export const SPEC = {
  openapi: '3.0.3',
  info: { title: 'Notes API', version: '1' },
  paths: {
    '/notes': {
      get: {
        operationId: 'listNotes',
        summary: 'List the notes.',
        parameters: [
          {
            name: 'tag',
            in: 'query',
            description: 'Only the notes with this tag.',
            schema: { type: 'string' },
          },
        ],
      },
      post: {
        operationId: 'createNote',
        summary: 'Create a note.',
        description: 'Answers the note with its new id.',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['title'],
                properties: {
                  title: { type: 'string' },
                  tags: { type: 'array', items: { type: 'string' } },
                },
              },
            },
          },
        },
      },
    },
    '/notes/{id}': {
      parameters: [
        {
          name: 'id',
          in: 'path',
          required: true,
          description: "The note's id.",
          schema: { type: 'integer' },
        },
      ],
      get: { operationId: 'getNote', summary: 'Read a note.' },
      delete: { operationId: 'deleteNote', summary: 'Delete a note.' },
    },
  },
}

interface Note {
  id: number
  title: string
  tags: string[]
}

function reply(res: ServerResponse, status: number, value?: unknown): void {
  if (value === undefined) {
    res.writeHead(status).end()
    return
  }
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value))
}

async function text(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks).toString('utf8')
}

/** The notes API on a local port; resolves its origin and a function that stops it. */
export async function served(port = 0): Promise<{ url: string; close: () => Promise<void> }> {
  const notes = new Map<number, Note>()
  const http = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://local')
      const id = /^\/notes\/(\d+)$/.exec(url.pathname)?.[1]
      if (url.pathname === '/openapi.json') return reply(res, 200, SPEC)
      if (url.pathname === '/notes' && req.method === 'GET') {
        const tag = url.searchParams.get('tag')
        return reply(res, 200, [...notes.values()].filter((n) => tag === null || n.tags.includes(tag)))
      }
      if (url.pathname === '/notes' && req.method === 'POST') {
        const body = JSON.parse(await text(req)) as { title: string; tags?: string[] }
        const note = { id: notes.size + 1, title: body.title, tags: body.tags ?? [] }
        notes.set(note.id, note)
        return reply(res, 201, note)
      }
      if (id !== undefined && req.method === 'GET') {
        const note = notes.get(Number(id))
        return note === undefined ? reply(res, 404, { error: 'no such note' }) : reply(res, 200, note)
      }
      if (id !== undefined && req.method === 'DELETE') {
        notes.delete(Number(id))
        return reply(res, 204)
      }
      return reply(res, 404, { error: 'no such route' })
    })()
  })
  await new Promise<void>((resolve) => http.listen(port, '127.0.0.1', resolve))
  return {
    url: `http://127.0.0.1:${String((http.address() as AddressInfo).port)}`,
    close: () =>
      new Promise<void>((resolve) => {
        http.closeAllConnections()
        http.close(() => resolve())
      }),
  }
}

const entrypoint = process.argv[1]
if (entrypoint !== undefined && import.meta.url === pathToFileURL(entrypoint).href) {
  const flag = process.argv.indexOf('--port')
  const { url } = await served(flag === -1 ? 8000 : Number(process.argv[flag + 1]))
  console.log(JSON.stringify({ spec: `${url}/openapi.json`, base_url: url }))
}

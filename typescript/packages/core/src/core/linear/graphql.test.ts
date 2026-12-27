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

import { expect, it, vi } from 'vitest'
import { HttpLinearTransport } from './graphql.ts'

it.each([null, {}, { data: [] }, { data: null }, { data: null, errors: null }])(
  'rejects an invalid GraphQL response body %j',
  async (body) => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json(body))
    try {
      const transport = new HttpLinearTransport({ apiKey: 'token' })
      await expect(transport.graphql('query { viewer { id } }')).rejects.toThrow('no data object')
    } finally {
      fetch.mockRestore()
    }
  },
)

it.each([
  ['query { viewer { id } }', 200],
  ['mutation { move }', 200],
  ['query { viewer { id } }', 401],
] as const)('masks the key in decoded error details for %s (%i)', async (query, status) => {
  const body = String.raw`{"errors":[{"message":"Rejected tok\u0065n","extensions":{"detail":["token",42]}},{"message":"token"}]}`
  const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(body, { status }))
  try {
    const transport = new HttpLinearTransport({ apiKey: 'token' })
    await expect(transport.graphql(query)).rejects.toMatchObject({
      message: 'Rejected ***',
      errors: [
        { message: 'Rejected ***', extensions: { detail: ['***', 42] } },
        { message: '***' },
      ],
    })
  } finally {
    fetch.mockRestore()
  }
})

it.each([
  ['{"errors":[{"message":"Entity not found"}]}', 'Entity not found'],
  ['{"errors":[{"message":"Rejected token"}]}', 'Rejected ***'],
  ['{"errors":null}', 'Linear API error: HTTP 400'],
  ['<html>bad gateway</html>', 'Linear API error: HTTP 400'],
])("says Linear's message, else the status, of an HTTP failure: %s", async (body, message) => {
  const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(body, { status: 400 }))
  try {
    const transport = new HttpLinearTransport({ apiKey: 'token' })
    await expect(transport.graphql('query { viewer { id } }')).rejects.toMatchObject({
      message,
      status: 400,
    })
  } finally {
    fetch.mockRestore()
  }
})

it.each([200, 400])('masks an echoed key in the message and details at HTTP %i', async (status) => {
  const errors = [{ message: 'rejected lin-secret', extensions: { context: ['lin-secret'] } }]
  const fetch = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValue(Response.json({ errors }, { status }))
  try {
    const transport = new HttpLinearTransport({ apiKey: 'lin-secret' })
    await expect(transport.graphql('query { viewer { id } }')).rejects.toMatchObject({
      message: 'rejected ***',
      errors: [{ message: 'rejected ***', extensions: { context: ['***'] } }],
    })
  } finally {
    fetch.mockRestore()
  }
})

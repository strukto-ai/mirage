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

import { afterEach, describe, expect, it } from 'vitest'
import {
  BINARY,
  CJK,
  SECRET,
  SPEC,
  UTF16,
  servedOpenapi,
  type FakeAPI,
  type Seen,
} from '../../../../tests/fixtures/openapi_server.ts'
import { RAMVFS } from '../../../vfs/ram/ram.ts'
import { Workspace } from '../../../workspace/workspace/workspace.ts'
import { openapiCli } from './index.ts'

const opened: { ws: Workspace; fake: FakeAPI }[] = []

async function installed(flags = false): Promise<{ ws: Workspace; fake: FakeAPI }> {
  const fake = await servedOpenapi()
  const config = { spec: fake.specUrl, base_url: fake.url, flags }
  const ws = new Workspace({ '/data': new RAMVFS() })
  ws.registerCli('items', await openapiCli(config), config)
  opened.push({ ws, fake })
  return { ws, fake }
}

afterEach(async () => {
  for (const { ws, fake } of opened.splice(0)) {
    await ws.close()
    await fake.close()
  }
})

async function run(line: string): Promise<[number, string, string]> {
  const { ws } = await installed()
  const result = await ws.shell(line)
  return [result.exitCode, result.stdoutText, result.stderrText]
}

describe('an OpenAPI operation call', () => {
  it('sends query and header params', async () => {
    const [code, out, err] = await run(`items list-items '{"limit": 2, "X-Trace": "t1"}'`)
    expect([code, err]).toEqual([0, ''])
    const seen = JSON.parse(out) as Seen
    expect([seen.method, seen.query, seen.headers]).toEqual(['GET', 'limit=2', { 'x-trace': 't1' }])
    expect(out.endsWith('\n')).toBe(true)
  })

  it('sends a JSON body from the flat object', async () => {
    const [code, out] = await run(`items create-item '{"name": "pear", "tags": ["a"]}'`)
    const seen = JSON.parse(out) as Seen
    expect(code).toBe(0)
    expect(seen.headers['content-type']?.startsWith('application/json')).toBe(true)
    expect(seen.body).toBe('{"name":"pear","tags":["a"]}')
  })

  it.each([true, false])(
    'sends nullable OpenAPI 3.0 tool bodies and checks bounds (flags %s)',
    async (flags) => {
      const document = structuredClone(SPEC)
      const body = document.paths['/items'].post.requestBody
      const schema = {
        type: 'array',
        nullable: true,
        items: {
          type: 'integer',
          minimum: 0,
          exclusiveMinimum: true,
          maximum: 4,
          exclusiveMaximum: true,
        },
      }
      Object.assign(body.content['application/json'], { schema })
      const fake = await servedOpenapi()
      const config = { spec: fake.specUrl, base_url: fake.url, flags }
      const ws = new Workspace({})
      opened.push({ ws, fake })
      ws.registerCli('items', await openapiCli(config, document), config, { mcp: true })
      const create = ws.tools.mcp.get('mcp__items__create_item')
      if (create === undefined) throw new Error('missing create_item')
      for (const value of [null, [1, 3]]) {
        expect((await create.execute({ body: value })).isError).not.toBe(true)
      }
      for (const invalid of ['string', [0], [4], [2.5]]) {
        expect((await create.execute({ body: invalid })).isError).toBe(true)
      }
      expect(fake.requests.map((r) => r.body)).toEqual(['null', '[1,3]'])
    },
  )

  it('sends a form body and an encoded path value', async () => {
    const [code, out] = await run(
      `items replace-item '{"id__path": "a/b", "id": "x", "metadata": {"plan": "pro"}}'`,
    )
    const seen = JSON.parse(out) as Seen
    expect(code).toBe(0)
    expect(seen.path).toBe('/items/a%2Fb')
    expect(seen.body).toBe('id=x&metadata%5Bplan%5D=pro')
  })

  it.each([
    ['missing', 'replace-item: HTTP 404: {"error":"no such item"}\n'],
    ['gone', 'replace-item: HTTP 404\n'],
  ])('exits 1 with the body for an error status (%s)', async (name, err) => {
    expect(await run(`items replace-item '{"id__path": "${name}"}'`)).toEqual([1, '', err])
  })

  it('exits 1 when the API cannot be reached', async () => {
    const fake = await servedOpenapi()
    const config = { spec: fake.specUrl, base_url: 'http://127.0.0.1:9' }
    const ws = new Workspace({ '/data': new RAMVFS() })
    ws.registerCli('items', await openapiCli(config), config)
    opened.push({ ws, fake })
    const result = await ws.shell('items list-items')
    expect([result.exitCode, result.stdoutText]).toEqual([1, ''])
    expect(result.stderrText.startsWith('list-items: request failed: ')).toBe(true)
  })

  it('exits 1 for a reply past the cap', async () => {
    const [code, out, err] = await run(`items replace-item '{"id__path": "huge"}'`)
    expect([code, out]).toEqual([1, ''])
    expect(err.startsWith('replace-item: request failed: ')).toBe(true)
  })

  it('adds no newline to a binary answer that reads as UTF-8', async () => {
    const { ws } = await installed()
    const result = await ws.shell(`items replace-item '{"id__path": "octets"}'`)
    expect([result.exitCode, [...result.stdout]]).toEqual([0, [0, 1]])
  })

  it('does not send again a write whose connection drops', async () => {
    const { ws, fake } = await installed()
    const result = await ws.shell(`items replace-item '{"id__path": "drop", "id": "x"}'`)
    expect(result.exitCode).toBe(1)
    expect(fake.requests.map((seen) => seen.path)).toEqual(['/items/drop'])
  })

  it.each([
    ['utf16', UTF16],
    ['utf16le', UTF16.subarray(2)],
    ['decoy', UTF16.subarray(2)],
    ['quoted', UTF16.subarray(2)],
    ['cjk', CJK],
  ])('adds no newline to a text answer that is not UTF-8 (%s)', async (path, body) => {
    const { ws } = await installed()
    const result = await ws.shell(`items replace-item '{"id__path": "${path}"}'`)
    expect([result.exitCode, [...result.stdout]]).toEqual([0, [...body]])
  })

  it('prints a binary answer byte for byte', async () => {
    const { ws } = await installed()
    const result = await ws.shell(`items replace-item '{"id__path": "binary"}'`)
    expect([result.exitCode, [...result.stdout]]).toEqual([0, [...BINARY]])
  })

  it('does not follow a redirect', async () => {
    expect(await run(`items replace-item '{"id__path": "moved"}'`)).toEqual([
      1,
      '',
      'replace-item: HTTP 302: redirect not followed\n',
    ])
  })

  it.each(['slash', 'malformed'])('keeps a query auth key out of stderr (%s)', async (path) => {
    const fake = await servedOpenapi()
    const config = {
      spec: fake.specUrl,
      base_url: fake.url,
      auth: { type: 'query', name: 'api_key', token: SECRET },
    }
    const ws = new Workspace({ '/data': new RAMVFS() })
    ws.registerCli('items', await openapiCli(config), config)
    opened.push({ ws, fake })
    const result = await ws.shell(`items replace-item --id-path ${path}`)
    expect(fake.requests.map((seen) => seen.query)).toEqual([`api_key=${SECRET}`])
    expect([result.exitCode, result.stdoutText]).toEqual([1, ''])
    expect(result.stderrText).not.toContain(SECRET)
  })

  it.each([
    [`items list-items '{nope'`, 'list-items: invalid JSON\n'],
    [`items list-items '[1]'`, 'list-items: JSON must be an object\n'],
    [`items list-items '{}' '{}'`, 'list-items: takes one JSON object\n'],
    [`items list-items '{"nope": 1}'`, "list-items: unknown argument 'nope'\n"],
    ['items replace-item', "replace-item: missing 'id__path'\n"],
    [
      `items list-items '{"X-Trace": "a\\nb"}'`,
      "list-items: 'X-Trace' cannot hold a line break or NUL\n",
    ],
    [`items create-item '{"tags": []}'`, "create-item: missing 'name'\n"],
  ])('exits 2 without a request for %s', async (line, err) => {
    const { ws, fake } = await installed()
    const result = await ws.shell(line)
    expect(fake.requests).toEqual([])
    expect([result.exitCode, result.stderrText]).toEqual([2, err])
  })
})

describe('a flag-mode OpenAPI operation call', () => {
  it.each([
    [`items list-items '{"limit": 2, "X-Trace": "t1"}'`, 'items list-items --limit 2 --x-trace t1'],
    [
      `items create-item '{"name": "pear", "tags": ["a", "b,c"]}'`,
      'items create-item --name pear --tags a --tags b,c',
    ],
    [
      `items replace-item '{"id__path": "a b", "id": "x", "metadata": {"k": "v"}}'`,
      `items replace-item --id-path 'a b' --id x --metadata '{"k": "v"}'`,
    ],
  ])('sends the request the JSON object sends (%s)', async (jsonLine, flagLine) => {
    const byJson = await (await installed()).ws.shell(jsonLine)
    const byFlags = await (await installed(true)).ws.shell(flagLine)
    expect([byFlags.exitCode, byFlags.stderrText]).toEqual([0, ''])
    expect(byFlags.stdoutText).toBe(byJson.stdoutText)
  })

  it.each([
    [
      'items create-item',
      "items create-item: option '--name' is required\n" +
        "Try 'items create-item --help' for more information.\n",
    ],
    [
      'items create-item --nam pear',
      "items create-item: unrecognized option '--nam'\n" +
        "Try 'items create-item --help' for more information.\n",
    ],
    ['items create-item --name pear extra', 'create-item: unrecognized arguments: extra\n'],
    [
      'items list-items --limit 9007199254740993',
      'list-items: --limit: 9007199254740993 is past the largest safe integer\n',
    ],
    [`items replace-item --id-path x --metadata '{'`, 'replace-item: --metadata: invalid JSON\n'],
    [`items replace-item --id-path ''`, "replace-item: 'id__path' cannot be ''\n"],
  ])('exits 2 without a request for %s', async (line, err) => {
    const { ws, fake } = await installed(true)
    const result = await ws.shell(line)
    expect(fake.requests).toEqual([])
    expect([result.exitCode, result.stderrText]).toEqual([2, err])
  })
})

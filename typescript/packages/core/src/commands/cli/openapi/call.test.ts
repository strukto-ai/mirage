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
import { MountMode } from '../../../types.ts'
import { RAMVFS } from '../../../vfs/ram/ram.ts'
import { Workspace } from '../../../workspace/workspace/workspace.ts'
import { openapiCli } from './index.ts'

const opened: { ws: Workspace; fake: FakeAPI }[] = []

async function installed(): Promise<{ ws: Workspace; fake: FakeAPI }> {
  const fake = await servedOpenapi()
  const config = { spec: fake.specUrl, base_url: fake.url }
  const ws = new Workspace({ '/data': [new RAMVFS(), MountMode.WRITE] })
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
    const [code, out, err] = await run('items list-items --limit 2 --x-trace t1')
    expect([code, err]).toEqual([0, ''])
    const seen = JSON.parse(out) as Seen
    expect([seen.method, seen.query, seen.headers]).toEqual(['GET', 'limit=2', { 'x-trace': 't1' }])
    expect(out.endsWith('\n')).toBe(true)
  })

  it('sends a JSON body from the flat object', async () => {
    const [code, out] = await run('items create-item --name pear --tags a --tags b,c')
    const seen = JSON.parse(out) as Seen
    expect(code).toBe(0)
    expect(seen.headers['content-type']?.startsWith('application/json')).toBe(true)
    expect(seen.body).toBe('{"name":"pear","tags":["a","b,c"]}')
  })

  it('sends nullable OpenAPI 3.0 tool bodies and checks bounds', async () => {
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
    const config = { spec: fake.specUrl, base_url: fake.url }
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
  })

  it('sends a form body and an encoded path value', async () => {
    const [code, out] = await run(
      `items replace-item --id-path a/b --id x --metadata '{"plan": "pro"}'`,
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
    expect(await run(`items replace-item --id-path ${name}`)).toEqual([1, '', err])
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
    const [code, out, err] = await run('items replace-item --id-path huge')
    expect([code, out]).toEqual([1, ''])
    expect(err.startsWith('replace-item: request failed: ')).toBe(true)
  })

  it('adds no newline to a binary answer that reads as UTF-8', async () => {
    const { ws } = await installed()
    const result = await ws.shell('items replace-item --id-path octets')
    expect([result.exitCode, [...result.stdout]]).toEqual([0, [0, 1]])
  })

  it('does not send again a write whose connection drops', async () => {
    const { ws, fake } = await installed()
    const result = await ws.shell('items replace-item --id-path drop --id x')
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
    const result = await ws.shell(`items replace-item --id-path ${path}`)
    expect([result.exitCode, [...result.stdout]]).toEqual([0, [...body]])
  })

  it('prints a binary answer byte for byte', async () => {
    const { ws } = await installed()
    const result = await ws.shell('items replace-item --id-path binary')
    expect([result.exitCode, [...result.stdout]]).toEqual([0, [...BINARY]])
  })

  it('does not follow a redirect', async () => {
    expect(await run('items replace-item --id-path moved')).toEqual([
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
})

describe('a flag-mode OpenAPI operation call', () => {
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
    [
      `items list-items --x-trace 'a\nb'`,
      "list-items: 'X-Trace' cannot hold a line break or NUL\n",
    ],
  ])('exits 2 without a request for %s', async (line, err) => {
    const { ws, fake } = await installed()
    const result = await ws.shell(line)
    expect(fake.requests).toEqual([])
    expect([result.exitCode, result.stderrText]).toEqual([2, err])
  })
})

describe('an OpenAPI body or page beyond JSON', () => {
  it('sends a multipart file field from a workspace file', async () => {
    const { ws, fake } = await installed()
    await ws.shell("printf 'hello' > /data/note.txt")
    const result = await ws.shell("items upload --file /data/note.txt --title 'My note'")
    const sent = fake.requests.at(-1)
    if (sent === undefined) throw new Error('no request')
    expect([result.exitCode, result.stderrText]).toEqual([0, ''])
    const type = sent.headers['content-type'] ?? ''
    const boundary = type.split('boundary=')[1] ?? ''
    expect(type.startsWith('multipart/form-data;')).toBe(true)
    expect(sent.body).toBe(
      `--${boundary}\r\n` +
        'Content-Disposition: form-data; name="file"; filename="note.txt"\r\n' +
        'Content-Type: application/octet-stream\r\n\r\nhello\r\n' +
        `--${boundary}\r\n` +
        'Content-Disposition: form-data; name="title"\r\n\r\nMy note\r\n' +
        `--${boundary}--\r\n`,
    )
  })

  it('sends a file part as the type its encoding names, under any field name', async () => {
    const { ws, fake } = await installed()
    await ws.shell("printf 'png' > /data/me.png")
    const result = await ws.shell(
      "items set-avatar --constructor /data/me.png --notes 'a,b' --label abc",
    )
    const sent = fake.requests.at(-1)
    if (sent === undefined) throw new Error('no request')
    expect([result.exitCode, result.stderrText]).toEqual([0, ''])
    const boundary = (sent.headers['content-type'] ?? '').split('boundary=')[1] ?? ''
    expect(sent.body).toBe(
      `--${boundary}\r\n` +
        'Content-Disposition: form-data; name="constructor"; filename="me.png"\r\n' +
        'Content-Type: image/png\r\n\r\npng\r\n' +
        `--${boundary}\r\n` +
        'Content-Disposition: form-data; name="notes"\r\n' +
        'Content-Type: text/csv\r\n\r\na,b\r\n' +
        `--${boundary}\r\n` +
        'Content-Disposition: form-data; name="label"\r\n' +
        'Content-Type: application/json\r\n\r\n"abc"\r\n' +
        `--${boundary}--\r\n`,
    )
  })

  it('exits 2 without a request for a missing file', async () => {
    const { ws, fake } = await installed()
    const result = await ws.shell('items upload --file /data/none.txt')
    expect(fake.requests).toEqual([])
    expect([result.exitCode, result.stderrText]).toEqual([
      2,
      'upload: read /data/none.txt: No such file or directory\n',
    ])
  })

  it('sends a raw body from stdin', async () => {
    const { ws, fake } = await installed()
    const result = await ws.shell("printf 'a\\0b' | items put-blob")
    const sent = fake.requests.at(-1)
    if (sent === undefined) throw new Error('no request')
    const empty = await ws.shell('items put-blob')
    expect(result.exitCode).toBe(0)
    expect([sent.headers['content-type'], sent.body]).toEqual(['application/octet-stream', 'a\0b'])
    expect(empty.exitCode).toBe(0)
    expect((JSON.parse(empty.stdoutText) as Seen).body).toBe('')
  })

  it.each(['', ' --linked 1'])('reads every page one line each%s', async (extra) => {
    const [code, out, err] = await run(`items list-pages --page-all${extra}`)
    expect([code, err]).toEqual([0, ''])
    expect(
      out
        .trimEnd()
        .split('\n')
        .map((line) => (JSON.parse(line) as { data: string[] }).data),
    ).toEqual([['r1', 'r2'], ['r3', 'r4'], ['r5']])
  })

  it.each(['', ' --linked 1'])('sends every page the header params%s', async (extra) => {
    const { ws, fake } = await installed()
    const result = await ws.shell(`items list-pages --page-all --x-tenant acme${extra}`)
    const tenants = fake.requests
      .filter((sent) => sent.path === '/pages')
      .map((sent) => sent.headers['x-tenant'])
    expect([result.exitCode, tenants]).toEqual([0, ['acme', 'acme', 'acme']])
  })

  it('stops once its pages pass the reply cap', async () => {
    const [code, out, err] = await run('items list-pages --page-all --pad 9000000')
    expect([code, err]).toEqual([
      1,
      'list-pages: the pages passed 16777216 bytes; lower --max-pages\n',
    ])
    expect(
      out
        .trimEnd()
        .split('\n')
        .map((line) => (JSON.parse(line) as { data: string[] }).data),
    ).toEqual([
      ['r1', 'r2'],
      ['r3', 'r4'],
    ])
  })

  it.each([
    ['repeat', 0, '{"data":["r1","r2"],"next_cursor":"0"}\n', ''],
    [
      'broken',
      1,
      '{"data":["r1","r2"],"next_cursor":"2"}\n',
      'list-pages: HTTP 503: {"error":"broken"}\n',
    ],
    ['text', 0, 'not json', ''],
  ])('stops at a repeat, a failure or a page not JSON (%s)', async (fault, code, out, err) => {
    expect(await run(`items list-pages --page-all --fault ${fault}`)).toEqual([code, out, err])
  })

  it('stops at a next URL it followed before', async () => {
    const [code, out, err] = await run('items list-pages --page-all --linked 1 --fault repeat')
    expect([code, err]).toEqual([0, ''])
    expect(
      out
        .trimEnd()
        .split('\n')
        .map((line) => (JSON.parse(line) as { served: number }).served),
    ).toEqual([1, 2])
  })

  it.each([
    ['nul', [0x61, 0x00, 0x62]],
    ['latin1', [0x63, 0x61, 0x66, 0xe9]],
  ])('adds no newline to a text answer that is not UTF-8 (%s)', async (path, body) => {
    const { ws } = await installed()
    const result = await ws.shell(`items replace-item --id-path ${path}`)
    expect([result.exitCode, [...result.stdout]]).toEqual([0, body])
  })

  it('stops at --max-pages and reads one page by default', async () => {
    let [code, out] = await run('items list-pages --page-all --max-pages 2')
    expect([code, out.trimEnd().split('\n').length]).toEqual([0, 2])
    ;[code, out] = await run('items list-pages')
    expect([code, (JSON.parse(out) as { next_cursor: string }).next_cursor]).toEqual([0, '2'])
    const [limitCode, , err] = await run('items list-pages --page-all --max-pages 0')
    expect([limitCode, err]).toEqual([2, 'list-pages: --max-pages must be at least 1\n'])
  })

  it("sends an operation's own page_all input rather than page", async () => {
    const fake = await servedOpenapi()
    const config = { spec: fake.specUrl, base_url: fake.url }
    const document = {
      openapi: '3.1.0',
      info: { title: 'Search', version: '1' },
      paths: {
        '/search': {
          get: {
            operationId: 'search',
            summary: 'Search.',
            parameters: [{ name: 'page_all', in: 'query', schema: { type: 'boolean' } }],
          },
        },
      },
    }
    const ws = new Workspace({ '/data': new RAMVFS() })
    ws.registerCli('api', await openapiCli(config, document), config)
    opened.push({ ws, fake })
    const result = await ws.shell('api search --page-all')
    const sent = fake.requests.at(-1)
    expect([result.exitCode, result.stderrText]).toEqual([0, ''])
    expect([sent?.path, sent?.query]).toEqual(['/search', 'page_all=true'])
  })

  it('gives --page-all to a GET only', async () => {
    const [code, , err] = await run('items put-blob --page-all')
    expect(code).toBe(2)
    expect(err).toContain('--page-all')
  })
})

describe('an OpenAPI call with oauth', () => {
  it.each([[[]], [['stale-token']]])(
    'sends the granted token, renewing a refused one (issued first: %j)',
    async (issued: string[]) => {
      const fake = await servedOpenapi()
      fake.issue.push(...issued)
      const config = {
        spec: fake.specUrl,
        base_url: fake.url,
        oauth: {
          client_id: 'fixture-client',
          client_secret: 'fixture-secret',
          token_url: `${fake.url}/oauth/token`,
          scope: 'items',
        },
      }
      const ws = new Workspace({ '/data': new RAMVFS() })
      opened.push({ ws, fake })
      ws.registerCli('items', await openapiCli(config), config)
      const result = await ws.shell('items list-items')
      expect(result.exitCode).toBe(0)
      expect((JSON.parse(result.stdoutText) as Seen).headers.authorization).toBe(
        'Bearer oauth-token',
      )
      expect(fake.grants).toEqual(
        Array.from(
          { length: 1 + issued.length },
          () => 'grant_type=client_credentials&scope=items',
        ),
      )
    },
  )
})

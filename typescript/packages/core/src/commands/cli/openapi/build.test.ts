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
  SPEC,
  TITLE,
  servedOpenapi,
  type FakeAPI,
} from '../../../../tests/fixtures/openapi_server.ts'
import { OpenAPISpecError } from '../../../core/openapi/errors.ts'
import { buildSource } from '../../../core/openapi/spec.ts'
import { buildCli, discoverSource, openapiCli } from './index.ts'

const opened: FakeAPI[] = []

afterEach(async () => {
  for (const fake of opened.splice(0)) await fake.close()
})

async function refusal(run: () => Promise<unknown>): Promise<string> {
  try {
    await run()
  } catch (error) {
    expect(error).toBeInstanceOf(OpenAPISpecError)
    return (error as Error).message
  }
  throw new Error('not refused')
}

describe('buildCli', () => {
  it('makes each operation a leaf taking its options', () => {
    const cli = buildCli(buildSource(SPEC))
    expect(cli.spec.name).toBe('openapi')
    expect(cli.spec.description).toBe(TITLE)
    const leaves = new Map(cli.spec.subcommands.map((leaf) => [leaf.name, leaf]))
    expect([...leaves.keys()]).toEqual([
      'list-items',
      'create-item',
      'replace-item',
      'upload',
      'set-avatar',
      'put-blob',
      'list-pages',
    ])
    expect(leaves.get('create-item')?.description).toBe('Create an item.')
    expect(
      [...leaves.values()].every((leaf) =>
        leaf.arguments.every((argument) => argument.names[0]?.startsWith('--') === true),
      ),
    ).toBe(true)
    expect(cli.spec.epilog).toBe(
      'Each subcommand takes its arguments as flags; its --help lists them.',
    )
  })

  it('makes only a reading method not a write', () => {
    const cli = buildCli(buildSource(SPEC))
    expect(
      Object.fromEntries(Object.entries(cli.handlers).map(([name, h]) => [name, h.write])),
    ).toEqual({
      'list-items': false,
      'create-item': true,
      'replace-item': true,
      upload: true,
      'set-avatar': true,
      'put-blob': true,
      'list-pages': false,
    })
  })

  it('names an operation whose command another took by its method and path', () => {
    const spec = structuredClone(SPEC)
    spec.paths['/items'].get.operationId = 'create_item'
    const names = buildCli(buildSource(spec)).spec.subcommands.map((leaf) => leaf.name)
    expect(names.slice(0, 2)).toEqual(['create-item', 'post-items'])
  })

  it('takes a nullable file list option again for each file', () => {
    const files = { type: 'array', nullable: true, items: { type: 'string', format: 'binary' } }
    const paths = {
      '/mail': {
        post: {
          operationId: 'send',
          description: 's',
          requestBody: {
            content: {
              'multipart/form-data': {
                schema: { type: 'object', properties: { attachments: files } },
              },
            },
          },
        },
      },
    }
    const leaf = buildCli(buildSource({ openapi: '3.0.0', paths })).spec.subcommands[0]
    expect(leaf?.arguments.map((a) => [a.names, a.action])).toEqual([[['--attachments'], 'append']])
  })

  it('still takes a nullable 3.1 file as a file', () => {
    const one = { type: ['string', 'null'], format: 'binary' }
    const many = { type: ['array', 'null'], items: one }
    const paths = {
      '/mail': {
        post: {
          operationId: 'send',
          description: 's',
          requestBody: {
            content: {
              'multipart/form-data': { schema: { type: 'object', properties: { one, many } } },
            },
          },
        },
      },
    }
    const leaf = buildCli(buildSource({ openapi: '3.1.0', paths })).spec.subcommands[0]
    expect(leaf?.arguments.map((a) => [a.names, a.type, a.action])).toEqual([
      [['--one'], 'path', 'store'],
      [['--many'], 'path', 'append'],
    ])
  })

  it('refuses to build an input with no option name', async () => {
    const paths = {
      '/search': {
        get: {
          operationId: 'searchItems',
          description: 's',
          parameters: [{ name: 'help', in: 'query', schema: { type: 'string' } }],
        },
      },
    }
    expect(
      await refusal(() => Promise.resolve(buildCli(buildSource({ openapi: '3.0.0', paths })))),
    ).toBe("operation 'search-items': property 'help' has no option name of its own")
  })

  it('numbers operations whose method and path read the same', () => {
    const paths = Object.fromEntries(
      ['/a-b', '/a/b', '/a_b'].map((p) => [p, { get: { description: 's' } }]),
    )
    const { subcommands } = buildCli(buildSource({ openapi: '3.0.0', paths })).spec
    expect(subcommands.map((leaf) => leaf.name)).toEqual(['get-a-b', 'get-a-b-2', 'get-a-b-3'])
  })
})

describe('discoverSource', () => {
  it('preserves non-flag inputs for structured calls', async () => {
    const spec = structuredClone(SPEC)
    const param = spec.paths['/items'].get.parameters[0]
    if (param === undefined) throw new Error('missing parameter')
    param.name = 'help'
    const config = {
      spec: './items.yaml',
      base_url: 'https://example.org',
      operations: ['listItems'],
    }
    const source = await discoverSource(config, spec, undefined, false)
    expect(source.operations.map((op) => op.name)).toEqual(['list-items'])
    expect(source.operations[0]?.bindings[0]?.key).toBe('help')
    await expect(discoverSource(config, spec)).rejects.toThrow('no option name')
  })

  it('keeps the discovered source when building the CLI', async () => {
    const source = await discoverSource(
      { spec: './items.yaml', base_url: 'https://example.org' },
      SPEC,
    )
    expect(buildCli(source).source).toBe(source)
  })
})

describe('openapiCli', () => {
  it('reads the spec from its URL', async () => {
    const fake = await servedOpenapi()
    opened.push(fake)
    const cli = await openapiCli({ spec: fake.specUrl, base_url: fake.url, tags: null })
    if (cli.source === null || !('operations' in cli.source)) throw new Error('missing source')
    expect(cli.source.operations.map((op) => op.name)).toEqual([
      'list-items',
      'create-item',
      'replace-item',
      'upload',
      'set-avatar',
      'put-blob',
      'list-pages',
    ])
  })

  it.each([
    [{}, null],
    [
      { unsupported: 'refuse' },
      'operations that cannot become commands: trace-health (TRACE method)',
    ],
  ])('passes base_url and unsupported (%j)', async (unsupported, message) => {
    const url = 'https://api.open-meteo.com/v1'
    const get = { operationId: 'getForecast', description: 's', servers: [{ url }] }
    const config = { spec: './m.json', base_url: url, ...unsupported }
    const document = { openapi: '3.0.0', paths: { '/forecast': { get }, '/health': { trace: {} } } }
    if (message === null) {
      const cli = await openapiCli(config, document)
      expect(cli.spec.subcommands.map((leaf) => leaf.name)).toEqual(['get-forecast'])
      return
    }
    expect(await refusal(() => openapiCli(config, document))).toBe(message)
  })

  it.each([
    [{}, ['Api-Version', 'key', 'X-Api-Key', 'q']],
    [{ headers: { 'api-version': '2026-01-01' } }, ['key', 'X-Api-Key', 'q']],
    [{ auth: { type: 'header', name: 'x-api-key', token: 't' } }, ['Api-Version', 'key', 'q']],
    [{ auth: { type: 'query', name: 'key', token: 't' } }, ['Api-Version', 'X-Api-Key', 'q']],
  ])('asks for no header or query value every call carries (%j)', async (sends, keys) => {
    const required = { required: true, schema: { type: 'string' } }
    const parameters = [
      { name: 'Api-Version', in: 'header', ...required },
      { name: 'key', in: 'query', ...required },
      { name: 'X-Api-Key', in: 'header', ...required },
      { name: 'q', in: 'query', ...required },
    ]
    const document = { openapi: '3.1.0', paths: { '/x': { get: { parameters } } } }
    const config = { spec: './x.json', base_url: 'https://api.example.org', ...sends }
    const [op] = (await discoverSource(config, document)).operations
    expect(Object.keys(op?.inputSchema.properties ?? {})).toEqual(keys)
    expect(op?.inputSchema.required).toEqual(keys)
  })

  it.each([
    [{}, ['list-items']],
    [
      { unsupported: 'refuse' },
      "operations that cannot become commands: search-items (property 'help' has no option name of its own)",
    ],
  ])('takes an input with no option name as unsupported (%j)', async (setting, outcome) => {
    const helpQuery = { name: 'help', in: 'query', schema: { type: 'string' } }
    const document = {
      openapi: '3.0.0',
      paths: {
        '/items': { get: { operationId: 'listItems', description: 'l' } },
        '/search': {
          get: { operationId: 'searchItems', description: 's', parameters: [helpQuery] },
        },
      },
    }
    const config = { spec: './m.json', base_url: 'http://x', ...setting }
    if (Array.isArray(outcome)) {
      const cli = await openapiCli(config, document)
      expect(cli.spec.subcommands.map((leaf) => leaf.name)).toEqual(outcome)
      return
    }
    expect(await refusal(() => openapiCli(config, document))).toBe(outcome)
  })

  it('uses a given document as is', async () => {
    const cli = await openapiCli(
      { spec: './items.yaml', base_url: 'http://x', operations: ['listItems'] },
      SPEC,
    )
    expect(cli.spec.subcommands.map((leaf) => leaf.name)).toEqual(['list-items'])
  })

  it('refuses a path without its document', async () => {
    expect(await refusal(() => openapiCli({ spec: './items.yaml', base_url: 'http://x' }))).toBe(
      "spec './items.yaml' is not an http(s) URL; pass the parsed document",
    )
  })

  it('refuses a spec that cannot be fetched', async () => {
    const fake = await servedOpenapi()
    opened.push(fake)
    const message = await refusal(() =>
      openapiCli({ spec: `${fake.url}/gone/missing`, base_url: fake.url }),
    )
    expect(message).toBe('cannot read the spec: HTTP 404: {"error":"no such item"}')
  })

  it('refuses a spec past the cap', async () => {
    const fake = await servedOpenapi()
    opened.push(fake)
    const message = await refusal(() =>
      openapiCli({ spec: `${fake.url}/items/huge`, base_url: fake.url }),
    )
    expect(message).toBe('cannot read the spec: response too large')
  })

  it('cuts a large schema in help', () => {
    const spec = structuredClone(SPEC)
    const form =
      spec.paths['/items/{id}'].put.requestBody.content['application/x-www-form-urlencoded']
    ;(form.schema.properties.metadata as Record<string, unknown>).properties = {
      note: { type: 'string', description: 'n'.repeat(20000) },
    }
    const leaf = buildCli(buildSource(spec)).spec.subcommands.find((l) => l.name === 'replace-item')
    expect(leaf?.epilog?.includes('JSON options (schema, cut at 16384 of ')).toBe(true)
    expect((leaf?.epilog?.length ?? 0) < 16384 + 200).toBe(true)
  })
})

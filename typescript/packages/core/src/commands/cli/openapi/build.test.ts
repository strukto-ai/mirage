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
import { inputsNote } from '../source.ts'
import { buildCli, openapiCli } from './index.ts'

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
  it('makes each operation a leaf with its schema', () => {
    const cli = buildCli(buildSource(SPEC))
    expect(cli.spec.name).toBe('openapi')
    expect(cli.spec.description).toBe(TITLE)
    const leaves = new Map(cli.spec.subcommands.map((leaf) => [leaf.name, leaf]))
    expect([...leaves.keys()]).toEqual(['list-items', 'create-item', 'replace-item'])
    expect(leaves.get('create-item')?.description).toBe('Create an item.')
    expect(
      leaves.get('create-item')?.epilog?.startsWith('Stores it.\n\nJSON arguments (schema):\n'),
    ).toBe(true)
    expect(leaves.get('list-items')?.arguments[0]?.help).toBe(
      "the operation's arguments as one object",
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
    })
  })

  it('refuses two operations that become one command', async () => {
    const spec = structuredClone(SPEC)
    spec.paths['/items'].get.operationId = 'create_item'
    expect(await refusal(() => Promise.resolve(buildCli(buildSource(spec))))).toBe(
      "operations 'create_item' and 'createItem' both become 'create-item'",
    )
  })

  it('names operations without an id by method and path', async () => {
    const paths = Object.fromEntries(
      ['/a-b', '/a/b'].map((p) => [p, { get: { description: 's' } }]),
    )
    expect(
      await refusal(() => Promise.resolve(buildCli(buildSource({ openapi: '3.0.0', paths })))),
    ).toBe("operations 'GET /a-b' and 'GET /a/b' both become 'get-a-b'")
  })
})

describe('skipped operations', () => {
  it.each([
    [[], null],
    [
      [
        ['post-a-very-long-name', 'names its own servers'],
        ['get-health', 'no description'],
      ],
      'not installed:\n' +
        '  post-a-very-long-name  names its own servers\n' +
        '  get-health             no description',
    ],
    [
      [
        ...Array.from({ length: 20 }, (_, i) => [`op-${String(i + 1).padStart(2, '0')}`, 'r']),
        ['op-21-is-the-longest-name', 'r'],
      ],
      'not installed:\n' +
        Array.from({ length: 20 }, (_, i) => `  op-${String(i + 1).padStart(2, '0')}  r\n`).join(
          '',
        ) +
        '  and 1 more',
    ],
  ] as [[string, string][], string | null][])(
    'lists them after the commands (%#)',
    (skipped, epilog) => {
      const cli = buildCli({ ...buildSource(SPEC), skipped })
      // The table follows the line on how subcommands take their arguments.
      expect(cli.spec.epilog).toBe(
        [inputsNote(false), epilog].filter((p) => p !== null).join('\n\n'),
      )
    },
  )

  it('builds a source frozen before skipped existed', () => {
    const { title, operations } = buildSource(SPEC)
    expect(buildCli({ title, operations }).spec.epilog).toBe(inputsNote(false))
  })

  it.each([
    [
      { '/extra': { get: { operationId: 'create-item' } } },
      "operations 'createItem' and 'create-item' both become 'create-item'",
    ],
    [{ '/x1': { get: { operationId: 'get-x' } }, '/x2': { get: { operationId: 'get-x' } } }, null],
  ])('refuses a skipped name that meets a command (%#)', async (extra, message) => {
    const spec = structuredClone(SPEC) as { paths: Record<string, unknown> }
    Object.assign(spec.paths, extra)
    if (message === null) {
      expect(buildCli(buildSource(spec)).spec.subcommands.length).toBeGreaterThan(0)
      return
    }
    expect(await refusal(() => Promise.resolve(buildCli(buildSource(spec))))).toBe(message)
  })
})

describe('openapiCli', () => {
  it('reads the spec from its URL', async () => {
    const fake = await servedOpenapi()
    opened.push(fake)
    const cli = await openapiCli({ spec: fake.specUrl, base_url: fake.url, tags: null })
    expect(cli.openapi?.operations.map((op) => op.name)).toEqual([
      'list-items',
      'create-item',
      'replace-item',
    ])
  })

  it('passes base_url to the servers check', async () => {
    const url = 'https://api.open-meteo.com/v1'
    const get = { operationId: 'getForecast', description: 's', servers: [{ url }] }
    const cli = await openapiCli(
      { spec: './m.json', base_url: url },
      { openapi: '3.0.0', paths: { '/forecast': { get } } },
    )
    expect(cli.spec.subcommands.map((leaf) => leaf.name)).toEqual(['get-forecast'])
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
    expect(message.startsWith('cannot read the spec: HTTP 404')).toBe(true)
  })

  it('refuses a spec past the cap', async () => {
    const fake = await servedOpenapi()
    opened.push(fake)
    const message = await refusal(() =>
      openapiCli({ spec: `${fake.url}/items/huge`, base_url: fake.url }),
    )
    expect(message.startsWith('cannot read the spec: ')).toBe(true)
  })

  it('cuts a large schema in help', () => {
    const spec = structuredClone(SPEC)
    const schema = spec.paths['/items'].post.requestBody.content['application/json'].schema
    ;(schema.properties as Record<string, unknown>).name = {
      type: 'string',
      description: 'n'.repeat(20000),
    }
    const leaf = buildCli(buildSource(spec)).spec.subcommands.find((l) => l.name === 'create-item')
    expect(leaf?.epilog?.includes('JSON arguments (schema, cut at 16384 of ')).toBe(true)
    expect((leaf?.epilog?.length ?? 0) < 16384 + 200).toBe(true)
  })
})

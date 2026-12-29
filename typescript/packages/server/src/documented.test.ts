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

import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import '@struktoai/mirage-core/clis/gh'
import type { JsonObject } from '@struktoai/mirage-core/types'
import { ToolRegistry } from '@struktoai/mirage-core/workspace/tools/registry'
import type { ToolInstall } from '@struktoai/mirage-core/workspace/tools/types'
import { CONFIG_SCHEMAS } from '@struktoai/mirage-node/vfs/registry'
import { documentedConfig } from './documented.ts'

const POINTER = { from: 'env', ref: '', key: 'HOME' }
const SCRIPT = { source: 'x = 1', language: 'python', module: false }
const SDL = 'type Query { a: Int }'
const APP = { private_key: 'k', installation_id: 2 }

function shown(
  config: JsonObject,
  installed?: ReadonlyMap<string, ToolInstall>,
): Promise<JsonObject> {
  return documentedConfig(config, { vfsSchemas: CONFIG_SCHEMAS }, installed)
}

function mount(prefix: string, block: JsonObject = {}): JsonObject {
  return { mounts: { [prefix]: { vfs: 'ram', ...block } } }
}

function configured(vfs: string, config: JsonObject): JsonObject {
  return mount('/a', { vfs, config })
}

function tool(source: JsonObject, config: JsonObject): JsonObject {
  return { tools: { t: { source, config } } }
}

function machine(entry: JsonObject): JsonObject {
  return { machines: { m: { provider: 'docker', ...entry } } }
}

function program(config: JsonObject): JsonObject {
  return { script: SCRIPT, runtime: { name: 'pyodide', config }, env: { A: POINTER } }
}

it.each<[JsonObject, JsonObject]>([
  [mount('data'), mount('/data')],
  [mount('//a/b/'), mount('/a/b')],
  [mount(''), mount('/')],
  [
    { mounts: { 'tmp/': '@gpu' } },
    { mounts: { '/tmp': { vfs: 'machine', config: { root: '/tmp', machines: ['gpu'] } } } },
  ],
  [mount('/a', { mode: 'r' }), mount('/a', { mode: 'read' })],
  [mount('/a', { mode: 'RW' }), mount('/a', { mode: 'write' })],
  [mount('/a', { mode: 'Exec' }), mount('/a', { mode: 'exec' })],
  [
    mount('/a', { read: 'BOUNDED', ttl: 5, write: 'CONDITIONAL' }),
    mount('/a', { read: 'bounded', ttl: 5, write: 'conditional' }),
  ],
  [
    { mode: 'RWX', read: 'Fresh', write: 'Conditional' },
    { mode: 'exec', read: 'fresh', write: 'conditional' },
  ],
  [
    configured('s3', { bucket: 'b', endpoint: 'http://h', forcePathStyle: true, profile: 'p' }),
    configured('s3', { bucket: 'b', endpoint_url: 'http://h', path_style: true, aws_profile: 'p' }),
  ],
  [configured('box', { developer_token: 't' }), configured('box', { access_token: 't' })],
  [
    configured('redis', { url: 'redis://h', keyPrefix: 'k' }),
    configured('redis', { url: 'redis://h', key_prefix: 'k' }),
  ],
  [
    tool({ cli: 'gh' }, { baseUrl: 'https://h', app: { ...APP, appId: '1' } }),
    tool({ cli: 'gh' }, { base_url: 'https://h', app: { ...APP, app_id: '1' } }),
  ],
  [
    tool({ graphql: 'query Q { a }' }, { baseUrl: 'https://h', schemaSdl: SDL }),
    tool({ graphql: 'query Q { a }' }, { base_url: 'https://h', schema_sdl: SDL }),
  ],
  [
    tool({ openapi: 'https://h/api.json' }, { baseUrl: 'https://h' }),
    tool({ openapi: 'https://h/api.json' }, { base_url: 'https://h' }),
  ],
  [tool({ cli: 'office' }, {}), tool({ cli: 'officecli' }, {})],
  [
    machine({ mountType: 'ssh', readAhead: '1M', env: { camelCase: 'x' } }),
    machine({ mount_type: 'ssh', read_ahead: '1M', env: { camelCase: 'x' } }),
  ],
  [machine({ sandbox: { maxMemory: '1G' } }), machine({ sandbox: { max_memory: '1G' } })],
  [
    { secrets: { aws: { source: 'aws-sm', config: { region: 'r', awsProfile: 'p' } } } },
    { secrets: { aws: { source: 'aws-sm', config: { region: 'r', aws_profile: 'p' } } } },
  ],
  [
    { route_policy: program({ autoLoadFromImports: true }) },
    { route_policy: program({ auto_load_from_imports: true }) },
  ],
  [{ processes: 'workspace' }, { processes: { list: 'workspace', kill: 'workspace' } }],
  [
    {
      profiles: {
        p: {
          mounts: { 'a/': 'rw' },
          policy: { pre_command: [program({ autoLoadFromImports: true })] },
        },
      },
    },
    {
      profiles: {
        p: {
          mounts: { '/a': { mode: 'write' } },
          policy: { pre_command: [program({ auto_load_from_imports: true })] },
        },
      },
    },
  ],
])('a config shows as the docs write it: %j', async (written, documented) => {
  const before = structuredClone(written)
  expect(await shown(written)).toEqual(documented)
  expect(await shown(documented)).toEqual(documented)
  expect(written).toEqual(before)
})

it.each<JsonObject>([
  { network: false, max_memory: '1G', env: { A: POINTER, camelCase: 'x' } },
  { mounts: 'x', tools: { t: 'x' }, machines: { m: 'x' }, secrets: { s: 'x' } },
  tool({ mcp: 'https://h/mcp' }, { auth: { type: 'bearer', token: 't' } }),
  tool({ script: 'x.py' }, { teamId: 'T', team_name: 'n' }),
  tool({ cli: './x.mjs:TREE' }, { teamId: 'T' }),
  { secrets: { own: { source: 'mine', config: { apiKey: 'k' } } } },
])('a config with one way to write it shows as written: %j', async (config) => {
  expect(await shown(config)).toEqual(config)
})

it('a setting under two of its names is refused', async () => {
  const said = "'endpoint_url' and 'endpoint' name the same setting"
  const s3 = { bucket: 'b', endpoint_url: 'http://a', endpoint: 'http://b' }
  await expect(shown(configured('s3', s3))).rejects.toThrow(said)
  await expect(shown(machine({ mount_type: 'own', mountType: 'ssh' }))).rejects.toThrow(
    "'mount_type' and 'mountType' name the same setting",
  )
})

it('two mounts at one prefix are refused', async () => {
  const mounts = { '/data': { vfs: 'ram' }, 'data/': { vfs: 'disk' } }
  await expect(shown({ mounts })).rejects.toThrow('duplicate mount prefix: /data/')
})

it('a VFS named as code is not run', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mirage-documented-'))
  try {
    const ran = join(dir, 'ran')
    const file = join(dir, 'wiki.mjs')
    writeFileSync(
      file,
      `import { writeFileSync } from 'node:fs'\nwriteFileSync(${JSON.stringify(ran)}, '')\nexport class Wiki {}\n`,
    )
    const config = configured(`${file}:Wiki`, { teamId: 'T', team_name: 'n' })
    expect(await shown(config)).toEqual(config)
    expect(existsSync(ran)).toBe(false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it("an installed tool's settings show under its own names, whatever source is written", async () => {
  const tools = new ToolRegistry()
  tools.installEntries({ t: { spec: 'gh', config: { token: 'k' } } })
  const source = { script: 'x.py' }
  const written = tool(source, { token: 'k', baseUrl: 'https://h' })
  const documented = tool(source, { token: 'k', base_url: 'https://h' })
  const installed = tools.registrations()
  expect(await shown(written, installed)).toEqual(documented)
  const bare = { tools: { t: { config: { baseUrl: 'https://h' } } } }
  expect(await shown(bare, installed)).toEqual({
    tools: { t: { config: { base_url: 'https://h' } } },
  })
})

it.each([
  ['an OpenAPI', { operations: [] }],
  ['a GraphQL', { document: 'query Q { a }' }],
])("%s tool's override shows under its own names", async (_kind, source) => {
  const installed = new Map([['t', { name: 't', source } as unknown as ToolInstall]])
  expect(await shown({ tools: { t: { config: { baseUrl: 'https://h' } } } }, installed)).toEqual({
    tools: { t: { config: { base_url: 'https://h' } } },
  })
})

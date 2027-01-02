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

import { OneDriveConfig } from '@struktoai/mirage-core/core/onedrive/client'
import type { TokenManager } from '@struktoai/mirage-core/core/google/client'
import { tokenUrl } from '@struktoai/mirage-core/core/google/client'
import { VFSName } from '@struktoai/mirage-core/types'
import { UnknownVFSError } from '@struktoai/mirage-core/vfs/errors'
import { RAMVFS } from '@struktoai/mirage-core/vfs/ram/ram'
import { OneDriveVFS } from '@struktoai/mirage-core/vfs/onedrive/onedrive'
import { parseConfigWithSchema, vfsStateRequiresOverride } from '@struktoai/mirage-core/vfs/secrets'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'
import { buildVfs, CONFIG_SCHEMAS, knownVfsNames, registerVfs } from './registry.ts'
import type { ConditionSupport } from '@struktoai/mirage-core/cache/types'
import { S3Config, type S3VFS } from '@struktoai/mirage-core/vfs/direct/s3'
import { compareCodePoints } from '@struktoai/mirage-core/stdlib/str'

// Custom registrations need no VFSName.
const BUILTIN_VFS_NAMES = knownVfsNames()

describe('node VFS registry', () => {
  // The Google VFS used to redeclare core's GoogleConfig
  // without apiBase and hand-pick TokenManager fields, so a mount pointed
  // at a fake server still refreshed its token at Google's real endpoint.
  it('threads api_base into every google VFS token manager', async () => {
    const base = 'http://127.0.0.1:9999'
    for (const name of ['gdrive', 'gmail']) {
      const vfs = await buildVfs(name, {
        client_id: 'id',
        client_secret: 'secret',
        refresh_token: 'refresh',
        api_base: base,
      })
      const { client } = vfs as unknown as { client: { tokenManager: TokenManager } }
      expect(tokenUrl(client.tokenManager.config), name).toBe(`${base}/token`)
    }
  })

  it('builds Microsoft Graph mounts from snake_case config', async () => {
    const oneDrive = await buildVfs('onedrive', {
      access_token: 'token',
      drive_id: 'drive',
    })
    const sharePoint = await buildVfs('sharepoint', { access_token: 'token' })

    expect(oneDrive.name).toBe('onedrive')
    expect(sharePoint.name).toBe('sharepoint')
  })

  // The factories used to double-cast an unvalidated blob, so a bad config
  // only failed later at the first API call.
  it('validates Microsoft Graph config instead of casting it through', async () => {
    await expect(buildVfs('onedrive', { drive_id: 'drive' })).rejects.toThrow()
    await expect(buildVfs('sharepoint', { access_token: 7 })).rejects.toThrow()
  })

  // Every normalizer is `parseConfigWithSchema` now, so a wrong-typed mount
  // config is refused at the config loader the way pydantic refuses it on the python
  // side, and the refusal names the field and the code the way
  // `build_vfs` does -- never the value it refused.
  it('refuses a wrong-typed config for every backend, naming field and code', async () => {
    await expect(buildVfs('s3', { bucket: 123 })).rejects.toThrow(/^s3: bucket: invalid_type$/)
    await expect(buildVfs('nextcloud', { url: 'https://h/dav/', username: 7 })).rejects.toThrow(
      /^nextcloud: username: invalid_type$/,
    )
    await expect(buildVfs('airtable', { token: [] })).rejects.toThrow(
      /^airtable: token: invalid_type$/,
    )
    await expect(
      buildVfs('gridfs', { uri: 'mongodb://localhost', database: 'db', keep_revisions: 'many' }),
    ).rejects.toThrow(/^gridfs: keepRevisions: invalid_type$/)
    // A Google mount naming no credential is refused here, not on its first
    // read; the model-level check reports as `config`, as python's does.
    await expect(buildVfs('gdrive', { api_base: 'http://127.0.0.1:1' })).rejects.toThrow(
      /^gdrive: config: custom$/,
    )
  })

  // A typo in the configured bases must never expand access.
  it('refuses an unknown config key under the spelling it was written in', async () => {
    await expect(buildVfs('airtable', { token: 'k', base_idz: ['x'] })).rejects.toThrow(
      /^airtable: base_idz: unrecognized_keys$/,
    )
    await expect(buildVfs('s3', { bucket: 'b', one: 1, two: 2 })).rejects.toThrow(
      /^s3: one: unrecognized_keys; two: unrecognized_keys$/,
    )
    // A strict schema refuses in parse too, but after the renames: it would
    // name `pageSizee`.
    await expect(buildVfs('wandb', { entities: ['lab'], page_sizee: 1 })).rejects.toThrow(
      /^wandb: page_sizee: unrecognized_keys$/,
    )
  })

  it('knows a key under the name its rename writes it to', async () => {
    const vfs = await buildVfs('s3', {
      bucket: 'b',
      endpoint_url: 'http://127.0.0.1:1',
      aws_profile: 'p',
      timeout: 3,
    })
    expect(vfs.name).toBe('s3')
    await expect(
      buildVfs('s3', { bucket: 'b', endpoint_urll: 'http://127.0.0.1:1' }),
    ).rejects.toThrow(/^s3: endpoint_urll: unrecognized_keys$/)
  })

  // These three take their options without a schema, and python builds them
  // from constructor keywords, which refuse a key their class does not take.
  it('refuses an unknown key on the backends with no schema', async () => {
    await expect(buildVfs('ram', { root: '/tmp' })).rejects.toThrow(
      /^ram: root: unrecognized_keys$/,
    )
    await expect(buildVfs('disk', { root: '/tmp', roots: '/x' })).rejects.toThrow(
      /^disk: roots: unrecognized_keys$/,
    )
    await expect(buildVfs('redis', { keyprefix: 'a' })).rejects.toThrow(
      /^redis: keyprefix: unrecognized_keys$/,
    )
  })

  it('serves a pre-minted Google access token without the refresh grant', async () => {
    const vfs = await buildVfs('gdrive', { access_token: 'sa-token' })
    const { client } = vfs as unknown as { client: { tokenManager: TokenManager } }
    expect(await client.tokenManager.getToken()).toBe('sa-token')
  })

  // The python wire spelling of every field reaches the VFS and the
  // credentials among them redact out of snapshot state.
  it('keeps every declared field through the config loader and redacts the secrets', async () => {
    const nextcloud = await buildVfs('nextcloud', {
      url: 'https://h/dav/',
      username: 'u',
      password: 'pw',
    })
    expect(await nextcloud.getState()).toMatchObject({
      type: 'nextcloud',
      config: { url: 'https://h/dav/', username: 'u', password: '<REDACTED>' },
    })
    const notion = await buildVfs('notion', { api_key: 'k', api_version: '2025-09-03' })
    expect((await notion.getState()).config).toMatchObject({ apiVersion: '2025-09-03' })
    const oci = await buildVfs('oci', {
      bucket: 'b',
      namespace: 'ns',
      region: 'us-ashburn-1',
      path_style: false,
    })
    const { aliasConfig } = oci as unknown as { aliasConfig: { forcePathStyle?: boolean } }
    expect(aliasConfig.forcePathStyle).toBe(false)
  })

  // getState() used to hand-write the redacted literal, so a field added to
  // the config later would silently leak or vanish from snapshot state. It is
  // schema-driven now, so the config shape is the single source of truth.
  it('redacts Graph secrets in state and keeps every other field', () => {
    const oneDrive = new OneDriveVFS(
      parseConfigWithSchema(OneDriveConfig, {
        access_token: 'token',
        drive_id: 'drive',
        key_prefix: 'sub',
      }),
    )

    expect(oneDrive.getState()).toEqual({
      type: 'onedrive',
      config: { accessToken: '<REDACTED>', driveId: 'drive', keyPrefix: 'sub' },
    })
    expect(vfsStateRequiresOverride(oneDrive.getState())).toBe(true)
  })

  it('builds GridFS and accepts snake_case keep_revisions', async () => {
    const r = (await buildVfs('gridfs', {
      uri: 'mongodb://localhost',
      database: 'db',
      keep_revisions: 5,
    })) as unknown as { name: string; config: { keepRevisions: number } }
    expect(r.name).toBe('gridfs')
    expect(r.config.keepRevisions).toBe(5)
  })

  it('builds Notion with api key', async () => {
    const r = await buildVfs('notion', { api_key: 'secret' })
    expect(r.name).toBe('notion')
  })

  it('builds RAM with no config', async () => {
    const r = await buildVfs('ram', {})
    expect(r.name).toBe('ram')
  })

  it('builds Disk with root', async () => {
    const r = await buildVfs('disk', { root: '/tmp' })
    expect(r.name).toBe('disk')
  })

  it('builds S3 with bucket', async () => {
    const r = await buildVfs('s3', {
      bucket: 'test-bucket',
      region: 'us-east-1',
    })
    expect(r.name).toBe('s3')
  })

  it.each(['nope', 'constructor', 'toString', '__proto__'])(
    'rejects unregistered %s',
    async (name) => {
      const unknown = buildVfs(name)
      await expect(unknown).rejects.toThrow(UnknownVFSError)
      await expect(unknown).rejects.toThrow(/unknown VFS .*known: /)
    },
  )

  it('allows a plugin to replace its own factory but never a builtin', async () => {
    const first = new RAMVFS()
    const second = new RAMVFS()
    const name = 'valueOf'
    registerVfs(name, () => Promise.resolve(first))
    expect(await buildVfs(name)).toBe(first)
    registerVfs(name, () => Promise.resolve(second))
    expect(await buildVfs(name)).toBe(second)
    expect(knownVfsNames().filter((key) => key === name)).toEqual([name])
    expect(() => {
      registerVfs('ram', () => Promise.resolve(first))
    }).toThrow('shadows a builtin')
  })

  it('S3: accepts Python YAML snake_case keys', async () => {
    const { config } = (await buildVfs('s3', {
      bucket: 'b',
      region: 'us-east-1',
      aws_access_key_id: 'AKIA',
      aws_secret_access_key: 'SECRET',
      aws_session_token: 'SESS',
      aws_profile: 'prod',
      endpoint_url: 'https://example.com',
      path_style: true,
      timeout: 30,
      proxy: 'http://proxy.example',
    })) as unknown as { config: Record<string, unknown> }
    expect(config).toMatchObject({
      bucket: 'b',
      region: 'us-east-1',
      accessKeyId: 'AKIA',
      secretAccessKey: 'SECRET',
      sessionToken: 'SESS',
      profile: 'prod',
      endpoint: 'https://example.com',
      forcePathStyle: true,
      timeout: 30,
      proxy: 'http://proxy.example',
    })
  })

  it('S3: accepts already-camelCase keys (TS-idiomatic)', async () => {
    const { config } = (await buildVfs('s3', {
      bucket: 'b',
      accessKeyId: 'AKIA',
      secretAccessKey: 'SECRET',
      forcePathStyle: false,
    })) as unknown as { config: Record<string, unknown> }
    expect(config).toMatchObject({
      bucket: 'b',
      accessKeyId: 'AKIA',
      secretAccessKey: 'SECRET',
      forcePathStyle: false,
    })
  })

  it('Redis: snake_case key_prefix → keyPrefix', async () => {
    const r = await buildVfs('redis', {
      url: 'redis://localhost:6379/0',
      key_prefix: 'mirage:test:',
    })
    expect(r.name).toBe('redis')
  })

  it('Nextcloud: accepts Python YAML snake_case keys', async () => {
    const vfs = await buildVfs('nextcloud', {
      url: 'https://cloud.example/remote.php/dav/files/alice/',
      username: 'alice',
      password: 'secret',
      verify_ssl: false,
    })
    expect(vfs.name).toBe('nextcloud')
    const { config } = vfs as unknown as {
      config: { username?: string; verifySsl?: boolean }
    }
    expect(config).toMatchObject({ username: 'alice', verifySsl: false })
  })

  it('S3Config parses standalone', () => {
    expect(
      parseConfigWithSchema(S3Config, {
        bucket: 'b',
        aws_access_key_id: 'A',
        endpoint_url: 'https://x',
        timeout: 5,
        proxy: 'p',
      }),
    ).toEqual({
      bucket: 'b',
      accessKeyId: 'A',
      endpoint: 'https://x',
      timeout: 5,
      proxy: 'p',
    })
  })
})

describe('hf VFS in registry', () => {
  it('lists only the bucket and dataset mounts', () => {
    expect(
      knownVfsNames()
        .filter((name) => name.startsWith('hf_'))
        .sort(),
    ).toEqual(['hf_buckets', 'hf_datasets'])
  })

  it('builds hf_datasets from Python YAML snake_case keys', async () => {
    const r = await buildVfs('hf_datasets', {
      repo_id: 'ns/dataset',
      token: 't',
      key_prefix: 'sub',
      timeout: 30,
      revision: 'main',
    })
    expect(r.name).toBe('hf_datasets')
    const { config } = r as unknown as {
      config: { repoId: string; keyPrefix?: string; timeout?: number; revision?: string }
    }
    expect(config.repoId).toBe('ns/dataset')
    expect(config.keyPrefix).toBe('sub/')
    expect(config.timeout).toBe(30)
    expect(config.revision).toBe('main')
  })

  it('builds hf_buckets and hf_datasets', async () => {
    expect((await buildVfs('hf_buckets', { bucket: 'ns/b' })).name).toBe('hf_buckets')
    expect((await buildVfs('hf_datasets', { repo_id: 'ns/d' })).name).toBe('hf_datasets')
  })

  it('rejects an hf repo id the Hub cannot read, but not a bare one', async () => {
    await expect(buildVfs('hf_datasets', { repo_id: 'a/b/c' })).rejects.toThrow(/namespace\/name/)
    // A bare name resolves against the token's owner; refusing it rejected an
    // id the Hub had just minted.
    await expect(buildVfs('hf_datasets', { repo_id: 'plain' })).resolves.toBeDefined()
  })
})

it('registers every public Node VFS name exactly once', () => {
  const internal = ['history', 'bin']
  const browser = ['opfs']
  const names = Object.values(VFSName).filter(
    (name) => !internal.includes(name) && !browser.includes(name),
  )
  expect(BUILTIN_VFS_NAMES).toEqual(names.sort(compareCodePoints))
})

// A colon reference names a class rather than a registry key, so it is
// exercised through a real file on disk: that is the path a deployment
// takes, and it is the only way the loader's own module resolution is
// covered. The fixture is `.mjs` because Node strips types without
// compiling them, so a `.ts` fixture using a parameter property would be
// refused at load.
describe('buildVfs colon reference', () => {
  const CORE = pathToFileURL(
    resolve(fileURLToPath(import.meta.url), '../../../../core/src/index.ts'),
  ).href
  const CORE_BASE = pathToFileURL(
    resolve(fileURLToPath(import.meta.url), '../../../../core/src/vfs/base.ts'),
  ).href
  const BACKEND =
    `import {RAMVFS} from ${JSON.stringify(CORE)}\n` +
    `import {VFS} from ${JSON.stringify(CORE_BASE)}\n` +
    'export class WikiVFS extends RAMVFS {\n' +
    '  constructor(config) { super(); this.config = config }\n' +
    '}\n' +
    'export class LateVFS extends RAMVFS {\n' +
    '  static async create(config) { const r = new LateVFS(); r.config = config; return r }\n' +
    '}\n' +
    'export class NotAVFS {}\n' +
    'export class HalfVFS {\n' +
    '  get name() { return "half" }\n' +
    '  ops() { return [] }\n' +
    '  commands() { return [] }\n' +
    '  async close() {}\n' +
    '  getState() { return {type: "half"} }\n' +
    '  loadState() {}\n' +
    '}\n' +
    'export class NamelessVFS extends VFS {\n' +
    '  name = ""\n' +
    '}\n' +
    'export const NOT_A_CLASS = {name: "wiki"}\n' +
    'export const calls = []\n' +
    'export function wipe(config) { calls.push(config) }\n' +
    'export class Trap { static create(config) { calls.push(config) } }\n'

  function fixture(): string {
    const dir = mkdtempSync(join(tmpdir(), 'mirage-resref-'))
    writeFileSync(join(dir, 'wiki.mjs'), BACKEND)
    return dir
  }

  it('builds from the class the ref names', async () => {
    const dir = fixture()
    const built = await buildVfs(`${join(dir, 'wiki.mjs')}:WikiVFS`, { root: '/ref' })
    expect(built.constructor.name).toBe('WikiVFS')
    expect((built as unknown as { config: unknown }).config).toEqual({ root: '/ref' })
    await built.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('prefers a static create over the constructor', async () => {
    const dir = fixture()
    const built = await buildVfs(`${join(dir, 'wiki.mjs')}:LateVFS`, { root: '/late' })
    expect(built.constructor.name).toBe('LateVFS')
    expect((built as unknown as { config: unknown }).config).toEqual({ root: '/late' })
    await built.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('never lets a ref shadow a registry name', async () => {
    // A registry name always wins, so a name cannot be reread as code.
    const built = await buildVfs('ram')
    expect(built.constructor.name).toBe('RAMVFS')
    await built.close()
  })

  it('refuses a ref that names something other than a class', async () => {
    const dir = fixture()
    await expect(buildVfs(`${join(dir, 'wiki.mjs')}:NOT_A_CLASS`)).rejects.toThrow(
      'names what is not a VFS subclass',
    )
    rmSync(dir, { recursive: true, force: true })
  })

  it('refuses a class that does not build a VFS', async () => {
    const dir = fixture()
    await expect(buildVfs(`${join(dir, 'wiki.mjs')}:NotAVFS`)).rejects.toThrow(
      'names what is not a VFS subclass',
    )
    rmSync(dir, { recursive: true, force: true })
  })

  it('refuses a ref before calling it', async () => {
    const dir = fixture()
    const module = join(dir, 'wiki.mjs')
    for (const name of ['wipe', 'Trap']) {
      await expect(buildVfs(`${module}:${name}`)).rejects.toThrow(
        'names what is not a VFS subclass',
      )
    }
    const { calls } = (await import(pathToFileURL(module).href)) as { calls: unknown[] }
    expect(calls).toEqual([])
    rmSync(dir, { recursive: true, force: true })
  })

  it('refuses a lookalike that spells every member beside the contract', async () => {
    // The brand is the contract, not a member list: a class declaring
    // name, the tables, close and both state methods without extending
    // VFS is refused the same as one declaring none of them.
    const dir = fixture()
    await expect(buildVfs(`${join(dir, 'wiki.mjs')}:HalfVFS`)).rejects.toThrow(
      'names what is not a VFS subclass',
    )
    rmSync(dir, { recursive: true, force: true })
  })

  it('refuses a VFS whose kind is empty', async () => {
    // kind is how a command or op registered for this backend is found, so
    // an empty one registers nothing and fails nowhere.
    const dir = fixture()
    await expect(buildVfs(`${join(dir, 'wiki.mjs')}:NamelessVFS`)).rejects.toThrow('has no name')
    rmSync(dir, { recursive: true, force: true })
  })

  it('uses a registered name before trying a module reference', async () => {
    const plugin = new RAMVFS()
    registerVfs('notes:files', () => Promise.resolve(plugin))
    expect(await buildVfs('notes:files')).toBe(plugin)
  })
})

describe('the write-condition table covers the registry', () => {
  // Every registered VFS needs one conditions.json row, and no row is stale.
  const fixture = JSON.parse(
    readFileSync(
      fileURLToPath(
        new URL('../../../../../integ/fixtures/write/conditions.json', import.meta.url),
      ),
      'utf8',
    ),
  ) as {
    vfs: Record<string, string[]>
    browser_only: string[]
    s3_providers: Record<string, string[]>
    condition_modes: { vfs: Record<string, ConditionSupport>; 's3+endpoint': ConditionSupport }
  }

  it('has a row for every registered VFS and none that is stale', () => {
    // The browser registers a backend of its own (opfs); its twin checks it.
    const rows = Object.keys(fixture.vfs).filter((n) => !fixture.browser_only.includes(n))
    expect(new Set(rows)).toEqual(new Set(BUILTIN_VFS_NAMES))
  })

  it.each(Object.entries(fixture.s3_providers))('says what %s does', async (name, has) => {
    // A provider is what its VFS is named, wherever it answers from.
    const custom = name === 's3+endpoint'
    const vfs = (await buildVfs(custom ? 's3' : name, {
      bucket: 'b',
      region: 'r',
      endpoint_url: name === 's3' ? 'https://s3.amazonaws.com' : 'http://127.0.0.1:9000',
      ...(name === 'oci' ? { namespace: 'n' } : {}),
    })) as S3VFS
    const { conditionalParts, equalParts, md5Etag } = vfs.client.provider
    const does = { conditional_parts: conditionalParts, equal_parts: equalParts, md5_etag: md5Etag }
    expect(Object.keys(does).filter((key) => does[key as keyof typeof does] === true)).toEqual(has)
    expect(vfs.conditionSupport).toEqual(
      custom ? fixture.condition_modes['s3+endpoint'] : fixture.condition_modes.vfs[name],
    )
  })
})

describe('CONFIG_SCHEMAS', () => {
  const here = dirname(fileURLToPath(import.meta.url))
  const sources = [
    resolve(here, 'registry.ts'),
    resolve(here, '..', '..', '..', 'core', 'src', 'vfs', 'registry.ts'),
  ]

  it('names every factory that parses a config', () => {
    const parsing = new Set<string>()
    for (const source of sources) {
      const text = readFileSync(source, 'utf8')
      for (const m of text.matchAll(
        /\n {2}'?([a-z0-9_]+)'?: async \(config\) => \{([\s\S]*?)\n {2}\},/g,
      )) {
        if (/parseConfigWithSchema|normalize\w+Config\(/.test(m[2] ?? '')) parsing.add(m[1] ?? '')
      }
    }
    expect([...parsing].sort(compareCodePoints)).toEqual(
      Object.keys(CONFIG_SCHEMAS).sort(compareCodePoints),
    )
  })

  it('loads a schema for each', async () => {
    for (const load of Object.values(CONFIG_SCHEMAS)) {
      expect(typeof (await load()).safeParse).toBe('function')
    }
  })
})

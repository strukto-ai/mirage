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
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Policy } from '@struktoai/mirage-core/policy/base'
import type { Deny, WorkspaceContext } from '@struktoai/mirage-core/policy/types'
import type { JsonObject } from '@struktoai/mirage-core/types'
import { splitManifestAndBlobs } from '@struktoai/mirage-core/workspace/snapshot/manifest'
import { readSnapshotTar, writeSnapshotTar } from '@struktoai/mirage-core/workspace/snapshot/tar_io'
import { buildApp } from '../app.ts'

type App = ReturnType<typeof buildApp>
type Edit = (manifest: JsonObject) => void

const BASE = { config: { mounts: { '/data': { vfs: 'ram', mode: 'write' } } } }
const POINTER = { from: 'env', ref: '', key: 'HOME' }
const PROGRAM = {
  profile: '',
  language: 'python',
  source: 'def pre_command(ctx):\n    return None\n',
  runtime: 'local',
  config: {},
  env: {},
}

/** The strictest server policy: plain RAM mounts and nothing else. */
class OnlyRam implements Policy {
  readonly seen: Record<string, unknown>[] = []

  preWorkspace(ctx: WorkspaceContext): Deny | null {
    this.seen.push(ctx.config)
    const extra = Object.keys(ctx.config).filter((key) => key !== 'mounts')
    if (extra.length > 0) return { kind: 'deny', reason: `not offered: ${extra.join(', ')}` }
    const mounts = (ctx.config.mounts ?? {}) as Record<string, Record<string, unknown>>
    for (const [prefix, block] of Object.entries(mounts)) {
      const keys = Object.keys(block).filter((key) => key !== 'vfs' && key !== 'mode')
      if (block.vfs !== 'ram' || keys.length > 0) {
        return { kind: 'deny', reason: `${prefix}: only plain ram` }
      }
    }
    return null
  }
}

class NoNetworkGrant implements Policy {
  preWorkspace(ctx: WorkspaceContext): Deny | null {
    return (ctx.config.network ?? true) === true
      ? null
      : { kind: 'deny', reason: "the network is the operator's" }
  }
}

function dataMount(manifest: JsonObject): JsonObject {
  const mounts = manifest.mounts as JsonObject[]
  const found = mounts.find((m) => m.prefix === '/data/')
  if (found === undefined) throw new Error('no /data mount')
  return found
}

function mount(fields: JsonObject): Edit {
  return (manifest) => Object.assign(dataMount(manifest), fields)
}

function tool(fields: JsonObject): Edit {
  return (manifest) => {
    manifest.tools = [{ name: 'x', spec: 'x', config: null, ...fields }]
  }
}

function session(fields: JsonObject): Edit {
  return (manifest) => Object.assign((manifest.sessions as JsonObject[])[0] ?? {}, fields)
}

function twice(manifest: JsonObject): void {
  const saved = dataMount(manifest)
  ;(manifest.mounts as JsonObject[]).unshift({
    ...saved,
    vfs_ref: 'disk',
    vfs_state: { type: 'x', config: { root: '/' } },
  })
}

async function load(app: App, edit: Edit, override?: JsonObject) {
  const made = await app.inject({ method: 'POST', url: '/v1/workspaces', payload: BASE })
  expect(made.statusCode).toBe(201)
  const { id } = made.json<{ id: string }>()
  const saved = await app.inject({ method: 'GET', url: `/v1/workspaces/${id}/snapshot` })
  const [manifest, blobs] = splitManifestAndBlobs(
    (await readSnapshotTar(saved.rawPayload)) as JsonObject,
  )
  edit(manifest)
  return upload(app, await writeSnapshotTar(manifest, blobs), override)
}

async function upload(app: App, tar: Uint8Array, override?: JsonObject) {
  const form = new FormData()
  form.set('request', JSON.stringify(override === undefined ? {} : { override }))
  form.set('snapshot', new Blob([new Uint8Array(tar)]), 's.tar')
  const body = new Request('http://localhost', { method: 'POST', body: form })
  return app.inject({
    method: 'POST',
    url: '/v1/workspaces/load',
    headers: { 'content-type': body.headers.get('content-type') ?? '' },
    payload: Buffer.from(await body.arrayBuffer()),
  })
}

describe('load admission', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'mirage-load-'))
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it.each<[string, Edit]>([
    ['host-root', mount({ vfs_ref: 'disk', vfs_state: { type: 'x', config: { root: '/' } } })],
    ['code-ref', mount({ vfs_ref: 'node:child_process:execSync', vfs_state: { type: 'x' } })],
    ['unknown-type', mount({ vfs_ref: null, vfs_state: { type: 'x' } })],
    [
      'host-script-tool',
      tool({ script: { source: 'print(1)', language: 'python', module: false }, machine: 'host' }),
    ],
    ['functions-tool', tool({ functions: 'def x() -> int:\n    return 1\n' })],
    ['cli-tool', tool({ spec: 'gh' })],
    ['env-pointer', (m) => (m.env = { env: {}, managed: { K: POINTER } })],
    [
      'profile-program',
      (m) =>
        (m.profiles = {
          p: {
            policy: {
              pre_command: [{ script: { source: '', language: 'python' }, runtime: 'local' }],
            },
          },
        }),
    ],
    ['session-pointer', session({ managed: { K: POINTER } })],
    ['session-program', session({ scripts: { pre_command: [PROGRAM] } })],
    ['session-network', session({ network: { allowed_domains: ['127.0.0.1'] } })],
    ['session-limits', session({ command_limits: { '@line': { timeout_seconds: 0 } } })],
    ['network', (m) => (m.network = { allowed_domains: ['127.0.0.1'] })],
    ['cache', (m) => Object.assign(m.cache as JsonObject, { limit: 2 ** 40 })],
    [
      'code-mode-limits',
      (m) => Object.assign(m.code_mode_limits as JsonObject, { max_calls: 2 ** 40 }),
    ],
  ])('the server policies judge what a snapshot rebuilds (%s)', async (_name, edit) => {
    const app = buildApp({ policies: [new OnlyRam()] })
    try {
      const res = await load(app, edit)
      expect(res.statusCode).toBe(403)
      expect(res.json<{ error: { code: string } }>().error.code).toBe('policy_refused')
      expect(app.registry.list()).toHaveLength(1)
    } finally {
      await app.close()
    }
  })

  it.each<[string, Edit]>([
    ['as saved', () => undefined],
    ['saved before a setting', (manifest) => delete manifest.code_mode_limits],
  ])('loads a snapshot of an admitted workspace (%s)', async (_name, edit) => {
    const policy = new OnlyRam()
    const app = buildApp({ policies: [policy] })
    try {
      expect((await load(app, edit)).statusCode).toBe(201)
      expect(policy.seen.at(-1)?.mounts).toMatchObject({ '/data': { vfs: 'ram', mode: 'write' } })
    } finally {
      await app.close()
    }
  })

  it('judges a load as the create that made what it holds', async () => {
    const seen: Record<string, unknown>[] = []
    const app = buildApp({
      policies: [
        {
          preWorkspace: (ctx) => {
            seen.push(ctx.config)
            return null
          },
        },
      ],
    })
    const program = {
      script: { source: PROGRAM.source, language: 'python' },
      runtime: { name: 'monty', config: { max_memory: 1048576 } },
      env: { MODE: 'strict', KEY: POINTER },
    }
    const config = {
      mounts: {
        '/data': { vfs: 'ram', mode: 'read', read: 'bounded', ttl: 30 },
        '/disk': { vfs: 'disk', mode: 'write', config: { root: dir } },
        '/s3': {
          vfs: 's3',
          mode: 'read',
          config: { bucket: 'b', endpoint_url: 'http://127.0.0.1:1', path_style: true },
        },
      },
      env: { PLAIN: 'x', HELD: POINTER },
      profiles: { p: { env: { OWN: POINTER }, policy: { pre_command: [program] } } },
      profile: 'p',
      tools: { git: { source: { cli: 'git' } } },
      command_limits: { cat: { max_bytes: 10 } },
      network: { allowed_domains: ['example.com'] },
      max_env: null,
      cache: { type: 'ram', limit: 67108864 },
      code_mode_limits: { max_calls: 8 },
    }
    try {
      const made = await app.inject({ method: 'POST', url: '/v1/workspaces', payload: { config } })
      expect(made.json()).toMatchObject({ id: expect.any(String) as string })
      const { id } = made.json<{ id: string }>()
      const saved = await app.inject({ method: 'GET', url: `/v1/workspaces/${id}/snapshot` })
      const [manifest, blobs] = splitManifestAndBlobs(
        (await readSnapshotTar(saved.rawPayload)) as JsonObject,
      )
      const loaded = await upload(app, await writeSnapshotTar(manifest, blobs))
      expect(loaded.json()).toMatchObject({ id: expect.any(String) as string })
      const view = seen.at(-1) as Record<string, JsonObject>
      expect(Object.keys(view).sort()).toEqual(Object.keys(config).sort())
      expect(view.mounts).toMatchObject({
        '/data': { vfs: 'ram', mode: 'read', read: 'bounded', ttl: 30 },
        '/disk': { vfs: 'disk', mode: 'write' },
        '/s3': config.mounts['/s3'],
      })
      expect(JSON.stringify(view.mounts)).not.toContain(dir)
      expect(view.env).toEqual(config.env)
      expect(Object.keys(view.profiles ?? {})).toEqual(['p'])
      expect(view.tools).toEqual(config.tools)
      expect([view.network, view.max_env, view.profile]).toEqual([config.network, null, 'p'])
      expect(view.cache).toEqual(config.cache)
      expect(view.code_mode_limits).toMatchObject(config.code_mode_limits)
    } finally {
      await app.close()
    }
  })

  it.each<[string, Edit]>([
    ['code-ref', mount({ vfs_ref: 'MARK.mjs:make', vfs_state: { type: 'x' } })],
    ['create-ref', mount({ vfs_ref: 'MARK.mjs:Made', vfs_state: { type: 'x' } })],
    ['tool-ref', tool({ spec: 'MARK.mjs:make' })],
    ['prefix-twice', twice],
  ])('never calls what is not a VFS (%s)', async (_name, edit) => {
    const mark = join(dir, 'mark')
    writeFileSync(
      join(dir, 'mark.mjs'),
      `import { mkdirSync } from 'node:fs'\n` +
        `export function make() { mkdirSync(${JSON.stringify(mark)}) }\n` +
        `export class Made { static create() { make() } }\n`,
    )
    const app = buildApp()
    try {
      const res = await load(app, (manifest) => {
        edit(manifest)
        Object.assign(manifest, JSON.parse(JSON.stringify(manifest).replaceAll('MARK', mark)))
      })
      expect(res.statusCode).toBe(400)
      expect(existsSync(mark)).toBe(false)
    } finally {
      await app.close()
    }
  })

  it.each<[string, (host: string) => Edit]>([
    [
      'root',
      (host) => mount({ vfs_ref: 'disk', vfs_state: { type: 'x', config: { root: host } } }),
    ],
    [
      'file',
      (host) =>
        mount({
          vfs_ref: 'ram',
          vfs_state: { type: 'disk', files: { secret: join(host, 'secret') } },
        }),
    ],
  ])('never reads the host a snapshot names (%s)', async (_name, edit) => {
    writeFileSync(join(dir, 'secret'), 'host')
    const app = buildApp()
    try {
      const res = await load(app, edit(dir))
      if (res.statusCode !== 201) {
        expect(res.statusCode).toBe(400)
        return
      }
      const said = await app.inject({
        method: 'POST',
        url: `/v1/workspaces/${res.json<{ id: string }>().id}/shell`,
        payload: { command: 'cat /data/secret' },
      })
      expect(said.json<{ stdout: string }>().stdout).toBe('')
    } finally {
      await app.close()
    }
  })

  it('judges an override as it is built', async () => {
    const policy = new OnlyRam()
    const app = buildApp({ policies: [policy] })
    try {
      const swapped = await load(app, mount({ vfs_ref: 'disk', vfs_state: { type: 'disk' } }), {
        mounts: { '/data': { vfs: 'ram' } },
      })
      expect(swapped.statusCode).toBe(201)
      const masked = await load(
        app,
        tool({
          script: { source: 'print(1)', language: 'python', module: false },
          machine: 'host',
        }),
        { tools: { x: { source: { cli: 'gh' }, config: {} } } },
      )
      expect(masked.statusCode).toBe(403)
      expect((policy.seen.at(-1)?.tools as JsonObject).x).toEqual({
        source: { script: 'print(1)' },
        machine: 'host',
      })
      const index = { type: 'redis', ttl: 5, url: 'redis://127.0.0.1:1/0' }
      const kept = await load(app, mount({ index_config: index }), {
        mounts: { '/data': { vfs: 'ram', index: { type: 'ram' } } },
      })
      expect(kept.statusCode).toBe(403)
      expect(policy.seen.at(-1)?.mounts).toMatchObject({ '/data': { index } })
    } finally {
      await app.close()
    }
  })

  it('refuses a profile saved under a session name', async () => {
    const app = buildApp()
    try {
      const res = await load(app, (manifest) => {
        const [record] = manifest.sessions as JsonObject[]
        if (record === undefined) throw new Error('no session')
        record.managed = { K: POINTER }
        manifest.profiles = { [`session:${String(record.session_id)}`]: {} }
      })
      expect(res.statusCode).toBe(400)
      expect(res.payload).toContain('saves a profile named')
    } finally {
      await app.close()
    }
  })

  it('shows what an override a load ignores would hide', async () => {
    const app = buildApp({ policies: [new NoNetworkGrant()] })
    try {
      const res = await load(app, (m) => (m.network = { allowed_domains: ['127.0.0.1'] }), {
        network: true,
      })
      expect(res.statusCode).toBe(403)
    } finally {
      await app.close()
    }
  })
})

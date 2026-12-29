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

import { isDeepStrictEqual } from 'node:util'
import { expect, it } from 'vitest'
import { cliSpecFor } from '@struktoai/mirage-core/commands/cli/specs'
import { CLI } from '@struktoai/mirage-core/commands/cli/types'
import { CommandSpec } from '@struktoai/mirage-core/commands/spec/types'
import { profileFromDict } from '@struktoai/mirage-core/policy/profile'
import type { JsonObject } from '@struktoai/mirage-core/types'
import type { VFS } from '@struktoai/mirage-core/vfs/base'
import { RAMVFS } from '@struktoai/mirage-core/vfs/ram/ram'
import { MountKey, StateKey, ToolKey } from '@struktoai/mirage-core/workspace/snapshot/keys'
import { toStateDict } from '@struktoai/mirage-core/workspace/snapshot/state'
import type { WorkspaceStateDict } from '@struktoai/mirage-core/workspace/snapshot/types'
import { Workspace, type WorkspaceOptions } from '@struktoai/mirage-node'
import { CONFIG_SCHEMAS, buildVfs } from '@struktoai/mirage-node/vfs/registry'
import type { OverrideShape } from './clone.ts'
import { documentedConfig } from './documented.ts'
import { restoredConfig } from './restored.ts'

// What a snapshot saves that sets nothing up: what ran, what was read, and
// where the agent was.
const RECORDS: readonly string[] = [
  StateKey.MIRAGE_VERSION,
  StateKey.DEFAULT_SESSION_ID,
  StateKey.HISTORY,
  StateKey.JOBS,
  StateKey.LINES,
  StateKey.PROCESS_RECORDS,
  StateKey.FINGERPRINTS,
  StateKey.LIVE_ONLY_MOUNTS,
  StateKey.NODES,
]
// What a session's record says it may do.
const RULES: readonly string[] = [
  'mount_modes',
  'hidden_paths',
  'shown_paths',
  'hide_reasons',
  'hidden_vars',
  'command_trees',
  'scripts',
  'command_limits',
  'network',
  'processes',
]
const PLACED: OverrideShape = { mounts: { '/data': { vfs: 'ram' } } }
const REDIS = { type: 'redis', ttl: 5, url: 'redis://h:1/0' }
const POINTER = { from: 'env', ref: '', key: 'HOME' }
const PROFILES = {
  open: { env: { OWN: POINTER } },
  rules: {
    commands: { rm: 'deny', grep: { '-r': 'ask' } },
    command_limits: { '@line': { timeout_seconds: 5 } },
    mounts: { '/data': { mode: 'write', commands: { cp: 'deny' } } },
    network: { allowed_domains: ['a.com'] },
    paths: {
      hide: ['/data/x', { patterns: ['*.key'], reason: 'keys' }],
      show: { '/data/x/y': 'read' },
    },
    policy: {
      pre_command: [
        {
          script: { source: 'x = 1', language: 'python' },
          runtime: 'monty',
          env: { KEY: POINTER },
        },
      ],
    },
    processes: { max: 7 },
    vars: { hide: ['TOKEN', 'AWS_*'] },
  },
}

async function saved(
  options: WorkspaceOptions = {},
  vfs: VFS = new RAMVFS(),
  install: (ws: Workspace) => unknown = () => undefined,
): Promise<WorkspaceStateDict> {
  const ws = new Workspace({ '/data': vfs }, options)
  try {
    install(ws)
    for (const name of Object.keys(options.profiles ?? {})) {
      ws.createSession(name, { profile: name })
      ws.createSession(`${name}-read`, { profile: name, mounts: { '/data': 'read' } })
    }
    return structuredClone(await toStateDict(ws))
  } finally {
    await ws.close()
  }
}

async function view(
  state: WorkspaceStateDict,
  override?: OverrideShape,
  ceilings = {},
): Promise<Record<string, JsonObject>> {
  const shown = await documentedConfig(restoredConfig(state, override, ceilings), {
    vfsSchemas: CONFIG_SCHEMAS,
  })
  return shown as Record<string, JsonObject>
}

function record(state: WorkspaceStateDict, id: string): JsonObject {
  const found = state.sessions.find((session) => session.session_id === id)
  if (found === undefined) throw new Error(`no session ${id}`)
  return found as unknown as JsonObject
}

/** Whether a load shows the same config whatever `key` holds, in the mapping at `path`. */
async function unseen(
  state: WorkspaceStateDict,
  path: readonly (string | number)[],
  key: string,
  override?: OverrideShape,
): Promise<boolean> {
  const shown = await view(state, override)
  for (const other of [2 ** 60, null, false]) {
    const changed = structuredClone(state)
    let held = changed as unknown as JsonObject
    for (const step of path) held = held[step] as JsonObject
    held[key] = other
    try {
      if (!isDeepStrictEqual(await view(changed, override), shown)) return false
    } catch {
      // It reads the key, and takes no such value there.
      return false
    }
  }
  return true
}

it.each<
  [string, (string | number)[], readonly string[], OverrideShape | undefined, readonly string[]]
>([
  ['the state', [], Object.values(StateKey), undefined, RECORDS],
  ['the cache', ['cache'], ['limit', 'max_drain_bytes', 'entries'], undefined, ['entries']],
  [
    'a mount',
    ['mounts', 0],
    Object.values(MountKey),
    undefined,
    [MountKey.INDEX, MountKey.ANCHOR, MountKey.VFS_CLASS],
  ],
  [
    'an overridden mount',
    ['mounts', 0],
    Object.values(MountKey),
    PLACED,
    [
      MountKey.INDEX,
      MountKey.ANCHOR,
      MountKey.VFS_CLASS,
      MountKey.VFS_REF,
      MountKey.VFS_STATE,
      MountKey.READ,
      MountKey.TTL,
    ],
  ],
  ['a tool', ['tools', 0], Object.values(ToolKey), undefined, [ToolKey.SCHEMA_SDL]],
])('policy sees every setting a snapshot saves: %s', async (_what, path, keys, override, kept) => {
  const state = await saved({ cache: { limit: '1MB' } })
  state.tools = [{ name: 'git', spec: 'git', config: null }]
  expect(state.mounts[0]?.prefix).toBe('/data/')
  const found: string[] = []
  for (const key of keys) if (await unseen(state, path, key, override)) found.push(key)
  expect(found.sort()).toEqual([...kept].sort())
})

it('a setting an older snapshot never saved is not shown', async () => {
  const state = await saved({ codeModeLimits: { maxCalls: 8 } })
  expect((await view(state)).code_mode_limits).toMatchObject({ max_calls: 8 })
  delete state.code_mode_limits
  expect(await view(state)).not.toHaveProperty('code_mode_limits')
})

it("a cap shows where it is not the server's default", async () => {
  const ceilings = { maxMemory: 1 << 20, maxEnv: 1 << 10 }
  const state = await saved({ ceilings })
  expect(Object.keys(await view(state, undefined, ceilings))).toEqual(['mounts'])
  expect(await view(state)).toMatchObject({ max_memory: 1 << 20, max_env: 1 << 10 })
  state.max_memory = null
  expect((await view(state, undefined, ceilings)).max_memory).toBeNull()
})

it('an override hides nothing a mount keeps', async () => {
  const state = await saved()
  const limits = { cat: { max_bytes: 1 } }
  Object.assign(state.mounts[0] ?? {}, {
    write: 'conditional',
    read: 'fresh',
    index_config: REDIS,
    sync: { mode: 'never' },
    command_limits: limits,
  })
  const block = { vfs: 'ram', index: { type: 'ram' }, mode: 'exec' }
  const kept = {
    vfs: 'ram',
    mode: state.mounts[0]?.mode,
    write: 'conditional',
    index: REDIS,
    sync: { mode: 'never' },
  }
  const over = (mount: NonNullable<OverrideShape['mounts']>[string]): OverrideShape => ({
    mounts: { '/data': mount },
  })
  expect((await view(state, over(block))).mounts?.['/data']).toEqual({
    ...kept,
    command_limits: limits,
  })
  const asked = { ls: { max_lines: 2 } }
  expect((await view(state, over({ ...block, command_limits: asked }))).mounts?.['/data']).toEqual({
    ...kept,
    command_limits: asked,
  })
})

it.each<[string, JsonObject]>([
  ['s3', { bucket: 'b', endpoint_url: 'http://h:1', path_style: true, aws_profile: 'p' }],
  ['minio', { bucket: 'b', endpoint_url: 'http://h:1', path_style: false, region: 'r' }],
  ['box', { developer_token: '<REDACTED>', root_folder_id: '7' }],
  ['mcp', { url: 'https://h/mcp', oauth: { client_id: 'c', client_secret: '<REDACTED>' } }],
])("a mount's settings show under the names a config writes: %s", async (name, config) => {
  const state = await saved({}, await buildVfs(name, config))
  expect((await view(state)).mounts?.['/data']).toMatchObject({ vfs: name, config })
})

it("a tool's settings show under the names a config writes", async () => {
  const app = { app_id: '1', private_key: 'k', installation_id: 2 }
  const state = await saved({}, new RAMVFS(), (ws) =>
    ws.registerCli('gh', cliSpecFor('gh'), { app }),
  )
  expect((await view(state)).tools?.gh).toMatchObject({
    config: { app: { ...app, private_key: '<REDACTED>' } },
  })
})

it("a disk's root shows unless the load leaves it closed", async () => {
  const state = await saved()
  const config = { root: '/srv' }
  Object.assign(state.mounts[0] ?? {}, { vfs_ref: 'disk', vfs_state: { type: 'disk', config } })
  expect((await view(state)).mounts?.['/data']).not.toHaveProperty('config')
  Object.assign(state.mounts[0] ?? {}, { vfs_state: { type: 'pages', config } })
  expect((await view(state)).mounts?.['/data']).toMatchObject({ vfs: 'disk', config })
})

it('a backend this server does not ship keeps its own names', async () => {
  const state = await saved()
  const config = { teamId: 'T', team_name: 'n' }
  Object.assign(state.mounts[0] ?? {}, { vfs_ref: 'pkg:Wiki', vfs_state: { type: 'x', config } })
  expect((await view(state)).mounts?.['/data']).toMatchObject({ vfs: 'pkg:Wiki', config })
  Object.assign(state.mounts[0] ?? {}, {
    vfs_ref: 'redis',
    vfs_state: { config: { keyPrefix: 'k' } },
  })
  expect((await view(state)).mounts?.['/data']).toMatchObject({ config: { key_prefix: 'k' } })
})

it.each<[JsonObject, JsonObject | undefined]>([
  [{ mcp: {}, mcp_only: true, mcp_enabled: true }, undefined],
  [{ mcp: {}, mcp_enabled: true }, { cli: true }],
  [{ mcp: {}, mcp_only: true, mcp_enabled: false }, { mcp: false }],
  [{ alias: 'x' }, undefined],
  [
    { alias: 'y', mcp_enabled: true },
    { cli: 'y', mcp: true },
  ],
  [
    { shell_enabled: false, code_mode: false },
    { cli: false, code_mode: false },
  ],
  [{ program: 'p', code_mode: false }, undefined],
  [{ program: 'p', code_mode: true }, { code_mode: true }],
])("a tool's interfaces show where a config must name them: %j", async (fields, interfaces) => {
  const state = await saved()
  Object.assign(state, { tools: [{ name: 'x', spec: 'x', config: null, ...fields }] })
  expect(((await view(state)).tools?.x as JsonObject).interfaces).toEqual(interfaces)
})

it('a GraphQL tool shows its own schema', async () => {
  const state = await saved()
  state.tools = [
    {
      name: 'x',
      spec: 'graphql',
      config: { base_url: 'https://h/q' },
      graphql: 'query Q { a }',
      schema_sdl: 'type Query { a: Int }',
    },
  ]
  expect(((await view(state)).tools?.x as JsonObject).config).toEqual({
    base_url: 'https://h/q',
    schema_sdl: 'type Query { a: Int }',
  })
})

it.each<[string, Partial<ConstructorParameters<typeof CLI>[0]>]>([
  ['script', { script: { source: 'print(1)', language: 'python', module: false } }],
  ['program', { program: '/opt/git', machine: 'lab' }],
])('a tool with its own source is no built-in of its name: %s', async (_kind, source) => {
  const tool = new CLI({ spec: new CommandSpec({ name: 'git' }), ...source })
  const rules = profileFromDict({ commands: { git: { operands: { push: 'deny' } } } })
  const state = await saved({ profiles: { p: rules } }, new RAMVFS(), (ws) =>
    ws.registerCli('git', tool),
  )
  expect(Object.keys((await view(state)).profiles ?? {})).toEqual(['p'])
})

it("a session shows when its rules are not its profile's", async () => {
  const profiles = Object.fromEntries(
    Object.entries(PROFILES).map(([name, doc]) => [name, profileFromDict(doc)]),
  )
  const state = await saved({ profiles })
  expect(Object.keys((await view(state)).profiles ?? {})).toEqual(Object.keys(PROFILES))
  for (const key of RULES) {
    const changed = structuredClone(state)
    expect(Reflect.deleteProperty(record(changed, 'rules'), key)).toBe(true)
    expect(Object.keys((await view(changed)).profiles ?? {}), key).toContain('session:rules')
  }
  // Shown in the shape a profile has.
  record(state, 'rules').profile = 'open'
  const shown = (await view(state)).profiles?.['session:rules'] as JsonObject
  expect(profileFromDict(shown)).toEqual(
    profileFromDict({
      ...PROFILES.rules,
      commands: { rm: 'deny', grep: { '--recursive': 'ask' } },
      processes: { list: 'session', kill: 'session', max: 7 },
    }),
  )
})

it('a session outside the default profile shows', async () => {
  const profiles = Object.fromEntries(
    Object.entries(PROFILES).map(([name, doc]) => [name, profileFromDict(doc)]),
  )
  const state = await saved({ profiles, profile: 'rules' })
  expect(Object.keys((await view(state)).profiles ?? {})).not.toContain('session:open')
  Object.assign(record(state, 'open'), { profile: null, managed: {} })
  expect((await view(state)).profiles?.['session:open']).toEqual({})
})

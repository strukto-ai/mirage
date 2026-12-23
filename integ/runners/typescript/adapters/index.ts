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

import {
  CreateBucketCommand,
  DeleteBucketCommand,
  DeleteObjectCommand,
  ListObjectsV2Command,
  S3Client,
} from '@aws-sdk/client-s3'
import * as lancedb from '@lancedb/lancedb'
import { QdrantClient } from '@qdrant/js-client-rest'
import { Workspace as BrowserWorkspace, OPFSVFS } from '@struktoai/mirage-browser'
import { AST_GREP } from '@struktoai/mirage-core/clis/ast_grep'
import { TrelloConfig } from '@struktoai/mirage-core/core/trello/config'
import { SessionProfile } from '@struktoai/mirage-core/policy/profile'
import { ScriptSource } from '@struktoai/mirage-core/runtime/types'
import { ManualClock } from '@struktoai/mirage-core/utils/clock'
import { rstripSlash, stripSlash } from '@struktoai/mirage-core/utils/slash'
import { DiscordConfig } from '@struktoai/mirage-core/vfs/discord/config'
import { GCalConfig } from '@struktoai/mirage-core/vfs/gcal/config'
import { MongoDBConfig } from '@struktoai/mirage-core/vfs/mongodb/config'
import { PostgresConfig } from '@struktoai/mirage-core/vfs/postgres/config'
import { parseConfigWithSchema } from '@struktoai/mirage-core/vfs/secrets'
import { SlackConfig } from '@struktoai/mirage-core/vfs/slack/config'
import { TiDBFilesystemConfig } from '@struktoai/mirage-core/vfs/tidb_filesystem/config'
import { RAMWorkspaceStateStore } from '@struktoai/mirage-core/workspace/store/ram'
import type { ReadSpec, RedisCacheConfig, WorkspaceOptions } from '@struktoai/mirage-node'
import {
  AIRTABLE,
  AirtableVFS,
  AliyunVFS,
  BackblazeVFS,
  BoxVFS,
  CephVFS,
  ChromaVFS,
  Mount as CoreMount,
  DatabricksVolumeVFS,
  DifyVFS,
  DigitalOceanVFS,
  DISCORD,
  DiscordVFS,
  DiskVFS,
  DropboxVFS,
  EmailVFS,
  GCalVFS,
  GCSVFS,
  GDocsVFS,
  GH,
  GIT,
  GitHubVFS,
  GmailVFS,
  GoogleDriveVFS,
  GridFSVFS,
  GSheetsVFS,
  GSlidesVFS,
  GWS,
  HF,
  HfBucketsVFS,
  HfDatasetsVFS,
  HfModelsVFS,
  HfSpacesVFS,
  HIMALAYA,
  JaegerVFS,
  LanceDBVFS,
  LangfuseVFS,
  LINEAR,
  LinearVFS,
  MCPVFS,
  Mem0VFS,
  mcpCli,
  MinIOVFS,
  MongoDBVFS,
  MountMode,
  NextcloudVFS,
  NotionVFS,
  NTN,
  OCIVFS,
  OFFICECLI,
  OneDriveVFS,
  openapiCli,
  OneNoteVFS,
  OutlookVFS,
  PathSpec,
  PDFINFO,
  PDFTOTEXT,
  PostgresVFS,
  QdrantVFS,
  QingStorVFS,
  R2VFS,
  RAMVFS,
  RedisVFS,
  RedisWorkspaceStateStore,
  S3VFS,
  ScalewayVFS,
  SEARCH,
  SeaweedFSVFS,
  SharePointVFS,
  SLACK,
  SlackVFS,
  SqlVFS,
  SSHVFS,
  SupabaseVFS,
  TencentVFS,
  TiDBFilesystemVFS,
  TRELLO,
  TrelloVFS,
  HUBSPOT,
  TVLY,
  WasabiVFS,
  Workspace,
  type BaseVFS,
  type WritePolicy,
} from '@struktoai/mirage-node'
import { configToWorkspaceArgs, loadWorkspaceConfig } from '@struktoai/mirage-node/config'
import { commit as hubCommit } from '@struktoai/mirage-core/core/hf_hub/commit'
import { ChromaClient } from 'chromadb'
import { Binary, DBRef, Decimal128, Double, Long, MongoClient } from 'mongodb'
import { execFileSync } from 'node:child_process'
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, sep } from 'node:path'
import { gzipSync } from 'node:zlib'
import pg from 'pg'
import {
  installFakeNavigator,
  makeMockRoot,
} from '../../../../typescript/packages/browser/tests/test-utils.ts'
import { start as startFake } from '../../../../world/typescript/src/engine/index.ts'
import type { ExecWorkspace } from '../execution.ts'
import type { Mount, Target } from '../harness.ts'
import { integRoot, walkFiles } from '../harness.ts'
import { GWS_TOKEN, seedGwsWorld } from './gws.ts'
import { CLI as COMMAND_CLI, CommandService } from './commands.ts'
import { buildSecretsEnv } from './secrets.ts'

export interface Open {
  ws: ExecWorkspace
  cleanup: () => Promise<void>
  // Arm faults on this run's fake, adding the first mount's account as
  // `_tenant` for services that isolate by bearer token.
  faults?: string
  shadow?: () => ExecWorkspace
  mutate?: (path: string, content: Uint8Array) => Promise<void>
  remove?: (path: string) => Promise<void>
}

export interface OpenConsistency extends Open {
  mutate: (path: string, content: Uint8Array) => Promise<void>
  remove: (path: string) => Promise<void>
  mutateLine: (command: string) => Promise<void>
}

export interface OpenOptions {
  read?: ReadSpec
  // Per-mount policies over `read`, for the read workspace only.
  mountRead?: Record<string, ReadSpec>
  // The write policy, for both workspaces: the shadow is a second writer.
  write?: WritePolicy
  // Per-mount caps, as a capacity case opens its target.
  capacity?: Record<string, number | string>
}

type MountMap = ConstructorParameters<typeof Workspace>[0]

// What a target's workspace opens with. The corpus pins what the real tools
// print, and they run under no workspace cap, so max_memory is lifted; the
// cap has its own cases in runtime/policy/limits. Its python3 cases run on
// Monty, named since no machine runs it by default.
// A workspace keeps no file content unless its options ask for a cache,
// and the corpus pins what a cache serves (bounded staleness, conditional
// writes), so every target workspace keeps one in memory; a target that
// declares Redis replaces it (cacheFor).
const WORKSPACE_OPTIONS = {
  mode: MountMode.WRITE,
  cache: {},
  maxMemory: null,
  machines: { monty: { provider: 'in_process', runtime: 'monty' } },
}

interface OpenedWorkspaces {
  ws: ExecWorkspace
  shadow: () => ExecWorkspace
  closeAll: () => Promise<void>
}

/**
 * The mount table with each named prefix under its own read policy.
 *
 * A mount keeps everything its builder gave it but the policy: a bare VFS
 * still takes the workspace's mode, a `[vfs, mode]` pair keeps its mode and
 * limits. A prefix the override does not name is left exactly as built, so it
 * inherits the workspace's policy.
 */
export function applyMountRead(mounts: MountMap, mountRead: Record<string, ReadSpec>): MountMap {
  const out: MountMap = { ...mounts }
  for (const [prefix, read] of Object.entries(mountRead)) {
    const entry = out[prefix]
    if (entry === undefined) throw new Error(`mount_read names no mount: ${prefix}`)
    if (entry instanceof CoreMount) {
      out[prefix] = new CoreMount(entry.vfs, { ...entry.options, read })
    } else if (isMountPair(entry)) {
      const [vfs, mode, commandLimits] = entry
      out[prefix] = new CoreMount(vfs, {
        mode,
        ...(commandLimits !== undefined ? { commandLimits } : {}),
        read,
      })
    } else {
      out[prefix] = new CoreMount(entry, { read })
    }
  }
  return out
}

function isMountPair(
  entry: MountMap[string],
): entry is Extract<MountMap[string], readonly unknown[]> {
  return Array.isArray(entry)
}

/**
 * The workspace an adapter hands back, plus the shadow factory.
 *
 * `build` must return fresh mounts on every call: two workspaces sharing
 * VFS instances share their caches, and a consistency scenario mutating
 * through one would invalidate the other's — which is exactly the thing the
 * scenario is there to observe.
 */
function openWorkspaces(
  build: () => MountMap,
  options?: OpenOptions,
  manualClock = false,
): OpenedWorkspaces {
  const opened: Workspace[] = []
  const write = options?.write
  const make = (read?: ReadSpec, mountRead?: Record<string, ReadSpec>): ExecWorkspace => {
    const mounts = mountRead !== undefined ? applyMountRead(build(), mountRead) : build()
    const ws = new Workspace(mounts, {
      ...WORKSPACE_OPTIONS,
      ...(read !== undefined ? { read } : {}),
      ...(write !== undefined ? { write } : {}),
      ...(manualClock ? { clock: new ManualClock() } : {}),
    })
    opened.push(ws)
    return ws as unknown as ExecWorkspace
  }
  return {
    ws: make(options?.read, options?.mountRead),
    shadow: () => make(),
    closeAll: async (): Promise<void> => {
      for (const ws of opened) await ws.close()
    },
  }
}

const REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:6379/0'
const LOOPBACK_SWAP: Record<string, string> = { localhost: '127.0.0.1', '127.0.0.1': 'localhost' }
const MONGODB_URI = process.env.MONGODB_URI ?? 'mongodb://localhost:27017'
const S3_ENDPOINT = process.env.S3_ENDPOINT
const S3_REGION = process.env.S3_REGION ?? 'us-east-1'
const S3_ACCESS = process.env.AWS_ACCESS_KEY_ID ?? 'testing'
const S3_SECRET = process.env.AWS_SECRET_ACCESS_KEY ?? 'testing'
const NEXTCLOUD_URL = process.env.NEXTCLOUD_URL
const NEXTCLOUD_USERNAME = process.env.NEXTCLOUD_USERNAME ?? 'admin'
const NEXTCLOUD_PASSWORD = process.env.NEXTCLOUD_PASSWORD ?? 'admin123'
/**
 * A namespace no other target in this process can be handed.
 *
 * Random, not `${pid}-${Date.now()}`: the serial loop opened targets more
 * than a millisecond apart so a clock reading was unique by accident, but
 * the pool starts them in consecutive microtasks and five of them minted
 * one id. Every backend builds its world out of this -- a `/_run/<id>`
 * path on gws, an s3 key prefix, a gridfs database, a dropbox account --
 * so a shared id is two targets seeding and resetting each other. Same
 * shape as python's `uuid4().hex[:8]` and as the engine's own `runId`.
 */
export function runId(): string {
  return randomUUID().replace(/-/g, '').slice(0, 8)
}

/**
 * Install the CLIs a mount-backed target declares.
 *
 * These CLIs can run without a service. The local gh account is only for
 * offline commands such as `gh version`.
 */
function installLocalClis(ws: Workspace, target: Target): void {
  if (target.clis?.includes('ast-grep') === true) ws.registerCli('ast-grep', AST_GREP)
  if (target.clis?.includes('git') === true) ws.registerCli('git', GIT)
  if (target.clis?.includes('gh') === true)
    ws.registerCli('gh', GH, { token: 'ghp-integ', base_url: 'https://github.invalid' })
  if (target.clis?.includes('search') === true) ws.registerCli('search', SEARCH)
  if (target.clis?.includes('officecli') === true) ws.registerCli('officecli', OFFICECLI)
  if (target.clis?.includes('pdftotext') === true) ws.registerCli('pdftotext', PDFTOTEXT)
  if (target.clis?.includes('pdfinfo') === true) ws.registerCli('pdfinfo', PDFINFO)
  if (target.clis?.includes('scope-probe') === true) ws.registerCli('scope-probe', COMMAND_CLI)
}

type PreparedTools = NonNullable<WorkspaceOptions['tools']>

async function configuredTools(tools: Record<string, unknown>): Promise<PreparedTools> {
  const { options } = await configToWorkspaceArgs(loadWorkspaceConfig({ mounts: {}, tools }))
  return options.tools ?? {}
}

/**
 * The OAuth client the fakes' token endpoints take: a `cli_door: oauth` target
 * trades it for the token, the MCP server's endpoint discovered.
 */
const INTEG_OAUTH = { client_id: 'integ-client', client_secret: 'integ-secret' }

/**
 * The OAuth client a `cli_door: oauth` target's CLI sends: the fakes' own,
 * or a wrong secret for one `oauth_refused` lists.
 */
function integOauth(target: Target, name: string): typeof INTEG_OAUTH {
  return (target.oauth_refused ?? []).includes(name)
    ? { ...INTEG_OAUTH, client_secret: 'wrong-secret' }
    : INTEG_OAUTH
}

/**
 * Prepare an `openapi` target's tools from the shared fake API, whose spec is
 * read once, when the target opens.
 */
async function openapiTools(target: Target): Promise<PreparedTools> {
  const url = process.env.OPENAPI_URL
  if (!url) throw new Error('openapi target requires OPENAPI_URL')
  const spec = `${url}/openapi.json`
  if (target.cli_door === 'yaml' || target.cli_door === 'oauth') {
    const credential = (name: string): Record<string, unknown> =>
      target.cli_door === 'oauth'
        ? { oauth: { ...integOauth(target, name), token_url: `${url}/oauth/token` } }
        : { auth: { type: 'header', name: 'X-Api-Key', token: 'integ-token' } }
    const tools = Object.fromEntries(
      (target.clis ?? []).map((name) => [
        name,
        { source: { openapi: spec }, config: { base_url: url, ...credential(name) } },
      ]),
    )
    return configuredTools(tools)
  }
  const config = { spec, base_url: url, auth: { type: 'bearer', token: 'integ-token' } }
  const cli = await openapiCli(config)
  return Object.fromEntries((target.clis ?? []).map((name) => [name, { spec: cli, config }]))
}

/**
 * Prepare a `mcp` target's tools from the shared fake MCP server, whose tool
 * list is read once, when the target opens.
 */
async function mcpTools(target: Target): Promise<PreparedTools> {
  const url = process.env.MCP_URL
  if (!url) throw new Error('mcp target requires MCP_URL')
  if (target.cli_door === 'yaml' || target.cli_door === 'oauth') {
    const credential =
      target.cli_door === 'oauth'
        ? { oauth: INTEG_OAUTH }
        : { auth: { type: 'header', name: 'X-Api-Key', token: 'integ-token' } }
    const tools = Object.fromEntries(
      (target.clis ?? []).map((name) => [
        name,
        { source: { mcp: url }, interfaces: { cli: true, mcp: false }, config: credential },
      ]),
    )
    return configuredTools(tools)
  }
  const config = { url, auth: { type: 'bearer', token: 'integ-token' } }
  const cli = await mcpCli(config)
  return Object.fromEntries((target.clis ?? []).map((name) => [name, { spec: cli, config }]))
}

/**
 * Install `tvly` against the Tavily fake, which this starts and the
 * opener's cleanup stops, so a cli-tvly run needs no CI setup.
 */
async function installTavily(ws: Workspace): Promise<{ close: () => Promise<void> }> {
  // Imported here rather than at the top of the file, because this module is
  // loaded for every target. See the eslint rule in integ/eslint.config.js.
  const { tavilySim } = await import('../../../../world/typescript/src/sims/tavily/sim.ts')
  const { API_KEY } = await import('../../../../world/typescript/src/sims/tavily/config.ts')
  const server = await startFake(tavilySim, { fixtureRoot: join(integRoot(), 'fixtures') })
  ws.registerCli('tvly', TVLY, { api_key: API_KEY, base_url: server.endpoint })
  return server
}

/** Install `hubspot` against the HubSpot fake, as `tvly` above. */
async function installHubSpot(ws: Workspace): ReturnType<typeof startFake> {
  const { hubspotSim } = await import('../../../../world/typescript/src/sims/hubspot/sim.ts')
  const { TOKEN } = await import('../../../../world/typescript/src/sims/hubspot/config.ts')
  const server = await startFake(hubspotSim, { fixtureRoot: join(integRoot(), 'fixtures') })
  ws.registerCli('hubspot', HUBSPOT, { token: TOKEN, base_url: server.endpoint })
  return server
}

// Where a target declares jobs: {type: 'redis'}, its job lists and
// consoles ride REDIS_URL under this open's own key prefix and every
// other plane stays in memory. Only the ram opener consults this
// (main.ts refuses a jobs block on any other VFS).
function jobStoreFor(target: Target): RAMWorkspaceStateStore | undefined {
  if (target.jobs?.type !== 'redis') return undefined
  return new RAMWorkspaceStateStore({
    execution: new RedisWorkspaceStateStore({
      url: process.env.REDIS_URL ?? 'redis://localhost:6379/0',
      keyPrefix: `mirage-integ-jobs-${randomBytes(4).toString('hex')}:`,
    }),
  })
}

// Where a target declares cache: {type: 'redis'}, the file cache rides
// REDIS_URL under this open's own key prefix. Only the ram opener
// consults this (main.ts refuses a cache block on any other VFS).
function cacheFor(target: Target): RedisCacheConfig | undefined {
  if (target.cache?.type !== 'redis') return undefined
  return {
    type: 'redis',
    url: process.env.REDIS_URL ?? 'redis://localhost:6379/0',
    keyPrefix: `mirage-integ-cache-${randomBytes(4).toString('hex')}:`,
  }
}

// The target's profiles, and which one shapes a session that names none.
// A profile is the whole permission document, so this is every permission
// the target states, including the per-mount ones; the parser is the
// one the YAML loader uses, so a case runs under exactly what a
// deployment would write. Only the openers that consult it may declare
// one (main.ts refuses it on any other VFS), the same way the
// jobs block rides ram alone: an unwired opener would run the target
// unbound and it would read as covered.
/**
 * Wrap a profile's inline policy source the way the config loader does.
 *
 * A target is JSON, so it carries a profile's policy as source rather than
 * as the path a YAML config would name. Loading is the config layer's
 * job everywhere else, so the battery does that one step here and hands
 * the workspace what code would pass.
 */
function scriptedProfile(doc: unknown): unknown {
  if (typeof doc !== 'object' || doc === null) return doc
  const policy = (doc as { policy?: unknown }).policy
  if (typeof policy !== 'object' || policy === null) return doc
  const loaded = Object.fromEntries(
    Object.entries(policy as Record<string, unknown[]>).map(([method, programs]) => [
      method,
      programs.map((program) => {
        const { script, runtime } = program as { script?: unknown; runtime?: unknown }
        if (typeof script !== 'object' || script === null) return program
        const { source, language } = script as { source: string; language?: 'python' | 'js' }
        return { script: new ScriptSource(source, language ?? 'python'), runtime }
      }),
    ]),
  )
  return { ...(doc as object), policy: loaded }
}

function permissionOptions(target: Target): {
  profiles?: Record<string, SessionProfile>
  profile?: string
} {
  const profiles: Record<string, SessionProfile> = {}
  for (const [name, doc] of Object.entries(target.profiles ?? {})) {
    profiles[name] = SessionProfile(scriptedProfile(doc), `profile \`${name}\``)
  }
  return {
    ...(Object.keys(profiles).length > 0 ? { profiles } : {}),
    ...(target.profile !== undefined ? { profile: target.profile } : {}),
  }
}

async function openRam(target: Target, options?: OpenOptions): Promise<Open> {
  const mounts: Record<string, RAMVFS | [RAMVFS, MountMode]> = {}
  for (const m of target.mounts) {
    const backend = m.backend
    const vfs =
      backend === 'command-service' ||
      backend === 'metadata-service' ||
      backend === 'private-search-service' ||
      backend === 'limited-search-service'
        ? new CommandService(backend)
        : new RAMVFS({ capacity: options?.capacity?.[m.path] ?? null })
    if (m.caches_reads === true) (vfs as unknown as { cachesReads: boolean }).cachesReads = true
    for (const [relative, text] of Object.entries(m.files ?? {})) {
      const path = PathSpec.fromStrPath('/' + relative)
      await vfs.mkdir(path.parent, true)
      await vfs.write(path, new TextEncoder().encode(text))
    }
    mounts[m.path] =
      m.mode === 'read' ? [vfs, MountMode.READ] : m.mode === 'exec' ? [vfs, MountMode.EXEC] : vfs
  }
  const unknown = Object.keys(options?.capacity ?? {}).filter((p) => !(p in mounts))
  if (unknown.length > 0) throw new Error(`mount_capacity names no mount: ${unknown.join(', ')}`)
  const secretsEnv = target.secrets !== undefined ? buildSecretsEnv(target.secrets) : null
  const store = jobStoreFor(target)
  const cache = cacheFor(target)
  const tools =
    target.service === 'mcp'
      ? await mcpTools(target)
      : target.service === 'openapi'
        ? await openapiTools(target)
        : undefined
  const ws = new Workspace(mounts, {
    ...WORKSPACE_OPTIONS,
    ...(tools !== undefined ? { tools } : {}),
    ...(store !== undefined ? { store } : {}),
    ...(cache !== undefined ? { cache } : {}),
    ...(secretsEnv !== null ? { env: secretsEnv.env } : {}),
    ...(target.system_time !== undefined ? { systemTime: target.system_time } : {}),
    ...(target.max_memory !== undefined ? { maxMemory: target.max_memory } : {}),
    ...permissionOptions(target),
  })
  installLocalClis(ws, target)
  if (target.service === 'linear' && target.clis?.includes('tracker') === true) {
    const { graphql } = await resetLinear()
    await ws.addTools({
      tracker: {
        source: {
          graphql: readFileSync(join(integRoot(), 'tools/graphql/team-issues.graphql'), 'utf8'),
        },
        config: { base_url: graphql, headers: { Authorization: 'integ-key' } },
      },
    })
  }
  const tavily = target.service === 'tavily' ? await installTavily(ws) : null
  const hubspot = target.service === 'hubspot' ? await installHubSpot(ws) : null
  const cleanup = async (): Promise<void> => {
    await ws.close()
    await tavily?.close()
    await hubspot?.close()
    // Battery keys must not accumulate in the shared redis db.
    await store?.execution(ws.workspaceId).clear()
    await store?.close()
    await secretsEnv?.cleanup()
  }
  return {
    ws: ws as unknown as ExecWorkspace,
    cleanup,
    ...(hubspot ? { faults: hubspot.endpoint } : {}),
  }
}

async function openDisk(target: Target, options?: OpenOptions): Promise<Open> {
  // Made and seeded once per open, then mounted by every workspace built from
  // it: a consistency case's shadow writes into the folder the read workspace
  // mounts, the way another process sees the same disk. Each case opens with
  // its own roots, so nothing carries over between cases.
  const roots: string[] = []
  const modePaths: string[] = []
  const mountRoots = target.mounts.map((m) => {
    const root = mkdtempSync(join(tmpdir(), 'mirage-integ-disk-'))
    roots.push(root)
    if (!m.host_fixture) return root
    const fixtures = join(integRoot(), 'fixtures')
    const fixture = JSON.parse(readFileSync(join(fixtures, m.host_fixture + '.json'), 'utf8')) as {
      files: Record<string, string>
      directories: string[]
      symlinks: Record<string, string>
      build?: string
      modes?: Record<string, number>
    }
    for (const [relative, text] of Object.entries(fixture.files)) {
      const full = join(root, relative)
      mkdirSync(dirname(full), { recursive: true })
      writeFileSync(full, text)
    }
    for (const relative of fixture.directories) mkdirSync(join(root, relative), { recursive: true })
    for (const [relative, link] of Object.entries(fixture.symlinks))
      symlinkSync(link, join(root, relative))
    if (fixture.build !== undefined)
      execFileSync('bash', [join(fixtures, fixture.build), root], { stdio: 'inherit' })
    const modes = Object.entries(fixture.modes ?? {}).sort(([a], [b]) => a.localeCompare(b))
    for (const [relative, mode] of [...modes].reverse()) chmodSync(join(root, relative), mode)
    for (const [relative] of modes) modePaths.push(join(root, relative))
    return join(root, 'root')
  })
  const build = (): Record<string, DiskVFS | [DiskVFS, MountMode]> => {
    const mounts: Record<string, DiskVFS | [DiskVFS, MountMode]> = {}
    target.mounts.forEach((m, i) => {
      const capacity = m.config?.capacity
      if (
        capacity !== undefined &&
        capacity !== null &&
        typeof capacity !== 'number' &&
        typeof capacity !== 'string'
      ) {
        throw new Error('disk: capacity must be a number or string')
      }
      const vfs = new DiskVFS({ root: mountRoots[i] ?? '', capacity: capacity ?? null })
      mounts[m.path] = m.mode === 'read' ? [vfs, MountMode.READ] : vfs
    })
    return mounts
  }
  const removeRoots = (): void => {
    for (const full of modePaths) if (existsSync(full)) chmodSync(full, 0o700)
    for (const root of roots) rmSync(root, { recursive: true, force: true })
  }
  if (options === undefined) {
    const ws = new Workspace(build(), { ...WORKSPACE_OPTIONS, ...permissionOptions(target) })
    installLocalClis(ws, target)
    const cleanup = async (): Promise<void> => {
      await ws.close()
      removeRoots()
    }
    return { ws: ws as unknown as ExecWorkspace, cleanup }
  }
  const opened = openWorkspaces(build, options)
  const cleanup = async (): Promise<void> => {
    await opened.closeAll()
    removeRoots()
  }
  return { ws: opened.ws, shadow: opened.shadow, cleanup }
}

async function openSql(target: Target, options?: OpenOptions): Promise<Open> {
  // One SQLite file a database name, made once per open: mounts naming one
  // database share its file, and a consistency case's shadow opens the files
  // the read workspace mounts. Each case opens with its own folder.
  const dir = mkdtempSync(join(tmpdir(), 'mirage-integ-sql-'))
  const build = (): Record<string, SqlVFS | [SqlVFS, MountMode]> => {
    const mounts: Record<string, SqlVFS | [SqlVFS, MountMode]> = {}
    for (const m of target.mounts) {
      const path = join(dir, `${m.database ?? 'default'}.db`)
      const vfs = new SqlVFS({ path, root: m.root ?? '/' })
      mounts[m.path] = m.mode === 'read' ? [vfs, MountMode.READ] : vfs
    }
    return mounts
  }
  const removeDir = (): void => {
    rmSync(dir, { recursive: true, force: true })
  }
  if (options === undefined) {
    const ws = new Workspace(build(), {
      ...WORKSPACE_OPTIONS,
      ...permissionOptions(target),
      maxMemory: target.max_memory ?? null,
    })
    installLocalClis(ws, target)
    const cleanup = async (): Promise<void> => {
      await ws.close()
      removeDir()
    }
    return { ws: ws as unknown as ExecWorkspace, cleanup }
  }
  const opened = openWorkspaces(build, options)
  const cleanup = async (): Promise<void> => {
    await opened.closeAll()
    removeDir()
  }
  return { ws: opened.ws, shadow: opened.shadow, cleanup }
}

async function openRedis(target: Target): Promise<Open> {
  const id = runId()
  const mounts: Record<string, RedisVFS> = {}
  for (const m of target.mounts) {
    // keyspace_of reopens another mount's keys through the other loopback
    // spelling of REDIS_URL: one keyspace that must still read as one store.
    const owner = m.keyspace_of ?? m.path
    const safe = owner.replace(/\/+/g, '-').replace(/^-|-$/g, '') || 'root'
    const alias = new URL(REDIS_URL)
    const other = LOOPBACK_SWAP[alias.hostname]
    if (other !== undefined) alias.hostname = other
    const url = m.keyspace_of === undefined || other === undefined ? REDIS_URL : alias.href
    mounts[m.path] = new RedisVFS({ url, keyPrefix: `mirage-integ-${id}-${safe}` })
  }
  const ws = new Workspace(mounts, WORKSPACE_OPTIONS)
  return { ws: ws as unknown as ExecWorkspace, cleanup: () => ws.close() }
}

async function openOpfs(target: Target): Promise<Open> {
  const restoreNav = installFakeNavigator(() => makeMockRoot())
  const mounts: Record<string, OPFSVFS | [OPFSVFS, MountMode]> = {}
  target.mounts.forEach((m, i) => {
    const vfs = i === 0 ? new OPFSVFS() : new OPFSVFS({ root: `xm${String(i)}` })
    mounts[m.path] =
      m.mode === 'read' ? [vfs, MountMode.READ] : m.mode === 'exec' ? [vfs, MountMode.EXEC] : vfs
  })
  const ws = new BrowserWorkspace(mounts, WORKSPACE_OPTIONS)
  const cleanup = async (): Promise<void> => {
    await ws.close()
    restoreNav()
  }
  return { ws: ws as unknown as ExecWorkspace, cleanup }
}

async function openGridfs(target: Target, options?: OpenOptions): Promise<Open> {
  const id = runId()
  const uri = MONGODB_URI
  const database = `mirage_integ_${id}`
  const build = (): MountMap => {
    const mounts: Record<string, GridFSVFS> = {}
    for (const m of target.mounts) {
      mounts[m.path] = new GridFSVFS({
        uri,
        database,
        bucket: String(m.bucket),
        keyPrefix: m.prefix,
      })
    }
    return mounts
  }
  const opened = openWorkspaces(build, options)
  const cleanup = async (): Promise<void> => {
    await opened.closeAll()
    const { MongoClient } = await import('mongodb')
    const client = new MongoClient(uri)
    try {
      await client.db(database).dropDatabase()
    } finally {
      await client.close()
    }
  }
  return { ws: opened.ws, shadow: opened.shadow, cleanup }
}

// No subprocess and no CI setup: the fake is a fake now and this host is
// already a node process, so it starts in-process on an ephemeral port. The
// token is per-run because the fake reads it as its tenant.
async function openDatabricksVolume(target: Target): Promise<Open> {
  // Imported here rather than at the top of the file, because this module is
  // loaded for every target. See the eslint rule in integ/eslint.config.js.
  const { databricksSim } = await import('../../../../world/typescript/src/sims/databricks/sim.ts')
  const server = await startFake(databricksSim, { fixtureRoot: join(integRoot(), 'fixtures') })
  const endpoint = server.endpoint
  const id = runId()
  const token = `integ-${id}`
  const mounts: Record<string, DatabricksVolumeVFS> = {}
  for (const m of target.mounts) {
    const volume = `mirage-integ-${id}-${String(m.volume)}`
    const rootPath = m.prefix ?? '/'
    const root = `/Volumes/main/default/${volume}${rootPath === '/' ? '' : `/${rootPath}`}`
    const created = await fetch(`${endpoint}/api/2.0/fs/directories${root}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${token}` },
    })
    if (!created.ok) throw new Error(`databricks mkdir root failed: ${String(created.status)}`)
    mounts[m.path] = await DatabricksVolumeVFS.create({
      catalog: 'main',
      schema: 'default',
      volume,
      rootPath,
      host: endpoint,
      token,
      timeout: 30,
    })
  }
  const ws = new Workspace(mounts, WORKSPACE_OPTIONS)
  const cleanup = async (): Promise<void> => {
    await ws.close()
    await server.close()
  }
  return { ws: ws as unknown as ExecWorkspace, cleanup }
}

function objectStorageVfs(name: string, bucket: string, keyPrefix: string | undefined): S3VFS {
  if (S3_ENDPOINT === undefined) throw new Error('s3 target requires S3_ENDPOINT')
  const common = {
    bucket,
    region: S3_REGION,
    endpoint: S3_ENDPOINT,
    accessKeyId: S3_ACCESS,
    secretAccessKey: S3_SECRET,
    ...(keyPrefix !== undefined ? { keyPrefix } : {}),
  }
  if (name === 's3') return new S3VFS({ ...common, forcePathStyle: true })
  if (name === 'aliyun') return new AliyunVFS({ ...common, forcePathStyle: true })
  if (name === 'backblaze') return new BackblazeVFS({ ...common, forcePathStyle: true })
  if (name === 'ceph') return new CephVFS(common)
  if (name === 'digitalocean') {
    return new DigitalOceanVFS({ ...common, forcePathStyle: true })
  }
  if (name === 'gcs') return new GCSVFS({ ...common, forcePathStyle: true })
  if (name === 'minio') return new MinIOVFS(common)
  if (name === 'oci') return new OCIVFS({ ...common, namespace: 'integ' })
  if (name === 'qingstor') return new QingStorVFS({ ...common, forcePathStyle: true })
  if (name === 'r2') return new R2VFS({ ...common, forcePathStyle: true })
  if (name === 'scaleway') return new ScalewayVFS({ ...common, forcePathStyle: true })
  if (name === 'seaweedfs') return new SeaweedFSVFS(common)
  if (name === 'supabase') return new SupabaseVFS(common)
  if (name === 'tencent') return new TencentVFS({ ...common, forcePathStyle: true })
  if (name === 'wasabi') return new WasabiVFS({ ...common, forcePathStyle: true })
  throw new Error(`unknown object storage VFS: ${name}`)
}

function deniedEnv(name: string): string {
  const value = process.env[name]
  if (!value) throw new Error(`s3-denied target requires ${name}`)
  return value
}

// The reader from integ/fixtures/s3/v1/policies.jsonl lists every key in the
// simworld/s3 fixture bucket but is refused GetObject on one. The fixture
// owns the bucket and any secret stands in for the reader's.
function openS3Denied(target: Target, options?: OpenOptions): Open {
  const build = (): MountMap => {
    const mounts: MountMap = {}
    for (const m of target.mounts) {
      const vfs = new S3VFS({
        bucket: deniedEnv('S3_DENIED_BUCKET'),
        region: S3_REGION,
        endpoint: deniedEnv('S3_DENIED_ENDPOINT'),
        accessKeyId: deniedEnv('S3_DENIED_ACCESS_KEY_ID'),
        secretAccessKey: S3_SECRET,
        forcePathStyle: true,
        ...(m.prefix !== undefined ? { keyPrefix: m.prefix } : {}),
      })
      mounts[m.path] =
        m.mode === 'read' ? [vfs, MountMode.READ] : m.mode === 'exec' ? [vfs, MountMode.EXEC] : vfs
    }
    return mounts
  }
  const opened = openWorkspaces(build, options)
  return { ws: opened.ws, shadow: opened.shadow, cleanup: () => opened.closeAll() }
}

async function openS3(target: Target, options?: OpenOptions): Promise<Open> {
  if (target.service === 's3-denied') return openS3Denied(target, options)
  if (!S3_ENDPOINT) throw new Error('s3 target requires S3_ENDPOINT')
  const id = runId()
  const client = new S3Client({
    region: S3_REGION,
    endpoint: S3_ENDPOINT,
    forcePathStyle: true,
    credentials: { accessKeyId: S3_ACCESS, secretAccessKey: S3_SECRET },
  })
  const buckets = new Set<string>()
  const bucketFor = async (m: Mount): Promise<string> => {
    const name = `mirage-integ-${id}-${String(m.bucket)}`
    if (!buckets.has(name)) {
      await client.send(new CreateBucketCommand({ Bucket: name }))
      buckets.add(name)
    }
    return name
  }
  // Bucket names resolve once (creating them on the way); building the mounts
  // is then pure, so a shadow workspace can be built over the same buckets.
  const resolved: [string, Mount][] = []
  for (const m of target.mounts) resolved.push([await bucketFor(m), m])
  const build = (): MountMap => {
    const mounts: MountMap = {}
    for (const [bucket, m] of resolved) {
      const vfs = objectStorageVfs(m.vfs, bucket, m.prefix)
      mounts[m.path] =
        m.mode === 'read' ? [vfs, MountMode.READ] : m.mode === 'exec' ? [vfs, MountMode.EXEC] : vfs
    }
    return mounts
  }
  const opened = openWorkspaces(build, options)
  const cleanup = async (): Promise<void> => {
    await opened.closeAll()
    for (const bucket of buckets) {
      let token: string | undefined
      do {
        const listed = await client.send(
          new ListObjectsV2Command({ Bucket: bucket, ContinuationToken: token }),
        )
        for (const obj of listed.Contents ?? []) {
          if (obj.Key) await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: obj.Key }))
        }
        token = listed.IsTruncated ? listed.NextContinuationToken : undefined
      } while (token)
      await client.send(new DeleteBucketCommand({ Bucket: bucket }))
    }
    client.destroy()
  }
  return { ws: opened.ws, shadow: opened.shadow, cleanup }
}

function nextcloudUrl(): string {
  if (NEXTCLOUD_URL === undefined || NEXTCLOUD_URL === '') {
    throw new Error('nextcloud target requires NEXTCLOUD_URL')
  }
  return NEXTCLOUD_URL.endsWith('/') ? NEXTCLOUD_URL : `${NEXTCLOUD_URL}/`
}

// Each mount roots in a folder of this run's own, made and removed through a
// mount of the account's root, as python's NextcloudService does: a case
// leaves what it wrote behind and the run's teardown removes it all at once.
async function openNextcloud(target: Target): Promise<Open> {
  const url = nextcloudUrl()
  const base = `mirage-integ-${runId()}`
  const adminVfs = new NextcloudVFS({
    url,
    username: NEXTCLOUD_USERNAME,
    password: NEXTCLOUD_PASSWORD,
  })
  const admin = new Workspace({ '/admin': adminVfs }, { mode: MountMode.WRITE })
  const paths = target.mounts.map((m) => `/admin/${base}/${String(m.root)}`).join(' ')
  await adminExec(admin, `mkdir -p ${paths}`)
  const mounts: Record<string, NextcloudVFS> = {}
  for (const mount of target.mounts) {
    mounts[mount.path] = new NextcloudVFS({
      url: `${url}${base}/${encodeURIComponent(String(mount.root))}/`,
      username: NEXTCLOUD_USERNAME,
      password: NEXTCLOUD_PASSWORD,
    })
  }
  const ws = new Workspace(mounts, WORKSPACE_OPTIONS)
  const cleanup = async (): Promise<void> => {
    try {
      await ws.close()
    } finally {
      try {
        await adminVfs.rmR(PathSpec.fromStrPath(`/${base}`))
      } finally {
        await admin.close()
      }
    }
  }
  return { ws: ws as unknown as ExecWorkspace, cleanup }
}

const EMAIL_IMAP_PORT = Number(process.env.EMAIL_IMAP_PORT ?? '3143')
const EMAIL_SMTP_PORT = Number(process.env.EMAIL_SMTP_PORT ?? '3025')
const EMAIL_USERNAME = 'integ@example.com'
// Two more accounts. The mount keeps the primary; the renamed CLI installs h1
// and h2 hold these two, so the mount and the CLIs never share an account.
const EMAIL_USERNAME_ALPHA = 'alpha@example.com'
const EMAIL_USERNAME_BETA = 'beta@example.com'
// The tenants the fake seeds, which are the local parts of the three addresses
// above. One served domain, so the local part is the whole identity.
const EMAIL_ACCOUNTS = ['integ', 'alpha', 'beta']
// The directory the shared mail manifest lives in, and the one the fake expands
// from. A target names `email/v1`; the fake takes fixture NAMES, never paths,
// so the prefix is checked off here rather than passed through.
const EMAIL_MANIFEST_DIR = 'email'

function emailManifestName(mail: string): string {
  const prefix = `${EMAIL_MANIFEST_DIR}/`
  if (!mail.startsWith(prefix)) {
    throw new Error(`email target mail=${mail} must live under ${prefix}`)
  }
  return mail.slice(prefix.length)
}
// Doubles as the workspace id on the fake notion server.
const NOTION_TOKEN = 'integ-test'

// The mail fake is external and shared, and it is not GreenMail: the IMAP
// PASSWORD is the run, so two runs log in at the same address with the same
// username and see different mail. GreenMail cannot do that at all -- one
// account is one mailbox for every caller of the process -- which is why a run
// had to purge the whole server between targets and why the two hosts could
// never share one.
//
// Seeding is server-side. The fake reads the same shared manifest this adapter
// used to walk, so there is no IMAP APPEND loop here and no account
// provisioning: one POST states the accounts and the scenario.
async function openEmail(target: Target): Promise<Open> {
  const host = process.env.EMAIL_HOST
  if (host === undefined || host === '') throw new Error('email target requires EMAIL_HOST')
  const base = process.env.MAIL_URL
  if (base === undefined || base === '') throw new Error('email target requires MAIL_URL')
  // The run id, which every account authenticates with. Harness-side on both
  // arms and in no task file, exactly as the mount password was.
  const password = runId()
  const body: Record<string, unknown> = { tenants: EMAIL_ACCOUNTS }
  if (target.mail !== undefined) {
    body.extras = { manifest: emailManifestName(target.mail) }
  }
  const reset = await fetch(`${base.replace(/\/$/, '')}/_run/${password}/reset`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!reset.ok) throw new Error(`mail reset failed: ${String(reset.status)}`)
  const mounts: Record<string, EmailVFS | RAMVFS> = {}
  for (const m of target.mounts) {
    if (m.vfs === 'ram') {
      mounts[m.path] = new RAMVFS()
      continue
    }
    mounts[m.path] = new EmailVFS({
      imapHost: host,
      imapPort: EMAIL_IMAP_PORT,
      smtpHost: host,
      smtpPort: EMAIL_SMTP_PORT,
      username: EMAIL_USERNAME,
      password,
      useSsl: false,
      maxMessages: 200,
    })
  }
  const ws = new Workspace(mounts, { ...WORKSPACE_OPTIONS, ...permissionOptions(target) })
  // Every registerCli in this file installs the same snake_case block
  // the Python runner does, so the cli facet proves one YAML config
  // serves both hosts rather than only that each host has some config
  // it accepts. The registry camelizes onto declared fields.
  // h1 and h2 are the same spec installed twice: two head words, two
  // accounts, and neither shares the mount's account, so a line's
  // behavior proves which config it ran under. h2 signs in with an access
  // token, SASL XOAUTH2 on both arms, which the fake reads where a password
  // is, so the run is its token.
  const server = {
    imap_host: host,
    imap_port: EMAIL_IMAP_PORT,
    smtp_host: host,
    smtp_port: EMAIL_SMTP_PORT,
    use_ssl: false,
    trash_folder: 'Trash',
  }
  const integ = { ...server, username: EMAIL_USERNAME, password }
  const alpha = { ...integ, username: EMAIL_USERNAME_ALPHA }
  const beta = { ...server, username: EMAIL_USERNAME_BETA, access_token: password }
  const installs: Record<string, Record<string, unknown>> = {
    himalaya: integ,
    h1: alpha,
    h2: beta,
  }
  for (const name of target.clis ?? []) {
    const config = installs[name]
    if (config === undefined) throw new Error(`email target: unknown cli ${name}`)
    ws.registerCli(name, HIMALAYA, config)
  }
  return { ws: ws as unknown as ExecWorkspace, cleanup: () => ws.close() }
}

async function openHf(target: Target, options?: OpenOptions): Promise<Open> {
  let endpoint = process.env.HF_URL ?? ''
  while (endpoint.endsWith('/')) endpoint = endpoint.slice(0, -1)
  if (endpoint === '') throw new Error('hf target requires HF_URL')
  // Each run takes its own ACCOUNT on the shared fake. The client sends the
  // user's token verbatim on every Hub call, so the token IS the account,
  // which replaces naming the bucket `integ/<runid>-<mount>` inside one shared
  // process: that isolated runs only as far as a name collision, and a bucket
  // named after the run is not a name any real deployment would carry.
  const token = `integ-hf-${runId()}`
  const build = (): MountMap => {
    const mounts: Record<string, HfBucketsVFS> = {}
    for (const m of target.mounts) {
      // Buckets auto-create on first touch, exactly as a real one does for a
      // namespace the token owns.
      mounts[m.path] = new HfBucketsVFS({
        bucket: `integ/${String(m.bucket)}`,
        token,
        endpoint,
        keyPrefix: m.prefix,
      })
    }
    return mounts
  }
  const opened = openWorkspaces(build, options)
  return { ws: opened.ws, shadow: opened.shadow, cleanup: opened.closeAll }
}

async function openHfHub(target: Target, options?: OpenOptions): Promise<Open> {
  let endpoint = process.env.HF_HUB_URL ?? ''
  while (endpoint.endsWith('/')) endpoint = endpoint.slice(0, -1)
  if (endpoint === '') throw new Error('hf-hub target requires HF_HUB_URL')
  // The token IS the tenant here, as it is for the hf buckets fake: the client
  // sends it verbatim on every Hub call and the fake reads it off
  // Authorization, so a per-run token isolates two runs against one server.
  const token = `integ-hfhub-${runId()}`
  // Not optional, unlike every object-store fake here. A Hub mount NAMES a
  // repository and mounting never creates one, so the repositories the target
  // mounts have to exist before the mount is built. File CONTENT still arrives
  // the ordinary way, through each mount's own `fixture:` seed, which writes
  // over the VFS's commit path rather than behind it. Once, before any build:
  // the shadow workspace reads the same repositories, not a reset copy.
  const reset = await fetch(`${endpoint}/reset`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ tenants: [token], fixture: 'v1' }),
  })
  if (!reset.ok) throw new Error(`hf-hub /reset failed: ${String(reset.status)}`)
  // Every kind is named, and an unrecognized one throws. The three differ
  // only by the `repo_type` they send, so falling back to models for an
  // unknown name does not fail: it silently exercises the wrong endpoints
  // and reports the models implementation as the one under test.
  const kinds = {
    hf_models: HfModelsVFS,
    hf_datasets: HfDatasetsVFS,
    hf_spaces: HfSpacesVFS,
  }
  const hubMount = (m: Mount): HfModelsVFS | HfDatasetsVFS | HfSpacesVFS => {
    // A Hub mount NAMES a repository, so an absent one is a broken target
    // rather than a default: `repoId: ''` would reach the fake as a request
    // for the repository called nothing.
    if (m.repo === undefined) throw new Error(`hf-hub mount ${m.path} needs a repo`)
    const config = {
      repoId: m.repo,
      token,
      endpoint,
      ...(m.prefix !== undefined ? { keyPrefix: m.prefix } : {}),
    }
    const kind = kinds[m.vfs as keyof typeof kinds] as
      | (new (c: typeof config) => HfModelsVFS | HfDatasetsVFS | HfSpacesVFS)
      | undefined
    if (kind === undefined) throw new Error(`hf-hub cannot mount ${m.vfs}`)
    return new kind(config)
  }
  const build = (): MountMap => {
    const mounts: Record<string, HfModelsVFS | HfDatasetsVFS | HfSpacesVFS | RAMVFS> = {}
    for (const m of target.mounts) mounts[m.path] = m.vfs === 'ram' ? new RAMVFS() : hubMount(m)
    return mounts
  }
  const opened = openWorkspaces(build, options)
  // The CLI rides the workspace the cases run in; the shadow is only ever
  // mutated through, so registering it there too would be dead weight.
  if (target.clis?.includes('hf') === true) {
    ;(opened.ws as unknown as Workspace).registerCli('hf', HF, { token, endpoint })
  }
  // A Hub repo mount is read-only (a write is a commit, the `hf` CLI's verb),
  // so a scenario's out-of-band change is a commit through the backend's own
  // client, against the same repository the read side mounts.
  const mutate = async (path: string, content: Uint8Array): Promise<void> => {
    // The most specific mount owns the path, as the workspace resolves it, so a
    // nested mount listed after its parent still gets its own commits.
    const m = target.mounts
      .filter((x) => path === x.path || path.startsWith(`${rstripSlash(x.path)}/`))
      .sort((a, b) => b.path.length - a.path.length)[0]
    if (m === undefined || m.vfs === 'ram') throw new Error(`hf-hub cannot commit ${path}`)
    const vfs = hubMount(m)
    const rel = path.slice(rstripSlash(m.path).length)
    try {
      await hubCommit(vfs.accessor, {
        additions: [{ path: vfs.accessor.repoPath(rel), data: content }],
      })
    } finally {
      await vfs.close()
    }
  }
  // A deletion is a commit too, one naming the file it removes.
  const remove = async (path: string): Promise<void> => {
    const m = target.mounts
      .filter((x) => path === x.path || path.startsWith(`${rstripSlash(x.path)}/`))
      .sort((a, b) => b.path.length - a.path.length)[0]
    if (m === undefined || m.vfs === 'ram') throw new Error(`hf-hub cannot delete ${path}`)
    const vfs = hubMount(m)
    const rel = path.slice(rstripSlash(m.path).length)
    try {
      await hubCommit(vfs.accessor, { deletions: [vfs.accessor.repoPath(rel)] })
    } finally {
      await vfs.close()
    }
  }
  return { ws: opened.ws, shadow: opened.shadow, mutate, remove, cleanup: opened.closeAll }
}

// The seeding calls have to reach the SAME account the mount will read, and
// on this fake the account is the bearer token, so it is a parameter rather
// than a constant.
const boxAuth = (token: string): Record<string, string> => ({ Authorization: `Bearer ${token}` })

async function boxCreateWebLink(
  endpoint: string,
  token: string,
  parentId: string,
  name: string,
  url: string,
): Promise<void> {
  const r = await fetch(`${endpoint}/2.0/web_links`, {
    method: 'POST',
    headers: { ...boxAuth(token), 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, url, parent: { id: parentId } }),
  })
  if (r.status !== 201) throw new Error(`box web_link seed failed: ${String(r.status)}`)
}

async function boxCreateFolder(
  endpoint: string,
  token: string,
  parentId: string,
  name: string,
): Promise<string> {
  const r = await fetch(`${endpoint}/2.0/folders`, {
    method: 'POST',
    headers: { ...boxAuth(token), 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, parent: { id: parentId } }),
  })
  if (r.status === 201) return ((await r.json()) as { id: string }).id
  if (r.status === 409) {
    const list = await fetch(`${endpoint}/2.0/folders/${parentId}/items?limit=1000`, {
      headers: boxAuth(token),
    })
    const items = ((await list.json()) as { entries: { id: string; name: string; type: string }[] })
      .entries
    const hit = items.find((e) => e.type === 'folder' && e.name === name)
    if (hit) return hit.id
  }
  throw new Error(`box folder create ${name} -> ${String(r.status)}`)
}

async function boxUpload(
  endpoint: string,
  token: string,
  folderId: string,
  name: string,
  content: Uint8Array,
): Promise<void> {
  const form = new FormData()
  form.set('attributes', JSON.stringify({ name, parent: { id: folderId } }))
  form.set('file', new Blob([content]), name)
  const r = await fetch(`${endpoint}/2.0/files/content`, {
    method: 'POST',
    headers: boxAuth(token),
    body: form,
  })
  if (r.status !== 201) throw new Error(`box upload ${name} -> ${String(r.status)}`)
}

async function openBox(target: Target, options?: OpenOptions): Promise<Open> {
  let endpoint = process.env.BOX_URL ?? ''
  while (endpoint.endsWith('/')) endpoint = endpoint.slice(0, -1)
  if (endpoint === '') throw new Error('box target requires BOX_URL')
  // Each run takes its own ACCOUNT on the shared fake. The vendor's
  // developer-token flow sends a pre-fetched access token verbatim, so the
  // token IS the account and no mirage-only header is involved.
  const token = `integ-box-${runId()}`
  const root = integRoot()
  const folders: Record<string, string> = {}
  for (const m of target.mounts) {
    // The fixture is uploaded over the Box API rather than tee-seeded through
    // the workspace: the folder id becomes the mount root, mirroring how a
    // real Box app scopes to a folder.
    const folderId = await boxCreateFolder(endpoint, token, '0', String(m.folder))
    if (m.seed !== undefined) {
      const base = join(root, 'fixtures', m.seed)
      for (const file of walkFiles(base)) {
        const rel = relative(base, file).split(sep).join('/')
        const parts = rel.split('/')
        let parentId = folderId
        for (const dir of parts.slice(0, -1)) {
          parentId = await boxCreateFolder(endpoint, token, parentId, dir)
        }
        await boxUpload(
          endpoint,
          token,
          parentId,
          parts[parts.length - 1] ?? '',
          new Uint8Array(readFileSync(file)),
        )
      }
    }
    if (m.seed === 'files/v1') {
      // A weblink beside the fixture: sizeless and content-free, so
      // listings must hide it and a direct stat must ENOENT.
      await boxCreateWebLink(endpoint, token, folderId, 'homepage', 'https://example.com/')
    }
    folders[m.path] = folderId
  }
  // Seeding runs once; each workspace, the shadow a scenario mutates through
  // included, gets its own BoxVFS over the same folders.
  const build = (): MountMap => {
    const mounts: Record<string, BoxVFS> = {}
    for (const [path, folderId] of Object.entries(folders)) {
      mounts[path] = new BoxVFS({
        accessToken: token,
        endpoint,
        rootFolderId: folderId,
      })
    }
    return mounts
  }
  const opened = openWorkspaces(build, options)
  return {
    ws: opened.ws,
    shadow: opened.shadow,
    cleanup: () => opened.closeAll(),
    faults: `${endpoint}?_tenant=${token}`,
  }
}

async function openDropbox(target: Target, options?: OpenOptions): Promise<Open> {
  // Mounts sharing a `bucket` share one fake ACCOUNT (the -root target mounts
  // three rootPath subfolders of a single account, mirroring s3-prefix's
  // shared bucket); distinct buckets get isolated accounts. An account is a
  // tenant on the one shared server rather than a server of its own: the fake
  // echoes the refresh token back from /oauth2/token as the access token, so
  // the account rides the ordinary Authorization header the Dropbox RPC layer
  // already sends. The run id is part of the token so two runs against the
  // same shared server cannot see each other's writes.
  let endpoint = process.env.DROPBOX_URL ?? ''
  while (endpoint.endsWith('/')) endpoint = endpoint.slice(0, -1)
  if (endpoint === '') throw new Error('dropbox target requires DROPBOX_URL')
  const id = runId()
  const build = (): MountMap => {
    const mounts: Record<string, DropboxVFS> = {}
    for (const m of target.mounts) {
      const account = String(m.bucket ?? stripSlash(String(m.path)))
      mounts[m.path] = new DropboxVFS({
        clientId: 'integ-client',
        clientSecret: 'integ-secret',
        refreshToken: `${id}-${account}`,
        endpoint,
        ...(m.root !== undefined ? { rootPath: m.root } : {}),
      })
    }
    return mounts
  }
  const first = target.mounts[0]
  const tenant = `${id}-${String(first?.bucket ?? stripSlash(String(first?.path ?? '')))}`
  const opened = openWorkspaces(build, options)
  return {
    ws: opened.ws,
    shadow: opened.shadow,
    cleanup: () => opened.closeAll(),
    faults: `${endpoint}?_tenant=${tenant}`,
  }
}

// The Graph service root, shared by the onedrive and the sharepoint targets:
// OneDrive for Business is SharePoint underneath and one fake serves both.
// This used to be a PYTHON SUBPROCESS started from the TypeScript runner, one
// per target; it is now the same external server the python host talks to.
function graphBase(): string {
  let base = process.env.ONEDRIVE_URL ?? ''
  while (base.endsWith('/')) base = base.slice(0, -1)
  if (base === '') throw new Error('onedrive target requires ONEDRIVE_URL')
  return base
}

// Which drives a SharePoint site has is deployment state, and real Graph has
// no endpoint that creates one, so the fake takes a declaration on a route of
// its own. It replaces the `SIMWORLD_GRAPH_DRIVES` env the subprocess read at
// launch, which a shared server cannot have: the drives belong to this run's
// account, not to the process.
async function declareDrive(base: string, token: string, drive: string): Promise<void> {
  const resp = await fetch(`${base}/drives/${encodeURIComponent(drive)}`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${token}` },
  })
  if (!resp.ok) throw new Error(`sharepoint drive ${drive} -> ${String(resp.status)}`)
}

async function makePrefix(
  base: string,
  token: string,
  drive: string,
  prefix: string,
): Promise<void> {
  let parent = ''
  for (const name of stripSlash(prefix).split('/')) {
    if (name === '') continue
    // One level at a time: Graph's mkdir 404s when the parent is missing, and
    // `replace` on a folder returns the existing one with its children intact,
    // which is what makes this idempotent across the two mounts of
    // sharepoint-prefix that share a `team/reports` ancestor.
    const stem = `${base}/drives/${encodeURIComponent(drive)}/root`
    const url = parent === '' ? `${stem}/children` : `${stem}:/${parent}:/children`
    const resp = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name,
        folder: {},
        '@microsoft.graph.conflictBehavior': 'replace',
      }),
    })
    if (!resp.ok) throw new Error(`sharepoint mkdir ${name} -> ${String(resp.status)}`)
    parent = parent === '' ? name : `${parent}/${name}`
  }
}

async function openOneDrive(target: Target, options?: OpenOptions): Promise<Open> {
  // Each target takes its own Graph ACCOUNT, carried by the access token the
  // client already sends on every call, so two runs against the one shared
  // server cannot see each other's writes.
  const base = graphBase()
  const token = `${runId()}-${target.id}`
  const build = (): MountMap => {
    const mounts: Record<string, OneDriveVFS> = {}
    for (const mount of target.mounts) {
      mounts[mount.path] = new OneDriveVFS({
        accessToken: token,
        graphBaseUrl: base,
        ...(mount.prefix !== undefined ? { keyPrefix: mount.prefix } : {}),
      })
    }
    return mounts
  }
  const opened = openWorkspaces(build, options)
  return {
    ws: opened.ws,
    shadow: opened.shadow,
    cleanup: () => opened.closeAll(),
    faults: `${base}?_tenant=${token}`,
  }
}

// The Graph OneNote fake (world/typescript/src/sims/onenote/). Each target takes its own
// account, read off the bearer token the client sends on every call, and a
// /reset naming that token seeds it with integ/fixtures/onenote/v1/.
async function openOneNote(target: Target): Promise<Open> {
  let base = process.env.ONENOTE_URL ?? ''
  while (base.endsWith('/')) base = base.slice(0, -1)
  if (base === '') throw new Error('onenote target requires ONENOTE_URL')
  const token = `${runId()}-${target.id}`
  const reset = await fetch(`${base}/reset`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ tenants: [token], fixture: 'v1' }),
  })
  if (!reset.ok) throw new Error(`onenote reset failed: ${String(reset.status)}`)
  const mounts: Record<string, OneNoteVFS | RAMVFS> = {}
  for (const m of target.mounts) {
    mounts[m.path] =
      m.vfs === 'ram' ? new RAMVFS() : new OneNoteVFS({ accessToken: token, graphBaseUrl: base })
  }
  const ws = new Workspace(mounts, { ...WORKSPACE_OPTIONS, ...permissionOptions(target) })
  return { ws: ws as unknown as ExecWorkspace, cleanup: () => ws.close() }
}

// The directory under integ/fixtures/ the outlook fake seeds a mailbox from;
// a target's `mail` names one of its fixtures.
const OUTLOOK_FIXTURES = 'outlook'
// The fake's IMAP and SMTP ports, which CI pins beside its Graph port, and the
// instant its clock starts at, so a message himalaya sends lands on a day a
// golden can name.
const OUTLOOK_IMAP_PORT = Number(process.env.OUTLOOK_IMAP_PORT ?? '3145')
const OUTLOOK_SMTP_PORT = Number(process.env.OUTLOOK_SMTP_PORT ?? '3027')
const OUTLOOK_EPOCH = '2026-01-09T09:00:00Z'
const OUTLOOK_USERNAME = 'integ@contoso.com'

// The Graph mail fake (world/typescript/src/sims/outlook/). Each target takes its own
// MAILBOX, read off the bearer token the client sends on every call, and a
// /reset naming that token seeds it with the fixture the target's `mail`
// names.
async function openOutlook(target: Target): Promise<Open> {
  let base = process.env.OUTLOOK_URL ?? ''
  while (base.endsWith('/')) base = base.slice(0, -1)
  if (base === '') throw new Error('outlook target requires OUTLOOK_URL')
  const token = `${runId()}-${target.id}`
  const mail = target.mail ?? `${OUTLOOK_FIXTURES}/v1`
  const prefix = `${OUTLOOK_FIXTURES}/`
  if (!mail.startsWith(prefix)) {
    throw new Error(`outlook target mail=${JSON.stringify(mail)} must live under ${prefix}`)
  }
  const reset = await fetch(`${base}/reset`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      tenants: [token],
      fixture: mail.slice(prefix.length),
      epoch: OUTLOOK_EPOCH,
    }),
  })
  if (!reset.ok) throw new Error(`outlook reset failed: ${String(reset.status)}`)
  const mounts: Record<string, OutlookVFS | RAMVFS> = {}
  for (const m of target.mounts) {
    mounts[m.path] =
      m.vfs === 'ram' ? new RAMVFS() : new OutlookVFS({ accessToken: token, graphBaseUrl: base })
  }
  const ws = new Workspace(mounts, { ...WORKSPACE_OPTIONS, ...permissionOptions(target) })
  // himalaya reaches the mailbox the mount reads over the fake's IMAP and
  // SMTP, signed in with its token (XOAUTH2), as it reaches Outlook. Exchange
  // files a sent message into Sent Items itself, so the install saves no copy
  // of its own.
  const host = new URL(base).hostname
  for (const name of target.clis ?? []) {
    if (name !== 'himalaya') throw new Error(`outlook target: unknown cli ${name}`)
    ws.registerCli(name, HIMALAYA, {
      imap_host: host,
      imap_port: OUTLOOK_IMAP_PORT,
      smtp_host: host,
      smtp_port: OUTLOOK_SMTP_PORT,
      username: OUTLOOK_USERNAME,
      access_token: token,
      use_ssl: false,
      save_copy: false,
    })
  }
  return { ws: ws as unknown as ExecWorkspace, cleanup: () => ws.close() }
}

async function openSharePoint(target: Target, options?: OpenOptions): Promise<Open> {
  const base = graphBase()
  const token = `${runId()}-${target.id}`
  for (const mount of target.mounts) {
    const drive = String(mount.drive)
    await declareDrive(base, token, drive)
    if (mount.prefix !== undefined) await makePrefix(base, token, drive, mount.prefix)
  }
  const build = (): MountMap => {
    const mounts: Record<string, SharePointVFS> = {}
    for (const mount of target.mounts) {
      mounts[mount.path] = new SharePointVFS({
        accessToken: token,
        graphBaseUrl: base,
        site: 'Main',
        drive: mount.drive,
        ...(mount.prefix !== undefined ? { keyPrefix: mount.prefix } : {}),
      })
    }
    return mounts
  }
  const opened = openWorkspaces(build, options)
  return {
    ws: opened.ws,
    shadow: opened.shadow,
    cleanup: () => opened.closeAll(),
    faults: `${base}?_tenant=${token}`,
  }
}

// The fixture's full-access token (integ/fixtures/airtable/v1/). Airtable
// tokens are data in that world rather than tenants, so it is the same value on
// both hosts; the run in the base URL is what keeps them apart.
const AIRTABLE_TOKEN = 'patIntegFullAccess.fake'
// The bases the airtable CLI install is scoped to: the fixture's Roadmap and
// Ops bases, leaving its read-only Archive outside.
const AIRTABLE_CLI_BASES = ['appRoadmapBase001', 'appOpsFinance0002']

async function openAirtable(target: Target): Promise<Open> {
  let base = process.env.AIRTABLE_URL ?? ''
  while (base.endsWith('/')) base = base.slice(0, -1)
  if (base === '') throw new Error('airtable target requires AIRTABLE_URL')
  // Each run takes its own world through a leading `/_run/<id>` segment, so
  // the hosts reset and read concurrently without a shared lane.
  const scoped = `${base}/_run/${runId()}`
  const reset = await fetch(`${scoped}/reset`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  })
  if (!reset.ok) throw new Error(`airtable /reset failed: ${String(reset.status)}`)
  const mounts: Record<string, AirtableVFS | RAMVFS | [AirtableVFS, MountMode]> = {}
  for (const mount of target.mounts) {
    if (mount.vfs === 'ram') {
      mounts[mount.path] = new RAMVFS()
      continue
    }
    // maxReadRecords sits below the fixture's 25-record Backlog so a full
    // read of it is refused while head still answers; the fake meters
    // nothing, so pacing is relaxed to keep the battery quick.
    const vfs = new AirtableVFS({
      token: AIRTABLE_TOKEN,
      baseUrl: `${scoped}/v0`,
      ...(mount.base_ids !== undefined ? { baseIds: mount.base_ids } : {}),
      maxReadRecords: 20,
      requestsPerSecond: 50,
    })
    mounts[mount.path] = mount.mode === 'read' ? [vfs, MountMode.READ] : vfs
  }
  const ws = new Workspace(mounts, WORKSPACE_OPTIONS)
  // The same bounds as the mount, scoped to two of the fixture's three bases
  // so the battery can show a refused one (the Archive).
  if (target.clis?.includes('airtable') === true) {
    ws.registerCli('airtable', AIRTABLE, {
      token: AIRTABLE_TOKEN,
      base_url: `${scoped}/v0`,
      base_ids: AIRTABLE_CLI_BASES,
      max_read_records: 20,
      requests_per_second: 50,
    })
  }
  return { ws: ws as unknown as ExecWorkspace, cleanup: () => ws.close(), faults: scoped }
}

async function openNotion(target: Target): Promise<Open> {
  let base = process.env.NOTION_URL ?? ''
  while (base.endsWith('/')) base = base.slice(0, -1)
  if (base === '') throw new Error('notion target requires NOTION_URL')
  // The TOKEN is the one fixed token every notion run shares, the same one
  // integ/ntn_conformance.ts hands the real ntn binary. No golden prints it:
  // `ntn auth token` refuses, and `ntn whoami` names the workspace seeded on
  // NotionMeta, not the token.
  //
  // The RUN separates the two hosts instead, riding the base URL as a
  // leading `/_run/<id>` segment. That is the only channel available here: the
  // mount hands this URL to NotionVFS and never sees the request, so a
  // header or a `?_run=` query would have to be threaded through the VFS.
  // Each host now gets its own SQLite file under the one shared token, and the
  // two can reset concurrently instead of taking turns.
  const token = NOTION_TOKEN
  const scoped = `${base}/_run/${runId()}`
  const reset = await fetch(`${scoped}/reset`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ tenants: [token] }),
  })
  if (!reset.ok) throw new Error(`notion /reset failed: ${String(reset.status)}`)
  const mounts: Record<string, NotionVFS | RAMVFS | [NotionVFS, MountMode]> = {}
  for (const mount of target.mounts) {
    if (mount.vfs === 'ram') {
      mounts[mount.path] = new RAMVFS()
      continue
    }
    const vfs = new NotionVFS({
      apiKey: token,
      baseUrl: `${scoped}/v1`,
    })
    mounts[mount.path] = mount.mode === 'read' ? [vfs, MountMode.READ] : vfs
  }
  const ws = new Workspace(mounts, {
    ...WORKSPACE_OPTIONS,
    ...(target.max_memory !== undefined ? { maxMemory: target.max_memory } : {}),
  })
  if (target.clis?.includes('ntn') === true) {
    // The same run as the mounts above. The CLI and the mount are two views of
    // one workspace, so pointing them at different runs would give a case that
    // writes with `ntn` and reads through /notion two different worlds.
    ws.registerCli('ntn', NTN, {
      api_key: token,
      base_url: `${scoped}/v1`,
    })
  }
  const cleanup = async (): Promise<void> => {
    await ws.close()
  }
  return { ws: ws as unknown as ExecWorkspace, cleanup, faults: `${scoped}?_tenant=${token}` }
}

const LANCEDB_ROWS: ReadonlyArray<Record<string, unknown>> = [
  { id: 1, label: 'cat', kind: 'big', name: 'a big orange cat' },
  { id: 2, label: 'cat', kind: 'small', name: 'a small grey cat' },
  { id: 3, label: 'dog', kind: 'big', name: 'a big brown dog' },
  { id: 4, label: 'dog', kind: 'small', name: 'a small white dog' },
]

// One group holding far more rows than the window facet's row cap, so a glob
// for a row past the cap can only be answered by narrowing the query.
const LANCEDB_WIDE_CAP = 5

function lancedbWideRows(): Record<string, unknown>[] {
  const rows: Record<string, unknown>[] = []
  for (let i = 0; i < 40; i += 1) {
    rows.push({
      id: `doc-${String(i).padStart(3, '0')}`,
      label: 'all',
      name: `row ${String(i)}`,
      score: i / 2,
      even: i % 2 === 0,
    })
  }
  return rows
}

async function openLancedb(target: Target): Promise<Open> {
  const window = target.facet === 'window'
  const uri = mkdtempSync(join(tmpdir(), 'mirage-integ-lancedb-'))
  const db = await lancedb.connect(uri)
  if (window) await db.createTable('wide', lancedbWideRows())
  else await db.createTable('animals', LANCEDB_ROWS as Record<string, unknown>[])
  const mounts: Record<string, LanceDBVFS | [LanceDBVFS, MountMode]> = {}
  for (const mount of target.mounts) {
    const vfs = window
      ? new LanceDBVFS({
          uri,
          table: 'wide',
          groupBy: ['label'],
          idColumn: 'id',
          titleColumn: 'name',
          maxRows: LANCEDB_WIDE_CAP,
        })
      : new LanceDBVFS({
          uri,
          groupBy: ['label', 'kind'],
          idColumn: 'id',
          titleColumn: 'name',
        })
    mounts[mount.path] = mount.mode === 'read' ? [vfs, MountMode.READ] : vfs
  }
  const ws = new Workspace(mounts, WORKSPACE_OPTIONS)
  installLocalClis(ws, target)
  const cleanup = async (): Promise<void> => {
    await ws.close()
    rmSync(uri, { recursive: true, force: true })
  }
  return { ws: ws as unknown as ExecWorkspace, cleanup }
}

const QDRANT_EMBED_DIM = 8

const QDRANT_ROWS: ReadonlyArray<readonly [number, string, string, string]> = [
  [1, 'cat', 'big', 'a big orange cat'],
  [2, 'cat', 'small', 'a small grey cat'],
  [3, 'dog', 'big', 'a big brown dog'],
  [4, 'dog', 'small', 'a small white dog'],
]

// Far more points than the window facet's row cap, all in one group, and ids
// whose text straddles a scroll page so a narrowed listing has to page.
const QDRANT_WIDE_CAP = 5
const QDRANT_WIDE_POINTS = 600

async function openQdrant(target: Target): Promise<Open> {
  const window = target.facet === 'window'
  const host = process.env.QDRANT_HOST ?? 'localhost'
  const port = Number.parseInt(process.env.QDRANT_PORT ?? '6333', 10)
  const collection = `mirage-integ-${runId()}`
  const client = new QdrantClient({ host, port })
  await client.createCollection(collection, {
    vectors: { size: QDRANT_EMBED_DIM, distance: 'Cosine' },
  })
  if (window) {
    const points = []
    for (let i = 1; i <= QDRANT_WIDE_POINTS; i += 1) {
      points.push({
        id: i,
        vector: Array<number>(QDRANT_EMBED_DIM).fill(0.1),
        payload: { label: 'all', name: `row ${String(i)}` },
      })
    }
    await client.upsert(collection, {
      points: [
        ...points,
        {
          id: '11111111-1111-1111-1111-111111111111',
          vector: Array<number>(QDRANT_EMBED_DIM).fill(0.1),
          payload: { label: 'uuid', name: 'uuid point' },
        },
        {
          id: QDRANT_WIDE_POINTS + 1,
          vector: Array<number>(QDRANT_EMBED_DIM).fill(0.1),
          payload: {
            label: 'keys',
            ['__proto__']: { keep: 'value' },
            constructor: 'constructor value',
            toString: 'toString value',
          },
        },
      ],
    })
  } else {
    await client.upsert(collection, {
      points: QDRANT_ROWS.map(([id, label, kind, name]) => ({
        id,
        vector: Array<number>(QDRANT_EMBED_DIM).fill(0.1),
        payload: { label, kind, name, image_bytes: btoa(`PNG-${String(id)}`) },
      })),
    })
  }
  for (const field of window ? ['label'] : ['label', 'kind']) {
    await client.createPayloadIndex(collection, { field_name: field, field_schema: 'keyword' })
  }
  await new Promise((r) => setTimeout(r, 2000))
  const mounts: Record<string, QdrantVFS | [QdrantVFS, MountMode]> = {}
  for (const mount of target.mounts) {
    const vfs = window
      ? new QdrantVFS({
          host,
          port,
          collection,
          groupBy: ['label'],
          idField: 'id',
          textField: 'name',
          maxRows: QDRANT_WIDE_CAP,
        })
      : new QdrantVFS({
          host,
          port,
          collection,
          groupBy: ['label', 'kind'],
          idField: 'id',
          textField: 'name',
          blobField: 'image_bytes',
          blobExt: 'png',
        })
    mounts[mount.path] = mount.mode === 'read' ? [vfs, MountMode.READ] : vfs
  }
  const ws = new Workspace(mounts, WORKSPACE_OPTIONS)
  installLocalClis(ws, target)
  const cleanup = async (): Promise<void> => {
    await ws.close()
    await new QdrantClient({ host, port }).deleteCollection(collection)
  }
  return { ws: ws as unknown as ExecWorkspace, cleanup }
}

const CHROMA_EMBED_DIM = 8

interface ChromaChunk {
  document: string
  metadata: { page_slug: string; chunk_index: number }
}

interface ChromaSeed {
  path_tree: Record<string, unknown>
  chunks: Record<string, ChromaChunk[]>
}

function chromaEmbedding(position: number): number[] {
  const vector = new Array<number>(CHROMA_EMBED_DIM).fill(0)
  vector[position % CHROMA_EMBED_DIM] = 1
  return vector
}

async function seedChroma(host: string, port: number, collectionName: string): Promise<void> {
  const seed = JSON.parse(
    readFileSync(join(integRoot(), 'server', 'chroma_seed.json'), 'utf8'),
  ) as ChromaSeed
  const encoded = gzipSync(Buffer.from(JSON.stringify(seed.path_tree))).toString('base64')
  const ids = ['__path_tree__']
  const documents = [encoded]
  const metadatas: Record<string, string | number>[] = [{ kind: 'path_tree' }]
  const embeddings = [chromaEmbedding(0)]
  let position = 1
  for (const chunks of Object.values(seed.chunks)) {
    for (const chunk of chunks) {
      ids.push(`${chunk.metadata.page_slug}#${String(chunk.metadata.chunk_index)}`)
      documents.push(chunk.document)
      metadatas.push(chunk.metadata)
      embeddings.push(chromaEmbedding(position))
      position += 1
    }
  }
  const client = new ChromaClient({ host, port })
  const collection = await client.createCollection({
    name: collectionName,
    embeddingFunction: null,
  })
  await collection.add({ ids, documents, metadatas, embeddings })
}

async function openChroma(target: Target): Promise<Open> {
  const host = process.env.CHROMA_HOST ?? 'localhost'
  const port = Number.parseInt(process.env.CHROMA_PORT ?? '8000', 10)
  const collectionName = `mirage-integ-${runId()}`
  await seedChroma(host, port, collectionName)
  const mounts: Record<string, ChromaVFS | [ChromaVFS, MountMode]> = {}
  for (const mount of target.mounts) {
    const vfs = new ChromaVFS({ host, port, collectionName })
    mounts[mount.path] = mount.mode === 'read' ? [vfs, MountMode.READ] : vfs
  }
  const ws = new Workspace(mounts, WORKSPACE_OPTIONS)
  installLocalClis(ws, target)
  const cleanup = async (): Promise<void> => {
    await ws.close()
    await new ChromaClient({ host, port }).deleteCollection({ name: collectionName })
  }
  return { ws: ws as unknown as ExecWorkspace, cleanup }
}

const MONGODB_DB = 'mirage_integ'

const MONGODB_BOOKS: ReadonlyArray<Record<string, unknown>> = [
  { _id: 1, title: 'alpha', author: 'ada', year: 2020, tags: ['fiction', 'classic'], rating: 4.5 },
  { _id: 2, title: 'beta', author: 'ben', year: 2021, tags: ['fiction'], rating: 3.2 },
  { _id: 3, title: 'gamma', author: 'cara', year: 2022, rating: 5.0 },
  { _id: 4, title: 'delta', author: 'ada', year: 2023, tags: ['history'], rating: 4.0 },
  { _id: 5, title: 'epsilon', author: 'ben', year: 2024, rating: 2.5 },
]

const MONGODB_AUTHORS: ReadonlyArray<Record<string, unknown>> = [
  { _id: 1, name: 'ada', books: 2 },
  { _id: 2, name: 'ben', books: 2 },
  { _id: 3, name: 'cara', books: 1 },
]

const MONGODB_BSON_DB = 'mirage_integ_bson'

const MONGODB_UUID = Buffer.from('00112233445566778899aabbccddeeff', 'hex')

const MONGODB_BSON_TYPES: ReadonlyArray<Record<string, unknown>> = [
  {
    _id: 1,
    type: 'decimal',
    a: Decimal128.fromString('1.10'),
    b: Decimal128.fromString('-0'),
    c: Decimal128.fromString('NaN'),
    d: Decimal128.fromString('-Infinity'),
    e: Decimal128.fromString('1E+400'),
  },
  { _id: 2, type: 'uuid', v: new Binary(MONGODB_UUID, 4) },
  { _id: 3, type: 'uuid_legacy', v: new Binary(MONGODB_UUID, 3) },
  {
    _id: 4,
    type: 'dbref',
    a: new DBRef('authors', 1),
    b: new DBRef('authors', 2, 'mirage_integ'),
    c: new DBRef('authors', Long.fromString('9007199254740993') as never),
  },
  {
    _id: 5,
    type: 'date',
    a: new Date(0),
    b: new Date(1577836800123),
    c: new Date(-1),
    d: new Date(253402300799999),
    e: new Date(253402300800000),
    f: new Date(-62135596800001),
  },
  {
    _id: 6,
    type: 'int64',
    a: Long.fromNumber(5),
    b: Long.fromString('9007199254740992'),
    c: Long.fromString('9007199254740993'),
    d: Long.fromString('-9007199254740993'),
    e: Long.MAX_VALUE,
    f: Long.MIN_VALUE,
    constructor: { n: Long.fromString('9007199254740993') },
  },
]

async function seedMongodb(uri: string): Promise<void> {
  const client = new MongoClient(uri)
  await client.connect()
  try {
    const db = client.db(MONGODB_DB)
    await db.dropDatabase()
    // Python seeds floats (BSON double); insert Double so the inferred schema
    // and rendered documents match byte-for-byte across languages.
    await db
      .collection('books')
      .insertMany(MONGODB_BOOKS.map((d) => ({ ...d, rating: new Double(d.rating as number) })))
    await db.collection('authors').insertMany(MONGODB_AUTHORS.map((d) => ({ ...d })))
    await db.createCollection('recent_books', {
      viewOn: 'books',
      pipeline: [{ $match: { year: { $gte: 2022 } } }],
    })
    const bson = client.db(MONGODB_BSON_DB)
    await bson.dropDatabase()
    await bson.collection('types').insertMany(MONGODB_BSON_TYPES.map((d) => ({ ...d })))
  } finally {
    await client.close()
  }
}

async function openMongodb(target: Target): Promise<Open> {
  const uri = process.env.MONGODB_URI
  if (uri === undefined) throw new Error('mongodb target requires MONGODB_URI')
  await seedMongodb(uri)
  const created: MongoDBVFS[] = []
  const mounts: Record<string, MongoDBVFS | [MongoDBVFS, MountMode]> = {}
  for (const mount of target.mounts) {
    const vfs = new MongoDBVFS(
      parseConfigWithSchema(MongoDBConfig, { uri, databases: [MONGODB_DB], ...mount.config }),
    )
    created.push(vfs)
    mounts[mount.path] = mount.mode === 'read' ? [vfs, MountMode.READ] : vfs
  }
  const ws = new Workspace(mounts, WORKSPACE_OPTIONS)
  const cleanup = async (): Promise<void> => {
    await ws.close()
    for (const vfs of created) await vfs.close()
  }
  return { ws: ws as unknown as ExecWorkspace, cleanup }
}

const POSTGRES_BOOKS: ReadonlyArray<readonly [number, string, string, number, number]> = [
  [1, 'alpha', 'ada', 2020, 4.5],
  [2, 'beta', 'ben', 2021, 3.2],
  [3, 'gamma', 'cara', 2022, 5.0],
  [4, 'delta', 'ada', 2023, 4.0],
  [5, 'epsilon', 'ben', 2024, 2.5],
]

const POSTGRES_AUTHORS: ReadonlyArray<readonly [number, string, number]> = [
  [1, 'ada', 2],
  [2, 'ben', 2],
  [3, 'cara', 1],
]

const POSTGRES_PROBES: ReadonlyArray<readonly [number, string | null, boolean]> = [
  [1, 'Ada\ttab', true],
  [2, 'left\u2028right', false],
  [3, 'left\u2029right', true],
  [4, 'left\u0085right', false],
  [5, null, true],
]

// Every date and time type, with values a datetime cannot hold (BC, a
// five-digit year, infinity, 24:00, an interval's months), and `seen` holding
// each value twice so ANALYZE keeps both as samples.
const POSTGRES_MOMENTS =
  'INSERT INTO contract.moments VALUES ' +
  "(1, '2026-01-01', '2026-01-01 12:00:00', '2026-01-01 12:00:00+00', " +
  "'12:00:00', '12:00:00+05:30', '1 day 02:00:00', " +
  "'2026-01-01 00:00:00.000001+00', " +
  "ARRAY['2026-01-01 12:00:00+00', '2026-01-02 00:00:00.000001+00']" +
  '::timestamptz[]), ' +
  "(2, '2026-01-02', '2026-01-01 00:00:00.000001', " +
  "'2026-06-30 23:59:59.5+02', '00:00:00.000001', '23:59:59.5-08', " +
  "'1 year 2 mons 3 days 04:05:06.789', " +
  "'2026-01-01 00:00:00.000001+00', NULL), " +
  "(3, '0044-03-15 BC', 'infinity', '-infinity', '24:00:00', NULL, " +
  "'-1 mons', '2026-06-30 23:59:59.5+02', '{}'), " +
  "(4, 'infinity', '12026-01-01 00:00:00', '12026-01-01 00:00:00+00', " +
  "NULL, '00:00:00+00', '0', '2026-06-30 23:59:59.5+02', NULL)"

const POSTGRES_DOCUMENTS =
  'INSERT INTO contract.documents VALUES ' +
  "(1, 'one', to_tsvector('english', 'Databases')), " +
  "(2, 'two', array_to_tsvector(ARRAY['it''s', 'back\\slash', 'CAFÉ'])), " +
  "(3, 'three', array_to_tsvector(ARRAY[E'line\\nbreak'])), " +
  "(4, 'four', NULL), (5, 'five', ''::tsvector)"

async function seedPostgres(dsn: string): Promise<void> {
  const client = new pg.Client({ connectionString: dsn })
  await client.connect()
  try {
    await client.query('DROP VIEW IF EXISTS recent_books')
    await client.query('DROP TABLE IF EXISTS books')
    await client.query('DROP TABLE IF EXISTS authors')
    await client.query(
      'CREATE TABLE books (id int PRIMARY KEY, title text, author text, year int, rating double precision)',
    )
    await client.query('CREATE TABLE authors (id int PRIMARY KEY, name text, books int)')
    for (const [id, title, author, year, rating] of POSTGRES_BOOKS) {
      await client.query(
        'INSERT INTO books (id, title, author, year, rating) VALUES ($1, $2, $3, $4, $5)',
        [id, title, author, year, rating],
      )
    }
    for (const [id, name, books] of POSTGRES_AUTHORS) {
      await client.query('INSERT INTO authors (id, name, books) VALUES ($1, $2, $3)', [
        id,
        name,
        books,
      ])
    }
    await client.query('CREATE VIEW recent_books AS SELECT * FROM books WHERE year >= 2022')
    await client.query('ANALYZE books')
    await client.query('ANALYZE authors')
    // A quoted dot-prefixed schema is legal; the engine must keep it out of
    // listings, not advertise a path stat reports absent.
    await client.query('DROP SCHEMA IF EXISTS ".hidden" CASCADE')
    await client.query('CREATE SCHEMA ".hidden"')
    await client.query('CREATE TABLE ".hidden".ghost (id int PRIMARY KEY)')
    await client.query('DROP SCHEMA IF EXISTS contract CASCADE')
    await client.query('CREATE SCHEMA contract')
    await client.query('CREATE TABLE contract.turkish (body text COLLATE "tr-x-icu")')
    await client.query("INSERT INTO contract.turkish VALUES ('TIE'), ('unrelated')")
    await client.query('ANALYZE contract.turkish')
    await client.query(
      'CREATE TABLE contract.probes (id int PRIMARY KEY, body text, active boolean)',
    )
    for (const row of POSTGRES_PROBES) {
      await client.query('INSERT INTO contract.probes VALUES ($1, $2, $3)', [...row])
    }
    await client.query('ANALYZE contract.probes')
    // Inserted out of key order: its heap order is not its key's.
    await client.query('CREATE TABLE contract.shuffled (id int PRIMARY KEY, name text)')
    await client.query("INSERT INTO contract.shuffled VALUES (3, 'c'), (1, 'a'), (2, 'b')")
    await client.query('ANALYZE contract.shuffled')
    await client.query(
      'CREATE TABLE contract.moments (id int PRIMARY KEY, day date, at timestamp, ' +
        'at_tz timestamptz, clock time, clock_tz timetz, span interval, ' +
        'seen timestamptz, stamps timestamptz[])',
    )
    await client.query(POSTGRES_MOMENTS)
    await client.query('ANALYZE contract.moments')
    // Words only the tsvector spells: a stem, a quote, a backslash, a newline
    // and a letter outside ASCII.
    await client.query(
      'CREATE TABLE contract.documents (id int PRIMARY KEY, body text, words tsvector)',
    )
    await client.query(POSTGRES_DOCUMENTS)
    await client.query('ANALYZE contract.documents')
    await client.query('DROP SCHEMA IF EXISTS byte_budget CASCADE')
    await client.query('CREATE SCHEMA byte_budget')
    await client.query(
      'CREATE TABLE byte_budget.wide (body text) WITH (autovacuum_enabled = false)',
    )
    await client.query("INSERT INTO byte_budget.wide VALUES ('x')")
    await client.query('ANALYZE byte_budget.wide')
    await client.query("UPDATE byte_budget.wide SET body = repeat('é', 1000000)")
    await client.query('CREATE TABLE byte_budget.empty (body text)')
    await client.query('CREATE TABLE byte_budget.exact (__mirage_bytes text)')
    await client.query('INSERT INTO byte_budget.exact VALUES (NULL)')
    await client.query('ANALYZE byte_budget.empty')
    await client.query('ANALYZE byte_budget.exact')
  } finally {
    await client.end()
  }
}

async function openPostgres(target: Target): Promise<Open> {
  const dsn = process.env.POSTGRES_DSN
  if (dsn === undefined) throw new Error('postgres target requires POSTGRES_DSN')
  await seedPostgres(dsn)
  const created: PostgresVFS[] = []
  const mounts: Record<string, PostgresVFS | [PostgresVFS, MountMode]> = {}
  for (const mount of target.mounts) {
    const vfs = new PostgresVFS(
      parseConfigWithSchema(PostgresConfig, { dsn, max_read_rows: 200, ...mount.config }),
    )
    created.push(vfs)
    mounts[mount.path] = mount.mode === 'read' ? [vfs, MountMode.READ] : vfs
  }
  const ws = new Workspace(mounts, WORKSPACE_OPTIONS)
  const cleanup = async (): Promise<void> => {
    await ws.close()
    for (const vfs of created) await vfs.close()
  }
  return { ws: ws as unknown as ExecWorkspace, cleanup }
}

// No subprocess: the fake is a fake now and this host is already a node
// process, so it starts in-process on an ephemeral port. That is one fewer
// interpreter hop than spawning it, and `close` disposes the SQLite pool too.
async function openMem0(target: Target): Promise<Open> {
  // Imported here rather than at the top of the file, because this module is
  // loaded for every target. Any future in-process fake belongs behind the
  // same lazy import.
  const { mem0Sim } = await import('../../../../world/typescript/src/sims/mem0/sim.ts')
  const server = await startFake(mem0Sim, { fixtureRoot: join(integRoot(), 'fixtures') })
  const mounts: Record<string, Mem0VFS | [Mem0VFS, MountMode]> = {}
  for (const mount of target.mounts) {
    const vfs = new Mem0VFS({
      apiKey: 'integ-key',
      host: server.endpoint,
      userId: 'integ-user',
      defaultPageSize: 2,
    })
    mounts[mount.path] = mount.mode === 'read' ? [vfs, MountMode.READ] : vfs
  }
  const ws = new Workspace(mounts, WORKSPACE_OPTIONS)
  installLocalClis(ws, target)
  const cleanup = async (): Promise<void> => {
    await ws.close()
    await server.close()
  }
  return { ws: ws as unknown as ExecWorkspace, cleanup }
}

async function adminExec(ws: Workspace, command: string): Promise<void> {
  const result = await ws.shell(command)
  if (result.exitCode !== 0) {
    throw new Error(`admin command failed: ${command}: ${new TextDecoder().decode(result.stderr)}`)
  }
}

async function openSsh(target: Target, options?: OpenOptions): Promise<Open> {
  const host = process.env.SSH_HOST
  if (!host) throw new Error('ssh target requires SSH_HOST')
  const port = Number(process.env.SSH_PORT ?? '22')
  const knownHosts = process.env.SSH_KNOWN_HOSTS
  const base = `mirage-integ-${runId()}`
  const adminVfs = new SSHVFS({ host, port, username: 'integ', knownHosts })
  const admin = new Workspace({ '/admin': adminVfs }, { mode: MountMode.WRITE })
  const paths = target.mounts.map((m) => `/admin/${base}/${String(m.root)}`).join(' ')
  await adminExec(admin, `mkdir -p ${paths}`)
  // A server-side symlink in the /links mount: mirage's shell ln -s only
  // makes namespace links, so the battery needs one created over SFTP to
  // pin that ssh stat follows links (target size, not link-text length).
  // Dangling until the fixture seeds poem.txt.
  const sftp = await adminVfs.accessor.sftp()
  for (const m of target.mounts) {
    if (m.root !== 'links') continue
    await new Promise<void>((resolveFn, rejectFn) => {
      sftp.symlink('../data/poem.txt', `/${base}/${String(m.root)}/poem_link.txt`, (err) => {
        if (err !== undefined) rejectFn(err)
        else resolveFn()
      })
    })
  }
  const build = (): MountMap => {
    const mounts: Record<string, SSHVFS> = {}
    for (const m of target.mounts) {
      mounts[m.path] = new SSHVFS({
        host,
        port,
        username: 'integ',
        root: `/${base}/${String(m.root)}`,
        knownHosts,
      })
    }
    return mounts
  }
  const opened = openWorkspaces(build, options)
  const cleanup = async (): Promise<void> => {
    await opened.closeAll()
    try {
      await adminVfs.rmR(PathSpec.fromStrPath(`/${base}`))
    } finally {
      await admin.close()
    }
  }
  return { ws: opened.ws, shadow: opened.shadow, cleanup }
}

// A drive9 server, TiDB Cloud's file system or a local open-source one, named
// by TIDB_FILESYSTEM_HOST and TIDB_FILESYSTEM_TOKEN. Each mount roots in a
// folder of this run's own, made and removed through a mount of the file
// system's root, as python's TiDBFilesystemService does.
async function openTiDBFilesystem(target: Target): Promise<Open> {
  const host = process.env.TIDB_FILESYSTEM_HOST
  const token = process.env.TIDB_FILESYSTEM_TOKEN
  if (!host || !token) {
    throw new Error(
      'tidb-filesystem target requires TIDB_FILESYSTEM_HOST and TIDB_FILESYSTEM_TOKEN',
    )
  }
  const base = `/mirage-integ-${runId()}`
  const adminVfs = await TiDBFilesystemVFS.create(
    parseConfigWithSchema(TiDBFilesystemConfig, { host, token }),
  )
  const admin = new Workspace({ '/admin': adminVfs }, { mode: MountMode.WRITE })
  const paths = target.mounts.map((m) => `/admin${base}/${String(m.root)}`).join(' ')
  await adminExec(admin, `mkdir -p ${paths}`)
  const mounts: Record<string, TiDBFilesystemVFS> = {}
  for (const m of target.mounts) {
    mounts[m.path] = await TiDBFilesystemVFS.create(
      parseConfigWithSchema(TiDBFilesystemConfig, {
        host,
        token,
        root_path: `${base}/${String(m.root)}`,
      }),
    )
  }
  const ws = new Workspace(mounts, WORKSPACE_OPTIONS)
  const cleanup = async (): Promise<void> => {
    await ws.close()
    try {
      await adminVfs.rmR(PathSpec.fromStrPath(base))
    } finally {
      await admin.close()
    }
  }
  return { ws: ws as unknown as ExecWorkspace, cleanup }
}

function gwsNativeVfs(
  vfs: string,
  base: string,
  mountConfig: Record<string, unknown> = {},
): GDocsVFS | GSheetsVFS | GSlidesVFS | GmailVFS | GCalVFS {
  // apiBase points the backend at the fake server through the same
  // config field a real embedder uses; nothing is monkey-patched.
  const config = {
    clientId: 'integ',
    clientSecret: 'integ',
    refreshToken: GWS_TOKEN,
    apiBase: base,
  }
  if (vfs === 'gdocs') return new GDocsVFS(config)
  if (vfs === 'gsheets') return new GSheetsVFS(config)
  if (vfs === 'gmail') return new GmailVFS(config)
  // today is pinned so the rolling window is the same on both hosts and
  // lands on the seeded events.
  if (vfs === 'gcal')
    return new GCalVFS(
      parseConfigWithSchema(GCalConfig, { ...config, today: '2026-02-11', ...mountConfig }),
    )
  return new GSlidesVFS(config)
}

async function openGws(target: Target, options?: OpenOptions): Promise<Open> {
  const { base, folderIds } = await seedGwsWorld(target)
  // The drives and folders exist once; building the mounts over them is
  // then pure, so a shadow workspace gets its own instances over the same
  // world.
  const build = (): MountMap => {
    const mounts: MountMap = {}
    for (const m of target.mounts) {
      if (m.vfs === 'ram') mounts[m.path] = new RAMVFS()
      else if (m.vfs !== 'gdrive') mounts[m.path] = gwsNativeVfs(m.vfs, base, m.config)
      else {
        const vfs = new GoogleDriveVFS({
          clientId: 'integ',
          clientSecret: 'integ',
          refreshToken: GWS_TOKEN,
          apiBase: base,
          folderId: folderIds[m.path] as string,
        })
        mounts[m.path] =
          m.mode === 'read'
            ? [vfs, MountMode.READ]
            : m.mode === 'exec'
              ? [vfs, MountMode.EXEC]
              : vfs
      }
    }
    return mounts
  }
  const opened = openWorkspaces(build, options, target.clock === 'manual')
  // A target may scope the gws install to one mount's folder, the
  // configuration where the CLI and the mount are the same folder. The shadow
  // gets it too, so a scenario can edit a file the way another client would.
  const scope = target.cli_scope
  const install = (ws: ExecWorkspace): ExecWorkspace => {
    if (target.clis?.includes('gws') !== true) return ws
    ;(ws as unknown as Workspace).registerCli('gws', GWS, {
      client_id: 'integ',
      client_secret: 'integ',
      refresh_token: GWS_TOKEN,
      api_base: base,
      ...(scope !== undefined ? { folder_id: folderIds[scope] } : {}),
    })
    return ws
  }
  install(opened.ws)
  const cleanup = async (): Promise<void> => {
    await opened.closeAll()
  }
  return { ws: opened.ws, shadow: () => install(opened.shadow()), cleanup, faults: base }
}

// The fake Slack Web API server is external and shared across both hosts;
// /reset re-seeds it to the fixture. A user token (xoxp-) enables the grep/rg
// search push-down against the fake's search.messages / search.files.
async function openSlack(target: Target): Promise<Open> {
  let base = process.env.SLACK_URL ?? ''
  while (base.endsWith('/')) base = base.slice(0, -1)
  if (base === '') throw new Error('slack target requires SLACK_URL')
  // One workspace per run, carried by the token. Both spellings name the same
  // workspace and only the actor type differs: the fake strips that prefix, so
  // search.* (which refuses anything but a user token, exactly as real Slack
  // does) still reaches the same tenant the bot token wrote to.
  const workspace = `integ-${runId()}`
  const reset = await fetch(`${base}/reset`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ tenants: [workspace], fixture: target.dataset ?? 'v1' }),
  })
  if (!reset.ok) throw new Error(`slack /reset failed: ${String(reset.status)}`)
  const mounts: Record<string, SlackVFS | RAMVFS> = {}
  for (const m of target.mounts) {
    if (m.vfs === 'ram') {
      mounts[m.path] = new RAMVFS()
      continue
    }
    mounts[m.path] = new SlackVFS(
      parseConfigWithSchema(SlackConfig, {
        ...m.config,
        token: `xoxb-${workspace}`,
        searchToken: `xoxp-${workspace}`,
        baseUrl: `${base}/api`,
      }),
    )
  }
  const ws = new Workspace(mounts, WORKSPACE_OPTIONS)
  if (target.clis?.includes('slack') === true) {
    ws.registerCli('slack', SLACK, {
      token: `xoxb-${workspace}`,
      search_token: `xoxp-${workspace}`,
      base_url: `${base}/api`,
    })
  }
  const cleanup = async (): Promise<void> => {
    await ws.close()
  }
  return { ws: ws as unknown as ExecWorkspace, cleanup, faults: `${base}?_tenant=${workspace}` }
}

// The repository the `gh` install defaults to, standing in for the current
// git remote real gh reads. Seeded by the fake alongside the mounted one.
const GH_CLI_REPO = 'integ/repo-cli'

// The credential a `gh` install rides: the fixed token, or, for a target
// with `auth: 'app'`, a GitHub App installation, its key PKCS#1 as GitHub
// downloads one. The fake checks a JWT's shape, not its signature, so a key
// made for the run serves.
function ghCredential(target: Target): Record<string, unknown> {
  if (target.auth !== 'app') return { token: 'ghp-integ' }
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  })
  return { app: { app_id: 1, private_key: privateKey, installation_id: 1 } }
}

// Mounts, CLI requests and consistency mutations share one run's URL.
// Each target seeds its own fixture without resetting another host.
async function openGitHub(target: Target, options?: OpenOptions): Promise<Open> {
  let base = process.env.GITHUB_URL ?? ''
  while (base.endsWith('/')) base = base.slice(0, -1)
  if (base === '') throw new Error('github target requires GITHUB_URL')
  base = `${base}/_run/${runId()}`
  const fixture = target.clis?.includes('gh') === true ? 'cli' : 'v1'
  const reset = await fetch(`${base}/reset`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ fixture }),
  })
  if (!reset.ok) throw new Error(`github /reset failed: ${String(reset.status)}`)
  const create = async (m: Mount): Promise<GitHubVFS> => {
    const [owner, repo] = String(m.repo).split('/')
    return GitHubVFS.create({
      token: 'ghp-integ',
      owner: owner ?? '',
      repo: repo ?? '',
      baseUrl: base,
    })
  }
  // create fetches the tree, so it is async and the maps are built up front:
  // one for the workspace the case reads, one for the shadow a consistency
  // scenario is handed.
  const buildMounts = async (): Promise<MountMap> => {
    const mounts: Record<string, GitHubVFS | RAMVFS | [GitHubVFS, MountMode]> = {}
    for (const m of target.mounts) {
      if (m.vfs === 'ram') {
        mounts[m.path] = new RAMVFS()
        continue
      }
      const vfs = await create(m)
      mounts[m.path] = m.mode === 'read' ? [vfs, MountMode.READ] : vfs
    }
    return mounts
  }
  const register = (ws: ExecWorkspace): void => {
    if (target.clis?.includes('gh') !== true) return
    ;(ws as unknown as Workspace).registerCli('gh', GH, {
      ...ghCredential(target),
      base_url: base,
      repo: GH_CLI_REPO,
      // Not the default branch, so a line that falls back on it shows which
      // of the two gh read.
      branch: 'dev',
    })
  }
  if (options === undefined) {
    const ws = new Workspace(await buildMounts(), WORKSPACE_OPTIONS)
    register(ws as unknown as ExecWorkspace)
    return { ws: ws as unknown as ExecWorkspace, cleanup: () => ws.close(), faults: base }
  }
  const maps = [await buildMounts(), await buildMounts()]
  const opened = openWorkspaces(() => {
    const next = maps.shift()
    if (next === undefined) throw new Error('github: no mount map left for another workspace')
    return next
  }, options)
  register(opened.ws)
  // A github mount is read-only, so a scenario's out-of-band change is a
  // contents PUT, create or update, against the repository the read side
  // mounts; a scenario then runs the same on a fresh fake and a reused one.
  const mutate = async (path: string, content: Uint8Array): Promise<void> => {
    const m = target.mounts
      .filter((x) => path === x.path || path.startsWith(`${x.path.replace(/\/+$/, '')}/`))
      .sort((a, b) => b.path.length - a.path.length)[0]
    if (m === undefined || m.vfs === 'ram') throw new Error(`github cannot change ${path}`)
    const rel = path.slice(m.path.replace(/\/+$/, '').length).replace(/^\/+/, '')
    const [owner, repo] = String(m.repo).split('/')
    // Each segment encoded as python's quote encodes it, so a `?` or `#` in a
    // name cannot end the path on one host only.
    const encoded = rel.split('/').map(encodeURIComponent).join('/')
    const endpoint = `/repos/${owner ?? ''}/${repo ?? ''}/contents/${encoded}`
    const body: Record<string, string> = {
      message: `integ: change ${rel}`,
      content: Buffer.from(content).toString('base64'),
    }
    const vfs = await create(m)
    try {
      try {
        const current = (await vfs.accessor.account.transport.get(endpoint)) as { sha?: string }
        if (current.sha !== undefined) body.sha = current.sha
      } catch (err) {
        // Absent: create it. GitHub refuses a sha for a new file.
        if ((err as { status?: number }).status !== 404) throw err
      }
      await vfs.accessor.account.transport.request('PUT', endpoint, body)
    } finally {
      await vfs.close()
    }
  }
  // A contents DELETE, which wants the current blob sha as a replace does; an
  // absent file fails the case rather than passing for a delete never made.
  const remove = async (path: string): Promise<void> => {
    const m = target.mounts
      .filter((x) => path === x.path || path.startsWith(`${x.path.replace(/\/+$/, '')}/`))
      .sort((a, b) => b.path.length - a.path.length)[0]
    if (m === undefined || m.vfs === 'ram') throw new Error(`github cannot delete ${path}`)
    const rel = path.slice(m.path.replace(/\/+$/, '').length).replace(/^\/+/, '')
    const [owner, repo] = String(m.repo).split('/')
    const encoded = rel.split('/').map(encodeURIComponent).join('/')
    const endpoint = `/repos/${owner ?? ''}/${repo ?? ''}/contents/${encoded}`
    const vfs = await create(m)
    try {
      const current = (await vfs.accessor.account.transport.get(endpoint)) as { sha: string }
      await vfs.accessor.account.transport.request('DELETE', endpoint, {
        message: `integ: delete ${rel}`,
        sha: current.sha,
      })
    } finally {
      await vfs.close()
    }
  }
  return { ws: opened.ws, shadow: opened.shadow, mutate, remove, cleanup: opened.closeAll }
}

// In-process for the reason openMem0 is: the fake is a fake and this host
// is already a node process, so the target needs no CI setup at all.
async function openDify(target: Target): Promise<Open> {
  // Imported here rather than at the top of the file, because this module is
  // loaded for every target. See the eslint rule in integ/eslint.config.js.
  const { difySim } = await import('../../../../world/typescript/src/sims/dify/sim.ts')
  const server = await startFake(difySim, { fixtureRoot: join(integRoot(), 'fixtures') })
  const mounts: Record<string, DifyVFS> = {}
  for (const m of target.mounts) {
    mounts[m.path] = new DifyVFS({
      apiKey: 'integ-key',
      baseUrl: server.endpoint,
      datasetId: target.dataset ?? 'kb-7f3a',
    })
  }
  const ws = new Workspace(mounts, WORKSPACE_OPTIONS)
  installLocalClis(ws, target)
  const cleanup = async (): Promise<void> => {
    await ws.close()
    await server.close()
  }
  return { ws: ws as unknown as ExecWorkspace, cleanup }
}

async function openTrello(target: Target): Promise<Open> {
  const endpoint = process.env.TRELLO_URL
  if (!endpoint) throw new Error('trello target requires TRELLO_URL')
  // The server outlives a single run here, so cards and comments the write
  // cases create have to be rolled back to the fixture before they run
  // again -- and before the other host's run, which shares this server.
  const reset = await fetch(`${endpoint}/reset`, { method: 'POST' })
  if (!reset.ok) throw new Error(`trello /reset failed: ${String(reset.status)}`)
  const mounts: Record<string, TrelloVFS | RAMVFS | [TrelloVFS, MountMode]> = {}
  for (const m of target.mounts) {
    if (m.vfs === 'ram') {
      mounts[m.path] = new RAMVFS()
      continue
    }
    const vfs = new TrelloVFS(
      parseConfigWithSchema(TrelloConfig, {
        apiKey: 'integ-key',
        apiToken: 'integ-token',
        baseUrl: endpoint,
        ...m.config,
      }),
    )
    mounts[m.path] = m.mode === 'read' ? [vfs, MountMode.READ] : vfs
  }
  const ws = new Workspace(mounts, WORKSPACE_OPTIONS)
  // A target may scope the install to one mount's workspace and boards, so
  // the CLI and that mount cover the same boards.
  if (target.clis?.includes('trello') === true) {
    const scope = target.mounts.find((m) => m.path === target.cli_scope)?.config ?? {}
    ws.registerCli('trello', TRELLO, {
      api_key: 'integ-key',
      api_token: 'integ-token',
      base_url: endpoint,
      ...scope,
    })
  }
  return { ws: ws as unknown as ExecWorkspace, cleanup: () => ws.close(), faults: endpoint }
}

async function openDiscord(target: Target): Promise<Open> {
  const endpoint = process.env.DISCORD_URL
  if (!endpoint) throw new Error('discord target requires DISCORD_URL')
  // The server outlives a single run here, so posted messages have to be
  // rolled back to the fixture before the write cases run again.
  const reset = await fetch(`${endpoint}/reset`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ fixture: target.dataset ?? 'v1' }),
  })
  if (!reset.ok) throw new Error(`discord /reset failed: ${String(reset.status)}`)
  const mounts: Record<string, DiscordVFS | RAMVFS> = {}
  for (const m of target.mounts) {
    if (m.vfs === 'ram') {
      mounts[m.path] = new RAMVFS()
      continue
    }
    mounts[m.path] = new DiscordVFS(
      parseConfigWithSchema(DiscordConfig, {
        ...m.config,
        token: 'integ-bot-token',
        baseUrl: `${endpoint}/api/v10`,
      }),
    )
  }
  const ws = new Workspace(mounts, WORKSPACE_OPTIONS)
  if (target.clis?.includes('discord') === true) {
    ws.registerCli('discord', DISCORD, {
      token: 'integ-bot-token',
      base_url: `${endpoint}/api/v10`,
    })
  }
  return { ws: ws as unknown as ExecWorkspace, cleanup: () => ws.close() }
}

async function resetLinear(): Promise<{ origin: string; graphql: string }> {
  const endpoint = process.env.LINEAR_URL
  if (!endpoint) throw new Error('linear target requires LINEAR_URL')
  // The server outlives a single run here, so mutations from the CLI
  // write cases have to be rolled back to the fixture before the read
  // goldens run again.
  // LINEAR_URL is an ORIGIN, like every other service's variable. The graphql
  // path is this service's, not the variable's, so it is appended at the two
  // call sites that speak graphql and never at /reset.
  const origin = endpoint.replace(/\/$/, '')
  const graphql = `${origin}/graphql`
  const resetUrl = `${origin}/reset`
  const reset = await fetch(resetUrl, { method: 'POST' })
  if (!reset.ok) throw new Error(`linear /reset failed: ${String(reset.status)}`)
  return { origin, graphql }
}

async function openLinear(target: Target): Promise<Open> {
  const { origin, graphql } = await resetLinear()
  const mounts: Record<string, LinearVFS | RAMVFS> = {}
  for (const m of target.mounts) {
    if (m.vfs === 'ram') {
      mounts[m.path] = new RAMVFS()
      continue
    }
    mounts[m.path] = new LinearVFS({
      apiKey: 'integ-key',
      baseUrl: graphql,
    })
  }
  const ws = new Workspace(mounts, WORKSPACE_OPTIONS)
  if (target.clis?.includes('linear') === true) {
    ws.registerCli('linear', LINEAR, { api_key: 'integ-key', base_url: graphql })
  }
  return { ws: ws as unknown as ExecWorkspace, cleanup: () => ws.close(), faults: origin }
}

// The jaeger stack is a real jaeger all-in-one container, seeded over OTLP by
// integ/server/jaeger_seed.py so trace ids and timestamps are fixed.
async function openJaeger(target: Target): Promise<Open> {
  const host = process.env.JAEGER_URL
  if (!host) throw new Error('jaeger target requires JAEGER_URL')
  const mounts: Record<string, JaegerVFS | RAMVFS> = {}
  for (const m of target.mounts) {
    if (m.vfs === 'ram') {
      mounts[m.path] = new RAMVFS()
      continue
    }
    mounts[m.path] = new JaegerVFS({ host })
  }
  const ws = new Workspace(mounts, WORKSPACE_OPTIONS)
  return { ws: ws as unknown as ExecWorkspace, cleanup: () => ws.close() }
}

// The mcp mount reads the shared fake MCP server's resources (integ/server/
// mcp/), the server the mcp CLIs reach.
async function openMcpMount(target: Target): Promise<Open> {
  const url = process.env.MCP_URL
  if (!url) throw new Error('mcp mount requires MCP_URL')
  const mounts: Record<string, MCPVFS | RAMVFS> = {}
  for (const m of target.mounts) {
    mounts[m.path] =
      m.vfs === 'ram'
        ? new RAMVFS()
        : new MCPVFS({
            url,
            auth: { type: 'bearer', token: 'integ-token' },
            ...(m.config as
              | {
                  view?: 'all' | 'skills'
                  auth?: { type: 'basic'; username: string; token: string }
                }
              | undefined),
          })
  }
  const ws = new Workspace(mounts, WORKSPACE_OPTIONS)
  return { ws: ws as unknown as ExecWorkspace, cleanup: () => ws.close() }
}

// The langfuse stack is a real self-hosted Langfuse (integ/server/
// langfuse_compose.yml), seeded by integ/server/langfuse_seed.py. The project
// keys come from LANGFUSE_INIT_* headless initialization, so they are fixed.
async function openLangfuse(target: Target): Promise<Open> {
  const host = process.env.LANGFUSE_URL
  if (!host) throw new Error('langfuse target requires LANGFUSE_URL')
  const mounts: Record<string, LangfuseVFS | RAMVFS> = {}
  for (const m of target.mounts) {
    if (m.vfs === 'ram') {
      mounts[m.path] = new RAMVFS()
      continue
    }
    mounts[m.path] = new LangfuseVFS({
      publicKey: process.env.LANGFUSE_PUBLIC_KEY ?? 'pk-lf-mirage-integ',
      secretKey: process.env.LANGFUSE_SECRET_KEY ?? 'sk-lf-mirage-integ',
      host,
    })
  }
  const ws = new Workspace(mounts, WORKSPACE_OPTIONS)
  return { ws: ws as unknown as ExecWorkspace, cleanup: () => ws.close() }
}

// Backends reachable with dummy credentials and no server, for the arg-error
// battery: an invalid -maxdepth/-mindepth/-size/-mtime must be rejected while
// flags are parsed, before any network call, so construction is all these
// targets ever need. github, notion and hf_buckets are absent on purpose:
// github needs a live repo at construct, notion an OAuth provider, and
// hf_buckets validates the bucket id.
const ARG_ERROR_VFS: Record<string, () => BaseVFS | Promise<BaseVFS>> = {
  airtable: () => new AirtableVFS({ token: 't' }),
  // Through `create`, as any host builds one: its constructor is private,
  // and a VFS built past it has no accessor for the mount to govern.
  databricks: () =>
    DatabricksVolumeVFS.create({
      catalog: 'c',
      schema: 's',
      volume: 'v',
      host: 'http://databricks.invalid',
      token: 't',
    }),
  discord: () => new DiscordVFS({ token: 'x' }),
  email: () =>
    new EmailVFS({
      imapHost: 'h',
      imapPort: 993,
      smtpHost: 'h',
      smtpPort: 587,
      username: 'u',
      password: 'p',
      useSsl: true,
      maxMessages: 200,
    }),
  gdocs: () => new GDocsVFS({ clientId: 'c', refreshToken: 'r' }),
  gdrive: () => new GoogleDriveVFS({ clientId: 'c', refreshToken: 'r' }),
  gmail: () => new GmailVFS({ clientId: 'c', refreshToken: 'r' }),
  gsheets: () => new GSheetsVFS({ clientId: 'c', refreshToken: 'r' }),
  gslides: () => new GSlidesVFS({ clientId: 'c', refreshToken: 'r' }),
  langfuse: () => new LangfuseVFS({ publicKey: 'p', secretKey: 's' }),
  linear: () => new LinearVFS({ apiKey: 'k' }),
  mem0: () => new Mem0VFS({ apiKey: 'k', userId: 'u' }),
  onedrive: () => new OneDriveVFS({ accessToken: 't' }),
  sharepoint: () => new SharePointVFS({ accessToken: 't' }),
  slack: () => new SlackVFS({ token: 'x' }),
  trello: () => new TrelloVFS({ apiKey: 'k', apiToken: 't' }),
}

// The fixture web server curl and wget fetch from. Exported through
// HTTP_ENDPOINT rather than a mount, because the cases name it as a URL in the
// command text (the {http} token) instead of a path. Starting it in-process
// means --facet http needs no CI setup and no python interpreter.
async function openHttp(target: Target): Promise<Open> {
  // Imported here rather than at the top of the file, because this module is
  // loaded for every target. See the eslint rule in integ/eslint.config.js.
  const { httpSim } = await import('../../../../world/typescript/src/sims/http/sim.ts')
  const server = await startFake(httpSim, { fixtureRoot: join(integRoot(), 'fixtures') })
  process.env.HTTP_ENDPOINT = server.endpoint
  const mounts: Record<string, RAMVFS | [RAMVFS, MountMode]> = {}
  for (const m of target.mounts) {
    const vfs = new RAMVFS()
    mounts[m.path] = m.mode === 'read' ? [vfs, MountMode.READ] : vfs
  }
  const ws = new Workspace(mounts, WORKSPACE_OPTIONS)
  const cleanup = async (): Promise<void> => {
    await ws.close()
    await server.close()
    delete process.env.HTTP_ENDPOINT
  }
  return { ws: ws as unknown as ExecWorkspace, cleanup }
}

async function openArgError(target: Target): Promise<Open> {
  const mounts: Record<string, BaseVFS | [BaseVFS, MountMode]> = {}
  for (const m of target.mounts) {
    const vfs = await ARG_ERROR_VFS[m.backend]()
    mounts[m.path] = m.mode === 'read' ? [vfs, MountMode.READ] : vfs
  }
  const ws = new Workspace(mounts, WORKSPACE_OPTIONS)
  return { ws: ws as unknown as ExecWorkspace, cleanup: () => ws.close() }
}

export const ADAPTERS: Record<string, (target: Target, options?: OpenOptions) => Promise<Open>> = {
  ram: openRam,
  disk: openDisk,
  sql: openSql,
  redis: openRedis,
  opfs: openOpfs,
  s3: openS3,
  databricks_volume: openDatabricksVolume,
  nextcloud: openNextcloud,
  tidb_filesystem: openTiDBFilesystem,
  gridfs: openGridfs,
  ssh: openSsh,
  gcal: openGws,
  gdrive: openGws,
  gdocs: openGws,
  gsheets: openGws,
  gslides: openGws,
  gmail: openGws,
  email: openEmail,
  hf: openHf,
  hf_models: openHfHub,
  hf_datasets: openHfHub,
  hf_spaces: openHfHub,
  box: openBox,
  dropbox: openDropbox,
  onedrive: openOneDrive,
  onenote: openOneNote,
  outlook: openOutlook,
  sharepoint: openSharePoint,
  mem0: openMem0,
  postgres: openPostgres,
  mongodb: openMongodb,
  chroma: openChroma,
  qdrant: openQdrant,
  lancedb: openLancedb,
  airtable: openAirtable,
  notion: openNotion,
  github: openGitHub,
  slack: openSlack,
  trello: openTrello,
  discord: openDiscord,
  linear: openLinear,
  langfuse: openLangfuse,
  jaeger: openJaeger,
  mcp: openMcpMount,
  dify: openDify,
  arg_error: openArgError,
  http_fixture: openHttp,
}

/**
 * Open a target for a consistency scenario: a workspace under the requested
 * policy plus a shadow workspace the scenario mutates through, out of band
 * from the first one's caches.
 *
 * Returns null when the target's adapter cannot build its mounts twice, which
 * the runner records as a failed case -- a scenario that quietly never ran is
 * worse than one that says it did not.
 */
export async function openConsistency(
  target: Target,
  read: ReadSpec,
  mountRead: Record<string, ReadSpec>,
  write: WritePolicy,
): Promise<OpenConsistency | null> {
  // Refused before anything opens, so there is nothing to clean up.
  const paths = new Set(target.mounts.map((m) => m.path))
  const unknown = Object.keys(mountRead)
    .filter((p) => !paths.has(p))
    .sort()
  if (unknown.length > 0) {
    throw new Error(`${target.id}: mount_read names no mount: ${unknown.join(', ')}`)
  }
  const adapter = ADAPTERS[target.mounts[0].vfs]
  if (adapter === undefined) return null
  const opened = await adapter(target, { read, mountRead, write })
  if (opened.shadow === undefined) {
    await opened.cleanup()
    return null
  }
  const shadow = opened.shadow()
  const onShadow = async (command: string, stdin?: Uint8Array): Promise<void> => {
    const result = await shadow.shell(command, stdin === undefined ? {} : { stdin })
    await shadow.cache.clear()
    if (result.exitCode !== 0) {
      throw new Error(`${command}: ${new TextDecoder().decode(result.stderr)}`)
    }
  }
  // The shadow is another client with no memory: a write keeps its bytes,
  // and a later shadow line would read them stale. Mirrors python's
  // mutate_write.
  const writeOut = async (path: string, content: Uint8Array): Promise<void> => {
    await shadow.dispatch('write', path, [content])
    await shadow.cache.clear()
  }
  // A mount that cannot take a write (a Hub repo, where a change is a commit)
  // brings its own out-of-band change; every other one writes through the
  // shadow's dispatcher. A file an account CLI edits by id (a Google Doc through
  // gws) has no bytes to write, so its scenario names the line the shadow
  // runs: the same line on the read side would drop that side's own caches.
  // No fallback for a delete: a write is a fair stand-in for a write, but
  // nothing stands in for a delete, so a target without one fails its case.
  const refuse = (path: string): Promise<void> =>
    Promise.reject(new Error(`${target.id}: no delete mutator for ${path}`))
  return {
    ws: opened.ws,
    mutate: opened.mutate ?? writeOut,
    remove: opened.remove ?? refuse,
    mutateLine: (command) => onShadow(command),
    cleanup: opened.cleanup,
  }
}

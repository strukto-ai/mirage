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

import { parseCommandLimits } from '@struktoai/mirage-core/policy/builtin/output_cap'
import { METADATA_OPS } from '@struktoai/mirage-core/policy/constants'
import { PolicyDenied, PolicyError } from '@struktoai/mirage-core/policy/errors'
import type { NetworkSetting } from '@struktoai/mirage-core/io/network'
import { spawn } from 'node:child_process'
import { Console } from 'node:console'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import type { FileHandle as NodeFileHandle } from 'node:fs/promises'
import { constants as osConstants } from 'node:os'
import { MountCore } from '@struktoai/mirage-core/mount/core'
import { MirageFS } from '@struktoai/mirage-node/fuse/fs'
import { classify } from '@struktoai/mirage-core/errors/index'
import { fsError } from '@struktoai/mirage-core/errors/fs'
import { functionsCli } from '@struktoai/mirage-core/commands/cli/functions/build'
import { cliSpecFor } from '@struktoai/mirage-core/commands/cli/specs'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { CreateBucketCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3'
import { MongoClient } from 'mongodb'
import type { FileEntryWithStats, SFTPWrapper } from 'ssh2'
import {
  buildVfs as buildRegistryVfs,
  CLI,
  CommandSpec,
  DiskVFS,
  GoogleDriveVFS,
  Limit,
  MongoDBVFS,
  MountMode,
  patchNodeFs,
  PathSpec,
  RAMVFS,
  RedisVFS,
  registerRuntime,
  LINE_EXECUTOR,
  type LineExecutorMixin,
  Runtime,
  S3VFS,
  ScriptSource,
  SSHVFS,
  snakeToCamel,
  Workspace,
  type Action,
  type CommandContext,
  type ExecuteResultContext,
  type FileEntry,
  type FileRead,
  type MountSpec,
  type VfsContext,
  type VfsResultContext,
  type Policy,
  type RouteContext,
  BaseVFS,
  type FilesystemOperation,
  type Context,
} from '@struktoai/mirage-node'
import { revisionFor } from '@struktoai/mirage-core/observe/context'
import { SessionProfile } from '@struktoai/mirage-core/policy/profile'
import { singleQuote } from '@struktoai/mirage-core/utils/quote'
import { mountedPath } from '@struktoai/mirage-core/utils/key_prefix'
import { norm } from '@struktoai/mirage-core/utils/path'
import { rstripSlash } from '@struktoai/mirage-core/utils/slash'
import { isPlainObject } from '@struktoai/mirage-core/utils/records'
import {
  EXTERNAL_COMMANDS,
  PROCESS_EXECUTOR,
  type ProcessExecutorMixin,
} from '@struktoai/mirage-core'
import type { Language } from '@struktoai/mirage-core/runtime/types'
import type { IdSource } from '@struktoai/mirage-core/utils/ids'
import type { Handed } from '@struktoai/mirage-core/vfs/types'
import { FileStat, FileType, LINK_TARGET_KEY } from '@struktoai/mirage-core/types'

const BACKEND_READS = new WeakMap<BaseVFS, string[]>()

const HOST = 'typescript'
const SUITE_DIR = dirname(fileURLToPath(import.meta.url))
const TOOLS_DIR = join(SUITE_DIR, '..', 'tools')
// The integ/tools folders that hold runtime suites (integ/tools/README.md).
const TOOL_SUITES = ['code_mode', 'functions', 'mcp_stdio', 'script']
const DB = 'mirage_integ_runtime'
const BUCKET = 'mirage-integ-runtime-ts'
// CI runs several drivers over one list of suites (parallel.sh). They share
// this folder, and a case runs in the driver that makes its directory there.
const CLAIMS = process.env.INTEG_RUNTIME_CLAIMS ?? ''
// A driver started beside one already under way, to take cases off it.
const HELPER = process.env.INTEG_RUNTIME_HELPER === '1'
// The stores a mount has to itself, each under a name its run makes up. An
// S3 mount is one only under a prefix of its own (`scoped`); MongoDB's
// database and a machine's files are every case's. Mirrors run.py
// OWN_STORES.
const OWN_STORES = new Set([
  'ram',
  'shortcuts',
  'indexed',
  'sizeless',
  'disk',
  'ssh',
  'redis',
  'gdrive',
])

// The clock a stuck step is timed on, whatever clock the step itself runs on.
const startWatch = setTimeout
const stopWatch = clearTimeout

const ENC = new TextEncoder()
const DEC = new TextDecoder()

interface Expect {
  cancelled?: boolean
  exit?: number
  stdout?: string
  stdout_contains?: string
  stderr?: string
  stderr_contains?: string
  throws_contains?: string
  errno?: string
  content?: string
  ops_contain?: string[]
  ops_absent?: string[]
  ops_count?: Record<string, number>
  backend_reads?: Record<string, number>
  backend_counts?: Record<string, number>
  native_calls?: string[]
  value?: unknown
  // An expect keyed by language, as `program` is: each language's own
  // answer for the step.
  python?: Expect
  js?: Expect
  node?: Expect
}

interface FacadeSpec {
  method: string
  path: string
  data?: string
  offset?: number
  length?: number
}

interface HandleStep {
  id: string
  op: 'open' | 'read' | 'stat' | 'unlink' | 'close'
  surface?: 'host' | 'mount' | 'fuse'
  path?: string
  size?: number
  offset?: number
}

interface Step {
  command?: string | Record<string, string>
  script?: string | Record<string, string>
  // A guest program per language, run as `python3 -c` or `node -e`.
  program?: Record<string, string>
  // The host entry point's program, run in this process under patchNodeFs.
  host_program?: string
  machine?: string
  stdin?: string
  add_machine?: Record<string, Record<string, unknown>>
  wait_job?: number
  add_policies?: PolicySpec[]
  // The default session's profile from this step on.
  profile?: Record<string, unknown>
  s3_put?: { key: string; body: string }
  rename?: { src: string; dst: string }
  read_op?: string
  handle?: HandleStep
  // What one backend answers differently, merged over `expect`.
  expect_on?: Record<string, Expect>
  // Expect what plain bash on the docker machine answers the same line.
  same_as_bash?: boolean
  facade?: FacadeSpec
  expect?: Expect
  // Steps run at once, each on a session of its own.
  parallel?: Step[]
}

// How the search of one folder goes wrong.
interface SearchFault {
  decline_search?: boolean
  fail_search?: boolean
  fail_containing?: boolean
  fail_with?: string
  fail_after?: number
}

interface MountSpecJson {
  vfs: string
  // The mount's MountMode value ("read", "write", "exec"); exec when absent.
  mode?: string
  // Set on a `backends` variant: the mount keeps its objects under a
  // prefix of its own, so variants never see each other's.
  scoped?: boolean
  files?: Record<string, string>
  pinned_files?: Record<string, string>
  write_on_batch_hit?: Record<string, string | null>
  search_covers_tree?: boolean
  path_only?: boolean
  native_link?: string
  walk_limit?: number
  search_limit?: number
  search_in_walk_order?: boolean
  decline_search?: string
  inline_cap?: number
  // An index written for literals alone: with no texts it answers from them,
  // finding nothing, rather than declining.
  answers_empty_texts?: boolean
  // The message an index refuses a search with no texts by.
  refuse_search?: string
  // The folder whose search fails.
  fail_search?: string
  // The folder whose files_containing fails. An index has that hook only
  // when its mount names one.
  fail_containing?: string
  // How either one fails, a name in INDEX_FAILURES; `driver` when absent.
  fail_with?: string
  // How many rows the failing search sends first; absent, it fails when asked.
  fail_after?: number
  // Each folder's own faults, by its path, where several go wrong at once.
  folders?: Record<string, SearchFault>
  // File names the index sends whatever their text.
  always_named?: string[]
  generated_files?: number
  cache_reads?: boolean
  // Names, spelled as `files` spells them, whose stat and read fail the
  // way an upstream 5xx does while the listing still names them.
  failing?: string[]
  // Names that stat successfully and the byte offset where each read fails with EIO.
  read_errors?: Record<string, number>
  limits?: Record<string, Record<string, unknown>>
  // The RAM store's own settings, as a mount block's `config` names them.
  config?: { capacity?: number | string }
}

interface CliSpecJson {
  code_mode?: boolean
  script?: string
  /** A functions file's text, in place of `script`. */
  functions?: string
  language?: Language
  machine?: string
  runtime?: string
  config?: Record<string, unknown>
}

interface World {
  read_control?: string
  decide_lines?: { path: string; lines: string[] }
  track_reads?: boolean
  builtin_clis?: string[]
  /** Where the workspace places its VFS.md, a file mounted at a path of its own. */
  vfs_md?: string
  session_id?: string
  command_limits?: unknown
  max_memory?: string | number | null
  code_mode?: 'codex' | 'claude_code'
  network?: NetworkSetting
  register_runtimes?: Record<string, string>
  machines?: Record<string, Record<string, unknown>>
  route_policy?: { script: string; runtime: string }
  policies?: PolicySpec[]
  profiles?: Record<string, unknown>
  profile?: string
  mounts?: Record<string, MountSpecJson>
  clis?: Record<string, CliSpecJson>
  tools?: Parameters<Workspace['addTools']>[0]
}

interface PolicySpec {
  name: string
  sync?: boolean
  contains?: string
  machine?: string
  deny?: string
  command?: string
  flag?: string
  reason?: string
  prefix?: string
  suffix?: string
  allow_metadata?: boolean
  marker?: string
  max_bytes?: number
  max_lines?: number
  on_exceed?: string
}

interface Case {
  id: string
  hosts?: string[]
  runtimes?: string[]
  runtime?: string
  also_machines?: string[]
  also_entries?: { machine: string; captures: string[]; config?: Record<string, unknown> }[]
  backends?: string[]
  backend?: string
  requires?: string[]
  optional?: boolean
  entry?: { captures?: string[]; config?: Record<string, unknown> }
  world?: World
  filesystem?: Record<string, Partial<Record<FilesystemOperation, boolean>>>
  build_error?: { contains: string; http_contains?: string }
  steps?: Step[]
}

interface Suite {
  requires?: string[] | Record<string, string[]>
  optional?: boolean
  cases: Case[]
}

let s3Seeded = false
let mongoSeeded = false

class EchoBox extends Runtime<undefined> implements LineExecutorMixin<undefined> {
  override readonly reach = 'workspace' as const
  readonly [LINE_EXECUTOR] = true as const
  readonly name = 'echobox'

  constructor(options = {}) {
    super(options, ['nvidia-smi'])
  }

  async runLine(
    _engine: undefined,
    _paths: PathSpec[],
    _texts: string[],
    ctx: Context,
    output: (chunk: Uint8Array) => Promise<void>,
  ) {
    await output(ENC.encode(`box:${ctx.flags.c as string}\n`))
    return { exitCode: 0 }
  }
}

// Registered the way a host registers its own runtime, so a case names
// it by string like a builtin, a machine's `runtime` resolves it, and the
// unknown-name refusal lists it. The registry suite pins that entry point.
registerRuntime('echobox', EchoBox)

class ProcessBox extends Runtime<undefined> implements ProcessExecutorMixin<undefined> {
  override readonly reach = 'workspace' as const
  readonly [PROCESS_EXECUTOR] = true as const
  readonly name = 'processbox'

  constructor(options = {}) {
    super(options, [EXTERNAL_COMMANDS])
  }

  async runProcess(
    _engine: undefined,
    _paths: PathSpec[],
    texts: string[],
    _ctx: Context,
    output: (chunk: Uint8Array) => Promise<void>,
  ) {
    await output(ENC.encode(`${JSON.stringify(texts)}\n`))
    return { exitCode: 0 }
  }
}

const RUNTIME_KINDS: Record<string, Parameters<typeof registerRuntime>[1]> = {
  echobox: EchoBox,
  processbox: ProcessBox,
}

// The world's host-side runtime registrations, `name -> kind`, applied
// before the world's runtimes are built so a refused registration (a
// builtin's name) surfaces as the case's build error.
function registerRuntimes(entries: Record<string, string>): void {
  for (const [name, kind] of Object.entries(entries)) {
    const cls = RUNTIME_KINDS[kind]
    if (cls === undefined) throw new Error(`unknown runtime kind: ${kind}`)
    registerRuntime(name, cls)
  }
}

// Test-only policies, one per hook, mirroring the Python runner: the
// world's `policies` entries pick a class by `name` and carry its config.
// Each decides synchronously in `decide`; the hook the engine calls is
// stamped on per case, returning a promise (the default) or the value
// itself (`"sync": true`), so one case runs under both shapes on both
// hosts. The seam awaits whatever a hook returns, which is what let a
// plain `def` hook stop failing closed on the python side.
type HookName = 'preCommand' | 'preExecute' | 'preVfs' | 'postVfs' | 'postExecute'

interface TestPolicy<C> {
  readonly hook: HookName
  decide(ctx: C): Action | null
}

class DenyFlag implements TestPolicy<CommandContext> {
  readonly hook = 'preCommand'
  private readonly spec: PolicySpec
  constructor(spec: PolicySpec) {
    this.spec = spec
  }
  decide(ctx: CommandContext): Action | null {
    if (ctx.command === this.spec.command && ctx.argv.includes(this.spec.flag ?? '')) {
      return { kind: 'deny', reason: this.spec.reason ?? '' }
    }
    return null
  }
}

class PlaceLine implements TestPolicy<RouteContext> {
  readonly hook = 'preExecute'
  private readonly spec: PolicySpec
  constructor(spec: PolicySpec) {
    this.spec = spec
  }
  decide(ctx: RouteContext): Action | null {
    if (!ctx.line.includes(this.spec.contains ?? '')) return null
    if (this.spec.deny !== undefined) return { kind: 'deny', reason: this.spec.deny }
    return { kind: 'route', machine: this.spec.machine ?? '' }
  }
}

class PlaceCommand implements TestPolicy<CommandContext> {
  readonly hook = 'preCommand'
  private readonly spec: PolicySpec
  constructor(spec: PolicySpec) {
    this.spec = spec
  }
  decide(ctx: CommandContext): Action | null {
    return ctx.command === this.spec.contains
      ? { kind: 'route', machine: this.spec.machine ?? '' }
      : null
  }
}

class LockWrites implements TestPolicy<VfsContext> {
  readonly hook = 'preVfs'
  private readonly prefix: string
  constructor(spec: PolicySpec) {
    this.prefix = spec.prefix ?? ''
  }
  decide(ctx: VfsContext): Action | null {
    if (ctx.write && ctx.path.virtual.startsWith(this.prefix)) {
      return { kind: 'deny', reason: 'locked' }
    }
    return null
  }
}

class SealReads implements TestPolicy<VfsContext> {
  readonly hook = 'preVfs'
  private readonly suffix: string
  private readonly skip: ReadonlySet<string>
  constructor(spec: PolicySpec) {
    this.suffix = spec.suffix ?? ''
    this.skip = spec.allow_metadata === true ? METADATA_OPS : new Set()
  }
  decide(ctx: VfsContext): Action | null {
    if (this.skip.has(ctx.call.name)) return null
    if (!ctx.write && ctx.path.virtual.endsWith(this.suffix)) {
      return { kind: 'deny', reason: 'sealed' }
    }
    return null
  }
}

class RedactReads implements TestPolicy<VfsResultContext> {
  readonly hook = 'postVfs'
  private readonly marker: string
  constructor(spec: PolicySpec) {
    this.marker = spec.marker ?? ''
  }
  decide(ctx: VfsResultContext): Action | null {
    const data = ctx.result instanceof Uint8Array ? DEC.decode(ctx.result) : null
    if (ctx.call.name === 'read' && data !== null && data.includes(this.marker)) {
      return { kind: 'deny', reason: 'redacted' }
    }
    return null
  }
}

class DecideLines implements Policy {
  constructor(
    private readonly ws: Workspace,
    private readonly path: string,
    private readonly lines: readonly string[],
  ) {}

  async preVfs(ctx: VfsContext): Promise<Action | null> {
    if (ctx.call.name === 'read' && ctx.path.virtual === this.path) {
      for (const line of this.lines) await this.ws.shell(line)
    }
    return null
  }
}

class ReadControl implements Policy {
  mode = 'allow'
  constructor(
    private readonly ws: Workspace,
    private readonly path: string,
  ) {}

  async preVfs(ctx: VfsContext): Promise<Action | null> {
    if (ctx.call.name === 'read' && ctx.path.virtual.startsWith('/control/')) {
      const mode = ctx.path.virtual.split('/').at(-1) ?? ''
      if (!['allow', 'hide', 'pre', 'post', 'pre_stat', 'post_stat'].includes(mode)) {
        throw new Error(`unknown read control: ${mode}`)
      }
      const previous = this.mode
      this.mode = mode
      const profile = mode === 'hide' ? { paths: { hide: [this.path] } } : {}
      if (mode === 'hide' || previous === 'hide') {
        await this.ws.setSessionProfile(
          this.ws.defaultSessionId,
          SessionProfile(profile, 'read control'),
        )
      }
    }
    return ((this.mode === 'pre' && ctx.call.name === 'read') ||
      (this.mode === 'pre_stat' && ctx.call.name === 'stat')) &&
      ctx.path.virtual === this.path
      ? { kind: 'deny', reason: 'sealed' }
      : null
  }

  postVfs(ctx: VfsResultContext): Action | null {
    if (this.mode === 'post_stat' && ctx.call.name === 'stat' && ctx.path.virtual === this.path)
      return { kind: 'deny', reason: 'metadata refused' }
    return this.mode === 'post' &&
      ctx.call.name === 'read' &&
      ctx.path.virtual === this.path &&
      ctx.result instanceof Uint8Array &&
      ctx.result.length > 0
      ? { kind: 'deny', reason: 'redacted' }
      : null
  }
}

interface KeptHandle {
  path: string
  surface: 'host' | 'mount' | 'fuse'
  fd: number
  host?: NodeFileHandle
  unlink?: () => Promise<void>
}

export class RetainedHandles {
  private readonly core: MountCore
  private fuse: MirageFS | null = null
  private readonly opened = new Map<string, KeptHandle>()

  constructor(private readonly ws: Workspace) {
    this.core = new MountCore(ws.vfs, { session: ws.getSession(ws.defaultSessionId) })
  }

  private callback<T>(name: string, ...args: unknown[]): Promise<[number, T | undefined]> {
    const fn = (this.fuse?.ops() as Record<string, (...args: unknown[]) => void>)[name]
    if (fn === undefined) throw new Error(`missing FUSE callback: ${name}`)
    return new Promise((resolve, reject) => {
      fn(...args, (code: number, value?: T) => {
        if (code < 0) {
          const condition = Object.entries(osConstants.errno).find(
            ([, value]) => value === -code,
          )?.[0]
          reject(Object.assign(new Error(`FUSE ${name}: ${code}`), { code: condition ?? 'EIO' }))
        } else resolve([code, value])
      })
    })
  }

  async run(spec: HandleStep): Promise<Uint8Array | number | null> {
    if (spec.op === 'open') {
      if (this.opened.has(spec.id)) throw new Error(`handle already open: ${spec.id}`)
      if (spec.path === undefined || spec.surface === undefined)
        throw new Error('open needs path and surface')
      const path = spec.path
      const surface = spec.surface
      let fd: number
      let host: NodeFileHandle | undefined
      let unlink: (() => Promise<void>) | undefined
      if (surface === 'host') {
        const restore = patchNodeFs(this.ws)
        try {
          host = await fs.promises.open(path, 'r')
          fd = host.fd
          const remove = fs.promises.unlink
          unlink = () => remove(path)
        } finally {
          restore()
        }
      } else if (surface === 'mount') {
        fd = await this.core.open(path)
      } else {
        this.fuse ??= new MirageFS(this.ws.vfs, {
          session: this.ws.getSession(this.ws.defaultSessionId),
        })
        const [, value] = await this.callback<number>('open', path, 0)
        if (value === undefined) throw new Error('FUSE open returned no descriptor')
        fd = value
      }
      this.opened.set(spec.id, {
        path,
        surface,
        fd,
        ...(host === undefined ? {} : { host }),
        ...(unlink === undefined ? {} : { unlink }),
      })
      return null
    }
    const kept = this.opened.get(spec.id)
    if (kept === undefined) throw new Error(`handle is not open: ${spec.id}`)
    const { path, surface, fd, host } = kept
    if (spec.op === 'stat') {
      if (host !== undefined) return (await host.stat()).size
      if (surface === 'mount') return (await this.core.fgetattr(path, fd)).size
      const [, attrs] = await this.callback<{ size: number }>('fgetattr', path, fd)
      if (attrs === undefined) throw new Error('FUSE fgetattr returned no metadata')
      return attrs.size
    }
    if (spec.op === 'unlink') {
      if (kept.unlink !== undefined) await kept.unlink()
      else if (surface === 'mount') await this.core.unlink(path)
      else await this.callback('unlink', path)
      return null
    }
    if (spec.op === 'close') {
      if (host !== undefined) await host.close()
      else if (surface === 'mount') await this.core.release(fd)
      else await this.callback('release', path, fd)
      const core = surface === 'fuse' ? this.fuse?.core : this.core
      if (surface !== 'host' && core?.handles.has(fd) === true)
        throw new Error('released descriptor retained')
      this.opened.delete(spec.id)
      return null
    }
    const offset = spec.offset ?? 0
    const size = spec.size ?? 4096
    if (host !== undefined) {
      const buffer = Buffer.alloc(size, 0xa5)
      const { bytesRead } = await host.read(buffer, 0, size, offset)
      return buffer.subarray(0, bytesRead)
    }
    if (surface === 'mount') return this.core.read(path, fd, offset, size)
    const buffer = Buffer.alloc(size, 0xa5)
    const [count] = await this.callback('read', path, fd, buffer, size, offset)
    return buffer.subarray(0, count)
  }

  async close(): Promise<void> {
    for (const id of this.opened.keys()) await this.run({ id, op: 'close' })
  }
}

class LineCap implements TestPolicy<ExecuteResultContext> {
  readonly hook = 'postExecute'
  private readonly limit: Limit
  constructor(spec: PolicySpec) {
    const { name: _name, sync: _sync, ...fields } = spec
    this.limit = new Limit(camelizeKeys(fields))
  }
  decide(_ctx: ExecuteResultContext): Action | null {
    return this.limit
  }
}

class Boom implements TestPolicy<ExecuteResultContext> {
  readonly hook = 'postExecute'
  constructor(_spec: PolicySpec) {}
  decide(_ctx: ExecuteResultContext): Action | null {
    throw new Error('boom')
  }
}

const POLICY_KINDS: Record<string, new (spec: PolicySpec) => TestPolicy<never>> = {
  deny_flag: DenyFlag,
  place_line: PlaceLine,
  place_command: PlaceCommand,
  lock_writes: LockWrites,
  seal_reads: SealReads,
  redact_reads: RedactReads,
  line_cap: LineCap,
  boom: Boom,
}

// The hook goes on the instance rather than a wrapper object so the
// fail-closed refusal still names the class (`policy Boom failed`).
function buildPolicy(spec: PolicySpec): Policy {
  const cls = POLICY_KINDS[spec.name]
  if (cls === undefined) throw new Error(`unknown policy kind: ${spec.name}`)
  const policy = new cls(spec)
  const decide = (ctx: never): Action | null => policy.decide(ctx)
  const hook =
    spec.sync === true
      ? decide
      : (ctx: never): Promise<Action | null> =>
          new Promise((resolve) => {
            resolve(decide(ctx))
          })
  return Object.assign(policy, { [policy.hook]: hook }) as unknown as Policy
}

function expand(value: unknown): unknown {
  if (typeof value === 'string') {
    return value.replace(/\$\{([A-Z0-9_]+)\}/g, (_, name: string) => process.env[name] ?? '')
  }
  if (Array.isArray(value)) return value.map(expand)
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, expand(v)]))
  }
  return value
}

function requirementMet(req: string): boolean {
  if (req.startsWith('env:')) return Boolean(process.env[req.slice(4)])
  if (req === 's3') return Boolean(process.env.S3_ENDPOINT)
  throw new Error(`unknown requirement: ${req}`)
}

function s3Client(): S3Client {
  return new S3Client({
    region: 'us-east-1',
    ...(process.env.S3_ENDPOINT === undefined ? {} : { endpoint: process.env.S3_ENDPOINT }),
    forcePathStyle: true,
    credentials: {
      accessKeyId: process.env.AWS_ACCESS_KEY_ID ?? 'minio',
      secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY ?? 'minio123',
    },
  })
}

async function putS3(key: string, body: string): Promise<void> {
  const client = s3Client()
  await client.send(new PutObjectCommand({ Bucket: BUCKET, Key: key, Body: body }))
  client.destroy()
}

async function ensureS3(): Promise<void> {
  if (s3Seeded) return
  const client = s3Client()
  try {
    await client.send(new CreateBucketCommand({ Bucket: BUCKET }))
  } catch {
    // bucket already exists from a prior run
  }
  client.destroy()
  await putS3('greeting.txt', 'hello from s3\n')
  s3Seeded = true
}

async function ensureMongo(): Promise<void> {
  if (mongoSeeded) return
  const client = new MongoClient(process.env.MONGODB_URI ?? '')
  try {
    await client.db(DB).dropDatabase()
    await client
      .db(DB)
      .collection('books')
      .insertMany([
        { _id: 1 as never, title: 'alpha' },
        { _id: 2 as never, title: 'beta' },
      ])
    await client
      .db(DB)
      .collection('authors')
      .insertMany([{ _id: 1 as never, name: 'ada' }])
  } finally {
    await client.close()
  }
  mongoSeeded = true
}

class ShortcutRAMVFS extends RAMVFS {
  override readonly cachesReads: boolean
  override readonly searchCoversTree: boolean
  override readonly searchLimit: number | null
  readonly asked: string[] = []

  private readonly nativeLink: string | undefined

  constructor(spec: MountSpecJson) {
    super()
    this.searchCoversTree = spec.search_covers_tree ?? false
    this.searchLimit = spec.search_limit ?? null
    this.cachesReads = !this.searchCoversTree
    this.nativeLink = spec.native_link
  }

  override async stat(path: PathSpec): Promise<FileStat> {
    const row = await super.stat(path)
    return path.vfsPath === this.nativeLink
      ? new FileStat({
          name: row.name,
          type: FileType.SYMLINK,
          extra: { [LINK_TARGET_KEY]: 'target' },
        })
      : row
  }

  override read(
    path: PathSpec,
    handed?: Handed,
    offset = 0,
    size: number | null = null,
    signal?: AbortSignal,
  ): ReturnType<RAMVFS['read']> {
    // The revision token holds the saved content. Shortcuts see only the current version.
    const saved = revisionFor(path.virtual)
    if (saved === null) return super.read(path, handed, offset, size, signal)
    return Promise.resolve(
      ENC.encode(saved).subarray(offset, size === null ? undefined : offset + size),
    )
  }

  private body(name: string, path: PathSpec): Uint8Array {
    this.asked.push(name)
    const data = this.store.files.get(norm(path.mountPath))
    if (data === undefined) throw new Error(`missing shortcut fixture: ${path.virtual}`)
    return data
  }

  override firstLines(path: PathSpec, n: number): Promise<Uint8Array> {
    return Promise.resolve(
      ENC.encode(
        DEC.decode(this.body('first_lines', path))
          .split(/(?<=\n)/)
          .slice(0, n)
          .join(''),
      ),
    )
  }

  override lastLines(path: PathSpec, n: number): Promise<Uint8Array> {
    return Promise.resolve(
      ENC.encode(
        DEC.decode(this.body('last_lines', path))
          .split(/(?<=\n)/)
          .filter(Boolean)
          .slice(-n)
          .join(''),
      ),
    )
  }

  override lineCount(path: PathSpec): Promise<number> {
    return Promise.resolve([...this.body('line_count', path)].filter((b) => b === 10).length)
  }

  override checksum(path: PathSpec, algorithm: string): Promise<string | null> {
    const data = this.body('checksum', path)
    if (algorithm.startsWith('blake2b-')) return Promise.resolve(null)
    const name = algorithm === 'blake2b' ? 'blake2b512' : algorithm
    return Promise.resolve(createHash(name).update(data).digest('hex'))
  }

  override filesContaining(
    path: PathSpec,
    text: string,
    opts: { wholeWord: boolean; ignoreCase: boolean },
  ): Promise<PathSpec[]> {
    this.asked.push('files_containing')
    const needle = opts.ignoreCase ? text.toLowerCase() : text
    const prefix = rstripSlash(path.mountPath) + '/'
    return Promise.resolve(
      [...this.store.files]
        .filter(([key, data]) => {
          if (!key.startsWith(prefix)) return false
          const body = DEC.decode(data)
          return (opts.ignoreCase ? body.toLowerCase() : body).includes(needle)
        })
        .map(([key]) => mountedPath(path, key)),
    )
  }

  override linesContaining(path: PathSpec): Promise<Uint8Array> {
    return Promise.resolve(this.body('lines_containing', path))
  }

  override follow(path: PathSpec, n: number): Promise<AsyncIterable<Uint8Array>> {
    const data = ENC.encode(
      DEC.decode(this.body('follow', path))
        .split(/(?<=\n)/)
        .filter(Boolean)
        .slice(-n)
        .join(''),
    )
    const asked = this.asked
    async function* stream(): AsyncIterable<Uint8Array> {
      try {
        yield await Promise.resolve(data)
      } finally {
        asked.push('follow_closed')
      }
    }
    return Promise.resolve(stream())
  }
}

/** A remote index that returns paths in walk order and no matching lines. */
class PathOnlyRAMVFS extends ShortcutRAMVFS {
  override readonly local = false
  override readonly boundedReadAhead = true
  override readonly searchInWalkOrder = true

  override supports(name: string): boolean {
    return name !== 'lines_containing' && super.supports(name)
  }
}

// The ways an index fails, by the name a mount's `fail_with` gives. Mirrors
// run.py's `INDEX_FAILURES`, but for the abort each host's own libraries raise:
// `abort_error` here and `cancelled_error` there. A case naming either one
// lists its host in `hosts`.
const INDEX_FAILURES: Record<string, (scope: PathSpec) => Error> = {
  driver: () => new Error('index went away'),
  type_error: () => new TypeError('not a row'),
  EACCES: (scope) => fsError(scope, 'EACCES'),
  ENOENT: (scope) => fsError(scope, 'ENOENT'),
  policy_denied: (scope) => new PolicyDenied('Permission denied', scope.virtual),
  policy_error: () => new PolicyError('rule went wrong'),
  refusal: () => new Error('search a longer word'),
  abort_error: () => new DOMException('index gave up', 'AbortError'),
}

function indexFailure(kind = 'driver'): (scope: PathSpec) => Error {
  const failure = INDEX_FAILURES[kind]
  if (failure === undefined) throw new Error(`unknown index failure: ${kind}`)
  return failure
}

/**
 * How the search of each folder goes wrong: what `folders` says of it, and what
 * the mount's own flags say of the one folder each names.
 */
function searchFaults(spec: MountSpecJson): Map<string, SearchFault> {
  const faults = new Map(Object.entries(spec.folders ?? {}))
  for (const flag of ['decline_search', 'fail_search', 'fail_containing'] as const) {
    const folder = spec[flag]
    if (folder === undefined) continue
    const fault: SearchFault = { ...faults.get(folder), [flag]: true }
    if (spec.fail_with !== undefined) fault.fail_with = spec.fail_with
    if (spec.fail_after !== undefined) fault.fail_after = spec.fail_after
    faults.set(folder, fault)
  }
  for (const own of [spec, ...faults.values()]) indexFailure(own.fail_with)
  return faults
}

/**
 * A complete index that answers no lines_containing lookup, and
 * files_containing only where its mount says that hook fails.
 */
class IndexedRAMVFS extends RAMVFS {
  override readonly searchCoversTree = true
  override readonly searchLimit: number | null
  override readonly searchInWalkOrder: boolean
  private readonly inlineCap: number
  private readonly answersEmptyTexts: boolean
  private readonly refuseSearch: string | undefined
  private readonly faults: ReadonlyMap<string, SearchFault>
  private readonly alwaysNamed: ReadonlySet<string>
  readonly asked: string[] = []
  readonly results = { search_hits: 0, batch_files: 0, tree_entries: 0 }

  constructor(spec: MountSpecJson) {
    super()
    this.walkLimit = spec.walk_limit ?? this.walkLimit
    this.searchLimit = spec.search_limit ?? null
    this.searchInWalkOrder = spec.search_in_walk_order ?? false
    this.inlineCap = spec.inline_cap ?? Infinity
    this.answersEmptyTexts = spec.answers_empty_texts ?? false
    this.refuseSearch = spec.refuse_search
    this.faults = searchFaults(spec)
    this.alwaysNamed = new Set(spec.always_named ?? [])
  }

  override stat(path: PathSpec): Promise<FileStat> {
    this.asked.push(`stat ${path.virtual}`)
    return super.stat(path)
  }

  override readdir(path: PathSpec): Promise<FileStat[]> {
    this.asked.push(`readdir ${path.virtual}`)
    return super.readdir(path)
  }

  override async readTree(path: PathSpec, handed?: Handed): Promise<Map<string, FileStat> | null> {
    this.asked.push(`read_tree ${path.virtual}`)
    const tree = await super.readTree(path, handed)
    this.results.tree_entries += tree?.size ?? 0
    return tree
  }

  override copy(src: PathSpec, dst: PathSpec, signal?: AbortSignal): Promise<void> {
    this.asked.push(`copy ${src.virtual} ${dst.virtual}`)
    return super.copy(src, dst, signal)
  }

  override async *readMany(
    paths: readonly PathSpec[],
    { firstLines, lastLines }: Parameters<BaseVFS['readMany']>[1],
  ): AsyncIterable<FileRead> {
    let window = ''
    if (firstLines !== undefined) window = ` first_lines=${firstLines}`
    if (lastLines !== undefined) window = ` last_lines=${lastLines}`
    const names = paths.map((path) => path.virtual).join(' ')
    this.asked.push(`read_many${window} ${names}`)
    for (const path of [...paths].reverse()) {
      let data = this.store.files.get(path.mountPath)
      if (data === undefined) continue
      if (firstLines !== undefined || lastLines !== undefined) {
        const lines = DEC.decode(data).split(/(?<=\n)/)
        data = ENC.encode(
          (lastLines === undefined ? lines.slice(0, firstLines) : lines.slice(-lastLines)).join(''),
        )
      }
      const stat = await super.stat(path)
      this.results.batch_files += 1
      yield { path, data, stat }
    }
  }

  override supports(name: string): boolean {
    if (name === 'files_containing')
      return [...this.faults.values()].some((fault) => fault.fail_containing === true)
    return super.supports(name)
  }

  private failure(scope: PathSpec): Error {
    return indexFailure(this.faults.get(scope.virtual)?.fail_with)(scope)
  }

  override filesContaining(
    path: PathSpec,
    text: string,
    opts: { wholeWord: boolean; ignoreCase: boolean },
  ): Promise<PathSpec[]> {
    this.asked.push(`files_containing ${path.virtual}`)
    if (this.faults.get(path.virtual)?.fail_containing === true)
      return Promise.reject(this.failure(path))
    const needle = opts.ignoreCase ? text.toLowerCase() : text
    const prefix = rstripSlash(path.mountPath) + '/'
    return Promise.resolve(
      [...this.store.files]
        .filter(([key, data]) => {
          if (!key.startsWith(prefix)) return false
          const body = DEC.decode(data)
          return (opts.ignoreCase ? body.toLowerCase() : body).includes(needle)
        })
        .map(([key]) => mountedPath(path, key)),
    )
  }

  override searchFiles(
    scope: PathSpec,
    { texts, ignoreCase, wholeWord }: Parameters<BaseVFS['searchFiles']>[1],
    { inlineBytes }: Parameters<BaseVFS['searchFiles']>[2],
  ): AsyncIterable<FileEntry> | null {
    const flags = (ignoreCase ? 'i' : '') + (wholeWord ? 'w' : '')
    const mode = flags ? ` -${flags}` : ''
    this.asked.push(`search_files ${scope.virtual}${mode} ${texts.join('|') || '*'}`)
    if (texts.length === 0 && this.refuseSearch !== undefined) throw new Error(this.refuseSearch)
    const fault = this.faults.get(scope.virtual)
    const fails = fault?.fail_search === true
    if (fails && fault.fail_after === undefined) throw this.failure(scope)
    if (
      (texts.length === 0 && !this.answersEmptyTexts) ||
      fault?.decline_search === true ||
      texts.some((text) => [...text].length < 3)
    )
      return null
    const terms = texts.map(
      (text) => new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), ignoreCase ? 'iu' : 'u'),
    )
    const rows = this.candidates(scope, terms, Math.min(inlineBytes, this.inlineCap))
    return fails ? this.failingAfter(rows, fault.fail_after ?? 0, this.failure(scope)) : rows
  }

  private async *candidates(
    scope: PathSpec,
    terms: readonly RegExp[],
    remaining: number,
  ): AsyncIterable<FileEntry> {
    const prefix = rstripSlash(scope.mountPath) + '/'
    for (const [key, data] of this.store.files) {
      if (!key.startsWith(prefix)) continue
      const body = DEC.decode(data)
      const named = this.alwaysNamed.has(key.slice(key.lastIndexOf('/') + 1))
      if (!named && !terms.some((term) => term.test(body))) continue
      const path = mountedPath(scope, key)
      const stat = await super.stat(path)
      const inline = data.byteLength <= remaining
      if (inline) remaining -= data.byteLength
      this.results.search_hits += 1
      yield inline ? { path, stat, content: data } : { path, stat }
    }
  }

  /** The first `left` of `rows`, then the failure. */
  private async *failingAfter(
    rows: AsyncIterable<FileEntry>,
    left: number,
    failure: Error,
  ): AsyncIterable<FileEntry> {
    for await (const row of rows) {
      if (left === 0) break
      yield row
      left -= 1
    }
    throw failure
  }
}

export function nativeLogs(ws: Workspace): string[][] {
  return ws
    .mounts()
    .flatMap(({ vfs }) =>
      vfs instanceof ShortcutRAMVFS || vfs instanceof IndexedRAMVFS ? [vfs.asked] : [],
    )
}

function writeOnBatchHit(
  ws: Workspace,
  prefix: string,
  files: Record<string, string | null>,
): void {
  const mount = ws.mount(prefix)
  const observe = mount.observeBatchHit.bind(mount)
  const pending = new Map(
    Object.entries(files).map(([key, text]) => [norm(`${prefix}/${key}`), text]),
  )
  mount.observeBatchHit = async (path) => {
    await observe(path)
    const text = pending.get(path.virtual)
    if (text === undefined) return
    pending.delete(path.virtual)
    if (text === null) await ws.dispatch('unlink', path.virtual)
    else await ws.dispatch('write', path.virtual, [ENC.encode(text)])
  }
}

/**
 * A RAM mount whose named records fail their stat and read.
 *
 * The shape of one broken record behind a REST collection: the listing
 * names it, and every question about it errors with whatever the
 * upstream said, which is no filesystem code at all. Its commands ask the
 * same functions, so ls and find meet the record where a remote mount's
 * commands do, and with no readTree of its own, as such a mount has none,
 * find stats each entry.
 */
/**
 * A RAM mount that names no file's size, as an API mount whose service sizes
 * a file only by sending it: its stat, listing and tree rows carry none.
 * Mirrors Python's `SizelessRAMVFS`.
 */
class SizelessRAMVFS extends RAMVFS {
  override readonly sizesAlwaysKnown = false

  override async stat(path: PathSpec): Promise<FileStat> {
    return sizeless(await super.stat(path))
  }

  override async readdir(path: PathSpec): Promise<FileStat[]> {
    return (await super.readdir(path)).map(sizeless)
  }

  override async readTree(path: PathSpec, handed?: Handed): Promise<Map<string, FileStat> | null> {
    const tree = await super.readTree(path, handed)
    return tree === null ? null : new Map([...tree].map(([key, row]) => [key, sizeless(row)]))
  }
}

function sizeless(row: FileStat): FileStat {
  return row.type === FileType.FILE ? row.with({ size: null }) : row
}

class FailingRAMVFS extends RAMVFS {
  static {
    Object.defineProperty(
      this.prototype,
      'readTree',
      Object.getOwnPropertyDescriptor(BaseVFS.prototype, 'readTree') ?? {},
    )
  }

  private readonly failing: ReadonlySet<string>
  private readonly readErrors: ReadonlyMap<string, number>

  constructor(spec: MountSpecJson) {
    super()
    this.failing = new Set(spec.failing)
    this.readErrors = new Map(Object.entries(spec.read_errors ?? {}))
  }

  override stat(path: PathSpec): Promise<FileStat> {
    if (this.failing.has(this.key(path)))
      return Promise.reject(new Error('upstream 502 Bad Gateway'))
    return super.stat(path)
  }

  override read(
    path: PathSpec,
    handed?: Handed,
    offset = 0,
    size: number | null = null,
  ): ReturnType<RAMVFS['read']> {
    const name = this.key(path)
    if (this.failing.has(name)) return Promise.reject(new Error('upstream 502 Bad Gateway'))
    const end = this.readErrors.get(name)
    if (end === undefined || (size !== null && offset + size <= end)) {
      return super.read(path, handed, offset, size)
    }
    if (offset >= end) return Promise.reject(fsError(path, 'EIO'))
    return this.readPrefix(path, handed, offset, end - offset)
  }

  private async *readPrefix(
    path: PathSpec,
    handed: Handed | undefined,
    offset: number,
    size: number,
  ): AsyncIterable<Uint8Array> {
    const data = await super.read(path, handed, offset, size)
    if (data instanceof Uint8Array) yield data
    else yield* data
    throw fsError(path, 'EIO')
  }

  private key(path: PathSpec): string {
    return path.vfsPath.split('/').filter(Boolean).join('/')
  }
}

async function buildVfs(spec: MountSpecJson, runId: string): Promise<BaseVFS> {
  if (spec.vfs === 'shortcuts') {
    return spec.path_only ? new PathOnlyRAMVFS(spec) : new ShortcutRAMVFS(spec)
  }
  if (spec.vfs === 'indexed') return new IndexedRAMVFS(spec)
  if (spec.vfs === 'sizeless') return new SizelessRAMVFS()
  if (spec.vfs === 'ram') {
    const vfs =
      spec.failing !== undefined || spec.read_errors !== undefined
        ? new FailingRAMVFS(spec)
        : new RAMVFS(spec.config ?? {})
    if (spec.generated_files !== undefined) {
      vfs.loadState({
        type: 'ram',
        files: Object.fromEntries(
          Array.from({ length: spec.generated_files }, (_, i) => [
            `/file-${String(i)}.txt`,
            ENC.encode('unused'),
          ]),
        ),
      })
    }
    return vfs
  }
  if (spec.vfs === 'disk') {
    return new DiskVFS({ root: mkdtempSync(join(tmpdir(), `mirage-integ-runtime-ts-${runId}-`)) })
  }
  if (spec.vfs === 'ssh') {
    // The ssh runtime's box: a fresh directory per mount, made before the
    // mount is, since a root that does not exist serves nothing.
    const root = `/tmp/mirage-integ-runtime-ts-${runId}`
    const username = process.env.MIRAGE_INTEG_SSH_USERNAME
    const identityFile = process.env.MIRAGE_INTEG_SSH_KEY
    const vfs = new SSHVFS({
      host: process.env.MIRAGE_INTEG_SSH_HOST ?? '',
      port: 2222,
      ...(username === undefined ? {} : { username }),
      ...(identityFile === undefined ? {} : { identityFile }),
      root,
    })
    const sftp = await vfs.accessor.sftp()
    await new Promise<void>((resolve, reject) => {
      sftp.mkdir(root, (err) => {
        if (err) reject(err)
        else resolve()
      })
    })
    return vfs
  }
  if (spec.vfs === 'redis') {
    return new RedisVFS({
      url: process.env.REDIS_URL ?? '',
      keyPrefix: `mirage-integ-runtime-ts-${runId}/`,
    })
  }
  if (spec.vfs === 'gdrive') {
    return new GoogleDriveVFS({
      clientId: 'integ',
      refreshToken: 'gws-integ-token',
      apiBase: `${rstripSlash(process.env.GWS_URL ?? '')}/_run/ts-${runId}`,
    })
  }
  if (spec.vfs === 's3') {
    await ensureS3()
    return new S3VFS({
      ...(spec.scoped === true ? { keyPrefix: `mirage-integ-runtime-ts-${runId}/` } : {}),
      bucket: BUCKET,
      region: 'us-east-1',
      ...(process.env.S3_ENDPOINT === undefined ? {} : { endpoint: process.env.S3_ENDPOINT }),
      forcePathStyle: true,
      accessKeyId: process.env.AWS_ACCESS_KEY_ID ?? 'minio',
      secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY ?? 'minio123',
    })
  }
  if (spec.vfs === 'mongodb') {
    await ensureMongo()
    return new MongoDBVFS({ uri: process.env.MONGODB_URI ?? '', databases: [DB] })
  }
  if (spec.vfs === 'machine') return buildRegistryVfs('machine', { ...(spec.config ?? {}) })
  throw new Error(`unknown VFS kind: ${spec.vfs}`)
}

function camelizeKeys(obj: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(obj).map(([k, v]) => [snakeToCamel(k), v]))
}

// A machine entry as the JSON spells it, with Python's snake_case keys
// camelized for the TS config classes, a host's sandbox block's too (a
// microsandbox's `sandbox` is its name): the same normalization the yaml
// loader applies.
function machineSpec(spec: Record<string, unknown>): Record<string, unknown> {
  const out = camelizeKeys(expand(spec) as Record<string, unknown>)
  if (isPlainObject(out.sandbox)) out.sandbox = camelizeKeys(out.sandbox)
  return out
}

/** Counts the reads `store` serves, under the store the workspace mounts for it. */
function trackReads(store: BaseVFS, mounted: BaseVFS): void {
  const original = store.read.bind(store)
  const calls: string[] = []
  BACKEND_READS.set(mounted, calls)
  store.read = (path, ...args) => {
    calls.push(path.virtual)
    return original(path, ...args)
  }
}

function backendReads(ws: Workspace): string[] {
  return ws.mounts().flatMap((entry) => BACKEND_READS.get(entry.vfs) ?? [])
}

function backendCounts(ws: Workspace): Map<string, number> {
  const counts = new Map<string, number>()
  function add(name: string, n: number) {
    counts.set(name, (counts.get(name) ?? 0) + n)
  }
  for (const { vfs } of ws.mounts()) {
    const reads = BACKEND_READS.get(vfs)
    if (reads) add('read', reads.length)
    if (vfs instanceof ShortcutRAMVFS || vfs instanceof IndexedRAMVFS) {
      for (const call of vfs.asked) add(call.split(' ', 1)[0] ?? call, 1)
    }
    if (vfs instanceof IndexedRAMVFS) {
      for (const [name, n] of Object.entries(vfs.results)) add(name, n)
    }
  }
  if (!counts.has('read')) throw new Error('backend_counts requires world.track_reads')
  return counts
}

/** What a simulated run puts between a case and the outside world. */
interface Simulated {
  around: (store: BaseVFS) => BaseVFS
  ids: IdSource
}

export async function buildWorkspace(
  world: World,
  runId: string,
  simulated?: Simulated,
): Promise<Workspace> {
  registerRuntimes(world.register_runtimes ?? {})
  const mounts: Record<string, MountSpec> = {}
  const seeds: [string, string, string][] = []
  const mountSpecs = world.mounts ?? { '/ram': { vfs: 'ram' } }
  for (const [index, [prefix, spec]] of Object.entries(mountSpecs).entries()) {
    const store = await buildVfs(spec, `${runId}-${index}`)
    const vfs = simulated?.around(store) ?? store
    if (spec.cache_reads === true) Object.defineProperty(vfs, 'cachesReads', { value: true })
    if (world.read_control !== undefined || world.track_reads === true) trackReads(store, vfs)
    const guards = Object.fromEntries(
      Object.entries(spec.limits ?? {}).map(([cmd, kwargs]) => [
        cmd,
        new Limit(camelizeKeys(kwargs)),
      ]),
    )
    const mode = (spec.mode ?? MountMode.EXEC) as MountMode
    mounts[prefix] =
      Object.keys(guards).length > 0 || spec.mode !== undefined ? [vfs, mode, guards] : vfs
    for (const [name, content] of Object.entries(spec.files ?? {})) {
      if (vfs instanceof IndexedRAMVFS) {
        // Seed the parent store before a nested mount shadows its keys.
        const path = PathSpec.fromStrPath(`/${name}`)
        if (name.includes('/')) await vfs.mkdir(path.parent, true)
        await vfs.write(path, ENC.encode(content))
      } else seeds.push([prefix, name, content])
    }
  }
  // A `<backend>+cache` variant serves repeat reads from the file cache,
  // which a workspace keeps only when its options ask for one.
  const options: Record<string, unknown> = {
    mode: MountMode.EXEC,
    cache: {},
    commandLimits: parseCommandLimits(world.command_limits),
  }
  if (simulated !== undefined) options.ids = simulated.ids
  if (world.session_id !== undefined) options.sessionId = world.session_id
  if (world.max_memory !== undefined) options.maxMemory = world.max_memory
  if (world.code_mode !== undefined) options.codeMode = world.code_mode
  if (world.network !== undefined) options.network = world.network
  if (world.machines !== undefined) {
    options.machines = Object.fromEntries(
      Object.entries(world.machines).map(([name, spec]) => [name, machineSpec(spec)]),
    )
  }
  if (world.route_policy !== undefined) {
    options.routePolicy = {
      script: new ScriptSource(world.route_policy.script, 'python'),
      runtime: world.route_policy.runtime,
    }
  }
  if (world.policies !== undefined) options.policies = world.policies.map(buildPolicy)
  if (world.profiles !== undefined) {
    options.profiles = Object.fromEntries(
      Object.entries(world.profiles).map(([name, doc]) => [
        name,
        SessionProfile(doc, `profile \`${name}\``),
      ]),
    )
  }
  if (world.profile !== undefined) options.profile = world.profile
  const ws = new Workspace(mounts, options)
  if (world.read_control !== undefined) ws.policies.add(new ReadControl(ws, world.read_control))
  if (world.decide_lines !== undefined) {
    ws.policies.add(new DecideLines(ws, world.decide_lines.path, world.decide_lines.lines))
  }
  for (const name of world.builtin_clis ?? []) ws.registerCli(name, cliSpecFor(name))
  if (world.vfs_md !== undefined) await ws.vfsMd(world.vfs_md)
  // The world's script CLIs, with inline source: each entry
  // embeds its program instead of naming a file, the same way a runtime
  // entry embeds a policy script here; cli.sh writes them back out to
  // files to drive the yaml path.
  for (const [name, entry] of Object.entries(world.clis ?? {})) {
    const options = { codeMode: entry.code_mode ?? true }
    if (entry.functions !== undefined) {
      ws.registerCli(name, functionsCli(entry.functions), null, options)
      continue
    }
    const spec = new CLI({
      spec: new CommandSpec({ name }),
      script: new ScriptSource(entry.script ?? '', entry.language ?? 'python'),
      ...(entry.machine !== undefined ? { machine: entry.machine } : {}),
      ...(entry.runtime !== undefined ? { runtime: entry.runtime } : {}),
    })
    ws.registerCli(name, spec, entry.config ?? null, options)
  }
  if (world.tools !== undefined) await ws.addTools(world.tools)
  const madeDirs = new Set<string>()
  for (const [prefix, name, content] of seeds) {
    // A nested seed needs its directory first: write refuses a missing
    // parent (GNU dest-parent semantics), and the op-level mkdir
    // creates the whole chain.
    const slash = name.lastIndexOf('/')
    if (slash > 0) {
      const dir = `${prefix}/${name.slice(0, slash)}`
      if (!madeDirs.has(dir)) {
        await ws.dispatch('mkdir', dir, [], { parents: true })
        madeDirs.add(dir)
      }
    }
    await ws.dispatch('write', `${prefix}/${name}`, [ENC.encode(content)])
  }
  // A seed is a file the backend already holds, not one the case wrote.
  await ws.cache.clear()
  for (const [prefix, spec] of Object.entries(mountSpecs)) {
    if (spec.write_on_batch_hit) writeOnBatchHit(ws, prefix, spec.write_on_batch_hit)
    for (const [name, content] of Object.entries(spec.pinned_files ?? {})) {
      ws.mount(prefix).revisions.set(norm(`${prefix}/${name}`), content)
    }
  }
  return ws
}

function check(
  caseId: string,
  label: string,
  expect: Expect,
  exitCode: number,
  stdout: string,
  stderr: string,
): string[] {
  const problems: string[] = []
  if (expect.exit !== undefined && exitCode !== expect.exit) {
    problems.push(
      `exit: expected ${expect.exit}, got ${exitCode} (stderr ${JSON.stringify(stderr.slice(-300))})`,
    )
  }
  if (expect.stdout !== undefined && stdout !== expect.stdout) {
    problems.push(
      `stdout: expected ${JSON.stringify(expect.stdout)}, got ${JSON.stringify(stdout)}`,
    )
  }
  if (expect.stdout_contains !== undefined && !stdout.includes(expect.stdout_contains)) {
    problems.push(
      `stdout missing ${JSON.stringify(expect.stdout_contains)}: got ${JSON.stringify(stdout)}`,
    )
  }
  if (expect.stderr !== undefined && stderr !== expect.stderr) {
    problems.push(
      `stderr: expected ${JSON.stringify(expect.stderr)}, got ${JSON.stringify(stderr)}`,
    )
  }
  if (expect.stderr_contains !== undefined && !stderr.includes(expect.stderr_contains)) {
    problems.push(
      `stderr missing ${JSON.stringify(expect.stderr_contains)}: got ${JSON.stringify(stderr)}`,
    )
  }
  return problems.map((p) => `${caseId} ${label}: ${p}`)
}

/**
 * The ops the op log took after `newest`, its newest record before a step
 * (undefined when it was empty), each as `op path`. The op log drops records
 * in place once it holds enough of them, so a count taken before a step is no
 * index into it afterwards; the record the step began after still marks where
 * its own start.
 */
function opsAfter(ws: Workspace, newest: Workspace['records'][number] | undefined): string[] {
  let start = 0
  if (newest !== undefined) {
    start = ws.records.lastIndexOf(newest) + 1
    if (start === 0) throw new Error('the op log dropped the record this step began after')
  }
  return ws.records.slice(start).map((r) => `${r.op} ${r.path}`)
}

function checkOps(expect: Expect, seen: string[]): string[] {
  const recorded = new Set([...seen, ...seen.map((entry) => entry.split(' ', 1)[0])])
  const problems: string[] = []
  for (const entry of expect.ops_contain ?? []) {
    if (!recorded.has(entry)) {
      problems.push(`op log missing ${JSON.stringify(entry)}: got ${JSON.stringify(seen)}`)
    }
  }
  for (const entry of expect.ops_absent ?? []) {
    if (recorded.has(entry)) {
      problems.push(`op log must not hold ${JSON.stringify(entry)}: got ${JSON.stringify(seen)}`)
    }
  }
  for (const [entry, want] of Object.entries(expect.ops_count ?? {})) {
    const got = seen.filter((s) => s === entry || s.split(' ', 1)[0] === entry).length
    if (got !== want) {
      problems.push(
        `op log holds ${JSON.stringify(entry)} ${String(got)} times, not ${String(want)}: got ${JSON.stringify(seen)}`,
      )
    }
  }
  return problems
}

// One facade step: call a typed Files convenience (`ws.vfs`) and check its
// value, bytes as their UTF-8 text. The JSON carries the python facade
// spelling (`is_dir`, `list_files`); snakeToCamel maps it onto the TS method.
async function runFacade(ws: Workspace, expect: Expect, spec: FacadeSpec): Promise<string[]> {
  const facade = ws.vfs as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>
  const method = facade[snakeToCamel(spec.method)]
  if (method === undefined) return [`facade has no method ${spec.method}`]
  const args: unknown[] = [spec.path]
  if (spec.data !== undefined) args.push(ENC.encode(spec.data))
  if (spec.offset !== undefined) args.push(spec.offset)
  if (spec.length !== undefined) args.push(spec.length)
  if (expect.errno !== undefined) {
    // The cross-language error assertion. `throws_contains` reads the
    // message, which the two languages word differently for the same
    // condition (python's OSError renders the strerror, the TypeScript
    // FsError carries only the path), so an errno case must name the
    // condition instead.
    let name = 'NONE'
    try {
      await method.apply(ws.vfs, args)
    } catch (err) {
      name = (err as { code?: string }).code ?? (err as Error).constructor.name
    }
    if (name !== expect.errno) return [`facade errno ${name}, expected ${expect.errno}`]
    return []
  }
  if (expect.throws_contains !== undefined) {
    try {
      await method.apply(ws.vfs, args)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      if (message.includes(expect.throws_contains)) return []
      return [
        `facade raised ${JSON.stringify(message)}, expected ` +
          `${JSON.stringify(expect.throws_contains)} in the message`,
      ]
    }
    return ['facade: expected an error, none raised']
  }
  const answer = await method.apply(ws.vfs, args)
  const value = answer instanceof Uint8Array ? DEC.decode(answer) : answer
  if (
    expect.value !== undefined &&
    JSON.stringify(value ?? null) !== JSON.stringify(expect.value)
  ) {
    return [
      `facade value ${JSON.stringify(value ?? null)}, expected ${JSON.stringify(expect.value)}`,
    ]
  }
  return []
}

/**
 * Run each branch on a session of its own, all at once. The branches
 * start together, so their ops reach the mounts interleaved as two
 * agents' would, and each is checked against its own `expect`. A branch
 * cannot check the op log: the workspace keeps one, and every branch's
 * ops land in it. Mirrors run.py `_run_parallel`.
 */
async function runParallel(
  ws: Workspace,
  caseId: string,
  index: number,
  branches: Step[],
): Promise<string[]> {
  const refused = branches.flatMap((branch, k) =>
    Object.keys(branch.expect ?? {}).some((key) => OP_LOG_CHECKS.has(key))
      ? [
          `${caseId} step[${index}].parallel[${k}]: a branch cannot check ` +
            "the op log, which holds every branch's ops",
        ]
      : [],
  )
  if (refused.length > 0) return refused
  const runs = branches.map((branch, k) => {
    const sessionId = `parallel-${index}-${k}`
    ws.createSession(sessionId)
    return runStep(ws, caseId, `step[${index}].parallel[${k}]`, branch, sessionId)
  })
  return (await Promise.all(runs)).flat()
}

/**
 * What plain bash on the docker machine answers `command`, reading the step's
 * stdin: a `same_as_bash` step expects exactly this, so it fails on any
 * difference between Mirage and the machine's own bash. A stream that is not
 * UTF-8 fails the case.
 */
function bashAnswer(command: string, stdin: string | undefined): Promise<Expect> {
  const container = process.env.MIRAGE_INTEG_DOCKER_CONTAINER ?? ''
  const strict = new TextDecoder('utf-8', { fatal: true })
  return new Promise((resolve, reject) => {
    const child = spawn(
      'docker',
      ['exec', ...(stdin !== undefined ? ['-i'] : []), container, 'bash', '-c', command],
      { stdio: [stdin !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'] },
    )
    const out: Buffer[] = []
    const err: Buffer[] = []
    child.stdout?.on('data', (chunk: Buffer) => out.push(chunk))
    child.stderr?.on('data', (chunk: Buffer) => err.push(chunk))
    child.on('error', reject)
    child.on('close', (code) => {
      try {
        resolve({
          exit: code ?? 1,
          stdout: strict.decode(Buffer.concat(out)),
          stderr: strict.decode(Buffer.concat(err)),
        })
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
    // A line that exits before reading all its input closes the pipe; its
    // close still reports the answer.
    child.stdin?.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code !== 'EPIPE') reject(error)
    })
    if (stdin !== undefined) child.stdin?.end(stdin)
  })
}

/**
 * Print who holds each end of the stdin pipes a stuck machine write runs
 * through (stdin-holders.sh), giving it STUCK_HOLDERS_MS. It leads a process
 * group of its own, and the whole group goes when it runs out of time or the
 * step ends first.
 */
async function printStdinHolders(ended: AbortSignal): Promise<void> {
  if (ended.aborted) return
  const child = spawn('bash', [join(SUITE_DIR, 'stdin-holders.sh')], {
    stdio: ['ignore', 'inherit', 'inherit'],
    detached: true,
  })
  const stop = (): void => {
    try {
      if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL')
    } catch {
      // The group is gone already.
    }
  }
  const late = setTimeout(() => {
    process.stderr.write(`--- stdin holders: no answer in ${String(STUCK_HOLDERS_MS / 1000)}s\n`)
    stop()
  }, STUCK_HOLDERS_MS)
  ended.addEventListener('abort', stop, { once: true })
  await new Promise<void>((resolve) => {
    child.on('close', () => {
      resolve()
    })
    child.on('error', (error) => {
      process.stderr.write(`--- stdin holders: ${error.message}\n`)
      resolve()
    })
  })
  clearTimeout(late)
  ended.removeEventListener('abort', stop)
}

/**
 * Print what a step still running after STUCK_STEP_MS waits on: the event
 * loop's active resources, the processes running on the workspace's
 * machines and who holds their stdin. A step that then hits its line
 * deadline says where it hung. Node keeps no stack of a pending promise, so
 * the resources stand in for the await chains the python runner prints.
 * `ended` fires when the step ends, after which the report prints nothing
 * more and its script goes.
 */
async function sayWhereStuck(ws: Workspace, where: string, ended: AbortSignal): Promise<void> {
  process.stderr.write(
    `--- ${where}: still running after ${String(STUCK_STEP_MS / 1000)}s\n` +
      `--- ${where}: active resources ${process.getActiveResourcesInfo().join(' ')}\n`,
  )
  let answered: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<null>((resolve) => {
    answered = setTimeout(() => {
      resolve(null)
    }, STUCK_SCAN_MS)
  })
  const stopped = new Promise<null>((resolve) => {
    ended.addEventListener(
      'abort',
      () => {
        resolve(null)
      },
      { once: true },
    )
  })
  const running = await Promise.race([ws.processes({ state: 'running' }), late, stopped])
  clearTimeout(answered)
  if (ended.aborted) return
  if (running === null) {
    process.stderr.write(
      `--- ${where}: the machines' scan did not answer in ${String(STUCK_SCAN_MS / 1000)}s\n`,
    )
  }
  for (const record of running ?? []) {
    process.stderr.write(
      `--- ${where}: running ${String(record.id.pid)} on ${record.machine}: ${record.command}\n`,
    )
  }
  await printStdinHolders(ended)
}

// Whether each call is spelled as its expected one, a `?` there standing for
// any one character, as in a name a command draws (zip's `ziXXXXXX`). Both
// are read by code point, as Python reads them.
export function callsMatch(actual: readonly string[], expected: readonly string[]): boolean {
  return (
    actual.length === expected.length &&
    actual.every((call, at) => {
      const made = [...call]
      const want = [...(expected[at] ?? '')]
      return (
        made.length === want.length && made.every((char, i) => want[i] === '?' || want[i] === char)
      )
    })
  )
}

async function runStep(
  ws: Workspace,
  caseId: string,
  label: string,
  given: Step,
  sessionId?: string,
  handles?: RetainedHandles,
): Promise<string[]> {
  const ended = new AbortController()
  const stuck = startWatch(() => {
    sayWhereStuck(ws, `${caseId} ${label}`, ended.signal).catch((error: unknown) => {
      if (ended.signal.aborted) return
      process.stderr.write(`--- ${caseId} ${label}: the stuck report failed: ${String(error)}\n`)
    })
  }, STUCK_STEP_MS)
  stuck.unref()
  let step: Step
  let before: string[]
  let nativeBefore: { log: string[]; offset: number }[]
  let start: Map<string, number> | undefined
  let problems: string[]
  try {
    step =
      given.same_as_bash === true && typeof given.command === 'string'
        ? { ...given, expect: await bashAnswer(given.command, given.stdin) }
        : given
    before = backendReads(ws)
    nativeBefore = nativeLogs(ws).map((log) => ({ log, offset: log.length }))
    if (step.expect?.backend_counts) start = backendCounts(ws)
    problems = await performStep(ws, caseId, label, step, sessionId, handles)
  } finally {
    stopWatch(stuck)
    ended.abort()
  }
  if (start && step.expect?.backend_counts) {
    const end = backendCounts(ws)
    for (const [name, want] of Object.entries(step.expect.backend_counts)) {
      const got = (end.get(name) ?? 0) - (start.get(name) ?? 0)
      if (got !== want)
        problems.push(`${caseId} ${label}: backend ${name}: expected ${want}, got ${got}`)
    }
  }
  if (step.expect?.native_calls !== undefined) {
    const actual = nativeBefore.flatMap(({ log, offset }) => log.slice(offset))
    if (!callsMatch(actual, step.expect.native_calls))
      problems.push(
        `${caseId} ${label}: native calls ${JSON.stringify(actual)}, expected ${JSON.stringify(step.expect.native_calls)}`,
      )
  }
  const after = backendReads(ws)
  for (const [path, count] of Object.entries(step.expect?.backend_reads ?? {})) {
    const actual = after.filter((p) => p === path).length - before.filter((p) => p === path).length
    if (actual !== count)
      problems.push(`${caseId} ${label}: backend read ${path}: expected ${count}, got ${actual}`)
  }
  return problems
}

async function performStep(
  ws: Workspace,
  caseId: string,
  label: string,
  step: Step,
  sessionId?: string,
  handles?: RetainedHandles,
): Promise<string[]> {
  const expect = step.expect ?? {}
  // The op log slice this step adds: ws.records delegates to the Files
  // facade's account, so the step's own ops are the tail.
  const newest = ws.records.at(-1)
  if (step.host_program !== undefined) {
    return runHostProgram(ws, caseId, label, step.host_program, expect)
  }
  if (step.add_policies !== undefined) {
    for (const spec of step.add_policies) ws.policies.add(buildPolicy(spec))
    return []
  }
  if (step.handle !== undefined) {
    if (handles === undefined) throw new Error('handle step needs a descriptor table')
    let content: string | null = null
    let value: Uint8Array | number | null = null
    let errnoName = 'NONE'
    try {
      value = await handles.run(step.handle)
      content = value instanceof Uint8Array ? DEC.decode(value) : null
    } catch (error) {
      errnoName = classify(error) ?? (error instanceof Error ? error.name : 'UNKNOWN')
    }
    const problems: string[] = []
    if (errnoName !== (expect.errno ?? 'NONE'))
      problems.push(`handle errno ${errnoName}, expected ${expect.errno ?? 'NONE'}`)
    if (expect.value !== undefined && value !== expect.value)
      problems.push(`handle value ${String(value)}, expected ${String(expect.value)}`)
    if (expect.content !== undefined && content !== expect.content)
      problems.push(
        `handle content ${JSON.stringify(content)}, expected ${JSON.stringify(expect.content)}`,
      )
    const seen = opsAfter(ws, newest)
    problems.push(...checkOps(expect, seen))
    return problems.map((p) => `${caseId} ${label}: ${p}`)
  }
  if (step.facade !== undefined) {
    const problems = await runFacade(ws, expect, step.facade)
    const seen = opsAfter(ws, newest)
    problems.push(...checkOps(expect, seen))
    return problems.map((p) => `${caseId} ${label}: ${p}`)
  }
  if (step.s3_put !== undefined) {
    await putS3(step.s3_put.key, step.s3_put.body)
    return []
  }
  if (step.add_machine !== undefined) {
    for (const [name, spec] of Object.entries(step.add_machine))
      ws.addMachine(name, machineSpec(spec))
    return []
  }
  if (step.wait_job !== undefined) {
    await ws.jobTable.wait(step.wait_job, ws.defaultSessionId)
    return []
  }
  if (step.profile !== undefined) {
    // The default session's profile from here on: a world's own profile
    // applies before its files are seeded, so a case that hides a seeded
    // file sets it as a step. Mirrors run.py.
    await ws.setSessionProfile(ws.defaultSessionId, SessionProfile(step.profile, 'step profile'))
    return []
  }
  if (step.rename !== undefined) {
    let errnoName = 'NONE'
    try {
      await ws.dispatch('rename', step.rename.src, [PathSpec.fromStrPath(step.rename.dst)])
    } catch (err) {
      errnoName = (err as { code?: string }).code ?? 'NONE'
    }
    if (errnoName !== (expect.errno ?? 'NONE')) {
      return [`${caseId} ${label}: rename errno ${errnoName}, expected ${expect.errno}`]
    }
    return []
  }
  if (step.read_op !== undefined) {
    // Reads through the dispatcher (the surface FUSE and programmatic
    // access share), where preVfs/postVfs policies fire.
    let errnoName = 'NONE'
    let content = ''
    try {
      const result = await ws.dispatch('read', step.read_op, [])
      content = DEC.decode(result as Uint8Array)
    } catch (err) {
      errnoName = (err as { code?: string }).code ?? 'NONE'
    }
    const problems: string[] = []
    if (errnoName !== (expect.errno ?? 'NONE')) {
      problems.push(`read_op errno ${errnoName}, expected ${expect.errno ?? 'NONE'}`)
    }
    if (expect.content !== undefined && content !== expect.content) {
      problems.push(
        `read_op content ${JSON.stringify(content)}, expected ${JSON.stringify(expect.content)}`,
      )
    }
    return problems.map((p) => `${caseId} ${label}: ${p}`)
  }
  if (typeof step.command !== 'string') throw new Error('a runnable step needs one command')
  let command = step.command
  if (typeof step.script === 'string') {
    const source = readFileSync(join(SUITE_DIR, '../fixtures/runtime', step.script), 'utf8')
    command += ' ' + singleQuote(source)
  }
  const options: Record<string, unknown> = {}
  if (sessionId !== undefined) options.sessionId = sessionId
  if (step.machine !== undefined) options.machine = step.machine
  if (step.stdin !== undefined) options.stdin = ENC.encode(step.stdin)
  if (expect.cancelled === true) {
    try {
      await ws.shell(command, options)
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') return []
      throw error
    }
    return [`${caseId} ${label}: expected session revocation to cancel the command`]
  }
  if (expect.throws_contains !== undefined) {
    try {
      await ws.shell(command, options)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      if (message.includes(expect.throws_contains)) return []
      return [
        `${caseId} ${label}: raised ${JSON.stringify(message)}, expected ` +
          `${JSON.stringify(expect.throws_contains)} in the message`,
      ]
    }
    return [`${caseId} ${label}: expected an error, none raised`]
  }
  const result = await ws.shell(command, options)
  const stdout = DEC.decode(result.stdout)
  const stderr = DEC.decode(result.stderr)
  const problems = check(caseId, label, expect, result.exitCode, stdout, stderr)
  const seen = opsAfter(ws, newest)
  problems.push(...checkOps(expect, seen).map((p) => `${caseId} ${label}: ${p}`))
  return problems
}

const requireCjs = createRequire(import.meta.url)
const AsyncFunction = Object.getPrototypeOf(async () => undefined).constructor as new (
  ...params: string[]
) => (...args: unknown[]) => Promise<unknown>

/** A stream that keeps what is written to it in `into`. */
function sink(into: string[]): NodeJS.WritableStream {
  return {
    write: (chunk: string) => {
      into.push(chunk)
      return true
    },
  } as unknown as NodeJS.WritableStream
}

/** A console writing into `out` and `err`, as a program's streams. */
function capture(out: string[], err: string[]): Console {
  return new Console({ stdout: sink(out), stderr: sink(err), ignoreErrors: false })
}

/**
 * Run one program the way `node -e` would, with node's `fs` pointed at the
 * workspace: the host entry point, `patchNodeFs`, for the program's run. The
 * program gets `require` and a `console` of its own; a throw prints what
 * node prints for it and exits 1. Mirrors run.py `_run_host_program`.
 */
async function runHostProgram(
  ws: Workspace,
  caseId: string,
  label: string,
  source: string,
  expect: Expect,
): Promise<string[]> {
  const newest = ws.records.at(-1)
  const out: string[] = []
  const err: string[] = []
  const guest = capture(out, err)
  const restore = patchNodeFs(ws)
  let exitCode = 0
  try {
    await new AsyncFunction('require', 'console', source)(requireCjs, guest)
  } catch (thrown) {
    guest.error(thrown)
    exitCode = 1
  } finally {
    restore()
  }
  const problems = check(caseId, label, expect, exitCode, out.join(''), err.join(''))
  const seen = opsAfter(ws, newest)
  problems.push(...checkOps(expect, seen).map((p) => `${caseId} ${label}: ${p}`))
  return problems
}

// What a case's `backends` entry needs on this host before it can run.
const BACKEND_REQUIRES: Record<string, string[]> = {
  ram: [],
  disk: [],
  ssh: ['env:MIRAGE_INTEG_SSH_HOST'],
  redis: ['env:REDIS_URL'],
  s3: ['s3'],
  gdrive: ['env:GWS_URL'],
}
// The guest language of every runtime a case's `runtimes` may name, and
// the line head a step's program runs under in it. A sandbox has none: it
// runs whole lines, so a case's plain commands are its program.
const RUNTIME_LANGUAGE: Record<string, string | null> = {
  monty: 'python',
  wasi: 'python',
  pyodide: 'python',
  quickjs: 'js',
  local: 'python',
  sandlock: 'python',
  host: 'node',
  docker: null,
  ssh: null,
  e2b: null,
  smolvm: null,
  microsandbox: null,
  apple_container: null,
  kubernetes: null,
}
const PROGRAM_HEAD: Record<string, string> = { python: 'python3 -c', js: 'node -e' }
// Every language a program or an `expect` may be keyed by. `node` is the
// host entry point's: node's own `fs`, where `js` is QuickJS's std/os.
const LANGUAGES = new Set(['python', 'js', 'node'])
// The runtime that is no runtime: the SDK's in-process entry point (`patchNodeFs`
// here, `with ws:` on the python host), which runs a program in the
// runner's own process with node's `fs` pointed at the workspace.
const HOST_RUNTIME = 'host'
// The expect keys that read the workspace's op log.
const OP_LOG_CHECKS = new Set(['ops_contain', 'ops_absent', 'ops_count'])
// How long a step runs before the runner prints what it waits on, well inside
// a line's 600 s deadline, so a step that then hangs says where.
const STUCK_STEP_MS = 240_000
// How long that print waits for the processes running on the machines, since
// a hung machine may not answer the scan either.
const STUCK_SCAN_MS = 20_000
// How long it gives stdin-holders.sh, which asks the box too.
const STUCK_HOLDERS_MS = 60_000
// What a `runtimes` entry needs on this host before it can run. A runtime
// missing here does not exist on this host (wasi is python's), so its
// variant is not listed at all. e2b is left out: E2B's sandbox proxy drops
// the JS SDK's command streams now and then (see the README).
const RUNTIME_REQUIRES: Record<string, string[]> = {
  monty: [],
  pyodide: [],
  quickjs: ['env:MIRAGE_QUICKJS_HOME'],
  local: [],
  sandlock: ['env:MIRAGE_INTEG_SANDLOCK'],
  host: [],
  docker: ['env:MIRAGE_INTEG_DOCKER_CONTAINER'],
  ssh: ['env:MIRAGE_INTEG_SSH_HOST'],
  smolvm: ['env:MIRAGE_INTEG_SMOLVM_MACHINE'],
  microsandbox: ['env:MIRAGE_INTEG_MICROSANDBOX_SANDBOX'],
  apple_container: ['env:MIRAGE_INTEG_APPLE_CONTAINER'],
  kubernetes: ['env:MIRAGE_INTEG_KUBERNETES_POD'],
}
// The world entry a runtime is built from, before a case's own `entry`
// narrows its captures or adds config. Mirrors run.py RUNTIME_ENTRY.
const RUNTIME_ENTRY: Record<string, { captures?: string[]; config?: Record<string, unknown> }> = {
  sandlock: { captures: ['python3', 'node', '@external'] },
  docker: { captures: ['@line'], config: { container: '${MIRAGE_INTEG_DOCKER_CONTAINER}' } },
  ssh: {
    captures: ['@line'],
    config: {
      host: '${MIRAGE_INTEG_SSH_HOST}',
      port: 2222,
      username: '${MIRAGE_INTEG_SSH_USERNAME}',
      identity_file: '${MIRAGE_INTEG_SSH_KEY}',
    },
  },
  e2b: { captures: ['@line'], config: { sandbox_id: '${MIRAGE_INTEG_E2B_SANDBOX}' } },
  smolvm: { captures: ['@line'], config: { machine: '${MIRAGE_INTEG_SMOLVM_MACHINE}' } },
  microsandbox: {
    captures: ['@line'],
    config: { sandbox: '${MIRAGE_INTEG_MICROSANDBOX_SANDBOX}' },
  },
  apple_container: {
    captures: ['@line'],
    config: { container: '${MIRAGE_INTEG_APPLE_CONTAINER}' },
  },
  kubernetes: { captures: ['@line'], config: { pod: '${MIRAGE_INTEG_KUBERNETES_POD}' } },
}
// Runtimes that need a host the hosted runners do not give every job: an
// unmet requirement skips their variants even under INTEG_RUNTIME_STRICT.
const OPTIONAL_RUNTIMES = new Set([
  'sandlock',
  'e2b',
  'smolvm',
  'microsandbox',
  'apple_container',
  'kubernetes',
])
// A machine provider's variant runs the remote runtime on a machine of that
// provider, its config the machine's `machines:` entry. Mirrors run.py
// `MACHINE_PROVIDERS`.
// The machine provider each of Mirage's own runtimes runs on, when it is
// not in process. Mirrors run.py ENGINE_PROVIDERS.
const ENGINE_PROVIDERS: Record<string, string> = { local: 'host' }
const MACHINE_PROVIDERS = new Set([
  'docker',
  'ssh',
  'e2b',
  'smolvm',
  'microsandbox',
  'apple_container',
  'kubernetes',
])

/**
 * The machines one runtime of a case's matrix runs on, by name. The
 * runtime's machine takes its name and runs it from its `RUNTIME_ENTRY`,
 * the case's `entry` captures and config laid over it. A machine
 * provider's variant adds the case's `also_machines`, each capturing what
 * an `also_entries` entry names for it and nothing else, that entry's
 * `config` laid over its own, such as another container. Mirrors run.py
 * `_machines`.
 */
function machinesFor(runtime: string, testCase: Case): Record<string, Record<string, unknown>> {
  const base = RUNTIME_ENTRY[runtime] ?? {}
  const override = testCase.entry ?? {}
  const config = { ...base.config, ...override.config }
  const captures = override.captures ?? base.captures
  let spec: Record<string, unknown>
  if (MACHINE_PROVIDERS.has(runtime)) spec = { provider: runtime, ...config }
  else if (runtime === 'sandlock') spec = { provider: 'host', sandbox: config }
  else if (ENGINE_PROVIDERS[runtime] !== undefined)
    spec = { provider: ENGINE_PROVIDERS[runtime], ...config }
  else spec = { provider: 'in_process', runtime, ...config }
  if (captures !== undefined) spec.captures = captures
  const machines: Record<string, Record<string, unknown>> = { [runtime]: spec }
  for (const name of testCase.also_machines ?? [])
    machines[name] = { provider: runtime, ...config, captures: [] }
  for (const entry of testCase.also_entries ?? []) {
    const also = machines[entry.machine]
    if (also === undefined) continue
    Object.assign(also, entry.config)
    also.captures = entry.captures
  }
  return machines
}

/**
 * The step with its `expect_on` entries for `keys` laid over `expect` in
 * order, a parallel step's branches each the same way. Mirrors run.py
 * `_overlay`.
 */
function overlay(step: Step, keys: string[]): Step {
  const on = step.expect_on ?? {}
  let expect: Expect = { ...(step.expect ?? {}) }
  for (const key of keys) expect = { ...expect, ...on[key] }
  const overlaid: Step = { ...step, expect }
  if (step.parallel !== undefined) overlaid.parallel = step.parallel.map((b) => overlay(b, keys))
  return overlaid
}

/**
 * One step as a runtime of `language` runs it, and whether it holds a
 * guest program; null when nothing in it runs there. A `program` (inline
 * source) or `script` (a fixture path) maps a guest language to what that
 * language runs, under `python3 -c` or `node -e`, and a `command` map
 * gives the whole line per language. An `expect` keyed by language, as
 * `program` is, gives each language its own answer, and must hold one for
 * the language. A parallel step keeps the branches that run there. The
 * host entry point runs a program in the runner itself (`host_program`), so it
 * has no line for a `command` map to give. Mirrors run.py `_step_for`.
 */
function stepFor(step: Step, language: string | null, onHost = false): [Step | null, boolean] {
  if (step.parallel !== undefined) {
    if (onHost) throw new Error('the host entry point runs no parallel step')
    const mapped = step.parallel.map((branch) => stepFor(branch, language))
    const branches = mapped.flatMap(([branch]) => (branch === null ? [] : [branch]))
    if (branches.length === 0) return [null, false]
    return [{ ...step, parallel: branches }, mapped.some(([, guest]) => guest)]
  }
  const key = (['program', 'script', 'command'] as const).find((k) => typeof step[k] === 'object')
  if (key === undefined) return [step, false]
  const source = language === null ? undefined : (step[key] as Record<string, string>)[language]
  if (language === null || source === undefined) return [null, false]
  const head = PROGRAM_HEAD[language] ?? ''
  const rest = { ...step }
  delete rest.program
  delete rest.script
  let mapped: Step
  if (onHost) {
    if (key === 'command') throw new Error('the host entry point has no line for a command map')
    const program =
      key === 'script'
        ? readFileSync(join(SUITE_DIR, '../fixtures/runtime', source), 'utf8')
        : source
    mapped = { ...rest, host_program: program }
  } else if (key === 'program') {
    mapped = { ...rest, command: `${head} ${singleQuote(source)}` }
  } else if (key === 'script') {
    mapped = { ...rest, command: head, script: source }
  } else {
    mapped = { ...rest, command: source }
  }
  const expect = step.expect ?? {}
  if (Object.keys(expect).some((k) => LANGUAGES.has(k))) {
    const own = (expect as Record<string, Expect | undefined>)[language]
    if (own === undefined) throw new Error(`an expect keyed by language holds no ${language}`)
    mapped.expect = own
  }
  return [mapped, true]
}

/**
 * The case as one runtime runs it, or null when nothing runs there. Each
 * step runs as `stepFor` maps it to the runtime's language; a step with
 * nothing in that language is left out, and a case left with no program
 * is not the runtime's. A step's `expect_on` keyed by the runtime, then
 * by `runtime@host`, is what it answers differently, and the case's
 * `filesystem` entry for it is the capabilities it declares, and a
 * `tools` entry that names no machine runs on the runtime's. Mirrors run.py
 * `_for_runtime`.
 */
function forRuntime(testCase: Case, runtime: string): Case | null {
  const language = RUNTIME_LANGUAGE[runtime] ?? null
  const onHost = runtime === HOST_RUNTIME
  const steps: Step[] = []
  let programs = 0
  for (const listed of testCase.steps ?? []) {
    let mapped: [Step | null, boolean]
    try {
      mapped = stepFor(listed, language, onHost)
    } catch (err) {
      throw new Error(`${testCase.id}@${runtime}: ${(err as Error).message}`, { cause: err })
    }
    const [step, guest] = mapped
    if (step === null) continue
    if (guest) programs += 1
    steps.push(overlay(step, [runtime, `${runtime}@${HOST}`]))
  }
  if (programs === 0 && language !== null) return null
  const world = structuredClone(testCase.world ?? {})
  if (!onHost) {
    world.machines = { ...machinesFor(runtime, testCase), ...world.machines }
    if (world.tools !== undefined) {
      world.tools = Object.fromEntries(
        Object.entries(world.tools).map(([name, entry]) => [name, { machine: runtime, ...entry }]),
      )
    }
  }
  return {
    ...testCase,
    id: `${testCase.id}@${runtime}`,
    runtime,
    world,
    steps,
    requires: [...(testCase.requires ?? []), ...(RUNTIME_REQUIRES[runtime] ?? [])],
    optional: OPTIONAL_RUNTIMES.has(runtime),
    filesystem: Object.fromEntries(
      Object.entries(testCase.filesystem ?? {}).filter(([name]) => name === runtime),
    ),
  }
}

/**
 * The case once per runtime and backend it names. `runtimes` pins that one
 * behavior holds whatever guest runs it (see `forRuntime`), `backends`
 * that it holds whatever serves the mount: each backend variant swaps the
 * RAM mounts for that backend, an S3 one under a prefix of its own. Each
 * variant takes its runtime's and backend's requirements. A step's
 * `expect_on` keyed by the backend, then by `runtime@backend`, holds what
 * that variant answers differently. Mirrors run.py `_variants`.
 */
export function variants(testCase: Case): Case[] {
  if (testCase.runtimes === undefined) return backendVariants(testCase)
  const unknown = testCase.runtimes.filter((r) => RUNTIME_LANGUAGE[r] === undefined)
  if (unknown.length > 0) throw new Error(`${testCase.id}: unknown runtimes ${unknown.join(', ')}`)
  const only = new Set((process.env.INTEG_RUNTIMES ?? '').split(',').filter((r) => r !== ''))
  return testCase.runtimes
    .filter((runtime) => RUNTIME_REQUIRES[runtime] !== undefined)
    .filter((runtime) => only.size === 0 || only.has(runtime))
    .flatMap((runtime) => {
      const variant = forRuntime(testCase, runtime)
      return variant === null ? [] : backendVariants(variant)
    })
}

function backendVariants(testCase: Case): Case[] {
  if (testCase.backends === undefined) return [testCase]
  return testCase.backends.map((backend) => {
    // `<backend>+cache` serves repeat reads from the file cache.
    const [base = backend, cached = ''] = backend.split('+', 2)
    if (cached !== '' && cached !== 'cache') {
      throw new Error(`${testCase.id}: unknown backend ${backend}`)
    }
    const world = structuredClone(testCase.world ?? {})
    for (const spec of Object.values(world.mounts ?? {})) {
      if (spec.vfs === 'ram') {
        spec.vfs = base
        spec.scoped = true
        if (cached !== '') spec.cache_reads = true
      }
    }
    return {
      ...testCase,
      id: `${testCase.id}@${backend}`,
      backend,
      world,
      requires: [
        ...(testCase.requires ?? []),
        ...(BACKEND_REQUIRES[base] ?? [`unknown backend ${backend}`]),
      ],
    }
  })
}

/**
 * Whether the step reaches what every case reaches: a machine it adds, the
 * box's own bash, the bucket's root. Mirrors run.py `_shares`.
 */
function shares(step: Step): boolean {
  return (
    step.add_machine !== undefined ||
    step.same_as_bash === true ||
    step.s3_put !== undefined ||
    (step.parallel ?? []).some(shares)
  )
}

/**
 * Whether the case shares nothing with another: each machine runs in this
 * process, each mount is a store of the run's own, and no step reaches
 * further. Only such a case runs beside the other cases of its host.
 * Mirrors run.py `_stands_alone`.
 */
function standsAlone(testCase: Case): boolean {
  const world = testCase.world ?? {}
  return (
    Object.values(world.machines ?? {}).every((machine) => machine.provider === 'in_process') &&
    Object.values(world.mounts ?? {}).every(
      (spec) => OWN_STORES.has(spec.vfs) || (spec.vfs === 's3' && spec.scoped === true),
    ) &&
    !(testCase.steps ?? []).some(shares)
  )
}

/**
 * Whether this driver runs the case. Alone, it runs every case. Beside
 * others, the first to make the case's directory in the folder they share
 * does, and a helper asks only for a case that stands alone, which leaves
 * the rest to the driver it helps, one at a time as before. The directory
 * includes the case's position so distinct entries with the same id still
 * run. Mirrors run.py `_claim`.
 */
function claim(suite: string, place: number, testCase: Case): boolean {
  if (CLAIMS === '') return true
  if (HELPER && !standsAlone(testCase)) return false
  try {
    mkdirSync(join(CLAIMS, encodeURIComponent(`${suite}/${String(place)}/${testCase.id}`)))
    return true
  } catch (err) {
    if ((err as { code?: string }).code === 'EEXIST') return false
    throw err
  }
}

/**
 * The `expect_on` keys a backend variant answers to, weakest first: a cached
 * one answers as its backend does, then as itself. Mirrors Python's
 * `_backend_keys`.
 */
function backendKeys(backend: string | undefined, runtime: string | undefined): string[] {
  if (backend === undefined) return []
  const names = [...new Set([backend.split('+', 1)[0] ?? backend, backend])]
  return runtime === undefined ? names : [...names, ...names.map((name) => `${runtime}@${name}`)]
}

// Remove the directory each disk and ssh backend mount was given; an ssh root
// goes over the mount's own connection, so this runs before the close.
async function removeRoots(ws: Workspace): Promise<void> {
  for (const entry of ws.mounts()) {
    const vfs = entry.vfs
    if (vfs instanceof DiskVFS) rmSync(vfs.root, { recursive: true })
    else if (vfs instanceof SSHVFS)
      await removeRemote(await vfs.accessor.sftp(), vfs.config.root ?? '/')
  }
}

async function removeRemote(sftp: SFTPWrapper, dir: string): Promise<void> {
  const entries = await new Promise<FileEntryWithStats[]>((resolveFn, rejectFn) => {
    sftp.readdir(dir, (err, list) => {
      if (err) rejectFn(err)
      else resolveFn(list)
    })
  })
  for (const entry of entries) {
    const path = `${dir}/${entry.filename}`
    if (entry.attrs.isDirectory()) {
      await removeRemote(sftp, path)
      continue
    }
    await new Promise<void>((resolveFn, rejectFn) => {
      sftp.unlink(path, (err) => {
        if (err) rejectFn(err)
        else resolveFn()
      })
    })
  }
  await new Promise<void>((resolveFn, rejectFn) => {
    sftp.rmdir(dir, (err) => {
      if (err) rejectFn(err)
      else resolveFn()
    })
  })
}

/** Runs the case's steps in order and says where one differs from what it expects. */
export async function runSteps(
  ws: Workspace,
  caseId: string,
  testCase: Case,
  handles: RetainedHandles,
): Promise<string[]> {
  const problems: string[] = []
  const keys = backendKeys(testCase.backend, testCase.runtime)
  for (const [index, listed] of (testCase.steps ?? []).entries()) {
    const step = overlay(listed, keys)
    problems.push(
      ...(step.parallel !== undefined
        ? await runParallel(ws, caseId, index, step.parallel)
        : await runStep(ws, caseId, `step[${index}]`, step, undefined, handles)),
    )
  }
  return problems
}

async function runCase(suite: string, testCase: Case): Promise<string[]> {
  const caseId = `${suite}/${testCase.id}`
  const world = testCase.world ?? {}
  const runId = Math.random().toString(16).slice(2, 10)
  if (testCase.build_error !== undefined) {
    let ws: Workspace
    try {
      ws = await buildWorkspace(world, runId)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      if (message.includes(testCase.build_error.contains)) return []
      return [
        `${caseId}: build raised ${JSON.stringify(message)}, expected ` +
          `${JSON.stringify(testCase.build_error.contains)} in the message`,
      ]
    }
    await ws.close()
    return [`${caseId}: expected the world build to fail`]
  }
  const ws = await buildWorkspace(world, runId)
  const handles = new RetainedHandles(ws)
  const problems: string[] = []
  try {
    for (const [name, operations] of Object.entries(testCase.filesystem ?? {})) {
      const runtime = ws.engines().find((entry) => entry.name === name)
      if (runtime === undefined) throw new Error(`Missing runtime ${name}`)
      const supported = new Set<string>(runtime.filesystem)
      for (const [operation, expected] of Object.entries(operations)) {
        if (supported.has(operation) !== expected)
          problems.push(
            `${caseId}: ${name} filesystem ${operation}: expected ${expected}, got ${supported.has(operation)}`,
          )
      }
    }
    problems.push(...(await runSteps(ws, caseId, testCase, handles)))
  } finally {
    try {
      await handles.close()
    } finally {
      try {
        await removeRoots(ws)
      } finally {
        await ws.close()
      }
    }
  }
  return problems
}

/** What the runtimes a case's world machines name need, as the same runtime in a `runtimes` matrix would. */
function machineRequires(testCase: Case): string[] {
  return Object.values(testCase.world?.machines ?? {}).flatMap(
    (machine) => RUNTIME_REQUIRES[String(machine.runtime)] ?? [],
  )
}

/**
 * Every suite by name, `<folder>/<name>`, and its file: those under
 * integ/runtime, then those in integ/tools' runtime folders.
 */
export function suitePaths(): [string, string][] {
  const listed = (base: string, dir: string): [string, string][] =>
    readdirSync(join(base, dir), { recursive: true, encoding: 'utf8' })
      .filter((f) => f.endsWith('.json'))
      .map((f) => {
        const rel = join(dir, f).split(sep).join('/')
        return [rel.slice(0, -'.json'.length), join(base, dir, f)]
      })
  const paths = [
    ...listed(SUITE_DIR, ''),
    ...TOOL_SUITES.flatMap((folder) => listed(TOOLS_DIR, folder)),
  ]
  return paths.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
}

async function main(): Promise<number> {
  const only = new Set(process.argv.slice(2))
  const strict = process.env.INTEG_RUNTIME_STRICT === '1'
  let passed = 0
  let failed = 0
  let skipped = 0
  const failures: string[] = []
  for (const [name, path] of suitePaths()) {
    if (only.size > 0 && ![...only].some((o) => name === o || name.startsWith(`${o}/`))) continue
    const suite = JSON.parse(readFileSync(path, 'utf8')) as Suite
    const requires = suite.requires ?? {}
    const hostRequires = Array.isArray(requires) ? requires : (requires[HOST] ?? [])
    const unmet = hostRequires.filter((r) => !requirementMet(r))
    if (unmet.length > 0) {
      // The driver a helper works beside says so once.
      if (HELPER) continue
      if (strict && suite.optional !== true) {
        failures.push(`${name}: unmet requirements ${unmet.join(', ')} (INTEG_RUNTIME_STRICT=1)`)
        failed += 1
      } else {
        console.log(`skip ${name} (unmet: ${unmet.join(', ')})`)
        skipped += 1
      }
      continue
    }
    for (const [place, listed] of suite.cases.entries()) {
      const hosts = listed.hosts ?? ['python', 'typescript']
      if (!hosts.includes(HOST)) continue
      for (const testCase of variants(listed)) {
        if (!claim(name, place, testCase)) continue
        const unmetCase = [...(testCase.requires ?? []), ...machineRequires(testCase)].filter(
          (r) => !requirementMet(r),
        )
        if (unmetCase.length > 0) {
          if (strict && testCase.optional !== true) {
            failures.push(
              `${name}/${testCase.id}: unmet requirements ${unmetCase.join(', ')} (INTEG_RUNTIME_STRICT=1)`,
            )
            failed += 1
          } else {
            console.log(`skip ${name}/${testCase.id} (unmet: ${unmetCase.join(', ')})`)
          }
          continue
        }
        const problems = await runCase(name, testCase)
        if (problems.length > 0) {
          failed += 1
          failures.push(...problems)
          console.log(`FAIL ${name}/${testCase.id}`)
        } else {
          passed += 1
          console.log(`ok ${name}/${testCase.id}`)
        }
      }
    }
  }
  console.log(`\n${passed} passed, ${failed} failed, ${skipped} suites skipped`)
  for (const line of failures) console.log(`  ${line}`)
  return failures.length > 0 ? 1 : 0
}

const started = process.argv[1]
if (started !== undefined && realpathSync(started) === fileURLToPath(import.meta.url)) {
  main()
    .then((code) => process.exit(code))
    .catch((err: unknown) => {
      console.error(err)
      process.exit(1)
    })
}

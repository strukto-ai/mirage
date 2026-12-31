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

import type { Caller } from './context/session_context.ts'
import type { Dispatcher } from './workspace/dispatcher/dispatcher.ts'
import { RAMIndexCacheStore } from './cache/index/ram.ts'
import type { IndexCacheStore } from './cache/index/store.ts'
import type { Handed } from './vfs/types.ts'
import type { NamespaceLinks, OpKwargs } from './view/types.ts'
import type { MountRow } from './workspace/types.ts'
import type { Measured, WriteContext } from './cache/types.ts'
import { type FileStat, FileType, MountMode, PathSpec, type Visibility } from './types.ts'
import { VFS } from './vfs/base.ts'
import { RAMVFS } from './vfs/ram/ram.ts'
import { Digest } from './stdlib/hashlib.ts'
import { stripSlash } from './stdlib/str.ts'
import { mountedPath } from './utils/key_prefix.ts'
import { ancestors } from './utils/path.ts'
import { makeResolveGlob } from './utils/glob_walk.ts'
import type { BackendClient } from './core/api/base.ts'
import { setMountGate } from './context/session_context.ts'
import { MountEntry } from './workspace/mount/mount.ts'
import { Workspace } from './workspace/workspace/workspace.ts'
import { Files, type FilesOptions } from './workspace/files.ts'
import { NamespaceReader } from './workspace/dispatcher/reader.ts'
import { enotsup, fsError } from './errors/fs.ts'
import { IOResult, type ByteSource } from './io/types.ts'
import type { DispatchFn } from './runtime/types.ts'
import type { RAMState } from './core/ram/client.ts'
import type { StorageUsage } from './vfs/capacity.ts'
import { commandTree } from './policy/profile.ts'
import {
  AdmissionRules,
  type CommandContext,
  type CommandNode,
  type ScopedTree,
} from './policy/types.ts'
import { readLine } from './workspace/executor/command/reading.ts'
import { lineFacts } from './workspace/lookup/constants.ts'
import { configureLogging, type LogAttributes, type LogLevel } from './utils/log.ts'
import { MountRegistry } from './workspace/mount/registry.ts'
import { normalizeTree, BUILTIN_GRAMMARS } from './workspace/session/validate.ts'

/** A body that never ends, and whether whoever read it has cancelled it. */
export function endlessBody(): { body: ReadableStream<Uint8Array>; cancelled: () => boolean } {
  let left = false
  const body = new ReadableStream<Uint8Array>({
    pull(sink) {
      sink.enqueue(new Uint8Array(4))
    },
    cancel() {
      left = true
    },
  })
  return { body, cancelled: () => left }
}

/** Every value an async iterable yields, in order. */
export async function collected<T>(values: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = []
  for await (const value of values) out.push(value)
  return out
}

/** A RAM client whose store holds at most `cap` bytes. */
export function capped(cap: number, files: Record<string, string> = {}): [RAMState, StorageUsage] {
  const vfs = new RAMVFS({ capacity: cap })
  for (const [key, text] of Object.entries(files))
    vfs.store.files.set(key, new TextEncoder().encode(text))
  if (vfs.usage === null) throw new Error('a capped store has a usage')
  return [vfs.client, vfs.usage]
}

/** A RAM mount path for core calls: `/a/b` keyed as the store keys it. */
export function ramPath(virtual: string): PathSpec {
  return new PathSpec({ virtual, directory: virtual, vfsPath: stripSlash(virtual) })
}

/** The bytes a RAM client's table holds. */
export function tableBytes(client: RAMState): number {
  let total = 0
  for (const data of client.store.files.values()) total += data.byteLength
  return total
}

/**
 * A VFS called the way a mount calls it: through the dispatcher, one index
 * store per instance, so a driver can be exercised without a Workspace. A
 * verb the VFS does not answer is a `no op registered` error, the same
 * answer a mount gives.
 */
class MountedVFS {
  readonly index: IndexCacheStore
  private readonly mount: MountEntry

  constructor(readonly vfs: VFS) {
    this.index = new RAMIndexCacheStore({ ttl: vfs.indexTtl })
    this.mount = new MountEntry({ prefix: '/', vfs, mode: MountMode.WRITE })
  }

  /** Whether the dispatcher answers `name` on this VFS. */
  has(name: string): boolean {
    return this.mount.answers(name)
  }

  /** Call op `name` on `path`; `index` defaults to this instance's store. */
  call(
    name: string,
    path: PathSpec,
    args: readonly unknown[] = [],
    kwargs: OpKwargs = {},
  ): Promise<unknown> {
    return this.mount.callKeyed(name, path, args, { index: this.index, ...kwargs })
  }

  read(path: PathSpec, kwargs: OpKwargs = {}): Promise<Uint8Array> {
    return this.call('read', path, [], kwargs) as Promise<Uint8Array>
  }

  readdir(path: PathSpec): Promise<string[]> {
    return this.call('readdir', path) as Promise<string[]>
  }

  stat(path: PathSpec): Promise<FileStat> {
    return this.call('stat', path) as Promise<FileStat>
  }

  /** Expand a pattern over this VFS's listings, as a shell glob walks them. */
  glob(path: PathSpec): Promise<PathSpec[]> {
    return makeResolveGlob((p) => this.readdir(p), this.vfs.walkLimit)([path])
  }

  async write(path: PathSpec, data: Uint8Array): Promise<void> {
    await this.call('write', path, [data])
  }

  async append(path: PathSpec, data: Uint8Array): Promise<void> {
    await this.call('append', path, [data])
  }

  async create(path: PathSpec): Promise<void> {
    await this.call('create', path)
  }

  async mkdir(path: PathSpec, parents = false): Promise<void> {
    await this.call('mkdir', path, [], parents ? { parents: true } : {})
  }

  async unlink(path: PathSpec): Promise<void> {
    await this.call('unlink', path)
  }

  async rmdir(path: PathSpec): Promise<void> {
    await this.call('rmdir', path)
  }

  async rename(src: PathSpec, dst: PathSpec): Promise<void> {
    await this.call('rename', src, [dst])
  }

  async truncate(path: PathSpec, length: number): Promise<void> {
    await this.call('truncate', path, [length])
  }
}

const TABLES = new WeakMap<VFS, MountedVFS>()

/** The dispatcher of `vfs`, bound once per instance so its index store persists across calls. */
export function ops(vfs: VFS): MountedVFS {
  let table = TABLES.get(vfs)
  if (table === undefined) {
    table = new MountedVFS(vfs)
    TABLES.set(vfs, table)
  }
  return table
}

type ReadLike = (
  path: PathSpec,
  index?: IndexCacheStore,
  offset?: number,
  size?: number | null,
) => Promise<Uint8Array>

/**
 * Have this one `vfs` render reads of `filetype` with `fn`, which takes
 * `read`'s arguments, window included, as a renderer method does.
 */
export function render<V extends VFS>(vfs: V, filetype: string, fn: ReadLike): V {
  const name = 'render' + filetype.replaceAll('.', '_')
  Object.assign(vfs, { [name]: fn, renderers: { ...vfs.renderers, [filetype]: name } })
  return vfs
}

/**
 * A `cls` VFS over `client`, its constructor skipped: the class's functions
 * with the base facts, so a test drives a backend's functions with an
 * client of its own. A fact the class declares is not set; pass the ones a
 * test relies on.
 */
export function vfsOver<V extends VFS>(
  cls: { prototype: V },
  client: BackendClient,
  facts: Partial<Record<keyof V, unknown>> = {},
): V {
  const vfs = new VFS({ client })
  Object.setPrototypeOf(vfs, cls.prototype)
  return Object.assign(vfs as V, facts)
}

type Answer = (path: PathSpec, args: readonly unknown[], kwargs: OpKwargs) => unknown

/**
 * Files whose dispatcher answers each op `answers` names, and refuses any
 * other the way a mount without that function does (ENOTSUP), except
 * `before_full_walk`, which passes as it does on a mount with no
 * `walkLimit`: a command's files over a fake backend, for a test that
 * drives a builder alone. `rows`
 * is the mount table (`readers`), `links` the namespace's link table. Mirrors
 * Python's `tests/fixtures/answers.Answers`.
 */
export function answeringFiles(
  answers: Readonly<Record<string, Answer>>,
  options: FilesOptions = {},
  rows: readonly (MountRow | string)[] = [],
  links: NamespaceLinks | null = null,
): Files {
  const dispatch: DispatchFn = async (name, path, args = [], kwargs = {}) => {
    const answer = answers[name]
    if (answer === undefined && name === 'before_full_walk') return [null, new IOResult()]
    if (answer === undefined) throw enotsup('fake', name, path)
    return [await answer(path, args, kwargs), new IOResult()]
  }
  return new Files(
    dispatch,
    rows.length === 0 && links === null ? null : readers(rows, links),
    null,
    { ...options, logOps: false },
  )
}

/**
 * A namespace's readers over a fixed mount table and link table, for files
 * that stand outside a workspace; a prefix alone stands for a RAM mount
 * there. Mirrors Python's `tests.fixtures.readers`.
 */
export function readers(
  rows: readonly (MountRow | string)[] = [],
  links: NamespaceLinks | null = null,
  visibility: Visibility | null = null,
): (sessionId: string | null) => NamespaceReader {
  const table = rows.map((row): MountRow =>
    typeof row === 'string' ? { prefix: row, kind: 'ram', mode: MountMode.WRITE } : row,
  )
  return (sessionId) =>
    new NamespaceReader(
      links,
      () => table,
      sessionId,
      () => visibility,
    )
}

const WORKSPACES = new WeakMap<VFS, Workspace>()

/**
 * Run `fn` the way a command on `vfs` runs: `vfs` mounted alone at `prefix`
 * in a workspace of its own (one per VFS), `fn` handed the workspace's files,
 * which a command reads and writes through (`ctx.vfs`), inside the mount's
 * command scope.
 */
export function onMount<T>(
  vfs: VFS,
  fn: (files: Files) => Promise<T> | T,
  prefix = '/',
): Promise<T> {
  let ws = WORKSPACES.get(vfs)
  if (ws === undefined) {
    ws = new Workspace({ [prefix]: vfs }, { mode: MountMode.WRITE })
    WORKSPACES.set(vfs, ws)
  }
  const files = ws.vfs
  const at = prefix.endsWith('/') ? prefix : `${prefix}/`
  return setMountGate(at, MountMode.WRITE, async () => fn(files))
}

/**
 * A write context whose store holds `s0` and records what it keeps, for a
 * refusal test where the store's version, the write's and the one sent all
 * differ. Mirrors Python's `tests/fixtures/write_context.KeptVersions`.
 */
export function keptVersions(vfs: string): { context: WriteContext; kept: Measured[] } {
  const kept: Measured[] = []
  const context: WriteContext = {
    vfs,
    conditions: ['put', 'copy', 'delete'],
    readVersion: () => Promise.resolve('s0'),
    readVersions: (paths) => Promise.resolve(paths.map(() => 's0')),
    drop: () => Promise.resolve(),
    keep: (_path, version) => {
      kept.push(version)
      return Promise.resolve()
    },
  }
  return { context, kept }
}

/**
 * Record every call the workspace's dispatcher serves from now on, by op
 * name and virtual path: where a line's own I/O is judged. `before` runs
 * ahead of each call, so a test can hold one mid-command. Mirrors the
 * Python `dispatched` test fixture.
 */
export function dispatched(
  ws: Workspace,
  before?: (name: string, path: PathSpec) => Promise<void>,
): [string, string][] {
  const seen: [string, string][] = []
  const dispatcher = (ws as unknown as { dispatcher: Dispatcher }).dispatcher
  // Every view the dispatcher makes for a session or a caller is watched.
  const watch = (bound: Dispatcher): Dispatcher => {
    const target = bound as unknown as {
      dispatchAdmitted: DispatchFn
      forCaller: (caller: Caller) => Dispatcher
    }
    const real = target.dispatchAdmitted
    target.dispatchAdmitted = async (name, path, args, kwargs, report) => {
      seen.push([name, path.virtual])
      if (before !== undefined) await before(name, path)
      return real(name, path, args, kwargs, report)
    }
    const forCaller = target.forCaller.bind(bound)
    target.forCaller = (caller) => watch(forCaller(caller))
    return bound
  }
  const bind = dispatcher.forSession.bind(dispatcher)
  dispatcher.forSession = (session) => watch(bind(session))
  return seen
}

/**
 * A RAM mount standing in for a remote store: it keeps its reads, and reads a
 * batch in one call where `batched`, counting both. Mirrors the Python
 * `BatchedRAM` test fixture.
 */
export class BatchedRAM extends RAMVFS {
  override readonly cachesReads: boolean = true
  override readonly local: boolean = false
  readonly reads: string[] = []
  readonly batches: string[][] = []

  constructor(readonly batched = true) {
    super()
    this.store.dirs.add('/')
    this.store.dirs.add('/secret')
    for (const name of ['a', 'b', 'secret/c']) {
      this.store.files.set(`/${name}`, new TextEncoder().encode(`${name.slice(-1)}\n`))
    }
  }

  override supports(name: string): boolean {
    return name === 'batchRead' ? this.batched : super.supports(name)
  }

  override read(
    path: PathSpec,
    handed?: Handed,
    offset = 0,
    size: number | null = null,
  ): Promise<ByteSource> | AsyncIterable<Uint8Array> {
    this.reads.push(path.virtual)
    return super.read(path, handed, offset, size)
  }

  override batchRead(paths: PathSpec[]): Promise<Map<string, Uint8Array>> {
    this.batches.push(paths.map((path) => path.virtual))
    return Promise.resolve(
      new Map(
        paths.map((path) => [
          path.virtual,
          this.store.files.get(`/${stripSlash(path.vfsPath)}`) ?? new Uint8Array(),
        ]),
      ),
    )
  }
}

/**
 * A RAM mount that holds its data locally, as RAM does, so a read-ahead reads
 * its files for the command instead of warming a read cache; it reads a batch
 * in one call where `batched`, counting both. Twin of Python's `HeldRAM`.
 */
export class HeldRAM extends BatchedRAM {
  override readonly cachesReads: boolean = false
  override readonly local: boolean = true
}

/**
 * A `commands` block read and held by the built-in grammars' canonical
 * names, as a session holds it.
 */
export function tree(block: Record<string, unknown>): CommandNode {
  return normalizeTree(commandTree(block), BUILTIN_GRAMMARS, 'commands', true)
}

/**
 * A session's command trees from blocks as a profile writes them: the
 * top-level block, each mount's block by prefix, and inline permissions'.
 */
export function trees(
  commands: Record<string, unknown> | null = null,
  mounts: Record<string, Record<string, unknown>> = {},
  inline: Record<string, unknown> | null = null,
): AdmissionRules {
  const out: ScopedTree[] =
    commands === null ? [] : [{ tree: tree(commands), mount: '', inline: false }]
  for (const [prefix, block] of Object.entries(mounts))
    out.push({ tree: tree(block), mount: prefix, inline: false })
  if (inline !== null) out.push({ tree: tree(inline), mount: '', inline: true })
  return new AdmissionRules(out)
}

/** A resolved path as the classifier gives one. */
export function resolvedPath(virtual: string): PathSpec {
  return new PathSpec({
    virtual,
    directory: virtual.slice(0, virtual.lastIndexOf('/')) || '/',
    vfsPath: virtual,
    resolved: true,
    rawPath: virtual,
  })
}

/**
 * A line's context as admission builds it: read once by its command's
 * grammar, every word starting with `/` a path. `registry` holds the mounts
 * and CLIs whose trees read the line; the built-in commands only when
 * absent. `tool` is false for a shell function's call.
 */
export function line(
  words: readonly string[],
  options: { cwd?: string; registry?: MountRegistry; tool?: boolean; sessionId?: string } = {},
): CommandContext {
  const [name = '', ...argv] = words
  const cwd = options.cwd ?? '/'
  const classified = argv.map((w) => (w.startsWith('/') ? resolvedPath(w) : w))
  const reading = readLine(
    options.registry ?? new MountRegistry({}, MountMode.WRITE),
    name,
    argv,
    classified,
    cwd,
  )
  const facts = lineFacts(name, [name, ...classified], cwd)
  return {
    command: name,
    paths: reading.words.flatMap((w) => (w.path === null ? [] : [w.path])),
    words: reading.words,
    argv,
    cwd,
    sessionId: options.sessionId ?? '',
    tokens: reading.tokens,
    program: reading.program,
    read: reading.read,
    tool: options.tool ?? true,
    walks: facts.walks,
    subtree: facts.subtree,
    moveTarget: facts.moveTarget,
  }
}

// One fault: the op (`rename_to` and `copy_to` for the destination of a rename
// or a copy, Python's spelling for every op), the path below the mount, and
// the errno name it raises (`EACCES`).
type Fault = readonly [op: string, path: string, code: string]

const FILE_OPS = ['read', 'write', 'append', 'truncate', 'copy', 'copy_to'] as const

/**
 * A RAM mount that fails chosen ops at chosen paths, as a store that refuses
 * them would. The calls that span a tree meet a fault inside it as a store
 * does: readTree answers null over a readdir refused below, so the command
 * walks to it; `mkdir -p` asks for each name it makes; rmR takes what it can
 * and throws the first refusal, at the entry refused. The faults name each
 * path as the line's setup leaves it, so a file renamed onto a path keeps that
 * path's faults; a fault on a file's own ops is its mode, and leaves with a
 * file removed or renamed away. An `arm` fault holds the others back until the
 * line stats its path, which answers its errno: the point where GNU's line ran
 * its chmod, so the setup before it meets no fault. Twin of Python's
 * `tests/fixtures/fault_ram.FaultRAM`, so one table of faults drives both
 * hosts.
 */
export class FaultRAM extends RAMVFS {
  private readonly faults: Map<string, string>

  private arm: readonly [path: string, code: string] | null

  constructor(faults: readonly Fault[] = []) {
    super()
    this.faults = new Map(faults.map(([op, path, code]) => [`${op} ${path}`, code]))
    const arm = faults.find(([op]) => op === 'arm')
    this.arm = arm === undefined ? null : [arm[1], arm[2]]
  }

  private refusal(op: string, path: PathSpec): Error | null {
    if (this.arm !== null) return null
    const code = this.faults.get(`${op} ${faultKey(path)}`)
    return code === undefined ? null : fsError(path, code)
  }

  private carry(key: string, to: string | null): void {
    if (this.arm !== null) return
    for (const op of FILE_OPS) {
      const code = this.faults.get(`${op} ${key}`)
      this.faults.delete(`${op} ${key}`)
      if (code !== undefined && to !== null) this.faults.set(`${op} ${to}`, code)
    }
  }

  private within(path: PathSpec, ops: readonly string[]): boolean {
    const key = faultKey(path)
    const base = key.replace(/\/+$/, '')
    if (this.arm !== null) return false
    return [...this.faults.keys()].some((fault) => {
      const [op = '', at = ''] = fault.split(' ', 2)
      return ops.includes(op) && (at === key || at.startsWith(`${base}/`))
    })
  }

  private async take(path: PathSpec, isDir: boolean, failed: unknown[]): Promise<boolean> {
    let children: FileStat[]
    try {
      if (!isDir) {
        await this.unlink(path)
        return true
      }
      children = await this.readdir(path)
    } catch (err) {
      failed.push(err)
      return false
    }
    let cleared = true
    for (const child of children) {
      const entry = mountedPath(path, `${faultKey(path).replace(/\/+$/, '')}/${child.name}`)
      const taken = await this.take(entry, child.type === FileType.DIRECTORY, failed)
      cleared = cleared && taken
    }
    if (!cleared) return false
    try {
      await this.rmdir(path)
    } catch (err) {
      failed.push(err)
      return false
    }
    return true
  }

  private checked<T>(op: string, path: PathSpec, run: () => Promise<T>): Promise<T> {
    const refusal = this.refusal(op, path)
    return refusal === null ? run() : Promise.reject(refusal)
  }

  override read(
    path: PathSpec,
    handed?: Handed,
    offset = 0,
    size: number | null = null,
    signal?: AbortSignal,
  ): Promise<ByteSource> | AsyncIterable<Uint8Array> {
    const refusal = this.refusal('read', path)
    if (refusal !== null) return Promise.reject(refusal)
    return super.read(path, handed, offset, size, signal)
  }

  override stat(path: PathSpec): Promise<FileStat> {
    if (this.arm !== null && faultKey(path) === this.arm[0]) {
      const code = this.arm[1]
      this.arm = null
      return Promise.reject(fsError(path, code))
    }
    return this.checked('stat', path, () => super.stat(path))
  }

  override readdir(path: PathSpec): Promise<FileStat[]> {
    return this.checked('readdir', path, () => super.readdir(path))
  }

  override readTree(path: PathSpec, handed?: Handed): Promise<Map<string, FileStat> | null> {
    return this.checked('read_tree', path, () =>
      this.checked('readdir', path, () =>
        this.within(path, ['readdir']) ? Promise.resolve(null) : super.readTree(path, handed),
      ),
    )
  }

  override write(
    path: PathSpec,
    data: ByteSource,
    signal?: AbortSignal,
    handed?: Handed,
    atomic = false,
  ): Promise<void> {
    return this.checked('write', path, () => super.write(path, data, signal, handed, atomic))
  }

  override batchWrite(files: readonly (readonly [PathSpec, Uint8Array])[]): Promise<void> {
    const refusal = files.map(([path]) => this.refusal('write', path)).find((e) => e !== null)
    return refusal === undefined ? super.batchWrite(files) : Promise.reject(refusal)
  }

  override pwrite(
    path: PathSpec,
    data: Uint8Array,
    offset: number,
    handed?: Handed,
    signal?: AbortSignal,
  ): Promise<void> {
    return this.checked('write', path, () => super.pwrite(path, data, offset, handed, signal))
  }

  override append(
    path: PathSpec,
    data: ByteSource,
    handed?: Handed,
    signal?: AbortSignal,
  ): Promise<void> {
    return this.checked('append', path, () => super.append(path, data, handed, signal))
  }

  override create(path: PathSpec): Promise<void> {
    return this.checked('create', path, () => super.create(path))
  }

  override unlink(path: PathSpec): Promise<void> {
    return this.checked('unlink', path, async () => {
      await super.unlink(path)
      this.carry(faultKey(path), null)
    })
  }

  override async mkdir(path: PathSpec, parents = false): Promise<void> {
    if (!parents) return this.checked('mkdir', path, () => super.mkdir(path, parents))
    for (const key of [...ancestors(faultKey(path)), faultKey(path)]) {
      const name = mountedPath(path, key)
      if (!(await super.exists(name))) await this.checked('mkdir', name, () => Promise.resolve())
    }
    return super.mkdir(path, parents)
  }

  override rmdir(path: PathSpec): Promise<void> {
    return this.checked('rmdir', path, () => super.rmdir(path))
  }

  override rmR(path: PathSpec): Promise<void> {
    return this.checked('rm_r', path, async () => {
      if (!this.within(path, ['readdir', 'rmdir', 'unlink'])) return super.rmR(path)
      const failed: unknown[] = []
      await this.take(path, true, failed)
      if (failed.length > 0) throw failed[0]
    })
  }

  override rename(src: PathSpec, dst: PathSpec): Promise<void> {
    return this.checked('rename', src, () =>
      this.checked('rename_to', dst, async () => {
        await super.rename(src, dst)
        this.carry(faultKey(src), faultKey(dst))
      }),
    )
  }

  override copy(src: PathSpec, dst: PathSpec, signal?: AbortSignal): Promise<void> {
    return this.checked('copy', src, () =>
      this.checked('copy_to', dst, () => super.copy(src, dst, signal)),
    )
  }

  override truncate(path: PathSpec, length: number, noCreate = false): Promise<void> {
    return this.checked('truncate', path, () => super.truncate(path, length, noCreate))
  }
}

function faultKey(path: PathSpec): string {
  return `/${stripSlash(path.vfsPath)}`
}

/** One line a module logged while `captureLogs` listened. */
export interface CapturedLog {
  readonly name: string
  readonly level: LogLevel
  readonly message: string
  readonly error?: unknown
}

type LogListener = (record: CapturedLog) => void

const listeners = new Set<LogListener>()
let replaced: ReturnType<typeof configureLogging> | null = null

function listen(listener: LogListener): () => void {
  if (listeners.size === 0) {
    const take =
      (level: LogLevel) =>
      (message: string, { logger, error }: LogAttributes): void => {
        const record: CapturedLog =
          error === undefined
            ? { name: logger, level, message }
            : { name: logger, level, message, error }
        for (const each of [...listeners]) each(record)
      }
    replaced = configureLogging({
      level: 'debug',
      levels: {},
      sink: { debug: take('debug'), info: take('info'), warn: take('warn'), error: take('error') },
    })
  }
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
    if (listeners.size === 0 && replaced !== null) {
      configureLogging(replaced)
      replaced = null
    }
  }
}

/**
 * Collect every line Mirage logs, debug included, until `restore`: the
 * TypeScript counterpart of pytest's `caplog`.
 */
export function captureLogs(): { readonly records: CapturedLog[]; restore(): void } {
  const records: CapturedLog[] = []
  const restore = listen((record) => records.push(record))
  return { records, restore }
}

/**
 * Hand `fn` each line the logger `name` writes at `level`, as the message
 * (and the error, when one came with it), until the returned stop is called.
 */
export function onLog(
  name: string,
  level: LogLevel,
  fn: (message: string, error?: unknown) => unknown,
): () => void {
  return listen((record) => {
    if (record.name !== name || record.level !== level) return
    if (record.error === undefined) fn(record.message)
    else fn(record.message, record.error)
  })
}

/** The MD5 of `data`, a remote's checksum of it. */
export function md5Of(data: Uint8Array): string {
  const digest = new Digest('md5')
  digest.update(data)
  try {
    return digest.digest()
  } finally {
    digest.close()
  }
}

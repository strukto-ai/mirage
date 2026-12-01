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
import { type FileStat, MountMode, PathSpec, type Visibility } from './types.ts'
import { BaseVFS } from './vfs/base.ts'
import { RAMVFS } from './vfs/ram/ram.ts'
import { stripSlash } from './utils/slash.ts'
import { makeResolveGlob } from './utils/glob_walk.ts'
import type { Accessor } from './accessor/base.ts'
import { setMountGate } from './context/session_context.ts'
import { MountEntry } from './workspace/mount/mount.ts'
import { Workspace } from './workspace/workspace/workspace.ts'
import { Files, type FilesOptions } from './workspace/files.ts'
import { NamespaceReader } from './workspace/dispatcher/reader.ts'
import { enotsup } from './errors/fs.ts'
import { IOResult, type ByteSource } from './io/types.ts'
import type { DispatchFn } from './runtime/types.ts'
import type { RAMAccessor } from './accessor/ram.ts'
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
import { MountRegistry } from './workspace/mount/registry.ts'
import { BUILTIN_GRAMMARS, normalizeTree } from './workspace/session/validate.ts'

/** Every value an async iterable yields, in order. */
export async function collected<T>(values: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = []
  for await (const value of values) out.push(value)
  return out
}

/** A RAM accessor whose store holds at most `cap` bytes. */
export function capped(
  cap: number,
  files: Record<string, string> = {},
): [RAMAccessor, StorageUsage] {
  const vfs = new RAMVFS({ capacity: cap })
  for (const [key, text] of Object.entries(files))
    vfs.store.files.set(key, new TextEncoder().encode(text))
  if (vfs.usage === null) throw new Error('a capped store has a usage')
  return [vfs.accessor, vfs.usage]
}

/** A RAM mount path for core calls: `/a/b` keyed as the store keys it. */
export function ramPath(virtual: string): PathSpec {
  return new PathSpec({ virtual, directory: virtual, vfsPath: stripSlash(virtual) })
}

/** The bytes a RAM accessor's table holds. */
export function tableBytes(accessor: RAMAccessor): number {
  let total = 0
  for (const data of accessor.store.files.values()) total += data.byteLength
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

  constructor(readonly vfs: BaseVFS) {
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

const TABLES = new WeakMap<BaseVFS, MountedVFS>()

/** The dispatcher of `vfs`, bound once per instance so its index store persists across calls. */
export function ops(vfs: BaseVFS): MountedVFS {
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
export function render<V extends BaseVFS>(vfs: V, filetype: string, fn: ReadLike): V {
  const name = 'render' + filetype.replaceAll('.', '_')
  Object.assign(vfs, { [name]: fn, renderers: { ...vfs.renderers, [filetype]: name } })
  return vfs
}

/**
 * A `cls` VFS over `accessor`, its constructor skipped: the class's functions
 * with the base facts, so a test drives a backend's functions with an
 * accessor of its own. A fact the class declares is not set; pass the ones a
 * test relies on.
 */
export function vfsOver<V extends BaseVFS>(
  cls: { prototype: V },
  accessor: Accessor,
  facts: Partial<Record<keyof V, unknown>> = {},
): V {
  const vfs = new BaseVFS({ accessor })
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

const WORKSPACES = new WeakMap<BaseVFS, Workspace>()

/**
 * Run `fn` the way a command on `vfs` runs: `vfs` mounted alone at `prefix`
 * in a workspace of its own (one per VFS), `fn` handed the workspace's files,
 * which a command reads and writes through (`ctx.vfs`), inside the mount's
 * command scope.
 */
export function onMount<T>(
  vfs: BaseVFS,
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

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

import type { VFS } from '../../../vfs/base.ts'
import {
  FileStat,
  FileType,
  LINK_TARGET_KEY,
  type Limit,
  type MountMode,
  type PathSpec,
  type Visibility,
} from '../../../types.ts'
import { decodeBase64, encodeBase64 } from '../../../stdlib/base64.ts'
import { epochToIso } from '../../../utils/dates.ts'
import { resolveSymlinks } from '../../../utils/path.ts'
import type * as rsNamespace from '../../../rs/namespace.ts'
import { Namespace as NodeTable } from '../../../rs/wasm/namespace.ts'
import { visibilityConfig } from '../../../rs/policy.ts'
import { rstripSlash } from '../../../stdlib/str.ts'
import type { MountEntry } from '../mount.ts'
import { RAMNamespaceStore } from './ram.ts'
import type { NamespaceStore, NodeFields } from './store.ts'
import type { RecordFields } from '../../record/types.ts'
import type { MountRegistry } from '../registry.ts'
import { boundSystemClock, type Clock } from '../../../utils/clock.ts'
import { NamespaceReader } from '../../dispatcher/reader.ts'
import { encodeText } from '../../../shell/bytes.ts'
import { BIN_LINK } from '../../../shell/constants.ts'
import { getCurrentSession } from '../../../context/session_context.ts'
import type { SessionState } from '../../session/session.ts'
import type { MemoryBudget } from '../../../io/memory.ts'
import type { NetworkRule } from '../../../io/network.ts'

export type ResolveFn = (path: string) => Promise<[VFS, PathSpec, MountMode]>

// Per-path namespace metadata. Two roles, distinguished by `target`: a
// target-bearing entry is an authoritative symlink (the link exists only
// here; the target string is kept exactly as the user wrote it, so
// `readlink` is GNU-faithful); a target-less entry is a metadata overlay
// for a backend file whose backend has no native attribute slot.
// Attributes are stored, not enforced: mount mode does real access control.
export interface NodeMeta {
  target?: string
  mtime?: number
  mode?: number
  uid?: number | string
  gid?: number | string
  atime?: string
  // Time of the last content write observed through mirage. Unlike
  // `mtime` (an explicit touch, which wins over the backend), this is
  // a fallback that only surfaces when the backend reports no modified
  // time at all, so `find -mtime` works on mtime-less backends for
  // files written through mirage.
  observedMtime?: number
  // Extended attributes a caller set, by name; absent rather than empty.
  // What a backend reports about the path is not stored here: the dispatcher
  // derives it from stat.
  xattrs?: Map<string, Uint8Array>
}

// An extended attribute rides a node's flat field set as one field per
// name, `xattr:<name>`, its value base64 so every store (a JSON file, a
// Redis hash, a snapshot) holds the bytes as a string.
const XATTR_FIELD_PREFIX = 'xattr:'

// Render a symlink node as a stat row. Size is the target string's
// byte length and mode is left unset so the formatter supplies 0777,
// which is what a real symlink inode reports (a link carries no
// permission bits of its own). Ownership and the stamps are not in that
// category: a link has a real uid/gid that `chown -h` writes and `ls -l`
// shows, and real times that `touch -h` writes, so all four ride
// through from the node. The target rides along in `extra` so
// every surface that has to name it (ls -l's `name -> target`, file's
// "symbolic link to") reads one fact rather than querying the link
// table a second time.
function linkStat(name: string, meta: NodeMeta): FileStat {
  const target = meta.target ?? ''
  return new FileStat({
    name,
    size: encodeText(target).length,
    modified: meta.mtime !== undefined ? epochToIso(meta.mtime) : null,
    type: FileType.SYMLINK,
    ...(meta.uid !== undefined ? { uid: meta.uid } : {}),
    ...(meta.gid !== undefined ? { gid: meta.gid } : {}),
    ...(meta.atime !== undefined ? { atime: meta.atime } : {}),
    extra: { [LINK_TARGET_KEY]: target },
  })
}

// A node from the row mirage-rs's table hands it back as, each field set
// only where the row holds it. Mirrors Python's meta_of.
function metaOf(row: rsNamespace.NodeRow): NodeMeta {
  const out: NodeMeta = {}
  if (row.target !== null) out.target = row.target
  if (row.mtime !== null) out.mtime = row.mtime
  if (row.mode !== null) out.mode = row.mode
  if (row.uid !== null) out.uid = row.uid
  if (row.gid !== null) out.gid = row.gid
  if (row.atime !== null) out.atime = row.atime
  if (row.observedMtime !== null) out.observedMtime = row.observedMtime
  if (row.xattrs.length > 0) out.xattrs = new Map(row.xattrs)
  return out
}

// A node as the row mirage-rs's table takes, the inverse of `metaOf`.
// Mirrors Python's row_of.
function rowOf(node: NodeMeta): rsNamespace.NodeRow {
  return {
    target: node.target ?? null,
    mtime: node.mtime ?? null,
    mode: node.mode ?? null,
    uid: node.uid ?? null,
    gid: node.gid ?? null,
    atime: node.atime ?? null,
    observedMtime: node.observedMtime ?? null,
    xattrs: [...(node.xattrs ?? [])],
  }
}

function atOrUnderBin(prefix: string): boolean {
  return `${prefix.replace(/\/+$/, '')}/`.startsWith(`${BIN_LINK}/`)
}

export function metaToFields(meta: NodeMeta): NodeFields {
  const out: NodeFields = {}
  if (meta.target !== undefined) out.target = meta.target
  if (meta.mtime !== undefined) out.mtime = meta.mtime
  if (meta.mode !== undefined) out.mode = meta.mode
  if (meta.uid !== undefined) out.uid = meta.uid
  if (meta.gid !== undefined) out.gid = meta.gid
  if (meta.atime !== undefined) out.atime = meta.atime
  if (meta.observedMtime !== undefined) out.observed_mtime = meta.observedMtime
  for (const [name, value] of meta.xattrs ?? []) {
    out[XATTR_FIELD_PREFIX + name] = encodeBase64(value)
  }
  return out
}

export function metaFromFields(fields: RecordFields): NodeMeta {
  const meta: NodeMeta = {}
  if (typeof fields.target === 'string') meta.target = fields.target
  if (typeof fields.mtime === 'number') meta.mtime = fields.mtime
  if (typeof fields.mode === 'number') meta.mode = fields.mode
  if (typeof fields.uid === 'number' || typeof fields.uid === 'string') meta.uid = fields.uid
  if (typeof fields.gid === 'number' || typeof fields.gid === 'string') meta.gid = fields.gid
  if (typeof fields.atime === 'string') meta.atime = fields.atime
  if (typeof fields.observed_mtime === 'number') meta.observedMtime = fields.observed_mtime
  const xattrs = new Map<string, Uint8Array>()
  for (const [key, value] of Object.entries(fields)) {
    if (key.startsWith(XATTR_FIELD_PREFIX) && typeof value === 'string') {
      xattrs.set(key.slice(XATTR_FIELD_PREFIX.length), decodeBase64(value))
    }
  }
  if (xattrs.size > 0) meta.xattrs = xattrs
  return meta
}

// Addressing authority: maps virtual paths to their mounts. Owns the mount
// registry and the per-path node-metadata table (symlinks plus the attribute
// overlay). Pure addressing: resolve a virtual path to its VFS and
// backend-relative path, following symlinks and crossing mounts. Holds no
// cache and performs no backend I/O; op execution and caching live in the
// Dispatcher, which calls this layer to locate the mount.
//
// The working copy is mirage-rs's node table (`NodeTable`), which answers
// every question of it synchronously on the hot path; every mutation writes
// through to a NamespaceStore (RAM by default, Redis for restart-durable
// namespaces), and the table hydrates from the store once on first use.
export class Namespace {
  readonly registry: MountRegistry
  private readonly resolveFn: ResolveFn
  private readonly store: NamespaceStore
  private readonly nodeTable = new NodeTable()
  private readonly nodeWrites = new Map<string | null, Promise<void>>()
  // Every link and its target, kept until the table next changes.
  private links: Map<string, string> | null = null
  // Whether a caller may hold the link map, so a change copies it rather than
  // editing it in place.
  private linksLent = false
  private loaded = false
  private loading: Promise<void> | null = null
  // The registry's version the node table last took its mounts at.
  private mountsAt = -1

  constructor(registry: MountRegistry, resolveFn: ResolveFn, store?: NamespaceStore) {
    this.registry = registry
    this.resolveFn = resolveFn
    this.store = store ?? new RAMNamespaceStore()
  }

  // Bring the node table's mounts up to the registry's, and name the ones a
  // callback keeps from the current session (`MountRegistry.hiddenViews`).
  private hiddenViews(): number[] {
    const registry = this.registry
    if (this.mountsAt !== registry.version) {
      this.nodeTable.setMounts(registry.allMounts().map((m) => m.prefix))
      this.mountsAt = registry.version
    }
    return registry.hiddenViews()
  }

  /** The device `path` is on: its serving mount's, or where none serves it the namespace's own, the one a root mount would have. Mirrors Python's `device`. */
  device(path: string): number {
    return this.nodeTable.device(path, this.hiddenViews())
  }

  /** The name and link count of the directory `path` stats as where it exists only as namespace structure (a mount or a link below it), null where the namespace holds nothing below it. Mirrors Python's `namespace_stat`. */
  namespaceStat(path: string, vis: Visibility | null): [string, number] | null {
    return this.nodeTable.namespaceStat(path, visibilityConfig(vis), this.hiddenViews())
  }

  /** How the dispatcher answers a stat of `path` its store answered with `held` (null for a miss), the store having held `checked` at each folder asked so far (`Checked` codes). Mirrors Python's `stat_answer`. */
  statAnswer(
    path: string,
    vis: string | null,
    held: rsNamespace.HeldRow | null,
    checked: readonly number[],
  ): rsNamespace.StatAnswerRow {
    return this.nodeTable.statAnswer(path, vis, this.hiddenViews(), held, checked)
  }

  /** The fields the dispatcher sets on each row of a subtree read of `path`, in order. Mirrors Python's `tree_answer`. */
  treeAnswer(
    path: string,
    vis: string | null,
    entries: readonly rsNamespace.TreeEntry[],
  ): rsNamespace.StatFields[] {
    return this.nodeTable.treeAnswer(path, vis, this.hiddenViews(), entries)
  }

  /** The node table: its size, and its paths in table order. */
  get nodes(): NodeTable {
    return this.nodeTable
  }

  /**
   * The table as the store holds it: every node but the `/bin` link this
   * table seeded and nobody has changed, which a snapshot leaves out and a
   * restore seeds again. Mirrors Python's stored_nodes.
   */
  storedNodes(): Map<string, NodeMeta> {
    return new Map(this.nodeTable.storedNodes().map(([path, row]) => [path, metaOf(row)]))
  }

  /**
   * The clock a file call outside a line records on, as a line's records
   * are: the workspace's record clock.
   */
  get clock(): Clock {
    return this.registry.recordClock
  }

  // Hydrate the working copy from the store, once. A snapshot restore
  // (`replaceNodes`) marks the table loaded, so snapshot state wins over
  // whatever the store held before it. The table then holds Debian's `/bin`
  // link to `usr/bin` when the workspace owns `/bin` (`binIsFree`); the link
  // is the working copy's alone, never written to the store. Mirrors
  // Python's ensure_loaded.
  async ensureLoaded(): Promise<void> {
    if (this.loaded) return
    this.loading ??= this.store.load().then((entries) => {
      if (this.loaded) return
      const table = new Map<string, NodeMeta>()
      for (const [path, fields] of entries) table.set(path, metaFromFields(fields))
      this.load(table)
      this.loaded = true
    })
    await this.loading
  }

  // Take `entries` as the table, Debian's `/bin` link to `usr/bin` seeded
  // where no node sits there and the workspace owns `/bin` (`binIsFree`); a
  // change to it stored makes it the user's, so it stays under a new mount
  // and in a snapshot. Mirrors Python's _load.
  private load(entries: ReadonlyMap<string, NodeMeta>): void {
    const free = !entries.has(BIN_LINK) && this.binIsFree()
    const now = free ? this.clock.now() : 0
    this.nodeTable.load(
      [...entries].map(([path, node]) => [path, rowOf(node)] as const),
      free,
      now,
    )
    this.links = null
  }

  // Whether the workspace owns `/bin`, read from the mount table alone so no
  // backend is asked: no mount at or under it, and `/` is the scratch root
  // the workspace added (a VFS mounted at `/` keeps its own top level).
  // Mirrors Python's _bin_is_free.
  private binIsFree(): boolean {
    for (const m of this.registry.allMounts()) {
      if (atOrUnderBin(m.prefix)) return false
    }
    const holder = this.registry.tryMountFor(BIN_LINK)
    return holder === null || this.registry.isAnchor(holder)
  }

  // Drop the `/bin` link this table seeded once a mount lands at or under
  // `/bin`, so the link never hides that mount. A link the user made or
  // changed there stays. Mirrors Python's mount_added.
  mountAdded(prefix: string): void {
    if (!atOrUnderBin(prefix)) return
    this.nodeTable.mountAdded(prefix)
    this.links = null
  }

  /**
   * Install a snapshot's nodes as the table and the store, seeding the `/bin`
   * link again where the snapshot holds none. Mirrors Python's replace_nodes.
   */
  async replaceNodes(entries: Map<string, NodeMeta>): Promise<void> {
    this.load(entries)
    this.loaded = true
    const out = new Map<string, NodeFields>()
    for (const [path, meta] of entries) out.set(path, metaToFields(meta))
    await this.writeNodes(null, () => this.store.replaceAll(out))
  }

  /** Persist overlapping mutations in working-table order. Null covers a whole-table restore. */
  private async writeNodes(
    paths: readonly string[] | null,
    write: () => Promise<void>,
  ): Promise<void> {
    const writes = this.nodeWrites
    const keys = paths ?? [null]
    const pending = new Set<Promise<void>>()
    if (paths === null) {
      for (const write of writes.values()) pending.add(write)
    } else {
      for (const key of [null, ...keys]) {
        const previous = writes.get(key)
        if (previous !== undefined) pending.add(previous)
      }
    }
    let finish: () => void = () => undefined
    const done = new Promise<void>((resolve) => {
      finish = resolve
    })
    for (const key of keys) writes.set(key, done)
    try {
      if (pending.size > 0) await Promise.all(pending)
      await write()
    } finally {
      finish()
      for (const key of keys) {
        if (writes.get(key) === done) writes.delete(key)
      }
    }
  }

  private writeNode(path: string, row: rsNamespace.NodeRow): Promise<void> {
    const fields = metaToFields(metaOf(row))
    return this.writeNodes([path], () => this.store.set(path, fields))
  }

  // Write what a change left of a node: nothing, its removal, or the node.
  // Mirrors Python's _settle.
  private async settle(path: string, [done, row]: rsNamespace.Changed): Promise<void> {
    if (!done) return
    if (row === null) {
      await this.deleteNodes([path])
      return
    }
    await this.writeNode(path, row)
  }

  private deleteNodes(paths: readonly string[]): Promise<void> {
    return this.writeNodes(paths, () => this.store.delete(paths))
  }

  async close(): Promise<void> {
    await this.store.close()
  }

  // Every link and its target. Every op follows through this map, so it
  // is built once per change rather than once per follow. A link set or
  // unlinked edits it with that one change rather than building it again
  // from the table, copying it first where a caller may hold it. It keeps
  // table order, a new path last and a replaced link in its place, so only
  // an overlay that becomes a link builds it again.
  symlinkTargets(): ReadonlyMap<string, string> {
    const links = this.linkMap()
    this.linksLent = true
    return links
  }

  private linkMap(): Map<string, string> {
    if (this.links === null) {
      this.links = new Map(this.nodeTable.symlinkTargets())
      this.linksLent = false
    }
    return this.links
  }

  // The link map to change, copied first where a caller may hold it.
  private editLinks(links: Map<string, string>): Map<string, string> {
    if (!this.linksLent) return links
    this.links = new Map(links)
    this.linksLent = false
    return this.links
  }

  isLink(path: string): boolean {
    return this.linkMap().has(path)
  }

  readlink(path: string): string | null {
    return this.linkMap().get(path) ?? null
  }

  async symlink(link: string, target: string, mtime: number): Promise<void> {
    const held = this.nodeTable.size
    const row = this.nodeTable.symlink(link, target, mtime)
    if (this.links !== null && (this.links.has(link) || this.nodeTable.size > held))
      this.editLinks(this.links).set(link, target)
    else this.links = null
    await this.writeNode(link, row)
  }

  // A path's node, or null, its extended attributes left out: xattrs()
  // reads them, and a stat never shows them. A table of links alone holds
  // no node for a path that is not a link, which a link map already built
  // answers without asking.
  metaFor(path: string): NodeMeta | null {
    const links = this.links
    if (links !== null && !links.has(path) && this.nodeTable.size === links.size) return null
    const row = this.nodeTable.metaFor(path)
    return row === null ? null : metaOf(row)
  }

  /** Each path's node, or null, asked of the table in one call, its extended attributes left out as in metaFor: a tree read merges the overlay of every entry at once. */
  metaForEach(paths: readonly string[]): (NodeMeta | null)[] {
    return this.nodeTable.metaForEach(paths).map((row) => (row === null ? null : metaOf(row)))
  }

  // Write overlay attributes for a path (setattr fallback). Used for
  // symlinks (which have no backend inode) and for backends without a
  // native metadata slot. Only present fields are written.
  async setAttrs(
    path: string,
    fields: Pick<NodeMeta, 'mode' | 'uid' | 'gid' | 'atime' | 'mtime'>,
  ): Promise<void> {
    const row = this.nodeTable.setAttrs(
      path,
      fields.mode ?? null,
      fields.uid ?? null,
      fields.gid ?? null,
      fields.atime ?? null,
      fields.mtime ?? null,
    )
    await this.writeNode(path, row)
  }

  // The extended attributes a caller set on a path, by name.
  xattrs(path: string): Map<string, Uint8Array> {
    return new Map(this.nodeTable.xattrs(path))
  }

  // Whether a path may have stored or backend-provided attributes.
  hasXattrs(path: string): boolean {
    return !!this.tryMountFor(path)?.vfs.statXattrs.size || this.nodeTable.hasXattrs(path)
  }

  // Store one extended attribute on a path's node.
  async setXattr(path: string, name: string, value: Uint8Array): Promise<void> {
    const row = this.nodeTable.setXattr(path, name, Uint8Array.from(value))
    await this.writeNode(path, row)
  }

  // Drop one extended attribute, and the node once it holds nothing.
  async removeXattr(path: string, name: string): Promise<void> {
    await this.settle(path, this.nodeTable.removeXattr(path, name))
  }

  // Drop overlay fields that a backend has applied natively. A
  // residual-free native setattr means the real inode now holds the
  // requested value, so a stale overlay field would shadow it forever
  // (chmod 000 then chmod 644 must not keep showing 000). Symlink
  // entries keep their target.
  async dropAttrs(path: string, fields: readonly string[]): Promise<void> {
    await this.settle(path, this.nodeTable.dropAttrs(path, fields))
  }

  // Drop a metadata overlay whose backend file is gone (orphan GC). When a
  // backend reports a path deleted, its attribute overlay is orphaned and
  // would otherwise linger forever. Symlink entries are authoritative (they
  // have no backend file), so they are left intact; only a target-less
  // overlay node is removed.
  async dropOverlay(path: string): Promise<boolean> {
    if (!this.nodeTable.dropOverlay(path)) return false
    await this.deleteNodes([path])
    return true
  }

  async dropOverlaysUnder(
    paths: readonly string[],
    excluded: readonly string[] = [],
  ): Promise<number> {
    const doomed = this.nodeTable.dropOverlaysUnder(paths, excluded)
    if (doomed.length > 0) await this.deleteNodes(doomed)
    return doomed.length
  }

  // Drop overlay times after a content write. write(2) refreshes mtime,
  // so a stored overlay time would otherwise shadow the backend's fresh
  // one forever. Permission and ownership survive writes; a symlink entry
  // keeps its own times. Under a system_time the write's time is the
  // file's mtime, over the backend's, which the host's clock stamped.
  async clearTimes(path: string, observed: number | null = null): Promise<void> {
    await this.settle(path, this.nodeTable.clearTimes(path, observed, boundSystemClock() !== null))
  }

  async unlink(path: string): Promise<boolean> {
    if (!this.nodeTable.unlink(path)) return false
    if (this.links?.has(path) === true) this.editLinks(this.links).delete(path)
    await this.deleteNodes([path])
    return true
  }

  // Drop node entries matching an unexpanded glob operand. `rm` receives
  // the pattern verbatim (backend wrappers expand globs themselves), so
  // the node table must match it here. Drops matched entries and
  // everything under a matched directory, save the entries in `keep`.
  async unlinkGlob(pattern: string, keep: ReadonlySet<string> = new Set()): Promise<number> {
    const doomed = this.nodeTable.unlinkGlob(pattern, keep)
    if (doomed.length > 0) {
      this.links = null
      await this.deleteNodes(doomed)
    }
    return doomed.length
  }

  async rename(src: string, dst: string): Promise<boolean> {
    const row = this.nodeTable.rename(src, dst)
    if (row === null) return false
    this.links = null
    const fields = metaToFields(metaOf(row))
    await this.writeNodes([src, dst], async () => {
      await this.store.set(dst, fields)
      await this.store.delete([src])
    })
    return true
  }

  // Return `path` with all symlink prefixes resolved; identity when the
  // table is empty or nothing matches. Throws CycleError on ELOOP.
  follow(path: string): string {
    const targets = this.linkMap()
    if (targets.size === 0) return path
    return resolveSymlinks(path, targets)
  }

  // Return `path` with every link above its final name resolved: the walk
  // the kernel gives a path before the call sees it, where the last
  // component is the op's own to follow or not (stat against lstat).
  // Identity when no link sits above the name, a trailing slash included.
  // Throws CycleError on ELOOP. Mirrors Python's Namespace.follow_parent.
  followParent(path: string): string {
    const trimmed = rstripSlash(path)
    const cut = trimmed.lastIndexOf('/')
    const name = trimmed.slice(cut + 1)
    if (cut < 0 || name === '') return path
    const parent = trimmed.slice(0, cut)
    const above = parent === '' ? '/' : parent
    const resolved = this.follow(above)
    if (resolved === above) return path
    return rstripSlash(resolved) + path.slice(parent.length)
  }

  // lstat a path: the link's own stat, or null when not a link. A
  // symlink has no backend inode, so the node table is the only
  // authority for it.
  linkStatAt(path: string): FileStat | null {
    const key = rstripSlash(path) || path
    if (!this.linkMap().has(key)) return null
    const meta = this.metaFor(key)
    if (meta === null) return null
    return linkStat(key.split('/').pop() ?? key, meta)
  }

  // Every link at any depth under a directory, with its own stat. A
  // walker (find, du) needs the whole subtree, unlike a listing (ls)
  // which wants one level.
  linkStatsBelow(directory: string): [string, FileStat][] {
    const base = rstripSlash(directory) + '/'
    const paths = [...this.linkMap().keys()].filter((path) => path.startsWith(base))
    const out: [string, FileStat][] = []
    this.metaForEach(paths).forEach((meta, index) => {
      const path = paths[index] ?? ''
      if (meta !== null) out.push([path, linkStat(path.split('/').pop() ?? path, meta)])
    })
    return out
  }

  // The names of the links living directly under a directory. What a
  // readdir row's link mark needs, which is a name question rather than
  // a stat one: the dispatcher already holds every entry's stat and has only
  // to learn which of those names the node table owns.
  //
  // Resolves a link prefix first, because a listing does: a readdir of
  // `/data/alias` is dispatched at `/data/real` and answers with that
  // directory's entries, so the marks have to come from there too or
  // every link inside an aliased directory reads as whatever its
  // followed stat said.
  linkNamesUnder(directory: string): Set<string> {
    const base = rstripSlash(this.follow(directory)) + '/'
    const names = new Set<string>()
    for (const path of this.linkMap().keys()) {
      const name = path.slice(base.length)
      if (path.startsWith(base) && !name.includes('/')) names.add(name)
    }
    return names
  }

  /**
   * Re-anchor every node below one directory onto another.
   *
   * A rename moves a whole subtree, and the node table addresses its entries by
   * absolute path, so a link or an attr overlay below the source names a path
   * that no longer exists once the backend has moved the bytes. No backend can
   * report those entries, which is why nothing below the dispatcher can do this.
   * Entries in a mount below stay, as purgeUnder keeps them: the mount stays
   * where it is, so its links and overlays are still its own, whenever it was
   * mounted. Mirrors Python's `rename_under`.
   */
  async renameUnder(src: string, dst: string): Promise<number> {
    const roots = this.registry.descendantMounts(src).map((m) => rstripSlash(m.prefix))
    // The table moves whole before the store is awaited: a read in between
    // rebuilds the link map, which nothing clears again.
    const [sources, landed] = this.nodeTable.renameUnder(src, dst, roots)
    if (sources.length === 0) return 0
    this.links = null
    const fields = new Map(landed.map(([path, row]) => [path, metaToFields(metaOf(row))]))
    await this.writeNodes([...sources, ...fields.keys()], async () => {
      await this.store.setMany(fields)
      await this.store.delete(sources)
    })
    return sources.length
  }

  // Drop every node entry under a directory (`rm -r` semantics), except
  // the entries in `keep`. Entries in a mount below stay: removing a tree
  // never reaches into another mount, so its links and overlays are still
  // that mount's.
  async purgeUnder(
    directory: string,
    keep: ReadonlySet<string> = new Set<string>(),
  ): Promise<number> {
    const roots = this.registry.descendantMounts(directory).map((m) => rstripSlash(m.prefix))
    const doomed = this.nodeTable.purgeUnder(directory, keep, roots)
    if (doomed.length > 0) {
      this.links = null
      await this.deleteNodes(doomed)
    }
    return doomed.length
  }

  // Map a virtual path to its mount, following the symlink table first when
  // `follow` is set. Throws CycleError when resolution exceeds the hop limit.
  async resolve(path: string, follow = true): Promise<[VFS, PathSpec, MountMode]> {
    if (follow) path = this.follow(path)
    return this.resolveFn(path)
  }

  mountFor(path: string): MountEntry {
    return this.registry.mountFor(path)
  }

  tryMountFor(path: string): MountEntry | null {
    return this.registry.tryMountFor(path)
  }

  mountPrefixes(): string[] {
    return this.registry.mountPrefixes()
  }

  /** The workspace's command limits, the layer under each mount's. */
  get commandLimits(): Readonly<Record<string, Limit>> {
    return this.registry.commandLimits
  }

  /** The workspace's per-reply decoded body ceiling. */
  get bodyLimit(): number {
    return this.registry.bodyLimit
  }

  /** The workspace's max_memory, null for no cap. */
  get memory(): MemoryBudget | null {
    return this.registry.memory
  }

  /** The rule the workspace's connections are judged by, null for no limit. */
  get network(): NetworkRule | null {
    return this.registry.network
  }

  /** The workspace's system clock, null for the host's time. */
  get systemClock(): Clock | null {
    return this.registry.systemClock
  }

  /**
   * How a session's files read this namespace: the reader for whichever
   * session an op runs as (`NamespaceReader`), over the link table and the
   * mount registry this owns, read live. Mirrors Python's `Namespace.readers`.
   *
   * @param visibility the visibility of a session, by id; null names the
   *   session bound when the question is asked.
   */
  readers(
    visibility: (sessionId: string | null) => Visibility | null,
  ): (sessionId: string | null) => NamespaceReader {
    return (sessionId) =>
      new NamespaceReader(
        this,
        () => this.registry.mountRows(),
        sessionId,
        () => visibility(sessionId),
        this.memory,
      )
  }

  /**
   * The link table as one session sees it (`NamespaceReader`), the one every
   * reader above the dispatcher follows a link through: a link the session
   * cannot see is no link to any command, so none resolves, copies or reports
   * a hidden one. Mirrors Python's `Namespace.session_links`.
   *
   * @param session the session; omitted for the one the current context
   *   runs as.
   */
  sessionLinks(session?: SessionState | null): NamespaceReader {
    const bound = session ?? getCurrentSession()
    return this.readers(() => (bound === null ? null : bound.visibility))(
      bound === null ? null : bound.sessionId,
    )
  }
}

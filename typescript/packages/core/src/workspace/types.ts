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

import type { OpRecord } from '../observe/record.ts'
import type { Limit, MountMode, PathSpec } from '../types.ts'

/**
 * What the namespace's reader knows about one mount: its prefix, its VFS's
 * name (recorded on each op), its mode as it is now, which sessions are told
 * of it (null for every one), the functions the VFS answers itself (the
 * dispatcher's names, `read_range` when the backend accepts byte windows),
 * the globs its search covers (null for every file) and its VFS's `walkLimit`
 * (-1 for no cap).
 * Mirrors Python's `MountRow`.
 */
export interface MountRow {
  readonly prefix: string
  readonly kind: string
  readonly mode: MountMode
  readonly visible?: ((sessionId: string | null) => boolean) | null
  readonly calls?: ReadonlySet<string>
  readonly searchable?: readonly string[] | null
  readonly unsearchable?: readonly string[]
  readonly walkLimit?: number
  readonly searchLimit?: number | null
  readonly searchInlineBytes?: number | null
  readonly concurrentReads?: number
  /** Mirrors `VFS.local`: the mount lists from its own store, so a listing costs no request. */
  readonly local?: boolean
  /** Mirrors `VFS.soleWriter`: mirage-fuse's client may keep the mount's answers until a change is pushed. */
  readonly soleWriter?: boolean
  /** Mirrors `Mount.renders`: whether a read of a filetype returns a rendering rather than the stored bytes. */
  readonly renders?: (filetype: string | null) => boolean
  /** Mirrors `VFS.sizesAlwaysKnown`: a machine's sshfs may keep the mount's attributes. */
  readonly sizesAlwaysKnown?: boolean
  /** The mount's own command limits. */
  readonly commandLimits?: ReadonlyMap<string, Limit>
  /** The workspace's, which a command's walk resolves through beside the mount's. */
  readonly workspaceLimits?: Readonly<Record<string, Limit>>
  /** A name there may be a pipe another process writes (its VFS's
   * `namedPipes`). */
  readonly namedPipes?: boolean
  /** The mount keeps listings past the command that fetched them (an index
   * ttl above zero), so a stat it answers may come from one as it was then. */
  readonly keepsListings?: boolean
  /** Whether the mount's kept listings answer a stat of a path, which then
   * asks the backend nothing. */
  readonly keepsStat?: (path: string) => Promise<boolean>
  /** The mount serves a file's bytes from the workspace's file cache without
   * asking the backend first (reads cached under `read: bounded`), so a read
   * may answer bytes older than a stat taken beside it. */
  readonly keepsBodies?: boolean
  /** Whether the mount pins a path to an older version (a restore's
   * revisions), whose length a stat does not give. */
  readonly pinned?: (path: string) => boolean
  /** Mirrors `Mount.storage`: where the mount's bytes live. */
  readonly storage?: string
}

export class ExecutionNode {
  command: string | null
  op: string | null
  stderr: Uint8Array
  exitCode: number
  children: ExecutionNode[]
  records: OpRecord[]
  // Classified path operands of a leaf mount command. Transient (not
  // serialized): lets the lazy-stream drain respell filesystem errors as
  // typed, like the eager chokepoint.
  paths: PathSpec[]
  // The admission gate refused the line, so it never ran. Transient:
  // the redirect layer reads it to leave output targets untouched,
  // where an ordinary failure still creates and truncates them as
  // bash's open-before-exec would.
  refused: boolean
  // A redirect target could not be opened, so the command never ran.
  // Transient: the ERR action answers a group or loop that fails this
  // way, which its own commands would have answered otherwise.
  unopened: boolean

  constructor(
    init: Partial<
      Pick<
        ExecutionNode,
        | 'command'
        | 'op'
        | 'stderr'
        | 'exitCode'
        | 'children'
        | 'records'
        | 'paths'
        | 'refused'
        | 'unopened'
      >
    > = {},
  ) {
    this.command = init.command ?? null
    this.op = init.op ?? null
    this.stderr = init.stderr ?? new Uint8Array()
    this.exitCode = init.exitCode ?? 0
    this.children = init.children ?? []
    this.records = init.records ?? []
    this.paths = init.paths ?? []
    this.refused = init.refused ?? false
    this.unopened = init.unopened ?? false
  }

  toJSON(): Record<string, unknown> {
    return this.toDict()
  }

  toDict(): Record<string, unknown> {
    const result: Record<string, unknown> = {}
    const decoder = new TextDecoder()
    const pending: [ExecutionNode, Record<string, unknown>][] = [[this, result]]
    for (let pair = pending.pop(); pair !== undefined; pair = pending.pop()) {
      const [node, row] = pair
      if (node.command !== null) row.command = node.command
      if (node.op !== null) row.op = node.op
      row.stderr = decoder.decode(node.stderr)
      row.exitCode = node.exitCode
      if (node.children.length > 0) {
        row.children = node.children.map((child) => {
          const entry = {}
          pending.push([child, entry])
          return entry
        })
      }
      if (node.records.length > 0) row.records = node.records.map((r) => r.toDict())
    }
    return result
  }
}

/**
 * Opaque per-line identity for status writes, minted once per
 * `execute()` and carried on the line's abort frame so every statement
 * it runs stamps the same one.
 */
export type StatusWriter = symbol

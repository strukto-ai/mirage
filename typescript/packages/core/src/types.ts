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

import type { MachineName } from './execution/types.ts'
import { dottedSpelling, resolvePath } from './utils/path.ts'
import { rstripSlash, stripSlash } from './utils/slash.ts'

// Any value that survives a JSON round trip: what a decoded payload holds,
// what jq evaluates over, what an API field hands back. The mirror of
// python's mirage.types.JsonValue.
export type JsonValue = null | boolean | number | string | JsonValue[] | { [k: string]: JsonValue }

// One page request of a cursor-paginated endpoint: receives the cursor to
// resume from (null for the first page) and returns the decoded reply. The
// mirror of python's mirage.types.PageFetch.
export type PageFetch = (cursor: string | null) => Promise<Record<string, unknown>>

/**
 * What a dispatchable VFS function does to the mount. READ returns content
 * and METADATA an entry's metadata; neither changes the mount. WRITE changes
 * a file's bytes, CREATE makes a name that must not exist yet, REMOVE drops a
 * name, RENAME moves one with everything under it, COPY makes its `dst` hold
 * what its path holds, and ATTR changes an entry's metadata. Every effect but
 * READ and METADATA is a write: a read-only mount refuses the call and
 * admission judges it as one. A COPY reads its path and writes only its
 * `dst`. Mirrors Python's `Effect`.
 */
export const Effect = Object.freeze({
  READ: 'read',
  METADATA: 'metadata',
  WRITE: 'write',
  CREATE: 'create',
  REMOVE: 'remove',
  RENAME: 'rename',
  COPY: 'copy',
  ATTR: 'attr',
} as const)

export type Effect = (typeof Effect)[keyof typeof Effect]

/** What kind of entry a dispatchable function's path names. Mirrors Python's `Target`. */
export const Target = Object.freeze({
  FILE: 'file',
  DIR: 'dir',
  LINK: 'link',
  ANY: 'any',
} as const)

export type Target = (typeof Target)[keyof typeof Target]

/**
 * What `vfsCall` declares for one function, and what a `preVfs` / `postVfs`
 * method sees of the call: its name, its effect, the kind of entry its path
 * names, and whether a WRITE makes a missing file, as open(2) with O_CREAT.
 * Mirrors Python's `VfsCall`.
 */
export interface VfsCall {
  /** The function's name (`read`, `search`, ...). */
  readonly name: string
  readonly effect: Effect
  readonly target: Target
  readonly creates: boolean
  /** The call reaches everything below its paths, as a rename, a tree removal or a tree copy does. */
  readonly subtree: boolean
}

/**
 * What a mount lets commands do, a cumulative ladder. READ lists and
 * reads. WRITE also creates, changes and deletes. EXEC also lets the
 * interpreter commands (python3, js) run code: a script file named as
 * their operand must sit on an EXEC mount, while inline code and -m need
 * one somewhere in the workspace (imports are not checked by path).
 * Shell scripts need no EXEC, since the shell checks each of their
 * commands like a typed one; a ./script whose shebang names python3
 * reaches python3, which does check.
 */
export const MountMode = Object.freeze({
  READ: 'read',
  WRITE: 'write',
  EXEC: 'exec',
} as const)

export type MountMode = (typeof MountMode)[keyof typeof MountMode]

/**
 * How a mount is exposed to the outside world.
 *
 * `workspace` is the default: the mount lives only inside mirage's own filesystem
 * and is reached through the command surface, with nothing registered with
 * the kernel. `fuse` and `fskit` additionally expose it as a real mountpoint.
 *
 * `fskit` is macOS 15.4+ only and needs no kernel extension. It has no
 * `direct_io` equivalent, so it serves correct reads only for mounts that
 * set `sizesAlwaysKnown`; the mount-time guard warns about mounts whose
 * size-unknown files will read as empty. Writes are also limited: appends and
 * metadata ops persist, but the macFUSE FSKit shim flushes pages a file did
 * not already have (a new file, or truncate-then-write) as NUL bytes (pinned
 * in `integ/fuse/truth_fskit.json`). There is deliberately no `auto`:
 * auto-selecting fskit would silently degrade every API-backed mount.
 *
 * `nfs` mounts through the operating system's own NFS client, so nothing is
 * installed: mirage serves NFSv3 on a local port and runs the system `mount`.
 * Linux and macOS; Linux needs root to mount. It is read-only for now, and
 * like fskit it reads only as far as the size a file reports, so it serves
 * mounts that set `sizesAlwaysKnown`.
 */
export const MountBackend = Object.freeze({
  WORKSPACE: 'workspace',
  FUSE: 'fuse',
  FSKIT: 'fskit',
  NFS: 'nfs',
} as const)

export type MountBackend = (typeof MountBackend)[keyof typeof MountBackend]

/** Backends that register a real mountpoint with the kernel. */
export const KERNEL_BACKENDS: readonly MountBackend[] = Object.freeze([
  MountBackend.FUSE,
  MountBackend.FSKIT,
  MountBackend.NFS,
])

export const MOUNT_MODE_RANK: Readonly<Record<MountMode, number>> = Object.freeze({
  [MountMode.READ]: 1,
  [MountMode.WRITE]: 2,
  [MountMode.EXEC]: 3,
})

/** The weaker of two mount modes on the READ < WRITE < EXEC lattice. */
export function weakerMode(a: MountMode, b: MountMode): MountMode {
  return MOUNT_MODE_RANK[a] <= MOUNT_MODE_RANK[b] ? a : b
}

/**
 * What the dispatcher treats as nonexistent for one session.
 *
 * A sibling of `SessionState.mountModes`: per-session narrowing that the
 * entry points enforce, null-on-the-session means unrestricted. Hiding is
 * "does not exist", never "forbidden" — matching paths answer ENOENT
 * and drop out of listings, which is what makes a hide the way a profile
 * keeps a session away from a mount: naming mounts only narrows their
 * modes, and a refusal would hand back the name.
 *
 * `paths` are exact virtual paths; hiding a path hides its whole
 * subtree (a name you cannot see cannot be a parent you traverse), so
 * a mount root entry hides the mount. `patterns` are globs: one with
 * no `/` matches any single name component anywhere; one containing
 * `/` is anchored to the full virtual path, with `*` crossing slashes
 * exactly as GNU `find -path` does.
 */
export interface HiddenPaths {
  readonly paths?: readonly string[]
  readonly patterns?: readonly string[]
}

/**
 * One `show` entry of a profile's path axis, compiled.
 *
 * `path` is the entry as written: an exact subtree or an anchored
 * pattern, always absolute (a slashless name pattern is refused at
 * validation, because a show anchors to a place and a name pattern
 * names none). `mode` is what the entry states for its subtree; null
 * for a list-form entry, which inherits the mount's.
 */
export interface ShowEntry {
  readonly path: string
  readonly mode: MountMode | null
}

/**
 * The `show` half of one session's path axis.
 *
 * A sibling of `HiddenPaths`: per-session state the entry points read,
 * null-on-the-session means the document states no show. An entry does
 * two things, each on the one anchor-depth rule: it re-opens a subtree
 * inside a hidden region when its anchor is deeper than the hide's,
 * and it states the mode in force below its anchor when it carries
 * one.
 */
export interface ShownPaths {
  readonly entries: readonly ShowEntry[]
}

/**
 * What the session view treats as unset for one session.
 *
 * Enforced where env leaves the session: `get` misses, `snapshot`
 * omits, expansion sees unset. Field names differ from `HiddenPaths`
 * on purpose — the planes' matching semantics differ, so the specs
 * are not interchangeable.
 */
export interface HiddenVars {
  readonly names?: readonly string[]
  readonly patterns?: readonly string[]
}

export type ProcessScope = 'session' | 'workspace'

/**
 * What exists for one session, compiled once from its profile.
 *
 * The one answer to "is this here?" for everything a session touches:
 * paths (hides, re-opened by deeper shows), variables and processes.
 * The views filter what they list through it and the op
 * boundary answers a hidden path as absent from it; nothing else asks
 * the profile what exists. `DEFAULT_VISIBILITY` hides nothing.
 *
 * `shown` re-opens a hidden subtree and states a subtree's mode;
 * `processes` is whose processes the session sees.
 */
export interface Visibility {
  readonly paths: HiddenPaths | null
  readonly shown: ShownPaths | null
  readonly vars: HiddenVars | null
  readonly processes: ProcessScope
}

export const DEFAULT_VISIBILITY: Visibility = Object.freeze({
  paths: null,
  shown: null,
  vars: null,
  processes: 'session',
})

const MOUNT_MODE_ALIASES: Readonly<Record<string, MountMode>> = Object.freeze({
  r: MountMode.READ,
  rw: MountMode.WRITE,
  rwx: MountMode.EXEC,
})

/**
 * Coerce a mount mode, accepting cumulative filesystem aliases.
 *
 * The mode ladder is cumulative (exec implies write implies read), so
 * only the cumulative spellings `r`, `rw`, `rwx` alias the modes;
 * bit-style forms like `w` or `x` are rejected.
 */
export function parseMountMode(value: string): MountMode {
  const alias = MOUNT_MODE_ALIASES[value]
  if (alias !== undefined) return alias
  if ((Object.values(MountMode) as string[]).includes(value)) return value as MountMode
  throw new Error(`invalid mount mode: '${value}'`)
}

/**
 * How a mount decides whether cached bytes may be served.
 *
 * FRESH revalidates against the backend's content token before serving a
 * cached copy; BOUNDED serves without revalidating, within the staleness
 * bound the mount declares.
 *
 * PINNED names the content a commit's fingerprint records. There is no
 * version layer to pin to, so a mount declaring it is refused at mount time
 * rather than quietly degraded to head: the vocabulary is published, so
 * someone will type it, and an informative refusal costs one branch over a
 * generic invalid-value error.
 */
export const ReadPolicy = Object.freeze({
  FRESH: 'fresh',
  BOUNDED: 'bounded',
  PINNED: 'pinned',
} as const)

export type ReadPolicy = (typeof ReadPolicy)[keyof typeof ReadPolicy]

/**
 * Whether replacements carry the version they were based on. Unconditional
 * existing-file rewrites are last-write-wins. Shared rewrites that observed
 * a missing file require atomic create-only under either policy.
 * Conditional writes also protect the version the mount last saw. Staged
 * holds what a unit (one command, one tool call) writes into the mount's
 * files until it ends, then lands it all together, checked as conditional
 * checks a write; names and folders still change at once. Mirrors Python's
 * `WritePolicy`.
 */
export const WritePolicy = Object.freeze({
  UNCONDITIONAL: 'unconditional',
  CONDITIONAL: 'conditional',
  STAGED: 'staged',
} as const)

export type WritePolicy = (typeof WritePolicy)[keyof typeof WritePolicy]

/**
 * What a backend's cached listings can be checked against under fresh.
 *
 * NONE: nothing, so a listing the running command did not write itself is
 * listed again. MOUNT: one version covers every listing of the mount, and a
 * stat of the mount root answers it. FOLDER: each listing carries its own
 * folder's version, and a stat of that folder answers it. The stored version
 * and the stat's fingerprint must be the same kind of token, since the gate
 * compares them with `===`.
 */
export const ListingVersion = Object.freeze({
  NONE: 'none',
  MOUNT: 'mount',
  FOLDER: 'folder',
} as const)

export type ListingVersion = (typeof ListingVersion)[keyof typeof ListingVersion]

/** Maximum lifetime in seconds for cached bodies and listings. */
export const DEFAULT_READ_TTL = 600

/**
 * One mount's read policy and the bound that goes with it.
 *
 * The bound is set under FRESH too, so every cache entry carries one. Two
 * workspaces sharing one Redis cache under different policies would otherwise
 * write entries the other refuses to serve, and bounce them between cold reads
 * indefinitely.
 *
 * It is stamped when the entry is written and enforced by the store, so the
 * bound that applies is the writing mount's, not the reading mount's. Those are
 * the same mount inside one workspace; they differ across a shared cache, a
 * lowered `ttl` and a restored snapshot, and there the older bound stands until
 * the entry expires. Making the reader authoritative needs a write timestamp
 * every store can read back, which redis does not keep.
 */
export interface ReadSpec {
  readonly policy: ReadPolicy
  readonly ttl: number
}

/**
 * The policy a mount takes when it declares none, and the one pinned onto the
 * three synthetic anchors (`/dev`, the history view, the implicit `/` root).
 *
 * Those three are installed outside `normalizeMounts`, so they never meet the
 * capability verdict; none of them caches reads, so inheriting a workspace-level
 * `fresh` would stamp on them exactly the combination the verdict refuses.
 */
export const DEFAULT_READ_SPEC: ReadSpec = Object.freeze({
  policy: ReadPolicy.BOUNDED,
  ttl: DEFAULT_READ_TTL,
})

/**
 * What the cache write path needs to know about a path's mount.
 *
 * Answered per path against the mount table pinned at command start, so a
 * fill that lands after the command is stamped with the bound of the mount
 * that produced the bytes rather than whatever holds the prefix by then.
 * `cacheable` is read first and short-circuits, so `ttl` is never consulted
 * for a path that is not being cached.
 */
export interface CacheFacts {
  readonly cacheable: boolean
  readonly ttl: number
  /** Whether the mount's writes are conditional, so a line keeps a path's version even where it keeps no bytes. */
  readonly keepsVersions?: boolean
}

/**
 * Behaviour when a remote VFS's live fingerprint differs from the
 * value recorded at snapshot time.
 */
export const DriftPolicy = Object.freeze({
  /** Raise ContentDriftError on first mismatch. */
  STRICT: 'strict',
  /** Skip drift checks entirely. */
  OFF: 'off',
} as const)

export type DriftPolicy = (typeof DriftPolicy)[keyof typeof DriftPolicy]

/**
 * Behaviour when a command's output exceeds its limit cap.
 * TRUNCATE returns the truncated bytes + a notice on stderr.
 * ERROR returns no stdout and exits 1 with the same notice.
 */
export const OnExceed = Object.freeze({
  ERROR: 'error',
  TRUNCATE: 'truncate',
} as const)

export type OnExceed = (typeof OnExceed)[keyof typeof OnExceed]

function preferError(values: readonly OnExceed[]): OnExceed {
  return values.some((v) => v === OnExceed.ERROR) ? OnExceed.ERROR : OnExceed.TRUNCATE
}

function minBound(values: (number | null)[]): number | null {
  const bounds = values.filter((v): v is number => v !== null)
  return bounds.length > 0 ? Math.min(...bounds) : null
}

function minPositive(values: (number | null)[]): number | null {
  const positives = values.filter((v): v is number => v !== null && v > 0)
  return positives.length > 0 ? Math.min(...positives) : null
}

function tightestWalk(values: (number | null)[]): number | null {
  const present = values.filter((v): v is number => v !== null)
  const caps = present.filter((v) => v >= 0)
  if (caps.length > 0) return Math.min(...caps)
  return present.length > 0 ? -1 : null
}

/** Every pattern any limit names, each once, in the order they first come. Mirrors Python's `_every_pattern`. */
function everyPattern(values: (readonly string[] | null)[]): readonly string[] | null {
  const present = values.filter((v): v is readonly string[] => v !== null)
  if (present.length === 0) return null
  return [...new Set(present.flat())]
}

/**
 * The most any workspace a host serves may set, which no config, profile
 * document or snapshot passes: a value past a ceiling, or one that lifts
 * its bound, holds at the ceiling. Unset leaves that bound to the
 * workspace. `maxMemory` is in bytes, `maxLineSeconds` in seconds. Mirrors
 * Python's `Ceilings`.
 */
export interface Ceilings {
  /** The most bytes a workspace's `max_memory` reaches. */
  readonly maxMemory?: number | null
  /** The most bytes a workspace's `max_env` reaches. */
  readonly maxEnv?: number | null
  /** The most a session's `processes.max` reaches. */
  readonly maxProcesses?: number | null
  /** The most seconds a line's `@line` `timeout_seconds` reaches. */
  readonly maxLineSeconds?: number | null
}

/**
 * A bound held to its ceiling: the lower of the two, the ceiling for a
 * bound that is lifted (null), the bound itself under no ceiling. Mirrors
 * Python's `under_ceiling`.
 */
export function underCeiling(
  value: number | null,
  ceiling: number | null | undefined,
): number | null {
  if (ceiling == null) return value
  return value === null ? ceiling : Math.min(value, ceiling)
}

/**
 * A bound on a result: the policy layer's limit arm and the shape
 * every cap config parses into. Carries its fields inline (the Deny
 * precedent: an action is its payload). `kind` is the wire
 * discriminant; `aggr` is the composition law (AND to the tightest
 * per bound, ANY on error mode) and `layered` the resolution law (each
 * field from the most specific layer that sets it). `walkLimit` caps the
 * entries one walk lists on a mount, -1 for no cap. `exclude` names the
 * files a recursive grep or rg leaves unread: shell patterns matched against
 * a file's name, as grep's `--exclude` matches the files it finds below a
 * folder.
 */
export class Limit {
  readonly kind = 'limit' as const
  readonly maxBytes: number | null
  readonly maxLines: number | null
  readonly timeoutSeconds: number | null
  readonly walkLimit: number | null
  readonly exclude: readonly string[] | null
  /** The fields the limit names, null among them; the rest inherit. Mirrors Python's model_fields_set. */
  readonly fieldsSet: ReadonlySet<keyof NonNullable<ConstructorParameters<typeof Limit>[0]>>
  private readonly exceed: OnExceed | null

  constructor(
    init: Partial<
      Pick<Limit, 'maxBytes' | 'maxLines' | 'timeoutSeconds' | 'walkLimit' | 'exclude' | 'onExceed'>
    > = {},
  ) {
    const maxBytes = init.maxBytes ?? null
    const maxLines = init.maxLines ?? null
    const timeoutSeconds = init.timeoutSeconds ?? null
    const walkLimit = init.walkLimit ?? null
    const exclude = init.exclude ?? null
    if (maxBytes !== null && (!Number.isInteger(maxBytes) || maxBytes < 0)) {
      throw new TypeError(`maxBytes must be a non-negative integer, got ${String(maxBytes)}`)
    }
    if (maxLines !== null && (!Number.isInteger(maxLines) || maxLines < 0)) {
      throw new TypeError(`maxLines must be a non-negative integer, got ${String(maxLines)}`)
    }
    if (timeoutSeconds !== null && (!Number.isFinite(timeoutSeconds) || timeoutSeconds < 0)) {
      throw new TypeError(
        `timeoutSeconds must be a non-negative number, got ${String(timeoutSeconds)}`,
      )
    }
    if (walkLimit !== null && (!Number.isInteger(walkLimit) || walkLimit < -1)) {
      throw new TypeError(`walkLimit must be an integer of at least -1, got ${String(walkLimit)}`)
    }
    if (
      exclude !== null &&
      (!Array.isArray(exclude) || !exclude.every((glob) => typeof glob === 'string'))
    ) {
      throw new TypeError(`exclude must be a list of patterns, got ${String(exclude)}`)
    }
    this.maxBytes = maxBytes
    this.maxLines = maxLines
    this.timeoutSeconds = timeoutSeconds
    this.walkLimit = walkLimit
    this.exclude = exclude === null ? null : Object.freeze([...exclude])
    this.exceed = init.onExceed ?? null
    this.fieldsSet = new Set(
      (Object.keys(init) as (keyof NonNullable<ConstructorParameters<typeof Limit>[0]>)[]).filter(
        (key) => init[key] !== undefined,
      ),
    )
  }

  get onExceed(): OnExceed {
    return this.exceed ?? OnExceed.TRUNCATE
  }

  /**
   * Each field from the first limit that names it, most specific first: a
   * layer naming one bound inherits the others from the layers below it, and
   * one naming a bound as null lifts it. Returns null when nothing is
   * configured. Mirrors Python's Limit.layered.
   */
  static layered(limits: Iterable<Limit | null>): Limit | null {
    const present = [...limits].filter((s): s is Limit => s !== null)
    if (present.length === 0) return null
    const init: NonNullable<ConstructorParameters<typeof Limit>[0]> = {}
    for (const key of LIMIT_FIELDS) {
      const layer = present.find((s) => s.fieldsSet.has(key))
      if (layer !== undefined) Object.assign(init, { [key]: layer.named(key) })
    }
    return new Limit(init)
  }

  private named(
    key: keyof NonNullable<ConstructorParameters<typeof Limit>[0]>,
  ): NonNullable<ConstructorParameters<typeof Limit>[0]>[keyof NonNullable<
    ConstructorParameters<typeof Limit>[0]
  >] {
    return key === 'onExceed' ? this.onExceed : this[key]
  }

  /**
   * Aggregate several limits using each field's declared rule.
   *
   * Reads the rules off LIMIT_AGGR rather than naming the fields here, so a
   * new bound composes as soon as it is declared — the same property Python
   * gets from walking `model_fields` for each field's `Aggr(rule)`. Returns
   * null when nothing is configured. Used wherever bounds stack (policy
   * composition, cross-mount fan-out, layered configs).
   */
  static aggr(limits: Iterable<Limit | null>): Limit | null {
    const present = [...limits].filter((s): s is Limit => s !== null)
    if (present.length === 0) return null
    const init: NonNullable<ConstructorParameters<typeof Limit>[0]> = {}
    for (const key of Object.keys(LIMIT_AGGR) as (keyof typeof LIMIT_AGGR)[]) {
      if (present.some((s) => s.fieldsSet.has(key)))
        Object.assign(init, { [key]: LIMIT_AGGR[key](present) })
    }
    return new Limit(init)
  }
}

const LIMIT_FIELDS: readonly (keyof NonNullable<ConstructorParameters<typeof Limit>[0]>)[] = [
  'maxBytes',
  'maxLines',
  'timeoutSeconds',
  'walkLimit',
  'exclude',
  'onExceed',
]

/**
 * Each bound's composition law, keyed by every Limit field that composes
 * (`kind` is the wire discriminant, not a bound).
 *
 * The mapped type is what makes this a table rather than a second copy of the
 * field list: declaring a new bound on Limit without adding its rule here is a
 * compile error, where the old inline literal would have silently dropped it.
 */
const LIMIT_AGGR: {
  [K in Exclude<keyof Limit, 'kind' | 'fieldsSet'>]: (present: readonly Limit[]) => Limit[K]
} = {
  maxBytes: (present) => minBound(present.map((s) => s.maxBytes)),
  maxLines: (present) => minBound(present.map((s) => s.maxLines)),
  timeoutSeconds: (present) => minPositive(present.map((s) => s.timeoutSeconds)),
  walkLimit: (present) => tightestWalk(present.map((s) => s.walkLimit)),
  exclude: (present) => everyPattern(present.map((s) => s.exclude)),
  onExceed: (present) => preferError(present.map((s) => s.onExceed)),
}

/**
 * Provenance of a result: who produced it, and where.
 *
 * Rides the IO envelope from the dispatch site to the workspace
 * boundary; merge keeps the rightmost producer, so this names the
 * last command that ran; it does not describe every byte of a list. Post-layer policies
 * (output caps today; budgets and attribution later) read it as
 * context. Facts only: no policy reads a decision off the envelope;
 * the one a chain hands down is written beside it as
 * `IOResult.decision` after the last method has spoken. `declared` is
 * the bound the command's own registration declared,
 * when the dispatch site knows it (e.g. a CLI leaf). `native` is set when
 * a native program a runtime runs produced it, writing as it goes, so a
 * redirect writes it as it arrives. `machine` is the machine whose program
 * produced it, one Mirage handed a command of its own to included; a
 * redirect lands it there and never on another machine. Null or absent for
 * output Mirage produced.
 */
export interface Producer {
  readonly command: string
  readonly prefixes: readonly string[]
  readonly declared: Limit | null
  readonly native?: boolean
  readonly machine?: MachineName | null
}

export type PolicyDecisionKind = 'deny' | 'pending' | 'failed'

/**
 * What fired in a profile rule: the subcommand path and the options of
 * the tree node whose leaf decided the line, and the operand and value
 * keys on the way to that leaf. `command` is the command name and its
 * canonical subcommands; `flags` the options by canonical spelling, empty
 * when the node names none; `keys` the operand and value keys as written
 * (`secret*`), empty when it names none. Mirrors the Python `Matched`.
 */
export interface Matched {
  readonly command: readonly string[]
  readonly flags: readonly string[]
  readonly keys: readonly string[]
}

/**
 * Why a line did not run, for the caller that reads the result.
 *
 * stderr keeps bash's voice (`<cmd>: Permission denied`), which says
 * nothing about who refused or why; this record carries that beside
 * the envelope, so a host or an agent adapter can show the reason
 * without the shell having to. null on every run that was not
 * refused, and absent on the 127 `command not found` row, which must
 * not reveal that the word names anything. `kind` is `deny` for a
 * policy's refusal, `pending` for an ask the host has not answered,
 * `failed` for a policy that raised and so refused by default;
 * `policy` is the class name of the policy that spoke, empty for an
 * ask, which belongs to the host; `askId` is the approval to quote,
 * for `pending`. Mirrors the Python `PolicyDecision`.
 */
export interface PolicyDecision {
  readonly kind: PolicyDecisionKind
  readonly reason: string
  readonly policy: string
  readonly askId: string | null
  /** What fired in the profile rule that refused, for `deny`; null for any other refusal. */
  readonly matched?: Matched | null
}

export const VFSName = Object.freeze({
  DISK: 'disk',
  S3: 's3',
  RAM: 'ram',
  GITHUB: 'github',
  WANDB: 'wandb',
  LINEAR: 'linear',
  GCAL: 'gcal',
  GDOCS: 'gdocs',
  GSHEETS: 'gsheets',
  GSLIDES: 'gslides',
  GDRIVE: 'gdrive',
  ONEDRIVE: 'onedrive',
  ONENOTE: 'onenote',
  OUTLOOK: 'outlook',
  SHAREPOINT: 'sharepoint',
  DROPBOX: 'dropbox',
  BOX: 'box',
  AIRTABLE: 'airtable',
  SLACK: 'slack',
  DISCORD: 'discord',
  GMAIL: 'gmail',
  TRELLO: 'trello',
  MONGODB: 'mongodb',
  GRIDFS: 'gridfs',
  NOTION: 'notion',
  LANGFUSE: 'langfuse',
  JAEGER: 'jaeger',
  MCP: 'mcp',
  SSH: 'ssh',
  MACHINE: 'machine',
  REDIS: 'redis',
  SQL: 'sql',
  GCS: 'gcs',
  OCI: 'oci',
  R2: 'r2',
  EMAIL: 'email',
  OPFS: 'opfs',
  SUPABASE: 'supabase',
  POSTGRES: 'postgres',
  LANCEDB: 'lancedb',
  CHROMA: 'chroma',
  DIFY: 'dify',
  MEM0: 'mem0',
  QDRANT: 'qdrant',
  HF_BUCKETS: 'hf_buckets',
  HF_DATASETS: 'hf_datasets',
  HF_MODELS: 'hf_models',
  HF_SPACES: 'hf_spaces',
  NEXTCLOUD: 'nextcloud',
  DATABRICKS_VOLUME: 'databricks_volume',
  TIDB_FILESYSTEM: 'tidb_filesystem',
  MINIO: 'minio',
  CEPH: 'ceph',
  SEAWEEDFS: 'seaweedfs',
  WASABI: 'wasabi',
  BACKBLAZE: 'backblaze',
  DIGITALOCEAN: 'digitalocean',
  TENCENT: 'tencent',
  ALIYUN: 'aliyun',
  SCALEWAY: 'scaleway',
  QINGSTOR: 'qingstor',
  HISTORY: 'history',
  BIN: 'bin',
} as const)

export type VFSName = (typeof VFSName)[keyof typeof VFSName]

/** `ls` sort keys: name is the default, time `-t`, size `-S`, version
 * `-v`, extension `-X`, width `--sort=width`, and none `-U`. */
export type LsSortBy = 'name' | 'time' | 'size' | 'version' | 'extension' | 'width' | 'none'

/** Which timestamp `ls` shows and sorts by: `-u`/`--time=atime`,
 * `-c`/`--time=ctime`, `--time=birth`, else the modification time. */
export type LsTimeKind = 'mtime' | 'atime' | 'ctime' | 'birth'

// The mark `ls` appends to a name, `--indicator-style`'s words: `-p` is
// `slash`, `--file-type` is `file-type` and `-F` is `classify`.
export type LsIndicator = 'none' | 'slash' | 'file-type' | 'classify'

// How `ls` lays its rows out, `--format`'s words: `-l` is `verbose`, `-m`
// `commas`, `-x` `horizontal`, `-C` `vertical` and `-1` `single-column`.
export type LsFormat = 'verbose' | 'commas' | 'horizontal' | 'vertical' | 'single-column'

// Which symlinks `cp` follows: every one (`-L`), only the command line's
// (`-H`), or none, copying each link as a link (`-P`, `-d`, `-a`, and a
// recursive copy's default).
export type CopyDeref = 'always' | 'command_line' | 'never'

// Which command-line symlinks `ls` resolves before it lists them: every one
// (`-L`, `-H`), only one leading to a directory (the default), or none (`-d`,
// a long format, `-F`).
export type LsLinkMode = 'all' | 'directory' | 'none'

/**
 * How a command resolves a command-line operand's last component when it is
 * a symlink: never (lstat(2): `rm`, `stat`), always (open(2): `cat`,
 * `stat -L`), or only once a stat shows it leads to a directory (`ls` with no
 * option that settles it).
 */
export const Follow = Object.freeze({
  NONE: 'none',
  LAST: 'last',
  DIRECTORY: 'directory',
} as const)

export type Follow = (typeof Follow)[keyof typeof Follow]

/**
 * What one command line does, as its own command reads its options: the
 * admission gate, the router and the fan-out ask this instead of reading the
 * options themselves. `follows` is how its operands' last component
 * resolves; `walks` that its traversal enters the mounts below its operands
 * (`find`, `du`, `grep -r`; not `du -x`); `readsSubtree` that it reads below
 * the paths it names, whether or not it crosses a mount (`du -x`, `tar -c`,
 * `cp -r`); `writes` that it may change files, false only when its options
 * leave a writing command nothing to change (`sort` without `-o`, `tar -t`);
 * `subtree` that an operand is a whole subtree it moves or removes (`rm`,
 * `rmdir`, `mv`); `moveTarget` the directory a move names by option
 * (`mv -t DIR`), as typed, null when it names none. Mirrors Python's
 * `LineFacts`.
 */
export class LineFacts {
  readonly follows: Follow
  readonly walks: boolean
  readonly walksLinks: boolean
  readonly readsSubtree: boolean
  readonly writes: boolean
  readonly subtree: boolean
  readonly moveTarget: string | null

  constructor(init: Partial<Omit<LineFacts, 'with'>> = {}) {
    this.follows = init.follows ?? Follow.LAST
    this.walks = init.walks ?? false
    this.walksLinks = init.walksLinks ?? false
    this.readsSubtree = init.readsSubtree ?? false
    this.writes = init.writes ?? true
    this.subtree = init.subtree ?? false
    this.moveTarget = init.moveTarget ?? null
    Object.freeze(this)
  }

  /** A copy with some fields replaced, the mirror of Python's `dataclasses.replace`. */
  with(update: Partial<Omit<LineFacts, 'with'>>): LineFacts {
    return new LineFacts({
      follows: this.follows,
      walks: this.walks,
      walksLinks: this.walksLinks,
      readsSubtree: this.readsSubtree,
      writes: this.writes,
      subtree: this.subtree,
      moveTarget: this.moveTarget,
      ...update,
    })
  }
}

/**
 * The mirage-rs stream one command line runs as when it reads nothing but
 * its standard input, which a loop's walker runs without the command path:
 * `kind` the stream's name, `config` its configuration exactly as the
 * command's handler opens it, and `requests` whether it reads its input
 * through requests (`sed`) rather than being fed it (`tr`). Mirrors
 * Python's `FilterStream`.
 */
export interface FilterStream {
  readonly kind: string
  readonly config: Readonly<Record<string, JsonValue>>
  readonly requests: boolean
}

/**
 * POSIX file type (the st_mode kind) reported by a backend. Every regular
 * file has type FILE and carries its rendering hint in FileStat.content.
 * SSH mounts can also report devices, pipes and sockets from remote stat attributes.
 */
export const FileType = Object.freeze({
  DIRECTORY: 'directory',
  FILE: 'file',
  SYMLINK: 'symlink',
  CHAR_DEVICE: 'char_device',
  BLOCK_DEVICE: 'block_device',
  FIFO: 'fifo',
  SOCKET: 'socket',
} as const)

export type FileType = (typeof FileType)[keyof typeof FileType]

/** Fields a caller observes. BASIC is mandatory. ALL preserves the provider's
 * usual metadata, including null for unknown attributes. */
export const MetadataFields = Object.freeze({
  NAME: 1 << 0,
  TYPE: 1 << 1,
  SIZE: 1 << 2,
  MODIFIED: 1 << 3,
  MODE: 1 << 4,
  UID: 1 << 5,
  GID: 1 << 6,
  ATIME: 1 << 7,
  CTIME: 1 << 8,
  BIRTHTIME: 1 << 9,
  DEV: 1 << 10,
  NLINK: 1 << 11,
  BLOCKS: 1 << 12,
  FINGERPRINT: 1 << 13,
  REVISION: 1 << 14,
  CONTENT: 1 << 15,
  EXTRA: 1 << 16,
  BASIC: (1 << 0) | (1 << 1),
  ALL: (1 << 17) - 1,
})
export type MetadataFields = number

/**
 * A regular file's content shape: the rendering hint (file/ls color).
 *
 * Only meaningful for a FILE; a directory or symlink carries none. Not a
 * node kind: nothing branches control flow on it. Mirrors `ContentType`
 * in `mirage/types.py`.
 */
export const ContentType = Object.freeze({
  TEXT: 'text',
  BINARY: 'binary',
  JSON: 'json',
  CSV: 'csv',
  IMAGE_PNG: 'image/png',
  IMAGE_JPEG: 'image/jpeg',
  IMAGE_GIF: 'image/gif',
  ZIP: 'application/zip',
  GZIP: 'application/gzip',
  PDF: 'application/pdf',
} as const)

export type ContentType = (typeof ContentType)[keyof typeof ContentType]

// FileStat.extra key holding a symlink's target, verbatim as it was
// typed. A link has no backend inode, so this is the only place the
// target travels with the stat row.
export const LINK_TARGET_KEY = 'link_target'

// FileStat.extra key holding a synthetic device's logical [major, minor].
export const DEVICE_NUMBERS_KEY = 'device_numbers'

// FileStat.extra key marking a file whose bytes change on their own (a
// generated document): a kernel mount reads it fresh on every read rather
// than holding what an earlier read returned.
export const LIVE_KEY = 'mirage.live'

/**
 * The metadata fields a `setattr` writes, all optional.
 *
 * Spelled the way the op, the Context bag and the guest bridge
 * spell them, so one fact keeps one name from a shell line down to a
 * guest's utime. `nofollow` is not a field but the AT_SYMLINK_NOFOLLOW
 * bit: it writes the link entry's own attrs rather than its target's.
 * Lives here rather than beside either consumer because `ws.vfs`
 * and the runtime bridge both take it and neither may import the
 * other.
 */
export interface SetAttrFields {
  mode?: number
  uid?: number | string
  gid?: number | string
  atime?: string
  mtime?: string
  nofollow?: boolean
}

export class FileStat {
  readonly name: string
  readonly size: number | null
  readonly modified: string | null
  readonly fingerprint: string | null
  readonly revision: string | null
  readonly type: FileType
  readonly content: ContentType | null
  readonly mode: number | null
  readonly uid: number | string | null
  readonly gid: number | string | null
  readonly atime: string | null
  readonly ctime: string | null
  readonly birthtime: string | null
  readonly dev: number | null
  readonly nlink: number | null
  readonly blocks: number | null
  readonly extra: Record<string, unknown>

  constructor(
    init: Pick<FileStat, 'name' | 'type'> &
      Partial<
        Pick<
          FileStat,
          | 'size'
          | 'modified'
          | 'fingerprint'
          | 'revision'
          | 'content'
          | 'mode'
          | 'uid'
          | 'gid'
          | 'atime'
          | 'ctime'
          | 'birthtime'
          | 'dev'
          | 'nlink'
          | 'blocks'
          | 'extra'
        >
      >,
  ) {
    this.name = init.name
    this.size = init.size ?? null
    this.modified = init.modified ?? null
    this.fingerprint = init.fingerprint ?? null
    this.revision = init.revision ?? null
    this.type = init.type
    // content is a FILE's rendering hint; a directory or symlink has
    // none. null on a FILE means "unknown", which is allowed.
    const content = init.content ?? null
    if (content !== null && init.type !== FileType.FILE) {
      throw new Error(`content must be null for ${init.type}, got ${content}`)
    }
    this.content = content
    this.mode = init.mode ?? null
    this.uid = init.uid ?? null
    this.gid = init.gid ?? null
    this.atime = init.atime ?? null
    this.ctime = init.ctime ?? null
    this.birthtime = init.birthtime ?? null
    this.dev = init.dev ?? null
    this.nlink = init.nlink ?? null
    this.blocks = init.blocks ?? null
    this.extra = init.extra ?? {}
    Object.freeze(this)
  }

  // Copy with some fields replaced, the mirror of Python's
  // `dataclasses.replace`. Callers that rename a row (ls printing an
  // operand as typed, a link row taking the link's name) must use this
  // rather than re-listing fields at the call site: a hand-written list
  // silently drops whatever it forgot, which is how link ownership went
  // missing. This is the one place the field list is repeated, and it
  // sits next to the declarations so an added field is hard to miss.
  with(update: Partial<NonNullable<ConstructorParameters<typeof FileStat>[0]>>): FileStat {
    return new FileStat({
      name: this.name,
      size: this.size,
      modified: this.modified,
      fingerprint: this.fingerprint,
      revision: this.revision,
      type: this.type,
      content: this.content,
      mode: this.mode,
      uid: this.uid,
      gid: this.gid,
      atime: this.atime,
      ctime: this.ctime,
      birthtime: this.birthtime,
      dev: this.dev,
      nlink: this.nlink,
      blocks: this.blocks,
      extra: this.extra,
      ...update,
    })
  }
}

/**
 * A directory's listing as a backend answers it, when one fetch proves more
 * than the directory's own children.
 *
 * A backend's `readdir` answers a plain list of its children's stats, or this
 * when the fetch says more: a day of messages that also lists its `files/`
 * subdirectory, a board whose lists come with their cards. The dispatcher
 * keeps every listing it is handed, so entering a seeded directory costs no
 * second identical fetch.
 *
 * - `entries`: the listed directory's own children, each filled in as `stat`
 *   would fill it.
 * - `seeds`: descendant listings the same fetch proved, keyed by path relative
 *   to the listed directory (`files`, `2026-01-05/Report__17`).
 * - `partial`: the entries are a filtered or truncated view (a glob the
 *   backend narrowed, a fetch it did not finish), so they are kept as entries
 *   but not as the directory's listing. `seeds` stay full listings of the
 *   children it did report.
 * - `window`: the fetch was capped (the newest N messages, the last N days),
 *   so the entries are everything to show but prove nothing absent: a child
 *   that drops out of the window has not been deleted. Kept as listings that
 *   evict nothing.
 * - `version`: the version the listing was read at, for a backend that
 *   declares a `listingVersion`; a `fresh` mount checks it before serving the
 *   listing again.
 */
export class DirListing {
  readonly entries: readonly FileStat[]
  readonly seeds: ReadonlyMap<string, readonly FileStat[]>
  readonly partial: boolean
  readonly window: boolean
  readonly version: string | null

  constructor(init: {
    entries: readonly FileStat[]
    seeds?: ReadonlyMap<string, readonly FileStat[]>
    partial?: boolean
    window?: boolean
    version?: string | null
  }) {
    this.entries = init.entries
    this.seeds = init.seeds ?? new Map()
    this.partial = init.partial ?? false
    this.window = init.window ?? false
    this.version = init.version ?? null
    Object.freeze(this)
  }
}

export const FileChangeKind = Object.freeze({
  CREATE: 'create',
  UPDATE: 'update',
  DELETE: 'delete',
  MOVE: 'move',
  UNKNOWN: 'unknown',
} as const)

export type FileChangeKind = (typeof FileChangeKind)[keyof typeof FileChangeKind]

export class FileMetadata {
  readonly fingerprint: string | null
  readonly size: number | null
  readonly modified: string | null

  constructor(init: Partial<Pick<FileMetadata, 'fingerprint' | 'size' | 'modified'>> = {}) {
    this.fingerprint = init.fingerprint ?? null
    this.size = init.size ?? null
    this.modified = init.modified ?? null
    Object.freeze(this)
  }
}

export class FileEvent {
  readonly kind: FileChangeKind
  readonly path: PathSpec
  readonly timestamp: Date
  readonly previousPath: PathSpec | null
  readonly metadata: FileMetadata | null

  constructor(
    init: Pick<FileEvent, 'kind' | 'path' | 'timestamp'> &
      Partial<Pick<FileEvent, 'previousPath' | 'metadata'>>,
  ) {
    this.kind = init.kind
    this.path = init.path
    this.timestamp = init.timestamp
    this.previousPath = init.previousPath ?? null
    this.metadata = init.metadata ?? null
    Object.freeze(this)
  }
}

export class Delta {
  readonly changes: readonly FileEvent[]
  readonly checkpoint: string | null

  constructor(init: Pick<Delta, 'changes' | 'checkpoint'>) {
    this.changes = Object.freeze([...init.changes])
    this.checkpoint = init.checkpoint
    Object.freeze(this)
  }
}

export const OverflowPolicy = Object.freeze({
  COLLAPSE: 'collapse',
  DROP_OLDEST: 'drop_oldest',
  ERROR: 'error',
} as const)

export type OverflowPolicy = (typeof OverflowPolicy)[keyof typeof OverflowPolicy]

// How a mount's capacity relates to a df-style report. QUOTA: real
// total/used/available are known (a real filesystem, a provider that
// exposes a storage quota, or a mount's capacity). ELASTIC: no fixed size
// (object stores that grow without a quota). NA: no filesystem-capacity
// concept (message/table surfaces). UNKNOWN: bounded but not cheaply
// measurable / not reported yet.
// df renders real numbers for QUOTA and a literal `-` for the rest — never a
// fabricated total.
export const CapacityState = {
  QUOTA: 'quota',
  ELASTIC: 'elastic',
  NA: 'na',
  UNKNOWN: 'unknown',
} as const
export type CapacityState = (typeof CapacityState)[keyof typeof CapacityState]

// One mount's capacity for df. Byte counts are null/undefined unless the
// state is QUOTA.
export interface CapacityResult {
  state: CapacityState
  total?: number | null
  used?: number | null
  available?: number | null
  inodes?: number | null
  inodesUsed?: number | null
  inodesFree?: number | null
}

export type ReadStreamFn<Args extends unknown[] = [path: PathSpec]> = (
  ...args: Args
) => AsyncIterable<Uint8Array>

export type CopyFn<Args extends unknown[] = [src: PathSpec, target: PathSpec]> = (
  ...args: Args
) => Promise<void>

export type MoveFn<Args extends unknown[] = [src: PathSpec, target: PathSpec]> = (
  ...args: Args
) => Promise<void>

/** Native copy only asks for files or directories; backend ops supply their full arguments. */
// A directory the walk may not open lands in `unreadable` and the walk goes
// on; without it the refusal propagates.
export type FindFn<
  Args extends unknown[] = [src: PathSpec, options: { type: 'f' | 'd'; unreadable?: string[] }],
> = (...args: Args) => Promise<string[]>

export type ReaddirFn<Args extends unknown[] = [path: PathSpec]> = (
  ...args: Args
) => Promise<string[]>

export type StatFn<Args extends unknown[] = [path: PathSpec]> = (...args: Args) => Promise<FileStat>

/**
 * What proving a running command's `.` and `..` reads.
 *
 * The command tier reaches its backend past the dispatcher, so
 * `Mount.runCommand` binds the dispatcher's facts for it: `stat` is the dispatcher's
 * stat (throwing when nothing is there) and `follow` the namespace's link
 * resolution, null while it holds none. The kernel walk (`followPaths`)
 * rewrites an operand to its link's target before the handler runs;
 * `follow` is how that operand is still known for the one its dotted
 * spelling names. Mirrors Python's WalkProbe.
 */
export interface WalkProbe {
  readonly stat: StatFn
  readonly follow: ((path: string) => string) | null
}

export interface NativeCopy {
  copy: CopyFn
  find: FindFn
  dirCopy?: CopyFn
  /**
   * Lets the per-entry policy path (--update/--backup, which cannot use a
   * whole-tree dirCopy) still materialize directories that hold no files.
   */
  mkdir?: CopyFn<[path: PathSpec]>
}

export interface PrimitiveCopy {
  read: ReadStreamFn
  write: CopyFn<[target: PathSpec, data: Uint8Array | AsyncIterable<Uint8Array>]>
  mkdir: CopyFn<[path: PathSpec]>
  readdir: ReaddirFn
  /** A store-to-store copy between two mounts, tried before the bytes move;
   * EXDEV or ENOTSUP from it says the stores cannot. */
  copy?: CopyFn
}

export type CopyStrategy = NativeCopy | PrimitiveCopy

export interface NativeMove {
  rename: MoveFn
}

export interface PrimitiveMove {
  read: ReadStreamFn
  write: MoveFn<[target: PathSpec, data: Uint8Array | AsyncIterable<Uint8Array>]>
  mkdir: MoveFn<[path: PathSpec]>
  readdir: ReaddirFn
  unlink: MoveFn<[path: PathSpec]>
  rmdir: MoveFn<[path: PathSpec]>
  /** Throws when the source's mount cannot condition its delete. */
  checkUnlink?: (path: PathSpec) => void
  copy?: CopyFn
}

export type MoveStrategy = NativeMove | PrimitiveMove

/** A resource query and backend-specific arguments, validated by the backend. */
export interface SearchQuery {
  readonly query: string
  readonly options?: Readonly<Record<string, JsonValue>>
}

// What the kernel walk answers for a path it cannot resolve at all: the
// empty name (POSIX never resolves a null pathname), a symlink loop, or a
// slash after a name that leads to no directory (`/dev/stdin/` on a file).
// Mirrors Python's WalkErrno.
export type WalkErrno = 'ENOENT' | 'ELOOP' | 'ENOTDIR'

export class PathSpec {
  readonly virtual: string
  readonly directory: string
  readonly vfsPath: string
  readonly pattern: string | null
  readonly resolved: boolean
  // The word's spelling: as typed for relative words, the absolute path
  // for everything else (defaults to `virtual`).
  readonly rawPath: string
  // Absolute spelling before dot normalization; excluded from identity.
  readonly dotted: string | null
  // What the kernel walk already answered for an operand it cannot
  // resolve at all, known before the command runs: ENOENT for the empty
  // name, whose `virtual` reads as the working directory, and ELOOP for
  // one a symlink loop stands in, which `followPaths` leaves unrewritten.
  // Every op that reaches it refuses (`walkRefusal`), so each command
  // words the refusal as its own. Mirrors Python's PathSpec.walk_error.
  readonly walkError: WalkErrno | null

  constructor(
    init: Pick<PathSpec, 'virtual' | 'directory' | 'vfsPath'> &
      Partial<Pick<PathSpec, 'pattern' | 'resolved' | 'rawPath' | 'dotted' | 'walkError'>>,
  ) {
    this.virtual = init.virtual
    this.directory = init.directory
    this.vfsPath = init.vfsPath
    this.pattern = init.pattern ?? null
    this.resolved = init.resolved ?? true
    this.rawPath = init.rawPath ?? init.virtual
    this.dotted = init.dotted ?? null
    this.walkError = init.walkError ?? null
    Object.freeze(this)
  }

  // Mount-relative path with a leading slash. Pure formatting of
  // `vfsPath` ('' -> '/', 'sub/x' -> '/sub/x'); used for
  // byte-accounting keys and path arithmetic in slash-framed
  // mount-relative space.
  get mountPath(): string {
    return `/${this.vfsPath}`
  }

  get dir(): PathSpec {
    // The directory's vfsPath is its virtual form with this path's
    // mount prefix removed; the prefix length is recovered from the
    // (virtual, vfsPath) pair. Idempotent for specs that are already
    // directories.
    const cut = rstripSlash(this.virtual).length - this.vfsPath.length
    return new PathSpec({
      virtual: this.directory,
      directory: this.directory,
      vfsPath: stripSlash(this.directory.slice(cut)),
      pattern: this.pattern,
      resolved: false,
    })
  }

  child(name: string): string {
    return `${rstripSlash(this.virtual)}/${name}`
  }

  /** Join components for workspace dispatch, preserving the unproven walk. */
  join(...parts: string[]): PathSpec {
    let word = ''
    for (const part of parts) word = part.startsWith('/') ? part : word ? `${word}/${part}` : part
    const path = PathSpec.fromStrPath(word || '.', undefined, this)
    return new PathSpec({
      virtual: path.virtual,
      directory: path.directory,
      vfsPath: path.vfsPath,
      rawPath: path.dotted ?? path.virtual,
      dotted: path.dotted,
      walkError: path.walkError,
    })
  }

  /** Lexical parent with its spelled ancestors, for workspace dispatch. */
  get parent(): PathSpec {
    const spelled = rstripSlash(this.dotted ?? this.virtual)
    return PathSpec.fromStrPath(spelled.slice(0, spelled.lastIndexOf('/')) || '/', undefined, '/')
  }

  /**
   * Wrap a resolved path, or resolve a supplied spelling against cwd.
   * Existing specs retain their metadata; vfsPath can override the backend key.
   * Supply cwd for relative strings, dotted walks and inherited walk errors;
   * omit it for an already resolved virtual path.
   */
  static fromStrPath(path: string | PathSpec, vfsPath?: string, cwd?: string | PathSpec): PathSpec {
    if (path instanceof PathSpec) {
      return vfsPath === undefined
        ? path
        : new PathSpec({
            virtual: path.virtual,
            directory: path.directory,
            vfsPath,
            rawPath: path.rawPath,
            pattern: path.pattern,
            resolved: path.resolved,
            dotted: path.dotted,
            walkError: path.walkError,
          })
    }
    const base = cwd instanceof PathSpec ? (cwd.dotted ?? cwd.virtual) : cwd
    const virtual = base === undefined ? path : resolvePath(path, base)
    let dotted: string | null = null
    let walkError: WalkErrno | null = null
    if (base !== undefined) {
      dotted =
        cwd instanceof PathSpec && cwd.dotted !== null
          ? dottedSpelling(path.startsWith('/') ? path : `${base}/${path}`)
          : dottedSpelling(path, base)
      if (path === '') walkError = 'ENOENT'
      else if (cwd instanceof PathSpec && !path.startsWith('/')) walkError = cwd.walkError
    }
    return new PathSpec({
      virtual,
      directory: virtual.slice(0, virtual.lastIndexOf('/') + 1) || '/',
      vfsPath: vfsPath ?? stripSlash(virtual),
      rawPath: path,
      dotted,
      walkError,
    })
  }
}

// Shell-text form of an argv word. Text words pass through; paths render
// as spelled (`rawPath`). Use wherever a word re-enters string space (env
// values, function args, the argv text view). Mount I/O keeps using
// `virtual`.
export function wordText(word: string | PathSpec): string {
  return word instanceof PathSpec ? word.rawPath : word
}

/** A JSON object received from a service, before its fields are checked. */
export type JsonObject = Record<string, unknown>

/** An optional byte range requested by a file read. */
export interface ReadRange {
  offset?: number
  size?: number
}

/** One regular file answered by a batch read. Mirrors Python's FileRead. */
export interface FileRead {
  readonly path: PathSpec
  /** The requested lines, or the complete file by default. */
  readonly data: Uint8Array
  /** Metadata for the complete file. */
  readonly stat?: FileStat
}

export const SearchSyntax = Object.freeze({
  RIPGREP: 'ripgrep', // rg regex
  RIPGREP_FIXED: 'ripgrep-fixed', // rg -F
  GREP_BASIC: 'grep-basic', // grep or grep -G
  GREP_EXTENDED: 'grep-extended', // grep -E
  GREP_FIXED: 'grep-fixed', // grep -F
} as const)
export type SearchSyntax = (typeof SearchSyntax)[keyof typeof SearchSyntax]

export const SearchMode = Object.freeze({
  INSENSITIVE: 'insensitive', // Ignore case after resolving -i and smart case.
  WORD: 'word', // Match whole words.
  LINE: 'line', // Match a whole record.
  MULTILINE: 'multiline', // Allow matches across records.
  DOTALL: 'dotall', // Let dot match newlines in multiline mode.
  BYTES: 'bytes', // Use byte-oriented matching rules.
  CRLF: 'crlf', // Recognize CRLF record boundaries.
  NUL_RECORDS: 'nul-records', // Separate records with NUL.
  TEXT: 'text', // Search binary input as text.
  BINARY: 'binary', // Apply rg's explicit --binary policy.
  SKIP_BINARY: 'skip-binary', // Apply grep's binary-without-match policy.
  NO_BOM: 'no-bom', // Disable rg's automatic BOM handling.
} as const)
export type SearchMode = (typeof SearchMode)[keyof typeof SearchMode]

/**
 * What to search for and which files are eligible.
 *
 * Matching rules, literal hints and file filters belong here. The mount
 * chooses how to find candidates. Always keep ignore files and repository
 * markers. Mirage verifies each candidate.
 */
export interface FileSearchQuery {
  /**
   * Match any literal. With no literals, use the original patterns or
   * decline; an empty answer then reads the files, as a decline does.
   */
  readonly texts: readonly string[]
  readonly wholeWord: boolean
  readonly ignoreCase: boolean
  /** False lets the mount skip this file. Pass a path relative to the search scope. */
  readonly shouldSearchFile: (key: string) => boolean
  /** False lets the mount skip this entire subtree. Pass a path relative to the search scope. */
  readonly shouldEnterDirectory: (key: string) => boolean
  /** Largest eligible regular file in bytes. Omit for no size limit. */
  readonly maxFilesize?: number
  /** Original arguments in order after shell expansion. Any alternative can match. */
  readonly patterns?: readonly string[] | null

  /** Effective command matcher. null when the original patterns are withheld. */
  readonly syntax?: SearchSyntax | null

  /** Sorted, distinct non-default settings. [] means defaults. null means withheld. */
  readonly modes?: readonly SearchMode[] | null
}

function validOriginals(q: Partial<FileSearchQuery>): boolean {
  if (q.patterns == null && q.syntax == null && q.modes == null) return true
  if (!Array.isArray(q.patterns) || q.patterns.length === 0) return false
  // Iteration visits holes in arrays supplied by JavaScript callers.
  for (const pattern of q.patterns) {
    if (typeof pattern !== 'string') return false
  }
  if (q.syntax == null || !Object.values(SearchSyntax).includes(q.syntax)) return false
  if (!Array.isArray(q.modes)) return false
  let previous = ''
  const modes: readonly SearchMode[] = q.modes
  for (const mode of modes) {
    if (!Object.values(SearchMode).includes(mode) || mode <= previous) return false
    previous = mode
  }
  return true
}

/** Validate the query before direct dispatch reaches the mount. */
export function fileSearchQueryArg(value: unknown): FileSearchQuery {
  if (value !== null && typeof value === 'object') {
    const q = value as Partial<FileSearchQuery>
    if (
      Array.isArray(q.texts) &&
      typeof q.wholeWord === 'boolean' &&
      typeof q.ignoreCase === 'boolean' &&
      validOriginals(q) &&
      typeof q.shouldSearchFile === 'function' &&
      typeof q.shouldEnterDirectory === 'function' &&
      (q.maxFilesize === undefined || typeof q.maxFilesize === 'number')
    ) {
      for (const text of q.texts) {
        if (typeof text !== 'string') throw new TypeError('search_files() needs a FileSearchQuery')
      }
      return q as FileSearchQuery
    }
  }
  throw new TypeError('search_files() needs a FileSearchQuery')
}

/** A candidate file, or a parent directory with stat only. Mirrors Python's FileEntry. */
export interface FileEntry {
  readonly path: PathSpec
  /** Metadata as the file's stat would return it. */
  readonly stat?: FileStat
  /** Complete stored bytes, including empty files. */
  readonly content?: Uint8Array
}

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

import type { NetworkSetting } from '../../io/network.ts'
import type { MountSyncInput } from '../../machine/sync/types.ts'
import type { ProcessPermissions } from '../../execution/process/config.ts'
import type { JsonObject, JsonValue, MountMode } from '../../types.ts'
import type { RAMVFSState } from '../../vfs/ram/ram.ts'
import type { VFSStateBase } from '../../vfs/types.ts'
import type { CodeMode } from '../../runtime/types.ts'
import type { NodeFields } from '../mount/namespace/store.ts'
import type { RecordFields } from '../record/types.ts'
import type { VarFields } from '../session/session.ts'
import type { IndexConfigSnapshot } from './config.ts'

export type VFSState = RAMVFSState | (VFSStateBase & Record<string, unknown>)

export interface MountSnapshot {
  index: number
  prefix: string
  mode: string
  read: string
  ttl: number
  write: string
  vfs_class: string
  // Absent from a v3 snapshot written before the key existed (the format
  // version did not move), as from a mount constructed in code.
  vfs_ref?: string | null
  sync?: MountSyncInput
  index_config?: IndexConfigSnapshot | null
  vfs_state: VFSState
  // Set on the scratch root: one the workspace added because no mount claims `/`, or restored.
  anchor?: true
  // The mount's own command limits, its "@all" walk_limit among them.
  command_limits?: Record<string, unknown>
}

export interface CacheEntrySnapshot {
  key: string
  data: Uint8Array
  fingerprint: string | null
  ttl: number | null
  cached_at: number
  size: number
}

interface CacheSnapshot {
  limit: number
  max_drain_bytes: number | null
  entries: CacheEntrySnapshot[]
}

export interface SessionSnapshot {
  session_id: string
  cwd: string
  env: Record<string, string>
  created_at?: number
  mount_modes?: Record<string, MountMode>
}

export interface JobSnapshot {
  process?: string | null
  id: number
  command: string
  cwd: string
  signal: number | null
  stdout: Uint8Array
  stderr: Uint8Array
  exit_code: number
  created_at: number
  ended_at: number | null
  session_id: string
  line?: string | null
  group?: number | null
}

/**
 * One snapshot-time fingerprint entry per recorded read on a
 * snapshot-capable mount. Carries the backend's identifier(s) for the
 * bytes the agent actually saw, populated at read time from the GET
 * response. At least one of `fingerprint` and `revision` is non-null.
 */
// A namespace node exactly as its store holds it (`metaToFields`), the
// field set Python's `NodeMeta.to_fields` writes into a snapshot too.
export type NodeMetaSnapshot = NodeFields

export interface FingerprintEntrySnapshot {
  path: string
  mount_prefix: string
  fingerprint?: string | null
  revision?: string | null
}

export interface CLISnapshot {
  name: string
  code_mode?: boolean
  mcp_enabled?: boolean
  shell_enabled?: boolean
  alias?: string
  command_tree?: boolean
  mcp_only?: boolean
  spec: string
  config: Record<string, unknown> | null
  /**
   * The embedded program, present only for a script install: its spec
   * is synthesized from a yaml `script:` and so resolves under no
   * registry name, leaving nothing for `load` to look up.
   */
  script?: {
    source: string
    language: string
    module: boolean
  }
  program?: string
  machine?: string
  runtime?: string | null
  /** The tool list an MCP install was built from, so a load rebuilds it without the server. */
  mcp?: {
    server?: string
    title: string
    tools: {
      name: string
      description: string
      input_schema: Record<string, JsonValue>
      annotations: Record<string, JsonValue>
      definition?: Record<string, JsonValue>
    }[]
    resources?: boolean
    prompts?: boolean
  }
  graphql?: string
  /** The operations an OpenAPI install was built from, so a load rebuilds it without the spec. */
  openapi?: {
    title: string
    operations: {
      name: string
      operation_id: string | null
      description: string
      method: string
      path: string
      input_schema: Record<string, JsonValue>
      output_schema?: Record<string, JsonValue>
      bindings: [string, string, string, string | null, boolean, (string | null)?][]
      body: string | null
    }[]
  }
  /** The text of the file a functions install was built from, so a load rebuilds it without the file. */
  functions?: string
}

export interface WorkspaceStateDict {
  io?: { buffer_bytes: number }
  version: number
  mirage_version: string
  /** The workspace's default write policy, which a mount added later takes. */
  write: string
  // Undefined when the state came from an older commit meta that
  // predates the pointer; the live default is kept in that case.
  default_session_id: string | undefined
  sessions: SessionSnapshot[]
  mounts: MountSnapshot[]
  cache: CacheSnapshot
  history: JsonObject[]
  jobs: JobSnapshot[]
  /** The finished lines, as their store keeps them. */
  lines?: RecordFields[]
  /** The finished processes, as their store keeps them. */
  process_records?: RecordFields[]
  /**
   * Per-path fingerprint/revision pairs captured at snapshot time.
   * Optional for backwards compatibility with v1 snapshots that
   * predate drift detection.
   */
  fingerprints?: FingerprintEntrySnapshot[]
  /**
   * Mount prefixes whose VFS opts out of snapshot replay
   * (e.g. Gmail, Slack). Replay logs a warning naming these.
   */
  live_only_mounts?: string[]
  /**
   * Namespace node table: path -> per-path metadata (symlink target and
   * attribute overlay). Only non-null fields are serialized. Optional for
   * backwards compatibility with snapshots that predate the table.
   */
  nodes?: Record<string, NodeMetaSnapshot>
  /**
   * Installed CLIs (name, spec registry key, config with schema-declared
   * secrets redacted). Optional for snapshots that predate the registry.
   */
  tools?: CLISnapshot[]
  /**
   * The workspace env template (`varsToFields` shape): the vars a
   * created session starts from, constructor state a rebuilt workspace
   * is never given. Managed entries carry pointers, never values.
   * Optional for snapshots that predate the env plane.
   */
  env?: VarFields
  /**
   * The profile table (`profileToDict` documents), its default profile's
   * name and the workspace's command limits, which a load builds the
   * workspace under. Optional for snapshots that predate them.
   */
  profiles?: Record<string, Record<string, unknown>>
  profile?: string | null
  /** The workspace's processes block, as stated; null when it states none. */
  processes?: Partial<ProcessPermissions> | null
  command_limits?: Record<string, unknown>
  /** The workspace's max_memory in bytes, null for no cap. */
  max_memory?: number | null
  /** The workspace's max_env in bytes, null for no cap. */
  max_env?: number | null
  max_body_bytes?: number
  /** The workspace's network setting, as written. */
  network?: NetworkSetting
  /** The workspace's system_time, as written; null for the host's time. */
  system_time?: string | null
  /** Whose code mode a program's functions answer as. */
  code_mode?: CodeMode
}

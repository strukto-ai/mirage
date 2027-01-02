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

import { loadWorkspaceConfig, type WorkspaceConfig } from '@struktoai/mirage-core/config'
import { managedConfigError } from '@struktoai/mirage-core/resources/refs'
import { validateDocument } from '@struktoai/mirage-core/rs/document'
import { parseSystemTime } from '@struktoai/mirage-core/utils/clock'
import type { JsonValue, MountBackend } from '@struktoai/mirage-core/types'
import * as z from '@struktoai/mirage-core/zod'

export interface MountSummary {
  prefix: string
  vfs: string
  mode: string
  description: string
  backend: MountBackend
  mountpoint: string | null
}

/** Running while the server holds it in memory; stopped while only its config and state are kept. */
type WorkspaceStatus = 'running' | 'stopped'

/** An instant as the API reports every time: RFC 3339 in UTC to the millisecond, from `msToRfc3339`. */
export type Instant = string

export interface HealthResponse {
  status: string
  workspaces: number
  uptime_ms: number
}

export interface SnapshotWorkspaceResponse {
  id: string
  key: string
  size: number
}

export interface WorkspaceBrief {
  id: string
  status: WorkspaceStatus
  created_at: Instant
}

export interface WorkspaceList {
  items: WorkspaceBrief[]
}

export interface SessionSummary {
  session_id: string
  cwd: string
}

export interface WorkspaceInternals {
  cache_bytes: number | null
  cache_entries: number | null
  history_length: number
  in_flight_jobs: number
}

export interface StopWorkspaceResponse {
  id: string
  stopped_at: Instant
}

export interface WorkspaceDetail {
  id: string
  status: WorkspaceStatus
  created_at: Instant
  system_time: string | null
  sessions: SessionSummary[]
  mounts: MountSummary[]
  internals: WorkspaceInternals | null
}

const managedConfig = z.record(z.string(), z.unknown()).superRefine((value, ctx) => {
  const message = managedConfigError(value)
  if (message) ctx.addIssue({ code: 'custom', message })
})

/** A workspace to create: from `config`, or from the saved `template` of that name, never both. */
export const CreateWorkspaceRequest = z.strictObject({
  config: managedConfig.nullish(),
  template: z.string().nullish(),
  id: z.string().nullish(),
})

export type CreateWorkspaceRequest = z.infer<typeof CreateWorkspaceRequest>

/**
 * A workspace config checked as a create checks one, taken as written: the
 * caller's CLI expanded its `${VAR}` in the caller's env, and the server's
 * env is not a tenant's to read. A field the schema refuses throws a
 * `ZodError` placed from the config's root, the declared fields first and
 * then the first unknown key; any other refusal throws an Error naming what
 * is wrong. Mirrors Python's `check_config`.
 */
export function checkConfig(config: unknown): WorkspaceConfig {
  const shape = z.looseObject({
    mounts: z.record(z.string(), z.unknown()),
    system_time: z
      .string()
      .nullable()
      .optional()
      .superRefine((value, ctx) => {
        if (value === undefined || value === null) return
        try {
          parseSystemTime(value)
        } catch (error) {
          if (!(error instanceof Error)) throw error
          ctx.addIssue({ code: 'custom', message: error.message })
        }
      }),
    profile: z.string().nullable().optional(),
    default_session_id: z.string().nullable().optional(),
    workspace_id: z.string().nullable().optional(),
  })
  const refusal = managedConfigError(config)
  if (refusal) throw new Error(refusal)
  const fields = shape.parse(config)
  for (const [key, value] of Object.entries(fields)) {
    try {
      validateDocument('config', { [key]: value }, 'config')
    } catch (error) {
      if (!(error instanceof Error)) throw error
      throw new z.ZodError([
        { code: 'unrecognized_keys', keys: [key], path: [], message: error.message },
      ])
    }
  }
  const cfg = loadWorkspaceConfig(fields, null)
  for (const [name, entry] of Object.entries(cfg.machines ?? {})) {
    if (Object.hasOwn(entry, 'initModule')) {
      throw new Error(
        `machine '${name}': init_module is only allowed in operator-owned configuration`,
      )
    }
  }
  return cfg
}

/** A template to save: its name, an optional description and a whole workspace config. */
export const CreateTemplateRequest = z.strictObject({
  name: z.string(),
  description: z.string().nullish(),
  config: managedConfig,
})

export type CreateTemplateRequest = z.infer<typeof CreateTemplateRequest>

export interface TemplateResponse {
  name: string
  description: string | null
  config: Record<string, JsonValue>
}

export interface TemplateList {
  items: TemplateResponse[]
}

export interface CancelLinesResponse {
  canceled: number
}

export interface KillJobsResponse {
  killed: number
}

/** Live registrations. The workspace checks each block against its installed machines. */
export const AddToolsRequest = z.strictObject({
  tools: z
    .record(
      z.string(),
      z.looseObject({
        source: z.union([z.record(z.string(), z.unknown()), z.enum(['mcp', 'openapi', 'graphql'])]),
      }),
    )
    .refine((tools) => Object.keys(tools).length > 0),
})

const managedOverride = managedConfig.nullish()

/** A clone of a workspace: its new id, and an override of the source's config. */
export const CloneWorkspaceRequest = z.strictObject({
  id: z.string().nullish(),
  override: managedOverride,
})

export type CloneWorkspaceRequest = z.infer<typeof CloneWorkspaceRequest>

export const SnapshotWorkspaceRequest = z.object({ key: z.string() }).strict()

/** A snapshot to load: a key in the snapshot store or an upload, its id and an override. */
export const LoadWorkspaceRequest = z.strictObject({
  key: z.string().nullish(),
  id: z.string().nullish(),
  override: managedOverride,
})

export type LoadWorkspaceRequest = z.infer<typeof LoadWorkspaceRequest>

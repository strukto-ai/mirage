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

import * as z from 'zod'
import { CODE_MODE } from '../../runtime/constants.ts'
import type { CodeMode } from '../../runtime/types.ts'
import type { JsonValue } from '../../types.ts'
import { isPlainObject } from '../../utils/records.ts'

const limitValue = z.number().int().positive()

/** Per-program tool budgets. The SDK uses camelCase, the wire and snapshots use snake_case. */
export class CodeModeLimits {
  readonly maxConcurrentCalls: number
  readonly maxCalls: number
  readonly maxRequestBytes: number
  readonly maxResponseBytes: number
  readonly maxTotalRequestBytes: number
  readonly maxTotalResponseBytes: number

  private static readonly schema = z.strictObject({
    maxConcurrentCalls: limitValue.default(32),
    maxCalls: limitValue.default(256),
    maxRequestBytes: limitValue.default(1024 ** 2),
    maxResponseBytes: limitValue.default(1024 ** 2),
    maxTotalRequestBytes: limitValue.default(8 * 1024 ** 2),
    maxTotalResponseBytes: limitValue.default(8 * 1024 ** 2),
  })

  constructor(input: Partial<CodeModeLimits> = {}) {
    const limits = CodeModeLimits.schema.parse(input)
    this.maxConcurrentCalls = limits.maxConcurrentCalls
    this.maxCalls = limits.maxCalls
    this.maxRequestBytes = limits.maxRequestBytes
    this.maxResponseBytes = limits.maxResponseBytes
    this.maxTotalRequestBytes = limits.maxTotalRequestBytes
    this.maxTotalResponseBytes = limits.maxTotalResponseBytes
    Object.freeze(this)
  }

  static readonly keys = Object.freeze({
    max_concurrent_calls: 'maxConcurrentCalls',
    max_calls: 'maxCalls',
    max_request_bytes: 'maxRequestBytes',
    max_response_bytes: 'maxResponseBytes',
    max_total_request_bytes: 'maxTotalRequestBytes',
    max_total_response_bytes: 'maxTotalResponseBytes',
  } as const)

  static fromConfig(raw: unknown): CodeModeLimits {
    if (raw === undefined || raw === null) return new CodeModeLimits()
    if (!isPlainObject(raw)) throw new Error('code_mode_limits must be a mapping')
    const options: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(raw)) {
      if (!Object.hasOwn(this.keys, key)) throw new Error(`unknown code_mode_limits key: ${key}`)
      options[this.keys[key as keyof typeof this.keys]] = value
    }
    return new CodeModeLimits(options)
  }

  static toConfig(limits: CodeModeLimits): Record<string, number> {
    return Object.fromEntries(Object.entries(this.keys).map(([key, name]) => [key, limits[name]]))
  }
}

type CodeModeLimitsPatch = { [K in keyof CodeModeLimits]?: number | null }

export interface SettingsUpdate {
  codeMode?: CodeMode | null
  codeModeLimits?: CodeModeLimitsPatch | null
}

export const WorkspaceSettingsPatch = z.strictObject({
  code_mode: z.enum(['codex', 'claude_code']).nullish(),
  code_mode_limits: z
    .partialRecord(z.enum(Object.keys(CodeModeLimits.keys)), limitValue.nullable())
    .nullish(),
})

/** A projection of the workspace that never includes credentials. */
export class WorkspaceSettings {
  readonly codeMode: CodeMode
  readonly codeModeLimits: CodeModeLimits

  constructor(codeMode: CodeMode = CODE_MODE, limits: Partial<CodeModeLimits> = {}) {
    if (!['codex', 'claude_code'].includes(codeMode)) {
      throw new Error("code_mode must be 'codex' or 'claude_code'")
    }
    this.codeMode = codeMode
    this.codeModeLimits = limits instanceof CodeModeLimits ? limits : new CodeModeLimits(limits)
    Object.freeze(this)
  }

  static fromConfig(config: Record<string, unknown>): WorkspaceSettings {
    return new WorkspaceSettings(
      (config.code_mode ?? CODE_MODE) as CodeMode,
      CodeModeLimits.fromConfig(config.code_mode_limits),
    )
  }

  static toConfig(settings: WorkspaceSettings) {
    return {
      code_mode: settings.codeMode,
      code_mode_limits: CodeModeLimits.toConfig(settings.codeModeLimits),
    }
  }

  static apply(config: Record<string, JsonValue>, patch: z.infer<typeof WorkspaceSettingsPatch>) {
    const merged = { ...config }
    if (patch.code_mode === null) delete merged.code_mode
    else if (patch.code_mode !== undefined) merged.code_mode = patch.code_mode
    if (patch.code_mode_limits === null) delete merged.code_mode_limits
    else if (patch.code_mode_limits !== undefined) {
      const limits = { ...(isPlainObject(config.code_mode_limits) ? config.code_mode_limits : {}) }
      for (const [name, value] of Object.entries(patch.code_mode_limits)) {
        if (value === null) Reflect.deleteProperty(limits, name)
        else if (value !== undefined) limits[name] = value
      }
      if (Object.keys(limits).length === 0) delete merged.code_mode_limits
      else merged.code_mode_limits = limits
    }
    return merged
  }

  static update(current: WorkspaceSettings, patch: SettingsUpdate): WorkspaceSettings {
    if (
      (!(patch instanceof WorkspaceSettings) && !isPlainObject(patch as unknown)) ||
      Object.keys(patch).some((key) => key !== 'codeMode' && key !== 'codeModeLimits')
    ) {
      throw new Error('expected codeMode or codeModeLimits')
    }
    const { codeMode, codeModeLimits } = patch
    let limits = current.codeModeLimits
    if (codeModeLimits === null) limits = new CodeModeLimits()
    else if (codeModeLimits !== undefined) {
      if (!(codeModeLimits instanceof CodeModeLimits) && !isPlainObject(codeModeLimits)) {
        throw new Error('codeModeLimits must be a mapping')
      }
      const values: Record<string, unknown> = Object.fromEntries(Object.entries(limits))
      for (const [key, value] of Object.entries(codeModeLimits)) {
        if (!Object.hasOwn(limits, key)) throw new Error(`unknown codeModeLimits key: ${key}`)
        values[key] = value ?? undefined
      }
      limits = new CodeModeLimits(values)
    }
    return new WorkspaceSettings(
      codeMode === null ? CODE_MODE : (codeMode ?? current.codeMode),
      limits,
    )
  }
}

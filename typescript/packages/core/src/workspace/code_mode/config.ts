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

  private static readonly keys = Object.freeze({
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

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

import { FunctionError } from '../../runtime/errors.ts'
import type { CodeControl, FunctionCall } from '../../runtime/types.ts'
import type { JsonValue } from '../../types.ts'
import type { CodeModeLimits } from './config.ts'

const ENC = new TextEncoder()

/** Account for accepted calls and returned UTF-8 JSON in one program. */
export class ProgramBudget {
  private calls = 0
  private requests = 0
  private responses = 0
  private readonly reported = new Set<string>()

  constructor(
    private readonly limits: CodeModeLimits,
    private readonly control?: CodeControl,
  ) {}

  private fail(name: string, code: string, limit: number, actual: number, action: string): never {
    const message = `${name}: ${code} (${String(actual)} > ${String(limit)}). ${action}`
    if (this.control && !this.reported.has(code)) {
      this.reported.add(code)
      this.control('limit', message)
    }
    throw new FunctionError(name, message)
  }

  admit(name: string, size: number, pending: number): void {
    const limits = this.limits
    if (size > limits.maxRequestBytes)
      this.fail(
        name,
        'REQUEST_BYTES_EXCEEDED',
        limits.maxRequestBytes,
        size,
        'Call never started. Reduce the request size.',
      )
    if (pending >= limits.maxConcurrentCalls)
      this.fail(
        name,
        'CONCURRENT_CALLS_EXCEEDED',
        limits.maxConcurrentCalls,
        pending + 1,
        'Call never started. Wait for outstanding calls before retrying it.',
      )
    if (this.calls >= limits.maxCalls)
      this.fail(
        name,
        'TOTAL_CALLS_EXCEEDED',
        limits.maxCalls,
        this.calls + 1,
        'Call never started. Continue remaining work in a new execution.',
      )
    if (this.requests + size > limits.maxTotalRequestBytes)
      this.fail(
        name,
        'TOTAL_REQUEST_BYTES_EXCEEDED',
        limits.maxTotalRequestBytes,
        this.requests + size,
        'Call never started. Reduce the request or continue in a new execution.',
      )
    this.calls++
    this.requests += size
  }

  async invoke(
    name: string,
    call: FunctionCall,
    given: Readonly<Record<string, JsonValue>>,
    signal: AbortSignal,
  ): Promise<JsonValue> {
    let value: JsonValue
    try {
      value = await call(given, signal)
    } catch (error) {
      if (error instanceof FunctionError)
        this.reply(name, ENC.encode(JSON.stringify(error.message)).length)
      throw error
    }
    this.reply(name, ENC.encode(JSON.stringify(value)).length)
    return value
  }

  reply(name: string, size: number): void {
    const limits = this.limits
    const caution = 'Call ran but its response was withheld. Verify writes before retrying.'
    if (size > limits.maxResponseBytes)
      this.fail(name, 'RESPONSE_BYTES_EXCEEDED', limits.maxResponseBytes, size, caution)
    if (this.responses + size > limits.maxTotalResponseBytes)
      this.fail(
        name,
        'TOTAL_RESPONSE_BYTES_EXCEEDED',
        limits.maxTotalResponseBytes,
        this.responses + size,
        caution,
      )
    this.responses += size
  }
}

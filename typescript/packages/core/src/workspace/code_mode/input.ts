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

import { isRecord } from '../../utils/records.ts'

export interface CodeSource {
  code: string
  yieldTimeMs: number | undefined
  maxOutputTokens: number | undefined
}

export function checkedNumber(key: string, value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${key} must be a nonnegative safe integer`)
  }
  return value
}

/** Read the optional first-line directive on a Codex JavaScript module. */
export function parseSource(
  code: string,
  rawJs: boolean,
  yieldTimeMs?: number,
  maxOutputTokens?: number,
): CodeSource {
  const newline = code.indexOf('\n')
  const first = code.slice(0, newline === -1 ? code.length : newline).trimStart()
  if (rawJs && first.startsWith('// @exec:')) {
    let options: unknown
    try {
      options = JSON.parse(first.slice('// @exec:'.length))
    } catch (error) {
      throw new Error('invalid @exec JSON', { cause: error })
    }
    if (
      !isRecord(options) ||
      Object.keys(options).some((key) => key !== 'yield_time_ms' && key !== 'max_output_tokens')
    ) {
      throw new Error('expected @exec options yield_time_ms or max_output_tokens')
    }
    if (newline < 0 || !code.slice(newline + 1).trim())
      throw new Error('expected JavaScript after @exec')
    for (const [key, value] of Object.entries(options)) {
      if (key === 'yield_time_ms') {
        const requested = checkedNumber(key, value)
        yieldTimeMs =
          yieldTimeMs === undefined
            ? requested
            : Math.min(requested, checkedNumber(key, yieldTimeMs))
      } else if (key === 'max_output_tokens' && maxOutputTokens === undefined)
        maxOutputTokens = checkedNumber(key, value)
      else throw new Error(`duplicate ${key}`)
    }
    code = code.slice(newline + 1)
  }
  return {
    code,
    yieldTimeMs:
      yieldTimeMs === undefined ? undefined : checkedNumber('yield_time_ms', yieldTimeMs),
    maxOutputTokens:
      maxOutputTokens === undefined
        ? undefined
        : checkedNumber('max_output_tokens', maxOutputTokens),
  }
}

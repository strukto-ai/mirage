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

import type { JsonValue } from './types.ts'

export function isObject(v: JsonValue | undefined): v is Record<string, JsonValue> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/** `v`, or an empty object when it is anything else. */
export function obj(v: JsonValue | undefined): Record<string, JsonValue> {
  return isObject(v) ? v : {}
}

/** `v`, or an empty list when it is anything else. */
export function arr(v: JsonValue | undefined): JsonValue[] {
  return Array.isArray(v) ? v : []
}

export function str(v: JsonValue | undefined, fallback = ''): string {
  return typeof v === 'string' ? v : fallback
}

export function num(v: JsonValue | undefined, fallback = 0): number {
  return typeof v === 'number' ? v : fallback
}

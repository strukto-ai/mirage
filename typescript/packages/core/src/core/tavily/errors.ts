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

import { ApiError } from '../api/errors.ts'
import type { JsonValue } from '../../types.ts'

/** A call the Tavily API refused. */
export class TavilyAPIError extends ApiError {
  constructor(message: string, status: number) {
    super(message, status)
    this.name = 'TavilyAPIError'
  }
}

/** The keyless fair-use cap, with the envelope the API sends for it. */
export class TavilyKeylessLimit extends TavilyAPIError {
  constructor(
    message: string,
    status: number,
    readonly error: Record<string, JsonValue>,
  ) {
    super(message, status)
    this.name = 'TavilyKeylessLimit'
  }
}

/** A call Tavily never answered: it timed out or did not connect. */
export class TavilyUnanswered extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'TavilyUnanswered'
  }
}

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

import type { Auth } from '../auth/types.ts'
import { Argument } from '../commands/spec/types.ts'
import type { JsonValue } from '../types.ts'
import type { ToolOptions, ToolSource } from './types.ts'

/** Override execute for a host-defined command. Positional inputs are text. */
export abstract class Tool {
  readonly source: ToolSource | null = null
  readonly description: string = ''
  readonly arguments: readonly Argument[] = [new Argument('args', { nargs: '*' })]
  readonly write: boolean = true
  readonly #options: ToolOptions

  constructor(options: ToolOptions = {}) {
    this.#options = options
  }

  get options(): ToolOptions {
    return this.#options
  }

  get auth(): Auth | null {
    return this.#options.auth ?? null
  }

  execute(..._args: string[]): Promise<JsonValue> {
    return Promise.reject(new Error('Tool must implement execute'))
  }
}

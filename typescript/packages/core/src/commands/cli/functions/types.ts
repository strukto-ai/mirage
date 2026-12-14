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

import type { JsonValue } from '../../../types.ts'

/** One function a script file defines, as the command it becomes. */
export interface ScriptFunction {
  /** The function's name in the file. */
  readonly name: string
  /** Its docstring, less the `Args:` section. */
  readonly description: string
  /** The JSON schema of its keyword arguments, read from its signature. */
  readonly inputSchema: Readonly<Record<string, JsonValue>>
  /** It is an `async def`, so a call awaits it. */
  readonly awaits: boolean
}

/** What a CLI is built from: a script file and the functions it defines. */
export interface FunctionsSource {
  /** The file's text, a Python program. */
  readonly source: string
  /** Every public function at its top level, in the file's order. */
  readonly functions: readonly ScriptFunction[]
}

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

export interface ToolSource {
  cli?: string
  script?: string
  functions?: string
  mcp?: string | Record<string, unknown>
  /** A document of named operations, or the endpoint whose queries and mutations each become one. */
  graphql?: string
  openapi?: string | Record<string, unknown>
  program?: string
}

export interface ToolInterfaces {
  cli?: string | boolean
  code_mode?: boolean
  mcp?: boolean
}

export interface ToolOptions {
  auth?: Auth | null
  connection?: string
  interfaces?: ToolInterfaces
  machine?: string
  runtime?: string | null
  config?: Record<string, unknown>
}

export interface ToolSpec extends ToolOptions {
  source: ToolSource | 'mcp' | 'openapi' | 'graphql'
}

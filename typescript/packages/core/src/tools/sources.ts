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

import { Tool } from './base.ts'
import type { ToolOptions } from './types.ts'

/** A built-in or registered CLI. */
export class CLITool extends Tool {
  override readonly source: { cli: string }

  constructor(name: string, options: ToolOptions = {}) {
    super(options)
    this.source = { cli: name }
  }
}

/** An HTTP MCP server. Omit auth for public endpoints. */
export class MCPTool extends Tool {
  override readonly source: { mcp: string }

  constructor(url: string, options: ToolOptions = {}) {
    super(options)
    this.source = { mcp: url }
  }
}

/** An OpenAPI document. */
export class OpenAPITool extends Tool {
  override readonly source: { openapi: string }

  constructor(spec: string, options: ToolOptions = {}) {
    super(options)
    this.source = { openapi: spec }
  }
}

/** A GraphQL document of named operations, or an endpoint whose queries and mutations each become one. */
export class GraphQLTool extends Tool {
  override readonly source: { graphql: string }

  constructor(source: string, options: ToolOptions = {}) {
    super(options)
    this.source = { graphql: source }
  }
}

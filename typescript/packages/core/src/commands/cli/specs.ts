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

import type { CLI } from './types.ts'
import { CLI_ALIASES } from './constants.ts'
import { NAME as GRAPHQL_CLI } from './graphql/constants.ts'
import { NAME as MCP_CLI } from './mcp/constants.ts'
import { NAME as OPENAPI_CLI } from './openapi/constants.ts'
import { compareCodePoints } from '../../stdlib/str.ts'

// Named CLI trees the YAML `tools:` section resolves against
// (`source: {cli: slack}` looks up "slack" here). A CLI is
// a program a host adds to its terminal, so the host installs each by
// importing its `clis/` entry, and a bundle holds only the CLIs its host
// asked for. Node's entry points import every entry. Runtime packages
// add theirs through registerCliSpec from their entry point, and user
// programs do the same before the workspace loads.
const CLI_SPECS = new Map<string, CLI>()

/** Make a CLI resolvable by name from YAML; its root name is the key. */
export function registerCliSpec(spec: CLI): void {
  if (spec.spec.name === GRAPHQL_CLI)
    throw new Error("CLI spec 'graphql' is reserved for source.graphql")
  if (spec.spec.name === MCP_CLI) {
    throw new Error(`CLI spec '${MCP_CLI}' is reserved for MCP servers; build one with mcpCli`)
  }
  if (spec.spec.name === OPENAPI_CLI) {
    throw new Error(
      `CLI spec '${OPENAPI_CLI}' is reserved for OpenAPI specs; build one with openapiCli`,
    )
  }
  if (CLI_SPECS.has(spec.spec.name)) {
    throw new Error(`CLI spec '${spec.spec.name}' is already registered`)
  }
  CLI_SPECS.set(spec.spec.name, spec)
}

/** Remove a named CLI from the YAML lookup. */
export function unregisterCliSpec(name: string): void {
  if (!CLI_SPECS.has(name)) {
    throw new Error(`CLI spec '${name}' is not registered`)
  }
  CLI_SPECS.delete(name)
}

/** Every name `cliSpecFor` resolves: installed and registered. Generated CLIs need their source. */
export function knownCliNames(): string[] {
  return [...CLI_SPECS.keys()].sort(compareCodePoints)
}

/** The name the docs give the CLI that a `cli:` value resolves to. */
export function cliName(name: string): string {
  return CLI_SPECS.has(name) ? name : (CLI_ALIASES.get(name) ?? name)
}

/** Resolve a YAML `cli:` key to its registered tree, fail loud. */
export function cliSpecFor(name: string): CLI {
  if (name === GRAPHQL_CLI) throw new Error("cli 'graphql' needs a document in source.graphql")
  if (name === MCP_CLI) {
    throw new Error(`cli '${MCP_CLI}' is built from its server: await mcpCli(config)`)
  }
  if (name === OPENAPI_CLI) {
    throw new Error(`cli '${OPENAPI_CLI}' is built from its spec: await openapiCli(config)`)
  }
  const spec = CLI_SPECS.get(cliName(name))
  if (spec === undefined) {
    const known = [...CLI_SPECS.keys()].sort(compareCodePoints).join(', ') || 'none registered'
    // A host installs every built-in CLI by importing its `clis/` entry,
    // so a config naming one the host left out says which import it needs.
    const entries: Readonly<Record<string, string>> = {
      airtable: 'airtable',
      'ast-grep': 'ast_grep',
      discord: 'discord',
      gh: 'gh',
      git: 'git',
      gws: 'gws',
      hf: 'hf',
      himalaya: 'himalaya',
      hubspot: 'hubspot',
      linear: 'linear',
      ntn: 'ntn',
      office: 'office',
      officecli: 'office',
      pdfinfo: 'pdf',
      pdftotext: 'pdf',
      slack: 'slack',
      trello: 'trello',
      tvly: 'tvly',
    }
    const entry = entries[name]
    const hint =
      entry === undefined ? '' : `; import '@struktoai/mirage-core/clis/${entry}' to install it`
    throw new Error(`unknown cli '${name}'${hint} (known: ${known})`)
  }
  return spec
}

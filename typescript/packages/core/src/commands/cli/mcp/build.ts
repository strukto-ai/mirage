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

import type { Tool } from '@modelcontextprotocol/client'
import { MCPClient, refusal, timedOut } from '../../../core/mcp/client.ts'
import { MCPConfig, parseMCPConfig } from '../../../core/mcp/config.ts'
import { MAX_TOOLS } from '../../../core/mcp/constants.ts'
import type { MachineHandle } from '../../../machine/handle.ts'
import type { JsonValue } from '../../../types.ts'
import { CommandSpec } from '../../spec/types.ts'
import { commandClash, flagLeaf, flattened, inputsNote, jsonLeaf, takesFlags } from '../source.ts'
import { CLI, CLIHandler, type FlagInput } from '../types.ts'
import { toolReadOnly } from './annotations.ts'
import { callTool, causes } from './call.ts'
import { commandWord } from '../../../utils/naming.ts'
import { NAME } from './constants.ts'
import { MCPToolsError } from './errors.ts'
import { getPrompt, listPrompts, promptLeaves } from './prompts.ts'
import { listResources, readResource, resourceLeaves } from './resources.ts'
import type { MCPSource, MCPTool } from './types.ts'
import { type CommandFn } from '../../types.ts'

/**
 * Refuse a tool list no CLI can be made from: no tools and nothing else
 * (`others` says the server also serves resources or prompts, which make a
 * CLI without any tool), more than `MAX_TOOLS`, a name that reads as an
 * option, or two names that become the same subcommand.
 */
export function checkNames(tools: readonly MCPTool[], others = false): void {
  if (tools.length === 0 && !others) throw new MCPToolsError('the server lists no tools')
  if (tools.length > MAX_TOOLS) {
    throw new MCPToolsError(`the server lists more than ${String(MAX_TOOLS)} tools`)
  }
  const clash = commandClash(
    tools.map((tool) => [tool.name, commandWord(tool.name)] as const),
    'tool',
  )
  if (clash !== null) throw new MCPToolsError(clash)
}

/**
 * One tool's subcommand: its first line, the rest and its compact schema,
 * taking one option per argument unless its schema, flattened, is still
 * composed, when it takes one JSON object; and its options, null for the JSON
 * object. Throws
 * MCPToolsError when an argument has no usable option name.
 */
export function leaf(tool: MCPTool): [CommandSpec, FlagInput[] | null] {
  const name = commandWord(tool.name)
  const schema = flattened(tool.inputSchema)
  if (!takesFlags(schema)) {
    return [
      jsonLeaf(name, tool.description, tool.inputSchema, "the tool's arguments as one object"),
      null,
    ]
  }
  try {
    return flagLeaf(name, tool.description, schema)
  } catch (error) {
    throw new MCPToolsError(`tool '${tool.name}': ${(error as Error).message}`)
  }
}

/** The CLI an MCP server's tool list becomes, one subcommand a tool. Throws MCPToolsError. */
export function buildCli(source: MCPSource): CLI {
  checkNames(source.tools, source.resources === true || source.prompts === true)
  const leaves = source.tools.map((tool) => leaf(tool))
  const handlers: Record<string, CLIHandler> = Object.fromEntries(
    source.tools.map((tool, index) => {
      const inputs = leaves[index]?.[1] ?? null
      const fn: CommandFn<MCPClient> = (client, paths, texts, ctx) =>
        callTool(tool, inputs, client, paths, texts, ctx)
      return [commandWord(tool.name), new CLIHandler({ fn, write: !toolReadOnly(tool) })]
    }),
  )
  const offered: [boolean, CommandSpec[], CommandFn<MCPClient>[]][] = [
    [source.resources === true, resourceLeaves(), [listResources, readResource]],
    [source.prompts === true, promptLeaves(), [listPrompts, getPrompt]],
  ]
  const served: [CommandSpec, CommandFn<MCPClient>][] = offered.flatMap(([wanted, specs, fns]) =>
    specs.flatMap((spec, index): [CommandSpec, CommandFn<MCPClient>][] => {
      const fn = fns[index]
      return wanted && fn !== undefined && !Object.hasOwn(handlers, spec.name) ? [[spec, fn]] : []
    }),
  )
  for (const [spec, fn] of served) handlers[spec.name] = new CLIHandler({ fn, write: false })
  return new CLI({
    spec: new CommandSpec({
      name: NAME,
      description: source.title,
      epilog: inputsNote(leaves.filter(([, inputs]) => inputs === null).map(([spec]) => spec.name)),
      subcommands: [...leaves.map(([spec]) => spec), ...served.map(([spec]) => spec)],
    }),
    handlers,
    configModel: MCPConfig,
    client: (config) => new MCPClient(config as MCPConfig),
    source,
  })
}

/**
 * Read the server's tool definitions before any CLI conversion.
 *
 * @param config the server's URL and auth, or its command.
 * @param machine the machine that runs the server's command.
 * @param signal stops the listing.
 */
export async function mcpSource(
  config: MCPConfig | Record<string, unknown>,
  machine: MachineHandle | null = null,
  signal?: AbortSignal,
): Promise<MCPSource> {
  const validated = parseMCPConfig(config as Record<string, unknown>)
  const client = new MCPClient(validated, machine)
  let listed: [string, Tool[], ReadonlySet<string>]
  try {
    listed = await client.listTools(signal)
  } catch (error) {
    const reason =
      refusal(error) ??
      ((await timedOut(error)) ? 'MCP server timed out' : causes(error).join('; '))
    throw new MCPToolsError(`cannot list the server's tools: ${reason}`, { cause: error })
  } finally {
    await client.close()
  }
  const [title, tools, offers] = listed
  return {
    title,
    tools: tools.map((tool) => ({
      name: tool.name,
      description: tool.description ?? '',
      inputSchema: tool.inputSchema as Record<string, JsonValue>,
      annotations: (tool.annotations ?? {}) as Record<string, JsonValue>,
      definition: tool as Record<string, JsonValue>,
    })),
    resources: offers.has('resources'),
    prompts: offers.has('prompts'),
    ...(client.discover === null ? {} : { discover: client.discover }),
  }
}

/**
 * Read a streamable-HTTP MCP server's tools and build its CLI. Install it
 * with `ws.registerCli(name, cli, config)`.
 *
 * Throws MCPToolsError when the server cannot be listed or its tools
 * cannot be made into a CLI, and ZodError for a config MCPConfig refuses.
 */
export async function mcpCli(config: MCPConfig | Record<string, unknown>): Promise<CLI> {
  return buildCli(await mcpSource(config))
}

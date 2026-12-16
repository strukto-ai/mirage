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

import type { CallToolResult } from '@modelcontextprotocol/client'
import { answered, type MCPAccessor, refusal, timedOut } from '../../../accessor/mcp.ts'
import { compactJsonText } from '../../../core/render/json.ts'
import { IOResult, type CommandOutput } from '../../../io/types.ts'
import type { JsonValue, PathSpec } from '../../../types.ts'
import type { Context } from '../../config.ts'
import { FlagView } from '../../spec/flag_view.ts'
import { flagObject, jsonObject } from '../operand.ts'
import type { FlagInput } from '../types.ts'
import { decodeBase64 } from '../../../utils/base64.ts'
import { getLogger } from '../../../utils/log.ts'
import { compareCodePoints } from '../../../utils/sort.ts'

const ENCODER = new TextEncoder()

const logger = getLogger('mirage.commands.cli.mcp.call')

/** The leaf errors inside an aggregate error, one each, as `<name>: <message>`. */
export function causes(error: unknown): string[] {
  if (error instanceof AggregateError) return error.errors.flatMap(causes)
  if (error instanceof Error) return [`${error.name}: ${error.message}`]
  return [String(error)]
}

/** The subcommand a tool becomes: underscores read as dashes. */
export function commandName(toolName: string): string {
  return toolName.replaceAll('_', '-')
}

/** A tool's answer as text: text blocks as they are, others as compact JSON. */
/** Base64 text as bytes, ASCII whitespace and missing padding allowed; null for text that is not base64. */
function decoded(data: string): Uint8Array | null {
  const plain = data.replace(/[\t\n\f\r ]/g, '')
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(plain)) return null
  try {
    return decodeBase64(plain + '='.repeat((4 - (plain.length % 4)) % 4))
  } catch (error) {
    logger.debug?.(`a block's data is not base64; shown as JSON: ${String(error)}`)
    return null
  }
}

/** An image, audio or embedded blob block's bytes; null for any other. */
function binary(block: CallToolResult['content'][number]): Uint8Array | null {
  if (block.type === 'image' || block.type === 'audio') return decoded(block.data)
  if (block.type === 'resource' && 'blob' in block.resource) return decoded(block.resource.blob)
  return null
}

/**
 * One block of a result read with others: text as it is, an embedded text
 * resource as its text, a binary block as a note of its kind, type and size,
 * anything else as compact JSON.
 */
export function shown(block: CallToolResult['content'][number]): string {
  if (block.type === 'text') return block.text
  if (block.type === 'resource' && 'text' in block.resource) return block.resource.text
  const data = binary(block)
  if (data === null) return compactJsonText(block)
  const about =
    block.type === 'resource'
      ? [block.resource.uri, block.resource.mimeType]
      : [block.type === 'image' || block.type === 'audio' ? block.mimeType : undefined]
  const named = about.filter((part) => part !== undefined && part !== '').join(', ')
  return `[${block.type}: ${named}, ${String(data.length)} bytes]`
}

/**
 * A tool's answer as bytes: one image, audio or blob block alone as its
 * decoded bytes, so a redirect saves the file; else each block on its own
 * line (text as it is, an embedded text resource as its text, a binary block
 * as a one-line note of its type and size, anything else as compact JSON),
 * and the structured content when there is no block.
 */
export function render(result: Pick<CallToolResult, 'content' | 'structuredContent'>): Uint8Array {
  const only = result.content.length === 1 ? result.content[0] : undefined
  if (only !== undefined) {
    const data = binary(only)
    if (data !== null) return data
  }
  const parts = result.content.map(shown)
  if (parts.length === 0 && result.structuredContent !== undefined) {
    parts.push(compactJsonText(result.structuredContent))
  }
  const text = parts.join('\n')
  return ENCODER.encode(text === '' || text.endsWith('\n') ? text : `${text}\n`)
}

function refuse(message: string, code: number): CommandOutput {
  return [null, new IOResult({ exitCode: code, stderr: ENCODER.encode(`${message}\n`) })]
}

function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted)
  if (value !== null && typeof value === 'object') {
    const object = value as Record<string, unknown>
    return Object.fromEntries(
      Object.keys(object)
        .sort(compareCodePoints)
        .map((key) => [key, sorted(object[key])]),
    )
  }
  return value
}

/**
 * Listed items as one compact JSON object a line, keys sorted at every level,
 * so a line reads the same whichever order a server or SDK keeps them in.
 */
export function listed(items: readonly unknown[]): Uint8Array {
  return ENCODER.encode(items.map((item) => `${compactJsonText(sorted(item))}\n`).join(''))
}

/**
 * Exit 1 for a request the server did not answer: it timed out, its reply was
 * refused, or the server failed it, each cause named; an aborted line throws.
 */
export async function failed(
  command: string,
  error: unknown,
  ctx: Context,
): Promise<CommandOutput> {
  if (ctx.signal?.aborted === true) throw error
  if (await timedOut(error)) return refuse(`${command}: MCP server timed out`, 1)
  const refused = refusal(error)
  if (refused !== undefined) return refuse(`${command}: ${refused}`, 1)
  const reason =
    (await answered(error)) && error instanceof Error ? error.message : causes(error).join('; ')
  return refuse(`${command}: MCP server failed: ${reason}`, 1)
}

/**
 * Run one MCP tool with the JSON object given as its operand, or the object
 * its options describe.
 *
 * @param tool the tool's MCP name.
 * @param inputs the leaf's options; null when it takes one JSON object.
 * @param accessor the install's server.
 * @param _paths unused; a tool takes no path.
 * @param texts at most one JSON object; none with options.
 * @param ctx the command context; its signal abandons the call.
 */
export async function callTool(
  tool: string,
  inputs: readonly FlagInput[] | null,
  accessor: MCPAccessor,
  _paths: PathSpec[],
  texts: string[],
  ctx: Context,
): Promise<CommandOutput> {
  const command = commandName(tool)
  let args: Record<string, JsonValue>
  try {
    args =
      inputs === null
        ? jsonObject(texts)
        : flagObject(inputs, new FlagView(ctx.flags, ctx.spec), texts)
  } catch (error) {
    return refuse(`${command}: ${(error as Error).message}`, 2)
  }
  let result: CallToolResult
  try {
    result = await accessor.callTool(tool, args, ctx.signal)
  } catch (error) {
    return failed(command, error, ctx)
  }
  const out = render(result)
  if (result.isError === true) {
    const stderr = out.length > 0 ? out : ENCODER.encode(`${command}: the tool reported an error\n`)
    return [null, new IOResult({ exitCode: 1, stderr })]
  }
  return [out, new IOResult()]
}

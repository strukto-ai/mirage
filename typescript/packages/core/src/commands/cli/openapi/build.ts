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

import { OpenAPIAccessor } from '../../../accessor/openapi.ts'
import { OpenAPIConfig, parseOpenAPIConfig } from '../../../core/openapi/config.ts'
import { OpenAPISpecError } from '../../../core/openapi/errors.ts'
import { buildSource, loadDocument } from '../../../core/openapi/spec.ts'
import type { OpenAPIOperation, OpenAPISource } from '../../../core/openapi/types.ts'
import { CommandSpec } from '../../spec/types.ts'
import { commandClash, flagLeaf, inputsNote, jsonLeaf } from '../source.ts'
import { CLI, CLIHandler, type CLIVerbFn, type FlagInput } from '../types.ts'
import { callOperation } from './call.ts'
import { HELP_LIMIT, NAME, READ_METHODS, SKIPPED_SHOWN } from './constants.ts'

/**
 * One operation's subcommand, taking one JSON object, or with `flags` one
 * option per argument; and its options, null for the JSON object. Throws
 * OpenAPISpecError when an argument has no usable option name.
 */
export function leaf(
  operation: OpenAPIOperation,
  flags = false,
): [CommandSpec, FlagInput[] | null] {
  if (!flags) {
    return [
      jsonLeaf(
        operation.name,
        operation.description,
        operation.inputSchema,
        "the operation's arguments as one object",
        HELP_LIMIT,
      ),
      null,
    ]
  }
  try {
    return flagLeaf(operation.name, operation.description, operation.inputSchema, HELP_LIMIT)
  } catch (error) {
    throw new OpenAPISpecError(`operation '${operation.name}': ${(error as Error).message}`)
  }
}

/** The root help's list of operations left out and why, the first `SKIPPED_SHOWN` in the spec's order; null when none was. */
function notInstalled(skipped: readonly (readonly [string, string])[]): string | null {
  if (skipped.length === 0) return null
  const shown = skipped.slice(0, SKIPPED_SHOWN)
  const width = Math.max(...shown.map(([name]) => name.length))
  const lines = [
    'not installed:',
    ...shown.map(([name, reason]) => `  ${name.padEnd(width)}  ${reason}`),
  ]
  if (skipped.length > SKIPPED_SHOWN)
    lines.push(`  and ${String(skipped.length - SKIPPED_SHOWN)} more`)
  return lines.join('\n')
}

/**
 * The CLI a spec's operations become, one subcommand an operation. Throws
 * OpenAPISpecError when two become one subcommand, an argument has no usable
 * option name, or a skipped operation would read as an installed one.
 */
export function buildCli(source: OpenAPISource): CLI {
  const skipped = source.skipped ?? []
  const names = new Set(source.operations.map((op) => op.name))
  const clash = commandClash(
    [
      ...source.operations.map(
        (op) => [op.operationId ?? `${op.method} ${op.path}`, op.name] as const,
      ),
      ...skipped.filter(([name]) => names.has(name)).map(([name]) => [name, name] as const),
    ],
    'operation',
  )
  if (clash !== null) throw new OpenAPISpecError(clash)
  const leaves = source.operations.map((op) => leaf(op, source.flags === true))
  return new CLI({
    spec: new CommandSpec({
      name: NAME,
      description: source.title,
      epilog: [inputsNote(source.flags === true), notInstalled(skipped)]
        .filter((part) => part !== null)
        .join('\n\n'),
      subcommands: leaves.map(([spec]) => spec),
    }),
    handlers: Object.fromEntries(
      source.operations.map((op, index) => {
        const inputs = leaves[index]?.[1] ?? null
        const fn: CLIVerbFn<OpenAPIAccessor> = (accessor, paths, texts, ctx) =>
          callOperation(op, inputs, accessor, paths, texts, ctx)
        return [op.name, new CLIHandler({ fn, write: !READ_METHODS.has(op.method) })]
      }),
    ),
    configModel: OpenAPIConfig,
    accessor: (config) => new OpenAPIAccessor(config as OpenAPIConfig),
    openapi: source,
  })
}

/**
 * Read an API's spec and build its CLI. Install it with
 * `ws.registerCli(name, cli, config)`. Without `document`, `spec` must be an
 * http(s) URL and is fetched.
 *
 * Throws OpenAPISpecError when the spec cannot be read or made into a CLI,
 * and ZodError for a config OpenAPIConfig refuses.
 */
export async function openapiCli(
  config: OpenAPIConfig | Record<string, unknown>,
  document?: Record<string, unknown>,
): Promise<CLI> {
  const validated = parseOpenAPIConfig(config as Record<string, unknown>)
  let parsed = document
  if (parsed === undefined) {
    if (!/^https?:\/\//.test(validated.spec)) {
      throw new OpenAPISpecError(
        `spec '${validated.spec}' is not an http(s) URL; pass the parsed document`,
      )
    }
    let text: string
    try {
      text = await new OpenAPIAccessor(validated).fetchSpec()
    } catch (error) {
      const reason = error instanceof Error ? error.message || error.name : String(error)
      throw new OpenAPISpecError(`cannot read the spec: ${reason}`, { cause: error })
    }
    parsed = loadDocument(text)
  }
  const source = buildSource(
    parsed,
    validated.tags ?? null,
    validated.operations ?? null,
    validated.baseUrl,
  )
  return buildCli({ ...source, flags: validated.flags })
}

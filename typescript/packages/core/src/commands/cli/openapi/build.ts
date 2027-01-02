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

import { OpenAPIClient } from '../../../core/openapi/client.ts'
import { ResponseTooLargeError } from '../../../core/api/errors.ts'
import { OpenAPIConfig, parseOpenAPIConfig } from '../../../core/openapi/config.ts'
import { OpenAPIHTTPError, OpenAPISpecError } from '../../../core/openapi/errors.ts'
import { bodyKind } from '../../../core/openapi/media.ts'
import { requiresCli } from '../../../core/openapi/request.ts'
import { buildSource, loadDocument } from '../../../core/openapi/spec.ts'
import type { OpenAPIOperation, OpenAPISource } from '../../../core/openapi/types.ts'
import { MemoryExhausted } from '../../../io/errors.ts'
import { flagKwargName } from '../../spec/constants.ts'
import { Argument, CommandSpec } from '../../spec/types.ts'
import { flagLeaf, inputsNote } from '../source.ts'
import { CLI, CLIHandler, type FlagInput } from '../types.ts'
import { callOperation } from './call.ts'
import {
  HELP_LIMIT,
  NAME,
  PAGE_ALL,
  MAX_PAGES,
  MAX_PAGES_OPTION,
  READ_METHODS,
} from './constants.ts'
import { type CommandFn } from '../../types.ts'

/** Why an operation's inputs cannot each become an option, or null. */
function noOptionName(operation: OpenAPIOperation): string | null {
  try {
    operationLeaf(operation)
  } catch (error) {
    return (error as Error).message
  }
  return null
}

/**
 * An operation's flag leaf: a file input takes a workspace path, and a body
 * that is no object, form or multipart may come from standard input in place
 * of its option.
 */
function operationLeaf(operation: OpenAPIOperation): [CommandSpec, FlagInput[]] {
  let { description, inputSchema: schema } = operation
  const body = operation.bindings.find((b) => b.location === 'body_whole')
  if (body !== undefined && bodyKind(operation.body) === 'raw') {
    description += `\n\nThe request body (${operation.body ?? ''}) is read from standard input where --body is not given.`
    const required = Array.isArray(schema.required) ? schema.required : []
    schema = { ...schema, required: required.filter((key) => key !== body.key) }
  }
  const files = operation.bindings.filter((b) => b.style === 'file').map((b) => b.key)
  return flagLeaf(operation.name, description, schema, HELP_LIMIT, new Set(files))
}

/**
 * Whether a leaf reads every page on `--page-all`: a GET whose own options
 * leave `--page-all` and `--max-pages` free.
 */
export function paged(operation: OpenAPIOperation, spec: CommandSpec): boolean {
  const taken = new Set(spec.arguments.flatMap((argument) => argument.names.map(flagKwargName)))
  return (
    operation.method === 'GET' &&
    !taken.has(flagKwargName(PAGE_ALL)) &&
    !taken.has(flagKwargName(MAX_PAGES_OPTION))
  )
}

/**
 * One operation's subcommand, taking one option per argument, its options,
 * and whether it reads every page: a GET also takes `--page-all` and
 * `--max-pages`, unless an argument of its own already takes either name.
 * Throws OpenAPISpecError when an argument has no usable option name.
 */
export function leaf(operation: OpenAPIOperation): [CommandSpec, FlagInput[], boolean] {
  let made: [CommandSpec, FlagInput[]]
  try {
    made = operationLeaf(operation)
  } catch (error) {
    throw new OpenAPISpecError(`operation '${operation.name}': ${(error as Error).message}`)
  }
  const [spec, inputs] = made
  if (!paged(operation, spec)) return [spec, inputs, false]
  return [
    new CommandSpec({
      name: spec.name,
      description: spec.description,
      epilog: spec.epilog,
      allowAbbrev: spec.allowAbbrev,
      arguments: [
        ...spec.arguments,
        new Argument(PAGE_ALL, {
          action: 'store_true',
          help: "read every page, each page's JSON on its own line",
        }),
        new Argument(MAX_PAGES_OPTION, {
          type: 'int',
          metavar: 'N',
          help: `stop after N pages (default: ${String(MAX_PAGES)})`,
        }),
      ],
    }),
    inputs,
    true,
  ]
}

/**
 * The CLI a spec's operations become, one subcommand an operation. Throws
 * OpenAPISpecError when an argument has no usable option name.
 */
export function buildCli(source: OpenAPISource, shell = true): CLI {
  const operations = shell ? source.operations : source.operations.filter(requiresCli)
  const leaves = operations.map((op) => leaf(op))
  return new CLI({
    spec: new CommandSpec({
      name: NAME,
      description: source.title,
      epilog: inputsNote(),
      subcommands: leaves.map(([spec]) => spec),
    }),
    handlers: Object.fromEntries(
      operations.map((op, index) => {
        const inputs = leaves[index]?.[1] ?? []
        const pages = leaves[index]?.[2] ?? false
        const fn: CommandFn<OpenAPIClient> = (client, paths, texts, ctx) =>
          callOperation(op, inputs, pages, client, paths, texts, ctx)
        return [
          op.name,
          new CLIHandler({
            fn,
            write: !READ_METHODS.has(op.method),
            outputSchema: op.outputSchema ?? null,
          }),
        ]
      }),
    ),
    configModel: OpenAPIConfig,
    client: (config) => new OpenAPIClient(config as OpenAPIConfig),
    source,
  })
}

/** What every call already carries, as `buildSource` reads it: the configured headers, and a credential sent in a header or the query. */
function suppliedBy({ headers, auth }: OpenAPIConfig): Set<string> {
  const names = Object.keys(headers ?? {})
  if (auth?.type === 'header') names.push(auth.name ?? '')
  const supplied = new Set(names.map((name) => `header ${name.toLowerCase()}`))
  if (auth?.type === 'query') supplied.add(`query ${auth.name ?? ''}`)
  return supplied
}

/**
 * Read the spec and select operations. Only operations that take files
 * require command options when the shell interface is disabled.
 */
export async function discoverSource(
  config: OpenAPIConfig | Record<string, unknown>,
  document?: Record<string, unknown>,
  signal?: AbortSignal,
  shell = true,
): Promise<OpenAPISource> {
  signal?.throwIfAborted()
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
      text = await new OpenAPIClient(validated).fetchSpec(signal)
    } catch (error) {
      if (signal?.aborted || error instanceof MemoryExhausted) throw error
      let reason = 'request failed'
      if (error instanceof OpenAPIHTTPError) reason = error.brief
      else if (error instanceof ResponseTooLargeError) reason = 'response too large'
      throw new OpenAPISpecError(`cannot read the spec: ${reason}`)
    }
    parsed = loadDocument(text)
  }
  return buildSource(
    parsed,
    validated.tags ?? null,
    validated.operations ?? null,
    validated.baseUrl,
    validated.unsupported,
    (op) => (shell || requiresCli(op) ? noOptionName(op) : null),
    suppliedBy(validated),
  )
}

/**
 * Read an API's spec and build its CLI. Install it with
 * `ws.registerCli(name, cli, config)`. Without `document`, `spec` must be an
 * http(s) URL and is fetched, until `signal` aborts.
 *
 * Throws OpenAPISpecError when the spec cannot be read or made into a CLI,
 * and ZodError for a config OpenAPIConfig refuses.
 */
export async function openapiCli(
  config: OpenAPIConfig | Record<string, unknown>,
  document?: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<CLI> {
  return buildCli(await discoverSource(config, document, signal))
}

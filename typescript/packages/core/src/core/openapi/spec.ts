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

import type { JsonObject, JsonValue } from '../../types.ts'
import { JsonMemory } from '../../io/memory.ts'
import { asArray, isRecord, pickString, asObject } from '../../utils/records.ts'
import { slug, UniqueNames } from '../../utils/naming.ts'
import {
  COOKIE_NAME,
  MAX_ANSWER_NODES,
  MAX_OPERATIONS,
  MAX_SCHEMA_NODES,
  MAX_SPEC_NODES,
  METHODS,
  RESERVED_HEADERS,
  STYLES,
} from './constants.ts'
import { OpenAPISelectionError, OpenAPISpecError } from './errors.ts'
import { isForm } from './form.ts'
import { baseOf, bodyKind, isText, sentType } from './media.ts'
import { resolved } from './pointer.ts'
import { readSchemas, safeNames, type SchemaReader, TooLarge } from './schema.ts'
import { answerContent, upgraded } from './swagger.ts'
import type { Location, OpenAPIOperation, OpenAPISource } from './types.ts'
import { getLogger } from '../../utils/log.ts'

/** One operation the document holds, its path item's references followed, under the command name it gets. */
interface Found {
  readonly name: string
  readonly path: string
  readonly method: string
  readonly item: JsonObject
  readonly op: JsonObject
}

/** The body an operation sends: its media type, that type's schema as read, and how each field is encoded. */
interface Body {
  readonly media: string
  readonly schema: JsonObject
  readonly encoding: JsonObject
  readonly required: boolean
}

/** One input of a command: where it goes, and its schema. */
interface Entry {
  key: string
  readonly location: Location
  readonly name: string
  readonly schema: JsonObject
  readonly required: boolean
  readonly style: string | null
  readonly explode: boolean
  readonly contentType?: string
}

/** A string as it is, a number or boolean printed, anything else empty. */
function textOf(value: unknown): string {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return ''
}

const logger = getLogger('mirage.core.openapi.spec')

/** Reads a spec written in YAML; null until a host gives one, so a Worker that reads only JSON carries no YAML parser. */
let yamlParse: ((text: string) => unknown) | null = null

/** Read YAML specs with `parse`; node and browser call this when they load, and a Worker may too. */
export function readYamlWith(parse: (text: string) => unknown): void {
  yamlParse = parse
}

/** A spec's text, JSON or YAML (when a host reads YAML), as a mapping. Throws OpenAPISpecError for anything else. */
export function loadDocument(text: string): JsonObject {
  let document: unknown
  try {
    document = JSON.parse(text)
  } catch (error) {
    logger.debug?.(`the spec is not JSON; reading it as YAML: ${String(error)}`)
    document = undefined
  }
  if (document !== undefined) {
    if (!isRecord(document)) throw new OpenAPISpecError('the spec is not a JSON or YAML mapping')
    return document
  }
  if (yamlParse === null) {
    throw new OpenAPISpecError(
      'the spec is not JSON, and this host reads no YAML; give the spec as JSON',
    )
  }
  try {
    document = yamlParse(text)
  } catch (error) {
    throw new OpenAPISpecError('the spec is not a JSON or YAML mapping', { cause: error })
  }
  if (!isRecord(document)) throw new OpenAPISpecError('the spec is not a JSON or YAML mapping')
  return document
}

/**
 * The subcommand an operation becomes: its operationId, else its method and
 * path, in lower-case words joined by dashes.
 */
export function commandName(
  operationId: string | null | undefined,
  method: string,
  path: string,
): string {
  const name = typeof operationId === 'string' ? slug(operationId) : ''
  return name !== '' ? name : slug(`${method} ${path}`)
}

/** Whether a document is Swagger 2.0, whose version YAML may read as a number. Throws OpenAPISpecError for one that is not OpenAPI 3 either. */
function isSwagger(document: JsonObject): boolean {
  if (textOf(document.openapi).startsWith('3.')) return false
  if (/^2(?:\.0)?$/.test(textOf(document.swagger))) return true
  throw new OpenAPISpecError('not an OpenAPI 3 or Swagger 2.0 document')
}

/**
 * The operations of an OpenAPI 3 or Swagger 2.0 document as commands. With
 * neither `tags` nor `operations` every operation is selected; with either,
 * the union of what they select.
 *
 * Under `unsupported: 'skip'` an operation that cannot become a command
 * (servers of its own, a body or parameter the CLI cannot send, a `$ref` to
 * nothing, or one `check` turns down) is left out and why is logged; under
 * `'refuse'` the spec is refused over it. `check` says why an operation still
 * cannot become a command, such as an input with no option name of its own;
 * null takes every one.
 *
 * `baseUrl` is where every call goes; an operation whose own servers include
 * it is not left out for naming them. `supplied` holds what every call
 * already carries, each as its place and lower-case name (`header x-api-key`),
 * which no command then asks for.
 *
 * Throws OpenAPISpecError: not such a document, a selection that is empty or
 * unknown, an operation named in `operations` that cannot become a command,
 * any that cannot under `'refuse'`, or no selected operation that can. Throws
 * OpenAPISelectionError for more operations than `MAX_OPERATIONS`, or ones that
 * take more than `MAX_SPEC_NODES` or the running workspace's budget has left.
 */
export function buildSource(
  document: JsonObject,
  tags: readonly string[] | null = null,
  operations: readonly string[] | null = null,
  baseUrl: string | null = null,
  unsupported: 'skip' | 'refuse' = 'skip',
  check: ((operation: OpenAPIOperation) => string | null) | null = null,
  supplied: ReadonlySet<string> = new Set(),
): OpenAPISource {
  const swagger = isSwagger(document)
  const [all, broken] = found(document)
  const everything = tags === null && operations === null
  const selected = everything ? all : select(all, tags, operations)
  const skipped = everything ? broken : []
  if (selected.length === 0 && skipped.length === 0)
    throw new OpenAPISpecError('no operations selected')
  const refuse = (problem: string): never => {
    throw new OpenAPISelectionError(problem, tagCounts(selected))
  }
  if (selected.length > MAX_OPERATIONS)
    refuse(`more than ${String(MAX_OPERATIONS)} operations selected`)
  const wanted = new Set(operations ?? [])
  const built: OpenAPIOperation[] = []
  const inputs = { left: MAX_SPEC_NODES }
  const answers = { left: MAX_SPEC_NODES }
  const memory = new JsonMemory()
  for (const one of selected) {
    let made = commandOf(document, swagger, baseUrl, supplied, one, inputs)
    if (inputs.left < 0)
      refuse(`the selected operations' schemas expand past ${String(MAX_SPEC_NODES)} nodes`)
    if (typeof made !== 'string' && check !== null) made = check(made) ?? made
    if (typeof made !== 'string') {
      const outputSchema = answerSchema(document, swagger, one.op, answers)
      if (!memory.fits(made.inputSchema, outputSchema))
        refuse('the selected operations take more memory than is left')
      built.push(outputSchema === null ? made : { ...made, outputSchema })
      continue
    }
    if (namesOf(one).some((known) => wanted.has(known))) {
      throw new OpenAPISpecError(`operation '${one.name}' cannot become a command: ${made}`)
    }
    skipped.push([one.name, made])
  }
  const problems = skipped.map(([skip, reason]) => `${skip} (${reason})`).join(', ')
  if (built.length === 0) {
    throw new OpenAPISpecError(`no selected operation can become a command: ${problems}`)
  }
  if (skipped.length > 0 && unsupported === 'refuse') {
    throw new OpenAPISpecError(`operations that cannot become commands: ${problems}`)
  }
  for (const [skip, reason] of skipped) logger.debug?.(`skipping operation '${skip}': ${reason}`)
  return { title: textOf(asObject(document.info).title), operations: built }
}

/** How many times each name is given. */
function tally(names: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>()
  for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1)
  return counts
}

/** How many of `operations` are under each tag, the most first. */
function tagCounts(operations: readonly Found[]): Map<string, number> {
  const tags = operations.flatMap(({ op }) => [...new Set(asArray(op.tags).map(textOf))])
  return new Map([...tally(tags)].sort(([, a], [, b]) => b - a))
}

/**
 * The schema of an operation's one JSON success answer, for whoever reads the
 * tool's types; null for an answer that is ambiguous, or whose type the
 * document does not hold.
 */
function answerSchema(
  document: JsonObject,
  swagger: boolean,
  op: JsonObject,
  budget: { left: number },
): Record<string, JsonValue> | null {
  const answers = Object.entries(asObject(op.responses)).filter(([key]) =>
    /^2(?:[0-9]{2}|XX)$/.test(key),
  )
  if (answers.length !== 1) return null
  try {
    const answer = resolved(document, answers[0]?.[1])
    const content = swagger ? answerContent(document, op, answer) : asObject(answer.content)
    const [media, ...others] = Object.entries(content)
    if (media === undefined || others.length > 0 || bodyKind(media[0]) !== 'json') return null
    const { schema } = asObject(media[1])
    if (!isRecord(schema)) return null
    resolved(document, schema)
    const limit = Math.min(MAX_ANSWER_NODES, budget.left)
    return readSchemas(document, 'writeOnly', budget, limit, (reader) =>
      withDefinitions(reader.read(schema, 1), reader),
    )
  } catch (error) {
    if (!(error instanceof OpenAPISpecError || error instanceof TooLarge)) throw error
    logger.debug?.(`leaving out the schema of an answer: ${error.message}`)
    return null
  }
}

/** A schema with the types it refers to under `$defs`. */
function withDefinitions(schema: JsonObject, reader: SchemaReader): Record<string, JsonValue> {
  const defs = reader.definitions()
  const made = Object.keys(defs).length > 0 ? { ...schema, $defs: defs } : schema
  return made as Record<string, JsonValue>
}

/** The command an operation becomes, or why it cannot become one; its schemas are charged to `budget`. */
function commandOf(
  document: JsonObject,
  swagger: boolean,
  baseUrl: string | null,
  supplied: ReadonlySet<string>,
  one: Found,
  budget: { left: number },
): OpenAPIOperation | string {
  const { path, method, item } = one
  const verb = method.toUpperCase()
  if (ownServers(document, item, one.op, baseUrl)) return 'names its own servers'
  try {
    const op = swagger ? upgraded(document, item, one.op) : one.op
    const params = paramsOf(document, swagger ? {} : item, op, supplied)
    params.push(...undeclared(path, params))
    const request = resolved(document, op.requestBody ?? {})
    return readSchemas(document, 'readOnly', budget, MAX_SCHEMA_NODES, (reader) => {
      const body = bodyOf(verb, request, reader)
      const reason = unsendable(verb, path, params, body)
      return reason ?? operationOf(one, inputsOf(params, body, reader), body, reader)
    })
  } catch (error) {
    if (error instanceof TooLarge || error instanceof OpenAPISpecError) return error.message
    throw error
  }
}

/** What `operations` may call an operation: its command name, and its operationId when it has one. */
function namesOf({ name, op }: Found): string[] {
  const id = pickString(op, 'operationId')
  return [name, ...(id === null ? [] : [id])]
}

/**
 * Whether an operation's or its path's servers name a URL the spec's own do
 * not: its calls belong elsewhere, never at `baseUrl`. One of them being
 * `baseUrl` itself, trailing `/` aside, keeps them.
 */
function ownServers(
  document: JsonObject,
  item: JsonObject,
  op: JsonObject,
  baseUrl: string | null,
): boolean {
  const shared = new Set(asArray(document.servers).map((server) => textOf(asObject(server).url)))
  const servers = asArray(op.servers).length > 0 ? asArray(op.servers) : asArray(item.servers)
  const base = baseUrl?.replace(/\/+$/, '')
  if (
    base !== undefined &&
    servers.some((server) => isRecord(server) && textOf(server.url).replace(/\/+$/, '') === base)
  ) {
    return false
  }
  return servers.some((server) => !isRecord(server) || !shared.has(textOf(server.url)))
}

/**
 * Every operation of a document in its order, and each path it cannot read,
 * with why. An operation whose command name another already took is named by
 * its method and path instead.
 */
function found(document: JsonObject): [Found[], [string, string][]] {
  const out: Omit<Found, 'name'>[] = []
  const broken: [string, string][] = []
  for (const [path, raw] of Object.entries(asObject(document.paths))) {
    if (path.startsWith('x-')) continue
    try {
      const item = resolved(document, raw)
      for (const method of METHODS) {
        const op = item[method]
        if (isRecord(op)) out.push({ path, method, item, op })
        else if (op !== undefined && op !== null)
          broken.push([`${method.toUpperCase()} ${path}`, 'not a mapping'])
      }
    } catch (error) {
      if (!(error instanceof OpenAPISpecError)) throw error
      broken.push([path, error.message])
    }
  }
  const names = out.map(({ op, method, path }) =>
    commandName(pickString(op, 'operationId'), method, path),
  )
  const others = new UniqueNames(new Set(names), '-')
  const given = new Set<string>()
  const all = out.map((one, index): Found => {
    const own = names[index] ?? ''
    const name = given.has(own) ? others.give(slug(`${one.method} ${one.path}`)) : own
    given.add(name)
    return { ...one, name }
  })
  return [all, broken]
}

function select(
  all: Found[],
  tags: readonly string[] | null,
  operations: readonly string[] | null,
): Found[] {
  const wanted = new Set(operations ?? [])
  const tagged = new Set(tags ?? [])
  const known = new Set<string>()
  const seenTags = new Set<string>()
  const out: Found[] = []
  for (const entry of all) {
    const names = namesOf(entry)
    for (const name of names) known.add(name)
    const opTags = asArray(entry.op.tags).map(textOf)
    for (const tag of opTags) seenTags.add(tag)
    const hit = names.some((name) => wanted.has(name)) || opTags.some((tag) => tagged.has(tag))
    if (hit) out.push(entry)
  }
  for (const name of operations ?? []) {
    if (!known.has(name)) throw new OpenAPISpecError(`no operation named '${name}'`)
  }
  for (const tag of tags ?? []) {
    if (!seenTags.has(tag)) throw new OpenAPISpecError(`no operation tagged '${tag}'`)
  }
  return out
}

/** An operation's parameters and its path's, references followed, less the headers a client sets itself and what every call already carries. */
function paramsOf(
  document: JsonObject,
  item: JsonObject,
  op: JsonObject,
  supplied: ReadonlySet<string>,
): JsonObject[] {
  const merged = new Map<string, JsonObject>()
  for (const raw of [...asArray(item.parameters), ...asArray(op.parameters)]) {
    const param = resolved(document, raw)
    merged.set(JSON.stringify([textOf(param.in), textOf(param.name)]), param)
  }
  return [...merged.values()].filter((param) => {
    const name = textOf(param.name)
    if (param.in !== 'header') return !supplied.has(`${textOf(param.in)} ${name}`)
    const header = name.toLowerCase()
    return !RESERVED_HEADERS.has(header) && !supplied.has(`header ${header}`)
  })
}

/**
 * A required string path parameter for each placeholder the spec's path holds
 * but no parameter declares, as LangSmith's `{owner}`: the call cannot be made
 * without a value for it.
 */
function undeclared(path: string, params: JsonObject[]): JsonObject[] {
  const declared = new Set(params.filter((p) => p.in === 'path').map((p) => textOf(p.name)))
  const placeholders = new Set<string>()
  for (const [, placeholder] of path.matchAll(/\{([^}]+)\}/g)) {
    if (placeholder !== undefined && !declared.has(placeholder)) placeholders.add(placeholder)
  }
  return [...placeholders].map((placeholder) => ({
    name: placeholder,
    in: 'path',
    required: true,
    schema: { type: 'string' },
    description: `The {${placeholder}} part of the path.`,
  }))
}

/**
 * The body an operation sends, its schema read: JSON or a form first, then
 * multipart, then the first of any other type. Null for none, as is an
 * optional one on GET or HEAD with no schema (GitHub's `repos-get-content`).
 */
function bodyOf(verb: string, request: JsonObject, reader: SchemaReader): Body | null {
  const content = Object.entries(asObject(request.content)).map(
    ([media, value]) => [media, asObject(value)] as const,
  )
  const required = request.required === true
  if (
    ['GET', 'HEAD'].includes(verb) &&
    !required &&
    !content.some(([, value]) => 'schema' in value)
  )
    return null
  for (const wanted of [['json', 'form'], ['multipart'], ['raw']]) {
    for (const [media, value] of content) {
      const kind = bodyKind(media) ?? ''
      if (!wanted.includes(kind)) continue
      const described = { description: request.description, ...asObject(value.schema) }
      const schema = kind === 'raw' ? described : reader.read(value.schema, 1, kind === 'json')
      return { media, schema, encoding: asObject(value.encoding), required }
    }
  }
  return null
}

/** A parameter written as `content`: its one media type and that type's entry; null for one written with a schema. */
function paramContent(param: JsonObject): [string, JsonObject] | null {
  if (!isRecord(param.content)) return null
  const entries = Object.entries(param.content)
  const entry = entries[0]
  if (entries.length !== 1 || entry === undefined) return null
  const [media, value] = entry
  return [media, asObject(value)]
}

/**
 * The first concrete media type a multipart field's `encoding` names
 * (`contentType` may list several, or a range such as `image/*`), if any.
 */
function partType(encoding: unknown): string | null {
  const listed = asObject(encoding).contentType
  for (const media of (typeof listed === 'string' ? listed : '').split(',')) {
    const type = media.trim()
    if (type !== '' && !type.includes('*')) return type
  }
  return null
}

/**
 * Whether a multipart property is a file: a binary string (`format: binary`,
 * or 3.1's `contentMediaType` with no `contentEncoding`), or a list of them;
 * a 3.1 type list that also allows `null` reads as its one other type.
 */
function isFile(schema: unknown): boolean {
  if (!isRecord(schema)) return false
  const type: unknown = schema.type
  const others = Array.isArray(type) ? (type as unknown[]).filter((item) => item !== 'null') : null
  const kind: unknown =
    others === null ? (type ?? 'string') : others.length === 1 ? others[0] : null
  if (kind === 'array') return isFile(schema.items)
  return (
    kind === 'string' &&
    (schema.format === 'binary' || ('contentMediaType' in schema && !('contentEncoding' in schema)))
  )
}

/**
 * Why an operation cannot be sent as written, or null; fetch sends neither
 * TRACE nor a body on GET or HEAD, so neither host does, unless that body is a
 * form that can carry no field: no properties and `additionalProperties: false`,
 * as Stripe declares on every GET, which sends nothing.
 */
function unsendable(
  verb: string,
  path: string,
  params: readonly JsonObject[],
  body: Body | null,
): string | null {
  if (verb === 'TRACE') return 'TRACE method'
  if (!path.startsWith('/')) return `path '${path}' does not start with /`
  for (const param of params) {
    const name = param.name
    if (typeof name !== 'string' || name === '') return 'parameter without a name'
    if (!['path', 'query', 'header', 'cookie'].includes(textOf(param.in))) {
      return `parameter '${name}' is not in path, query, header or cookie`
    }
    if (param.in === 'cookie' && !COOKIE_NAME.test(name)) {
      return `cookie parameter '${name}' is not a cookie name`
    }
    if ('content' in param) {
      const written = paramContent(param)
      if (written === null) {
        return `parameter '${name}' in ${textOf(param.in)} is written as content of other than one media type`
      }
      if (bodyKind(written[0]) !== 'json' && !baseOf(written[0]).startsWith('text/')) {
        return `parameter '${name}' in ${textOf(param.in)} is written as ${written[0]}`
      }
      continue
    }
    const [style] = styleOf(param)
    if (STYLES[textOf(param.in)]?.has(style) !== true) {
      return `parameter '${name}' in ${textOf(param.in)} uses style '${style}'`
    }
  }
  if (body === null) return null
  const { media, schema, encoding } = body
  if (verb === 'GET' || verb === 'HEAD') {
    const empty =
      Object.keys(asObject(schema.properties)).length === 0 && schema.additionalProperties === false
    if (!(isForm(media) && flattens(schema) && empty)) return `body on ${verb}`
  }
  const multipart = bodyKind(media) === 'multipart'
  if (multipart && !flattens(schema)) {
    return 'multipart body that is not an object of named fields'
  }
  if (!multipart && !isForm(media)) return null
  if ((schema.type ?? 'object') !== 'object') return 'form body that is not an object'
  for (const [prop, written] of Object.entries(encoding)) {
    const [style, explode] = styleOf({ in: 'query', ...asObject(written) })
    if (STYLES.query?.has(style) !== true) return `form field '${prop}' uses style '${style}'`
    if (!multipart && (style !== 'form' || !explode) && !flattens(schema)) {
      return `form field '${prop}' sets an encoding on a body taken whole`
    }
  }
  return null
}

/** Whether a schema keyword that may open an object to more keys leaves it closed. */
function closed(extra: unknown): boolean {
  return extra === undefined || extra === null || extra === false
}

/** Whether a body's properties become the command's own keys: an object of fixed properties, open to no other key and never null. */
function flattens(schema: JsonObject): boolean {
  return (
    isRecord(schema.properties) &&
    (schema.type ?? 'object') === 'object' &&
    closed(schema.additionalProperties) &&
    closed(schema.unevaluatedProperties) &&
    Object.keys(asObject(schema.patternProperties)).length === 0 &&
    schema.nullable !== true &&
    !['allOf', 'oneOf', 'anyOf'].some((key) => key in schema)
  )
}

/** How a parameter's value is written, and whether a list or object spreads; `json` for one written as JSON `content`. */
function styleOf(param: JsonObject): [string, boolean] {
  const written = paramContent(param)
  if (written !== null && bodyKind(written[0]) === 'json') return ['json', false]
  const style =
    textOf(param.style) || (param.in === 'query' || param.in === 'cookie' ? 'form' : 'simple')
  return [style, typeof param.explode === 'boolean' ? param.explode : style === 'form']
}

/** What an operation takes: each parameter, then each property of a body that has its own, or else the whole body. */
function inputsOf(params: readonly JsonObject[], body: Body | null, reader: SchemaReader): Entry[] {
  const entries = params.map((param): Entry => {
    const written = paramContent(param)
    const [style, explode] = styleOf(param)
    const schema =
      written !== null && bodyKind(written[0]) !== 'json'
        ? { type: 'string' }
        : reader.read(written === null ? param.schema : written[1].schema)
    const name = textOf(param.name)
    const location = textOf(param.in) as Location
    if (textOf(param.description) !== '') schema.description = param.description
    const required = param.required === true || location === 'path'
    return { key: name, location, name, schema, required, style, explode }
  })
  if (body === null) return entries
  const { media, schema, encoding, required } = body
  const kind = bodyKind(media)
  if (kind === 'raw' || !flattens(schema)) {
    const whole = { key: 'body', location: 'body_whole', name: 'body', required } as const
    entries.push(
      kind === 'raw'
        ? { ...whole, schema: rawInput(body), style: isText(media) ? null : 'file', explode: false }
        : { ...whole, schema, style: null, explode: false },
    )
    return entries
  }
  const wanted = new Set(required ? asArray(schema.required).map(textOf) : [])
  for (const [name, value] of Object.entries(asObject(schema.properties))) {
    const own = { key: name, location: 'body', name, required: wanted.has(name) } as const
    const prop = asObject(value)
    if (kind === 'form') {
      const [style, explode] = styleOf({ in: 'query', ...asObject(encoding[name]) })
      entries.push({ ...own, schema: prop, style, explode })
      continue
    }
    if (kind !== 'multipart') {
      entries.push({ ...own, schema: prop, style: null, explode: false })
      continue
    }
    const written = asObject(encoding[name])
    const [style, explode] = partStyle(prop, written)
    const contentType = style === null || style === 'file' ? partType(written) : null
    const typed = contentType === null ? {} : { contentType }
    const schema = style === 'file' ? { ...prop, description: fileNote(prop.description) } : prop
    entries.push({ ...own, schema, style, explode, ...typed })
  }
  return entries
}

/** How a multipart field is written, and whether a list of it spreads: as a file, in the style its `encoding` names, which counts over a type beside it, or, for null, by what its value is. */
function partStyle(schema: JsonObject, encoding: JsonObject): [string | null, boolean] {
  if (isFile(schema)) return ['file', false]
  if ('style' in encoding || 'explode' in encoding) return styleOf({ in: 'query', ...encoding })
  return [null, false]
}

/** A file input's description, which says the value is a path. */
function fileNote(description: unknown): string {
  return `${textOf(description)} (a workspace file)`.trim()
}

/** The input a body of any other type becomes: its text, or the workspace file that holds its bytes. */
function rawInput({ media, schema }: Body): JsonObject {
  const about = `${textOf(schema.description)} Sent as ${sentType(media)}.`.trim()
  return { type: 'string', description: isText(media) ? about : fileNote(about) }
}

/** The command an operation's inputs make. Each input is keyed by its own name, or one that names its place, or that every tool API takes, where that will not do. */
function operationOf(
  { name, op, method, path }: Found,
  entries: readonly Entry[],
  body: Body | null,
  reader: SchemaReader,
): OpenAPIOperation | string {
  const verb = method.toUpperCase()
  const text = [textOf(op.summary).trim(), textOf(op.description).trim()]
    .filter((part) => part !== '')
    .join('\n')
  const inBody = (entry: Entry): boolean =>
    entry.location === 'body' || entry.location === 'body_whole'
  const names = tally(entries.map((entry) => entry.name))
  const keys = entries.map((entry) =>
    (names.get(entry.name) ?? 0) > 1 && !inBody(entry)
      ? `${entry.name}__${entry.location}`
      : entry.name,
  )
  const doubled = [...tally(keys)].find(([, count]) => count > 1)
  if (doubled !== undefined) return `two inputs become '${doubled[0]}'`
  const safe = safeNames(keys)
  const inputs = entries.map((entry, index) => {
    const key = safe[index] ?? entry.name
    if (key === keys[index]) return { ...entry, key }
    const note = `Sent as \`${entry.name}\`.`
    const description = `${textOf(entry.schema.description)} ${note}`.trim()
    return { ...entry, key, schema: { ...entry.schema, description } }
  })
  const required = inputs.filter((entry) => entry.required).map(({ key }) => key)
  const schema = {
    type: 'object',
    properties: Object.fromEntries(inputs.map(({ key, schema: own }) => [key, own])),
    ...(required.length > 0 ? { required } : {}),
  }
  return {
    name,
    operationId: pickString(op, 'operationId'),
    description: text === '' ? `${verb} ${path}` : text,
    method: verb,
    path,
    inputSchema: withDefinitions(schema, reader),
    bindings: inputs.map(({ key, location, name: own, style, explode, contentType }) => ({
      key,
      location,
      name: own,
      style,
      explode,
      ...(contentType === undefined ? {} : { contentType }),
    })),
    body: body === null ? null : body.media,
  }
}

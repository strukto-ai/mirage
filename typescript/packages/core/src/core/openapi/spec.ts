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
import { asArray, isRecord, pickString } from '../../utils/records.ts'
import { slug } from '../../utils/naming.ts'
import {
  COOKIE_NAME,
  LITERAL_KEYS,
  MAP_KEYS,
  MAX_SCHEMA_DEPTH,
  MAX_SCHEMA_NODES,
  MAX_OPERATIONS,
  MAX_SPEC_NODES,
  METHODS,
  NODE_CHARS,
  RESERVED_HEADERS,
  STYLES,
} from './constants.ts'
import { OpenAPISpecError } from './errors.ts'
import { isForm } from './form.ts'
import { baseOf, bodyKind } from './media.ts'
import type { Location, OpenAPIOperation, OpenAPISource } from './types.ts'
import { getLogger } from '../../utils/log.ts'

type Found = readonly [string, string, JsonObject, JsonObject]
type Entry = [string, Location, string, JsonValue, boolean]

function docOf(value: unknown): JsonObject {
  return isRecord(value) ? value : {}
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

/**
 * The operations of an OpenAPI 3 document as commands. With neither `tags`
 * nor `operations` every operation is selected; with either, the union of
 * what they select.
 *
 * Under `unsupported: 'skip'` an operation that cannot become a command (no
 * description, servers of its own, a body or parameter the CLI cannot send,
 * or one `check` turns down) is left out and why is logged; under `'refuse'`
 * the spec is refused over it. `check` says why an operation still cannot
 * become a command, such as an input with no option name of its own; null
 * takes every one.
 *
 * `baseUrl` is where every call goes; an operation whose own servers include
 * it is not left out for naming them.
 *
 * Throws OpenAPISpecError: not an OpenAPI 3 document, a selection that is
 * empty, unknown or too large, a `$ref` outside the document or to nothing,
 * an operation named in `operations` that cannot become a command, any that
 * cannot under `'refuse'`, no selected operation that can, or selected
 * operations whose schemas together expand past `MAX_SPEC_NODES`.
 */
export function buildSource(
  document: JsonObject,
  tags: readonly string[] | null = null,
  operations: readonly string[] | null = null,
  baseUrl: string | null = null,
  unsupported: 'skip' | 'refuse' = 'skip',
  check: ((operation: OpenAPIOperation) => string | null) | null = null,
): OpenAPISource {
  const version = document.openapi
  if (typeof version !== 'string' || !version.startsWith('3.')) {
    if ('swagger' in document) {
      throw new OpenAPISpecError('Swagger 2.0 is not supported; convert the spec to OpenAPI 3')
    }
    throw new OpenAPISpecError('not an OpenAPI 3 document')
  }
  const selected = select(found(document), tags, operations)
  if (selected.length === 0) throw new OpenAPISpecError('no operations selected')
  if (selected.length > MAX_OPERATIONS) {
    throw new OpenAPISpecError(
      `more than ${String(MAX_OPERATIONS)} operations selected; narrow them with tags or operations`,
    )
  }
  const wanted = new Set(operations ?? [])
  const built: OpenAPIOperation[] = []
  const skipped: [string, string][] = []
  let spent = 0
  let outputBudget = MAX_SPEC_NODES
  for (const [path, method, item, op] of selected) {
    const name = commandName(pickString(op, 'operationId'), method, path)
    const budget = { left: MAX_SCHEMA_NODES }
    let made = commandOf(document, baseUrl, name, path, method, item, op, budget)
    spent += MAX_SCHEMA_NODES - budget.left
    if (typeof made !== 'string' && check !== null) made = check(made) ?? made
    if (spent > MAX_SPEC_NODES) {
      throw new OpenAPISpecError(
        `the selected operations' schemas expand past ${String(MAX_SPEC_NODES)} nodes; narrow them with tags or operations`,
      )
    }
    if (typeof made !== 'string') {
      if (outputBudget > 0) {
        const before = Math.min(outputBudget, MAX_SCHEMA_NODES)
        const budget = { left: before }
        const outputSchema = responseSchema(document, op, budget)
        outputBudget -= before - budget.left
        if (outputSchema) made = { ...made, outputSchema }
      }
      built.push(made)
      continue
    }
    if (namesOf(op, method, path).some((known) => wanted.has(known))) {
      throw new OpenAPISpecError(`operation '${name}' cannot become a command: ${made}`)
    }
    skipped.push([name, made])
  }
  const problems = skipped.map(([skip, reason]) => `${skip} (${reason})`).join(', ')
  if (built.length === 0) {
    throw new OpenAPISpecError(`no selected operation can become a command: ${problems}`)
  }
  if (skipped.length > 0 && unsupported === 'refuse') {
    throw new OpenAPISpecError(`operations that cannot become commands: ${problems}`)
  }
  for (const [skip, reason] of skipped) logger.debug?.(`skipping operation '${skip}': ${reason}`)
  return { title: textOf(docOf(document.info).title), operations: built }
}

/** Read one unambiguous JSON success schema without requiring it for CLI use. */
function responseSchema(
  document: JsonObject,
  op: JsonObject,
  budget: { left: number },
): Record<string, JsonValue> | null {
  const replies = Object.entries(docOf(op.responses)).filter(([key]) =>
    /^2(?:[0-9]{2}|XX)$/.test(key),
  )
  if (replies.length !== 1) return null
  let reply: JsonObject
  try {
    reply = docOf(expand(document, replies[0]?.[1], [], budget))
  } catch (error) {
    if (!(error instanceof OpenAPISpecError || error instanceof TooLarge)) throw error
    logger.debug?.('skipping unsupported OpenAPI response schema')
    return null
  }
  const content = Object.entries(docOf(reply.content))
  if (content.length !== 1 || !content[0] || bodyKind(content[0][0]) !== 'json') return null
  const { schema } = docOf(content[0][1])
  if (!isRecord(schema)) return null
  if (textOf(document.openapi).startsWith('3.0.')) normalizeV30(schema, false)
  return schema as Record<string, JsonValue>
}

/** Translate OpenAPI 3.0 keywords, retaining explicit nulls through JSON body options. */
function normalizeV30(schema: unknown, jsonBody: boolean): void {
  if (!isRecord(schema)) return
  if (schema.nullable === true && typeof schema.type === 'string') {
    if (jsonBody && !('anyOf' in schema)) {
      schema.anyOf = [{ type: schema.type }, { const: null }]
      delete schema.type
    } else {
      schema.type = [schema.type, 'null']
    }
  }
  delete schema.nullable
  for (const [bound, exclusive] of [
    ['minimum', 'exclusiveMinimum'],
    ['maximum', 'exclusiveMaximum'],
  ] as const) {
    if (typeof schema[exclusive] !== 'boolean') continue
    if (schema[exclusive] && bound in schema) {
      schema[exclusive] = schema[bound]
      Reflect.deleteProperty(schema, bound)
    } else {
      Reflect.deleteProperty(schema, exclusive)
    }
  }
  for (const child of Object.values(docOf(schema.properties))) normalizeV30(child, jsonBody)
  for (const key of ['items', 'additionalProperties', 'not']) {
    if (key in schema) normalizeV30(schema[key], jsonBody)
  }
  for (const key of ['allOf', 'oneOf', 'anyOf']) {
    for (const child of asArray(schema[key])) normalizeV30(child, jsonBody)
  }
}

/** The command an operation becomes, or why it cannot become one; expanding its schemas spends `budget`. */
function commandOf(
  document: JsonObject,
  baseUrl: string | null,
  name: string,
  path: string,
  method: string,
  item: JsonObject,
  op: JsonObject,
  budget: { left: number },
): OpenAPIOperation | string {
  const text = [textOf(op.summary).trim(), textOf(op.description).trim()]
    .filter((part) => part !== '')
    .join('\n')
  if (text === '') return 'no description'
  if (ownServers(document, item, op, baseUrl)) return 'names its own servers'
  let params: JsonObject[]
  let body: JsonObject
  try {
    params = paramsOf(document, item, op, budget)
    body = docOf(expand(document, op.requestBody ?? {}, [], budget))
  } catch (error) {
    if (!(error instanceof TooLarge)) throw error
    return error.message
  }
  params.push(...undeclared(path, params))
  const verb = method.toUpperCase()
  const content =
    (verb === 'GET' || verb === 'HEAD') &&
    body.required !== true &&
    !Object.values(docOf(body.content)).some((media) => isRecord(media) && 'schema' in media)
      ? {}
      : docOf(body.content)
  const reason = unsendable(method, path, params, content)
  if (reason !== null) return reason
  const made = operation(
    name,
    pickString(op, 'operationId'),
    text,
    method,
    path,
    params,
    body,
    content,
    textOf(document.openapi).startsWith('3.0.'),
  )
  const keys = made.bindings.map((binding) => binding.key)
  const doubled = keys.find((key, index) => keys.indexOf(key) !== index)
  if (doubled !== undefined) return `two inputs become '${doubled}'`
  return made
}

/** What `operations` may call an operation: its command name, and its operationId when it has one. */
function namesOf(op: JsonObject, method: string, path: string): string[] {
  const id = pickString(op, 'operationId')
  return [commandName(id, method, path), ...(id === null ? [] : [id])]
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
  const shared = new Set(asArray(document.servers).map((server) => textOf(docOf(server).url)))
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

/** A referenced path item, its chain of references followed and its operations left as written. */
function pathItem(
  document: JsonObject,
  item: JsonObject,
  seen: readonly string[] = [],
): JsonObject {
  const ref = item.$ref
  if (typeof ref !== 'string' || !ref.startsWith('#/')) {
    throw new OpenAPISpecError(`only local $ref is supported: '${textOf(ref)}'`)
  }
  if (seen.includes(ref)) {
    throw new OpenAPISpecError(`path item $ref '${seen[0] ?? ref}' refers back to itself`)
  }
  const found = pointer(document, ref)
  if (!isRecord(found)) throw new OpenAPISpecError(`$ref '${ref}' is not a path item`)
  const target = '$ref' in found ? pathItem(document, found, [...seen, ref]) : found
  const rest = Object.fromEntries(Object.entries(item).filter(([key]) => key !== '$ref'))
  return { ...target, ...rest }
}

function found(document: JsonObject): Found[] {
  const out: Found[] = []
  for (const [path, item] of Object.entries(docOf(document.paths))) {
    if (path.startsWith('x-')) continue
    if (!isRecord(item)) throw new OpenAPISpecError(`path '${path}' is not a mapping`)
    const resolved = '$ref' in item ? pathItem(document, item) : item
    for (const method of METHODS) {
      const op = resolved[method]
      if (op === undefined || op === null) continue
      if (!isRecord(op)) {
        throw new OpenAPISpecError(`${method.toUpperCase()} ${path} is not an operation`)
      }
      out.push([path, method, resolved, op])
    }
  }
  return out
}

function select(
  all: Found[],
  tags: readonly string[] | null,
  operations: readonly string[] | null,
): Found[] {
  if (tags === null && operations === null) return all
  const wanted = new Set(operations ?? [])
  const tagged = new Set(tags ?? [])
  const known = new Set<string>()
  const seenTags = new Set<string>()
  const out: Found[] = []
  for (const entry of all) {
    const [path, method, , op] = entry
    const names = namesOf(op, method, path)
    for (const name of names) known.add(name)
    const opTags = asArray(op.tags).map(textOf)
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

function paramsOf(
  document: JsonObject,
  item: JsonObject,
  op: JsonObject,
  budget: { left: number },
): JsonObject[] {
  const merged = new Map<string, JsonObject>()
  for (const raw of [...asArray(item.parameters), ...asArray(op.parameters)]) {
    const param = docOf(expand(document, raw, [], budget))
    merged.set(JSON.stringify([textOf(param.in), textOf(param.name)]), param)
  }
  return [...merged.values()].filter(
    (param) => !(param.in === 'header' && RESERVED_HEADERS.has(textOf(param.name).toLowerCase())),
  )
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
 * The body media type the CLI sends: JSON or a form first, then multipart,
 * then the first of any other type, whose bytes come from standard input.
 */
function mediaOf(content: JsonObject): [string, JsonObject] | null {
  for (const wanted of [['json', 'form'], ['multipart'], ['raw']]) {
    for (const [media, value] of Object.entries(content)) {
      if (wanted.includes(bodyKind(media) ?? '')) return [media, docOf(value)]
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
  return [media, docOf(value)]
}

/**
 * The first concrete media type a multipart field's `encoding` names
 * (`contentType` may list several, or a range such as `image/*`), if any.
 */
function partType(encoding: unknown): string | null {
  const listed = docOf(encoding).contentType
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
 * as Stripe declares on every GET, which sends nothing. An optional GET or HEAD
 * body with no schema (GitHub's `repos-get-content`) is read as none before
 * this check.
 */
function unsendable(
  method: string,
  path: string,
  params: JsonObject[],
  content: JsonObject,
): string | null {
  const verb = method.toUpperCase()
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
  const media = mediaOf(content)
  if (media !== null && (verb === 'GET' || verb === 'HEAD')) {
    const schema = docOf(media[1].schema)
    const empty =
      Object.keys(docOf(schema.properties)).length === 0 && schema.additionalProperties === false
    if (!(isForm(media[0]) && flattens(schema) && empty)) return `body on ${verb}`
  }
  if (media !== null && bodyKind(media[0]) === 'multipart' && !flattens(docOf(media[1].schema))) {
    return 'multipart body that is not an object of named fields'
  }
  if (
    media !== null &&
    isForm(media[0]) &&
    (docOf(media[1].schema).type ?? 'object') !== 'object'
  ) {
    return 'form body that is not an object'
  }
  if (media !== null && isForm(media[0])) {
    for (const [prop, encoding] of Object.entries(docOf(media[1].encoding))) {
      const [style, explode] = styleOf({ in: 'query', ...docOf(encoding) })
      if (STYLES.query?.has(style) !== true) return `form field '${prop}' uses style '${style}'`
      if ((style !== 'form' || !explode) && !flattens(docOf(media[1].schema))) {
        return `form field '${prop}' sets an encoding on a body taken whole`
      }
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
    Object.keys(docOf(schema.patternProperties)).length === 0 &&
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

function operation(
  name: string,
  operationId: string | null,
  text: string,
  method: string,
  path: string,
  params: JsonObject[],
  body: JsonObject,
  content: JsonObject,
  openapi30: boolean,
): OpenAPIOperation {
  const styles = new Map<string, [string, boolean]>(
    params.map((param) => [`${textOf(param.in)} ${textOf(param.name)}`, styleOf(param)]),
  )
  let entries: Entry[] = params.map((param) => {
    const written = paramContent(param)
    let schema: JsonObject = { ...docOf(written === null ? param.schema : written[1].schema) }
    if (written !== null && bodyKind(written[0]) !== 'json') schema = { type: 'string' }
    if (textOf(param.description) !== '') schema.description = param.description
    return [
      textOf(param.name),
      textOf(param.in) as Location,
      textOf(param.name),
      schema as JsonValue,
      param.required === true || param.in === 'path',
    ]
  })
  const media = mediaOf(content)
  if (media !== null && isForm(media[0])) {
    for (const [prop, encoding] of Object.entries(docOf(media[1].encoding))) {
      styles.set(`body ${prop}`, styleOf({ in: 'query', ...docOf(encoding) }))
    }
  }
  const partTypes = new Map<string, string>()
  if (media !== null && bodyKind(media[0]) === 'multipart') {
    const encodings = docOf(media[1].encoding)
    for (const [prop, value] of Object.entries(docOf(docOf(media[1].schema).properties))) {
      if (isFile(value)) styles.set(`body ${prop}`, ['file', false])
      const type = partType(encodings[prop])
      if (type !== null) partTypes.set(prop, type)
    }
  }
  if (media !== null && bodyKind(media[0]) !== 'raw') {
    const schema = docOf(media[1].schema)
    const needed = body.required === true
    if (flattens(schema)) {
      const wanted = new Set(needed ? asArray(schema.required).map(textOf) : [])
      for (const [prop, value] of Object.entries(docOf(schema.properties))) {
        entries.push([prop, 'body', prop, value as JsonValue, wanted.has(prop)])
      }
    } else {
      entries.push(['body', 'body_whole', 'body', schema as JsonValue, needed])
    }
  }
  if (openapi30) {
    const json = media !== null && !isForm(media[0])
    for (const [, location, own, schema] of entries) {
      if (styles.get(`${location} ${own}`)?.[0] === 'file') {
        if (isRecord(schema)) delete schema.nullable
        continue
      }
      normalizeV30(schema, json && (location === 'body' || location === 'body_whole'))
    }
  }
  const counts = new Map<string, number>()
  for (const [key] of entries) counts.set(key, (counts.get(key) ?? 0) + 1)
  entries = entries.map(([key, location, own, schema, required]) => [
    (counts.get(key) ?? 0) > 1 && location !== 'body' && location !== 'body_whole'
      ? `${key}__${location}`
      : key,
    location,
    own,
    schema,
    required,
  ])
  const inputSchema: Record<string, JsonValue> = {
    type: 'object',
    properties: Object.fromEntries(entries.map(([key, , , schema]) => [key, schema])),
  }
  const required = entries.filter((entry) => entry[4]).map(([key]) => key)
  if (required.length > 0) inputSchema.required = required
  return {
    name,
    operationId,
    description: text,
    method: method.toUpperCase(),
    path,
    inputSchema,
    bindings: entries.map(([key, location, own]) => {
      const fallback: [string | null, boolean] =
        location === 'body' && isForm(media === null ? null : media[0])
          ? ['form', true]
          : [null, false]
      const [style, explode] = styles.get(`${location} ${own}`) ?? fallback
      const contentType = location === 'body' ? partTypes.get(own) : undefined
      return {
        key,
        location,
        name: own,
        style,
        explode,
        ...(contentType === undefined ? {} : { contentType }),
      }
    }),
    body: media === null ? null : media[0],
  }
}

/** An operation's schemas expanded past `MAX_SCHEMA_NODES` or nested past `MAX_SCHEMA_DEPTH`; its message says which. */
class TooLarge extends Error {}

/**
 * Charge one node, and one more per `NODE_CHARS` of a string or of a
 * mapping's keys: every operation keeps its own expansion. Throws TooLarge
 * once the budget is spent.
 */
function spend(budget: { left: number }, node: unknown): void {
  if (typeof node === 'string') budget.left -= 1 + Math.floor(codePoints(node) / NODE_CHARS)
  else if (isRecord(node)) {
    const chars = Object.keys(node).reduce((sum, key) => sum + codePoints(key), 0)
    budget.left -= 1 + Math.floor(chars / NODE_CHARS)
  } else budget.left -= 1
  if (budget.left < 0)
    throw new TooLarge(`its schemas expand past ${String(MAX_SCHEMA_NODES)} nodes`)
}

/** A string's length in code points, as python measures it; a lone surrogate counts one. */
function codePoints(text: string): number {
  let count = text.length
  for (let i = 0; i < text.length - 1; i++) {
    const unit = text.charCodeAt(i)
    const next = text.charCodeAt(i + 1)
    if (unit >= 0xd800 && unit <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
      count -= 1
      i += 1
    }
  }
  return count
}

/** Charge every node of instance data kept as written. Throws TooLarge once the budget is spent. */
function spendAll(budget: { left: number }, value: unknown): void {
  const stack = [value]
  while (stack.length > 0) {
    const node = stack.pop()
    spend(budget, node)
    const children = Array.isArray(node)
      ? (node as unknown[])
      : isRecord(node)
        ? Object.values(node)
        : []
    for (const item of children) stack.push(item)
  }
}

/**
 * `node` with every local `$ref` replaced by what it points at; a ref already
 * being expanded (a cycle) keeps only its sibling keys. Instance data
 * (`example`, `default`, ...) is kept as written, and a property map's names
 * are names, never references; both are charged.
 */
function expand(
  document: JsonObject,
  node: unknown,
  stack: readonly string[],
  budget: { left: number },
  depth = 0,
): unknown {
  spend(budget, node)
  if (depth > MAX_SCHEMA_DEPTH) {
    throw new TooLarge(`its schemas nest past ${String(MAX_SCHEMA_DEPTH)} levels`)
  }
  if (Array.isArray(node))
    return (node as unknown[]).map((item) => expand(document, item, stack, budget, depth + 1))
  if (!isRecord(node)) return node
  const ref = node.$ref
  const siblings: JsonObject = Object.fromEntries(
    Object.entries(node)
      .filter(([key]) => ref === undefined || key !== '$ref')
      .map(([key, value]) => [key, child(document, key, value, stack, budget, depth)]),
  )
  if (ref === undefined) return siblings
  if (typeof ref !== 'string' || !ref.startsWith('#/')) {
    throw new OpenAPISpecError(`only local $ref is supported: '${textOf(ref)}'`)
  }
  if (stack.includes(ref)) return siblings
  const target = expand(document, pointer(document, ref), [...stack, ref], budget, depth + 1)
  return isRecord(target) ? { ...target, ...siblings } : target
}

function child(
  document: JsonObject,
  key: string,
  value: unknown,
  stack: readonly string[],
  budget: { left: number },
  depth: number,
): unknown {
  if (LITERAL_KEYS.has(key) || key.startsWith('x-')) {
    spendAll(budget, value)
    return value
  }
  if (MAP_KEYS.has(key) && isRecord(value)) {
    spend(budget, value)
    return Object.fromEntries(
      Object.entries(value).map(([name, schema]) => [
        name,
        expand(document, schema, stack, budget, depth + 1),
      ]),
    )
  }
  return expand(document, value, stack, budget, depth + 1)
}

/** A JSON pointer percent-decoded (RFC 6901 in a URI fragment); one that is not valid UTF-8 stays as written. */
export function decodedPointer(ref: string): string {
  try {
    return decodeURIComponent(ref)
  } catch (error) {
    logger.debug?.(`keeping $ref ${ref} as written: ${String(error)}`)
    return ref
  }
}

function pointer(document: JsonObject, ref: string): unknown {
  let current: unknown = document
  for (const part of decodedPointer(ref.slice(2)).split('/')) {
    const key = part.replaceAll('~1', '/').replaceAll('~0', '~')
    if (isRecord(current) && key in current) {
      current = current[key]
    } else if (
      Array.isArray(current) &&
      key.length <= String(current.length).length &&
      /^(?:0|[1-9][0-9]*)$/.test(key) &&
      Number(key) < current.length
    ) {
      current = (current as unknown[])[Number(key)]
    } else {
      throw new OpenAPISpecError(`$ref '${ref}' points at nothing`)
    }
  }
  return current
}

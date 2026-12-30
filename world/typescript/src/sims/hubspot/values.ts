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

import { domainToASCII } from 'node:url'

import type { JsonValue } from '../../engine/index.ts'
import { KINDS } from './kinds.ts'
import type { Account } from './kinds.ts'

export interface Property {
  name: string
  type: string
  fieldType?: string
  options: { value: string; label?: string }[]
  readOnlyValue?: boolean
  hasUniqueValue?: boolean
}

export interface Pipeline {
  id: string
  stages: (Record<string, JsonValue> & { id: string })[]
  [field: string]: JsonValue
}

// What the values of a type are checked against.
export interface Rules {
  kind: string
  properties: Map<string, Property>
  pipelines: Pipeline[]
  owners: Set<string>
  account: Account
}

export type Values = Record<string, string | null>

export interface Refusal {
  category: string
  message: string
  errors?: JsonValue[]
}

interface Problem {
  error: string
  message: string
  // The value HubSpot repeats beside the message.
  value?: string
  // Whether HubSpot says no more than the message.
  brief?: boolean
}

/** A number in plain digits. */
export const NUMBER = /^-?\d+(\.\d+)?$/
/** A number as a value may spell it, its exponent in a capital. */
export const WRITTEN = /^-?(\d+(\.\d*)?|\.\d+)(E-?\d+)?$/
/** A day, or a time with its zone. */
export const MOMENT = /^(\d{4}-\d{2}-\d{2})(T\d{2}:\d{2}:\d{2}(\.\d*)?(Z|[+-]\d{2}:\d{2}))?$/i
const DAY = 24 * 60 * 60 * 1000
const EMAIL = /^[^@\s,"]+@([a-z0-9_][a-z0-9_-]*\.)+[a-z][a-z0-9-]*[a-z0-9]$/
const STAGES = new Set(['dealstage', 'hs_pipeline_stage', 'lifecyclestage'])
// Where a type that moves through a pipeline says so, and when it closed.
const STAGED: Record<string, [string, string, string]> = {
  deals: ['pipeline', 'dealstage', 'closedate'],
  tickets: ['hs_pipeline', 'hs_pipeline_stage', 'closed_date'],
}
// What a record of a type always has.
const REQUIRED: Record<string, string> = {
  tickets: 'hs_pipeline_stage',
  quotes: 'hs_title',
  notes: 'hs_timestamp',
  calls: 'hs_timestamp',
  emails: 'hs_timestamp',
  meetings: 'hs_timestamp',
  tasks: 'hs_timestamp',
}

/** The pipeline HubSpot makes of the lifecycle stages of a type that has them. */
export function lifecycleOf({ kind, properties }: Rules): Pipeline[] {
  const property = properties.get('lifecyclestage')
  if (property === undefined) return []
  const kept = {
    createdAt: '1970-01-01T00:00:00Z',
    updatedAt: '1970-01-01T00:00:00Z',
    archived: false,
  }
  const stages = property.options.map(({ value, label = value }, displayOrder) => {
    const closed = value === 'other'
    return {
      label,
      displayOrder,
      metadata: { isClosed: String(closed), state: closed ? 'CLOSED' : 'OPEN' },
      id: value,
      writePermissions: 'CRM_PERMISSIONS_ENFORCEMENT',
      ...kept,
    }
  })
  const id = `${kind}-lifecycle-pipeline`
  return [{ label: 'Lifecycle Stage Pipeline', displayOrder: 0, id, stages, ...kept }]
}

const holds = ({ stages }: Pipeline, stage: string): boolean =>
  stages.some(({ id }) => id === stage)

function stageProblem(value: string, property: Property, rules: Rules): Problem | null {
  const pipelines = property.name === 'lifecyclestage' ? lifecycleOf(rules) : rules.pipelines
  if (pipelines.some((pipeline) => holds(pipeline, value))) return null
  const valid = pipelines.map(
    (p) => `pipelineId=${p.id} : [${p.stages.map((stage) => stage.id).join(', ')}]`,
  )
  const message = `${value} is not a valid pipeline stage ID. Valid options are: ${valid.join(', ')}`
  return { error: 'INVALID_OPTION', message, value }
}

// Whether a day is on the calendar: JavaScript reads February 30 as March 2.
const isDay = (day: string): boolean => new Date(day).getUTCDate() === Number(day.slice(8))

/**
 * The moment a value states in whole milliseconds, a day or a time with its zone;
 * NaN where HubSpot reads none. A leap second is the one before it.
 */
export function momentOf(value: string): number {
  if (/^[+-]?\d+$/.test(value)) return Number(value)
  const day = MOMENT.exec(value)?.[1]
  if (day === undefined || !isDay(day)) return NaN
  return Date.parse(
    value
      .toUpperCase()
      .replace('T23:59:60', 'T23:59:59')
      .replace(/\.(?!\d)/, ''),
  )
}

function momentProblem(value: string, type: string, rules: Rules, short: boolean): Problem | null {
  const at = momentOf(value)
  if (Number.isNaN(at)) {
    const typeId = KINDS[rules.kind]?.typeId ?? ''
    const place = short ? '' : `. Portal ${rules.account.portalId}, object type ${typeId}`
    return { error: 'INVALID_LONG', message: `${value} was not a valid long${place}`, value }
  }
  if (Math.abs(at - Date.now()) > 1000 * 365.25 * DAY) {
    const message = `${value} is more than 1,000 years ago or 1,000 years from now.`
    return { error: 'INVALID_DATE', message, value }
  }
  if (type === 'datetime' || at % DAY === 0) return null
  const d = new Date(at)
  const clock = `${d.getUTCHours()}:${d.getUTCMinutes()}:${d.getUTCSeconds()}.${d.getUTCMilliseconds()}`
  return { error: 'INVALID_DATE', message: `${at} is at ${clock} UTC, not midnight!`, value }
}

/** An email as HubSpot keeps it: in small letters, its host in ASCII with no last dot. */
export function plainEmail(value: string): string {
  const [name = '', host, ...more] = value.toLowerCase().split('@')
  // A host with any other mark is none, and is not to be read as an address.
  if (host === undefined || more.length > 0 || /[^\p{L}\p{M}\p{N}_.-]/u.test(host))
    return value.toLowerCase()
  return `${name}@${(domainToASCII(host) || host).replace(/\.$/, '')}`
}

const partsOf = (value: string): string[] => value.split(';').filter((part) => part !== '')

// A property of checkboxes holds several options.
const choicesOf = (value: string, { fieldType }: Property): string[] =>
  fieldType === 'checkbox' ? partsOf(value).map((part) => part.trim()) : [value]

function problemOf(name: string, value: string, rules: Rules, update: boolean): Problem | null {
  const property = rules.properties.get(name)
  if (property === undefined) {
    return { error: 'PROPERTY_DOESNT_EXIST', message: `Property "${name}" does not exist` }
  }
  if (property.readOnlyValue === true) {
    // A new record may name one it leaves empty, and an ID it is not given.
    if (!update && (value === '' || name === 'hs_object_id')) return null
    const message = `"${name}" is a read only property; its value cannot be set.`
    return { error: 'READ_ONLY_VALUE', message, value }
  }
  if (value === '') return null
  // A company ignores a change to a stage it does not know.
  if (name === 'lifecyclestage' && rules.kind === 'companies' && update) return null
  if (STAGES.has(name)) return stageProblem(value, property, rules)
  if (name === 'hubspot_owner_id') {
    if (rules.owners.has(value)) return null
    if (/^\d+$/.test(value)) {
      return { error: 'INVALID_OWNER_ID', message: `${value} was not a valid owner ID` }
    }
    return {
      error: 'INVALID_INTEGER',
      message: `${value} was not a valid integer (for owner ID).`,
    }
  }
  if (name === 'email' && !EMAIL.test(plainEmail(value))) {
    return { error: 'INVALID_EMAIL', message: `Email address ${value} is invalid`, brief: true }
  }
  if (property.type === 'number' && !WRITTEN.test(value.trim())) {
    const more = /,|\..*\./.test(value) ? ' Numbers cannot contain commas or multiple periods.' : ''
    return { error: 'INVALID_INTEGER', message: `${value} was not a valid number.${more}`, value }
  }
  if (property.type === 'datetime' || property.type === 'date') {
    return momentProblem(value, property.type, rules, update && rules.kind === 'contacts')
  }
  if (property.type === 'bool') {
    if (value === 'true' || value === 'false') return null
    const message = `${value} was not one of the allowed options: ["true","false",""]`
    return { error: 'INVALID_OPTION', message, value, brief: false }
  }
  const allowed = property.options.map((option) => option.value)
  const bad = choicesOf(value, property).find((choice) => !allowed.includes(choice))
  if (allowed.length === 0 || bad === undefined) return null
  const message = `${bad} was not one of the allowed options: [${allowed.join(', ')}]`
  return { error: 'INVALID_OPTION', message, value }
}

// A pipeline sent with a stage it does not have.
function pipelineProblem(
  values: Record<string, string>,
  rules: Rules,
): (Problem & { name: string })[] {
  const [name = '', stageName = ''] = STAGED[rules.kind] ?? []
  const { [name]: sent = '', [stageName]: stage = '' } = values
  if (sent === '' || stage === '') return []
  if (!rules.pipelines.some((pipeline) => holds(pipeline, stage))) return []
  if (rules.pipelines.some((pipeline) => pipeline.id === sent && holds(pipeline, stage))) return []
  const message = `Pipeline ${sent} does not contain stage ${stage}`
  return [{ name, error: 'INVALID_OPTION', message, brief: true }]
}

const listed = (name: string, { error, message }: Problem): JsonValue => ({
  message,
  code: error,
  context: { propertyName: [name] },
})

/** How HubSpot refuses changes that would give several contacts one email. */
export function sharedEmail(email: string, count: number, { account }: Rules): Refusal {
  const [name, error] = ['email', 'CONFLICTING_UNIQUE_VALUE']
  const message =
    `Values for property "${name}" must be unique. ` +
    `Given ${count} updates with value "${email}".`
  const detail = {
    ...{ isValid: false, message, error, name, propertyValue: email },
    ...{ portalId: account.portalId, details: [] },
  }
  return {
    category: 'VALIDATION_ERROR',
    message: `Property values were not valid: ${JSON.stringify([detail])}`,
    errors: [listed(name, { error, message })],
  }
}

// A quote's bad values, in the words HubSpot keeps for quotes.
function quoteRefusal(
  problems: (Problem & { name: string })[],
  values: Record<string, string>,
  { account }: Rules,
  id?: string,
): Refusal | null {
  const portal = String(account.portalId)
  const what =
    `Quote with 'portalId' of ${portal}` +
    (id === undefined ? ' failed create' : ` and 'quoteId' of ${id} failed update`)
  const told = (why: string): string =>
    `${what} validation. Please correct the errors and then re-submit : ${why}`
  const faults = problems.map(({ name, error, message }) => ({
    subCategory: 'INVALID_VALUE_FOR_PROPERTY_DEFINITION',
    message: told(`Invalid value provided for '${name}'. Error: (${error})  ${message}`),
    context: {
      ...{ portalId: [portal], property: [name], error: [error], message: [message] },
      ...(id === undefined ? {} : { quoteId: [id] }),
    } as Record<string, JsonValue>,
  }))
  if (id === undefined && (values.hs_title ?? '') === '') {
    const [status, template] = [values.hs_status, values.hs_template_type].map((v) => v || '<NONE>')
    faults.push({
      subCategory: 'REQUIRED_PROPERTY_MISSING',
      message: told(
        "Required property 'hs_title' is empty or missing quote with " +
          `'hs_status' of '${status}' and 'hs_template_type' of '${template}'.`,
      ),
      context: {
        ...{ templateType: [template!], portalId: [portal] },
        ...{ property: ['hs_title'], status: [status!] },
      },
    })
  }
  const [first] = faults
  if (first === undefined) return null
  const lines = faults.map(({ message }, i) => `\n  ${i + 1}. ${message}`)
  const count = faults.length
  const message =
    count === 1
      ? `${first.message}: ${first.message}`
      : `There are ${count} validation errors found, including: ${first.message} (${count} errors)` +
        lines.join('')
  return { category: 'VALIDATION_ERROR', message, errors: faults }
}

/**
 * Why HubSpot would refuse the values of these records, every bad one named; null
 * when it takes them. A change states the ID of its record.
 */
export function refusalOf(
  sent: Record<string, string>[],
  rules: Rules,
  id?: string,
): Refusal | null {
  const { kind } = rules
  const update = id !== undefined
  const problems = sent.flatMap((values) => [
    ...Object.entries(values).flatMap(([name, value]) => {
      const problem = problemOf(name, value, rules, update)
      return problem === null ? [] : [{ name, ...problem }]
    }),
    ...pipelineProblem(values, rules),
  ])
  const [values = {}] = sent
  const quote = kind === 'quotes' ? quoteRefusal(problems, values, rules, id) : null
  if (quote !== null) return quote
  if (problems.length > 0) {
    const details = problems.map(({ name, error, message, value, brief }) => ({
      ...{ isValid: false, message, error, name },
      ...((brief ?? (kind === 'contacts' && update))
        ? {}
        : {
            localizedErrorMessage: message,
            ...(value === undefined ? {} : { propertyValue: value }),
            portalId: rules.account.portalId,
          }),
      details: [],
    }))
    return {
      category: 'VALIDATION_ERROR',
      message: `Property values were not valid: ${JSON.stringify(details)}`,
      errors: problems.map(({ name, ...problem }) => listed(name, problem)),
    }
  }
  const required = REQUIRED[kind] ?? ''
  const lost = update ? values[required] === '' : kind === 'tickets' && !values[required]
  if (!lost) return null
  const [verb, how] = update ? ['update', 'cleared'] : ['create', 'missing']
  const message =
    `Cannot ${verb} object with type: ${KINDS[kind]?.legacy ?? ''}. ` +
    `The following required properties were ${how}: [${required}]`
  return { category: 'VALIDATION_ERROR', message }
}

function keptValue(name: string, value: string, before: string, rules: Rules): string {
  const property = rules.properties.get(name)
  if (property === undefined || value === '') return value
  if (property.type === 'datetime' || property.type === 'date') {
    const at = new Date(momentOf(value)).toISOString()
    return property.type === 'date' ? at.slice(0, 10) : at.replace('.000Z', 'Z')
  }
  const contact = rules.kind === 'contacts'
  if (contact && name === 'email') return plainEmail(value)
  if (name === 'lifecyclestage') {
    // A record moves on through these stages, never back.
    const [from, to] = [before, value].map((stage) =>
      property.options.findIndex((option) => option.value === stage),
    )
    return to! < Math.max(from!, 0) ? before : value
  }
  const choices = property.fieldType === 'checkbox'
  // A first `;` adds to the options checked, and to a contact's text.
  if (value.startsWith(';') && (choices || (contact && property.type === 'string')))
    return [
      ...new Set(
        [before, value].flatMap((text) => (choices ? choicesOf(text, property) : partsOf(text))),
      ),
    ].join(';')
  return choices ? [...new Set(partsOf(value))].join(';') : value
}

function isClosed(pipeline: Pipeline | undefined, stage: string): boolean {
  const { isClosed: flag, ticketState } = (pipeline?.stages.find(({ id }) => id === stage)
    ?.metadata ?? {}) as Record<string, JsonValue>
  return String(flag) === 'true' || ticketState === 'CLOSED'
}

// Where a stage puts its record: in the pipeline that has it, closed from the time
// it moves to a closed stage.
function staged(kept: Record<string, string>, rules: Rules, now: string, held?: Values): void {
  const names = STAGED[rules.kind]
  if (names === undefined) return
  const [pipelineName, stageName, closedName] = names
  const { [stageName]: stage = '', [closedName]: closed } = kept
  const before = held?.[stageName] ?? null
  if (stage === '') {
    // Only a later change gives a pipeline to a record that never had a stage.
    if (held === undefined || before !== null) Reflect.deleteProperty(kept, pipelineName)
    return
  }
  // Two pipelines may name a stage alike: the one sent or held comes first.
  const pipelineOf = (id: string, chosen?: string | null): Pipeline | undefined => {
    const having = rules.pipelines.filter((row) => holds(row, id))
    return having.find((row) => row.id === chosen) ?? having[0]
  }
  const pipeline = pipelineOf(stage, kept[pipelineName] || held?.[pipelineName])
  if (pipeline !== undefined) kept[pipelineName] = pipeline.id
  const left = before === null ? undefined : pipelineOf(before, held?.[pipelineName])
  if (closed !== undefined || (stage === before && pipeline === left)) return
  if (isClosed(pipeline, stage)) kept[closedName] = now
  else if (rules.kind === 'tickets' && before !== null && isClosed(left, before))
    kept[closedName] = ''
}

const hostOf = (website: string): string => {
  const url = /^[a-z]+:\/\//i.test(website) ? website : `https://${website}`
  return URL.canParse(url) ? new URL(url).hostname.replace(/^www\./, '') : ''
}

/**
 * The values as HubSpot keeps them at the time of a write, with those that follow
 * from them; a change states what its record already holds.
 */
export function keptValues(
  sent: Record<string, string>,
  rules: Rules,
  now: string,
  held?: Values,
): Record<string, string> {
  // Only a change empties a value.
  const kept: Record<string, string> = Object.fromEntries(
    Object.entries(sent)
      .map(([name, value]) => [name, keptValue(name, value, held?.[name] ?? '', rules)] as const)
      .filter(([name, value]) => value !== '' || (held !== undefined && sent[name] === '')),
  )
  staged(kept, rules, now, held)
  if (rules.kind === 'companies' && held === undefined) {
    const { website = kept.domain, domain = hostOf(kept.website ?? '') } = kept
    if (website !== undefined)
      Object.assign(kept, { website, ...(domain === '' ? {} : { domain }) })
  }
  if (rules.kind === 'line_items' && ('price' in kept || 'quantity' in kept)) {
    // shortcut: a discount leaves the amount as it was, work it out if a world gives one
    const { price, quantity, discount, hs_discount_percentage: off } = { ...held, ...kept }
    const amount = Number(price) * Number(quantity)
    // JavaScript writes no more than 21 digits out.
    if (price != null && quantity != null && !discount && !off && Math.abs(amount) < 1e21)
      kept.amount = amount.toFixed(2)
  }
  return kept
}

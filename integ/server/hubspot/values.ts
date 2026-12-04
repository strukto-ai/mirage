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

import type { JsonValue } from '../kit/typescript/index.ts'
import { PORTAL } from './config.ts'
import { KINDS } from './kinds.ts'

export interface Property {
  name: string
  type: string
  options: { value: string }[]
  readOnlyValue?: boolean
}

export interface Pipeline {
  id: string
  stages: { id: string }[]
}

// What the values of a type are checked against.
export interface Rules {
  kind: string
  properties: Map<string, Property>
  pipelines: Pipeline[]
  owners: Set<string>
}

export interface Refusal {
  category: string
  message: string
  errors?: JsonValue[]
}

interface Problem {
  error: string
  message: string
  value?: string
}

const NUMBER = /^-?\d+(\.\d+)?$/
const DAY = /^\d{4}-\d{2}-\d{2}$/
const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/
const STAGES = new Set(['dealstage', 'hs_pipeline_stage', 'lifecyclestage'])

function stageProblem(value: string, property: Property, rules: Rules): Problem | null {
  const lifecycle = {
    id: `${rules.kind}-lifecycle-pipeline`,
    stages: property.options.map((option) => ({ id: option.value })),
  }
  const pipelines = property.name === 'lifecyclestage' ? [lifecycle] : rules.pipelines
  if (pipelines.some((p) => p.stages.some((stage) => stage.id === value))) return null
  const valid = pipelines.map(
    (p) => `pipelineId=${p.id} : [${p.stages.map((stage) => stage.id).join(', ')}]`,
  )
  const message = `${value} is not a valid pipeline stage ID. Valid options are: ${valid.join(', ')}`
  return { error: 'INVALID_OPTION', message, value }
}

function problemOf(name: string, value: string, rules: Rules): Problem | null {
  const property = rules.properties.get(name)
  if (property === undefined) {
    return { error: 'PROPERTY_DOESNT_EXIST', message: `Property "${name}" does not exist` }
  }
  if (property.readOnlyValue === true) {
    const message = `"${name}" is a read only property; its value cannot be set.`
    return { error: 'READ_ONLY_VALUE', message, value }
  }
  if (value === '') return null
  if (STAGES.has(name)) return stageProblem(value, property, rules)
  if (name === 'hubspot_owner_id') {
    if (rules.owners.has(value)) return null
    return { error: 'INVALID_OWNER_ID', message: `${value} was not a valid owner ID` }
  }
  if (name === 'email' && !EMAIL.test(value)) {
    return { error: 'INVALID_EMAIL', message: `Email address ${value} is invalid` }
  }
  if (property.type === 'number' && !NUMBER.test(value)) {
    return { error: 'INVALID_INTEGER', message: `${value} was not a valid number.`, value }
  }
  const moment = NUMBER.test(value) ? new Date(Number(value)).getTime() : Date.parse(value)
  if (property.type === 'datetime' && Number.isNaN(moment)) {
    const typeId = KINDS[rules.kind]?.typeId ?? ''
    const message = `${value} was not a valid long. Portal ${PORTAL}, object type ${typeId}`
    return { error: 'INVALID_LONG', message, value }
  }
  const allowed = property.options.map((option) => option.value)
  if (allowed.length > 0 && !value.split(';').every((part) => allowed.includes(part))) {
    const message = `${value} was not one of the allowed options: [${allowed.join(', ')}]`
    return { error: 'INVALID_OPTION', message, value }
  }
  return null
}

/** Why HubSpot would refuse these values, every bad one named; null when it takes them. */
export function refusalOf(values: Record<string, string>, rules: Rules): Refusal | null {
  const problems = Object.entries(values)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .flatMap(([name, value]) => {
      const problem = problemOf(name, value, rules)
      return problem === null ? [] : [{ name, ...problem }]
    })
  if (problems.length === 0) return null
  const details = problems.map(({ name, error, message, value }) => ({
    isValid: false,
    message,
    error,
    name,
    localizedErrorMessage: message,
    ...(value === undefined ? {} : { propertyValue: value }),
    portalId: PORTAL,
    details: [],
  }))
  return {
    category: 'VALIDATION_ERROR',
    message: `Property values were not valid: ${JSON.stringify(details)}`,
    errors: problems.map(({ name, error, message }) => ({
      message,
      code: error,
      context: { propertyName: [name] },
    })),
  }
}

// A datetime as HubSpot keeps one: a day is its first moment, and epoch
// milliseconds are the moment they count.
function keptMoment(value: string): string {
  if (DAY.test(value)) return `${value}T00:00:00Z`
  if (!/^\d+$/.test(value)) return value
  return new Date(Number(value)).toISOString().replace('.000Z', 'Z')
}

/** The values as HubSpot keeps them. */
export function keptValues(values: Record<string, string>, rules: Rules): Record<string, string> {
  return Object.fromEntries(
    Object.entries(values).map(([name, value]) => [
      name,
      rules.properties.get(name)?.type === 'datetime' ? keptMoment(value) : value,
    ]),
  )
}

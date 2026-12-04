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

import type { HubSpotAccessor } from '../../../../accessor/hubspot.ts'
import {
  batchObjects,
  hubspotCall,
  listAssociations,
  listObjects,
  listOwners,
  nextCursor,
  type Row,
  searchObjects,
  segment,
} from '../../../../core/hubspot/client.ts'
import { CREATEDATE_TYPES, OBJECT_TYPES, PAGE_SIZE } from '../../../../core/hubspot/constants.ts'
import { filterGroup } from '../../../../core/hubspot/filters.ts'
import { type ByteSource, IOResult, materialize } from '../../../../io/types.ts'
import { encodeText } from '../../../../shell/bytes.ts'
import type { JsonObject } from '../../../../types.ts'
import { isRecord } from '../../../../utils/records.ts'
import { compareCodePoints } from '../../../../utils/sort.ts'
import type { CommandFnResult } from '../../../config.ts'
import { UsageError } from '../../../errors.ts'
import { FlagView } from '../../../spec/flag_view.ts'
import type { CLIVerbFn } from '../../types.ts'
import { shown } from './render.ts'

const DEC = new TextDecoder()

// Each activity's object type, and the properties its row is made of:
// title, body and status. A note has only a body.
export const ACTIVITIES: Record<string, [string, string, string, string]> = {
  CALL: ['calls', 'hs_call_title', 'hs_call_body', 'hs_call_status'],
  EMAIL: ['emails', 'hs_email_subject', 'hs_email_text', 'hs_email_status'],
  NOTE: ['notes', '', 'hs_note_body', ''],
  MEETING: ['meetings', 'hs_meeting_title', 'hs_meeting_body', 'hs_meeting_outcome'],
  TASK: ['tasks', 'hs_task_subject', 'hs_task_body', 'hs_task_status'],
}
export const ACTIVITY_SHARED = ['hs_timestamp', 'hs_lastmodifieddate', 'hubspot_owner_id']
export const RECORD_FLAGS: Record<string, string> = {
  contact: 'contacts',
  deal: 'deals',
  company: 'companies',
  ticket: 'tickets',
}

/** The one operand a verb requires. */
export function operand(texts: string[], name: string): string {
  const [only] = texts
  if (only === undefined || texts.length !== 1) {
    throw new UsageError(`expected one ${name}, got ${String(texts.length)}`)
  }
  return only
}

/** A `contacts:123` reference as its type and id. */
export function recordRef(flag: string, text: string): [string, string] {
  const at = text.indexOf(':')
  if (at <= 0 || at === text.length - 1) {
    throw new UsageError(`${flag} must look like contacts:123`)
  }
  return [text.slice(0, at), text.slice(at + 1)]
}

/** Piped input's lines, blank ones dropped. */
export async function stdinLines(stdin: ByteSource | null | undefined): Promise<string[]> {
  if (stdin === null || stdin === undefined) return []
  const text = DEC.decode(await materialize(stdin))
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
}

function wanted(fl: FlagView): string[] {
  return fl
    .asStr('properties', '')
    .split(',')
    .map((name) => name.trim())
    .filter((name) => name !== '')
}

function page(fl: FlagView, answer: Row): CommandFnResult {
  return [shown(fl, answer.results as Row[], nextCursor(answer)), new IOResult()]
}

export const objectsTypes: CLIVerbFn<HubSpotAccessor> = (_accessor, _paths, _texts, ctx) => {
  const rows = Object.entries(OBJECT_TYPES).map(([name, objectTypeId]) => ({ name, objectTypeId }))
  return Promise.resolve([shown(new FlagView(ctx.flags, ctx.spec), rows), new IOResult()])
}

export const objectsList: CLIVerbFn<HubSpotAccessor> = async (accessor, _paths, _texts, ctx) => {
  const fl = new FlagView(ctx.flags, ctx.spec)
  const limit = fl.asInt('limit', PAGE_SIZE)
  const kind = fl.asStr('type', '')
  return page(fl, await listObjects(accessor, kind, limit, fl.asStr('after'), wanted(fl)))
}

function groups(fl: FlagView): JsonObject[] {
  try {
    return fl.asList('filter').map(filterGroup)
  } catch (err) {
    throw new UsageError(err instanceof Error ? err.message : String(err))
  }
}

export const objectsSearch: CLIVerbFn<HubSpotAccessor> = async (accessor, _paths, _texts, ctx) => {
  const fl = new FlagView(ctx.flags, ctx.spec)
  const kind = fl.asStr('type', '')
  const newest = CREATEDATE_TYPES.has(kind) ? 'createdate' : 'hs_createdate'
  const direction = fl.asStr('sort_dir') === 'asc' ? 'ASCENDING' : 'DESCENDING'
  const query: JsonObject = {
    filterGroups: groups(fl),
    sorts: [{ propertyName: fl.asStr('sort', newest), direction }],
    limit: fl.asInt('limit', PAGE_SIZE),
  }
  const properties = wanted(fl)
  if (properties.length > 0) query.properties = properties
  const after = fl.asStr('after')
  if (after !== undefined) query.after = after
  return page(fl, await searchObjects(accessor, kind, query))
}

export const objectsCount: CLIVerbFn<HubSpotAccessor> = async (accessor, _paths, _texts, ctx) => {
  const fl = new FlagView(ctx.flags, ctx.spec)
  const kind = fl.asStr('type', '')
  const answer = await searchObjects(accessor, kind, { filterGroups: groups(fl), limit: 1 })
  return [shown(fl, [{ object_type: kind, total: answer.total ?? null }]), new IOResult()]
}

function idOf(line: string): string {
  if (!line.startsWith('{')) return line
  let row: unknown = null
  try {
    row = JSON.parse(line) as unknown
  } catch {
    row = null
  }
  if (!isRecord(row) || row.id === undefined) throw new UsageError(`stdin line has no id: ${line}`)
  return String(row.id as string | number)
}

export const objectsGet: CLIVerbFn<HubSpotAccessor> = async (accessor, _paths, texts, ctx) => {
  const fl = new FlagView(ctx.flags, ctx.spec)
  const given = texts.length > 0 ? texts : (await stdinLines(ctx.stdin)).map(idOf)
  if (given.length === 0) {
    throw new UsageError('a record ID is required, as an operand or on stdin')
  }
  const ids = [...new Set(given)]
  const inputs = ids.map((id) => ({ id }))
  const answer = await batchObjects(accessor, fl.asStr('type', ''), 'read', inputs, wanted(fl))
  const byId = new Map(answer.results.map((row) => [row.id as string, row] as const))
  const rows = ids.map((id) => byId.get(id)).filter((row) => row !== undefined)
  const missing = ids.filter((id) => !byId.has(id))
  if (missing.length === 0) return [shown(fl, rows), new IOResult()]
  const said = missing.map((id) => `record not found: ${id}\n`).join('')
  return [shown(fl, rows), new IOResult({ exitCode: 1, stderr: encodeText(said) })]
}

export const propertiesList: CLIVerbFn<HubSpotAccessor> = async (accessor, _paths, _texts, ctx) => {
  const fl = new FlagView(ctx.flags, ctx.spec)
  const kind = segment(fl.asStr('type', ''))
  return page(fl, await hubspotCall(accessor, 'GET', `/crm/v3/properties/${kind}`))
}

async function property(accessor: HubSpotAccessor, texts: string[], fl: FlagView): Promise<Row> {
  const kind = segment(fl.asStr('type', ''))
  const name = segment(operand(texts, 'property name'))
  return hubspotCall(accessor, 'GET', `/crm/v3/properties/${kind}/${name}`)
}

export const propertiesGet: CLIVerbFn<HubSpotAccessor> = async (accessor, _paths, texts, ctx) => {
  const fl = new FlagView(ctx.flags, ctx.spec)
  return [shown(fl, [await property(accessor, texts, fl)]), new IOResult()]
}

export const propertiesOptions: CLIVerbFn<HubSpotAccessor> = async (
  accessor,
  _paths,
  texts,
  ctx,
) => {
  const fl = new FlagView(ctx.flags, ctx.spec)
  const options = ((await property(accessor, texts, fl)).options ?? []) as Row[]
  const names = ['value', 'label', 'displayOrder', 'hidden']
  const rows = options.map((option) =>
    Object.fromEntries(names.flatMap((name) => (name in option ? [[name, option[name]]] : []))),
  ) as Row[]
  return [shown(fl, rows), new IOResult()]
}

export const pipelinesList: CLIVerbFn<HubSpotAccessor> = async (accessor, _paths, _texts, ctx) => {
  const fl = new FlagView(ctx.flags, ctx.spec)
  const kind = segment(fl.asStr('type', ''))
  return page(fl, await hubspotCall(accessor, 'GET', `/crm/v3/pipelines/${kind}`))
}

export const pipelinesGet: CLIVerbFn<HubSpotAccessor> = async (accessor, _paths, texts, ctx) => {
  const fl = new FlagView(ctx.flags, ctx.spec)
  const kind = segment(fl.asStr('type', ''))
  const pipeline = segment(operand(texts, 'pipeline ID'))
  const row = await hubspotCall(accessor, 'GET', `/crm/v3/pipelines/${kind}/${pipeline}`)
  return [shown(fl, [row]), new IOResult()]
}

export const pipelinesStages: CLIVerbFn<HubSpotAccessor> = async (
  accessor,
  _paths,
  _texts,
  ctx,
) => {
  const fl = new FlagView(ctx.flags, ctx.spec)
  const kind = segment(fl.asStr('type', ''))
  const pipeline = segment(fl.asStr('pipeline', ''))
  return page(
    fl,
    await hubspotCall(accessor, 'GET', `/crm/v3/pipelines/${kind}/${pipeline}/stages`),
  )
}

export const ownersList: CLIVerbFn<HubSpotAccessor> = async (accessor, _paths, _texts, ctx) => {
  return [shown(new FlagView(ctx.flags, ctx.spec), await listOwners(accessor)), new IOResult()]
}

function link(row: Row): Row {
  const types = row.associationTypes as { label?: string | null }[]
  return {
    id: String(row.toObjectId as string | number),
    labels: types.flatMap(({ label }) => (label ? [label] : [])),
    associationTypes: row.associationTypes ?? [],
  }
}

export const associationsList: CLIVerbFn<HubSpotAccessor> = async (
  accessor,
  _paths,
  _texts,
  ctx,
) => {
  const fl = new FlagView(ctx.flags, ctx.spec)
  const [kind, record] = recordRef('--from', fl.asStr('from', ''))
  const answer = await listAssociations(
    accessor,
    kind,
    record,
    fl.asStr('to', ''),
    fl.asInt('limit', PAGE_SIZE),
    fl.asStr('after'),
  )
  const rows = (answer.results as Row[]).map(link)
  return [shown(fl, rows, nextCursor(answer)), new IOResult()]
}

async function activitiesOf(
  accessor: HubSpotAccessor,
  kind: string,
  record: string,
  activity: string,
  [toKind, title, body, status]: [string, string, string, string],
): Promise<Row[]> {
  const ids: Row[] = []
  let after: string | undefined
  do {
    const answer = await listAssociations(accessor, kind, record, toKind, PAGE_SIZE, after)
    ids.push(
      ...(answer.results as Row[]).map((row) => ({
        id: String(row.toObjectId as string | number),
      })),
    )
    after = nextCursor(answer)
  } while (after !== undefined)
  const names = [title, body, status].filter((name) => name !== '')
  const found = await batchObjects(accessor, toKind, 'read', ids, [...names, ...ACTIVITY_SHARED])
  return found.results.map((row) => {
    const held = row.properties as Row
    return {
      id: row.id ?? null,
      type: activity,
      timestamp: held.hs_timestamp ?? null,
      lastModified: held.hs_lastmodifieddate ?? null,
      title: held[title] ?? null,
      body: held[body] ?? null,
      status: held[status] ?? null,
      owner_id: held.hubspot_owner_id ?? null,
    }
  })
}

export const activitiesList: CLIVerbFn<HubSpotAccessor> = async (accessor, _paths, _texts, ctx) => {
  const fl = new FlagView(ctx.flags, ctx.spec)
  const named: [string, string][] = []
  for (const [flag, kind] of Object.entries(RECORD_FLAGS)) {
    const record = fl.asStr(flag)
    if (record !== undefined) named.push([kind, record])
  }
  const other = fl.asStr('record')
  if (other !== undefined) named.push([fl.asStr('type', ''), other])
  const [target] = named
  if (target === undefined || named.length !== 1 || target[0] === '') {
    throw new UsageError(
      'pass one of --contact, --deal, --company, --ticket, or --type with --record',
    )
  }
  const only = fl.asStr('activity_type')
  const when = (row: Row): string => `${(row.timestamp as string | null) ?? ''} ${row.id as string}`
  const found = await Promise.all(
    Object.entries(ACTIVITIES)
      .filter(([activity]) => only === undefined || only === activity)
      .map(([activity, names]) => activitiesOf(accessor, target[0], target[1], activity, names)),
  )
  const rows = found.flat().sort((a, b) => compareCodePoints(when(b), when(a)))
  return [shown(fl, rows.slice(0, fl.asInt('limit', PAGE_SIZE))), new IOResult()]
}

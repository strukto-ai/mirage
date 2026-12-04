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
  associate,
  batchObjects,
  hubspotCall,
  type Batch,
  type Row,
} from '../../../../core/hubspot/client.ts'
import { MAX_BATCH } from '../../../../core/hubspot/constants.ts'
import { HubSpotApiError } from '../../../../core/hubspot/errors.ts'
import { compactJsonText } from '../../../../core/render/json.ts'
import { IOResult } from '../../../../io/types.ts'
import { encodeText } from '../../../../shell/bytes.ts'
import type { PathSpec } from '../../../../types.ts'
import { systemNow } from '../../../../utils/clock.ts'
import { sha256Hex } from '../../../../utils/hash.ts'
import { isRecord } from '../../../../utils/records.ts'
import type { CommandFnResult, Context } from '../../../config.ts'
import { UsageError } from '../../../errors.ts'
import { FlagView } from '../../../spec/flag_view.ts'
import { operand, recordRef, stdinLines } from './reads.ts'
import { shown } from './render.ts'

// How long a preview's digest can be confirmed, in seconds, and the step its
// age is counted in: a digest lasts no longer than the first, and less by no
// more than the second.
export const DIGEST_TTL = 300
export const DIGEST_STEP = 60

function properties(fl: FlagView): Record<string, string> {
  const found: Record<string, string> = {}
  for (const text of fl.asList('property')) {
    const at = text.indexOf('=')
    if (at <= 0) throw new UsageError(`--property must look like name=value: ${text}`)
    found[text.slice(0, at)] = text.slice(at + 1)
  }
  return found
}

function held(row: Row): Row {
  const properties = row.properties === undefined ? {} : row.properties
  if (!isRecord(properties)) {
    throw new UsageError("a stdin line's properties must be a JSON object")
  }
  return properties
}

function rowOf(line: string): Row {
  let row: unknown
  try {
    row = JSON.parse(line) as unknown
  } catch {
    throw new UsageError(`stdin line is not valid JSON: ${line}`)
  }
  if (!isRecord(row)) throw new UsageError(`stdin line is not a JSON object: ${line}`)
  return row
}

function end(row: Row, name: string): string {
  const value = row[name]
  if (typeof value !== 'string') throw new UsageError(`every stdin line needs a ${name}`)
  return value
}

function refused(code: string, message: string, nextStep: string): CommandFnResult {
  const error = { code, message, next_step: nextStep }
  const line = compactJsonText({ ok: false, error })
  return [null, new IOResult({ exitCode: 1, stderr: encodeText(`${line}\n`) })]
}

async function portal(accessor: HubSpotAccessor): Promise<string> {
  const account = await hubspotCall(accessor, 'GET', '/account-info/v3/details')
  return String(account.portalId as string | number)
}

/**
 * What a preview hands out for the write it shows. It is made from the write
 * itself, so any process can check it and a changed input or another account
 * no longer matches.
 *
 * @param portal the account's id.
 * @param command the command and its object type.
 * @param inputs the records it writes.
 * @param window the five-minute window it was handed out in.
 */
export async function digestOf(
  portal: string,
  command: string,
  inputs: Row[],
  window: number,
): Promise<string> {
  const seed = compactJsonText([portal, command, inputs, window])
  return `blast-${(await sha256Hex(encodeText(seed))).slice(0, 12)}`
}

function currentWindow(): number {
  return Math.floor(Math.floor(systemNow()) / DIGEST_STEP)
}

/**
 * What became of each record when a request got no answer of HubSpot's.
 * Records are written one request at a time, so a failure part way leaves the
 * earlier ones written, the request it struck unknown and the later ones
 * unsent. Every record still gets its row, with the failure on stderr and exit
 * 1, so the line shows what reached the account. A failure of the first
 * request throws.
 *
 * @param rows the rows of the requests HubSpot answered.
 * @param failure what stopped the rest.
 * @param unanswered the ids of the request it struck.
 * @param unsent the ids of the requests after it.
 */
function stopped(
  fl: FlagView,
  rows: Row[],
  failure: unknown,
  unanswered: (string | null)[],
  unsent: (string | null)[],
): CommandFnResult {
  if (rows.length === 0) throw failure
  const said = failure instanceof Error ? failure.message : String(failure)
  const lost = `no answer, so this may have been written: ${said}`
  for (const [message, ids] of [
    [lost, unanswered],
    ['not sent', unsent],
  ] as const) {
    // One at a time: a call takes only so many arguments, and stdin may
    // hold more records than that.
    const error = { status: null, message }
    for (const id of ids) rows.push({ id, ok: false, error })
  }
  return [shown(fl, rows), new IOResult({ exitCode: 1, stderr: encodeText(`${said}\n`) })]
}

async function preview(
  accessor: HubSpotAccessor,
  fl: FlagView,
  command: string,
  inputs: Row[],
  confirm: string | null,
): Promise<CommandFnResult> {
  const verb = command.split(' ')[1] ?? ''
  const kind = fl.asStr('type', '')
  const account = await portal(accessor)
  const count = inputs.length
  const target: Row = { kind: `${kind}_record` }
  const row: Row = {
    ok: true,
    dry_run: true,
    executed: false,
    mutation_kind: count > MAX_BATCH ? 'BulkData' : 'RecordMutation',
    command,
    target,
    impact: {
      records_affected: count,
      note: `${verb.charAt(0).toUpperCase()}${verb.slice(1)} ${String(count)} ${kind} record(s)`,
      reversible: confirm === null,
    },
    portal: account,
  }
  if (confirm !== null) {
    const digest = await digestOf(account, command, inputs, currentWindow())
    target.id = confirm
    target.name = confirm
    row.digest = digest
    row.expires_in_seconds = DIGEST_TTL
    row.apply_command_hint = `hubspot ${command} --digest ${digest} --confirm '${confirm}'`
  }
  return [shown(fl, [row]), new IOResult()]
}

/** Write the records, with one result line per record, in order. */
async function written(
  accessor: HubSpotAccessor,
  fl: FlagView,
  verb: string,
  inputs: Row[],
): Promise<CommandFnResult> {
  const kind = fl.asStr('type', '')
  const rows: Row[] = []
  for (let start = 0; start < inputs.length; start += MAX_BATCH) {
    const chunk = inputs
      .slice(start, start + MAX_BATCH)
      .map((record, number) => ({ ...record, objectWriteTraceId: String(number) }) as Row)
    let answer: Batch
    try {
      answer = await batchObjects(accessor, kind, verb, chunk)
    } catch (err) {
      if (!(err instanceof HubSpotApiError)) {
        const idOf = (record: Row): string | null => (record.id ?? null) as string | null
        const later = inputs.slice(start + MAX_BATCH)
        return stopped(fl, rows, err, chunk.map(idOf), later.map(idOf))
      }
      const error = { status: err.status, message: err.message }
      rows.push(...chunk.map((record) => ({ id: record.id ?? null, ok: false, error })))
      continue
    }
    const made = new Map(
      answer.results.map(({ objectWriteTraceId, ...row }) => [objectWriteTraceId, row as Row]),
    )
    // An error that names no record is every unanswered record's.
    const said = new Map<string, string | null>()
    const loose: string[] = []
    for (const error of answer.errors) {
      const context = (error.context ?? {}) as { objectWriteTraceId?: string[] }
      const traces = context.objectWriteTraceId ?? []
      const message = (error.message ?? null) as string | null
      for (const trace of traces) said.set(trace, message)
      if (traces.length === 0) loose.push(String(message))
    }
    for (const record of chunk) {
      const trace = record.objectWriteTraceId as string
      const row = made.get(trace)
      if (row !== undefined) rows.push({ id: row.id ?? null, ok: true, data: row })
      else {
        const message = said.has(trace) ? said.get(trace) : loose.join('; ') || null
        const error = { status: 207, message: message ?? null }
        rows.push({ id: record.id ?? null, ok: false, error })
      }
    }
  }
  return [shown(fl, rows), new IOResult({ exitCode: rows.every((row) => row.ok) ? 0 : 1 })]
}

export async function objectsCreate(
  accessor: HubSpotAccessor,
  _paths: PathSpec[],
  _texts: string[],
  ctx: Context,
): Promise<CommandFnResult> {
  const fl = new FlagView(ctx.flags, ctx.spec)
  const given = properties(fl)
  const inputs: Row[] =
    Object.keys(given).length > 0
      ? [{ properties: given }]
      : (await stdinLines(ctx.stdin)).map((line) => ({ properties: held(rowOf(line)) }))
  if (inputs.length === 0) throw new UsageError('--property or records on stdin are required')
  if (fl.asBool('dry_run')) {
    return preview(accessor, fl, `objects create --type ${fl.asStr('type', '')}`, inputs, null)
  }
  return written(accessor, fl, 'create', inputs)
}

export async function objectsUpdate(
  accessor: HubSpotAccessor,
  _paths: PathSpec[],
  texts: string[],
  ctx: Context,
): Promise<CommandFnResult> {
  const fl = new FlagView(ctx.flags, ctx.spec)
  const given = properties(fl)
  let inputs: Row[]
  if (texts.length > 0) inputs = [{ id: operand(texts, 'record ID'), properties: given }]
  else {
    const rows = (await stdinLines(ctx.stdin)).map(rowOf)
    if (rows.some((row) => row.id === undefined)) {
      throw new UsageError('every stdin line needs an id')
    }
    inputs = rows.map((row) => ({
      id: String(row.id as string | number),
      properties: { ...held(row), ...given },
    }))
  }
  const [first] = inputs
  if (first === undefined) {
    throw new UsageError('a record ID or records on stdin are required')
  }
  if (inputs.some((record) => Object.keys(record.properties as Row).length === 0)) {
    throw new UsageError('--property or properties on stdin are required')
  }
  const command = `objects update --type ${fl.asStr('type', '')}`
  const confirm = inputs.length === 1 ? (first.id as string) : String(inputs.length)
  if (fl.asBool('dry_run')) return preview(accessor, fl, command, inputs, confirm)
  const again = `hubspot ${command} --dry-run`
  const digest = fl.asStr('digest')
  if (digest === undefined) return refused('digest_required', 'Preview this update first.', again)
  const account = await portal(accessor)
  const window = currentWindow()
  const ages = Array.from({ length: DIGEST_TTL / DIGEST_STEP }, (_, age) => age)
  const live = await Promise.all(
    ages.map((age) => digestOf(account, command, inputs, window - age)),
  )
  if (!live.includes(digest)) {
    return refused(
      'digest_expired',
      'The digest is older than five minutes or is for another update.',
      again,
    )
  }
  if (fl.asStr('confirm') !== confirm) {
    return refused('confirm_mismatch', `--confirm must be '${confirm}'.`, again)
  }
  return written(accessor, fl, 'update', inputs)
}

export async function associationsCreate(
  accessor: HubSpotAccessor,
  _paths: PathSpec[],
  _texts: string[],
  ctx: Context,
): Promise<CommandFnResult> {
  const fl = new FlagView(ctx.flags, ctx.spec)
  const source = fl.asStr('from')
  const to = fl.asStr('to')
  const links: [string, string][] =
    source !== undefined && to !== undefined
      ? [[source, to]]
      : (await stdinLines(ctx.stdin)).map((line) => {
          const row = rowOf(line)
          return [end(row, 'from'), end(row, 'to')]
        })
  if (links.length === 0) {
    throw new UsageError('--from and --to, or links on stdin, are required')
  }
  const pairs = links.map(([a, b]) => [recordRef('--from', a), recordRef('--to', b)] as const)
  const rows: Row[] = []
  for (const [at, [left, right]] of pairs.entries()) {
    try {
      rows.push({ id: right[1], ok: true, data: await associate(accessor, left, right) })
    } catch (err) {
      if (!(err instanceof HubSpotApiError)) {
        const later = pairs.slice(at + 1).map(([, to]) => to[1])
        return stopped(fl, rows, err, [right[1]], later)
      }
      const error = { status: err.status, message: err.message }
      rows.push({ id: right[1], ok: false, error })
    }
  }
  return [shown(fl, rows), new IOResult({ exitCode: rows.every((row) => row.ok) ? 0 : 1 })]
}
